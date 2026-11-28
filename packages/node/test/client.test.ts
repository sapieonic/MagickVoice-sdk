import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import {
  APIConnectionError,
  APITimeoutError,
  AuthenticationError,
  DEFAULT_BASE_URL,
  MagickVoice,
  MagickVoiceConfigError,
  PermissionDeniedError,
  VERSION,
} from '../src/index.js';
import { FAKE_API_KEY, FAKE_IDENTITY, startFakeServer } from '../src/testing/index.js';
import { KEY, caught, envelope, header, json, stubFetch } from './helpers/fetch.js';

const ME = { ...FAKE_IDENTITY };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('construction', () => {
  it('accepts a live key and applies the defaults', () => {
    const mv = new MagickVoice(KEY);
    expect(mv.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(mv.baseUrl).toBe('https://api.magickvoice.com');
    expect(mv.timeoutMs).toBe(30_000);
    expect(mv.maxRetries).toBe(2);
  });

  it.each([
    ['empty', ''],
    ['no prefix', 'a1'.repeat(20)],
    ['upper-case hex', 'mvk_live_' + 'A1'.repeat(20)],
    ['39 hex', 'mvk_live_' + 'a'.repeat(39)],
    ['41 hex', 'mvk_live_' + 'a'.repeat(41)],
    ['non-hex', 'mvk_live_' + 'g'.repeat(40)],
    ['whitespace', ` ${KEY}`],
  ])('refuses a malformed key (%s) with a config error that does not echo it', (_label, key) => {
    let caught: unknown;
    try {
      new MagickVoice(key);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MagickVoiceConfigError);
    expect(caught).toBeInstanceOf(TypeError);
    if (key !== '') expect((caught as Error).message).not.toContain(key.trim());
  });

  it('refuses a test key with its own message', () => {
    expect(() => new MagickVoice('mvk_test_' + 'a'.repeat(40))).toThrow(/Test keys \(mvk_test_\.\.\.\) are not available yet/);
  });

  it('reads MAGICKVOICE_API_KEY when no key is passed', () => {
    vi.stubEnv('MAGICKVOICE_API_KEY', KEY);
    expect(() => new MagickVoice()).not.toThrow();
    vi.stubEnv('MAGICKVOICE_API_KEY', '');
    expect(() => new MagickVoice()).toThrow(/No MagickVoice API key/);
  });

  it.each([
    [{ baseUrl: 'not a url' }, /baseUrl/],
    [{ baseUrl: 'ftp://x.example' }, /http or https/],
    [{ timeoutMs: 0 }, /timeoutMs/],
    [{ timeoutMs: Number.NaN }, /timeoutMs/],
    [{ maxRetries: -1 }, /maxRetries/],
    [{ maxRetries: 1.5 }, /maxRetries/],
    [{ maxRetries: 11 }, /maxRetries/],
  ])('validates options %o', (options, message) => {
    expect(() => new MagickVoice(KEY, options)).toThrow(message);
  });

  it('strips a trailing slash from baseUrl', () => {
    expect(new MagickVoice(KEY, { baseUrl: 'http://localhost:9/' }).baseUrl).toBe('http://localhost:9');
  });

  it('never shows the key in inspect, toString or JSON', () => {
    const mv = new MagickVoice(KEY);
    expect(inspect(mv)).not.toContain(KEY);
    expect(inspect(mv, { showHidden: true, depth: 5 })).not.toContain(KEY);
    expect(String(mv)).not.toContain(KEY);
    expect(JSON.stringify(mv)).not.toContain(KEY);
    expect(Object.values(mv).join(' ')).not.toContain(KEY);
  });
});

describe('me()', () => {
  it('sends the auth, accept and user-agent headers and returns the identity', async () => {
    const stub = stubFetch([json(200, ME, { 'x-request-id': 'req_me_1' })]);
    const mv = new MagickVoice(KEY, { fetch: stub.fetch, baseUrl: 'http://mv.test' });
    const me = await mv.me();
    expect(me).toEqual(ME);
    expect(me.requestId).toBe('req_me_1');
    expect(Object.keys(me)).not.toContain('requestId');
    expect(stub.calls).toHaveLength(1);
    const [call] = stub.calls;
    expect(call!.url).toBe('http://mv.test/integrations/v1/me');
    expect(call!.init.method).toBe('GET');
    expect(header(call!, 'authorization')).toBe(`Bearer ${KEY}`);
    expect(header(call!, 'accept')).toBe('application/json');
    expect(header(call!, 'user-agent')).toBe(`magickvoice-node/${pkg.version}`);
    expect(header(call!, 'idempotency-key')).toBeUndefined();
    expect(header(call!, 'content-type')).toBeUndefined();
  });

  it('VERSION is package.json version', () => {
    expect(VERSION).toBe(pkg.version);
  });

  it('works end to end against the fake server', async () => {
    const server = await startFakeServer();
    try {
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url });
      const me = await mv.me();
      expect(me.key.prefix).toBe(FAKE_API_KEY.slice(0, 15));
      expect(me.requestId).toBe('req_fake_000001');
      const other = new MagickVoice(KEY, { baseUrl: server.url });
      await expect(other.me()).rejects.toBeInstanceOf(AuthenticationError);
    } finally {
      await server.close();
    }
  });

  it('redacts the key if a server message echoes it', async () => {
    const stub = stubFetch([
      json(401, { error: { code: 'unauthenticated', message: `bad key ${KEY}`, request_id: 'r' } }),
    ]);
    const mv = new MagickVoice(KEY, { fetch: stub.fetch });
    const err = await caught<Error>(mv.me());
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(err.message).toBe('bad key [redacted]');
    expect(inspect(err)).not.toContain(KEY);
  });

  it('tells capability_disabled from permission_denied by code', async () => {
    const stub = stubFetch([envelope(403, 'capability_disabled'), envelope(403, 'permission_denied')]);
    const mv = new MagickVoice(KEY, { fetch: stub.fetch });
    const a = await caught<PermissionDeniedError>(mv.me());
    const b = await caught<PermissionDeniedError>(mv.me());
    expect(a).toBeInstanceOf(PermissionDeniedError);
    expect(b).toBeInstanceOf(PermissionDeniedError);
    expect([a.code, b.code]).toEqual(['capability_disabled', 'permission_denied']);
  });

  it('a 200 body that is not JSON is unexpected_response, not retried', async () => {
    const stub = stubFetch([new Response('<html>', { status: 200 })]);
    const mv = new MagickVoice(KEY, { fetch: stub.fetch });
    await expect(mv.me()).rejects.toMatchObject({ code: 'unexpected_response', status: 200, retryable: false });
    expect(stub.calls).toHaveLength(1);
  });
});

describe('timeouts, connection errors and abort', () => {
  it('times out an attempt after timeoutMs (APITimeoutError)', async () => {
    const server = await startFakeServer();
    try {
      server.enqueue({ status: 200, body: ME, delayMs: 2_000 });
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, timeoutMs: 50, maxRetries: 0 });
      const started = Date.now();
      await expect(mv.me()).rejects.toBeInstanceOf(APITimeoutError);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      await server.close();
    }
  });

  it('per-call timeoutMs overrides the client default', async () => {
    const server = await startFakeServer();
    try {
      server.enqueue({ status: 200, body: ME, delayMs: 2_000 });
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, maxRetries: 0 });
      await expect(mv.me({ timeoutMs: 50 })).rejects.toMatchObject({ code: 'timeout', retryable: true });
    } finally {
      await server.close();
    }
  });

  it('a reset connection is an APIConnectionError', async () => {
    const server = await startFakeServer();
    try {
      server.enqueue({ reset: true });
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, maxRetries: 0 });
      const err = await caught(mv.me());
      expect(err).toBeInstanceOf(APIConnectionError);
      expect(err).not.toBeInstanceOf(APITimeoutError);
      expect(err).toMatchObject({ code: 'connection_error', status: null, retryable: true });
    } finally {
      await server.close();
    }
  });

  it('a caller abort rejects with the abort reason and is not retried', async () => {
    const server = await startFakeServer();
    try {
      server.enqueue({ status: 200, body: ME, delayMs: 2_000 });
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url });
      const controller = new AbortController();
      const pending = mv.me({ signal: controller.signal });
      setTimeout(() => controller.abort(new Error('caller gave up')), 30);
      await expect(pending).rejects.toThrow('caller gave up');
      expect(server.requests).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('an already-aborted signal sends nothing', async () => {
    const stub = stubFetch([]);
    const mv = new MagickVoice(KEY, { fetch: stub.fetch });
    await expect(mv.me({ signal: AbortSignal.abort(new Error('nope')) })).rejects.toThrow('nope');
    expect(stub.calls).toHaveLength(0);
  });

  it('validates per-call options', async () => {
    const mv = new MagickVoice(KEY, { fetch: stubFetch([]).fetch });
    await expect(mv.me({ maxRetries: -1 })).rejects.toBeInstanceOf(MagickVoiceConfigError);
    await expect(mv.me({ timeoutMs: -5 })).rejects.toBeInstanceOf(MagickVoiceConfigError);
    await expect(mv.me({ idempotencyKey: '' })).rejects.toBeInstanceOf(MagickVoiceConfigError);
    await expect(mv.me({ idempotencyKey: 'x'.repeat(256) })).rejects.toBeInstanceOf(MagickVoiceConfigError);
    await expect(mv.me({ idempotencyKey: 'tab\there' })).rejects.toBeInstanceOf(MagickVoiceConfigError);
  });
});
