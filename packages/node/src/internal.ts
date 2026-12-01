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

/**
 * A v1 list page, normalised: `data` an array; `next_cursor` null or a non-empty string (it may be
 * left out only when `has_more` is given); `has_more`, when given, a boolean, and true only with a
 * cursor to follow. Null when the body is not a page.
 */
export function parseListResponse<T>(value: unknown): Required<ListResponse<T>> | null {
  if (!isObject(value) || !Array.isArray(value.data)) return null;
  const hasMore = value.has_more;
  if (hasMore !== undefined && typeof hasMore !== 'boolean') return null;
  const cursor = value.next_cursor === undefined && hasMore !== undefined ? null : value.next_cursor;
  if (!(cursor === null || (typeof cursor === 'string' && cursor !== ''))) return null;
  if (hasMore === true && cursor === null) return null;
  return { data: value.data as T[], next_cursor: cursor, has_more: hasMore ?? cursor !== null };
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
