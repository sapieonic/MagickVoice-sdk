import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  MagickVoice,
  MagickVoiceConfigError,
  MagickVoiceError,
  WEBHOOK_SIGNATURE_ERROR_CODES,
  WebhookSignatureError,
  isAutomationRunFinishedEvent,
  isMessageEvent,
  webhooks,
} from '../src/index.js';
import type { MagickVoiceEvent, WebhookSignatureErrorCode } from '../src/index.js';
import { FAKE_API_KEY, FAKE_WEBHOOK_SECRET, FakeMagickVoice, signWebhook, signedDelivery } from '../src/testing/index.js';

// A vector computed outside the SDK (openssl dgst -sha256 -hmac <secret> over "<ts>.<body>").
const BODY =
  '{"id":"evt_1","type":"message.delivered","version":1,"occurred_at":"2026-01-02T00:00:00.000Z","account_id":"acc_1","idempotency_key":"run_1","data":{"id":"m_1","status":"delivered","to":"+919876543210"}}';
const TS = '1767312000';
const SIG = '6ec4fddc57bdb7071a9dd0be86f59cb2cafd886e3642f6f0ef36d3438c35efa5';
const NOW = new Date(Number(TS) * 1000);
const headers = (over: Record<string, string | string[] | undefined> = {}): Record<string, string | string[] | undefined> => ({
  'x-magick-timestamp': TS,
  'x-magick-signature': `t=${TS},v1=${SIG}`,
  'x-magick-delivery-id': 'dlv_1',
  ...over,
});

function codeOf(fn: () => unknown): WebhookSignatureErrorCode | 'none' {
  try {
    fn();
    return 'none';
  } catch (err) {
    expect(err).toBeInstanceOf(WebhookSignatureError);
    return (err as WebhookSignatureError).code;
  }
}

describe('webhooks.verify', () => {
  it('verifies the pinned vector and returns the typed event', () => {
    const event = webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, { now: NOW });
    expect(event).toEqual(JSON.parse(BODY));
    expect(isMessageEvent(event)).toBe(true);
    expect(isAutomationRunFinishedEvent(event)).toBe(false);
    if (isMessageEvent(event)) expect(event.data.status).toBe('delivered');
  });

  it('takes a Buffer or Uint8Array body, a Headers object and header names in any case', () => {
    expect(webhooks.verify(Buffer.from(BODY), headers(), FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
    expect(webhooks.verify(new TextEncoder().encode(BODY), headers(), FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
    expect(webhooks.verify(BODY, new Headers(headers() as Record<string, string>), FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
    const upper = { 'X-Magick-Timestamp': TS, 'X-Magick-Signature': `t=${TS},v1=${SIG}` };
    expect(webhooks.verify(BODY, upper, FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
    // An array of one value (as `req.headersDistinct` gives a header sent once) is that value.
    expect(webhooks.verify(BODY, headers({ 'x-magick-signature': [`t=${TS},v1=${SIG}`] }), FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
  });

  it('is on every client too, and needs no key', () => {
    const mv = new MagickVoice(FAKE_API_KEY);
    expect(mv.webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
    expect(new FakeMagickVoice().webhooks).toBe(webhooks);
  });

  it('missing_headers: either header absent, empty, or an array of more than one value', () => {
    expect(codeOf(() => webhooks.verify(BODY, headers({ 'x-magick-timestamp': undefined }), FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('missing_headers');
    expect(codeOf(() => webhooks.verify(BODY, headers({ 'x-magick-signature': undefined }), FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('missing_headers');
    expect(codeOf(() => webhooks.verify(BODY, headers({ 'x-magick-signature': '' }), FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('missing_headers');
    expect(codeOf(() => webhooks.verify(BODY, {}, FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('missing_headers');
    const twice = headers({ 'x-magick-signature': [`t=${TS},v1=${SIG}`, `t=${TS},v1=${SIG}`] });
    expect(codeOf(() => webhooks.verify(BODY, twice, FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('missing_headers');
  });

  it('malformed: a header sent twice and joined with ", " (Node req.headers, Headers)', () => {
    const sig = `t=${TS},v1=${SIG}`;
    const joined = headers({ 'x-magick-signature': `${sig}, ${sig}` });
    expect(codeOf(() => webhooks.verify(BODY, joined, FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('malformed');
    const h = new Headers(headers() as Record<string, string>);
    h.append('x-magick-timestamp', TS);
    expect(h.get('x-magick-timestamp')).toBe(`${TS}, ${TS}`);
    expect(codeOf(() => webhooks.verify(BODY, h, FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('malformed');
  });

  it('malformed: the signature header or the timestamp is not the agreed shape', () => {
    for (const sig of [
      `v1=${SIG}`, // no t
      `t=${TS}`, // no v1
      `t=${TS},t=${TS},v1=${SIG}`, // t twice
      `t=${TS},v1=${SIG.toUpperCase()}`, // hex is lower case
      `t=${TS},v1=${SIG.slice(2)}`, // short
      `t=${TS},v1=zz${SIG.slice(2)}`,
      `t=${TS},${SIG}`, // not key=value
      `t=abc,v1=${SIG}`,
      `t=${Number(TS) + 1},v1=${SIG}`, // t differs from the timestamp header
      [`t=${TS}`, ...Array.from({ length: 9 }, () => `v1=${SIG}`)].join(','), // more than 8
    ]) {
      expect(codeOf(() => webhooks.verify(BODY, headers({ 'x-magick-signature': sig }), FAKE_WEBHOOK_SECRET, { now: NOW })), sig).toBe('malformed');
    }
    expect(codeOf(() => webhooks.verify(BODY, headers({ 'x-magick-timestamp': '1767312000.5' }), FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('malformed');
  });

  it('ignores schemes other than t and v1, and accepts any v1 that matches (rotation)', () => {
    const other = 'a'.repeat(64);
    const sig = `t=${TS},v0=whatever,v1=${other},v1=${SIG}`;
    expect(webhooks.verify(BODY, headers({ 'x-magick-signature': sig }), FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
    const signed = signWebhook(BODY, 'whsec_new', { timestamp: NOW, extraSecrets: [FAKE_WEBHOOK_SECRET] });
    expect(webhooks.verify(signed.rawBody, signed.headers, FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
    expect(webhooks.verify(signed.rawBody, signed.headers, 'whsec_new', { now: NOW }).id).toBe('evt_1');
  });

  it('expired: more than toleranceSec either way, inclusive edge accepted', () => {
    const at = (s: number) => ({ now: new Date((Number(TS) + s) * 1000) });
    expect(codeOf(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, at(300)))).toBe('none');
    expect(codeOf(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, at(-300)))).toBe('none');
    expect(codeOf(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, at(301)))).toBe('expired');
    expect(codeOf(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, at(-301)))).toBe('expired');
    expect(codeOf(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, { ...at(30), toleranceSec: 10 }))).toBe('expired');
    expect(codeOf(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, { ...at(3600), toleranceSec: 3600 }))).toBe('none');
    // Default: the real clock, against which this 2026 vector is long expired.
    expect(codeOf(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET))).toBe('expired');
  });

  it('expired is checked before the signature: a stale replay is refused whatever it says', () => {
    expect(codeOf(() => webhooks.verify(`${BODY} `, headers(), 'wrong', { now: new Date(0) }))).toBe('expired');
  });

  it('mismatch: a changed body, another secret, or another timestamp', () => {
    expect(codeOf(() => webhooks.verify(BODY.replace('delivered', 'read'), headers(), FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('mismatch');
    expect(codeOf(() => webhooks.verify(`${BODY}\n`, headers(), FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('mismatch');
    expect(codeOf(() => webhooks.verify(BODY, headers(), `${FAKE_WEBHOOK_SECRET}0`, { now: NOW }))).toBe('mismatch');
    const ts = String(Number(TS) + 1);
    const moved = headers({ 'x-magick-timestamp': ts, 'x-magick-signature': `t=${ts},v1=${SIG}` });
    expect(codeOf(() => webhooks.verify(BODY, moved, FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('mismatch');
    // Re-serialised JSON is not the bytes that were signed.
    expect(codeOf(() => webhooks.verify(JSON.stringify(JSON.parse(BODY), null, 1), headers(), FAKE_WEBHOOK_SECRET, { now: NOW }))).toBe('mismatch');
  });

  it('invalid_payload: signed, but not JSON with the envelope base shape (a data object included)', () => {
    const verifySigned = (raw: string) => {
      const d = signWebhook(raw, FAKE_WEBHOOK_SECRET, { timestamp: NOW });
      return codeOf(() => webhooks.verify(d.rawBody, d.headers, FAKE_WEBHOOK_SECRET, { now: NOW }));
    };
    const base = JSON.parse(BODY) as Record<string, unknown>;
    expect(verifySigned('not json')).toBe('invalid_payload');
    expect(verifySigned('[]')).toBe('invalid_payload');
    expect(verifySigned(JSON.stringify({ ...base, id: '' }))).toBe('invalid_payload');
    expect(verifySigned(JSON.stringify({ ...base, version: '1' }))).toBe('invalid_payload');
    expect(verifySigned(JSON.stringify({ ...base, account_id: 5 }))).toBe('invalid_payload');
    expect(verifySigned(JSON.stringify({ ...base, data: 'x' }))).toBe('invalid_payload');
    expect(verifySigned(JSON.stringify({ ...base, data: null }))).toBe('invalid_payload');
    expect(verifySigned(JSON.stringify({ ...base, data: [] }))).toBe('invalid_payload');
    const { idempotency_key: _k, ...noKey } = base;
    expect(verifySigned(JSON.stringify(noKey))).toBe('invalid_payload');
  });

  it('does not check data against the type: a known type with other data is returned, and the guards refuse it', () => {
    const base = JSON.parse(BODY) as Record<string, unknown>;
    for (const event of [
      { ...base, data: { status: 'read' } },
      { ...base, type: 'automation_run.finished', data: { id: 'r', automation_id: 'a', status: 'running' } },
    ]) {
      const d = signedDelivery(event, FAKE_WEBHOOK_SECRET, { timestamp: NOW });
      const got = webhooks.verify(d.rawBody, d.headers, FAKE_WEBHOOK_SECRET, { now: NOW });
      expect(got).toEqual(event);
      expect(isMessageEvent(got) || isAutomationRunFinishedEvent(got)).toBe(false);
    }
  });

  it('accepts a type or version it does not know (a newer API), as an UnknownEvent', () => {
    const base = JSON.parse(BODY) as Record<string, unknown>;
    for (const event of [
      { ...base, type: 'call.finished', data: { anything: true } },
      { ...base, version: 2, data: {} },
    ]) {
      const d = signedDelivery(event, FAKE_WEBHOOK_SECRET, { timestamp: NOW });
      const got: MagickVoiceEvent = webhooks.verify(d.rawBody, d.headers, FAKE_WEBHOOK_SECRET, { now: NOW });
      expect(got).toEqual(event);
      expect(isMessageEvent(got) || isAutomationRunFinishedEvent(got)).toBe(false);
    }
  });

  it('the error: branded, a MagickVoiceError with status null, never the secret, body or signature', () => {
    const secret = 'whsec_secret_never_shown_0123456789';
    let caught: unknown;
    try {
      webhooks.verify(BODY, headers(), secret, { now: NOW });
    } catch (err) {
      caught = err;
    }
    const err = caught as WebhookSignatureError;
    expect(err).toBeInstanceOf(WebhookSignatureError);
    expect(err).toBeInstanceOf(MagickVoiceError);
    expect(err.name).toBe('WebhookSignatureError');
    expect(err.code).toBe('mismatch');
    expect(err.status).toBeNull();
    expect(err.retryable).toBe(false);
    expect(err.details).toBeNull();
    const shown = [err.message, err.stack ?? '', String(err), JSON.stringify(err), inspect(err, { depth: 5 })].join('\n');
    for (const leak of [secret, 'secret_never', SIG, 'evt_1', '+919876543210']) expect(shown).not.toContain(leak);
    expect(WEBHOOK_SIGNATURE_ERROR_CODES).toEqual(['missing_headers', 'malformed', 'expired', 'mismatch', 'invalid_payload']);
  });

  it('refuses its own arguments with MagickVoiceConfigError (never echoing the secret)', () => {
    const parsed = JSON.parse(BODY) as unknown;
    expect(() => webhooks.verify(parsed as string, headers(), FAKE_WEBHOOK_SECRET)).toThrow(MagickVoiceConfigError);
    expect(() => webhooks.verify(BODY, null as never, FAKE_WEBHOOK_SECRET)).toThrow(MagickVoiceConfigError);
    expect(() => webhooks.verify(BODY, headers(), '')).toThrow(MagickVoiceConfigError);
    expect(() => webhooks.verify(BODY, headers(), undefined as never)).toThrow(MagickVoiceConfigError);
    for (const toleranceSec of [-1, Number.NaN, Infinity, '300' as never]) {
      expect(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, { toleranceSec })).toThrow(MagickVoiceConfigError);
    }
    expect(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, { now: new Date('x') })).toThrow(MagickVoiceConfigError);
    for (const now of [Number(TS) * 1000, TS, null, {}] as never[]) {
      expect(() => webhooks.verify(BODY, headers(), FAKE_WEBHOOK_SECRET, { now })).toThrow(MagickVoiceConfigError);
    }
  });

  it('the test signer and the verifier agree, and the signer reproduces the pinned vector', () => {
    const d = signWebhook(BODY, FAKE_WEBHOOK_SECRET, { timestamp: Number(TS), deliveryId: 'dlv_9' });
    expect(d.headers).toEqual({
      'content-type': 'application/json',
      'x-magick-timestamp': TS,
      'x-magick-signature': `t=${TS},v1=${SIG}`,
      'x-magick-delivery-id': 'dlv_9',
      'user-agent': 'MagickVoice-Webhooks/1.0',
    });
    expect(signedDelivery(JSON.parse(BODY), FAKE_WEBHOOK_SECRET).headers).toMatchObject({
      'x-magick-delivery-id': 'evt_1',
      'x-magick-event': 'message.delivered',
    });
    expect(webhooks.verify(d.rawBody, d.headers, FAKE_WEBHOOK_SECRET, { now: NOW }).id).toBe('evt_1');
  });
});
