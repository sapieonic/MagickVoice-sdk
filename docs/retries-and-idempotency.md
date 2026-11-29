# Retries and idempotency

## What is retried

Only failures that may succeed if tried again: connection errors, timeouts, 409 `conflict`, 429,
and 5xx (and an unknown code or non-envelope body on a 5xx or 429). Never another 4xx with a
known code (`idempotency_key_reused` included), never an abort through your `signal`.

`maxRetries` (default 2) counts retries after the first attempt: the default makes at most three
attempts. `maxRetries: 0` makes exactly one, on the client or per call. When retries run out, the
last error is thrown.

## How long it waits

- With a valid `Retry-After`, exactly that long. Valid means non-negative seconds (`3`, `1.5`) or
  an HTTP date (`Sun, 06 Nov 1994 08:49:37 GMT`, or the obsolete RFC 850 and asctime forms; a
  past date means retry at once). Anything else (`-1`, `+5`, `3,4`, `soon`) is ignored, with
  `err.retryAfter` null, and the backoff below applies. If it asks for more than 60
  seconds the client does not wait: it throws at once (`err.retryAfter` says how long), so the
  caller decides.
- Otherwise exponential backoff with full jitter: retry n (from 0) waits a random time between
  0 and `min(8 s, 0.5 s × 2^n)`.

A `signal` aborts the wait too. `timeoutMs` is per attempt.

## Idempotency keys

Every POST (today: `messages.send`) is sent with an `Idempotency-Key` header. Pass your own key
to make a call safe to repeat across processes, for example your own record's id:
`` { idempotencyKey: `reminder-${reminder.id}` } ``.

When you pass none, the client generates one (a UUID) per call. Either way, **every retry of
that call resends the same key**, so the server replays its stored answer instead of acting twice
(the replay carries `Idempotent-Replayed: true`).

Why generate one rather than demand one: a POST without a key is refused by the API, and the
client's own retries (timeouts, resets, 5xx, 429, 409 `conflict`) are only safe with one key
across them, so the SDK never sends a POST without it. A generated key cannot protect a second
*call*, though: if your code may call `send` again for the same message (a job retry, a restart),
pass your own key. `maxRetries: 0` turns the client's retries off; the key is still sent, so a
retry you make yourself with the same key is just as safe.

`messages.send` resolves to the message with, non-enumerable: `idempotentReplayed` (the
response's `Idempotent-Replayed: true`), `idempotencyKey` (the key sent, yours or the generated
one) and `requestId`. On a replay, `requestId` is the replay's own `X-Request-Id`; a replayed
error's envelope keeps the original request's `request_id`, but the SDK reports the header's, as
for every error.

Server rules (24 hours per API key; a send's key stays bound to its message after that, while
the send still passes its checks):

- A POST without a valid key (1 to 255 printable ASCII characters) is refused with
  `400 invalid_request`. The client always sends one, and checks a key you pass before sending.
- The same key with a different request (method, path or body) is `409 idempotency_key_reused`.
  Final: not retried.
- The same key while the first request is still being answered is `409 conflict`. **Retried**,
  with backoff and the same key. This is what a retry after a timeout usually meets: the first
  attempt timed out on the client but is still running on the server, so the retry sees `conflict`
  until it finishes, then gets its stored answer (with `Idempotent-Replayed: true`). If retries
  run out first, the `ConflictError` is thrown with `retryable: true`: call again later with the
  same `idempotencyKey`, never a new one, or the request may run twice.
- Answers that mean "this did not happen" are not stored: 402, 409, 429 and every 5xx. A retry
  with the same key runs the request afresh (after a 402, once credits are topped up). Every
  other answer the request reached (a 404, a 403 `capability_disabled`, a 422) is stored and
  replayed. Checks the API makes before it takes the key are not: for `messages.send`, the
  scope (403 `permission_denied`) and the body shape (400 `invalid_request`), so fixing the body
  and resending with the same key sends.
- After the 24 hours the stored answer is gone, but a key used for `messages.send` stays bound
  to its message at the messaging service: the same key and body later is the original message
  (201, `idempotentReplayed: true`), sent and charged once, **provided the send still passes its
  checks**. They run again first (connection, capabilities, template, variables, a credit), so
  a connection gone inactive or a template no longer approved is refused as any send would be.
  Another body with that key after the window is a new message.
- A 429 on `messages.send` always carries `Retry-After` (30 seconds when the messaging service
  gave none); the client waits exactly that long, within its 60-second cap.

GET requests carry no key unless you pass one.
