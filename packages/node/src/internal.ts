// Helpers shared by the client and its resources. Not exported from the package.
import { APIError } from './errors.js';
import type { ListResponse, WithRequestId } from './types.js';

/** What a response looks like to the helpers below. */
export interface ResponseInfo {
  status: number;
  requestId: string | null;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Adds `requestId` (and any other metadata) as non-enumerable properties. */
export function withMeta<T extends object, M extends Record<string, unknown>>(data: T, meta: M): T & Readonly<M> {
  for (const [name, value] of Object.entries(meta)) {
    Object.defineProperty(data, name, { value, enumerable: false });
  }
  return data as T & Readonly<M>;
}

export function withRequestId<T extends object>(data: T, requestId: string | null): WithRequestId<T> {
  return withMeta(data, { requestId });
}

export function isListResponse<T>(value: unknown): value is ListResponse<T> {
  return (
    isObject(value) &&
    Array.isArray(value.data) &&
    (value.next_cursor === null || (typeof value.next_cursor === 'string' && value.next_cursor !== ''))
  );
}

/** A v1 resource: an object with a string `id` (extra and unknown fields are allowed). */
export function hasStringId(value: unknown): value is { id: string } {
  return isObject(value) && typeof value.id === 'string' && value.id !== '';
}

/** The API answered something the SDK cannot use: `unexpected_response`, never retried. */
export function unexpectedResponse(message: string, status: number, requestId: string | null): APIError {
  return new APIError({ message, code: 'unexpected_response', status, requestId, retryable: false });
}

export function unexpectedBody(res: ResponseInfo, what: string): APIError {
  return unexpectedResponse(
    `The MagickVoice API answered HTTP ${res.status} with a body that is not ${what}.`,
    res.status,
    res.requestId,
  );
}
