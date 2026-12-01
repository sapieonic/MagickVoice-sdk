import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  APIError,
  ConflictError,
  MagickVoice,
  MagickVoiceConfigError,
  NotFoundError,
  PermissionDeniedError,
  ValidationError,
  isAutomationRunFinishedEvent,
  isMessageEvent,
  webhooks,
} from '../src/index.js';
import type { MagickVoiceClient, MagickVoiceEvent, Me, SendMessageParams ,
  Page} from '../src/index.js';
import {
  AUTOMATION_PAUSED_REASON,
  FAKE_API_KEY,
  FAKE_AUTOMATIONS,
  FAKE_CONNECTIONS,
  FAKE_IDENTITY,
  FAKE_WEBHOOK_SECRET,
  FakeMagickVoice,
  signedDelivery,
  startFakeServer,
} from '../src/testing/index.js';
import { FakeAutomations, FakeEventLog, FakeMessaging } from '../src/testing/index.js';
import type { FakeServer } from '../src/testing/index.js';
import { caught, json, stubFetch } from './helpers/fetch.js';

const NOW = new Date('2026-02-01T10:00:00.000Z');
const [ACTIVE, PAUSED, ANY_EVENT] = FAKE_AUTOMATIONS.map((a) => a.id) as [string, string, string];
const welcome: SendMessageParams = {
  connection_id: FAKE_CONNECTIONS[0]!.id,
  to: '+919876543210',
  template: { name: 'welcome', language: 'en' },
};
const runBody = { event_name: 'call.dispositioned', variables: { customer_name: 'Asha' }, data: { call_id: 'call_1' } };

let server: FakeServer;
let mv: MagickVoice;

beforeAll(async () => {
  server = await startFakeServer({ now: () => NOW });
  mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, sleep: async () => {}, random: () => 0.5 });
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  server.reset();
  server.setIdentity(structuredClone(FAKE_IDENTITY));
});

/** Both fakes, through the same client surface. */
interface Subject {
  name: string;
  client: () => MagickVoiceClient;
  messaging: () => FakeMessaging;
  automations: () => FakeAutomations;
  events: () => FakeEventLog;
  setIdentity: (me: Me) => void;
}
let fake: FakeMagickVoice;
const subjects: Subject[] = [
  {
    name: 'client + fake server',
    client: () => mv,
    messaging: () => server.messaging,
    automations: () => server.automationState,
    events: () => server.eventLog,
    setIdentity: (me) => server.setIdentity(me),
  },
  {
    name: 'FakeMagickVoice',
    client: () => fake,
    messaging: () => fake.messaging,
    automations: () => fake.automationState,
    events: () => fake.eventLog,
    setIdentity: (me) => fake.setIdentity(me),
  },
];
beforeEach(() => {
  fake = new FakeMagickVoice({ now: () => NOW });
});

describe.each(subjects)('automations ($name)', (s) => {
  it('list pages newest first with has_more; get answers one', async () => {
    const page = await s.client().automations.list({ limit: 2 });
    expect(page.data.map((a) => a.id)).toEqual([ANY_EVENT, PAUSED]);
    expect(page.hasMore).toBe(true);
    expect(page.hasNextPage()).toBe(true);
    const all: string[] = [];
    for await (const a of s.client().automations.list({ limit: 2 })) all.push(a.id);
    expect(all).toEqual([ANY_EVENT, PAUSED, ACTIVE]);
    const last = await page.getNextPage();
    expect(last.hasMore).toBe(false);
    expect(last.nextCursor).toBeNull();
    expect(await s.client().automations.get(ACTIVE)).toEqual(FAKE_AUTOMATIONS[0]);
    await expect(s.client().automations.get('nope')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('list pages newest first by creation: an automation edited between pages neither jumps nor repeats', async () => {
    const first = await s.client().automations.list({ limit: 1 });
    expect(first.data.map((a) => a.id)).toEqual([ANY_EVENT]);
    // Both the served one and the oldest are edited after the first page (updated_at becomes NOW).
    s.automations().updateAutomation(ANY_EVENT, { name: 'Any event, edited' });
    s.automations().updateAutomation(ACTIVE, { name: 'Payment follow-up, edited' });
    const rest: string[] = [];
    for await (const page of (await s.client().automations.list({ cursor: first.nextCursor!, limit: 1 })).pages()) {
      rest.push(...page.data.map((a) => a.id));
    }
    expect(rest).toEqual([PAUSED, ACTIVE]);
  });

  it('the order is creation, not update: one added now but last edited long ago comes first', async () => {
    const added = s.automations().addAutomation({ name: 'Edited long ago', updated_at: '2025-06-01T00:00:00.000Z' });
    const page = await s.client().automations.list({ limit: 2 });
    expect(page.data.map((a) => a.id)).toEqual([added.id, ANY_EVENT]);
    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')) as unknown;
    expect(decoded).toEqual({ v: 1, k: ['2026-01-01T00:00:03.000000Z', ANY_EVENT] });
    const first = await s.client().automations.list({ limit: 1 });
    const key = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')) as unknown;
    // The cursor carries the creation time (the fake's clock at addAutomation), never updated_at.
    expect(key).toEqual({ v: 1, k: ['2026-02-01T10:00:00.000000Z', added.id] });
  });

  it("list cursors are Master's: a microsecond UTC timestamp and a UUID, anything else 400 invalid_request", async () => {
    const page = await s.client().automations.list({ limit: 1 });
    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')) as unknown;
    expect(decoded).toEqual({ v: 1, k: ['2026-01-01T00:00:03.000000Z', ANY_EVENT] });
    const next = await s.client().automations.list({ cursor: page.nextCursor!, limit: 1 });
    expect(next.data.map((a) => a.id)).toEqual([PAUSED]);
    const cursor = (k: unknown[]) => Buffer.from(JSON.stringify({ v: 1, k }), 'utf8').toString('base64url');
    for (const bad of [
      cursor(['2026-01-01T00:00:03.000Z', ANY_EVENT]), // milliseconds
      cursor(['2026-01-01 00:00:03.000000Z', ANY_EVENT]), // not ISO
      cursor(['2026-13-45T00:00:03.000000Z', ANY_EVENT]), // does not parse
      cursor(['2026-01-01T00:00:03.000000Z', 'not-a-uuid']),
      cursor(['x', 'y']),
    ]) {
      const err = await caught<ValidationError>(s.client().automations.list({ cursor: bad }));
      expect([err.status, err.code, err.details]).toEqual([400, 'invalid_request', { fields: ['cursor'] }]);
    }
  });

  it('run: 202 queued, the same key and body replay the run, another body is idempotency_key_reused', async () => {
    const run = await s.client().automations.run(ACTIVE, runBody, { idempotencyKey: 'run_42' });
    expect(run).toEqual({
      id: 'b0000000-0000-4000-8000-000000000001',
      automation_id: ACTIVE,
      status: 'queued',
      error: null,
      created_at: NOW.toISOString(),
      finished_at: null,
    });
    expect(run.idempotentReplayed).toBe(false);
    expect(run.idempotencyKey).toBe('run_42');
    const again = await s.client().automations.run(ACTIVE, runBody, { idempotencyKey: 'run_42' });
    expect(again.id).toBe(run.id);
    expect(again.idempotentReplayed).toBe(true);
    const err = await caught<ConflictError>(s.client().automations.run(ACTIVE, { ...runBody, event_name: 'x' }, { idempotencyKey: 'run_42' }));
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe('idempotency_key_reused');
    expect(s.automations().runs).toHaveLength(1);
    expect(await s.client().automationRuns.get(run.id)).toEqual(run);
    await expect(s.client().automationRuns.get('nope')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('run refusals: 404, 403 capability_disabled, 422 not active, 400 body; none starts a run', async () => {
    await expect(s.client().automations.run('a0000000-0000-4000-8000-0000000000ff', runBody)).rejects.toBeInstanceOf(NotFoundError);
    // Any automation that is not active is automation_paused; no fixture is a draft (the API
    // serves none today), so the test adds one.
    const draft = s.automations().addAutomation({ status: 'draft' });
    for (const id of [PAUSED, draft.id]) {
      const err = await caught<ValidationError>(s.client().automations.run(id, runBody));
      expect(err).toBeInstanceOf(ValidationError);
      expect([err.status, err.code, err.details]).toEqual([422, 'validation_failed', { reason: AUTOMATION_PAUSED_REASON }]);
      expect(err.message).toBe('This automation is paused. Switch it on before starting a run.');
    }
    const bad = await caught<ValidationError>(s.client().automations.run(ACTIVE, { event_name: '', variables: { a: 1 as never }, extra: 1 } as never));
    expect([bad.status, bad.code, bad.details]).toEqual([400, 'invalid_request', { fields: ['event_name', 'variables.a', '(body)'] }]);
    const names = await caught<ValidationError>(
      s.client().automations.run(ACTIVE, { event_name: 'call dispositioned', variables: { 'bad-name': 'x' }, data: { big: 'x'.repeat(16 * 1024) } }),
    );
    expect(names.details).toEqual({ fields: ['event_name', 'variables.bad-name', 'data'] });
    const me = structuredClone(FAKE_IDENTITY) as Me;
    me.capabilities = { ...me.capabilities, automations: false };
    s.setIdentity(me);
    const off = await caught<PermissionDeniedError>(s.client().automations.run(ACTIVE, runBody));
    expect(off).toBeInstanceOf(PermissionDeniedError);
    expect([off.status, off.code, off.details]).toEqual([403, 'capability_disabled', { capability: 'automations' }]);
    expect(s.automations().runs).toEqual([]);
  });

  it('an event name the automation does not list: 202, the run recorded cancelled with event_not_accepted', async () => {
    const run = await s.client().automations.run(ACTIVE, { ...runBody, event_name: 'campaign.paused' }, { idempotencyKey: 'run_na' });
    expect(run).toMatchObject({
      status: 'cancelled',
      error: { code: 'event_not_accepted', message: 'The automation does not listen for this event name, so it did nothing.' },
      finished_at: NOW.toISOString(),
    });
    expect(s.events().events.map((e) => [e.type, e.idempotency_key, (e.data as { status: string }).status])).toEqual([
      ['automation_run.finished', 'run_na', 'cancelled'],
    ]);
    // No event_names (null) or an empty list: any name is accepted.
    const any = s.automations().addAutomation({ event_names: null });
    expect((await s.client().automations.run(any.id, { event_name: 'whatever' })).status).toBe('queued');
    const empty = s.automations().addAutomation({ event_names: [] });
    expect(empty.event_names).toBeNull();
    expect((await s.client().automations.get(empty.id)).event_names).toBeNull();
    expect(s.automations().updateAutomation(ANY_EVENT, { event_names: [] }).event_names).toBeNull();
    expect((await s.client().automations.run(empty.id, { event_name: 'whatever' })).status).toBe('queued');
  });

  it('the automations capability off: the reads are 403 capability_disabled too', async () => {
    const run = await s.client().automations.run(ACTIVE, runBody);
    const me = structuredClone(FAKE_IDENTITY) as Me;
    me.capabilities = { ...me.capabilities, automations: false };
    s.setIdentity(me);
    for (const call of [
      () => s.client().automations.list(),
      () => s.client().automations.get(ACTIVE),
      () => s.client().automationRuns.get(run.id),
    ]) {
      const err = await caught<PermissionDeniedError>(Promise.resolve(call()));
      expect(err).toBeInstanceOf(PermissionDeniedError);
      expect([err.status, err.code, err.details]).toEqual([403, 'capability_disabled', { capability: 'automations' }]);
    }
  });

  it("automationRuns.get answers only the integration that started the run; another's is 404", async () => {
    const run = await s.client().automations.run(ACTIVE, runBody);
    const other = structuredClone(FAKE_IDENTITY) as Me;
    other.integration = { id: 'int_other', name: 'Other integration' };
    s.setIdentity(other);
    await expect(s.client().automationRuns.get(run.id)).rejects.toBeInstanceOf(NotFoundError);
    s.setIdentity(structuredClone(FAKE_IDENTITY) as Me);
    expect((await s.client().automationRuns.get(run.id)).id).toBe(run.id);
  });

  it('scopes: automations.read for list/get/run status, automations.trigger to run, events.read for events', async () => {
    const me = structuredClone(FAKE_IDENTITY) as Me;
    me.scopes = ['messaging.read'];
    s.setIdentity(me);
    for (const [call, scope] of [
      [() => s.client().automations.list(), 'automations.read'],
      [() => s.client().automations.get(ACTIVE), 'automations.read'],
      [() => s.client().automationRuns.get('x'), 'automations.read'],
      [() => s.client().automations.run(ACTIVE, runBody), 'automations.trigger'],
      [() => s.client().events.list(), 'events.read'],
    ] as const) {
      const err = await caught<PermissionDeniedError>(Promise.resolve(call()));
      expect(err).toBeInstanceOf(PermissionDeniedError);
      expect([err.status, err.code, err.details]).toEqual([403, 'permission_denied', { required_scope: scope }]);
    }
  });

  it('a finished run records automation_run.finished with its key; a final run never moves again', async () => {
    const run = await s.client().automations.run(ACTIVE, runBody, { idempotencyKey: 'run_7' });
    s.automations().setRunStatus(run.id, 'running');
    expect(s.events().events).toEqual([]);
    s.automations().setRunStatus(run.id, 'failed', { error: { code: 'engine_error', message: 'A step failed.' } });
    const [event] = s.events().events;
    expect(event).toEqual({
      id: 'evt_fake_000001',
      type: 'automation_run.finished',
      version: 1,
      occurred_at: NOW.toISOString(),
      account_id: FAKE_IDENTITY.account.id,
      idempotency_key: 'run_7',
      data: {
        id: run.id,
        automation_id: ACTIVE,
        status: 'failed',
        error: { code: 'engine_error', message: 'A step failed.' },
        finished_at: NOW.toISOString(),
        event_name: 'call.dispositioned',
      },
    });
    expect(isAutomationRunFinishedEvent(event)).toBe(true);
    expect(await s.client().automationRuns.get(run.id)).toMatchObject({ status: 'failed', finished_at: NOW.toISOString() });
    expect(() => s.automations().setRunStatus(run.id, 'succeeded')).toThrow(RangeError);
    // A code alone takes the API's copy; failed and cancelled have a default error, succeeded none.
    const other = await s.client().automations.run(ACTIVE, runBody, { idempotencyKey: 'run_8' });
    expect(s.automations().setRunStatus(other.id, 'cancelled').error).toEqual({ code: 'cancelled', message: 'A person stopped this run.' });
    const third = await s.client().automations.run(ACTIVE, runBody, { idempotencyKey: 'run_9' });
    expect(s.automations().setRunStatus(third.id, 'failed', { error: 'event_not_accepted' }).error).toEqual({
      code: 'event_not_accepted',
      message: 'The automation does not listen for this event name, so it did nothing.',
    });
  });
});

describe.each(subjects)('events ($name)', (s) => {
  it('a keyed send records one event per status move, carrying the send key; a seeded message records none', async () => {
    const sent = await s.client().messages.send(welcome, { idempotencyKey: 'run_abc' });
    s.messaging().setMessageStatus(sent.id, 'sent');
    s.messaging().setMessageStatus(sent.id, 'read');
    const seeded = s.messaging().addMessage();
    s.messaging().setMessageStatus(seeded.id, 'failed', { failure: 'recipient_unavailable' });
    const events: MagickVoiceEvent[] = [];
    for await (const e of s.client().events.list()) events.push(e);
    expect(events.map((e) => [e.type, e.idempotency_key])).toEqual([
      ['message.sent', 'run_abc'],
      ['message.read', 'run_abc'],
    ]);
    expect(events.every(isMessageEvent)).toBe(true);
    expect(events[1]!.data).toMatchObject({ id: sent.id, message_id: sent.id, status: 'read', to: '+919876543210' });
  });

  it('pages oldest first with after; the last page keeps a cursor to resume from', async () => {
    for (let i = 0; i < 5; i += 1) s.events().add({ type: 'call.custom', data: { i } });
    const pages: Page<MagickVoiceEvent>[] = [];
    for await (const p of (await s.client().events.list({ limit: 2 })).pages()) pages.push(p);
    expect(pages.map((p) => p.data.map((e) => e.id))).toEqual([
      ['evt_fake_000001', 'evt_fake_000002'],
      ['evt_fake_000003', 'evt_fake_000004'],
      ['evt_fake_000005'],
    ]);
    const last = pages[2]!;
    expect(last.hasMore).toBe(false);
    expect(last.hasNextPage()).toBe(false);
    expect(last.nextCursor).not.toBeNull();
    // Nothing new: the same cursor back, no items.
    const idle = await s.client().events.list({ after: last.nextCursor! });
    expect(idle.data).toEqual([]);
    expect(idle.nextCursor).toBe(last.nextCursor);
    // Resume: only what happened since.
    s.events().add({ type: 'call.custom' });
    const resumed = await s.client().events.list({ after: last.nextCursor! });
    expect(resumed.data.map((e) => e.id)).toEqual(['evt_fake_000006']);
  });

  it('a page is 100 events unless limit says otherwise; a blank limit is unset', async () => {
    for (let i = 0; i < 101; i += 1) s.events().add();
    const page = await s.client().events.list();
    expect([page.data.length, page.hasMore]).toEqual([100, true]);
    // A blank limit reads as unset (100), as Master reads it; a bad one is still 400.
    const blank = await s.client().events.list({ limit: '' as never });
    expect([blank.data.length, blank.hasMore]).toEqual([100, true]);
    for (const bad of ['0', '101', '1.5', 'abc']) {
      const err = await caught<ValidationError>(Promise.resolve(s.client().events.list({ limit: bad as never })));
      expect([err.status, err.code, err.details]).toEqual([400, 'invalid_request', { fields: ['limit'] }]);
    }
  });

  it('serves a cursor older than what it still keeps (what is left after it), and refuses one it cannot read', async () => {
    s.events().add({ occurred_at: '2026-01-01T00:00:00.000Z' });
    s.events().add({ occurred_at: '2026-01-01T00:00:00.000Z' });
    const first = await s.client().events.list({ limit: 1 });
    s.events().add();
    s.events().expire(new Date('2026-01-02T00:00:00.000Z'));
    const left = await s.client().events.list({ after: first.nextCursor! });
    expect(left.data.map((e) => e.id)).toEqual(['evt_fake_000003']);
    const junk = await caught<ValidationError>(s.client().events.list({ after: 'not-a-cursor!' }));
    expect([junk.status, junk.code]).toEqual([400, 'invalid_request']);
    expect((await s.client().events.list()).data.map((e) => e.id)).toEqual(['evt_fake_000003']);
  });

  it('an event from the log, signed, verifies back to itself', async () => {
    const sent = await s.client().messages.send(welcome, { idempotencyKey: 'run_sig' });
    s.messaging().setMessageStatus(sent.id, 'delivered');
    const [event] = s.events().events;
    const d = signedDelivery(event, FAKE_WEBHOOK_SECRET, { timestamp: NOW });
    expect(webhooks.verify(d.rawBody, d.headers, FAKE_WEBHOOK_SECRET, { now: NOW })).toEqual(event);
  });
});

describe('automation runs over time (FakeMagickVoice)', () => {
  it('after the 24 h window, the same key and body still answer the original run', async () => {
    let now = NOW.getTime();
    const f = new FakeMagickVoice({ now: () => new Date(now) });
    const first = await f.automations.run(ACTIVE, runBody, { idempotencyKey: 'run_day' });
    now += 24 * 60 * 60 * 1000 + 1;
    const later = await f.automations.run(ACTIVE, runBody, { idempotencyKey: 'run_day' });
    expect([later.id, later.idempotentReplayed]).toEqual([first.id, true]);
    expect(f.automationState.runs).toHaveLength(1);
  });
});

describe.each(subjects)('the account events carry ($name)', (s) => {
  it('follows setIdentity', async () => {
    const me = structuredClone(FAKE_IDENTITY) as Me;
    me.account = { id: 'acc_other', name: 'Other' };
    s.setIdentity(me);
    await s.client().automations.run(ACTIVE, { ...runBody, event_name: 'campaign.paused' });
    expect(s.events().events.map((e) => e.account_id)).toEqual(['acc_other']);
  });
});

describe('FakeMagickVoice calls', () => {
  it("records a later page's cursor under the list's own parameter: after for events.list, cursor elsewhere", async () => {
    const f = new FakeMagickVoice({ now: () => NOW });
    for (let i = 0; i < 3; i += 1) f.eventLog.add();
    for await (const _e of f.events.list({ limit: 2 })) void _e;
    for await (const _a of f.automations.list({ limit: 2 })) void _a;
    const keys = f.calls.map((c) => [c.method, Object.keys(c.params ?? {}).sort()]);
    expect(keys).toEqual([
      ['events.list', ['limit']],
      ['events.list', ['after', 'limit']],
      ['automations.list', ['limit']],
      ['automations.list', ['cursor', 'limit']],
    ]);
  });
});

describe('standalone state resets', () => {
  it('FakeAutomations: run ids and added automations each count from 1, after a reset too', () => {
    const a = new FakeAutomations({ now: () => NOW });
    for (let round = 0; round < 2; round += 1) {
      expect(a.addAutomation().id).toBe('a0000000-0000-4000-8000-000001000001');
      const run = a.startRun(ACTIVE, { event_name: 'call.dispositioned' });
      expect(run.ok && run.value.id).toBe('b0000000-0000-4000-8000-000000000001');
      a.reset();
    }
  });

  it('a standalone FakeMessaging or FakeAutomations resets its own event log, never one passed in', async () => {
    const own = new FakeMessaging({ now: () => NOW });
    const sent = own.send(welcome, { idempotencyKey: 'k' });
    own.setMessageStatus(sent.ok ? sent.value.id : '', 'sent');
    expect(own.events.events).toHaveLength(1);
    own.reset();
    expect(own.events.events).toEqual([]);

    const runs = new FakeAutomations({ now: () => NOW });
    const run = runs.startRun(ACTIVE, { event_name: 'call.dispositioned' });
    runs.setRunStatus(run.ok ? run.value.id : '', 'succeeded');
    expect(runs.events.events).toHaveLength(1);
    runs.reset();
    expect(runs.events.events).toEqual([]);

    const shared = new FakeEventLog({ now: () => NOW });
    const m = new FakeMessaging({ now: () => NOW, events: shared });
    const a = new FakeAutomations({ now: () => NOW, events: shared });
    shared.add();
    m.reset();
    a.reset();
    expect(shared.events).toHaveLength(1);
  });
});

describe('the real client against the wire', () => {
  it('events.list sends after (never cursor) on the next page', async () => {
    for (let i = 0; i < 3; i += 1) server.eventLog.add();
    const ids: string[] = [];
    for await (const e of mv.events.list({ limit: 2 })) ids.push(e.id);
    expect(ids).toHaveLength(3);
    expect(server.requests.map((r) => [r.path, Object.keys(r.query).sort()])).toEqual([
      ['/integrations/v1/events', ['limit']],
      ['/integrations/v1/events', ['after', 'limit']],
    ]);
  });

  it('automations.run posts the body with an Idempotency-Key, to the id as one segment', async () => {
    await mv.automations.run(ACTIVE, runBody, { idempotencyKey: 'k1' });
    const [req] = server.requests;
    expect(req!.method).toBe('POST');
    expect(req!.path).toBe(`/integrations/v1/automations/${ACTIVE}/runs`);
    expect(req!.headers['idempotency-key']).toBe('k1');
    expect(JSON.parse(req!.body)).toEqual(runBody);
    await expect(mv.automations.run('a/b', runBody)).rejects.toBeInstanceOf(NotFoundError);
    expect(server.requests[1]!.path).toBe('/integrations/v1/automations/a%2Fb/runs');
  });

  it('refuses bad arguments before sending', async () => {
    for (const call of [
      () => mv.automations.run('.', runBody),
      () => mv.automations.run('', runBody),
      () => mv.automations.run(ACTIVE, 'x' as never),
      () => mv.automations.get('..'),
      () => mv.automationRuns.get(''),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(MagickVoiceConfigError);
    }
    expect(() => mv.events.list('x' as never)).toThrow(MagickVoiceConfigError);
    expect(server.requests).toHaveLength(0);
  });
});

describe('list bodies with has_more', () => {
  const client = (steps: Response[]) => {
    const stub = stubFetch(steps);
    return { stub, mv: new MagickVoice(FAKE_API_KEY, { fetch: stub.fetch, maxRetries: 0 }) };
  };

  it('has_more: false ends the walk even with a next_cursor', async () => {
    const { stub, mv: c } = client([json(200, { data: [{ id: 'e1' }], next_cursor: 'c1', has_more: false })]);
    const ids: string[] = [];
    for await (const e of c.events.list()) ids.push(e.id);
    expect(ids).toEqual(['e1']);
    expect(stub.calls).toHaveLength(1);
  });

  it('a last page (has_more: false) may hand back the cursor it was asked with: the walk ends cleanly', async () => {
    const { stub, mv: c } = client([
      json(200, { data: [{ id: 'e1' }], next_cursor: 'c1', has_more: true }),
      json(200, { data: [], next_cursor: 'c1', has_more: false }),
    ]);
    const ids: string[] = [];
    for await (const e of c.events.list()) ids.push(e.id);
    expect(ids).toEqual(['e1']);
    expect(stub.calls).toHaveLength(2);
  });

  it('next_cursor may be left out when has_more is given', async () => {
    const { mv: c } = client([json(200, { data: [{ id: 'a1' }], has_more: false })]);
    const page = await c.automations.list();
    expect([page.nextCursor, page.hasMore]).toEqual([null, false]);
  });

  it('has_more: true with no cursor, a non-boolean has_more, or a cursor repeated while has_more: unexpected_response', async () => {
    for (const body of [
      { data: [], next_cursor: null, has_more: true },
      { data: [], has_more: true },
      { data: [], next_cursor: 'c', has_more: 'yes' },
      { data: [] },
    ]) {
      const { mv: c } = client([json(200, body)]);
      const err = await caught<APIError>(Promise.resolve(c.events.list()));
      expect(err).toBeInstanceOf(APIError);
      expect(err.code, JSON.stringify(body)).toBe('unexpected_response');
    }
    const { mv: c } = client([
      json(200, { data: [{ id: 'e1' }], next_cursor: 'c1', has_more: true }),
      json(200, { data: [{ id: 'e2' }], next_cursor: 'c1', has_more: true }),
    ]);
    const err = await caught<APIError>(
      (async () => {
        for await (const _e of c.events.list()) void _e;
      })(),
    );
    expect(err.code).toBe('unexpected_response');
  });
});
