// What an automation does and what became of a run's steps: the fields a newer server adds to
// Automation, AutomationRun and automation_run.finished, and the older server that sends none.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MagickVoice, isAutomationRunFinishedEvent } from '../src/index.js';
import type {
  Automation,
  AutomationInput,
  AutomationProblem,
  AutomationProblemCode,
  AutomationRun,
  AutomationRunStep,
  AutomationRunStepErrorCode,
  AutomationRunStepStatus,
  AutomationSource,
  AutomationStep,
  AutomationStepChannel,
  AutomationStepConnectionStatus,
  AutomationStepKind,
  AutomationStepTemplateStatus,
  MagickVoiceClient,
} from '../src/index.js';
import { FAKE_API_KEY, FAKE_AUTOMATIONS, FakeAutomations, FakeMagickVoice, startFakeServer } from '../src/testing/index.js';
import type { FakeServer } from '../src/testing/index.js';
import { json, stubFetch } from './helpers/fetch.js';

const NOW = new Date('2026-02-01T10:00:00.000Z');
const NEW_FIELDS = ['source', 'inputs', 'steps', 'ready', 'problems'];

const kind: AutomationStepKind = 'send';
const channel: AutomationStepChannel = 'whatsapp_personal';
const loggedOut: AutomationStepConnectionStatus = 'inactive';
const approved: AutomationStepTemplateStatus = 'approved';
const base = { step_id: null, depth: 0, label: null, arm: null, conditional: false, channel: null, connection: null, template: null, wait_seconds: null, reads: [] };
const steps: AutomationStep[] = [
  {
    ...base,
    index: 0,
    step_id: 's_wa',
    kind,
    channel,
    connection: { id: 'c1', name: 'Sales phone', address: '+919000000001', status: loggedOut },
    reads: ['customer_number', 'customer_name'],
  },
  { ...base, index: 1, step_id: 's_wait', kind: 'wait', wait_seconds: 172_800 },
  { ...base, index: 2, step_id: 's_branch', kind: 'branch', label: 'Will they pay?', reads: ['outcome_code'] },
  {
    ...base,
    index: 3,
    step_id: 's_mail',
    kind: 'send',
    depth: 1,
    arm: { id: 'arm_1', label: 'Will pay' },
    channel: 'email',
    connection: { id: 'c2', name: '', address: null, status: 'missing' },
    template: { name: 'Payment link', status: approved },
    reads: ['customer_email'],
  },
  { ...base, index: 4, step_id: 's_hook', kind: 'webhook', depth: 1, arm: { id: 'otherwise', label: null } },
];
const inputs: AutomationInput[] = [
  { name: 'customer_number', label: "Customer's number", steps: [0] },
  { name: 'order_ref', label: 'order_ref', steps: [] },
];
const problems: AutomationProblem[] = [
  { step: 0, code: 'connection_inactive' },
  { step: 3, code: 'unfilled_blank', blank: 'amount' },
];
const source: AutomationSource = 'agency_call';
const described: Partial<Automation> = { name: 'After a call', source, inputs, steps, ready: false, problems };

let server: FakeServer;
let mv: MagickVoice;
let fake: FakeMagickVoice;
beforeAll(async () => {
  server = await startFakeServer({ now: () => NOW });
  mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, sleep: async () => {} });
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  server.reset();
  fake = new FakeMagickVoice({ now: () => NOW });
});

const subjects: { name: string; client: () => MagickVoiceClient; state: () => FakeAutomations }[] = [
  { name: 'client + fake server', client: () => mv, state: () => server.automationState },
  { name: 'FakeMagickVoice', client: () => fake, state: () => fake.automationState },
];

const pending = (index: number, step_id: string, over: Partial<AutomationRunStep>): AutomationRunStep => ({
  index,
  step_id,
  kind: 'send',
  channel: null,
  status: 'pending',
  error_code: null,
  blank: null,
  connection_name: null,
  template_name: null,
  ...over,
});
const started: AutomationRunStep[] = [
  pending(0, 's_wa', { channel: 'whatsapp_personal', connection_name: 'Sales phone' }),
  pending(3, 's_mail', { channel: 'email', template_name: 'Payment link' }),
  pending(4, 's_hook', { kind: 'webhook' }),
];

describe.each(subjects)('automation steps ($name)', (s) => {
  const run = async (id: string): Promise<AutomationRun> => s.client().automations.run(id, { event_name: 'call.finished' }, { idempotencyKey: 'run_1' });
  const finished = async () => {
    const { data } = await s.client().events.list();
    expect(data).toHaveLength(1);
    const [event] = data;
    if (!isAutomationRunFinishedEvent(event)) throw new Error('not a finished run');
    return event.data;
  };

  it('get serves source, inputs, steps, ready and problems as scripted; the list only source', async () => {
    const added = s.state().addAutomation(described);
    expect(await s.client().automations.get(added.id)).toEqual({ ...added, ...described });
    const [first] = (await s.client().automations.list()).data;
    expect(first).toEqual({ id: added.id, name: 'After a call', status: 'active', event_names: null, sample_payload: null, updated_at: NOW.toISOString(), source: 'agency_call' });
    // ready: null (could not be checked) is served as null, not left out.
    s.state().updateAutomation(added.id, { ready: null, problems: [] });
    expect(await s.client().automations.get(added.id)).toMatchObject({ ready: null, problems: [] });
  });

  it('by default nothing new is served: no key on the automations, the run or the event', async () => {
    const id = FAKE_AUTOMATIONS[2]!.id;
    for (const a of [...(await s.client().automations.list()).data, await s.client().automations.get(id)]) {
      expect(Object.keys(a).filter((k) => NEW_FIELDS.includes(k))).toEqual([]);
    }
    const r = await run(id);
    s.state().setRunStatus(r.id, 'succeeded');
    const keys = ['automation_id', 'created_at', 'error', 'finished_at', 'id', 'status'];
    expect(Object.keys(r).sort()).toEqual(keys);
    expect(Object.keys(await s.client().automationRuns.get(r.id)).sort()).toEqual(keys);
    expect(Object.keys(await finished()).sort()).toEqual(['automation_id', 'error', 'event_name', 'finished_at', 'id', 'status']);
  });

  it('olderServer: everything scripted is left out, on the reads, the run and the event', async () => {
    const added = s.state().addAutomation(described);
    s.state().olderServer = true;
    for (const a of [...(await s.client().automations.list()).data, await s.client().automations.get(added.id)]) {
      expect(Object.keys(a).filter((k) => NEW_FIELDS.includes(k))).toEqual([]);
    }
    const r = await run(added.id);
    s.state().setRunSteps(r.id, [{ index: 0, status: 'sent' }]);
    s.state().setRunStatus(r.id, 'succeeded');
    for (const body of [r, await s.client().automationRuns.get(r.id), await finished()]) {
      expect(body).not.toHaveProperty('steps');
      expect(body).not.toHaveProperty('waiting_until');
    }
    s.state().olderServer = false;
    expect((await s.client().automationRuns.get(r.id)).steps).toHaveLength(3);
    s.state().olderServer = true;
    expect(s.state().reset().olderServer).toBe(false);
  });

  it('a run has one entry per send or webhook step, pending, with the index and names of the automation', async () => {
    const r = await run(s.state().addAutomation(described).id);
    expect(r.steps).toEqual(started);
    expect(r.waiting_until).toBeNull();
    expect(await s.client().automationRuns.get(r.id)).toEqual(r);
  });

  it('setRunSteps: a wait, then the finish puts the steps in the event; what never ran is skipped', async () => {
    const r = await run(s.state().addAutomation(described).id);
    s.state().setRunStatus(r.id, 'running');
    s.state().setRunSteps(r.id, [{ index: 0, status: 'sent' }, { index: 3, status: 'waiting' }], { waitingUntil: '2026-02-03T10:00:00Z' });
    const waiting = await s.client().automationRuns.get(r.id);
    expect(waiting.waiting_until).toBe('2026-02-03T10:00:00.000Z');
    expect(waiting.steps!.map((x) => x.status)).toEqual(['sent', 'waiting', 'pending']);
    s.state().setRunStatus(r.id, 'succeeded', { steps: [{ index: 3, status: 'failed', error_code: 'unfilled_blank', blank: 'customer_email' }] });
    const data = await finished();
    expect(data.status).toBe('succeeded');
    expect(data.waiting_until).toBeNull();
    expect(data.steps).toEqual([
      { ...started[0], status: 'sent' },
      { ...started[1], status: 'failed', error_code: 'unfilled_blank', blank: 'customer_email' },
      { ...started[2], status: 'skipped' },
    ]);
    expect(await s.client().automationRuns.get(r.id)).toMatchObject({ steps: data.steps, waiting_until: null });
  });

  it('a message that fails after the finish shows on the run read, not in the event already recorded', async () => {
    const r = await run(s.state().addAutomation(described).id);
    s.state().setRunStatus(r.id, 'succeeded', { steps: [{ index: 0, status: 'sent' }] });
    s.state().setRunSteps(r.id, [{ index: 0, status: 'failed', error_code: 'delivery_failed' }]);
    expect((await s.client().automationRuns.get(r.id)).steps![0]).toMatchObject({ status: 'failed', error_code: 'delivery_failed' });
    expect((await finished()).steps![0]).toMatchObject({ status: 'sent', error_code: null });
  });

  it('a run cancelled at its start has every step skipped', async () => {
    const r = await run(s.state().addAutomation({ ...described, event_names: ['other'] }).id);
    expect(r.status).toBe('cancelled');
    expect(r.steps!.map((x) => x.status)).toEqual(['skipped', 'skipped', 'skipped']);
  });

  it('an error code this SDK does not know reaches the caller as scripted', async () => {
    const newer = { step: 0, code: 'sender_quarantined' } as unknown as AutomationProblem;
    const added = s.state().addAutomation({ ...described, problems: [newer] });
    expect((await s.client().automations.get(added.id)).problems).toEqual([newer]);
    const r = await run(added.id);
    s.state().setRunSteps(r.id, [{ index: 0, status: 'failed', error_code: 'sender_quarantined' }]);
    expect((await s.client().automationRuns.get(r.id)).steps![0]!.error_code).toBe('sender_quarantined');
  });
});

describe('FakeAutomations.setRunSteps', () => {
  const start = (automations: FakeAutomations): string => {
    const r = automations.startRun(FAKE_AUTOMATIONS[2]!.id, { event_name: 'x' });
    if (!r.ok) throw new Error(r.code);
    return r.value.id;
  };

  it('gives steps to a run that had none, in index order; failed alone is step_failed, any other status clears it', () => {
    const a = new FakeAutomations({ now: () => NOW });
    const id = start(a);
    a.setRunSteps(id, [{ index: 2, kind: 'webhook' }, { index: 0, channel: 'email', status: 'failed' }]);
    expect(a.getRun(id)).toMatchObject({
      waiting_until: null,
      steps: [
        { index: 0, step_id: null, kind: 'send', channel: 'email', status: 'failed', error_code: 'step_failed' },
        { index: 2, kind: 'webhook', channel: null, status: 'pending', error_code: null },
      ],
    });
    a.setRunSteps(id, [{ index: 0, status: 'sent' }]);
    expect(a.getRun(id)!.steps![0]).toMatchObject({ channel: 'email', status: 'sent', error_code: null, blank: null });
    // A field given as undefined changes nothing.
    a.setRunSteps(id, [{ index: 0, status: undefined }]);
    expect(a.getRun(id)!.steps![0]!.status).toBe('sent');
  });

  it('refuses a bad index, an error on a step that did not fail, a wait on a finished run, an unknown run; nothing changes', () => {
    const a = new FakeAutomations({ now: () => NOW });
    const id = start(a);
    const before = a.getRun(id);
    for (const change of [{ index: -1 }, { index: 1.5 }, { index: 0, status: 'sent' as const, error_code: 'step_failed' }, { index: 0, blank: 'x' }]) {
      expect(() => a.setRunSteps(id, [change]), JSON.stringify(change)).toThrow(RangeError);
      expect(() => a.setRunStatus(id, 'succeeded', { steps: [change] }), JSON.stringify(change)).toThrow(RangeError);
    }
    expect(a.getRun(id)).toEqual(before);
    a.setRunStatus(id, 'succeeded');
    expect(() => a.setRunSteps(id, [], { waitingUntil: NOW })).toThrow(RangeError);
    expect(() => a.setRunSteps('nope', [])).toThrow(RangeError);
  });

  it('olderServer is an option too, and a reset returns to it', () => {
    const a = new FakeAutomations({ automations: [{ ...structuredClone(FAKE_AUTOMATIONS[0]!), ...described }], olderServer: true });
    const got = a.getAutomation(FAKE_AUTOMATIONS[0]!.id);
    expect(got.ok && got.value).not.toHaveProperty('steps');
    a.olderServer = false;
    expect(a.reset().olderServer).toBe(true);
  });
});

describe('the client passes on what it does not know', () => {
  const client = (body: unknown): MagickVoice => new MagickVoice(FAKE_API_KEY, { fetch: stubFetch([json(200, body)]).fetch, maxRetries: 0 });

  it('unknown fields, a step kind, a problem code and a step error code arrive as sent', async () => {
    const automation = {
      ...structuredClone(FAKE_AUTOMATIONS[0]!),
      ...described,
      steps: [{ ...steps[0], kind: 'sms_blast', retries_left: 3 }],
      problems: [{ step: 0, code: 'sender_quarantined', until: '2026-03-01' }],
      owner_team: { id: 't1' },
    };
    expect(await client(automation).automations.get('a1')).toEqual(automation);
    const page = { data: [automation], next_cursor: null, has_more: false };
    expect((await client(page).automations.list()).data).toEqual([automation]);
    const r = {
      id: 'b1',
      automation_id: 'a1',
      status: 'succeeded',
      error: null,
      created_at: NOW.toISOString(),
      finished_at: NOW.toISOString(),
      steps: [{ ...started[0], status: 'failed', error_code: 'sender_quarantined', attempts: 2 }],
      waiting_until: null,
      cost: 1,
    };
    expect(await client(r).automationRuns.get('b1')).toEqual(r);
  });

  it('the code unions are the ones the API lists', () => {
    const problemCodes: Record<AutomationProblemCode, true> = {
      connection_inactive: true,
      connection_missing: true,
      template_missing: true,
      template_not_approved: true,
      capability_disabled: true,
      unfilled_blank: true,
    };
    const stepCodes: Record<AutomationRunStepErrorCode, true> = {
      connection_inactive: true,
      connection_missing: true,
      template_missing: true,
      template_not_approved: true,
      recipient_missing: true,
      recipient_invalid: true,
      unfilled_blank: true,
      insufficient_credits: true,
      capability_disabled: true,
      provider_rejected: true,
      delivery_failed: true,
      step_failed: true,
    };
    const statuses: Record<AutomationRunStepStatus, true> = { pending: true, waiting: true, sent: true, failed: true, skipped: true };
    // The compiler is the check (npm run typecheck): a code added or dropped by the spec fails here.
    expect([Object.keys(problemCodes).length, Object.keys(stepCodes).length, Object.keys(statuses).length]).toEqual([6, 12, 5]);
  });
});
