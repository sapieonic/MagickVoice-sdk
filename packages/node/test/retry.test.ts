import { describe, expect, it, vi } from 'vitest';
import {
  APIConnectionError,
  BACKOFF_CAP_MS,
  MagickVoice,
  RateLimitError,
  parseRetryAfter,
  retryDelayMs,
} from '../src/index.js';
import { abortableSleep } from '../src/retry.js';
import { FAKE_API_KEY, FAKE_IDENTITY, startFakeServer } from '../src/testing/index.js';
import { KEY, caught, envelope, header, json, stubFetch } from './helpers/fetch.js';

const ME = { ...FAKE_IDENTITY };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function client(steps: Parameters<typeof stubFetch>[0], options: ConstructorParameters<typeof MagickVoice>[1] = {}) {
  const stub = stubFetch(steps);
  const sleeps: number[] = [];
  const mv = new MagickVoice(KEY, {
    fetch: stub.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    ...options,
  });
  return { mv, stub, sleeps };
}

describe('parseRetryAfter', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  it.each([
    [null, null],
    ['', null],
    ['soon', null],
    ['0', 0],
    ['7', 7],
    ['1.5', 1.5],
    [' 12 ', 12],
    ['Sat, 28 Nov 2026 12:00:05 GMT', 5],
    ['Sat, 28 Nov 2026 12:00:04 GMT', 4],
    ['Wed, 21 Oct 2015 07:28:00 GMT', 0],
  ])('%s -> %s', (value, expected) => {
    expect(parseRetryAfter(value, now)).toBe(expected);
  });
});

describe('retryDelayMs', () => {
  it('uses full jitter: random * min(cap, 500 * 2^n)', () => {
    expect(retryDelayMs(0, null, () => 0.5)).toBe(250);
    expect(retryDelayMs(1, null, () => 0.5)).toBe(500);
    expect(retryDelayMs(2, null, () => 0.5)).toBe(1000);
    expect(retryDelayMs(0, null, () => 0)).toBe(0);
    expect(retryDelayMs(0, null, () => 0.999999)).toBe(499);
  });

  it('caps the backoff at 8 s', () => {
    expect(retryDelayMs(4, null, () => 0.999999)).toBe(7999);
    expect(retryDelayMs(10, null, () => 0.999999)).toBeLessThan(BACKOFF_CAP_MS);
    expect(retryDelayMs(30, null, () => 0.5)).toBe(4000);
  });

  it('honours Retry-After exactly, and refuses one over 60 s', () => {
    expect(retryDelayMs(0, 3, () => 0.5)).toBe(3000);
    expect(retryDelayMs(3, 0, () => 0.5)).toBe(0);
    expect(retryDelayMs(0, 60, () => 0.5)).toBe(60_000);
    expect(retryDelayMs(0, 61, () => 0.5)).toBeNull();
  });
});

describe('which failures are retried', () => {
  it.each([
    [400, 'invalid_request'],
    [401, 'unauthenticated'],
    [402, 'insufficient_credits'],
    [403, 'permission_denied'],
    [404, 'not_found'],
    [409, 'idempotency_key_reused'],
    [422, 'validation_failed'],
  ])('a %i %s envelope error is not retried', async (status, code) => {
    const { mv, stub, sleeps } = client([envelope(status, code), json(200, ME)]);
    await expect(mv.me()).rejects.toMatchObject({ status, code, retryable: false });
    expect(stub.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('a non-envelope 4xx is not retried', async () => {
    const { mv, stub } = client([new Response('nope', { status: 400 }), json(200, ME)]);
    await expect(mv.me()).rejects.toMatchObject({ code: 'unexpected_response', retryable: false });
    expect(stub.calls).toHaveLength(1);
  });

  it.each([
    ['409 conflict', () => envelope(409, 'conflict')],
    ['429 rate_limited', () => envelope(429, 'rate_limited')],
    ['500 internal_error', () => envelope(500, 'internal_error')],
    ['503 service_unavailable', () => envelope(503, 'service_unavailable')],
    ['502 non-envelope', () => new Response('<html>', { status: 502 })],
    ['504 unknown code', () => envelope(504, 'gateway_timeout_new')],
  ])('%s is retried, then succeeds', async (_label, failure) => {
    const { mv, stub, sleeps } = client([failure(), json(200, ME)]);
    await expect(mv.me()).resolves.toEqual(ME);
    expect(stub.calls).toHaveLength(2);
    expect(sleeps).toEqual([250]);
  });

  it('a network error is retried, then succeeds', async () => {
    const { mv, stub } = client([new TypeError('fetch failed'), json(200, ME)]);
    await expect(mv.me()).resolves.toEqual(ME);
    expect(stub.calls).toHaveLength(2);
  });

  it('gives up after maxRetries (default 2: three attempts) with the last error', async () => {
    const { mv, stub, sleeps } = client([
      envelope(500, 'internal_error'),
      envelope(503, 'service_unavailable'),
      envelope(500, 'internal_error'),
      json(200, ME),
    ]);
    await expect(mv.me()).rejects.toMatchObject({ code: 'internal_error', status: 500 });
    expect(stub.calls).toHaveLength(3);
    expect(sleeps).toEqual([250, 500]);
  });

  it('maxRetries 0 makes exactly one attempt (client option)', async () => {
    const { mv, stub, sleeps } = client([envelope(503, 'service_unavailable'), json(200, ME)], { maxRetries: 0 });
    await expect(mv.me()).rejects.toMatchObject({ code: 'service_unavailable', retryable: true });
    expect(stub.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('maxRetries 0 makes exactly one attempt (per call), also for network errors', async () => {
    const { mv, stub } = client([new TypeError('fetch failed'), json(200, ME)]);
    await expect(mv.me({ maxRetries: 0 })).rejects.toBeInstanceOf(APIConnectionError);
    expect(stub.calls).toHaveLength(1);
  });

  it('per-call maxRetries raises the client default', async () => {
    const steps = Array.from({ length: 5 }, () => envelope(500, 'internal_error'));
    const { mv, stub } = client([...steps, json(200, ME)], { maxRetries: 1 });
    await expect(mv.me({ maxRetries: 5 })).resolves.toEqual(ME);
    expect(stub.calls).toHaveLength(6);
  });
});

describe('Retry-After', () => {
  it('waits exactly Retry-After seconds on a 429, then succeeds', async () => {
    const { mv, stub, sleeps } = client([envelope(429, 'rate_limited', { 'retry-after': '3' }), json(200, ME)]);
    await expect(mv.me()).resolves.toEqual(ME);
    expect(sleeps).toEqual([3000]);
    expect(stub.calls).toHaveLength(2);
  });

  it('accepts an HTTP date', async () => {
    const at = new Date(Date.now() + 10_000).toUTCString();
    const { mv, sleeps } = client([envelope(503, 'service_unavailable', { 'retry-after': at }), json(200, ME)]);
    await mv.me();
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(8_000);
    expect(sleeps[0]).toBeLessThanOrEqual(11_000);
  });

  it('does not wait for a Retry-After over 60 s: throws the RateLimitError at once', async () => {
    const { mv, stub, sleeps } = client([envelope(429, 'rate_limited', { 'retry-after': '120' }), json(200, ME)]);
    const err = await caught<RateLimitError>(mv.me());
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfter).toBe(120);
    expect(stub.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('exposes retryAfter on the final error when retries run out', async () => {
    const { mv } = client([envelope(429, 'rate_limited', { 'retry-after': '2' })], { maxRetries: 0 });
    await expect(mv.me()).rejects.toMatchObject({ code: 'rate_limited', retryAfter: 2, retryable: true });
  });
});

describe('Idempotency-Key', () => {
  it('a POST gets a generated key, resent identically on every retry', async () => {
    const { mv, stub } = client([
      envelope(500, 'internal_error'),
      new TypeError('fetch failed'),
      json(200, { ok: true }),
    ]);
    await mv._request({ method: 'POST', path: '/integrations/v1/_test/echo', body: { a: 1 } });
    expect(stub.calls).toHaveLength(3);
    const keys = stub.calls.map((c) => header(c, 'idempotency-key'));
    expect(keys[0]).toMatch(UUID);
    expect(new Set(keys).size).toBe(1);
    expect(stub.calls.map((c) => c.init.body)).toEqual(Array(3).fill('{"a":1}'));
    expect(header(stub.calls[0]!, 'content-type')).toBe('application/json');
  });

  it('a 409 conflict (the first try still in flight) is retried with the same key', async () => {
    const { mv, stub, sleeps } = client([envelope(409, 'conflict'), envelope(409, 'conflict'), json(200, { ok: true })]);
    await expect(mv._request({ method: 'POST', path: '/x', body: { n: 1 } })).resolves.toMatchObject({ data: { ok: true } });
    expect(stub.calls).toHaveLength(3);
    expect(sleeps).toEqual([250, 500]);
    expect(new Set(stub.calls.map((c) => header(c, 'idempotency-key'))).size).toBe(1);
  });

  it('each POST call gets its own key', async () => {
    const { mv, stub } = client([json(200, {}), json(200, {})]);
    await mv._request({ method: 'POST', path: '/x', body: {} });
    await mv._request({ method: 'POST', path: '/x', body: {} });
    expect(header(stub.calls[0]!, 'idempotency-key')).not.toBe(header(stub.calls[1]!, 'idempotency-key'));
  });

  it("the caller's key is sent as given on every attempt", async () => {
    const { mv, stub } = client([envelope(503, 'service_unavailable'), json(200, {})]);
    await mv._request({ method: 'POST', path: '/x', body: {} }, { idempotencyKey: 'order-42' });
    expect(stub.calls.map((c) => header(c, 'idempotency-key'))).toEqual(['order-42', 'order-42']);
  });

  it('a GET gets none unless the caller passes one', async () => {
    const { mv, stub } = client([json(200, ME), json(200, ME)]);
    await mv.me();
    await mv.me({ idempotencyKey: 'k-1' });
    expect(header(stub.calls[0]!, 'idempotency-key')).toBeUndefined();
    expect(header(stub.calls[1]!, 'idempotency-key')).toBe('k-1');
  });

  it('the fake server replays a retried POST instead of acting twice', async () => {
    const server = await startFakeServer();
    try {
      // A 503 first (retried with the same key), then the real route stores it; a second call
      // with the same key and body is replayed; a different body is refused.
      server.enqueue({ status: 503, rawBody: 'busy', path: '/integrations/v1/_test/echo' });
      const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, sleep: async () => {} });
      const first = await mv._request<{ idempotency_key: string }>(
        { method: 'POST', path: '/integrations/v1/_test/echo', body: { n: 1 } },
        { idempotencyKey: 'same' },
      );
      const again = await mv._request(
        { method: 'POST', path: '/integrations/v1/_test/echo', body: { n: 1 } },
        { idempotencyKey: 'same' },
      );
      expect(first.data.idempotency_key).toBe('same');
      expect(again.headers.get('idempotent-replayed')).toBe('true');
      await expect(
        mv._request({ method: 'POST', path: '/integrations/v1/_test/echo', body: { n: 2 } }, { idempotencyKey: 'same' }),
      ).rejects.toMatchObject({ code: 'idempotency_key_reused', status: 409 });
    } finally {
      await server.close();
    }
  });
});

describe('waiting between retries', () => {
  it('uses the real abortable sleep by default', async () => {
    vi.useFakeTimers();
    try {
      const stub = stubFetch([envelope(503, 'service_unavailable'), json(200, ME)]);
      const mv = new MagickVoice(KEY, { fetch: stub.fetch, random: () => 0.5 });
      const pending = mv.me();
      await vi.advanceTimersByTimeAsync(249);
      expect(stub.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual(ME);
      expect(stub.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an abort during the wait stops the retries', async () => {
    const stub = stubFetch([envelope(429, 'rate_limited', { 'retry-after': '30' }), json(200, ME)]);
    const mv = new MagickVoice(KEY, { fetch: stub.fetch });
    const controller = new AbortController();
    const pending = mv.me({ signal: controller.signal });
    setTimeout(() => controller.abort(new Error('stop')), 20);
    await expect(pending).rejects.toThrow('stop');
    expect(stub.calls).toHaveLength(1);
  });

  it('abortableSleep resolves, and rejects when already aborted', async () => {
    await expect(abortableSleep(1)).resolves.toBeUndefined();
    await expect(abortableSleep(1_000, AbortSignal.abort(new Error('x')))).rejects.toThrow('x');
  });
});
