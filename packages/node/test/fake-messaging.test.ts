import { describe, expect, it } from 'vitest';
import { ConflictError, MagickVoice, MagickVoiceConfigError, Page, PagePromise, ValidationError } from '../src/index.js';
import type { MagickVoiceClient, Scope, SendMessageParams } from '../src/index.js';
import {
  FAKE_API_KEY,
  FAKE_CONNECTIONS,
  FAKE_IDENTITY,
  FAKE_TEMPLATES,
  FakeMagickVoice,
  FakeMessaging,
  startFakeServer,
} from '../src/testing/index.js';
import { caught } from './helpers/fetch.js';

const NOW = new Date('2026-03-01T09:30:00.000Z');
const BUSINESS = FAKE_CONNECTIONS[0]!.id;
const welcome: SendMessageParams = {
  connection_id: BUSINESS,
  to: '+919876543210',
  template: { name: 'welcome', language: 'en' },
};

/** Code written against the interface, as an app would. */
async function remind(client: MagickVoiceClient, key: string) {
  const page = await client.connections.list({ channel: 'whatsapp' });
  const connection = page.data.find((c) => c.status === 'active');
  return client.messages.send({ ...welcome, connection_id: connection!.id }, { idempotencyKey: key });
}

describe('FakeMagickVoice messaging', () => {
  it('serves the same resources as the client, and records each call', async () => {
    const fake = new FakeMagickVoice({ now: () => NOW });
    const msg = await remind(fake, 'k1');
    expect(msg).toMatchObject({ status: 'queued', connection_id: BUSINESS, created_at: NOW.toISOString() });
    expect(fake.calls.map((c) => c.method)).toEqual(['connections.list', 'messages.send']);
    expect(fake.calls[0]).toMatchObject({ params: { channel: 'whatsapp' } });
    expect(fake.calls[1]).toMatchObject({ idempotencyKey: 'k1', body: { to: '+919876543210' } });
    expect(await fake.templates.get(FAKE_TEMPLATES[1]!.id)).toEqual(FAKE_TEMPLATES[1]);
    expect((await fake.connections.get(BUSINESS)).requestId).toMatch(/^req_fake_/);
  });

  it('pages lazily, one recorded call per page', async () => {
    const fake = new FakeMagickVoice();
    const pager = fake.connections.list({ limit: 1 });
    expect(pager).toBeInstanceOf(PagePromise);
    expect(fake.calls).toHaveLength(0);
    const ids = [];
    for await (const c of pager) ids.push(c.id);
    expect(ids).toHaveLength(3);
    expect(fake.calls.map((c) => c.params)).toEqual([
      { limit: 1 },
      { limit: 1, cursor: expect.any(String) },
      { limit: 1, cursor: expect.any(String) },
    ]);
    expect(await fake.templates.list()).toBeInstanceOf(Page);
  });

  it('honours idempotency: a replay, and idempotency_key_reused for another body', async () => {
    const fake = new FakeMagickVoice();
    const first = await fake.messages.send(welcome, { idempotencyKey: 'same' });
    const again = await fake.messages.send(structuredClone(welcome), { idempotencyKey: 'same' });
    expect(again).toEqual(first);
    expect([first.idempotentReplayed, again.idempotentReplayed]).toEqual([false, true]);
    const err = await caught<ConflictError>(fake.messages.send({ ...welcome, to: '+919876543299' }, { idempotencyKey: 'same' }));
    expect(err).toBeInstanceOf(ConflictError);
    expect(err).toMatchObject({ code: 'idempotency_key_reused', status: 409, retryable: false });
    expect(fake.messaging.messages).toHaveLength(1);
    // Without a key, each call gets its own.
    const a = await fake.messages.send(welcome);
    const b = await fake.messages.send(welcome);
    expect(a.idempotencyKey).not.toBe(b.idempotencyKey);
    expect(fake.messaging.messages).toHaveLength(3);
  });

  it('refuses as the API does: 400 shape (not stored), 422 with details (stored), 402 (released)', async () => {
    const fake = new FakeMagickVoice();
    await expect(fake.messages.send({ ...welcome, text: 'x' } as never, { idempotencyKey: 'a' })).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    });
    await expect(fake.messages.send(welcome, { idempotencyKey: 'a' })).resolves.toMatchObject({ status: 'queued' });

    const bad = { ...welcome, template: { name: 'payment_reminder', language: 'en', variables: { amount: '1' } } };
    const err = await caught<ValidationError>(fake.messages.send(bad, { idempotencyKey: 'b' }));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.details).toEqual({ reason: 'missing_variables', field: 'template.variables', variables: ['customer_name', 'button.0.1'] });
    fake.messaging.updateTemplate(FAKE_TEMPLATES[0]!.id, { parameters: [] });
    await expect(fake.messages.send(bad, { idempotencyKey: 'b' })).rejects.toMatchObject({ details: { reason: 'missing_variables' } });

    fake.messaging.setCredits(0);
    await expect(fake.messages.send(welcome, { idempotencyKey: 'c' })).rejects.toMatchObject({ code: 'insufficient_credits', status: 402 });
    fake.messaging.setCredits(null);
    await expect(fake.messages.send(welcome, { idempotencyKey: 'c' })).resolves.toMatchObject({ status: 'queued' });
  });

  it('failNext can target one method; the scopes come from the identity', async () => {
    const fake = new FakeMagickVoice().failNext('validation_failed', {
      method: 'messages.send',
      details: { reason: 'rejected_by_provider' },
    });
    await expect(fake.me()).resolves.toBeTruthy();
    await expect(fake.connections.list()).resolves.toBeInstanceOf(Page);
    await expect(fake.messages.send(welcome)).rejects.toMatchObject({ details: { reason: 'rejected_by_provider' } });
    await expect(fake.messages.send(welcome)).resolves.toBeTruthy();

    fake.setIdentity({ ...structuredClone(FAKE_IDENTITY), scopes: ['messaging.read'] });
    await expect(fake.messages.send(welcome)).rejects.toMatchObject({ code: 'permission_denied', status: 403 });
    await expect(fake.messages.list()).resolves.toBeInstanceOf(Page);
  });

  it('a test moves the status; get and list see it', async () => {
    const fake = new FakeMagickVoice({ now: () => NOW });
    const { id } = await fake.messages.send(welcome);
    fake.messaging.setMessageStatus(id, 'delivered', { at: '2026-03-01T09:31:00Z' });
    // A skipped step's timestamp stays null: Master sets only the one pushed.
    expect(await fake.messages.get(id)).toMatchObject({
      status: 'delivered',
      sent_at: null,
      delivered_at: '2026-03-01T09:31:00.000Z',
      read_at: null,
      updated_at: '2026-03-01T09:31:00.000Z',
    });
    expect((await fake.messages.list({ status: 'delivered' })).data.map((m) => m.id)).toEqual([id]);
    await expect(fake.messages.get('nope')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('reset forgets calls, keys and messages', async () => {
    const fake = new FakeMagickVoice();
    await fake.messages.send(welcome, { idempotencyKey: 'r' });
    fake.reset();
    expect(fake.calls).toEqual([]);
    expect(fake.messaging.messages).toEqual([]);
    const again = await fake.messages.send({ ...welcome, to: '+919876543299' }, { idempotencyKey: 'r' });
    expect(again.idempotentReplayed).toBe(false);
  });
});

describe('FakeMessaging', () => {
  it('starts from the documented fixtures and returns copies', () => {
    const m = new FakeMessaging();
    expect(m.connections).toEqual(FAKE_CONNECTIONS);
    expect(m.templates).toEqual(FAKE_TEMPLATES);
    m.connections[0]!.status = 'inactive';
    expect(m.connections[0]!.status).toBe('active');
    expect(Object.isFrozen(FAKE_TEMPLATES[0]!.parameters[0])).toBe(true);
  });

  it('add, update and remove; reset restores the start and restarts ids', () => {
    const m = new FakeMessaging({ now: () => NOW, credits: 2 });
    const c = m.addConnection({ channel: 'whatsapp_personal' });
    expect(c).toMatchObject({ channel: 'whatsapp_personal', status: 'active', created_at: NOW.toISOString() });
    expect(c.id).toMatch(/^c0000000-0000-4000-8000-\d{12}$/);
    expect(() => m.addConnection({ id: c.id })).toThrow(RangeError);
    m.updateConnection(c.id, { name: 'Renamed' });
    expect(m.connections.find((x) => x.id === c.id)!.name).toBe('Renamed');
    m.removeConnection(c.id);
    expect(() => m.updateConnection(c.id, {})).toThrow(RangeError);
    const t = m.addTemplate({ name: 'x' });
    m.removeTemplate(t.id);
    expect(m.addMessage({ status: 'sent' }).id).toBe('3e000000-0000-4000-8000-000000000004');
    m.setCredits(0);
    m.reset();
    expect(m.connections).toEqual(FAKE_CONNECTIONS);
    expect(m.messages).toEqual([]);
    expect(m.credits).toBe(2);
    expect(m.addMessage().id).toBe('3e000000-0000-4000-8000-000000000001');
  });

  it('status only moves forward', () => {
    const m = new FakeMessaging();
    const { id } = m.addMessage();
    expect(m.setMessageStatus(id, 'sent').status).toBe('sent');
    expect(() => m.setMessageStatus(id, 'queued')).toThrow(RangeError);
    expect(() => m.setMessageStatus(id, 'sent')).toThrow(RangeError);
    expect(() => m.setMessageStatus(id, 'read', { failure: 'unknown' })).toThrow(RangeError);
    expect(() => m.setMessageStatus(id, 'failed', { failure: 'nope' as never })).toThrow(RangeError);
    const failed = m.setMessageStatus(id, 'failed', { failure: { code: 'template_paused', message: 'Paused.' } });
    expect(failed.failure).toEqual({ code: 'template_paused', message: 'Paused.' });
    expect(() => m.setMessageStatus(id, 'read')).toThrow(RangeError);
    expect(() => m.setMessageStatus('missing', 'sent')).toThrow(RangeError);
  });

  it('lists refuse unknown parameters, bad limits and cursors, naming the fields as Master does', () => {
    const m = new FakeMessaging();
    const fields = (outcome: unknown) => (outcome as { details?: { fields?: string[] } }).details?.fields;
    expect(m.listConnections({ foo: '1' })).toMatchObject({ ok: false, status: 400, code: 'invalid_request' });
    expect(fields(m.listConnections({ foo: '1' }))).toEqual(['(body)']);
    expect(fields(m.listConnections({ limit: '101' }))).toEqual(['limit']);
    expect(fields(m.listConnections({ limit: '1.5' }))).toEqual(['limit']);
    expect(fields(m.listConnections({ limit: 'abc' }))).toEqual(['limit']);
    expect(m.listTemplates({ cursor: 'garbage!' })).toMatchObject({ ok: false, details: { fields: ['cursor'] } });
    expect(m.listTemplates({ cursor: 'Z2FyYmFnZQ' })).toMatchObject({ ok: false, details: { fields: ['cursor'] } });
    expect(fields(m.listMessages({ connection_id: 'x', status: 'bogus', to: '1' }))).toEqual(['connection_id', 'status', 'to']);
    expect(fields(m.listConnections({ channel: 'sms' }))).toEqual(['channel']);
    expect(m.listConnections({ limit: '100' })).toMatchObject({ ok: true, value: { next_cursor: null } });
  });

  it('limit: blank is the default 25, and 1.0 is 1, as Master coerces it', () => {
    const m = new FakeMessaging();
    for (let i = 0; i < 30; i++) m.addMessage();
    const blank = m.listMessages({ limit: '' });
    expect(blank.ok && blank.value.data.length).toBe(25);
    const spaces = m.listMessages({ limit: '  ' });
    expect(spaces.ok && spaces.value.data.length).toBe(25);
    const one = m.listMessages({ limit: '1.0' });
    expect(one.ok && one.value.data.length).toBe(1);
  });

  it('the cursor is a keyset: a message added between pages is neither repeated nor skipped', () => {
    let t = 0;
    const m = new FakeMessaging({ now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, t++)) });
    const first = [m.addMessage(), m.addMessage(), m.addMessage(), m.addMessage()];
    const page1 = m.listMessages({ limit: '2' });
    if (!page1.ok) throw new Error('page 1');
    expect(page1.value.data.map((x) => x.id)).toEqual([first[3]!.id, first[2]!.id]);
    m.addMessage(); // newer than everything: belongs before page 1, so it must not appear on page 2
    const page2 = m.listMessages({ limit: '2', cursor: page1.value.next_cursor! });
    if (!page2.ok) throw new Error('page 2');
    expect(page2.value.data.map((x) => x.id)).toEqual([first[1]!.id, first[0]!.id]);
    expect(page2.value.next_cursor).toBeNull();
  });

  it('same created_at: the id breaks the tie, newest (highest) id first', () => {
    const m = new FakeMessaging({ now: () => new Date('2026-01-01T00:00:00Z') });
    const ids = [m.addMessage().id, m.addMessage().id, m.addMessage().id];
    const p1 = m.listMessages({ limit: '1' });
    if (!p1.ok) throw new Error('p1');
    const p2 = m.listMessages({ limit: '5', cursor: p1.value.next_cursor! });
    if (!p2.ok) throw new Error('p2');
    expect([...p1.value.data, ...p2.value.data].map((x) => x.id)).toEqual([...ids].reverse());
  });
});

describe('FakeMagickVoice: the replay window and a send s 429', () => {
  it('after 24 h the same key and body is the original message, replayed, at no cost', async () => {
    let at = Date.parse('2026-03-01T00:00:00Z');
    const fake = new FakeMagickVoice({ now: () => new Date(at), messaging: { credits: 2 } });
    const first = await fake.messages.send(welcome, { idempotencyKey: 'w-1' });
    at += 24 * 60 * 60 * 1000;
    const later = await fake.messages.send(welcome, { idempotencyKey: 'w-1' });
    expect([later.id, later.idempotentReplayed]).toEqual([first.id, true]);
    expect(fake.messaging.credits).toBe(1);
    // Within the new window the key holds that body; after it, another body is a new send.
    await expect(fake.messages.send({ ...welcome, to: '+919876543299' }, { idempotencyKey: 'w-1' })).rejects.toMatchObject({
      code: 'idempotency_key_reused',
    });
    at += 24 * 60 * 60 * 1000;
    const other = await fake.messages.send({ ...welcome, to: '+919876543299' }, { idempotencyKey: 'w-1' });
    expect(other.idempotentReplayed).toBe(false);
    expect(fake.messaging.credits).toBe(0);
  });

  it('failNext refuses a method the fake does not have (the old messages.retrieve included)', () => {
    const fake = new FakeMagickVoice();
    expect(() => fake.failNext('not_found', { method: 'messages.retrieve' as never })).toThrow(RangeError);
    expect(() => fake.failNext('not_found', { method: 'nope' as never })).toThrow(/unknown method "nope"/);
    expect(() => fake.failNext('not_found', { method: 'automationRuns.get' })).not.toThrow();
  });

  it('failNext rate_limited defaults retryAfter to 30 on a send only', async () => {
    const fake = new FakeMagickVoice()
      .failNext('rate_limited', { method: 'messages.send' })
      .failNext('rate_limited', { method: 'me' })
      .failNext('rate_limited', { method: 'messages.send', retryAfter: 2 });
    await expect(fake.messages.send(welcome)).rejects.toMatchObject({ code: 'rate_limited', retryAfter: 30 });
    await expect(fake.me()).rejects.toMatchObject({ code: 'rate_limited', retryAfter: null });
    await expect(fake.messages.send(welcome)).rejects.toMatchObject({ retryAfter: 2 });
  });
});

describe('review fixes', () => {
  it('a send never reuses an id seeded through the options or addMessage({ id })', async () => {
    const seededId = '3e000000-0000-4000-8000-000000000001';
    const m = new FakeMessaging({ messages: [{ ...new FakeMessaging().addMessage(), id: seededId }] });
    m.addMessage({ id: '3e000000-0000-4000-8000-000000000002' });
    const sent = m.send({ connection_id: BUSINESS, to: '+919876543210', template: { name: 'welcome', language: 'en' } });
    expect(sent.ok && sent.value.id).toBe('3e000000-0000-4000-8000-000000000003');
    expect(new Set(m.messages.map((x) => x.id)).size).toBe(3);
    // The same through the in-memory client, and for added connections and templates.
    const fake = new FakeMagickVoice({ messaging: { messages: [{ ...m.messages[0]!, id: seededId }] } });
    expect((await fake.messages.send(welcome)).id).not.toBe(seededId);
    const c = new FakeMessaging({ connections: [{ ...FAKE_CONNECTIONS[0]!, id: 'c0000000-0000-4000-8000-000001000001' }] });
    expect(c.addConnection().id).toBe('c0000000-0000-4000-8000-000001000002');
    const t = new FakeMessaging({ templates: [{ ...FAKE_TEMPLATES[0]!, id: '7e000000-0000-4000-8000-000001000001' }] });
    expect(t.addTemplate().id).not.toBe('7e000000-0000-4000-8000-000001000001');
  });

  it('addMessage defaults to the fake s own first connection', () => {
    const own = { ...FAKE_CONNECTIONS[1]!, id: 'c0000000-0000-4000-8000-0000000000aa' };
    const m = new FakeMessaging({ connections: [own] });
    expect(m.addMessage()).toMatchObject({ connection_id: own.id, channel: 'whatsapp_personal' });
  });

  it('FakeMagickVoice validates and hashes the body as JSON sends it (undefined fields dropped)', async () => {
    const fake = new FakeMagickVoice();
    const first = await fake.messages.send({ ...welcome, extra: undefined } as SendMessageParams, { idempotencyKey: 'u' });
    const again = await fake.messages.send(welcome, { idempotencyKey: 'u' });
    expect([again.id, again.idempotentReplayed]).toEqual([first.id, true]);
    expect(fake.calls[0]!.body).toEqual(welcome);
  });

  it('a list filter that is not a string, number or boolean is refused before anything is sent', () => {
    const fake = new FakeMagickVoice();
    expect(() => fake.messages.list({ status: ['queued', 'sent'] } as never)).toThrow(MagickVoiceConfigError);
    expect(() => fake.connections.list({ channel: { a: 1 } } as never)).toThrow(MagickVoiceConfigError);
    expect(fake.calls).toHaveLength(0);
  });

  it('past the window the checks run first: an inactive connection is 422, not the original message', async () => {
    let at = Date.parse('2026-03-01T00:00:00Z');
    const fake = new FakeMagickVoice({ now: () => new Date(at) });
    await fake.messages.send(welcome, { idempotencyKey: 'late' });
    at += 24 * 60 * 60 * 1000;
    fake.messaging.updateConnection(BUSINESS, { status: 'inactive' });
    await expect(fake.messages.send(welcome, { idempotencyKey: 'late' })).rejects.toMatchObject({
      code: 'validation_failed',
      details: { reason: 'connection_inactive' },
    });
  });
});

describe('FakeMagickVoice shares the API idempotency rules with the server fake', () => {
  it('a scripted 422 on a send is stored under its key and replayed, as the API does', async () => {
    const fake = new FakeMagickVoice().failNext('validation_failed', {
      method: 'messages.send',
      details: { reason: 'rejected_by_provider' },
    });
    const first = await caught<ValidationError>(fake.messages.send(welcome, { idempotencyKey: 'scripted-422' }));
    expect(first.details).toEqual({ reason: 'rejected_by_provider' });
    // The same key and body: the stored 422 again, with a new request id; nothing sent.
    const again = await caught<ValidationError>(fake.messages.send(welcome, { idempotencyKey: 'scripted-422' }));
    expect(again).toBeInstanceOf(ValidationError);
    expect(again).toMatchObject({ code: 'validation_failed', status: 422, details: { reason: 'rejected_by_provider' } });
    expect(again.requestId).not.toBe(first.requestId);
    await expect(fake.messages.send({ ...welcome, to: '+919876543299' }, { idempotencyKey: 'scripted-422' })).rejects.toMatchObject({
      code: 'idempotency_key_reused',
    });
    expect(fake.messaging.messages).toHaveLength(0);
  });

  it('a replay never takes a queued error; a scripted 5xx, 429 or 402 releases the key', async () => {
    const fake = new FakeMagickVoice();
    await fake.messages.send(welcome, { idempotencyKey: 'r1' });
    fake.failNext('internal_error', { method: 'messages.send' });
    const replay = await fake.messages.send(welcome, { idempotencyKey: 'r1' });
    expect(replay.idempotentReplayed).toBe(true);
    // The queued error is still there for the next send that holds a claim, and it releases it.
    await expect(fake.messages.send(welcome, { idempotencyKey: 'r2' })).rejects.toMatchObject({ code: 'internal_error' });
    fake.failNext('rate_limited', { method: 'messages.send' }).failNext('insufficient_credits', { method: 'messages.send' });
    await expect(fake.messages.send(welcome, { idempotencyKey: 'r2' })).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(fake.messages.send(welcome, { idempotencyKey: 'r2' })).rejects.toMatchObject({ code: 'insufficient_credits' });
    const sent = await fake.messages.send(welcome, { idempotencyKey: 'r2' });
    expect(sent.idempotentReplayed).toBe(false);
  });

  it('the key space is per API key, as the API s', async () => {
    const other = 'mvk_live_' + 'b'.repeat(40);
    const a = new FakeMagickVoice({ apiKey: other });
    await a.messages.send(welcome, { idempotencyKey: 'k' });
    await expect(a.messages.send({ ...welcome, to: '+919876543299' }, { idempotencyKey: 'k' })).rejects.toMatchObject({
      code: 'idempotency_key_reused',
    });
  });
});

describe('FakeMagickVoice reads need messaging.read', () => {
  it('every read is PermissionDeniedError with required_scope without it', async () => {
    const fake = new FakeMagickVoice({ identity: { ...structuredClone(FAKE_IDENTITY), scopes: ['messaging.send'] } });
    for (const call of [
      () => fake.connections.list(),
      () => fake.connections.get(BUSINESS),
      () => fake.templates.list(),
      () => fake.templates.get(FAKE_TEMPLATES[0]!.id),
      () => fake.messages.list(),
      () => fake.messages.get('3e000000-0000-4000-8000-000000000001'),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'permission_denied', details: { required_scope: 'messaging.read' } });
    }
  });
});

describe('both fakes take a queued error only after the scope and body checks', () => {
  /** One script, run against FakeMagickVoice and against the real client over startFakeServer. */
  async function script(client: MagickVoiceClient, queue: (code: 'rate_limited') => void, setScopes: (s: Scope[]) => void) {
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: { code: string; status: number }) => `${e.status} ${e.code}`,
      );
    const seen: string[] = [];
    setScopes(['messaging.send']);
    queue('rate_limited');
    for (const call of [
      () => client.connections.list(),
      () => client.connections.get(BUSINESS),
      () => client.templates.list(),
      () => client.templates.get(FAKE_TEMPLATES[0]!.id),
      () => client.messages.list(),
      () => client.messages.get('3e000000-0000-4000-8000-000000000001'),
    ]) {
      seen.push(await outcome(Promise.resolve(call())));
    }
    setScopes(['messaging.send', 'messaging.read']);
    // A send the request schema refuses leaves the queued error queued too.
    seen.push(await outcome(client.messages.send({} as SendMessageParams)));
    // The first call that passes its checks takes it.
    seen.push(await outcome(Promise.resolve(client.connections.list())));
    seen.push(await outcome(Promise.resolve(client.connections.list())));
    return seen;
  }
  const want = [
    ...Array<string>(6).fill('403 permission_denied'),
    '400 invalid_request',
    '429 rate_limited',
    'ok',
  ];

  it('FakeMagickVoice', async () => {
    const fake = new FakeMagickVoice();
    const seen = await script(
      fake,
      (code) => fake.failNext(code),
      (scopes) => fake.setIdentity({ ...structuredClone(FAKE_IDENTITY), scopes }),
    );
    expect(seen).toEqual(want);
  });

  it('startFakeServer, through the real client', async () => {
    const server = await startFakeServer();
    try {
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, maxRetries: 0 });
      const seen = await script(
        mv,
        (code) => server.enqueueError(code),
        (scopes) => server.setIdentity({ ...structuredClone(FAKE_IDENTITY), scopes }),
      );
      expect(seen).toEqual(want);
    } finally {
      await server.close();
    }
  });
});
