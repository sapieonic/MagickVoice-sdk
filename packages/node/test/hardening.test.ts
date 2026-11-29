// Guards added after review: lazy pagers, strict Retry-After, 2xx body checks, baseUrl rules,
// redirects, key redaction in details, the fake's safety limits, cross-copy instanceof.
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { APIError, MagickVoice, MagickVoiceConfigError, MagickVoiceError, RateLimitError, ValidationError, paginate, parseRetryAfter } from '../src/index.js';
import { FAKE_API_KEY, FAKE_IDENTITY, createFakeHandler, startFakeServer } from '../src/testing/index.js';
import type * as Errors from '../src/errors.js';
import { serverUrl } from '../src/testing/server.js';
import type { FakeServer } from '../src/testing/index.js';
import { KEY, caught, json, stubFetch } from './helpers/fetch.js';

const LIST = '/integrations/v1/_test/items';
let server: FakeServer;
let mv: MagickVoice;
beforeAll(async () => {
  server = await startFakeServer();
  mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, maxRetries: 0 });
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => server.reset());

function watchUnhandled(): { seen: unknown[]; stop: () => void } {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on('unhandledRejection', onRejection);
  return { seen, stop: () => process.off('unhandledRejection', onRejection) };
}

describe('lazy pagers', () => {
  it('a pager not consumed at once sends nothing and leaves no unhandled rejection', async () => {
    const watch = watchUnhandled();
    try {
      server.enqueueError('invalid_request');
      const pager = mv._list(LIST);
      await new Promise((r) => setTimeout(r, 50));
      expect(server.requests).toHaveLength(0);
      const err = await caught<ValidationError>(
        (async () => {
          for await (const _ of pager) void _;
        })(),
      );
      expect(err).toBeInstanceOf(ValidationError);
      await new Promise((r) => setTimeout(r, 10));
      expect(watch.seen).toEqual([]);
    } finally {
      watch.stop();
    }
  });

  it('awaiting twice requests the first page once; catch() works', async () => {
    const pager = mv._list(LIST, { limit: 2 });
    const [a, b] = await Promise.all([pager, pager]);
    expect(a).toBe(b);
    expect(server.requests).toHaveLength(1);
    server.enqueueError('not_found');
    await expect(mv._list(LIST).catch((e: unknown) => (e as MagickVoiceError).code)).resolves.toBe('not_found');
  });

  it('paginate() does not call the fetcher until consumed', async () => {
    let calls = 0;
    const pager = paginate(async () => {
      calls += 1;
      throw new Error('boom');
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(0);
    await expect(pager).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });
});

describe('cursor guards and list page shape', () => {
  it('the server handing back the cursor just sent is unexpected_response', async () => {
    server.enqueue(
      { status: 200, body: { data: [1], next_cursor: 'c1' } },
      { status: 200, body: { data: [2], next_cursor: 'c1' } },
    );
    const seen: unknown[] = [];
    const err = await caught<APIError>(
      (async () => {
        for await (const item of mv._list(LIST)) seen.push(item);
      })(),
    );
    expect(err).toMatchObject({ code: 'unexpected_response', retryable: false });
    expect(seen).toEqual([1]);
  });

  it('a cursor cycle (a, b, a) stops the walk', async () => {
    const pages: Record<string, { data: number[]; next_cursor: string | null }> = {
      start: { data: [0], next_cursor: 'a' },
      a: { data: [1], next_cursor: 'b' },
      b: { data: [2], next_cursor: 'a' },
    };
    const seen: number[] = [];
    const err = await caught<APIError>(
      (async () => {
        for await (const n of paginate(async (c) => pages[c ?? 'start']!)) seen.push(n);
      })(),
    );
    expect(err).toBeInstanceOf(APIError);
    expect(err.code).toBe('unexpected_response');
    expect(seen).toEqual([0, 1, 2]);
  });

  it.each([
    ['no data array', { items: [], next_cursor: null }],
    ['data not an array', { data: {}, next_cursor: null }],
    ['next_cursor a number', { data: [], next_cursor: 3 }],
    ['next_cursor missing', { data: [] }],
    ['null', null],
  ])('a list page with %s is unexpected_response', async (_label, body) => {
    server.enqueue({ status: 200, body });
    await expect(mv._list(LIST)).rejects.toMatchObject({ code: 'unexpected_response', status: 200, retryable: false });
  });
});

describe('strict Retry-After', () => {
  it.each(['-1', '-5', '+5', '3,4', '12 13', '1 2 3', 'foo 1', 'abc 2030', '1e3', '0x10', '5s', 'Infinity', '5 seconds', ''])(
    '%j is not a Retry-After value (null: normal backoff)',
    (value) => {
      expect(parseRetryAfter(value)).toBeNull();
    },
  );

  const now = Date.parse('2026-11-28T12:00:00Z');
  it.each([
    ['Sat, 28 Nov 2026 12:00:30 GMT', 30],
    ['Saturday, 28-Nov-26 12:00:30 GMT', 30],
    ['Sat Nov 28 12:00:30 2026', 30],
    ['Sun Nov  1 12:00:00 2026', 0],
  ])('%j is an HTTP date (%i s)', (value, seconds) => {
    expect(parseRetryAfter(value, now)).toBe(seconds);
  });

  it.each(['Sat, 31 Feb 2026 12:00:00 GMT', 'Sat, 28 Nov 2026 25:00:00 GMT', 'sat, 28 nov 2026 12:00:00 gmt', 'Sat, 28 Nov 2026 12:00:00 UTC', '2026-11-28T12:00:30Z'])(
    '%j is refused',
    (value) => {
      expect(parseRetryAfter(value, now)).toBeNull();
    },
  );

  it('garbage Retry-After falls back to backoff instead of a 0 ms retry storm', async () => {
    const sleeps: number[] = [];
    const stub = stubFetch([
      json(429, { error: { code: 'rate_limited', message: 'x', request_id: 'r' } }, { 'retry-after': '-1' }),
      json(200, FAKE_IDENTITY),
    ]);
    const c = new MagickVoice(KEY, { fetch: stub.fetch, sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 });
    await c.me();
    expect(sleeps).toEqual([250]);
  });
});

describe('2xx bodies me() cannot use', () => {
  it.each([
    ['empty 200', { status: 200 }],
    ['204', { status: 204 }],
    ['non-JSON', { status: 200, rawBody: 'ok' }],
    ['JSON null', { status: 200, body: null }],
    ['JSON number', { status: 200, body: 42 }],
    ['JSON string', { status: 200, body: 'me' }],
    ['JSON array', { status: 200, body: [] }],
    ['missing fields', { status: 200, body: { integration: { id: 'x', name: 'y' } } }],
    ['wrong scopes type', { status: 200, body: { ...FAKE_IDENTITY, scopes: 'messaging.send' } }],
  ])('%s is APIError unexpected_response, not retried', async (_label, response) => {
    server.enqueue(response, { status: 200, body: FAKE_IDENTITY });
    const retrying = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, sleep: async () => {} });
    const err = await caught<APIError>(retrying.me());
    expect(err).toBeInstanceOf(APIError);
    expect(err).toMatchObject({ code: 'unexpected_response', retryable: false });
    expect(server.requests).toHaveLength(1);
  });

  it('extra fields are fine (v1 grows additively)', async () => {
    server.enqueue({ status: 200, body: { ...FAKE_IDENTITY, new_field: 1 } });
    await expect(mv.me()).resolves.toMatchObject({ new_field: 1 });
  });
});

describe('baseUrl rules', () => {
  it.each([
    ['a query', 'https://api.example.com/?x=1'],
    ['an empty query', 'https://api.example.com/?'],
    ['a fragment', 'https://api.example.com/#top'],
    ['credentials', 'https://user:pw@api.example.com'],
    ['http to a public host', 'http://api.example.com'],
    ['http to a private address', 'http://10.0.0.5:3041'],
    ['http to a look-alike host', 'http://127.0.0.1.example.com'],
    ['http to an e2e simulator by hostname', 'http://simulator:3041/magickvoice'],
  ])('refuses %s', (_label, baseUrl) => {
    expect(() => new MagickVoice(KEY, { baseUrl })).toThrow(MagickVoiceConfigError);
  });

  it.each(['http://localhost:3041', 'http://127.0.0.1:3041', 'http://127.4.5.6', 'http://[::1]:3041', 'https://api.example.com/base/'])(
    'accepts %s',
    (baseUrl) => {
      expect(() => new MagickVoice(KEY, { baseUrl })).not.toThrow();
    },
  );

  it('every baseUrl the docs show is one the client accepts', () => {
    const docs = new URL('../../../docs/', import.meta.url);
    const found: string[] = [];
    for (const file of readdirSync(docs).filter((f) => f.endsWith('.md'))) {
      for (const m of readFileSync(new URL(file, docs), 'utf8').matchAll(/baseUrl: '([^']+)'/g)) found.push(m[1]!);
    }
    expect(found).toContain('http://127.0.0.1:3041/magickvoice');
    for (const baseUrl of found) expect(() => new MagickVoice(KEY, { baseUrl }), baseUrl).not.toThrow();
  });

  it('joins a base path and the route without doubling or dropping slashes', async () => {
    const stub = stubFetch([json(200, FAKE_IDENTITY), json(200, FAKE_IDENTITY)]);
    await new MagickVoice(KEY, { fetch: stub.fetch, baseUrl: 'https://h.example/mv/' }).me();
    await new MagickVoice(KEY, { fetch: stub.fetch, baseUrl: 'https://h.example/mv' }).me();
    expect(stub.calls.map((c) => c.url)).toEqual([
      'https://h.example/mv/integrations/v1/me',
      'https://h.example/mv/integrations/v1/me',
    ]);
  });

  it('a redirect is not followed: APIError unexpected_response, not retried', async () => {
    const other = await startFakeServer();
    try {
      server.enqueue({ status: 307, headers: { location: `${other.url}/integrations/v1/me` } });
      const retrying = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, sleep: async () => {} });
      await expect(retrying.me()).rejects.toMatchObject({ code: 'unexpected_response', status: 307, retryable: false });
      expect(server.requests).toHaveLength(1);
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it('asks fetch not to follow redirects', async () => {
    const stub = stubFetch([json(200, FAKE_IDENTITY)]);
    await new MagickVoice(KEY, { fetch: stub.fetch }).me();
    expect(stub.calls[0]!.init.redirect).toBe('manual');
  });
});

describe('key redaction in error bodies', () => {
  it('cuts the key from message, details (deep) and stack', async () => {
    server.enqueue({
      status: 400,
      body: {
        error: {
          code: 'invalid_request',
          message: `bad ${FAKE_API_KEY}`,
          request_id: 'r',
          details: { key: FAKE_API_KEY, nested: { list: [`x${FAKE_API_KEY}y`, 3] } },
        },
      },
    });
    const err = await caught<ValidationError>(mv.me());
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toBe('bad [redacted]');
    expect(err.details).toEqual({ key: '[redacted]', nested: { list: ['x[redacted]y', 3] } });
    expect(err.stack).not.toContain(FAKE_API_KEY);
    expect(inspect(err, { depth: 10 })).not.toContain(FAKE_API_KEY);
  });
});

describe('fake server safety', () => {
  it('a queued response waits for an accepted key; skipAuth opts out', async () => {
    const stranger = new MagickVoice(KEY, { baseUrl: server.url, maxRetries: 0 });
    server.enqueue({ status: 200, body: { ...FAKE_IDENTITY, integration: { id: 'scripted', name: 's' } } });
    await expect(stranger.me()).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(server.requests[0]!.authorized).toBe(false);
    expect((await mv.me()).integration.id).toBe('scripted');
    server.enqueue({ status: 200, body: FAKE_IDENTITY, skipAuth: true });
    await expect(stranger.me()).resolves.toBeTruthy();
  });

  it('keeps only the latest maxRecordedRequests', async () => {
    const small = await startFakeServer({ maxRecordedRequests: 3 });
    try {
      const c = new MagickVoice(FAKE_API_KEY, { baseUrl: small.url });
      for (let i = 0; i < 5; i++) await c.me();
      expect(small.requests).toHaveLength(3);
    } finally {
      await small.close();
    }
  });

  it('refuses a body over maxBodyBytes with 413 and does not keep it', async () => {
    const small = await startFakeServer({ maxBodyBytes: 100 });
    try {
      const c = new MagickVoice(FAKE_API_KEY, { baseUrl: small.url, maxRetries: 0 });
      await expect(c._request({ method: 'POST', path: '/integrations/v1/_test/echo', body: { x: 'y'.repeat(200) } })).rejects.toMatchObject({
        status: 413,
        retryable: false,
      });
      expect(small.requests[0]!.body).toBe('');
    } finally {
      await small.close();
    }
  });

  it('the idempotency store is capped and expires', async () => {
    const small = await startFakeServer({ maxIdempotencyKeys: 2, idempotencyTtlMs: 60_000 });
    try {
      const c = new MagickVoice(FAKE_API_KEY, { baseUrl: small.url, maxRetries: 0 });
      const post = (key: string, n: number) =>
        c._request({ method: 'POST', path: '/integrations/v1/_test/echo', body: { n } }, { idempotencyKey: key });
      await post('a', 1);
      await post('b', 1);
      await post('c', 1); // evicts a
      await expect(post('a', 2)).resolves.toBeTruthy(); // a is gone: a different body is accepted
      await expect(post('c', 2)).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    } finally {
      await small.close();
    }
    const brief = await startFakeServer({ idempotencyTtlMs: 1 });
    try {
      const c = new MagickVoice(FAKE_API_KEY, { baseUrl: brief.url, maxRetries: 0 });
      await c._request({ method: 'POST', path: '/integrations/v1/_test/echo', body: { n: 1 } }, { idempotencyKey: 'k' });
      await new Promise((r) => setTimeout(r, 10));
      await expect(
        c._request({ method: 'POST', path: '/integrations/v1/_test/echo', body: { n: 2 } }, { idempotencyKey: 'k' }),
      ).resolves.toBeTruthy();
    } finally {
      await brief.close();
    }
  });

  it('createFakeHandler: test routes off by default, 404 outside basePath', async () => {
    const fake = createFakeHandler({ basePath: '/mv' });
    const host = createServer(fake);
    await new Promise<void>((r) => host.listen(0, '127.0.0.1', r));
    try {
      const { port } = host.address() as AddressInfo;
      const inside = new MagickVoice(FAKE_API_KEY, { baseUrl: `http://127.0.0.1:${port}/mv`, maxRetries: 0 });
      const outside = new MagickVoice(FAKE_API_KEY, { baseUrl: `http://127.0.0.1:${port}`, maxRetries: 0 });
      await expect(inside.me()).resolves.toBeTruthy();
      await expect(inside._request({ method: 'GET', path: LIST })).rejects.toMatchObject({ code: 'not_found' });
      await expect(outside.me()).rejects.toMatchObject({ code: 'not_found', status: 404 });
    } finally {
      fake.dispose();
      host.closeAllConnections();
      await new Promise((r) => host.close(r));
    }
  });

  it('brackets an IPv6 host in the url', () => {
    expect(serverUrl('::1', 3041)).toBe('http://[::1]:3041');
    expect(serverUrl('127.0.0.1', 3041)).toBe('http://127.0.0.1:3041');
    expect(() => new MagickVoice(FAKE_API_KEY, { baseUrl: serverUrl('::1', 3041) })).not.toThrow();
  });

  it('listens on ::1 with a bracketed url (where the machine has IPv6)', async () => {
    let v6: FakeServer | undefined;
    try {
      v6 = await startFakeServer({ host: '::1' });
    } catch {
      return; // no IPv6 loopback on this machine
    }
    try {
      expect(v6.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
      await expect(new MagickVoice(FAKE_API_KEY, { baseUrl: v6.url }).me()).resolves.toBeTruthy();
    } finally {
      await v6.close();
    }
  });

  it('FAKE_IDENTITY is deeply frozen, and /me answers fresh copies', async () => {
    expect(Object.isFrozen(FAKE_IDENTITY.scopes)).toBe(true);
    expect(Object.isFrozen(FAKE_IDENTITY.capabilities)).toBe(true);
    expect(() => (FAKE_IDENTITY.scopes as string[]).push('x')).toThrow(TypeError);
    const me = await mv.me();
    me.scopes.push('events.read');
    expect((await mv.me()).scopes).toEqual(FAKE_IDENTITY.scopes);
  });
});

describe('error class identity across copies of the package', () => {
  it('instanceof holds for an error built by another copy of the classes', async () => {
    // A query string makes the module loader evaluate errors.ts a second time: a second copy,
    // as an ESM app and a CJS test runner would each load.
    const specifier = '../src/errors.js?second-copy';
    const copy = (await import(/* @vite-ignore */ specifier)) as typeof Errors;
    expect(copy.RateLimitError).not.toBe(RateLimitError);
    const err = new copy.RateLimitError({ message: 'x', code: 'rate_limited', status: 429 });
    expect(err instanceof RateLimitError).toBe(true);
    expect(err instanceof APIError).toBe(true);
    expect(err instanceof MagickVoiceError).toBe(true);
    expect(err instanceof ValidationError).toBe(false);
    expect(err instanceof Error).toBe(true);
    const mine = new RateLimitError({ message: 'x', code: 'rate_limited' });
    expect(mine instanceof copy.RateLimitError).toBe(true);
    expect(mine instanceof copy.ValidationError).toBe(false);
    expect({} instanceof MagickVoiceError).toBe(false);
    expect(new Error('plain') instanceof APIError).toBe(false);
  });
});
