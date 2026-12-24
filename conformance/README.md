# Conformance cases

Language-neutral JSON cases every MagickVoice SDK must pass. They are the parity contract: the
Node SDK runs them now (`npm run conformance`), the Python SDK will run the same files. A
behaviour change in one SDK lands with a case here, and every SDK passes it before release.

- `cases/*.json`: one case per file; `name` equals the file name.
- `case.schema.json`: the case format (JSON Schema 2020-12). Runners validate every file against it.

## A case

```json
{
  "name": "rate_limited_retry_after_then_success",
  "description": "A 429 with Retry-After: 3 is retried after exactly 3000 ms, then succeeds.",
  "request": { "method": "me" },
  "client_options": { "max_retries": 2 },
  "server": [
    { "status": 429, "headers": { "x-request-id": "req_rl", "retry-after": "3" },
      "body": { "error": { "code": "rate_limited", "message": "...", "request_id": "req_rl" } } },
    { "status": 200, "headers": { "x-request-id": "req_ok" }, "body": { "...": "the Me body" } }
  ],
  "expect": { "result": { "...": "the Me body" }, "request_id": "req_ok" },
  "expect_attempts": 2,
  "expect_delays_ms": [3000]
}
```

| Field | Meaning |
|---|---|
| `request.method` | `me`: the public `me()` method (GET `/integrations/v1/me`). `post_test_echo`: a POST to the fake's test-only route `/integrations/v1/_test/echo` through the SDK's low-level request call, with `request.body` (default `{}`). `list_connections`, `list_templates`, `list_messages`: the public list method with `request.params`, walked to the last page with the SDK's auto-pager. `get_connection`, `get_template`, `get_message`: the public method with `request.id`. `send_message`: the public send with `request.body`. `list_automations`, `list_events`: the public list method with `request.params`, walked to the end (`list_events` passes each `next_cursor` back as `after`, not `cursor`). `get_automation`, `get_automation_run`: the public get with `request.id`. `run_automation`: `automations.run` with `request.id` (the automation) and `request.body`. `verify_webhook`: `webhooks.verify` with `request.webhook` (`raw_body`, `headers`, `secret`, `now`, optional `tolerance_sec`); it makes no HTTP request. |
| `request.webhook` | `verify_webhook` only: the delivery exactly as received and the verifier's clock (`now`, ISO 8601). The signatures in these cases were computed outside any SDK (HMAC-SHA256, the secret as UTF-8 bytes, over `<timestamp>.<raw_body>`). |
| `request.params`, `request.id` | A list's filters and `limit` (the pager adds `cursor`), as given; the id of a get. |
| `setup` | Calls made first, in order, with the same client and the same fields as `request`; their outcomes are not checked (a setup send may be refused on purpose). Every `expect_*` sees only the main request's requests and waits. |
| `clock_advance_ms` | After `setup`, before the main request, the runner moves the fake's clock forward this much (the clock is fixed per case, see below). |
| `after_setup` | Fake state changed after `setup` and `clock_advance_ms`, before the main request: `credits`, `connection_status` (connection id to `active` or `inactive`), `message_status` (message id to `{ status, failure? }`, the fake's `setMessageStatus`), `run_status` (run id to `{ status, error? }`, `setRunStatus`), `automations` (automations added, in order, `addAutomation`), `integration_id` (the identity's `integration.id` from then on), `events` (events added to the feed, in order). |
| `expect_fake_state` | After the main request: `credits` (sends left), `message_count` (messages the fake holds). |
| `fake_state` | Set on the fake after the reset, before `setup`: `credits` (sends left before 402 `insufficient_credits`; null, the default, is unlimited), `scopes` (replaces the identity's) and `capabilities` (merged over `FAKE_IDENTITY`'s; only an explicit `false` turns one off). The runner serves `FAKE_IDENTITY` with those capabilities on every case. |
| `request.options` | Per-call options: `idempotency_key`, `timeout_ms`, `max_retries`. |
| `request.override_headers` | Runner hook for cases about the fake's own refusals: on every attempt the runner's transport replaces these headers after the SDK built the request (a string sets it, `null` removes it). Stands in for a client that breaks the rules (no `Idempotency-Key`, an invalid one). |
| `client_options` | Client construction: `api_key`, `timeout_ms`, `max_retries`. Unset means the SDK default. |
| `server` | One response or a list. Each is `{ status (default 200), headers, body (JSON) or raw_body (text), delay_ms, stall_body_ms, reset, skip_auth }`. `reset: true` destroys the connection without answering; `stall_body_ms` sends status and headers at once and holds the body; `skip_auth: true` serves the response even to a key the fake does not accept. `{ error_code }` alone (no other field may be given with it; the schema refuses one) is the fake's own scripted error for that code (`enqueueError(code)`: the code's status, an `x-request-id`, the envelope; a `rate_limited` a send takes gets `Retry-After: 30`). |
| `expect.result` | The call succeeds; the returned body deep-equals this (a list: every item of every page, in order). `request_id`, when present, is the request id the SDK exposes with the result (a list: the first page's). `idempotent_replayed`, when present (a send), is whether the SDK reports the answer as a stored replay (`Idempotent-Replayed: true`). |
| `expect.error` | The call fails with exactly this: `class` (the most specific class name), `code`, `status` (null when no response arrived), `retryable`. `retry_after`, `request_id`, `details` are checked only when present. |
| `expect.config_error` | `true`: the SDK refuses the call's arguments before sending anything, with its configuration error (`MagickVoiceConfigError` in every SDK: not a `MagickVoiceError`, so no code or status). Paired with `expect_attempts: 0`. |
| `expect_attempts` | Exactly this many HTTP requests reached the server. |
| `expect_request_lines` | Exactly these requests reached the server, in order: `method`, `path` (below the base URL, as sent: percent-encoding kept) and `query` (name to value). |
| `expect_delays_ms` | Exactly these waits between attempts, in order. |
| `expect_requests` | Checks on every request received: `authorized` (the request carried a key the fake accepts), `present`, `absent` (header names), `equal` (name to value), `match` (name to regex), `same_across_attempts` (header identical on every attempt), `body_same_across_attempts`. Header names are lower-case; the fake records `authorization` redacted (`Bearer ` + the key's first 15 and last 4 characters, joined by `...`). |

## Runner rules

A runner in any language:

1. Starts the fake server once (`startFakeServer()` from `@magick-comms/sdk/testing`, or a port
   of it) accepting the key `mvk_live_0123456789abcdef0123456789abcdef01234567`, with its clock
   fixed at `2026-01-02T00:00:00.000Z` (`now`), so the timestamps it writes are exact. The clock
   also times the idempotency window (24 h); it starts each case at that instant and moves only
   by `clock_advance_ms`.
2. Per case: resets the fake (queue, recorded requests, idempotency store, claims in flight, the
   messaging state back to its fixtures with ids restarting), applies `fake_state`, queues the
   `server` responses in order. Each request takes the next queued response; when the queue is
   empty the fake answers with its normal routes (`/me`, `_test/echo` echoing its body and key,
   the messaging routes, 404 `not_found` for anything else).

   The automation routes answer from `FAKE_AUTOMATIONS` (`docs/testing.md`): `a0000000-0000-4000-8000-000000000001`
   active, `...0002` paused, `...0003` active with no `event_names` (an automation added with
   an empty `event_names` is served with `null`, as the API serves it); listed newest first by creation with `has_more`
   (a fixture was created at its `updated_at`, an automation added in `after_setup` at the
   clock's time; an edit never moves one), the cursor base64url (no padding) of
   `{"v":1,"k":[<created_at>,<id>]}`, the creation time in UTC with microseconds
   (`2026-01-01T00:00:03.000000Z`). A run is checked in
   this order: scope `automations.trigger` (403), the body schema (400 with `details.fields`:
   `event_name` `[A-Za-z0-9_.:-]{1,128}`, `variables` at most 50 with names
   `[A-Za-z0-9_]{1,64}` and text values up to 2000, `data` an object of at most 16 KiB, no other
   field), then the key's rules, then the automation (404), the `automations` capability (403
   `capability_disabled`), `active` (422 `validation_failed`, `details.reason`
   `automation_paused`); accepted, 202 and the run `queued`, unless the automation's
   `event_names` is a non-empty list without the run's `event_name`: then the run is recorded
   and ends at once, `cancelled` with `error.code` `event_not_accepted` (still 202, and its
   `automation_run.finished` is recorded). The reads (`GET /automations`, `/automations/{id}`,
   `/automation-runs/{id}`) are 403 `capability_disabled` too when `automations` is off. Run ids are
   `b0000000-0000-4000-8000-` and a 12-digit count from 1 after the reset. A run belongs to the
   integration that started it: `GET /automation-runs/{id}` from another integration is 404. Reads take scope
   `automations.read`, `GET /events` scope `events.read` (the fake identity holds all five scopes
   unless `fake_state.scopes` says otherwise).

   `source`, `inputs`, `steps`, `ready` and `problems` are served as an added automation gives them
   (the fixtures have none, as an older server): `source` by the list and the get, the rest by the get
   alone. A run of an automation with `steps` has `steps` too, one `pending` entry per `send` or
   `webhook` step (`index`, `step_id`, `kind`, `channel`, `connection_name`, `template_name` from
   the automation's step, `error_code` and `blank` null), and `waiting_until` null; a final status turns
   what is still `pending` or `waiting` to `skipped`, and the recorded event carries both fields.

   The event feed is oldest first; event ids are `evt_fake_000001`, ... after the reset;
   `occurred_at` is the clock, `account_id` `acc_fake_0001`. Its cursor is base64url of
   `{"v":1,"s":<n>}` (the last served event's place); a page carries `has_more` and, even when it
   is false, a `next_cursor` to resume from (the `after` sent, or null, when it served nothing).
   A page is 100 events unless `limit` says otherwise; a blank `limit` is unset (100), as the
   lists read it, and one that is not a whole number from 1 to 100 is 400 `invalid_request`
   (`details.fields: ["limit"]`). A message sent with an `Idempotency-Key`
   records `message.<status>` on each status move (data: the message as it then is plus
   `message_id`; `idempotency_key`: the send's key); a run reaching `succeeded`, `failed` or
   `cancelled` records `automation_run.finished` (data: `id`, `automation_id`, `status`,
   `error` (default `engine_error` on `failed`, `cancelled` on `cancelled`, with the API's
   message for the code), `finished_at`, `event_name`; the run's key). An `after` it cannot read is 400
   `invalid_request` with `details.fields: ["after"]`.

   The messaging routes answer from the fake's default fixtures (`FAKE_CONNECTIONS`,
   `FAKE_TEMPLATES`; `docs/testing.md` lists them with their ids), newest first by
   (`created_at`, `id`), paged by keyset with the API's cursor (base64url, no padding, of the
   JSON `{"v":1,"k":[<created_at>,<id>]}` of the last served row); new message ids are `3e000000-0000-4000-8000-` and a 12-digit count from 1
   after the reset (shared with other ids the fake makes). A send is checked in the API's order
   (`docs/testing.md`, "Messaging state"): scope (403), the request schema (400 with
   `details.fields`); neither takes the `Idempotency-Key` nor a queued response; then the key's
   rules below; then the connection (404), the capabilities (403 `capability_disabled`), 422
   `connection_inactive`, the channel, the template, the variables (each 422 with `details.field`),
   and credits (402) last. The fake applies the API's checks in the API's
   order, before a queued response is taken:
   1. **The key, on every path.** A request with a key the fake does not accept gets 401
      `unauthenticated` (a 404 or 413 goes only to a valid key) and does not consume a queued
      response, unless that response has `skip_auth` (then it is served as is).
   2. **A v1 POST to an endpoint** (a queued response or `_test/echo`; a POST to an unknown path
      is just 404) follows the `Idempotency-Key` rules: missing or not 1 to 255 printable ASCII is
      400 `invalid_request`; the key is then claimed per API key. While the claim's answer is not
      complete (a `delay_ms` or `stall_body_ms` still running, even after the client gave up) the
      same key gets 409 `conflict`; the same key with a different request (method, path with
      query, or body by value) gets 409 `idempotency_key_reused`; a completed answer is stored and
      replayed (status, `content-type`, body, plus `Idempotent-Replayed: true`). Answers 402, 409,
      429 and 5xx, and a `reset`, are not stored: the claim is released and a retry runs afresh.
      None of these refusals or replays consumes a queued response.

   A queued response carries exactly the headers it lists (no `x-request-id` unless listed: a
   test hook for the envelope's `request_id` fallback; the real API always sends one). Every
   answer of the fake's own (routes, refusals, replays) carries `x-request-id: req_fake_000001`,
   `req_fake_000002`, ..., counting every request since the reset.
3. Builds a client with `client_options` (key default above, base URL the fake's) and two test
   hooks: a **sleep that records the milliseconds and returns at once**, and a **random source
   that always returns 0.5**. So backoff waits are exact: retry n (from 0) waits
   `0.5 * min(8000, 500 * 2^n)` ms, i.e. 250, 500, 1000, ...; a `Retry-After` wait is exactly
   `seconds * 1000`.
4. Makes the call and checks `expect`, then `expect_attempts`, `expect_delays_ms` and
   `expect_requests` against what the fake recorded.

Timeouts are real (cases use a 100 to 200 ms `timeout_ms` against a 1500 ms `delay_ms`), so a
runner must not fake the clock for the HTTP attempt itself; only the wait between retries.

The error class names are the same in every SDK: `APIError`, `AuthenticationError`,
`PermissionDeniedError`, `InsufficientCreditsError`, `ValidationError`, `NotFoundError`,
`RateLimitError`, `ConflictError`, `APIConnectionError`, `APITimeoutError`, and
`WebhookSignatureError` (status null, never retryable; codes `missing_headers`, `malformed`,
`expired`, `mismatch`, `invalid_payload`).

## Runner-local tests (not expressible as cases)

A caller abort (`signal` / cancellation) rejects with the abort reason, which is
language-specific, so it is not a case. Each SDK tests it in its own suite: an abort during the
HTTP attempt and during the wait between retries stops the call with no further attempt (Node:
`packages/node/test/client.test.ts` and `retry.test.ts`).

## What is covered

Automations and events (`automations_*`, `automation_runs_*`, `events_*`): list paging with
`has_more` (and `next_cursor` left out), gets and their 404, the scopes' 403s, a run with the
caller's key and a generated one, its replay (also after the 24 h window) and
`idempotency_key_reused`, 422
`automation_paused`, 404, 403 `capability_disabled`, the body schema's 400, a 503 retried with
the same key and body, `.`/`..` refused; the event feed paged with `after`, a page with
`has_more: false` ending the walk (also when it hands back the cursor it was asked with),
`has_more: true` with no cursor and a repeated cursor as
`unexpected_response`, an unreadable `after`, and the events recorded for a message's moves and a
finished run. What an automation does and what a run sent (`automations_get_steps`,
`..._ready_unknown`, `..._older_server`, `..._unknown_codes`, `automations_list_source`,
`automations_run_steps`, `automation_runs_get_waiting`, `..._failed_step`,
`..._unknown_step_code`, `events_list_run_finished_steps`, `webhook_verify_run_finished_steps`):
the new fields reach the caller as sent, a server without them adds nothing, and a field or a code
the SDK does not know is neither refused nor rewritten. `webhooks.verify` (`webhook_verify_*`): a good delivery, header names in any case,
rotation (several `v1`), the tolerance's edge and the caller's own tolerance; `missing_headers`,
`malformed` (no `t`, uppercase hex, `t` not the timestamp header), `expired` (past and future),
`mismatch` (body changed, another secret), `invalid_payload` (not JSON, `data` not an object); an
unknown type, and a known type whose data has another shape, returned as they are (narrowing is
the guards' job, not `verify`'s).

Messaging: a send's key bound to its message after the 24 h window (its checks still run
first: an inactive connection is 422; then the same body replayed at no
cost, another body sent anew); the messaging service's 409 as 422 `connection_inactive`, not
retried; the fake's scripted `rate_limited` (`error_code`) with `Retry-After: 30` on a send and
none on a list. These two pin Master's behaviour (its 429 on a send always carries
`Retry-After`, 30 when the messaging service gave none), not a Node detail: every SDK's fake,
or port of it, must answer the same.

Messaging (`connections_*`, `templates_*`, `messages_*`): list paging with the cursor and
filters sent, gets, 404 on each get and on a send's connection, 401 and 403 on a list, 429 with
`Retry-After` on a list and on a send (retried, and exhausted), `max_retries: 0` on a list call,
on a send (client and per call); sends of a template, free text and components; the replay
(`idempotent_replayed`) and `idempotency_key_reused`; 409 `conflict`, 5xx and a reset retried
with the same key and body; 402 from the fake's credits; 403 `capability_disabled`; the four
request-schema 400s with `details.fields` (and a 400 that takes no key); each 422
`details.reason` with its `details.field` (eight from the fake's own rules,
`rejected_by_provider` scripted) and a stored 422 replayed; 403 `capability_disabled` for each
capability, after the 404 and before `connection_inactive`; credits checked last; a stored 404
replayed and holding its key; a get's id percent-encoded as one path segment, and the ids `.`, `..` and `""` refused before sending on every get (the URL parser collapses a `.` or `..` segment, encoded or not, onto another route).

`me` success and the headers sent; every v1 code in the contract table (class, status,
retryable); `idempotency_key_reused` on 422; `details` and the envelope's `request_id` fallback;
unknown codes by status (4xx, a table status, 5xx); non-envelope bodies (HTML 4xx, JSON-but-not-
envelope 4xx, 5xx retried to exhaustion, 429); 429 with `Retry-After` honoured then success;
`Retry-After` as a past HTTP date; 409 `conflict` retried with the same key and body, then
success; 409 `idempotency_key_reused` on a POST not retried; `Retry-After` over 60 s not waited for; 5xx retried then
success; retries exhausted; `max_retries: 0` on the client and per call; timeout, and timeout then
success; connection reset, and reset then success; `Idempotency-Key` generated and resent
identically across retries, the caller's key resent as given, and the fake's replay; the fake's
own `unauthenticated` for a key it does not know; strict `Retry-After` (garbage and negative
values ignored, unreadable values reported as null, a future HTTP date beyond the cap,
`Retry-After` on a 503); 2xx bodies the SDK cannot use (empty 200, 204, non-JSON, JSON null,
missing fields); a timeout while the body is read; a redirect not followed; a queued response
withheld from an unknown key, and `skip_auth`; the fake's 400 for a POST without an
`Idempotency-Key` (a queued response kept for later) or with an invalid one; the fake's own 409
`conflict` for retries that meet the first try still in flight. Retry and POST cases assert the key was sent on
every attempt (`authorized`).
