# Automations, events and signed deliveries

An integration key can start the account's automations, follow how their runs
went, and learn what happened to the messages it sent, either by reading the event feed or by
receiving MagickVoice's signed deliveries at its webhook URL.

| What | Method | Scope |
|---|---|---|
| The account's automations | `mv.automations.list()`, `mv.automations.get(id)` | `automations.read` |
| Start one for an event | `mv.automations.run(id, { event_name, variables, data }, { idempotencyKey })` | `automations.trigger` |
| A run's status | `mv.automationRuns.get(id)` | `automations.read` |
| The event feed | `mv.events.list({ after, limit })` | `events.read` |
| Check a signed delivery | `webhooks.verify(rawBody, headers, secret)` | none (no API call) |

## Automations

Only automations that start on the generic **external event** trigger are listed: each one is
`{ id, name, status, event_names, sample_payload, updated_at }`, newest first by creation (an
automation edited while you page keeps its place), `status` `active`, `paused` or
`draft` (reserved: the API serves none today; treat it as not startable). `event_names` lists the event names it listens for (null: any); `sample_payload` is an
example run body without its event name, `{ variables?, data? }`, when its author set one. A
newer server adds `source` to each, and to `automations.get` [what the automation does](#what-an-automation-does).

```ts
for await (const a of mv.automations.list()) console.log(a.id, a.name, a.status);

const run = await mv.automations.run(
  automationId,
  { event_name: 'call.dispositioned', variables: { customer_name: 'Asha' }, data: { call_id: call.id } },
  { idempotencyKey: `run_${rule.id}_${call.id}` },
);
run.status;             // 'queued' (202), or 'cancelled' when the run does nothing (below)
run.idempotentReplayed; // true when the same key and body were sent before
```

`event_name` is yours: whatever names the event on your side (letters, digits and `. _ : -`, 1
to 128). `variables` are text values the automation reads as `variables.<name>` (at most 50,
names `[A-Za-z0-9_]` up to 64, values up to 2000 characters), `data` any JSON object (at most
16 KiB) it reads as `event.data`.

`run` always sends an `Idempotency-Key` (yours, or a generated UUID), the same on every retry, so
a retried call never starts a second run: the same key and body answer the original run, the same
key with another body is `ConflictError` `idempotency_key_reused`. Pass your own key whenever the
call itself may be repeated (a job retry, a restart). Refusals: `NotFoundError` (no such
automation, or one on another trigger), `PermissionDeniedError` `capability_disabled` (automations switched off for the
account; `list`, `get` and `automationRuns.get` answer it too) or `permission_denied` (the scope), `ValidationError` 422 `validation_failed` with
`details.reason` `automation_paused` (any automation that is not `active`),
`ValidationError` 400 for a body that is not
`{ event_name, variables?, data? }` as above.

A run goes `queued` -> `running` -> `succeeded`, `failed` or `cancelled`; a failed or cancelled
one has `error: { code, message }` (branch on `code`: `conditions_not_met`,
`event_not_accepted`, `automation_paused`, `automation_deleted`, `cancelled`, `engine_error`).
A run that does nothing is still accepted (202) but answered already `cancelled`: `error.code`
`event_not_accepted` when the automation does not list its `event_name`, `conditions_not_met`
when the automation's conditions do not match it. Follow a run with
`mv.automationRuns.get(run.id)`, or wait for its `automation_run.finished` event.

### What an automation does

`automations.get` also says what the automation reads and sends, and whether it can send now. The
list has only `source`: get the one you need.

| Field | |
|---|---|
| `source` | `agency_call` (made to run after a Magick Agency call) or `custom` |
| `inputs` | the details it reads: `{ name, label, steps }`. Send each in `variables` under its `name`; `steps` are the indexes of the steps that read it, empty when only the automation's own conditions do |
| `steps` | every step in walk order, branch routes included: `kind` (`send`, `wait`, `branch`, `webhook`), `depth` and `arm` (the branch route it sits in), `conditional`, and for a `send` its `channel`, `connection` and `template`, each with a `status`; `wait_seconds` for a `wait`. A message's text and a webhook's address are never served |
| `ready` | `true`: nothing is wrong. `false`: see `problems`. `null`: it could not be checked just now. A paused automation can be ready: look at `status` too |
| `problems` | `{ step, code, blank? }`: `connection_inactive`, `connection_missing`, `template_missing`, `template_not_approved`, `capability_disabled`, `unfilled_blank` (`blank` names the template's blank) |

```ts
const a = await mv.automations.get(automationId);
if (a.ready === undefined) showUnknown();        // an older server: it did not say
else if (a.ready === null) showCouldNotCheck();  // ask again in a while
else if (!a.ready) for (const p of a.problems ?? []) showProblem(a.steps?.[p.step], p.code);

// Send only what the automation reads.
const variables = Object.fromEntries((a.inputs ?? []).map((i) => [i.name, valueFor(i.name)]));
```

**Every one of these fields is optional.** An older server sends none of them, and the SDK does not
make them up: read a missing field as "it did not say", never as "all is well". The SDK passes on
what the API sends as it is, so a newer server's extra fields, and codes this SDK's types do not
list, reach you too: give every `switch` on a `code`, `kind` or `status` a default.

### What a run sent

`status: 'succeeded'` means the run reached its end, **not** that every message went: a step that
fails does not fail the run. `steps` says what became of each `send` or `webhook` step, under the
`index` it has in the automation's `steps` (of the version the run used):

```ts
const run = await mv.automationRuns.get(runId);
for (const step of run.steps ?? []) {
  if (step.status === 'failed') report(step.index, step.error_code, step.blank);
}
run.waiting_until; // when the current wait ends; null when it is not waiting
```

| Step `status` | |
|---|---|
| `pending` | not reached yet |
| `waiting` | the run is paused at a wait just before it (`waiting_until`) |
| `sent` | handed over |
| `failed` | see `error_code`: `connection_inactive`, `connection_missing`, `template_missing`, `template_not_approved`, `recipient_missing`, `recipient_invalid`, `unfilled_blank` (`blank`: the variable or template blank with no value), `insufficient_credits`, `capability_disabled`, `provider_rejected`, `delivery_failed`, `step_failed`. Treat a code you do not know as `step_failed` |
| `skipped` | its own condition was false, its branch route was not taken, or the run ended before it |

`connection_name` and `template_name` say what it used. An older server sends neither `steps` nor
`waiting_until`: then you know the run ended, not what it sent.

## Events

Every event has the same envelope:

```ts
{ id, type, version: 1, occurred_at, account_id, idempotency_key, data }
```

| `type` | `data` | `idempotency_key` |
|---|---|---|
| `message.sent`, `message.delivered`, `message.read`, `message.failed` | the message as `messages.get` returns it (`id`, `status`, `to`, on `failed` its `failure.code`), plus `message_id` (= `id`) | the key the message was sent with (`messages.send`) |
| `automation_run.finished` | `{ id, automation_id, status, error, finished_at, event_name }` (`succeeded`, `failed` or `cancelled`), and the run's `steps` and `waiting_until` as they were when it finished (not from an older server) | the key the run was started with |

A finished event is a snapshot. A message the provider reports as failed afterwards turns its step
to `failed` (`delivery_failed`) on `mv.automationRuns.get`, with no second event: read the run
again some minutes later when that matters to you.

Only messages your integration sent through this API produce events, and only to your
integration. Delivery is **at least once**: de-duplicate on the event's `id`. A newer API may add
event types; the SDK hands them over as `UnknownEvent` rather than refusing them, so accept and
ignore what you do not handle. Narrow with the guards:

```ts
import { isAutomationRunFinishedEvent, isMessageEvent } from '@magick-comms/sdk';

if (isMessageEvent(event)) markMessage(event.idempotency_key, event.data.status);
else if (isAutomationRunFinishedEvent(event)) finishRun(event.idempotency_key, event.data.status);
```

### Reading the feed

`events.list` pages the account's events **oldest first**. `for await` walks to the newest. Its
cursor is stable: the last page still carries a `nextCursor` (with `hasMore` false), the place
to resume from. Keep it, and pass it as `after` next time to read only what happened since:

```ts
let cursor = await store.get('mv_events_cursor'); // undefined the first time
for await (const page of (await mv.events.list({ ...(cursor ? { after: cursor } : {}), limit: 100 })).pages()) {
  for (const event of page.data) await handle(event); // de-duplicate on event.id
  if (page.nextCursor) await store.set('mv_events_cursor', (cursor = page.nextCursor));
}
```

A page is 100 events unless you pass `limit`. Events are kept for at least 30 days. A cursor
older than that is still served: you get the events the API still keeps after it, so events
dropped by retention while you were away are gone. A cursor that is not one the API gave is
refused (400 `invalid_request`).

## Signed deliveries: `webhooks.verify`

MagickVoice POSTs each event to your integration's webhook URL, signed with the integration's
signing secret (`whsec_...`, shown once when it is made):

```
X-Magick-Timestamp: 1767312000
X-Magick-Signature: t=1767312000,v1=<hex HMAC-SHA256(secret, "1767312000.<raw body>")>
X-Magick-Delivery-Id: <the event's id>
X-Magick-Event: <the event's type>
User-Agent: MagickVoice-Webhooks/1.0
```

The HMAC key is the whole secret string, `whsec_` included, as UTF-8 bytes.

Verify it with the body **exactly as received**, before parsing it:

```ts
import express from 'express';
import { WebhookSignatureError, webhooks } from '@magick-comms/sdk';

app.post('/webhooks/magickvoice', express.raw({ type: 'application/json' }), (req, res) => {
  let event;
  try {
    event = webhooks.verify(req.body, req.headers, process.env.MAGICKVOICE_WEBHOOK_SECRET!);
  } catch (err) {
    if (err instanceof WebhookSignatureError) return res.status(err.code === 'invalid_payload' ? 400 : 401).end();
    throw err;
  }
  // de-duplicate on event.id, then act; answer 2xx so it is not delivered again
  res.status(200).json({ received: true });
});
```

`verify(rawBody, headers, secret, { toleranceSec = 300 })` takes the body as a string, `Buffer`
or `Uint8Array` (a parsed object is refused with `MagickVoiceConfigError`), the headers as Node's
`req.headers` or a `Headers`, and checks, in order:

| `WebhookSignatureError` `code` | When |
|---|---|
| `missing_headers` | `X-Magick-Timestamp` or `X-Magick-Signature` absent or empty, or given as an array of more than one value |
| `malformed` | a header sent twice and joined with `", "` (as Node's `req.headers` and `Headers` join it); the signature is not `t=<seconds>,v1=<64 lowercase hex>` (up to 8 `v1`; other schemes ignored), or its `t` is not the timestamp header |
| `expired` | the timestamp is more than `toleranceSec` from now, in the past **or the future** |
| `mismatch` | no `v1` equals the HMAC (compared in constant time): a wrong secret, or a changed body |
| `invalid_payload` | signed, but not JSON with the envelope's base shape: `id`, `type`, `version`, `occurred_at`, `account_id`, `idempotency_key` (string or null), a `data` object |

`verify` checks the envelope only, never `data` against the event's type: a delivery that
verifies is returned as it is, as an `events.list` entry is. Narrow it with `isMessageEvent` /
`isAutomationRunFinishedEvent` and ignore what they do not accept.

Nothing in the body is read before its signature verifies. Several `v1` values are accepted, so
a secret being rotated can sign with both. The error carries no part of the body, the headers or
the secret; `status` is null and `retryable` false. `webhooks` needs no API key: use the
standalone export, or `mv.webhooks` on a client.

## Testing

`FakeMagickVoice` and the fake server serve all of this (see [testing](testing.md)):
`automationState` (automations and their steps, runs, `setRunStatus`, `setRunSteps`,
`olderServer`), `eventLog` (the feed; message moves and
finished runs land there), and `signWebhook` / `signedDelivery` / `FAKE_WEBHOOK_SECRET` to sign a
delivery for your receiver's tests.
