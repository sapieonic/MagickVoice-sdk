import { createHash } from 'node:crypto';

/**
 * The API's `Idempotency-Key` rules, shared by both fakes (the fake server and `FakeMagickVoice`),
 * so they cannot drift: one store, one TTL, one request hash, one rule for what is stored.
 */

/** The API's rule for an `Idempotency-Key`: 1 to 255 printable ASCII characters. */
export const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,255}$/;

/** How long the API replays a stored answer under its key. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export const IDEMPOTENCY_KEY_MISSING_MESSAGE = 'The Idempotency-Key header is required on every POST.';
export const IDEMPOTENCY_KEY_INVALID_MESSAGE = 'Idempotency-Key must be 1 to 255 printable ASCII characters.';
export const IDEMPOTENCY_KEY_REUSED_MESSAGE = 'This Idempotency-Key was already used with a different request.';
export const IDEMPOTENCY_IN_FLIGHT_MESSAGE = 'A request with this Idempotency-Key is still in progress.';

/**
 * Answers the API does not store under an `Idempotency-Key`: they mean "this did not happen" (or,
 * for 402, "run it again after a top-up"), so the claim is released and a retry runs afresh.
 * `null` is no answer at all (a reset connection, an error before any response).
 */
export function releasesClaim(status: number | null): boolean {
  return status === null || status >= 500 || status === 402 || status === 409 || status === 429;
}

/** JSON with object keys sorted at every depth, as the API hashes a request body. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
  return `{${entries.join(',')}}`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** "Same request" as the API decides it: method, path with query, and the body text's value. */
export function requestHash(method: string, pathAndQuery: string, body: string): string {
  let canonical: string;
  if (body === '') canonical = 'null';
  else {
    try {
      canonical = canonicalJson(JSON.parse(body));
    } catch {
      canonical = `raw:${body}`;
    }
  }
  return sha256(`${method}\n${pathAndQuery}\n${canonical}`);
}

/** What the store holds for an API key, never the key itself. */
export function apiKeyHash(apiKey: string): string {
  return sha256(apiKey);
}

/**
 * What the messaging service de-duplicates a send on (the API derives it from the API key, the
 * `Idempotency-Key` and the request hash). Unlike a claim, it never expires.
 */
export function sendKeyFor(keyHash: string, idempotencyKey: string, hash: string): string {
  return sha256(`${keyHash}\n${idempotencyKey}\n${hash}`);
}

type Entry<A> =
  | { state: 'in_flight'; hash: string; at: number; claim: IdempotencyClaim }
  | { state: 'stored'; hash: string; at: number; answer: A };

/** A claim taken by `begin`; pass it to `finish` with the answer. */
export interface IdempotencyClaim {
  readonly storeKey: string;
  readonly hash: string;
}

export type IdempotencyBegin<A> =
  | { kind: 'claimed'; claim: IdempotencyClaim }
  | { kind: 'replay'; answer: A }
  | { kind: 'reused' }
  | { kind: 'in_flight' };

/**
 * The idempotency store: per API key (by its hash), at most `maxKeys` keys, each for `ttlMs` by
 * the fake's clock. `A` is whatever a fake replays (a response's bytes, an outcome).
 */
export class FakeIdempotencyStore<A> {
  readonly #entries = new Map<string, Entry<A>>();
  readonly #maxKeys: number;
  readonly #ttlMs: number;
  readonly #clock: () => number;

  constructor(options: { maxKeys?: number; ttlMs?: number; clock?: () => number } = {}) {
    this.#maxKeys = options.maxKeys ?? 1000;
    this.#ttlMs = options.ttlMs ?? IDEMPOTENCY_TTL_MS;
    this.#clock = options.clock ?? Date.now;
  }

  /**
   * The API's rules for one request: the same key with another request is `reused`; while the
   * first is still being answered, `in_flight`; once stored, its `answer`; else a new `claim`.
   */
  begin(keyHash: string, idempotencyKey: string, hash: string): IdempotencyBegin<A> {
    const now = this.#clock();
    for (const [k, v] of this.#entries) {
      if (now - v.at < this.#ttlMs) break; // oldest first: the rest are newer
      this.#entries.delete(k);
    }
    const storeKey = `${keyHash}\n${idempotencyKey}`;
    const existing = this.#entries.get(storeKey);
    if (existing && existing.hash !== hash) return { kind: 'reused' };
    if (existing?.state === 'in_flight') return { kind: 'in_flight' };
    if (existing?.state === 'stored') return { kind: 'replay', answer: existing.answer };
    const claim: IdempotencyClaim = { storeKey, hash };
    this.#entries.set(storeKey, { state: 'in_flight', hash, at: now, claim });
    while (this.#entries.size > this.#maxKeys) this.#entries.delete(this.#entries.keys().next().value as string);
    return { kind: 'claimed', claim };
  }

  /**
   * Stores the claim's answer, or releases the claim (`releasesClaim(status)`). Only the claim's
   * own answer may: after a `clear()`, or once the claim was evicted and the key claimed afresh,
   * a late answer touches nothing.
   */
  finish(claim: IdempotencyClaim, status: number | null, answer: A): void {
    const entry = this.#entries.get(claim.storeKey);
    if (entry === undefined || entry.state !== 'in_flight' || entry.claim !== claim) return;
    this.#entries.delete(claim.storeKey);
    if (releasesClaim(status)) return;
    this.#entries.set(claim.storeKey, { state: 'stored', hash: claim.hash, at: this.#clock(), answer });
  }

  clear(): void {
    this.#entries.clear();
  }
}
