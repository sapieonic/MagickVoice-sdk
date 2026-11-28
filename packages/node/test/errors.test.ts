import { describe, expect, it } from 'vitest';
import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  AuthenticationError,
  ConflictError,
  ERROR_CODES,
  InsufficientCreditsError,
  MagickVoiceError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ValidationError,
  errorForCode,
  errorFromResponse,
} from '../src/index.js';

// The contract's table, written out independently of ERROR_CODES so a drift in either shows.
const TABLE = [
  ['invalid_request', 400, ValidationError, false],
  ['unauthenticated', 401, AuthenticationError, false],
  ['insufficient_credits', 402, InsufficientCreditsError, false],
  ['permission_denied', 403, PermissionDeniedError, false],
  ['capability_disabled', 403, PermissionDeniedError, false],
  ['not_found', 404, NotFoundError, false],
  ['conflict', 409, ConflictError, false],
  ['idempotency_key_reused', 409, ConflictError, false],
  ['validation_failed', 422, ValidationError, false],
  ['rate_limited', 429, RateLimitError, true],
  ['internal_error', 500, APIError, true],
  ['service_unavailable', 503, APIError, true],
] as const;

const body = (code: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ error: { code, message: `about ${code}`, request_id: 'req_env', ...extra } });

describe('errorFromResponse: the contract table', () => {
  it.each(TABLE)('%s (%i) -> %o, retryable %s', (code, status, cls, retryable) => {
    const err = errorFromResponse({ status, body: body(code), requestId: 'req_hdr', retryAfter: null });
    expect(err.constructor).toBe(cls);
    expect(err).toBeInstanceOf(APIError);
    expect(err).toBeInstanceOf(MagickVoiceError);
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
    expect(err.retryable).toBe(retryable);
    expect(err.message).toBe(`about ${code}`);
    expect(err.requestId).toBe('req_hdr');
    expect(err.name).toBe(cls.name);
  });

  it('covers exactly the codes of the table', () => {
    expect(Object.keys(ERROR_CODES).sort()).toEqual(TABLE.map((r) => r[0]).sort());
    for (const [code, status, cls, retryable] of TABLE) {
      expect(ERROR_CODES[code]).toEqual({ status, errorClass: cls, retryable });
    }
  });

  it('maps by code, not status: idempotency_key_reused on a 422 is a ConflictError', () => {
    const err = errorFromResponse({ status: 422, body: body('idempotency_key_reused'), requestId: null, retryAfter: null });
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.status).toBe(422);
  });

  it('falls back to the envelope request_id, and keeps details', () => {
    const err = errorFromResponse({
      status: 422,
      body: body('validation_failed', { details: { field: 'to' } }),
      requestId: null,
      retryAfter: null,
    });
    expect(err.requestId).toBe('req_env');
    expect(err.details).toEqual({ field: 'to' });
  });

  it('carries retryAfter', () => {
    const err = errorFromResponse({ status: 429, body: body('rate_limited'), requestId: null, retryAfter: 7 });
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfter).toBe(7);
  });

  it.each([
    [400, false],
    [418, false],
    [429, true],
    [500, true],
    [502, true],
  ])('an unknown code on %i is a plain APIError, retryable %s, code kept', (status, retryable) => {
    const err = errorFromResponse({ status, body: body('brand_new_code'), requestId: null, retryAfter: null });
    expect(err.constructor).toBe(APIError);
    expect(err.code).toBe('brand_new_code');
    expect(err.retryable).toBe(retryable);
  });

  it.each([
    [400, '<html>bad gateway</html>', false],
    [404, '', false],
    [401, '{"message":"no envelope"}', false],
    [429, 'slow down', true],
    [500, '{"error":"string, not an object"}', true],
    [502, '<html>', true],
    [503, '{"error":{"message":"no code"}}', true],
  ])('a non-envelope body on %i is unexpected_response, retryable %s', (status, raw, retryable) => {
    const err = errorFromResponse({ status, body: raw, requestId: 'req_x', retryAfter: null });
    expect(err.constructor).toBe(APIError);
    expect(err.code).toBe('unexpected_response');
    expect(err.status).toBe(status);
    expect(err.retryable).toBe(retryable);
    expect(err.requestId).toBe('req_x');
  });
});

describe('client-side errors', () => {
  it('APIConnectionError is retryable with code connection_error and no status', () => {
    const err = new APIConnectionError({ cause: new Error('ECONNRESET') });
    expect(err).toBeInstanceOf(MagickVoiceError);
    expect(err).not.toBeInstanceOf(APIError);
    expect(err.code).toBe('connection_error');
    expect(err.status).toBeNull();
    expect(err.retryable).toBe(true);
    expect((err.cause as Error).message).toBe('ECONNRESET');
  });

  it('APITimeoutError is an APIConnectionError with code timeout', () => {
    const err = new APITimeoutError();
    expect(err).toBeInstanceOf(APIConnectionError);
    expect(err.code).toBe('timeout');
    expect(err.retryable).toBe(true);
    expect(err.name).toBe('APITimeoutError');
  });
});

describe('errorForCode', () => {
  it.each(TABLE)('%s builds the same class and status as a response would', (code, status, cls, retryable) => {
    const err = errorForCode(code);
    expect(err.constructor).toBe(cls);
    expect(err.status).toBe(status);
    expect(err.retryable).toBe(retryable);
  });

  it('builds client-side codes', () => {
    expect(errorForCode('timeout')).toBeInstanceOf(APITimeoutError);
    expect(errorForCode('connection_error').constructor).toBe(APIConnectionError);
  });
});
