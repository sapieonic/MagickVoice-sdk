import { isObject } from './internal.js';
import type { ClientErrorCode, ErrorCode } from './types.js';

/** A known v1 code, an SDK-side code, or a code a newer API version added. */
export type AnyErrorCode = ErrorCode | ClientErrorCode | (string & {});

export interface MagickVoiceErrorInit {
  message: string;
  code: AnyErrorCode;
  status?: number | null;
  requestId?: string | null;
  retryable?: boolean;
  retryAfter?: number | null;
  details?: Record<string, unknown> | null;
  cause?: unknown;
}

/**
 * Brand shared by every copy of this package (ESM and CJS builds, two installed versions): each
 * error carries the names of its class chain under it, and `instanceof` checks those names, so
 * `err instanceof RateLimitError` holds even when `err` came from the other module system.
 */
const BRAND = Symbol.for('@magick-comms/sdk:error-classes');

/**
 * Base class of every error the SDK throws for a call (configuration mistakes throw
 * `MagickVoiceConfigError`, a `TypeError`, instead).
 */
export class MagickVoiceError extends Error {
  /** HTTP status, or null when no response arrived (connection error, timeout). */
  readonly status: number | null;
  /** The v1 error code (`rate_limited`, `capability_disabled`, ...) or an SDK code. */
  readonly code: AnyErrorCode;
  /** `X-Request-Id` of the response (or the envelope's `request_id`), when there was one. */
  readonly requestId: string | null;
  /** Whether trying the same call again may succeed. The client already retried these. */
  readonly retryable: boolean;
  /** Seconds the server asked to wait (`Retry-After`), or null. */
  readonly retryAfter: number | null;
  /** The envelope's `details`, when present. */
  readonly details: Record<string, unknown> | null;

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return false;
    const names = (value as { [BRAND]?: unknown })[BRAND];
    if (Array.isArray(names)) return names.includes(this.name);
    return Function.prototype[Symbol.hasInstance].call(this, value);
  }

  constructor(init: MagickVoiceErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = new.target.name;
    const names: string[] = [];
    for (let c: unknown = new.target; typeof c === 'function' && c !== Error; c = Object.getPrototypeOf(c)) {
      names.push((c as { name: string }).name);
    }
    Object.defineProperty(this, BRAND, { value: Object.freeze(names), enumerable: false });
    this.status = init.status ?? null;
    this.code = init.code;
    this.requestId = init.requestId ?? null;
    this.retryable = init.retryable ?? false;
    this.retryAfter = init.retryAfter ?? null;
    this.details = init.details ?? null;
  }
}

/** An HTTP error response (also the class for 5xx, unknown codes and non-envelope bodies). */
export class APIError extends MagickVoiceError {}
/** 401 `unauthenticated`: missing, malformed, unknown, revoked or disabled key. */
export class AuthenticationError extends APIError {}
/** 403 `permission_denied` (scope or role) or `capability_disabled` (code tells them apart). */
export class PermissionDeniedError extends APIError {}
/** 402 `insufficient_credits`. */
export class InsufficientCreditsError extends APIError {}
/** 400 `invalid_request` or 422 `validation_failed`. */
export class ValidationError extends APIError {}
/** 404 `not_found`. */
export class NotFoundError extends APIError {}
/** 429 `rate_limited`; `retryAfter` carries `Retry-After`. */
export class RateLimitError extends APIError {}
/**
 * 409 `conflict`: a request with the same `Idempotency-Key` is still in flight (retryable: the
 * client backs off and resends the same key), or `idempotency_key_reused` (final).
 */
export class ConflictError extends APIError {}

/** No response: DNS, refused or reset connection, a body cut off. Retryable. */
export class APIConnectionError extends MagickVoiceError {
  constructor(init: Partial<MagickVoiceErrorInit> & { cause?: unknown } = {}) {
    super({
      message: init.message ?? 'Could not reach the MagickVoice API (connection error).',
      code: init.code ?? 'connection_error',
      retryable: init.retryable ?? true,
      ...(init.cause === undefined ? {} : { cause: init.cause }),
    });
  }
}

/** The attempt took longer than `timeoutMs`. Retryable. */
export class APITimeoutError extends APIConnectionError {
  constructor(init: Partial<MagickVoiceErrorInit> = {}) {
    super({
      message: init.message ?? 'The MagickVoice API did not answer in time (timeout).',
      code: 'timeout',
      retryable: true,
      ...(init.cause === undefined ? {} : { cause: init.cause }),
    });
  }
}

/** Why `webhooks.verify` refused a delivery. Exact strings: match on them, never on the message. */
export type WebhookSignatureErrorCode = 'missing_headers' | 'malformed' | 'expired' | 'mismatch' | 'invalid_payload';

/** Every `WebhookSignatureErrorCode`, in the order `webhooks.verify` checks them. */
export const WEBHOOK_SIGNATURE_ERROR_CODES: readonly WebhookSignatureErrorCode[] = Object.freeze([
  'missing_headers',
  'malformed',
  'expired',
  'mismatch',
  'invalid_payload',
]);

const WEBHOOK_SIGNATURE_MESSAGES: Record<WebhookSignatureErrorCode, string> = {
  missing_headers: 'The delivery has no X-Magick-Timestamp or X-Magick-Signature header (or one is empty, or more than one value).',
  malformed: 'The delivery\'s X-Magick-Signature or X-Magick-Timestamp header is malformed.',
  expired: 'The delivery\'s timestamp is outside the tolerance (too old, or too far in the future).',
  mismatch: 'The delivery\'s signature does not match: wrong secret, or the body was changed.',
  invalid_payload: 'The delivery is signed, but its body is not a MagickVoice event envelope.',
};

/**
 * `webhooks.verify` refused a delivery: answer it with a 4xx and do not act on it. `code` says why
 * (`missing_headers`, `malformed`, `expired`, `mismatch`, `invalid_payload`). Carries no part of
 * the body, the headers or the secret. `status` is null (no API response is involved).
 */
export class WebhookSignatureError extends MagickVoiceError {
  declare readonly code: WebhookSignatureErrorCode;

  constructor(code: WebhookSignatureErrorCode) {
    super({ message: WEBHOOK_SIGNATURE_MESSAGES[code], code, retryable: false });
  }
}

/** A bad API key, option or argument, thrown before any request is sent. */
export class MagickVoiceConfigError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'MagickVoiceConfigError';
  }
}

type APIErrorClass = new (init: MagickVoiceErrorInit) => APIError;

/** The contract's closed code table: code to status, class and retryability. */
export const ERROR_CODES: Readonly<
  Record<ErrorCode, { readonly status: number; readonly errorClass: APIErrorClass; readonly retryable: boolean }>
> = Object.freeze({
  invalid_request: { status: 400, errorClass: ValidationError, retryable: false },
  unauthenticated: { status: 401, errorClass: AuthenticationError, retryable: false },
  insufficient_credits: { status: 402, errorClass: InsufficientCreditsError, retryable: false },
  permission_denied: { status: 403, errorClass: PermissionDeniedError, retryable: false },
  capability_disabled: { status: 403, errorClass: PermissionDeniedError, retryable: false },
  not_found: { status: 404, errorClass: NotFoundError, retryable: false },
  conflict: { status: 409, errorClass: ConflictError, retryable: true },
  idempotency_key_reused: { status: 409, errorClass: ConflictError, retryable: false },
  validation_failed: { status: 422, errorClass: ValidationError, retryable: false },
  rate_limited: { status: 429, errorClass: RateLimitError, retryable: true },
  internal_error: { status: 500, errorClass: APIError, retryable: true },
  service_unavailable: { status: 503, errorClass: APIError, retryable: true },
});

export function isKnownErrorCode(code: string): code is ErrorCode {
  return Object.prototype.hasOwnProperty.call(ERROR_CODES, code);
}

/** Retryable by status alone: used for unknown codes and non-envelope bodies. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export interface ErrorFromResponseInput {
  status: number;
  /** Raw response body text. */
  body: string;
  /** `X-Request-Id` header, if any. */
  requestId: string | null;
  /** Parsed `Retry-After`, in seconds, if any. */
  retryAfter: number | null;
}

/** Builds the error for a non-2xx response, exactly as the contract's table says. */
export function errorFromResponse(input: ErrorFromResponseInput): APIError {
  const envelope = parseEnvelope(input.body);
  const requestId = input.requestId ?? envelope?.request_id ?? null;
  if (envelope === null) {
    return new APIError({
      message: `The MagickVoice API answered HTTP ${input.status} with a body that is not the v1 error envelope.`,
      code: 'unexpected_response',
      status: input.status,
      requestId,
      retryable: isRetryableStatus(input.status),
      retryAfter: input.retryAfter,
    });
  }
  const known = isKnownErrorCode(envelope.code) ? ERROR_CODES[envelope.code] : null;
  const ErrorClass = known?.errorClass ?? APIError;
  return new ErrorClass({
    message: envelope.message,
    code: envelope.code,
    status: input.status,
    requestId,
    retryable: known ? known.retryable : isRetryableStatus(input.status),
    retryAfter: input.retryAfter,
    details: envelope.details ?? null,
  });
}

interface ParsedEnvelope {
  code: string;
  message: string;
  request_id: string | null;
  details?: Record<string, unknown>;
}

function parseEnvelope(body: string): ParsedEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(parsed) || !isObject(parsed.error)) return null;
  const { code, message, request_id, details } = parsed.error;
  if (typeof code !== 'string' || code === '' || typeof message !== 'string') return null;
  return {
    code,
    message,
    request_id: typeof request_id === 'string' ? request_id : null,
    ...(isObject(details) ? { details } : {}),
  };
}

export interface ErrorForCodeInit {
  status?: number;
  message?: string;
  requestId?: string | null;
  retryAfter?: number | null;
  details?: Record<string, unknown> | null;
}

/**
 * The error the client would throw for an envelope with `code` (and the contract's status for
 * it unless `status` is given). Unknown codes map by status, as in `errorFromResponse`.
 */
export function errorForCode(code: AnyErrorCode, init: ErrorForCodeInit = {}): MagickVoiceError {
  if (code === 'connection_error') return new APIConnectionError(init.message === undefined ? {} : { message: init.message });
  if (code === 'timeout') return new APITimeoutError(init.message === undefined ? {} : { message: init.message });
  const known = isKnownErrorCode(code) ? ERROR_CODES[code] : null;
  const status = init.status ?? known?.status ?? 500;
  const ErrorClass = known?.errorClass ?? APIError;
  return new ErrorClass({
    message: init.message ?? `Simulated ${code}.`,
    code,
    status,
    requestId: init.requestId ?? null,
    retryable: known ? known.retryable : isRetryableStatus(status),
    retryAfter: init.retryAfter ?? null,
    details: init.details ?? null,
  });
}
