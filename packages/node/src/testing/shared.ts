// Helpers the fakes' phase 3 state shares (automations, runs, events). Not exported from the package.
import type { ErrorCode } from '@magickvoice/sdk';
import type { FakeRefusal } from './messaging.js';

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function refuse(status: number, code: ErrorCode, message: string, details?: Record<string, unknown>): FakeRefusal {
  return { ok: false, status, code, message, ...(details ? { details } : {}) };
}

export function invalidFields(fields: string[], message = 'The request is not valid.'): FakeRefusal {
  return refuse(400, 'invalid_request', message, { fields: [...new Set(fields)] });
}

export function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return 25;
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

