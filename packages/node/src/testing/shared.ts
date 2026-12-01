// Helpers the fakes' state shares (messaging, automations, runs, events). Not exported from the package.
// The testing entry imports only the package's public entry, so these are its own (not `internal.ts`).
import type { ErrorCode } from '@magickvoice/sdk';
import type { FakeRefusal } from './messaging.js';

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function refuse(status: number, code: ErrorCode, message: string, details?: Record<string, unknown>): FakeRefusal {
  return { ok: false, status, code, message, ...(details ? { details } : {}) };
}

/** Master's 400 for a request that fails its schema: the failing field paths, never the values. */
export function invalidFields(fields: string[], message = 'The request is not valid.'): FakeRefusal {
  return refuse(400, 'invalid_request', message, { fields: [...new Set(fields)] });
}

/**
 * A positive whole number up to 100, as Master's `blankAsUnset(z.coerce.number().int().min(1).max(100)
 * .default(n))` reads it on the lists: blank or absent is `fallback` (25). The events feed passes 100
 * for an absent `limit` and refuses a blank one itself (its query does not read blank as unset).
 */
export function parseLimit(raw: string | undefined, fallback = 25): number | null {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

/** The query's fields that are not `allowed` or not valid, as the API's strict query reports them. */
export function queryProblems(query: Record<string, string>, allowed: readonly string[]): string[] {
  const fields: string[] = [];
  if (parseLimit(query.limit) === null) fields.push('limit');
  if (Object.keys(query).some((k) => !allowed.includes(k))) fields.push('(body)');
  return fields;
}

export function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decode(cursor: string): unknown {
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(cursor)) return null;
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}


/** A fake's UUID: `prefix` (8 hex), then a count. */
export function uuidFor(prefix: string, n: number): string {
  return `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/** Master's opaque keyset cursor for a list: base64url JSON `{ v: 1, k: [<sort key>, <id>] }`. */
export function encodeKeysetCursor(key: [string, string]): string {
  return encode({ v: 1, k: key });
}

export function decodeKeysetCursor(cursor: string): [string, string] | null {
  const parsed = decode(cursor);
  if (!isObject(parsed) || parsed.v !== 1 || !Array.isArray(parsed.k) || parsed.k.length !== 2) return null;
  const [at, id] = parsed.k as unknown[];
  return typeof at === 'string' && typeof id === 'string' ? [at, id] : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MICROS_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * An ISO timestamp as Master writes it into the automations cursor: UTC with microseconds
 * (`2026-01-01T00:00:01.000000Z`), from the automation's `created_at`. The fake's timestamps have
 * milliseconds; Master's cursor has the database's microseconds, which the fake does not keep, so
 * they are `000`.
 */
export function microsTimestamp(iso: string): string {
  if (MICROS_TIMESTAMP.test(iso)) return iso;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toISOString().replace(/Z$/, '000Z');
}

/**
 * Master's automations cursor reader: two parts, a microsecond UTC timestamp that parses and a
 * UUID, or `null` (a 400 `invalid_request` naming `cursor`).
 */
export function decodeAutomationsCursor(cursor: string): [string, string] | null {
  const key = decodeKeysetCursor(cursor);
  if (key === null) return null;
  const [at, id] = key;
  return MICROS_TIMESTAMP.test(at) && !Number.isNaN(Date.parse(at)) && UUID.test(id) ? key : null;
}

/**
 * One page of `items`, newest first by (`sortKey`, `id`), after the keyset `after`: the rows
 * served, whether more follow, and the cursor after the last one when they do.
 */
export function keysetPage<T extends { id: string }>(
  items: readonly T[],
  sortKey: (item: T) => string,
  after: [string, string] | null,
  limit: number,
): { served: T[]; hasMore: boolean; nextCursor: string | null } {
  const rest = items
    .filter((r) => after === null || sortKey(r) < after[0] || (sortKey(r) === after[0] && r.id < after[1]))
    .sort((a, b) => {
      const ka = sortKey(a);
      const kb = sortKey(b);
      if (ka !== kb) return ka < kb ? 1 : -1;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    })
    .slice(0, limit + 1);
  const served = rest.slice(0, limit);
  const last = served[served.length - 1];
  const hasMore = rest.length > limit;
  return { served, hasMore, nextCursor: hasMore && last !== undefined ? encodeKeysetCursor([sortKey(last), last.id]) : null };
}
