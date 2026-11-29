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
| `request.method` | `me`: the public `me()` method (GET `/integrations/v1/me`). `post_test_echo`: a POST to the fake's test-only route `/integrations/v1/_test/echo` through the SDK's low-level request call, with `request.body` (default `{}`). |
| `request.options` | Per-call options: `idempotency_key`, `timeout_ms`, `max_retries`. |
| `client_options` | Client construction: `api_key`, `timeout_ms`, `max_retries`. Unset means the SDK default. |
| `server` | One response or a list. Each is `{ status (default 200), headers, body (JSON) or raw_body (text), delay_ms, stall_body_ms, reset, skip_auth }`. `reset: true` destroys the connection without answering; `stall_body_ms` sends status and headers at once and holds the body; `skip_auth: true` serves the response even to a key the fake does not accept. |
| `expect.result` | The call succeeds; the returned body deep-equals this. `request_id`, when present, is the request id the SDK exposes with the result. |
| `expect.error` | The call fails with exactly this: `class` (the most specific class name), `code`, `status` (null when no response arrived), `retryable`. `retry_after`, `request_id`, `details` are checked only when present. |
| `expect_attempts` | Exactly this many HTTP requests reached the server. |
| `expect_delays_ms` | Exactly these waits between attempts, in order. |
| `expect_requests` | Checks on every request received: `authorized` (the request carried a key the fake accepts), `present`, `absent` (header names), `equal` (name to value), `match` (name to regex), `same_across_attempts` (header identical on every attempt), `body_same_across_attempts`. Header names are lower-case; the fake records `authorization` redacted (`Bearer ` + the key's first 15 and last 4 characters, joined by `...`). |

## Runner rules

A runner in any language:

1. Starts the fake server once (`startFakeServer()` from `@magickvoice/sdk/testing`, or a port
   of it) accepting the key `mvk_live_0123456789abcdef0123456789abcdef01234567`.
2. Per case: resets the fake (queue, recorded requests, idempotency store), queues the `server`
   responses in order. Each request takes the next queued response; when the queue is empty the
   fake answers with its normal routes (`/me` checks the bearer key, `_test/echo` stores by
   `Idempotency-Key` and replays). A queued response carries exactly the headers it lists. The
   key is checked before the queue: a request with a key the fake does not accept gets 401
   `unauthenticated` and does not consume a queued response, unless that response has
   `skip_auth`.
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
`RateLimitError`, `ConflictError`, `APIConnectionError`, `APITimeoutError`.

## Runner-local tests (not expressible as cases)

A caller abort (`signal` / cancellation) rejects with the abort reason, which is
language-specific, so it is not a case. Each SDK tests it in its own suite: an abort during the
HTTP attempt and during the wait between retries stops the call with no further attempt (Node:
`packages/node/test/client.test.ts` and `retry.test.ts`).

## What is covered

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
withheld from an unknown key, and `skip_auth`. Retry and POST cases assert the key was sent on
every attempt (`authorized`).
