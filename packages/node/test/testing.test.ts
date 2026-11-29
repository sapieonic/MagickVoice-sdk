import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  APITimeoutError,
  AuthenticationError,
  MagickVoice,
  MagickVoiceConfigError,
  NotFoundError,
  RateLimitError,
} from '../src/index.js';
import type { MagickVoiceClient, PermissionDeniedError } from '../src/index.js';
import type { FakeServer } from '../src/testing/index.js';
import { caught } from './helpers/fetch.js';
import { FAKE_API_KEY, FAKE_IDENTITY, FakeMagickVoice, createFakeHandler, startFakeServer } from '../src/testing/index.js';

const OTHER_KEY = 'mvk_live_' + 'b'.repeat(40);

describe('startFakeServer', () => {
  it('checks the bearer key against the configured set', async () => {
    const server = await startFakeServer({ apiKeys: [OTHER_KEY] });
    try {
      const good = new MagickVoice(OTHER_KEY, { baseUrl: server.url });
      const bad = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url });
      expect((await good.me()).key.prefix).toBe(OTHER_KEY.slice(0, 15));
      const err = await caught<AuthenticationError>(bad.me());
      expect(err).toBeInstanceOf(AuthenticationError);
      expect(err.code).toBe('unauthenticated');
      expect(err.requestId).toBe('req_fake_000002');
      server.addApiKey(FAKE_API_KEY);
      await expect(bad.me()).resolves.toBeTruthy();
      server.revokeApiKey(OTHER_KEY);
      await expect(good.me()).rejects.toBeInstanceOf(AuthenticationError);
    } finally {
      await server.close();
    }
  });

  it('records requests with lower-case headers', async () => {
    const server = await startFakeServer();
    try {
      await new MagickVoice(FAKE_API_KEY, { baseUrl: server.url }).me();
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]).toMatchObject({ method: 'GET', path: '/integrations/v1/me', query: {}, body: '', authorized: true });
      // Never the key itself: prefix and last four only.
      expect(server.requests[0]!.headers.authorization).toBe('Bearer mvk_live_012345...4567');
      expect(JSON.stringify(server.requests)).not.toContain(FAKE_API_KEY);
    } finally {
      await server.close();
    }
  });

  it("FAKE_IDENTITY's capabilities are Master's governance catalog keys", () => {
    expect(FAKE_IDENTITY.capabilities).toEqual({
      integrations: true,
      'messaging.whatsapp': true,
      automations: true,
      calls: true,
    });
    // The draft's bare `whatsapp` is not a catalog key.
    expect(Object.keys(FAKE_IDENTITY.capabilities)).not.toContain('whatsapp');
  });

  it('serves a configured identity, fixed or per key', async () => {
    const identity = { ...FAKE_IDENTITY, capabilities: { integrations: false } };
    const server = await startFakeServer({ identity });
    try {
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url });
      expect((await mv.me()).capabilities).toEqual({ integrations: false });
      server.setIdentity((key) => ({ ...FAKE_IDENTITY, integration: { id: key.slice(-4), name: 'per key' } }));
      expect((await mv.me()).integration.id).toBe(FAKE_API_KEY.slice(-4));
    } finally {
      await server.close();
    }
  });

  it('enqueueError scripts each case: code, status, Retry-After; then routes normally again', async () => {
    const server = await startFakeServer();
    try {
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, maxRetries: 0 });
      server.enqueueError('capability_disabled', { message: 'Integrations are off.' });
      server.enqueueError('rate_limited', { retryAfter: 9, requestId: 'req_rl' });
      server.enqueueError('not_found', { status: 404 });
      const a = await caught<PermissionDeniedError>(mv.me());
      expect(a).toMatchObject({ code: 'capability_disabled', status: 403, message: 'Integrations are off.' });
      const b = await caught<RateLimitError>(mv.me());
      expect(b).toBeInstanceOf(RateLimitError);
      expect(b).toMatchObject({ retryAfter: 9, requestId: 'req_rl' });
      await expect(mv.me()).rejects.toBeInstanceOf(NotFoundError);
      await expect(mv.me()).resolves.toBeTruthy();
    } finally {
      await server.close();
    }
  });

  it('a scripted response can target one method and path', async () => {
    const server = await startFakeServer();
    try {
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, maxRetries: 0 });
      server.enqueue({ status: 500, rawBody: 'x', method: 'POST', path: '/integrations/v1/_test/echo' });
      await expect(mv.me()).resolves.toBeTruthy();
      await expect(mv._request({ method: 'POST', path: '/integrations/v1/_test/echo', body: {} })).rejects.toMatchObject({
        code: 'unexpected_response',
        status: 500,
      });
    } finally {
      await server.close();
    }
  });

  it('unknown routes answer not_found in the envelope', async () => {
    const server = await startFakeServer({ testRoutes: false });
    try {
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url });
      await expect(mv._request({ method: 'GET', path: '/integrations/v1/_test/items' })).rejects.toBeInstanceOf(NotFoundError);
      await expect(mv._request({ method: 'GET', path: '/elsewhere' })).rejects.toBeInstanceOf(NotFoundError);
    } finally {
      await server.close();
    }
  });

  it('the list route validates limit', async () => {
    const server = await startFakeServer();
    try {
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url });
      await expect(mv._request({ method: 'GET', path: '/integrations/v1/_test/items', query: { limit: 0 } })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    } finally {
      await server.close();
    }
  });

  it('reset() clears the queue and the record; close() cancels a delayed answer', async () => {
    const server = await startFakeServer();
    const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, maxRetries: 0, timeoutMs: 5_000 });
    server.enqueueError('internal_error');
    server.reset();
    await expect(mv.me()).resolves.toBeTruthy();
    expect(server.requests).toHaveLength(1);
    server.enqueue({ status: 200, body: {}, delayMs: 60_000 });
    const pending = mv.me().catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 30));
    await server.close();
    expect(await pending).toMatchObject({ code: 'connection_error' });
  });
});

describe("the fake's v1 rules, as the API applies them", () => {
  const ECHO = '/integrations/v1/_test/echo';
  const BEARER = { authorization: `Bearer ${FAKE_API_KEY}` };

  async function call(
    server: FakeServer,
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<{ status: number; headers: Headers; body: unknown }> {
    const res = await fetch(`${server.url}${path}`, {
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, headers: res.headers, body };
  }
  const post = (server: FakeServer, key: string | undefined, body: unknown = { n: 1 }, path = ECHO) =>
    call(server, path, {
      method: 'POST',
      headers: { ...BEARER, 'content-type': 'application/json', ...(key === undefined ? {} : { 'idempotency-key': key }) },
      body: JSON.stringify(body),
    });
  const codeOf = (body: unknown): unknown => (body as { error?: { code?: unknown } }).error?.code;

  async function withServer(fn: (server: FakeServer) => Promise<void>, options: Parameters<typeof startFakeServer>[0] = {}) {
    const server = await startFakeServer(options);
    try {
      await fn(server);
    } finally {
      await server.close();
    }
  }

  it('a v1 POST without an Idempotency-Key is 400 invalid_request, and a queued response is kept', () =>
    withServer(async (server) => {
      server.enqueue({ status: 201, body: { queued: true } });
      const missing = await post(server, undefined);
      expect(missing.status).toBe(400);
      expect(codeOf(missing.body)).toBe('invalid_request');
      expect(missing.headers.get('x-request-id')).toBe('req_fake_000001');
      // The refusal came before the endpoint: the queued answer goes to the next valid POST.
      expect(await post(server, 'k-1')).toMatchObject({ status: 201, body: { queued: true } });
    }));

  it.each([
    ['empty', ''],
    ['256 characters', 'k'.repeat(256)],
    ['a control character', 'a\tb'],
  ])('an Idempotency-Key that is %s is 400 invalid_request', (_label, key) =>
    withServer(async (server) => {
      const res = await post(server, key);
      expect(res.status).toBe(400);
      expect(codeOf(res.body)).toBe('invalid_request');
    }));

  it('a 255-character printable key is accepted', () =>
    withServer(async (server) => {
      expect((await post(server, '~'.repeat(255))).status).toBe(200);
    }));

  it('a POST to an unknown v1 path is 404 with or without a key (the catch-all is not an endpoint)', () =>
    withServer(async (server) => {
      expect((await post(server, undefined, {}, '/integrations/v1/nothing')).status).toBe(404);
      expect((await post(server, 'k', {}, '/integrations/v1/nothing')).status).toBe(404);
    }));

  it('a body that is not JSON is 400 before the key is looked at', () =>
    withServer(async (server) => {
      const res = await call(server, ECHO, { method: 'POST', headers: { ...BEARER, 'content-type': 'application/json' }, body: '{' });
      expect(res.status).toBe(400);
      expect((res.body as { error: { message: string } }).error.message).toBe('The body is not JSON.');
    }));

  it('the same key while the first is still being answered is 409 conflict, then the stored answer is replayed', () =>
    withServer(async (server) => {
      server.enqueue({ status: 201, headers: { 'x-request-id': 'req_slow' }, body: { id: 'msg_1' }, delayMs: 300 });
      const first = post(server, 'slow-1');
      await new Promise((r) => setTimeout(r, 50));
      const second = await post(server, 'slow-1');
      expect(second.status).toBe(409);
      expect(codeOf(second.body)).toBe('conflict');
      expect(second.headers.get('x-request-id')).toBe('req_fake_000002');
      // A different request with that key is refused as reused even while it is in flight.
      expect(codeOf((await post(server, 'slow-1', { n: 2 })).body)).toBe('idempotency_key_reused');
      expect(await first).toMatchObject({ status: 201, body: { id: 'msg_1' } });
      const replay = await post(server, 'slow-1');
      expect(replay).toMatchObject({ status: 201, body: { id: 'msg_1' } });
      expect(replay.headers.get('idempotent-replayed')).toBe('true');
      expect(replay.headers.get('content-type')).toBe('application/json');
      // A replay is the API's own answer: a fresh X-Request-Id, not the scripted one.
      expect(replay.headers.get('x-request-id')).toBe('req_fake_000004');
    }));

  it('a claim is held until the answer is complete even when the caller has gone', () =>
    withServer(async (server) => {
      server.enqueue({ status: 200, body: { late: true }, delayMs: 200 });
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, timeoutMs: 30, maxRetries: 0 });
      await expect(
        mv._request({ method: 'POST', path: ECHO, body: { n: 1 } }, { idempotencyKey: 'gone' }),
      ).rejects.toBeInstanceOf(APITimeoutError);
      expect(codeOf((await post(server, 'gone')).body)).toBe('conflict');
      await new Promise((r) => setTimeout(r, 250));
      const replay = await post(server, 'gone');
      expect(replay).toMatchObject({ status: 200, body: { late: true } });
      expect(replay.headers.get('idempotent-replayed')).toBe('true');
    }));

  it.each([402, 409, 429, 500, 503])('a %i answer is not stored: a retry with the same key runs again', (status) =>
    withServer(async (server) => {
      server.enqueue({ status, body: { error: { code: 'x', message: 'x', request_id: 'r' } } }, { status: 201, body: { ran: 2 } });
      expect((await post(server, 'again')).status).toBe(status);
      const retry = await post(server, 'again');
      expect(retry).toMatchObject({ status: 201, body: { ran: 2 } });
      expect(retry.headers.get('idempotent-replayed')).toBeNull();
    }));

  it('a reset is not stored either', () =>
    withServer(async (server) => {
      server.enqueue({ reset: true });
      await expect(post(server, 'r')).rejects.toThrow();
      expect((await post(server, 'r')).status).toBe(200);
    }));

  it('any other answer, a 4xx included, is stored and replayed instead of reaching the endpoint again', () =>
    withServer(async (server) => {
      server.enqueue({ status: 422, rawBody: 'nope' }, { status: 201, body: { second: true } });
      expect((await post(server, 'v')).status).toBe(422);
      const replay = await post(server, 'v');
      expect(replay).toMatchObject({ status: 422, body: 'nope' });
      expect(replay.headers.get('content-type')).toBe('text/plain');
      expect(replay.headers.get('idempotent-replayed')).toBe('true');
      // The second queued answer was not consumed by the replay.
      expect(await post(server, 'other')).toMatchObject({ status: 201, body: { second: true } });
    }));

  it('the same request hashes by value: key order and whitespace do not matter, the path does', () =>
    withServer(async (server) => {
      const send = (body: string, path = ECHO) =>
        call(server, path, { method: 'POST', headers: { ...BEARER, 'content-type': 'application/json', 'idempotency-key': 'h' }, body });
      expect((await send('{"a":1,"b":2}')).status).toBe(200);
      const replay = await send('{ "b": 2, "a": 1 }');
      expect(replay.headers.get('idempotent-replayed')).toBe('true');
      expect(codeOf((await send('{"a":1,"b":2}', `${ECHO}?x=1`)).body)).toBe('idempotency_key_reused');
    }));

  it('reset() drops a claim still in flight: its late answer is not stored', () =>
    withServer(async (server) => {
      server.enqueue({ status: 200, body: { before: true }, delayMs: 100 });
      const first = post(server, 'z');
      await new Promise((r) => setTimeout(r, 30));
      server.reset();
      await first;
      const after = await post(server, 'z', { n: 9 });
      expect(after).toMatchObject({ status: 200, body: { received: { n: 9 } } });
      expect(after.headers.get('idempotent-replayed')).toBeNull();
    }));

  it.each([
    ['/integrations/v1', 'GET'],
    ['/integrations/v1/', 'GET'],
    ['/integrations/v1/nothing', 'GET'],
    ['/elsewhere', 'GET'],
    ['/integrations/v1/nothing', 'POST'],
  ])('%s (%s): the key is checked first, 401 without one, 404 with one', (path, method) =>
    withServer(async (server) => {
      const anonymous = await call(server, path, { method });
      expect(anonymous.status).toBe(401);
      expect(codeOf(anonymous.body)).toBe('unauthenticated');
      expect(anonymous.headers.get('x-request-id')).toMatch(/^req_fake_\d{6}$/);
      const keyed = await call(server, path, { method, headers: BEARER });
      expect(keyed.status).toBe(404);
      expect(codeOf(keyed.body)).toBe('not_found');
      expect(keyed.headers.get('x-request-id')).toMatch(/^req_fake_\d{6}$/);
    }));

  it('a body over the limit is 401 without a key, 413 with one', () =>
    withServer(
      async (server) => {
        const big = JSON.stringify({ x: 'y'.repeat(200) });
        expect((await call(server, ECHO, { method: 'POST', body: big })).status).toBe(401);
        expect((await call(server, ECHO, { method: 'POST', headers: BEARER, body: big })).status).toBe(413);
      },
      { maxBodyBytes: 100 },
    ));

  it('a skipAuth response is served as is to a request without an accepted key', () =>
    withServer(async (server) => {
      server.enqueue({ status: 202, body: { raw: true }, skipAuth: true });
      const res = await call(server, ECHO, { method: 'POST', body: '{}' });
      expect(res).toMatchObject({ status: 202, body: { raw: true } });
      expect(res.headers.get('x-request-id')).toBeNull();
    }));
});

describe('createFakeHandler (embedded)', () => {
  it('mounts under a host server with a basePath', async () => {
    const fake = createFakeHandler({ basePath: '/magickvoice' });
    const host = createServer((req, res) => {
      if (req.url?.startsWith('/magickvoice/')) return fake(req, res);
      res.writeHead(418).end();
    });
    await new Promise<void>((r) => host.listen(0, '127.0.0.1', r));
    try {
      const { port } = host.address() as AddressInfo;
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: `http://127.0.0.1:${port}/magickvoice` });
      const me = await mv.me();
      expect(me.integration).toEqual(FAKE_IDENTITY.integration);
      expect(fake.requests[0]!.path).toBe('/integrations/v1/me');
      fake.enqueue({ status: 200, body: FAKE_IDENTITY, delayMs: 1_000 });
      await expect(mv.me({ timeoutMs: 30, maxRetries: 0 })).rejects.toBeInstanceOf(APITimeoutError);
    } finally {
      fake.dispose();
      host.closeAllConnections();
      await new Promise((r) => host.close(r));
    }
  });

  it('uses a body a host framework already parsed', async () => {
    const fake = createFakeHandler({ testRoutes: true });
    const host = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        (req as typeof req & { body?: unknown }).body = JSON.parse(raw);
        fake(req, res);
      });
    });
    await new Promise<void>((r) => host.listen(0, '127.0.0.1', r));
    try {
      const { port } = host.address() as AddressInfo;
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: `http://127.0.0.1:${port}` });
      const res = await mv._request<{ received: unknown }>({ method: 'POST', path: '/integrations/v1/_test/echo', body: { x: 1 } });
      expect(res.data.received).toEqual({ x: 1 });
    } finally {
      host.closeAllConnections();
      await new Promise((r) => host.close(r));
    }
  });
});

describe('FakeMagickVoice', () => {
  it('answers me() with the identity and records calls', async () => {
    const fake: MagickVoiceClient = new FakeMagickVoice();
    const me = await fake.me({ timeoutMs: 5 });
    expect(me).toEqual(FAKE_IDENTITY);
    expect(me.requestId).toMatch(/^req_fake_/);
    expect((fake as FakeMagickVoice).calls).toEqual([{ method: 'me', options: { timeoutMs: 5 } }]);
  });

  it('returns copies, so callers cannot change its identity', async () => {
    const fake = new FakeMagickVoice();
    const me = await fake.me();
    me.scopes.push('events.read');
    expect((await fake.me()).scopes).toEqual(FAKE_IDENTITY.scopes);
  });

  it('throws queued errors in order, built like the real client', async () => {
    const fake = new FakeMagickVoice()
      .failNext('rate_limited', { retryAfter: 4 })
      .failNext('capability_disabled')
      .failNext(new AuthenticationError({ message: 'custom', code: 'unauthenticated', status: 401 }));
    const a = await caught<RateLimitError>(fake.me());
    expect(a).toBeInstanceOf(RateLimitError);
    expect(a).toMatchObject({ status: 429, retryAfter: 4, retryable: true });
    expect(a.requestId).toMatch(/^req_fake_/);
    await expect(fake.me()).rejects.toMatchObject({ code: 'capability_disabled', status: 403 });
    await expect(fake.me()).rejects.toThrow('custom');
    await expect(fake.me()).resolves.toBeTruthy();
    expect(fake.calls).toHaveLength(4);
  });

  it('setIdentity, reset and key validation', async () => {
    const fake = new FakeMagickVoice({ apiKey: FAKE_API_KEY });
    fake.setIdentity({ ...FAKE_IDENTITY, scopes: [] }).failNext('internal_error');
    fake.reset();
    expect(await fake.me()).toMatchObject({ scopes: [] });
    expect(fake.calls).toHaveLength(1);
    expect(() => new FakeMagickVoice({ apiKey: 'mvk_test_' + 'a'.repeat(40) })).toThrow(MagickVoiceConfigError);
  });
});
