# Retries and idempotency

## What is retried

Only failures that may succeed if tried again: connection errors, timeouts, 429, and 5xx (and an
unknown code or non-envelope body on a 5xx or 429). Never a 4xx with a known code, never an
abort through your `signal`.

`maxRetries` (default 2) counts retries after the first attempt: the default makes at most three
attempts. `maxRetries: 0` makes exactly one, on the client or per call. When retries run out, the
last error is thrown.

## How long it waits

- With `Retry-After` (seconds or an HTTP date): exactly that long. If it asks for more than 60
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

Server rules (24 hours per API key): the same key with a different body is
`409 idempotency_key_reused`; the same key while the first request is still running is
`409 conflict`. Neither is retried. A key is 1 to 255 printable ASCII characters.

GET requests carry no key unless you pass one.
