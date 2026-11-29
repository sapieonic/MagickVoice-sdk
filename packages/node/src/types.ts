import type { components } from './generated/v1.js';

type Schemas = components['schemas'];

/** GET /integrations/v1/me: who this integration key is. */
export type Me = Schemas['Me'];
/** A permission scope an integration key holds. */
export type Scope = Schemas['Scope'];
/** The closed list of error codes the v1 API sends. */
export type ErrorCode = Schemas['ErrorCode'];
/** The v1 error envelope. */
export type ErrorEnvelope = Schemas['ErrorEnvelope'];

/** Codes the SDK itself produces; the API never sends these. */
export type ClientErrorCode = 'connection_error' | 'timeout' | 'unexpected_response';

/** Every v1 list returns this shape; `next_cursor` is null on the last page. */
export interface ListResponse<T> {
  data: T[];
  next_cursor: string | null;
}

/** A response body with the request id of the response that carried it (non-enumerable). */
export type WithRequestId<T> = T & { readonly requestId: string | null };

/** Options every SDK method takes. */
export interface RequestOptions {
  /**
   * Sent as `Idempotency-Key`. POSTs get a generated one when this is absent; the same key is
   * resent on every retry of the call. 1 to 255 printable ASCII characters.
   */
  idempotencyKey?: string;
  /** Per-attempt timeout for this call, in milliseconds. */
  timeoutMs?: number;
  /** Retries for this call (0 makes exactly one attempt). */
  maxRetries?: number;
  /** Aborts the call, including any wait between retries. */
  signal?: AbortSignal;
}
