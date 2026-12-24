# @magick-comms/sdk

Node.js SDK for the MagickVoice Integrations API (v1). Node 20+, zero runtime dependencies,
ESM and CommonJS, TypeScript types included.

```bash
npm install @magick-comms/sdk
```

```ts
import { MagickVoice } from '@magick-comms/sdk';

const mv = new MagickVoice(process.env.MAGICKVOICE_API_KEY);
const me = await mv.me();
```

- `new MagickVoice(apiKey?, { baseUrl, timeoutMs, maxRetries, fetch })`
- `mv.me(options?)`: who this key is (integration, key, scopes, account, tenant, capabilities)
- `mv.connections.list(params?, options?)`, `mv.connections.get(id, options?)`
- `mv.templates.list(params?, options?)`, `mv.templates.get(id, options?)`
- `mv.messages.send(body, { idempotencyKey?, ... })` (resolves to `SentMessage`:
  `idempotentReplayed`, `idempotencyKey`, `requestId`), `mv.messages.get(id, options?)`,
  `mv.messages.list(params?, options?)` (`messages.retrieve` was renamed to `messages.get`)
- `mv.automations.list(params?)`, `mv.automations.get(id)`, `mv.automations.run(id, body, { idempotencyKey? })`,
  `mv.automationRuns.get(id)`, `mv.events.list({ after?, limit? })` (oldest first, stable cursor).
  From a newer server `automations.get` also says what the automation reads and sends (`inputs`, `steps`) and
  whether it can (`ready`, `problems`), and a run what became of each step (`steps`, `waiting_until`)
- `webhooks.verify(rawBody, headers, secret, { toleranceSec? })` (also `mv.webhooks`): the typed event, or
  `WebhookSignatureError` (`missing_headers`, `malformed`, `expired`, `mismatch`, `invalid_payload`)
- Lists are lazy `PagePromise`s: `await` for the first `Page`, `for await` for every item.
- Every method takes `{ idempotencyKey?, timeoutMs?, maxRetries?, signal? }`.
- Errors: `MagickVoiceError` and subclasses, with `status`, `code`, `requestId`, `retryable`,
  `retryAfter`.
- Retries on network errors, timeouts, 409 `conflict`, 429 and 5xx with full-jitter backoff and `Retry-After`;
  POSTs carry one `Idempotency-Key` across every retry.
- `paginate()` / `Page` for cursor lists.
- `@magick-comms/sdk/testing`: `FakeMagickVoice`, `startFakeServer()`, `createFakeHandler()`,
  `FakeMessaging`, `FakeAutomations`, `FakeEventLog`, `signWebhook`, `signedDelivery`.

Docs: [quickstart](https://github.com/sapieonic/MagickVoice-sdk/blob/main/docs/quickstart.md), [messaging](https://github.com/sapieonic/MagickVoice-sdk/blob/main/docs/messaging.md),
[automations and events](https://github.com/sapieonic/MagickVoice-sdk/blob/main/docs/automations-and-events.md), [errors](https://github.com/sapieonic/MagickVoice-sdk/blob/main/docs/errors.md),
[retries and idempotency](https://github.com/sapieonic/MagickVoice-sdk/blob/main/docs/retries-and-idempotency.md), [testing](https://github.com/sapieonic/MagickVoice-sdk/blob/main/docs/testing.md).
