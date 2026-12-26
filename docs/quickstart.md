# Quickstart (Node.js)

Node 20 or later. The package has no runtime dependencies.

```bash
npm install @magick-comms/sdk
```

Create an integration in MagickVoice (Settings, Integrations); it shows the API key **once**. Keep
it in a secret store and pass it through the environment:

```bash
export MAGICKVOICE_API_KEY=mvk_live_...
```

```ts
import { MagickVoice } from '@magick-comms/sdk';            // ESM
// const { MagickVoice } = require('@magick-comms/sdk');    // CommonJS

const mv = new MagickVoice(process.env.MAGICKVOICE_API_KEY);

const me = await mv.me();
console.log(me.integration.name, me.account.name, me.scopes);
console.log(me.capabilities['messaging.whatsapp']); // effective capabilities, by catalog key
console.log(me.requestId);                          // X-Request-Id, for support
```

`capabilities` is keyed by MagickVoice's capability catalog keys, which are dotted: for example
`integrations`, `messaging.whatsapp`, `automations`, `calls`.

`new MagickVoice()` with no argument reads `MAGICKVOICE_API_KEY`.

## Options

```ts
const mv = new MagickVoice(apiKey, {
  baseUrl: 'https://appi.magickvoice.com', // default; https only (http for localhost,
                                          // 127.0.0.0/8 and [::1]); no query, fragment or credentials
  timeoutMs: 30_000,                      // per attempt, default 30 s
  maxRetries: 2,                          // default 2 (three attempts); 0 = exactly one attempt
  fetch: customFetch,                     // default: global fetch
});

await mv.me({ timeoutMs: 5_000, maxRetries: 0, signal: AbortSignal.timeout(10_000) });
```

Every method takes `{ idempotencyKey?, timeoutMs?, maxRetries?, signal? }` last.

## The key

The constructor checks the key's shape (`mvk_live_` and 40 lowercase hex characters) and throws a
`MagickVoiceConfigError` (a `TypeError`) at once if it is wrong. Test keys (`mvk_test_`) are not
available yet and are refused with a message saying so. The key never appears in error messages,
`toString()`, `JSON.stringify()` or `util.inspect()` of the client.

## Send a WhatsApp message

```ts
const [connection] = (await mv.connections.list({ channel: 'whatsapp' })).data;
const message = await mv.messages.send(
  {
    connection_id: connection.id,
    to: '+919876543210',
    template: { name: 'payment_reminder', language: 'en', variables: { customer_name: 'Asha', amount: '1,250', 'button.0.1': 'inv-123' } },
  },
  { idempotencyKey: `reminder-${reminder.id}` },
);
const latest = await mv.messages.get(message.id); // queued, sent, delivered, read or failed
```

See [messaging](messaging.md).

Next: [messaging](messaging.md), [automations and events](automations-and-events.md), [errors](errors.md), [retries and idempotency](retries-and-idempotency.md),
[testing with the fake](testing.md).
