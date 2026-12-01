import type { ListResponse, MagickVoiceEvent } from '@magickvoice/sdk';
import type { FakeOutcome } from './messaging.js';
import { decode, encode, invalidFields, isObject, parseLimit, queryProblems } from './shared.js';

/** The account id events carry unless told otherwise (`FAKE_IDENTITY.account.id`). */
export const FAKE_ACCOUNT_ID = 'acc_fake_0001';

export interface FakeEventLogOptions {
  /** The clock for `occurred_at`. Default `() => new Date()`. */
  now?: () => Date;
  /** The `account_id` events carry. Default `FAKE_ACCOUNT_ID`. */
  accountId?: string;
}

/**
 * The account's event feed: what `GET /events` pages, oldest first, with a stable cursor (base64url
 * of `{"v":1,"s":<sequence>}`, the last served event's place). The fakes record `message.*` when a
 * message sent through them moves (`setMessageStatus`) and `automation_run.finished` when a run
 * ends (`setRunStatus`); `add` scripts any other event. Event ids are `evt_fake_000001`, ... from
 * the reset.
 */
export class FakeEventLog {
  readonly #now: () => Date;
  #accountId: string;
  #entries: { seq: number; event: MagickVoiceEvent }[] = [];
  #seq = 0;
  /** The sequence of the newest event dropped by `expire`: a cursor before it is refused. */
  #floor = 0;

  constructor(options: FakeEventLogOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#accountId = options.accountId ?? FAKE_ACCOUNT_ID;
  }

  /** Every event still kept, oldest first (copies). */
  get events(): MagickVoiceEvent[] {
    return structuredClone(this.#entries.map((e) => e.event));
  }

  /** The newest event, or undefined. */
  lastEvent(): MagickVoiceEvent | undefined {
    const last = this.#entries[this.#entries.length - 1];
    return last === undefined ? undefined : structuredClone(last.event);
  }

  get accountId(): string {
    return this.#accountId;
  }

  set accountId(accountId: string) {
    this.#accountId = accountId;
  }

  /** Records an event (the fakes call this); returns a copy of it. */
  record(type: string, data: unknown, idempotencyKey: string | null, at?: string): MagickVoiceEvent {
    return this.add({ type, data, idempotency_key: idempotencyKey, ...(at === undefined ? {} : { occurred_at: at }) });
  }

  /**
   * Adds any event (an unknown type, another version, a shape a receiver must refuse): defaults
   * a fresh id, version 1, the clock's `occurred_at`, the log's `account_id`, no key, data `{}`.
   */
  add(init: Partial<Record<keyof MagickVoiceEvent, unknown>> = {}): MagickVoiceEvent {
    this.#seq += 1;
    const event = {
      id: `evt_fake_${String(this.#seq).padStart(6, '0')}`,
      type: 'message.sent',
      version: 1,
      occurred_at: this.#now().toISOString(),
      account_id: this.#accountId,
      idempotency_key: null,
      data: {},
      ...structuredClone(init),
    } as MagickVoiceEvent;
    this.#entries.push({ seq: this.#seq, event });
    return structuredClone(event);
  }

  /**
   * Drops the events that happened before `before` (default: every event), as the API's retention
   * does. A cursor that pointed before a dropped event is then refused (400 `invalid_request`).
   */
  expire(before?: Date): this {
    const keep = this.#entries.filter((e) => before !== undefined && Date.parse(e.event.occurred_at) >= before.getTime());
    for (const e of this.#entries) if (!keep.includes(e)) this.#floor = Math.max(this.#floor, e.seq);
    this.#entries = keep;
    return this;
  }

  /** Empty, ids restarting. */
  reset(): this {
    this.#entries = [];
    this.#seq = 0;
    this.#floor = 0;
    return this;
  }

  /** `GET /events` (`after`, `limit`). */
  list(query: Record<string, string>): FakeOutcome<ListResponse<MagickVoiceEvent>> {
    const fields = queryProblems(query, ['after', 'limit']);
    if (query.after !== undefined && query.after === '') fields.push('after');
    if (fields.length > 0) return invalidFields(fields);
    // The feed's page is 100 unless asked (the lists' default is 25).
    const limit = query.limit === undefined || query.limit.trim() === '' ? 100 : parseLimit(query.limit)!;
    let after = 0;
    if (query.after !== undefined) {
      const parsed = decode(query.after);
      if (!isObject(parsed) || parsed.v !== 1 || !Number.isInteger(parsed.s) || (parsed.s as number) < 0) {
        return invalidFields(['after'], 'after is not valid; pass back a next_cursor exactly as it was returned');
      }
      after = parsed.s as number;
      if (after < this.#floor) {
        return invalidFields(['after'], 'after is older than the events kept; list again without after');
      }
    }
    const rest = this.#entries.filter((e) => e.seq > after);
    const served = rest.slice(0, limit);
    const last = served[served.length - 1];
    const nextCursor = last !== undefined ? encode({ v: 1, s: last.seq }) : query.after ?? null;
    return {
      ok: true,
      value: { data: structuredClone(served.map((e) => e.event)), next_cursor: nextCursor, has_more: rest.length > limit },
    };
  }
}

