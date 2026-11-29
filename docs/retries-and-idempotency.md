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

Every POST is sent with an `Idempotency-Key` header. (0.1 has no public POST method yet; every
one added later takes this option.) Pass your own key to make a call safe to repeat across
processes, for example your own record's id: `` { idempotencyKey: `reminder-${reminder.id}` } ``.

When you pass none, the client generates one (a UUID) per call. Either way, **every retry of
that call resends the same key**, so the server replays its stored answer instead of acting twice
(the replay carries `Idempotent-Replayed: true`).

Server rules (24 hours per API key):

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
  other answer, a 4xx included, is stored and replayed.

GET requests carry no key unless you pass one.
