# @magickvoice/sdk

Node.js SDK for the MagickVoice Integrations API (v1). Node 20+, zero runtime dependencies,
ESM and CommonJS, TypeScript types included.

```ts
import { MagickVoice } from '@magickvoice/sdk';

const mv = new MagickVoice(process.env.MAGICKVOICE_API_KEY);
const me = await mv.me();
```

- `new MagickVoice(apiKey?, { baseUrl, timeoutMs, maxRetries, fetch })`
- `mv.me(options?)`: who this key is (integration, key, scopes, account, tenant, capabilities)
- `mv.connections.list(params?, options?)`, `mv.connections.get(id, options?)`
- `mv.templates.list(params?, options?)`, `mv.templates.get(id, options?)`
- `mv.messages.send(body, { idempotencyKey?, ... })` (resolves to `SentMessage`:
  `idempotentReplayed`, `idempotencyKey`, `requestId`), `mv.messages.retrieve(id, options?)`,
  `mv.messages.list(params?, options?)`
- Lists are lazy `PagePromise`s: `await` for the first `Page`, `for await` for every item.
- Every method takes `{ idempotencyKey?, timeoutMs?, maxRetries?, signal? }`.
- Errors: `MagickVoiceError` and subclasses, with `status`, `code`, `requestId`, `retryable`,
  `retryAfter`.
- Retries on network errors, timeouts, 409 `conflict`, 429 and 5xx with full-jitter backoff and `Retry-After`;
  POSTs carry one `Idempotency-Key` across every retry.
- `paginate()` / `Page` for cursor lists.
- `@magickvoice/sdk/testing`: `FakeMagickVoice`, `startFakeServer()`, `createFakeHandler()`,
  `FakeMessaging`.

Docs: [quickstart](../../docs/quickstart.md), [messaging](../../docs/messaging.md), [errors](../../docs/errors.md),
[retries and idempotency](../../docs/retries-and-idempotency.md), [testing](../../docs/testing.md).
