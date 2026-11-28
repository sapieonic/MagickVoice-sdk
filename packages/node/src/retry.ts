/** Backoff before retry 1 tops out at this; it doubles per retry. */
export const BACKOFF_BASE_MS = 500;
/** No backoff wait is longer than this. */
export const BACKOFF_CAP_MS = 8_000;
/** A `Retry-After` longer than this is not waited for: the error is thrown at once. */
export const MAX_RETRY_AFTER_SECONDS = 60;

const DAY = '(Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const LONG_DAY = '(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = `(${MONTHS.join('|')})`;
const TIME = '(\\d{2}):(\\d{2}):(\\d{2})';
/** IMF-fixdate: `Sun, 06 Nov 1994 08:49:37 GMT`. */
const IMF_FIXDATE = new RegExp(`^${DAY}, (\\d{2}) ${MONTH} (\\d{4}) ${TIME} GMT$`);
/** Obsolete RFC 850: `Sunday, 06-Nov-94 08:49:37 GMT`. */
const RFC_850 = new RegExp(`^${LONG_DAY}, (\\d{2})-${MONTH}-(\\d{2}) ${TIME} GMT$`);
/** Obsolete asctime: `Sun Nov  6 08:49:37 1994`. */
const ASCTIME = new RegExp(`^${DAY} ${MONTH} ( \\d|\\d{2}) ${TIME} (\\d{4})$`);
const SECONDS = /^\d+(\.\d+)?$/;

/**
 * Parses `Retry-After` into seconds, or null when absent or not one of the forms RFC 9110 allows:
 * non-negative delta seconds (decimals accepted) or an HTTP date (IMF-fixdate, or the obsolete
 * RFC 850 and asctime forms). Anything else (`-1`, `+5`, `3,4`, `foo 1`) is null, so the client
 * falls back to its normal backoff. A date in the past gives 0.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (SECONDS.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds : null;
  }
  const at = parseHttpDate(trimmed, now);
  if (at === null) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/** Milliseconds since the epoch for a strict HTTP date, or null. */
export function parseHttpDate(value: string, now: number = Date.now()): number | null {
  let parts: { day: string; month: string; year: number; time: [string, string, string] } | null = null;
  let m: RegExpExecArray | null;
  if ((m = IMF_FIXDATE.exec(value))) {
    parts = { day: m[2]!, month: m[3]!, year: Number(m[4]), time: [m[5]!, m[6]!, m[7]!] };
  } else if ((m = RFC_850.exec(value))) {
    // Two-digit year: the latest year ending in those digits that is at most 50 years ahead.
    const thisYear = new Date(now).getUTCFullYear();
    let year = 2000 + Number(m[4]);
    while (year > thisYear + 50) year -= 100;
    parts = { day: m[2]!, month: m[3]!, year, time: [m[5]!, m[6]!, m[7]!] };
  } else if ((m = ASCTIME.exec(value))) {
    parts = { day: m[3]!.trim(), month: m[2]!, year: Number(m[7]), time: [m[4]!, m[5]!, m[6]!] };
  }
  if (parts === null) return null;
  const monthIndex = MONTHS.indexOf(parts.month);
  const day = Number(parts.day);
  const [h, mi, sec] = parts.time.map(Number) as [number, number, number];
  if (h > 23 || mi > 59 || sec > 60) return null;
  const at = Date.UTC(parts.year, monthIndex, day, h, mi, Math.min(sec, 59));
  const check = new Date(at);
  // Rejects 31 Feb and the like: the parts must survive the round trip.
  if (check.getUTCDate() !== day || check.getUTCMonth() !== monthIndex) return null;
  return at;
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
