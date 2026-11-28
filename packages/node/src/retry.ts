/** Backoff before retry 1 tops out at this; it doubles per retry. */
export const BACKOFF_BASE_MS = 500;
/** No backoff wait is longer than this. */
export const BACKOFF_CAP_MS = 8_000;
/** A `Retry-After` longer than this is not waited for: the error is thrown at once. */
export const MAX_RETRY_AFTER_SECONDS = 60;

/**
 * Parses `Retry-After` (delta seconds or an HTTP date) into seconds, or null when absent or
 * unreadable. A date in the past gives 0.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * Milliseconds to wait before retry number `retryIndex + 1`, or null when the server asked for
 * longer than `MAX_RETRY_AFTER_SECONDS` (do not retry).
 *
 * With `Retry-After`: exactly that. Without: full jitter, `random() * min(cap, base * 2^retryIndex)`.
 */
export function retryDelayMs(retryIndex: number, retryAfterSeconds: number | null, random: () => number): number | null {
  if (retryAfterSeconds !== null) {
    if (retryAfterSeconds > MAX_RETRY_AFTER_SECONDS) return null;
    return Math.round(retryAfterSeconds * 1000);
  }
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** retryIndex);
  return Math.floor(random() * ceiling);
}

/** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
