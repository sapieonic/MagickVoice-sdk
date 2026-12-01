import { createHmac, timingSafeEqual } from 'node:crypto';
import { MagickVoiceConfigError, WebhookSignatureError } from './errors.js';
import { isObject } from './internal.js';
import type { AutomationRunFinishedEvent, AutomationRunStatus, EventType, MagickVoiceEvent, MessageEvent, MessageEventType } from './types.js';

/** The headers of a signed delivery (lower case, as Node reads them). */
export const WEBHOOK_TIMESTAMP_HEADER = 'x-magick-timestamp';
export const WEBHOOK_SIGNATURE_HEADER = 'x-magick-signature';
export const WEBHOOK_DELIVERY_ID_HEADER = 'x-magick-delivery-id';
/** How far (seconds) a delivery's timestamp may be from now, either way, unless told otherwise. */
export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;
/** The most `v1=` entries one signature header may carry (a secret being rotated signs with two). */
export const MAX_WEBHOOK_SIGNATURES = 8;

const TIMESTAMP = /^\d{1,12}$/;
const HEX_SIGNATURE = /^[0-9a-f]{64}$/;
const MESSAGE_EVENT_TYPES = ['message.sent', 'message.delivered', 'message.read', 'message.failed'] as const satisfies readonly MessageEventType[];
const FINAL_RUN_STATUSES = ['succeeded', 'failed', 'cancelled'] as const satisfies readonly AutomationRunStatus[];
type AssertNever<T extends never> = T;
// Fails to compile when the spec adds an event type this file does not read.
export type _EveryEventTypeRead = AssertNever<Exclude<EventType, (typeof MESSAGE_EVENT_TYPES)[number] | 'automation_run.finished'>>;

/** A delivery's headers: a `Headers`, or Node's `req.headers` (any letter case). */
export type WebhookHeaders = Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface WebhookVerifyOptions {
  /** Seconds a delivery's timestamp may be from now, either way. Default 300. */
  toleranceSec?: number;
  /** For tests: the time to check the timestamp against. Default now. */
  now?: Date;
}

/** `webhooks`: checks a signed delivery from MagickVoice. */
export interface WebhooksResource {
  /**
   * Verifies a delivery and returns the event it carries; throws `WebhookSignatureError` when it
   * does not verify. Pass the body **exactly as received** (the raw bytes or their text, never a
   * re-serialised object), the request's headers and your integration's signing secret. In order:
   *
   * 1. `X-Magick-Timestamp` and `X-Magick-Signature` present and not empty (`missing_headers`;
   *    also for an array of more than one value). A header sent twice and joined with `", "`, as
   *    Node's `req.headers` and `Headers` join it, fails step 2 instead (`malformed`);
   * 2. the signature `t=<unix seconds>,v1=<64 lowercase hex>` (several `v1` allowed, up to 8;
   *    other schemes ignored), its `t` equal to the timestamp header (`malformed`);
   * 3. the timestamp within `toleranceSec` of now, either way (`expired`);
   * 4. HMAC-SHA256 with the secret over `<timestamp>.<rawBody>` equal to one `v1`, compared in
   *    constant time (`mismatch`);
   * 5. the body JSON with the event envelope's base shape: `id`, `type`, `version`,
   *    `occurred_at`, `account_id`, `idempotency_key` (a string or null) and a `data` object
   *    (`invalid_payload`).
   *
   * `data` is not checked against the event's type: narrow with `isMessageEvent` /
   * `isAutomationRunFinishedEvent` (the same as for an `events.list` entry), and ignore what they
   * do not accept. Nothing the body says is read before its signature verifies. Delivery is at
   * least once: de-duplicate on the event's `id`.
   */
  verify(rawBody: string | Uint8Array, headers: WebhookHeaders, secret: string, options?: WebhookVerifyOptions): MagickVoiceEvent;
}

function headerOf(headers: WebhookHeaders, name: string): string | null {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  let value = record[name];
  if (value === undefined) {
    const key = Object.keys(record).find((k) => k.toLowerCase() === name);
    value = key === undefined ? undefined : record[key];
  }
  // An array of more than one value (a header sent twice, kept apart) is not one delivery's.
  // Node's req.headers and Headers join a repeat with ", " instead, which step 2 reads as malformed.
  if (Array.isArray(value)) return value.length === 1 ? (value[0] as string) : null;
  return typeof value === 'string' ? value : null;
}

/** `t=<ts>,v1=<hex>[,v1=<hex>...]`, or null when malformed. Schemes other than `t` and `v1` are ignored. */
function parseSignature(value: string): { t: string; v1: string[] } | null {
  let t: string | null = null;
  const v1: string[] = [];
  for (const part of value.split(',')) {
    const item = part.trim();
    const eq = item.indexOf('=');
    if (eq <= 0) return null;
    const key = item.slice(0, eq);
    const val = item.slice(eq + 1);
    if (key === 't') {
      if (t !== null || !TIMESTAMP.test(val)) return null;
      t = val;
    } else if (key === 'v1') {
      if (!HEX_SIGNATURE.test(val)) return null;
      v1.push(val);
    }
  }
  if (t === null || v1.length === 0 || v1.length > MAX_WEBHOOK_SIGNATURES) return null;
  return { t, v1 };
}

function isEnvelope(value: unknown): value is Record<string, unknown> & MagickVoiceEvent {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    value.id !== '' &&
    typeof value.type === 'string' &&
    value.type !== '' &&
    Number.isInteger(value.version) &&
    (value.version as number) >= 1 &&
    typeof value.occurred_at === 'string' &&
    typeof value.account_id === 'string' &&
    (value.idempotency_key === null || typeof value.idempotency_key === 'string') &&
    isObject(value.data)
  );
}

/** A `message.*` event at version 1 whose data names its message and status. */
export function isMessageEvent(event: unknown): event is MessageEvent {
  if (!isEnvelope(event) || event.version !== 1 || !(MESSAGE_EVENT_TYPES as readonly string[]).includes(event.type)) return false;
  const data = event.data;
  return isObject(data) && typeof data.id === 'string' && data.id !== '' && typeof data.status === 'string';
}

/** An `automation_run.finished` event at version 1 whose data is a finished run. */
export function isAutomationRunFinishedEvent(event: unknown): event is AutomationRunFinishedEvent {
  if (!isEnvelope(event) || event.version !== 1 || event.type !== 'automation_run.finished') return false;
  const data = event.data;
  return (
    isObject(data) &&
    typeof data.id === 'string' &&
    data.id !== '' &&
    typeof data.automation_id === 'string' &&
    typeof data.status === 'string' &&
    (FINAL_RUN_STATUSES as readonly string[]).includes(data.status)
  );
}


function verify(
  rawBody: string | Uint8Array,
  headers: WebhookHeaders,
  secret: string,
  options: WebhookVerifyOptions = {},
): MagickVoiceEvent {
  if (typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array)) {
    throw new MagickVoiceConfigError(
      'webhooks.verify(rawBody): pass the body exactly as received (a string or Buffer), not a parsed object.',
    );
  }
  if (typeof headers !== 'object' || headers === null) {
    throw new MagickVoiceConfigError('webhooks.verify(headers): pass the request headers (a Headers or an object).');
  }
  if (typeof secret !== 'string' || secret === '') {
    // Never echo the secret, not even part of it.
    throw new MagickVoiceConfigError('webhooks.verify(secret): the signing secret must be a non-empty string.');
  }
  const tolerance = options.toleranceSec ?? DEFAULT_WEBHOOK_TOLERANCE_SEC;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new MagickVoiceConfigError('webhooks.verify: toleranceSec must be a number of seconds, 0 or more.');
  }
  if (options.now !== undefined && !(options.now instanceof Date)) {
    throw new MagickVoiceConfigError('webhooks.verify: now must be a valid Date.');
  }
  const nowMs = options.now === undefined ? Date.now() : options.now.getTime();
  if (!Number.isFinite(nowMs)) throw new MagickVoiceConfigError('webhooks.verify: now must be a valid Date.');

  const timestamp = headerOf(headers, WEBHOOK_TIMESTAMP_HEADER);
  const signature = headerOf(headers, WEBHOOK_SIGNATURE_HEADER);
  if (timestamp === null || signature === null || timestamp === '' || signature === '') {
    throw new WebhookSignatureError('missing_headers');
  }
  const parsed = parseSignature(signature);
  if (parsed === null || !TIMESTAMP.test(timestamp) || parsed.t !== timestamp) throw new WebhookSignatureError('malformed');
  if (Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > tolerance) throw new WebhookSignatureError('expired');

  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
  let matched = false;
  for (const candidate of parsed.v1) {
    const given = Buffer.from(candidate, 'hex');
    // Every entry is compared (no early exit), each on buffers of equal length.
    if (given.length === expected.length && timingSafeEqual(given, expected)) matched = true;
  }
  if (!matched) throw new WebhookSignatureError('mismatch');

  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    throw new WebhookSignatureError('invalid_payload');
  }
  // The base shape only: what the data holds is for the guards (isMessageEvent, ...).
  if (!isEnvelope(value)) throw new WebhookSignatureError('invalid_payload');
  return value;
}

/** `webhooks.verify(rawBody, headers, secret, { toleranceSec })`: see `WebhooksResource`. Needs no API key. */
export const webhooks: WebhooksResource = Object.freeze({ verify });
