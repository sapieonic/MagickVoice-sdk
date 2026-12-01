import { createHmac, randomUUID } from 'node:crypto';

// Signs deliveries the way MagickVoice does, for tests of a receiver. Written apart from
// `webhooks.verify` (no shared code), so a fault in either shows up against the other.

/** A signing secret for tests (`whsec_` + 64 hex, MagickVoice's shape). Not a real secret. */
export const FAKE_WEBHOOK_SECRET = 'whsec_00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

export interface SignWebhookOptions {
  /** The delivery's time, unix seconds or a Date. Default now. */
  timestamp?: number | Date;
  /** `X-Magick-Delivery-Id`. Default the event's `id` (`signedDelivery`), else a fresh UUID. */
  deliveryId?: string;
  /** Extra `v1=` signatures to append (e.g. one by an older secret, during a rotation). */
  extraSecrets?: string[];
}

/** A signed delivery: the exact body to send and its headers (lower-case names). */
export interface SignedDelivery {
  rawBody: string;
  headers: {
    'content-type': 'application/json';
    'x-magick-timestamp': string;
    'x-magick-signature': string;
    'x-magick-delivery-id': string;
  };
}

function hmacHex(secret: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', secret).update(Buffer.from(`${timestamp}.${rawBody}`, 'utf8')).digest('hex');
}

/**
 * Signs `rawBody` as MagickVoice signs a delivery: `X-Magick-Timestamp: <ts>`,
 * `X-Magick-Signature: t=<ts>,v1=<HMAC-SHA256(secret, "<ts>.<rawBody>") hex>`, `X-Magick-Delivery-Id`.
 */
export function signWebhook(rawBody: string, secret: string, options: SignWebhookOptions = {}): SignedDelivery {
  const at = options.timestamp ?? new Date();
  const ts = String(at instanceof Date ? Math.floor(at.getTime() / 1000) : Math.floor(at));
  const signatures = [secret, ...(options.extraSecrets ?? [])].map((s) => `v1=${hmacHex(s, ts, rawBody)}`);
  return {
    rawBody,
    headers: {
      'content-type': 'application/json',
      'x-magick-timestamp': ts,
      'x-magick-signature': [`t=${ts}`, ...signatures].join(','),
      'x-magick-delivery-id': options.deliveryId ?? randomUUID(),
    },
  };
}

/** `signWebhook(JSON.stringify(event), secret, options)`: an event (e.g. from `eventLog.events`) as a delivery. */
export function signedDelivery(event: unknown, secret: string, options: SignWebhookOptions = {}): SignedDelivery {
  const id = typeof event === 'object' && event !== null ? (event as { id?: unknown }).id : undefined;
  return signWebhook(JSON.stringify(event), secret, {
    ...(typeof id === 'string' ? { deliveryId: id } : {}),
    ...options,
  });
}
