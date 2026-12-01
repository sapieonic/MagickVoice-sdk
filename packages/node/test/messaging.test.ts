import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ConflictError,
  InsufficientCreditsError,
  MagickVoice,
  MagickVoiceConfigError,
  NotFoundError,
  Page,
  PagePromise,
  PermissionDeniedError,
  SEND_MESSAGE_VALIDATION_REASONS,
  ValidationError,
} from '../src/index.js';
import type { SendMessageParams } from '../src/index.js';
import { FAKE_API_KEY, FAKE_CONNECTIONS, FAKE_IDENTITY, FAKE_TEMPLATES, startFakeServer } from '../src/testing/index.js';
import type { FakeServer } from '../src/testing/index.js';
import { caught } from './helpers/fetch.js';

const NOW = new Date('2026-02-01T10:00:00.000Z');
const [BUSINESS, PERSONAL, INACTIVE] = FAKE_CONNECTIONS.map((c) => c.id) as [string, string, string];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const reminder: SendMessageParams = {
  connection_id: BUSINESS,
  to: '+919876543210',
  template: {
    name: 'payment_reminder',
    language: 'en',
    variables: { customer_name: 'Asha', amount: '1,250', 'button.0.1': 'inv-9' },
  },
};

let server: FakeServer;
let mv: MagickVoice;
let delays: number[];

beforeAll(async () => {
  server = await startFakeServer({ now: () => NOW });
  mv = new MagickVoice(FAKE_API_KEY, {
    baseUrl: server.url,
    sleep: async (ms) => {
      delays.push(ms);
    },
    random: () => 0.5,
  });
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  server.reset();
  server.setIdentity(structuredClone(FAKE_IDENTITY));
  delays = [];
});

describe('connections', () => {
  it('list: for await walks every page, newest first, sending the cursor and filters', async () => {
    const ids: string[] = [];
    for await (const c of mv.connections.list({ limit: 2 })) ids.push(c.id);
    expect(ids).toEqual([INACTIVE, PERSONAL, BUSINESS]);
    expect(server.requests.map((r) => [r.path, r.query])).toEqual([
      ['/integrations/v1/connections', { limit: '2' }],
      ['/integrations/v1/connections', { limit: '2', cursor: expect.stringMatching(/^[A-Za-z0-9_-]+$/) }],
    ]);
    const business = [];
    for await (const c of mv.connections.list({ channel: 'whatsapp' })) business.push(c.channel);
    expect(business).toEqual(['whatsapp', 'whatsapp']);
  });

  it('list is lazy: nothing is requested until it is awaited or iterated', async () => {
    const pager = mv.connections.list();
    expect(pager).toBeInstanceOf(PagePromise);
    await new Promise((r) => setTimeout(r, 20));
    expect(server.requests).toHaveLength(0);
    const page = await pager;
    expect(page).toBeInstanceOf(Page);
    expect(page.requestId).toBe('req_fake_000001');
    expect(server.requests).toHaveLength(1);
    // A pager nobody awaits leaves no unhandled rejection behind, even against a failing server.
    server.setIdentity({ ...structuredClone(FAKE_IDENTITY), scopes: [] });
    mv.messages.list();
    mv.templates.list();
    await new Promise((r) => setTimeout(r, 20));
    expect(server.requests).toHaveLength(1);
  });

  it('get answers the connection with its request id; an unknown id is NotFoundError', async () => {
    const c = await mv.connections.get(PERSONAL);
    expect(c).toEqual(FAKE_CONNECTIONS[1]);
    expect(c.requestId).toBe('req_fake_000001');
    const err = await caught<NotFoundError>(mv.connections.get('c0000000-0000-4000-8000-00000000ffff'));
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err).toMatchObject({ code: 'not_found', status: 404, retryable: false });
  });

  it('get encodes the id into the path and refuses an empty one before sending', async () => {
    await expect(mv.connections.get('a/b?c')).rejects.toBeInstanceOf(NotFoundError);
    expect(server.requests[0]!.path).toBe('/integrations/v1/connections/a%2Fb%3Fc');
    await expect(mv.connections.get('')).rejects.toBeInstanceOf(MagickVoiceConfigError);
    await expect(mv.messages.get(undefined as unknown as string)).rejects.toBeInstanceOf(MagickVoiceConfigError);
    // A list's params are checked when it is made (it sends nothing until awaited).
    expect(() => mv.connections.list('x' as never)).toThrow(MagickVoiceConfigError);
    expect(server.requests).toHaveLength(1);
  });

  it('messages.retrieve was renamed to messages.get (breaking): the old name is gone', async () => {
    expect('retrieve' in mv.messages).toBe(false);
    expect((mv.messages as unknown as Record<string, unknown>).retrieve).toBeUndefined();
    expect(typeof mv.messages.get).toBe('function');
  });

  it('every get refuses "." and ".." before sending (the URL parser would collapse them onto another route)', async () => {
    for (const id of ['.', '..']) {
      for (const get of [
        () => mv.connections.get(id),
        () => mv.templates.get(id),
        () => mv.messages.get(id),
      ]) {
        const err = await caught<MagickVoiceConfigError>(get());
        expect(err).toBeInstanceOf(MagickVoiceConfigError);
        expect(err.message).toMatch(/must not be "\." or "\.\."/);
      }
    }
    // Dots inside an id are still one encoded segment.
    await expect(mv.connections.get('...')).rejects.toBeInstanceOf(NotFoundError);
    await expect(mv.connections.get('.x')).rejects.toBeInstanceOf(NotFoundError);
    expect(server.requests.map((r) => r.path)).toEqual(['/integrations/v1/connections/...', '/integrations/v1/connections/.x']);
  });
});

describe('templates', () => {
  it('list filters by status and language; get gives the parameters and their variables', async () => {
    const approved = [];
    for await (const t of mv.templates.list({ status: 'approved', language: 'en' })) approved.push(t.name);
    expect(approved).toEqual(['order_update', 'welcome', 'payment_reminder']);
    const t = await mv.templates.get(FAKE_TEMPLATES[0]!.id);
    expect(t.parameters.map((p) => p.variable)).toEqual(['customer_name', 'amount', 'button.0.1']);
    expect(t.requestId).toMatch(/^req_fake_/);
  });

  it('a bad filter is the API 400 invalid_request', async () => {
    const err = await caught<ValidationError>(mv.templates.list({ status: 'nope' as never }));
    expect(err).toMatchObject({ code: 'invalid_request', status: 400 });
    await expect(mv.messages.list({ limit: 0 })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(mv.messages.list({ to: '98765' })).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('messages.send', () => {
  it('sends a template: 201 queued, with the request id, the key sent and no replay', async () => {
    const msg = await mv.messages.send(reminder);
    expect(msg).toEqual({
      id: '3e000000-0000-4000-8000-000000000001',
      connection_id: BUSINESS,
      channel: 'whatsapp',
      to: '+919876543210',
      type: 'template',
      template: { name: 'payment_reminder', language: 'en' },
      status: 'queued',
      failure: null,
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      sent_at: null,
      delivered_at: null,
      read_at: null,
      failed_at: null,
    });
    expect(msg.requestId).toBe('req_fake_000001');
    expect(msg.idempotentReplayed).toBe(false);
    expect(msg.idempotencyKey).toMatch(UUID);
    // Metadata is non-enumerable: the object is the body.
    expect(Object.keys(msg)).not.toContain('idempotencyKey');
    const [req] = server.requests;
    expect(req).toMatchObject({ method: 'POST', path: '/integrations/v1/messages' });
    expect(req!.headers['idempotency-key']).toBe(msg.idempotencyKey);
    expect(JSON.parse(req!.body)).toEqual(reminder);
    expect(server.messaging.messages).toHaveLength(1);
  });

  it('sends free text on a personal number', async () => {
    const msg = await mv.messages.send({ connection_id: PERSONAL, to: '+14155550100', text: 'Hello' }, { idempotencyKey: 'text-1' });
    expect(msg).toMatchObject({ type: 'text', template: null, channel: 'whatsapp_personal' });
    expect(msg.idempotencyKey).toBe('text-1');
  });

  it('the same key and body again is the stored message, with idempotentReplayed', async () => {
    const first = await mv.messages.send(reminder, { idempotencyKey: 'reminder-42' });
    const again = await mv.messages.send(structuredClone(reminder), { idempotencyKey: 'reminder-42' });
    expect(again).toEqual(first);
    expect(again.idempotentReplayed).toBe(true);
    expect(again.requestId).not.toBe(first.requestId);
    expect(server.messaging.messages).toHaveLength(1);
  });

  it('the same key with another body is ConflictError idempotency_key_reused, never retried', async () => {
    await mv.messages.send(reminder, { idempotencyKey: 'reminder-43' });
    const err = await caught<ConflictError>(
      mv.messages.send({ ...reminder, to: '+919876543211' }, { idempotencyKey: 'reminder-43' }),
    );
    expect(err).toBeInstanceOf(ConflictError);
    expect(err).toMatchObject({ code: 'idempotency_key_reused', status: 409, retryable: false });
    expect(server.requests).toHaveLength(2);
    expect(server.messaging.messages).toHaveLength(1);
  });

  it('every retry resends the same key and body (5xx, reset, 429 with Retry-After)', async () => {
    const path = '/integrations/v1/messages';
    server.enqueueError('service_unavailable', { method: 'POST', path });
    server.enqueue({ reset: true, method: 'POST', path });
    const msg = await mv.messages.send(reminder, { maxRetries: 3 });
    expect(server.requests).toHaveLength(3);
    expect(new Set(server.requests.map((r) => r.headers['idempotency-key']))).toEqual(new Set([msg.idempotencyKey]));
    expect(new Set(server.requests.map((r) => r.body)).size).toBe(1);
    expect(delays).toEqual([250, 500]);
    expect(server.messaging.messages).toHaveLength(1);

    server.reset();
    delays = [];
    server.enqueueError('rate_limited', { method: 'POST', path, retryAfter: 2 });
    const second = await mv.messages.send(reminder, { idempotencyKey: 'rl-1' });
    expect(delays).toEqual([2000]);
    expect(server.requests.map((r) => r.headers['idempotency-key'])).toEqual(['rl-1', 'rl-1']);
    expect(second.idempotentReplayed).toBe(false);
  });

  it('maxRetries: 0 makes exactly one attempt, per call and on the client', async () => {
    server.enqueueError('internal_error', { method: 'POST', path: '/integrations/v1/messages' });
    await expect(mv.messages.send(reminder, { maxRetries: 0 })).rejects.toMatchObject({ code: 'internal_error', retryable: true });
    expect(server.requests).toHaveLength(1);
    const once = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, maxRetries: 0 });
    server.enqueueError('service_unavailable', { method: 'POST', path: '/integrations/v1/messages' });
    await expect(once.messages.send(reminder)).rejects.toMatchObject({ code: 'service_unavailable' });
    expect(server.requests).toHaveLength(2);
    expect(server.messaging.messages).toHaveLength(0);
  });

  it('refuses a bad idempotency key or a non-object body before sending', async () => {
    await expect(mv.messages.send(reminder, { idempotencyKey: '' })).rejects.toBeInstanceOf(MagickVoiceConfigError);
    await expect(mv.messages.send(reminder, { idempotencyKey: 'é' })).rejects.toBeInstanceOf(MagickVoiceConfigError);
    await expect(mv.messages.send(null as never)).rejects.toBeInstanceOf(MagickVoiceConfigError);
    expect(server.requests).toHaveLength(0);
  });

  describe('422 validation_failed: each details.reason', () => {
    const cases: [string, SendMessageParams, Record<string, unknown>][] = [
      ['connection_inactive', { ...reminder, connection_id: INACTIVE }, { reason: 'connection_inactive' }],
      ['text_not_supported', { connection_id: BUSINESS, to: '+919876543210', text: 'Hi' }, { reason: 'text_not_supported', field: 'text' }],
      ['template_not_supported', { ...reminder, connection_id: PERSONAL }, { reason: 'template_not_supported', field: 'template' }],
      ['template_not_found', { ...reminder, template: { name: 'nope', language: 'en' } }, { reason: 'template_not_found', field: 'template' }],
      ['template_not_found (language)', { ...reminder, template: { ...reminder.template!, language: 'hi' } }, { reason: 'template_not_found', field: 'template' }],
      ['template_not_approved', { ...reminder, template: { name: 'festive_offer', language: 'en', variables: { 1: 'x' } } }, { reason: 'template_not_approved', field: 'template' }],
      [
        'missing_variables',
        { ...reminder, template: { name: 'payment_reminder', language: 'en', variables: { customer_name: 'secret-value' } } },
        { reason: 'missing_variables', field: 'template.variables', variables: ['amount', 'button.0.1'] },
      ],
      [
        'unknown_variables',
        { ...reminder, template: { name: 'welcome', language: 'en', variables: { zeta: 'secret-value', alpha: 'x' } } },
        { reason: 'unknown_variables', field: 'template.variables', variables: ['alpha', 'zeta'] },
      ],
      ['components_required', { ...reminder, template: { name: 'order_update', language: 'en', variables: { 1: 'x' } } }, { reason: 'components_required', field: 'template.components' }],
    ];
    it.each(cases)('%s', async (_name, body, details) => {
      const err = await caught<ValidationError>(mv.messages.send(body));
      expect(err).toBeInstanceOf(ValidationError);
      expect(err).toMatchObject({ code: 'validation_failed', status: 422, retryable: false });
      expect(err.details).toEqual(details);
      expect(JSON.stringify(err.details)).not.toContain('secret-value');
      expect(SEND_MESSAGE_VALIDATION_REASONS).toContain(err.details!.reason);
      expect(server.requests).toHaveLength(1);
    });

    it('rejected_by_provider, scripted per route', async () => {
      server.enqueueError('validation_failed', {
        method: 'POST',
        path: '/integrations/v1/messages',
        details: { reason: 'rejected_by_provider' },
      });
      await expect(mv.connections.list()).resolves.toBeInstanceOf(Page); // a GET leaves it queued
      const err = await caught<ValidationError>(mv.messages.send(reminder));
      expect(err.details).toEqual({ reason: 'rejected_by_provider' });
    });

    it('a 422 is stored: the same key replays it, even after the template is fixed', async () => {
      await expect(mv.messages.send({ ...reminder, connection_id: INACTIVE }, { idempotencyKey: 'k-422' })).rejects.toMatchObject({
        details: { reason: 'connection_inactive' },
      });
      server.messaging.updateConnection(INACTIVE, { status: 'active' });
      await expect(mv.messages.send({ ...reminder, connection_id: INACTIVE }, { idempotencyKey: 'k-422' })).rejects.toMatchObject({
        details: { reason: 'connection_inactive' },
      });
      await expect(mv.messages.send({ ...reminder, connection_id: INACTIVE })).resolves.toMatchObject({ status: 'queued' });
    });
  });

  it('a template with media goes with components', async () => {
    const msg = await mv.messages.send({
      connection_id: BUSINESS,
      to: '+919876543210',
      template: {
        name: 'order_update',
        language: 'en',
        components: [
          { type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/a.png' } }] },
          { type: 'body', parameters: [{ type: 'text', text: 'ORD-7' }] },
        ],
      },
    });
    expect(msg.template).toEqual({ name: 'order_update', language: 'en' });
  });

  describe('400 invalid_request: the request schema, checked before the Idempotency-Key', () => {
    const bad: [string, unknown, string[]][] = [
      ['neither template nor text', { connection_id: BUSINESS, to: '+919876543210' }, ['template']],
      ['both template and text', { ...reminder, text: 'Hi' }, ['template']],
      ['both variables and components', { ...reminder, template: { ...reminder.template!, components: [] } }, ['template.components']],
      ['to not E.164', { ...reminder, to: '9876543210' }, ['to']],
      ['connection_id not a UUID', { ...reminder, connection_id: 'conn_1' }, ['connection_id']],
      ['an unknown field', { ...reminder, priority: 'high' }, ['(body)']],
      ['an empty text', { connection_id: PERSONAL, to: '+919876543210', text: '' }, ['text']],
      ['bad fields stop the cross-field rule', { connection_id: 'x', to: '98765', text: 'secret-value' }, ['connection_id', 'to']],
      ['a bad template name and variable', { ...reminder, template: { name: '', language: 'en', variables: { a: 1 } } }, ['template.name', 'template.variables.a']],
      ['a bad component', { ...reminder, template: { name: 'order_update', language: 'en', components: [{ type: 'footer', parameters: [] }] } }, ['template.components.0.type']],
    ];
    it.each(bad)('%s', async (_name, body, fields) => {
      const err = await caught<ValidationError>(mv.messages.send(body as SendMessageParams, { idempotencyKey: 'k-400' }));
      expect(err).toMatchObject({ code: 'invalid_request', status: 400, retryable: false });
      expect(err.details).toEqual({ fields });
      expect(JSON.stringify(err.details)).not.toContain('secret-value');
      // Not claimed: the same key with a good body is a fresh send, not idempotency_key_reused.
      await expect(mv.messages.send(reminder, { idempotencyKey: 'k-400' })).resolves.toMatchObject({ status: 'queued' });
    });

    it('a queued response is not taken by a body the schema refuses', async () => {
      server.enqueueError('internal_error', { path: '/integrations/v1/messages' });
      await expect(mv.messages.send({ ...reminder, to: 'x' })).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(mv.messages.send(reminder, { maxRetries: 0 })).rejects.toMatchObject({ code: 'internal_error' });
    });
  });

  it('credits are checked last: a 404, 403 or 422 comes before the 402', async () => {
    server.messaging.setCredits(0);
    await expect(mv.messages.send({ ...reminder, connection_id: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(mv.messages.send({ ...reminder, connection_id: INACTIVE })).rejects.toMatchObject({ details: { reason: 'connection_inactive' } });
    await expect(mv.messages.send({ ...reminder, template: { name: 'nope', language: 'en' } })).rejects.toMatchObject({ details: { reason: 'template_not_found' } });
    server.setIdentity({ ...structuredClone(FAKE_IDENTITY), capabilities: { messaging: false } });
    await expect(mv.messages.send(reminder)).rejects.toMatchObject({ code: 'capability_disabled' });
    server.setIdentity(structuredClone(FAKE_IDENTITY));
    await expect(mv.messages.send(reminder)).rejects.toMatchObject({ code: 'insufficient_credits' });
  });

  it('403 capability_disabled after the connection, before the 422s, naming the capability', async () => {
    for (const [capabilities, connection, capability] of [
      [{ messaging: false }, BUSINESS, 'messaging'],
      [{ 'messaging.whatsapp': false }, INACTIVE, 'messaging.whatsapp'],
      [{ 'messaging.whatsapp_personal': false }, PERSONAL, 'messaging.whatsapp_personal'],
    ] as const) {
      server.setIdentity({ ...structuredClone(FAKE_IDENTITY), capabilities: { ...capabilities } });
      const err = await caught<PermissionDeniedError>(mv.messages.send({ ...reminder, connection_id: connection }));
      expect(err).toBeInstanceOf(PermissionDeniedError);
      expect(err).toMatchObject({ code: 'capability_disabled', status: 403, retryable: false, details: { capability } });
    }
    // Only an explicit false turns one off; the 404 still comes first.
    server.setIdentity({ ...structuredClone(FAKE_IDENTITY), capabilities: { messaging: false } });
    await expect(mv.messages.send({ ...reminder, connection_id: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ code: 'not_found' });
    server.setIdentity({ ...structuredClone(FAKE_IDENTITY), capabilities: {} });
    await expect(mv.messages.send(reminder)).resolves.toMatchObject({ status: 'queued' });
  });

  it('404, 403 capability_disabled and 422 are stored under the key and replayed; 400 and 403 scope are not', async () => {
    const missing = { ...reminder, connection_id: '00000000-0000-4000-8000-000000000000' };
    await expect(mv.messages.send(missing, { idempotencyKey: 'k-404' })).rejects.toMatchObject({ code: 'not_found' });
    server.messaging.addConnection({ id: missing.connection_id });
    await expect(mv.messages.send(missing, { idempotencyKey: 'k-404' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(mv.messages.send(reminder, { idempotencyKey: 'k-404' })).rejects.toMatchObject({ code: 'idempotency_key_reused' });

    server.setIdentity({ ...structuredClone(FAKE_IDENTITY), capabilities: { messaging: false } });
    await expect(mv.messages.send(reminder, { idempotencyKey: 'k-cap' })).rejects.toMatchObject({ code: 'capability_disabled' });
    server.setIdentity(structuredClone(FAKE_IDENTITY));
    await expect(mv.messages.send(reminder, { idempotencyKey: 'k-cap' })).rejects.toMatchObject({ code: 'capability_disabled' });

    server.setIdentity({ ...structuredClone(FAKE_IDENTITY), scopes: ['messaging.read'] });
    await expect(mv.messages.send(reminder, { idempotencyKey: 'k-scope' })).rejects.toMatchObject({
      code: 'permission_denied',
      details: { required_scope: 'messaging.send' },
    });
    server.setIdentity(structuredClone(FAKE_IDENTITY));
    await expect(mv.messages.send({ ...reminder, to: 'bad' }, { idempotencyKey: 'k-scope' })).rejects.toMatchObject({ code: 'invalid_request' });
    const ok = await mv.messages.send(reminder, { idempotencyKey: 'k-scope' });
    expect(ok.idempotentReplayed).toBe(false);
  });

  it('a POST without an Idempotency-Key: the body is checked first, then the missing key is 400', async () => {
    const post = (body: unknown) =>
      fetch(`${server.url}/integrations/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${FAKE_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error: { message: string; details?: unknown } } }));
    const badBody = await post({ ...reminder, to: 'x' });
    expect(badBody.status).toBe(400);
    expect(badBody.body.error.details).toEqual({ fields: ['to'] });
    const noKey = await post(reminder);
    expect(noKey.status).toBe(400);
    expect(noKey.body.error.message).toBe('The Idempotency-Key header is required on every POST.');
    expect(server.messaging.messages).toHaveLength(0);
  });

  it('402 insufficient_credits is not stored: the same key sends once credits are topped up', async () => {
    server.messaging.setCredits(0);
    const err = await caught<InsufficientCreditsError>(mv.messages.send(reminder, { idempotencyKey: 'credits-1' }));
    expect(err).toBeInstanceOf(InsufficientCreditsError);
    expect(err).toMatchObject({ code: 'insufficient_credits', status: 402, retryable: false });
    expect(server.requests).toHaveLength(1);
    server.messaging.setCredits(1);
    const msg = await mv.messages.send(reminder, { idempotencyKey: 'credits-1' });
    expect(msg.idempotentReplayed).toBe(false);
    expect(server.messaging.credits).toBe(0);
  });

  it('a 404 for a connection that is not the account s', async () => {
    const err = await caught<NotFoundError>(mv.messages.send({ ...reminder, connection_id: '00000000-0000-4000-8000-000000000000' }));
    expect(err).toMatchObject({ code: 'not_found', status: 404 });
  });

  it('a key without the scope is PermissionDeniedError permission_denied', async () => {
    server.setIdentity({ ...structuredClone(FAKE_IDENTITY), scopes: ['messaging.read'] });
    const err = await caught<PermissionDeniedError>(mv.messages.send(reminder));
    expect(err).toBeInstanceOf(PermissionDeniedError);
    expect(err.code).toBe('permission_denied');
    expect(err.details).toEqual({ required_scope: 'messaging.send' });
    await expect(mv.messages.list()).resolves.toBeInstanceOf(Page);
    server.setIdentity({ ...structuredClone(FAKE_IDENTITY), scopes: ['messaging.send'] });
    await expect(mv.connections.get(BUSINESS)).rejects.toMatchObject({ code: 'permission_denied' });
  });
});

describe('messages: status and lists', () => {
  it('get follows the status the test moves: queued, sent, delivered, read', async () => {
    const { id } = await mv.messages.send(reminder);
    expect((await mv.messages.get(id)).status).toBe('queued');
    server.messaging.setMessageStatus(id, 'sent', { at: '2026-02-01T10:00:05.000Z' });
    expect(await mv.messages.get(id)).toMatchObject({ status: 'sent', sent_at: '2026-02-01T10:00:05.000Z' });
    server.messaging.setMessageStatus(id, 'delivered');
    server.messaging.setMessageStatus(id, 'read');
    const read = await mv.messages.get(id);
    expect(read).toMatchObject({ status: 'read', delivered_at: NOW.toISOString(), read_at: NOW.toISOString(), failure: null });
    expect(() => server.messaging.setMessageStatus(id, 'failed')).toThrow(RangeError);
    expect(() => server.messaging.setMessageStatus(id, 'sent')).toThrow(RangeError);
  });

  it('or failed, with a reason', async () => {
    const { id } = await mv.messages.send(reminder);
    server.messaging.setMessageStatus(id, 'failed', { failure: 'outside_service_window' });
    const failed = await mv.messages.get(id);
    expect(failed).toMatchObject({ status: 'failed', failed_at: NOW.toISOString(), sent_at: null });
    expect(failed.failure).toEqual({ code: 'outside_service_window', message: 'Simulated failure: outside_service_window.' });
    expect(() => server.messaging.setMessageStatus(id, 'delivered')).toThrow(RangeError);
    await expect(mv.messages.get('3e000000-0000-4000-8000-00000000ffff')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('list pages and filters by connection, status and recipient', async () => {
    for (const to of ['+919000000001', '+919000000002', '+919000000003']) await mv.messages.send({ ...reminder, to });
    await mv.messages.send({ connection_id: PERSONAL, to: '+919000000001', text: 'Hi' });
    server.messaging.setMessageStatus(server.messaging.messages[0]!.id, 'delivered');
    const all = [];
    for await (const m of mv.messages.list({ limit: 3 })) all.push(m.to);
    expect(all).toEqual(['+919000000001', '+919000000003', '+919000000002', '+919000000001']);
    const page = await mv.messages.list({ connection_id: BUSINESS, to: '+919000000001' });
    expect(page.data).toHaveLength(1);
    expect(page.hasNextPage()).toBe(false);
    expect((await mv.messages.list({ status: 'delivered' })).data.map((m) => m.to)).toEqual(['+919000000001']);
  });
});

describe('the key never reaches the fake s records', () => {
  it('not in the authorization header, nor the body, query or path it was put in', async () => {
    await mv.messages.send({ connection_id: PERSONAL, to: '+919876543210', text: `my key is ${FAKE_API_KEY}` });
    await expect(mv.messages.list({ to: FAKE_API_KEY } as never)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(mv.connections.get(FAKE_API_KEY)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      mv.messages.send(reminder, { idempotencyKey: `idem-${FAKE_API_KEY}` }),
    ).resolves.toMatchObject({ status: 'queued' });
    expect(server.requests).toHaveLength(4);
    expect(server.requests[0]!.body).toContain('my key is [redacted]');
    expect(server.requests[1]!.query.to).toBe('[redacted]');
    expect(server.requests[2]!.path).toBe('/integrations/v1/connections/[redacted]');
    expect(server.requests[3]!.headers['idempotency-key']).toBe('idem-[redacted]');
    expect(JSON.stringify(server.requests)).not.toContain(FAKE_API_KEY);
    expect(JSON.stringify(server.messaging.messages)).not.toContain(FAKE_API_KEY);
  });
});

describe('the resources never show the key', () => {
  it('not in inspect, JSON or String of the client or a resource', async () => {
    const { inspect } = await import('node:util');
    for (const value of [mv, mv.connections, mv.templates, mv.messages]) {
      for (const text of [inspect(value, { depth: 5, showHidden: true }), JSON.stringify(value), String(value)]) {
        expect(text).not.toContain(FAKE_API_KEY.slice(9));
      }
    }
  });
});

describe('a send key stays bound to its message beyond the 24 h replay window', () => {
  it('the same key and body later: the original message, replayed, nothing sent or charged', async () => {
    let at = Date.parse('2026-02-01T10:00:00.000Z');
    const clocked = await startFakeServer({ now: () => new Date(at) });
    try {
      const client = new MagickVoice(FAKE_API_KEY, { baseUrl: clocked.url, maxRetries: 0 });
      clocked.messaging.setCredits(5);
      const first = await client.messages.send(reminder, { idempotencyKey: 'bound-1' });
      expect(clocked.messaging.credits).toBe(4);
      clocked.messaging.setMessageStatus(first.id, 'delivered');

      at += 24 * 60 * 60 * 1000 + 1; // the claim has expired
      const later = await client.messages.send(reminder, { idempotencyKey: 'bound-1' });
      expect(later.id).toBe(first.id);
      expect(later.status).toBe('delivered'); // the message as it is now
      expect(later.idempotentReplayed).toBe(true);
      expect(clocked.messaging.credits).toBe(4);
      expect(clocked.messaging.messages).toHaveLength(1);
      // And it is stored again under the new claim.
      const again = await client.messages.send(reminder, { idempotencyKey: 'bound-1' });
      expect([again.id, again.idempotentReplayed]).toEqual([first.id, true]);

      // After the window, another body with the same key is a new send (a new request hash).
      at += 24 * 60 * 60 * 1000 + 1;
      const other = await client.messages.send({ ...reminder, to: '+919876543211' }, { idempotencyKey: 'bound-1' });
      expect(other.id).not.toBe(first.id);
      expect(other.idempotentReplayed).toBe(false);
      expect(clocked.messaging.credits).toBe(3);

      // The credit is still reserved first: with none left, the reuse is 402.
      at += 24 * 60 * 60 * 1000 + 1;
      clocked.messaging.setCredits(0);
      await expect(client.messages.send(reminder, { idempotencyKey: 'bound-1' })).rejects.toMatchObject({ code: 'insufficient_credits' });
    } finally {
      await clocked.close();
    }
  });
});

describe('a send s scripted 429 always carries Retry-After', () => {
  it('enqueueError rate_limited without retryAfter: 30 s on a send, none elsewhere', async () => {
    server.enqueueError('rate_limited', { method: 'POST', path: '/integrations/v1/messages' });
    await mv.messages.send(reminder);
    expect(delays).toEqual([30_000]);
    delays = [];
    server.enqueueError('rate_limited');
    await mv.templates.list();
    expect(delays).toEqual([250]);
    delays = [];
    server.enqueueError('rate_limited', { retryAfter: 4 });
    await mv.messages.send(reminder);
    expect(delays).toEqual([4000]);
  });
});

describe('list params', () => {
  it('a filter that is not a string, number or boolean is MagickVoiceConfigError, nothing sent', () => {
    expect(() => mv.messages.list({ status: ['queued', 'sent'] } as never)).toThrow(MagickVoiceConfigError);
    expect(() => mv.templates.list({ language: { en: true } } as never)).toThrow(MagickVoiceConfigError);
    expect(() => mv.connections.list({ channel: undefined, limit: 5 })).not.toThrow();
    expect(server.requests).toHaveLength(0);
  });

  it('a list copies its params when it is made: a later change to the object does not reach its requests', async () => {
    const params: Record<string, unknown> = { channel: 'whatsapp', limit: 2 };
    const pager = mv.connections.list(params as never);
    params.channel = ['not', 'checked'];
    params.limit = 1;
    params.extra = 'x';
    await pager;
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.query).toEqual({ channel: 'whatsapp', limit: '2' });
  });
});

describe('the to filter', () => {
  it('a literal + in the query (decoded as a leading space) reads as +, as the API does', async () => {
    await mv.messages.send(reminder);
    const res = await fetch(`${server.url}/integrations/v1/messages?to=+919876543210`, {
      headers: { authorization: `Bearer ${FAKE_API_KEY}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown[] }).data).toHaveLength(1);
    // %2B, as the SDK sends it, works too.
    expect((await mv.messages.list({ to: '+919876543210' })).data).toHaveLength(1);
  });
});
