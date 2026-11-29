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
