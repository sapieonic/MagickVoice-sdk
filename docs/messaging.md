# Messaging: connections, templates, messages

Send WhatsApp messages from the account's own numbers, and follow their status. Needs a key
with `messaging.read` (lists and reads) and `messaging.send` (sends), and the account's
`messaging.whatsapp` capability.

```ts
import { MagickVoice, ValidationError } from '@magickvoice/sdk';

const mv = new MagickVoice(process.env.MAGICKVOICE_API_KEY);
```

## Connections: the sending numbers

```ts
for await (const c of mv.connections.list({ channel: 'whatsapp' })) {
  console.log(c.id, c.name, c.status, c.phone_number); // status: active | inactive
}
const connection = await mv.connections.get(connectionId);
```

`channel` is `whatsapp` (a WhatsApp Business number: approved templates only) or
`whatsapp_personal` (a linked personal number: free text only). Only an `active` connection sends.

## Templates

```ts
const page = await mv.templates.list({ status: 'approved', language: 'en' });
for (const t of page.data) console.log(t.name, t.language, t.parameters.map((p) => p.variable));

const template = await mv.templates.get(templateId);
```

Each parameter's `variable` is the key to use in `template.variables` when you send: the
placeholder itself for the body (`"1"`, `"customer_name"`), `"header.<key>"` for a header and
`"button.<index>.<key>"` for a button. A parameter with `variable: null` (a media or location
header, see `requires_media_header`) cannot go in `variables`: send that template with
`template.components` instead.

## Sending

```ts
const message = await mv.messages.send(
  {
    connection_id: connection.id,
    to: '+919876543210', // E.164
    template: {
      name: 'payment_reminder',
      language: 'en',
      variables: { customer_name: 'Asha', amount: '1,250', 'button.0.1': 'inv-123' },
    },
  },
  { idempotencyKey: `reminder-${reminder.id}` },
);

message.status;             // 'queued': accepted, not yet sent
message.requestId;          // X-Request-Id, for support
message.idempotentReplayed; // true when the API answered with the stored first answer
message.idempotencyKey;     // the key the call sent
```

Free text, on a `whatsapp_personal` connection:

```ts
await mv.messages.send({ connection_id, to: '+919876543210', text: 'Your callback is at 3:00 PM.' });
```

A template with a media header, in the raw form:

```ts
await mv.messages.send({
  connection_id,
  to: '+919876543210',
  template: {
    name: 'order_update',
    language: 'en',
    components: [
      { type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/order.png' } }] },
      { type: 'body', parameters: [{ type: 'text', text: 'ORD-7' }] },
    ],
  },
});
```

The body takes exactly one of `template` or `text`, and a template takes `variables` or
`components`, not both. The types say so (`SendMessageParams`); the API refuses the rest with
400 `invalid_request`.

### The idempotency key

`messages.send` always sends an `Idempotency-Key`, and every retry of the call resends the same
one, so a retry after a timeout or a 5xx never sends or charges twice.

- **Pass your own key** whenever the call itself may run again: a job retry, a worker restarted
  after a crash, an outbox row sent twice. Use something stable for the intended message, such
  as your record's id. The same key with the same body is answered with the first answer
  (`idempotentReplayed: true`); with another body it is `ConflictError`
  `idempotency_key_reused`.
- **Without one, the SDK generates a UUID** for the call, as it does for every POST. That covers
  the client's own retries only: a second call is a second message. The generated key is on the
  result (`message.idempotencyKey`).

Replays last 24 hours per API key. After that the request runs again, but a send's key stays
bound to its message at the messaging service: the same key and body later returns the original
message (`idempotentReplayed: true`) and sends and costs nothing, **provided the send still
passes its checks**. The connection, capability, template, variable and credit checks run first,
so a connection that has gone inactive, a template no longer approved or no credits left is
refused (422, 403, 404 or 402) as any send would be. See [retries and idempotency](retries-and-idempotency.md).

## Following the status

```ts
const m = await mv.messages.get(message.id);
// m.status: queued -> sent -> delivered -> read, or failed
if (m.status === 'failed') console.log(m.failure?.code); // e.g. outside_service_window

for await (const m of mv.messages.list({ to: '+919876543210', status: 'failed' })) { ... }
```

`messages.get` was `messages.retrieve` until this release (renamed, a breaking change: replace the call;
the arguments and the result are the same).

Status only moves forward. `sent_at`, `delivered_at`, `read_at` and `failed_at` are set as it
happens. Branch on `failure.code`, never on `failure.message`.

## Lists

Every `list` returns a lazy `PagePromise`: nothing is requested until you `await` it (the first
`Page`: `data`, `nextCursor`, `hasNextPage()`, `getNextPage()`, `pages()`) or `for await` it
(every item, fetching pages as it goes). `limit` is 1 to 100 (default 25). Lists are newest
first.

## When a send is refused

In the order the API checks:

| What | Error |
|---|---|
| The key lacks `messaging.send` | `PermissionDeniedError` `permission_denied` (403), `details.required_scope` |
| Body shape (both or neither of template and text, both variables and components, `to` not E.164, ...) | `ValidationError` `invalid_request` (400), `details.fields` names the fields |
| A `connection_id` that is not the account's | `NotFoundError` `not_found` (404) |
| Messaging, or the connection's channel, is off for the account | `PermissionDeniedError` `capability_disabled` (403), `details.capability`: `messaging`, `messaging.whatsapp` or `messaging.whatsapp_personal` |
| The request is well formed but cannot be sent | `ValidationError` `validation_failed` (422), with `details.reason` and `details.field` |
| Too few credits (checked last) | `InsufficientCreditsError` `insufficient_credits` (402) |

The first two take no idempotency key: fix the body and resend with the same key. Everything
after is stored under the key, except the 402.

`details.reason` of a 422 is one of `SEND_MESSAGE_VALIDATION_REASONS`:

| reason | meaning |
|---|---|
| `template_not_found` | no template with this name and language |
| `template_not_approved` | the template is not approved |
| `missing_variables` | `details.variables` names the missing keys |
| `unknown_variables` | `details.variables` names keys the template does not take |
| `components_required` | the template has a media or location parameter: use `components` |
| `template_not_supported` | the connection sends free text only |
| `text_not_supported` | the connection sends templates only |
| `connection_inactive` | the connection cannot send now |
| `rejected_by_provider` | WhatsApp refused it |

`details` is `SendMessageValidationDetails`: `reason`, `field` (the request field it is
about: `text`, `template`, `template.variables` or `template.components`) and, for the variable
reasons, `variables`, which lists names, never values.

```ts
try {
  await mv.messages.send(body, { idempotencyKey });
} catch (err) {
  if (err instanceof ValidationError && err.code === 'validation_failed') {
    switch (err.details?.reason) {
      case 'missing_variables':
        console.error('missing', err.details.variables);
        break;
      // ...
    }
  }
  throw err;
}
```

A 422 is stored under its idempotency key like any answer: sending the same key and body again
gets the same refusal. Fix the cause and send with a new key.
