# Testing with the fake

`@magick-comms/sdk/testing` ships two fakes. Neither needs network access or a real key.

## Breaking changes for tests

- `FakeMethod` `'messages.retrieve'` is now `'messages.get'` (the client method was renamed), and
  the new methods are `'automations.list'`, `'automations.get'`, `'automations.run'`,
  `'automationRuns.get'` and `'events.list'`. `fake.calls` records the new names.
- `failNext(..., { method })` throws a `RangeError` for a method the fake does not have (an old
  `'messages.retrieve'` included), instead of queueing an error no call would ever take.
- `FAKE_IDENTITY.scopes` grew: `messaging.send`, `messaging.read`, `automations.read`,
  `automations.trigger`, `events.read`. A test that compares it, or `me()`, whole must expect the
  new scopes; give the fake an identity with fewer to test a 403.
- `MagickVoiceClient` gained `automations`, `automationRuns`, `events` and `webhooks`. A
  hand-written stand-in that implements the interface must add them (or use `FakeMagickVoice`).

## In-memory: `FakeMagickVoice`

Same public methods as `MagickVoice` (both implement `MagickVoiceClient`), so type your code
against the interface and pass the fake in tests:

```ts
import type { MagickVoiceClient } from '@magick-comms/sdk';
import { FakeMagickVoice, FAKE_IDENTITY } from '@magick-comms/sdk/testing';

const fake = new FakeMagickVoice({ identity: { ...FAKE_IDENTITY, scopes: ['messaging.send'] } });
fake.failNext('rate_limited', { retryAfter: 3 }).failNext('capability_disabled');

await expect(connect(fake)).rejects.toMatchObject({ code: 'rate_limited' });
expect(fake.calls).toEqual([{ method: 'me', options: undefined }]);
```

- `failNext(code | error, { status?, message?, retryAfter?, requestId?, details?, method? })`
  queues an error for the next call (with `method`, e.g. `'messages.send'`, for the next call of
  that method only); it is built exactly as the real client would build it (same class, status
  and `retryable`). As on the fake server, a call takes it only after its scope and body checks:
  a call refused with 403 `permission_denied` or a 400 leaves it queued. The fake does not
  retry: a queued error is the final outcome. On
  `messages.send` it is the endpoint's answer, as a queued response is on the fake server: it
  is taken only by a send that holds its `Idempotency-Key` claim (a replay never takes one), and
  it is stored and replayed under that key like any answer, unless it is a 402, 409, 429, 5xx
  or connection error, which release the key.
- `calls` (`{ method, options, id?, params?, body?, idempotencyKey? }`; a list records one call
  per page, a later page's `params` carrying its cursor as `cursor`, or `after` for `events.list`), `setIdentity(me)`, `reset()`.
- `new FakeMagickVoice({ apiKey })` checks the key with the real rules. Idempotency keys are
  per API key (this one, else `FAKE_API_KEY`), in the same store type the fake server uses.

Messaging answers from `fake.messaging`, a `FakeMessaging` (below), under the API's rules: the
scopes and capabilities of `identity`, the 400 body checks, 404, 402 and the 422 reasons (in the
API's order, below), and idempotency (the
same key and body again resolves to the first answer with `idempotentReplayed: true`; the same
key with another body is `ConflictError` `idempotency_key_reused`):

```ts
const fake = new FakeMagickVoice({ now: () => new Date('2026-02-01T10:00:00Z') });
const sent = await sendReminder(fake, reminder);          // your code, typed MagickVoiceClient
expect(fake.messaging.messages).toHaveLength(1);
fake.messaging.setMessageStatus(sent.id, 'delivered');
await expect(fake.messages.get(sent.id)).resolves.toMatchObject({ status: 'delivered' });

fake.failNext('validation_failed', { method: 'messages.send', details: { reason: 'rejected_by_provider' } });
fake.messaging.setCredits(0);                              // the send after that is 402
```

## Over HTTP: `startFakeServer()`

A small `node:http` server speaking the v1 API, for tests that should exercise the real client
(headers, retries, timeouts):

```ts
import { MagickVoice } from '@magick-comms/sdk';
import { FAKE_API_KEY, FAKE_IDENTITY, startFakeServer } from '@magick-comms/sdk/testing';

const server = await startFakeServer();             // 127.0.0.1, a free port
const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url });

server.enqueueError('service_unavailable');         // next request: 503 envelope
server.enqueue({ status: 200, body: FAKE_IDENTITY, delayMs: 5_000 }); // slow (timeouts)
server.enqueue({ reset: true });                    // connection reset
server.enqueue({ status: 502, rawBody: '<html>' }); // not the envelope
server.enqueueError('rate_limited', { retryAfter: 2 });

await mv.me();
server.requests;   // what arrived: method, path, query, headers (lower-case), body
server.messaging;  // connections, templates, messages, credits (see below)
server.reset();    // clear queue, requests, idempotency store; messaging back to its start
await server.close();
```

The fake checks what the API checks, in the same order:

1. **The key, on every path.** `Authorization: Bearer <key>` against `apiKeys` (default
   `[FAKE_API_KEY]`; `addApiKey`, `revokeApiKey`). Without an accepted key every path is 401
   `unauthenticated`, `/integrations/v1` itself and unknown paths included; their 404 (and a
   body's 413) goes only to a valid key.
2. **`Idempotency-Key` on a v1 POST** to an endpoint (a queued response or the echo route; a
   POST to an unknown path is just 404, as the API's catch-all is not an endpoint):
   - missing, or not 1 to 255 printable ASCII: 400 `invalid_request`;
   - the same key while its first request is still being answered (a `delayMs` or `stallBodyMs`
     still running, even after the client gave up): 409 `conflict`;
   - the same key with a different request (method, path with query, or body by value):
     409 `idempotency_key_reused`;
   - the same key after a stored answer: that answer again (status, `content-type`, body) with
     `Idempotent-Replayed: true`.

   Like the API, the fake stores every answer except 402, 409, 429 and 5xx (and a `reset`): for
   those the claim is released and a retry with the same key runs again (takes the next queued
   response, or the route). Keys are per API key, kept for `idempotencyTtlMs` by the fake's
   clock (`now`); a send stays bound to its message after that, provided it still passes its
   checks (below).

Routes, when nothing is queued:

- `GET /integrations/v1/me`: answers `identity` (default `FAKE_IDENTITY` with the key's prefix;
  `setIdentity` takes a value or a function of the key).
- The messaging routes, from `messaging` (above).
- Test-only (`testRoutes`, default on): `GET /integrations/v1/_test/items?cursor=&limit=` (a cursor
  list over `items`) and `POST /integrations/v1/_test/echo` (echoes the body and
  `Idempotency-Key`; a body that is not JSON is 400).
- Anything else: 404 `not_found`.

Queued responses are taken first-in first-out, optionally only by a request with a given
`method` and `path`. A request refused by the checks above (or answered by a replay) leaves the
queue as it is, unless the queued response sets `skipAuth: true`: then it is served as is even
to a request without an accepted key. `stallBodyMs` sends the status and headers at once and
holds the body (a timeout while reading the body).

`X-Request-Id`: the real API sends one on every response, and so does every answer of the
fake's own (routes, refusals, replays): `req_fake_000001`, `..._000002`, ... A queued response
carries exactly the headers given, so it has none unless you script one (`enqueueError` always
does). That is deliberate, a hook for testing a client's fallback to the envelope's
`request_id`; script an `x-request-id` when you want the real API's shape.

Safety limits (the fake may run inside a shared e2e simulator):

- `requests` records `authorization` redacted (`Bearer mvk_live_012345...4567`) plus
  `authorized: boolean`; never the key. The key is also cut (`[redacted]`) from every other
  header, the path, the query and the body of the record, wherever a caller put it. It keeps
  the latest `maxRecordedRequests` (1000).
- A body over `maxBodyBytes` (1 MiB) gets 413 and is not kept.
- The idempotency store keeps at most `maxIdempotencyKeys` (1000) for `idempotencyTtlMs` (24 h).
- `FAKE_IDENTITY` is deeply frozen; `/me` and `FakeMagickVoice` answer fresh copies.
- `startFakeServer({ host: '::1' })` gives `http://[::1]:<port>`.

## Messaging state: `FakeMessaging`

Both fakes keep their connections, templates, messages and credits in a `FakeMessaging`
(`fake.messaging`, `server.messaging`; `createFakeHandler(...).messaging`). Options, on
`new FakeMagickVoice({ messaging })`, `startFakeServer({ messaging })` or `new FakeMessaging()`:
`connections`, `templates`, `messages` (replace the defaults) and `credits` (sends left before
402; default `null`, unlimited). The clock is the fake's own `now` (a top-level option of both
fakes, one clock for timestamps and the 24 h window); only `new FakeMessaging({ now })` takes
it directly.
`reset()` returns to that start and restarts the ids, so a test run repeats exactly.

The defaults (deeply frozen; ids are UUIDs, as `connection_id` must be):

| `FAKE_CONNECTIONS` | id | |
|---|---|---|
| `whatsapp`, active | `c0000000-0000-4000-8000-000000000001` | sends templates |
| `whatsapp_personal`, active | `c0000000-0000-4000-8000-000000000002` | sends free text |
| `whatsapp`, inactive | `c0000000-0000-4000-8000-000000000003` | 422 `connection_inactive` |

| `FAKE_TEMPLATES` (all `en`) | status | `variables` |
|---|---|---|
| `payment_reminder` | approved | `customer_name`, `amount`, `button.0.1` (url button) |
| `welcome` | approved | none |
| `order_update` | approved | an image header: needs `components` (`variables` is 422 `components_required`); body `1` |
| `festive_offer` | pending | 422 `template_not_approved` |

Scripting:

- `addConnection(partial)`, `updateConnection(id, patch)`, `removeConnection(id)`; the same for
  templates (`addTemplate`, `updateTemplate`, `removeTemplate`); `addMessage(partial)` seeds a
  message as if sent earlier. Each returns a copy; an unknown id throws.
- `setMessageStatus(id, status, { failure?, at? })` moves a message as the provider's callbacks
  would: `queued` -> `sent` -> `delivered` -> `read` (a step may be skipped; only the new status's
  timestamp is set, a skipped step's stays null, as at the API), or
  `failed` from `queued` or `sent` with `failure` (a code such as `'outside_service_window'`,
  or `{ code, message }`; default `unknown`). Status only moves forward; any other move throws.
- `setCredits(n | null)`; each accepted send uses one.
- Reading: `connections`, `templates`, `messages` (in the order created), `getMessage(id)`,
  `lastMessage()`, `credits`. Every read is a copy.

A send is checked in the API's order (the spec's `sendMessage` description): the key's scope (403 `permission_denied`, `details.required_scope`); the body (400
`invalid_request` with `details.fields`, the failing field paths as the API's schema reports
them, `(body)` for the body itself or an unknown field, never the values: a JSON object with only
`connection_id`, `to`, `template`, `text`; a UUID `connection_id`; E.164 `to`; exactly one of
`template` or `text`; not both `variables` and `components`). Neither of these takes the
`Idempotency-Key`, so neither is stored. Then the key's rules (missing: 400; a stored replay;
409 `idempotency_key_reused` / `conflict`); then the connection (404 `not_found`); the
capabilities `messaging` and the channel's (`messaging.whatsapp`, `messaging.whatsapp_personal`)
from the identity's `capabilities`, where only an explicit `false` turns one off (403
`capability_disabled`, `details.capability`); 422 `connection_inactive`; the channel (422
`text_not_supported`, `details.field` `text`; `template_not_supported`, `template`); the
template by name and language (422 `template_not_found`, `template_not_approved`, `template`);
with `variables`, the parameters (422 `components_required`, `template.components`;
`missing_variables`, `unknown_variables`, `template.variables`, with `details.variables`
naming keys, never values); and **credits last** (402). Every answer after the claim (404, 403
`capability_disabled`, 422, 201) is stored and replayed under its key, except 402, which
releases it.
`components` are checked for shape only. An accepted send is 201 with a `queued` message.
`rejected_by_provider` is never produced by the fake on its own: script it.

## The fake server's messaging routes

`startFakeServer()` and `createFakeHandler()` serve, from `messaging`:

- `GET /integrations/v1/connections` (`channel`), `GET /integrations/v1/connections/{id}`;
- `GET /integrations/v1/templates` (`language`, `status`), `GET /integrations/v1/templates/{id}`;
- `POST /integrations/v1/messages` (201), `GET /integrations/v1/messages` (`connection_id`,
  `status`, `to`), `GET /integrations/v1/messages/{id}`.

`to` on `GET /messages` accepts the `+` sent as `%2B` or as a literal `+` (which a query string
decodes to a space), as the API does. Lists take `cursor` and `limit` (1 to 100; blank is the default 25, and `1.0` reads as 1, as
the API coerces it), answer newest first by (`created_at`, `id`), and page by keyset as the API
does: the cursor (opaque; base64url JSON of the last served row's key) means "after this row",
so a message sent between pages is neither repeated nor skipped. They refuse an
unknown query parameter or a bad value with 400. Reads need `messaging.read` and sends
`messaging.send` in the identity's `scopes` (else 403 `permission_denied`). An unknown id is 404.

Refusals the state does not produce (a 5xx, a 429, `rejected_by_provider`) are scripted per
route with `method` and `path`:

```ts
server.enqueueError('validation_failed', {
  method: 'POST',
  path: '/integrations/v1/messages',
  details: { reason: 'rejected_by_provider' },
});
server.enqueueError('rate_limited', { method: 'GET', path: '/integrations/v1/templates', retryAfter: 2 });
```

A queued response for `POST /messages` is taken only by a body that passes the 400 checks, and
goes through the `Idempotency-Key` rules like the route's own answer.

Scripting what the messaging service would answer to a send, as the API reports it:

- **A 429**: `enqueueError('rate_limited')` without `retryAfter` carries `Retry-After: 30` when a
  send takes it (`SEND_RETRY_AFTER_SECONDS`), because the API's 429 on a send always carries one
  (the service's value, else 30). On any other route it has none, so the client's backoff
  applies. `FakeMagickVoice.failNext('rate_limited')` does the same for `messages.send`.
  `enqueue({ status: 429, ... })` sends exactly the headers you give.
- **A 409 from the service** (a personal number not linked) is 422 `validation_failed`
  `connection_inactive` to the client, never `conflict` (which means "the same key is still in
  flight" and is retried): script `enqueueError('validation_failed', { method: 'POST', path:
  '/integrations/v1/messages', details: { reason: 'connection_inactive' } })`, or mark the
  connection inactive. `enqueueError('conflict')` stays the API's own in-flight 409.
- **A failed read** (a list or get the messaging service could not answer) reaches the client
  only as 429 (always with `Retry-After`), 500 or 503: script one of those on a GET, never a
  409 or 404 for service trouble (the API maps a service 409 on a read to 503).

### The 24 h window, and after it

The idempotency store keeps an answer for 24 hours (the fake server's `idempotencyTtlMs`) by the
fake's clock (`now`, on both fakes; `FakeMagickVoice` always uses 24 hours), so a test moves past it by moving the clock. After it, the key is free again,
but a send stays bound to its message, as at the API (the messaging service de-duplicates on a
key derived from the API key, the `Idempotency-Key` and the request, which never expires):

- the same key **and body**: the send's checks run again first, in the order above (404,
  403 `capability_disabled`, the 422s, then the credit, which is reserved, so with none left it
  is 402). Only if it passes them is it 201 with the original message as it is now and
  `Idempotent-Replayed: true`, nothing sent and no credit used;
- the same key with **another body**: a new send.

```ts
let now = Date.parse('2026-02-01T10:00:00Z');
const server = await startFakeServer({ now: () => new Date(now) });
const first = await mv.messages.send(body, { idempotencyKey: 'k' });
now += 24 * 60 * 60 * 1000 + 1;
const later = await mv.messages.send(body, { idempotencyKey: 'k' }); // later.id === first.id, replayed
```

## Embedding: `createFakeHandler()`

The same fake as a plain `(req, res)` handler, to mount inside another server (Agency's e2e
simulator does this). `basePath` strips a mount prefix, and a request outside it gets 404; a
body a framework already parsed onto `req.body` is used as is. The test-only `_test/*` routes
are **off** here unless `testRoutes: true` (they are on by default only in `startFakeServer`).

```ts
import { createFakeHandler } from '@magick-comms/sdk/testing';

const magickvoice = createFakeHandler({ basePath: '/magickvoice', apiKeys: [key] });
http.createServer((req, res) =>
  req.url?.startsWith('/magickvoice/') ? magickvoice(req, res) : app(req, res),
);
// point the client at baseUrl: 'http://127.0.0.1:3041/magickvoice'
```

The client accepts `http` only for a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`); any
other host must use `https`. So an e2e simulator reached by a hostname such as `simulator`
(a Docker Compose service, a CI container) is refused over plain http: run the client and the
simulator so the client reaches it on loopback (the same container or host network, a published
port on `127.0.0.1`), or put TLS in front of it. This is deliberate and there is no switch to
relax it: the key travels in `Authorization` on every request, and the only http the SDK allows
is one that cannot leave the machine.

It has the same controls (`enqueue`, `enqueueError`, `requests`, `reset`, ...) plus `dispose()`
to cancel delayed answers.

## Automations, runs and events

Both fakes also serve the automation routes and the event feed (see
[automations and events](automations-and-events.md)): `GET /automations` (newest first
by creation, `has_more`: an automation edited while you page keeps its place; one the fake starts
with was created at its `updated_at`, one added at the clock's time), `GET /automations/{id}`, `POST /automations/{id}/runs` (202),
`GET /automation-runs/{id}`, `GET /events?after=&limit=`. `FAKE_IDENTITY` holds every scope
(`messaging.send`, `messaging.read`, `automations.read`, `automations.trigger`, `events.read`);
give the fake an identity without one to test the 403.

State, on `fake.automationState` / `server.automationState` (a `FakeAutomations`) and
`fake.eventLog` / `server.eventLog` (a `FakeEventLog`, shared with `messaging`); both are reset
with the fake. A `FakeMessaging` or `FakeAutomations` built on its own keeps a log of its own,
which its `reset()` empties; one given a log (`{ events }`) leaves that log to its owner. Added
automations and runs each count from 1 after a reset:

| `FAKE_AUTOMATIONS` | id | |
|---|---|---|
| "Payment follow-up", active | `a0000000-0000-4000-8000-000000000001` | expects `call.dispositioned`; `sample_payload` `{ variables: { customer_name }, data: { disposition } }` |
| "Old flow", paused | `a0000000-0000-4000-8000-000000000002` | a run is 422 `automation_paused` |
| "Any event", active | `a0000000-0000-4000-8000-000000000003` | no `event_names`: any event name starts it |

An automation added or updated with an empty `event_names` is served with `null` (any name), as
the API serves it.

No fixture is `draft`: the API reserves that status and serves none today. `addAutomation({ status:
'draft' })` adds one, and a run of it is 422 `automation_paused`, like any automation not active.

- A run is checked in this order: the scope `automations.trigger`, the body (400 with
  `details.fields`: `event_name` letters, digits and `. _ : -`, 1 to 128; `variables` at most 50,
  names `[A-Za-z0-9_]{1,64}`, values text up to 2000; `data` an object of at most 16 KiB; no
  other field), the `Idempotency-Key` rules, the automation (404), the
  `automations` capability (403 `capability_disabled`, only an explicit `false`), `active` (422
  `validation_failed`, `details.reason` `automation_paused`). Accepted, it is `queued`, except
  when the automation's `event_names` is a non-empty list without the run's `event_name`: then,
  as at the API, it is 202 with the run already `cancelled` (`error.code` `event_not_accepted`)
  and its `automation_run.finished` recorded. The same key and body again answer it
  (`idempotentReplayed`), after the 24 h window too. The fake does not evaluate an automation's
  conditions, so it never answers `conditions_not_met` on its own; to test that path, move a run
  there with `setRunStatus(id, 'cancelled', { error: 'conditions_not_met' })`.
- A run belongs to the integration that started it (`identity.integration.id`, recorded on the
  run): `automationRuns.get` from another integration is 404, as at the API.
- The reads (`automations.list`, `automations.get`, `automationRuns.get`) are 403
  `capability_disabled` too when the identity's `automations` capability is `false`.
- `automationState.addAutomation(partial)`, `updateAutomation(id, patch)`,
  `removeAutomation(id)`; `runs`, `getRun(id)`, `lastRun()`.
- `automationState.setRunStatus(id, status, { error?, at? })`: `queued` -> `running` ->
  `succeeded`, `failed` (default error `engine_error`) or `cancelled` (default `cancelled`);
  `error` is `{ code, message }` or a code alone (the API's copy). A final status sets
  `finished_at` and records `automation_run.finished` (data `id`, `automation_id`, `status`,
  `error`, `finished_at`, `event_name`, and `steps` and `waiting_until` for a run that has steps)
  carrying the run's `Idempotency-Key`.
- `source`, `inputs`, `steps`, `ready` and `problems` are served as you script them
  (`addAutomation`, `updateAutomation`): the list serves `source` alone, `automations.get` all of
  them. The fixtures have none, so **by default the fake is an older server** and no test sees a
  field it did not script. The fake checks nothing here: `ready` and `problems` do not follow
  `FakeMessaging`'s connections, nor `sample_payload` the `inputs`.
- A run of an automation with `steps` starts with one `pending` entry per `send` or `webhook` step
  and `waiting_until` null; a run of one without has neither field. `automationState.setRunSteps(runId,
  [{ index, ...fields }], { waitingUntil? })` changes the steps it names, in any status (a step not
  there yet is added, so a run without steps can be given some): `failed` alone is `step_failed`,
  any other status clears `error_code` and `blank`, and `error_code` takes any string, for a code a
  newer server might send. `setRunStatus(id, status, { steps })` does the same first. A final
  status turns steps still `pending` or `waiting` to `skipped`, and the recorded event carries the
  steps. `setRunSteps` records no event: on a finished run it is a message that failed later.
- `automationState.olderServer = true` (or the option, `new FakeMagickVoice({ automations: {
  olderServer: true } })`) leaves all of these out of every answer and of events recorded from then
  on, scripted or not: the same test runs against both servers. `reset()` returns it to the option.

```ts
const a = fake.automationState.addAutomation({
  source: 'agency_call',
  inputs: [{ name: 'customer_number', label: "Customer's number", steps: [0] }],
  steps: [{
    index: 0, step_id: 's1', kind: 'send', depth: 0, label: null, arm: null, conditional: false,
    channel: 'whatsapp_personal', template: null, wait_seconds: null, reads: ['customer_number'],
    connection: { id: 'c1', name: 'Sales phone', address: '+919000000001', status: 'inactive' },
  }],
  ready: false,
  problems: [{ step: 0, code: 'connection_inactive' }],
});
const run = await startAfterCall(fake, a.id); // your code, typed MagickVoiceClient
fake.automationState.setRunStatus(run.id, 'succeeded', {
  steps: [{ index: 0, status: 'failed', error_code: 'connection_inactive' }],
});
```

- A message sent through a fake **with an `Idempotency-Key`** records `message.<status>` on each
  `setMessageStatus` (data: the message as it then is, plus `message_id`; `idempotency_key`:
  the send's key). A
  message seeded with `addMessage` records none (only messages an integration sent produce
  events).
- `eventLog.events`, `lastEvent()`, `add(partial)` (any event: another type, another version, a
  bad shape), `expire(before?)` (drops events, as retention does; a cursor from before them is
  still served: what is left after it; a blank `limit` is unset, as on the lists), `accountId` (default `acc_fake_0001`; `setIdentity` with an identity, on either fake, moves it to
  that identity's account; a per-key function on the server leaves it). Event ids are
  `evt_fake_000001`, ... from the reset.

Signing deliveries for a receiver's tests (written apart from `webhooks.verify`, so a fault in
either shows against the other):

```ts
import { FAKE_WEBHOOK_SECRET, signedDelivery, signWebhook } from '@magick-comms/sdk/testing';

fake.messaging.setMessageStatus(sent.id, 'delivered');
const delivery = signedDelivery(fake.eventLog.lastEvent(), FAKE_WEBHOOK_SECRET);
await request(app).post('/webhooks/magickvoice').set(delivery.headers).send(delivery.rawBody);

signWebhook(rawBody, secret, { timestamp: new Date(), deliveryId, extraSecrets: [oldSecret] });
```

## ESM and CommonJS together

If your app loads the SDK as ESM and your test runner loads it as CommonJS (or the other way
round), Node loads two copies of the package. `instanceof` still works across them: the error
classes check a shared `Symbol.for` brand rather than object identity. Even so, prefer
`err.code === 'rate_limited'` (or `toMatchObject({ code })`) in assertions: codes are the stable
contract.
