# Errors

Every failed call throws a `MagickVoiceError`. Match on the **class** for broad handling and on
**`code`** for the exact case; codes are stable strings.

```ts
import { MagickVoiceError, PermissionDeniedError, RateLimitError } from '@magickvoice/sdk';

try {
  await mv.me();
} catch (err) {
  if (err instanceof PermissionDeniedError && err.code === 'capability_disabled') {
    // the account has integrations (or another capability) turned off
  } else if (err instanceof RateLimitError) {
    // already retried; err.retryAfter says how long the server asked to wait
  } else if (err instanceof MagickVoiceError) {
    console.error(err.code, err.status, err.requestId, err.message);
  }
  throw err;
}
```

## Fields

| Field | |
|---|---|
| `status` | HTTP status, or `null` when no response arrived |
| `code` | a v1 code below, an SDK code, or (from a newer API) a code this SDK does not know yet |
| `requestId` | the response's `X-Request-Id` (else the envelope's `request_id`); quote it to support |
| `retryable` | whether the same call may succeed later; the client has already retried these |
| `retryAfter` | seconds from `Retry-After`, or `null` |
| `details` | the envelope's `details`, or `null` |
| `message` | human-readable; never contains your key |

## Classes and codes

| code | status | class | retryable |
|---|---|---|---|
| `invalid_request` | 400 | `ValidationError` | no |
| `unauthenticated` | 401 | `AuthenticationError` | no |
| `insufficient_credits` | 402 | `InsufficientCreditsError` | no |
| `permission_denied` | 403 | `PermissionDeniedError` | no |
| `capability_disabled` | 403 | `PermissionDeniedError` | no |
| `not_found` | 404 | `NotFoundError` | no |
| `conflict` | 409 | `ConflictError` | no |
| `idempotency_key_reused` | 409 | `ConflictError` | no |
| `validation_failed` | 422 | `ValidationError` | no |
| `rate_limited` | 429 | `RateLimitError` | yes |
| `internal_error` | 500 | `APIError` | yes |
| `service_unavailable` | 503 | `APIError` | yes |

The class follows the **code**, not the status (`idempotency_key_reused` is a `ConflictError`
whatever status carries it).

SDK-side codes, never sent by the API:

| code | class | retryable |
|---|---|---|
| `connection_error` | `APIConnectionError` (no response: DNS, refused, reset, body cut off) | yes |
| `timeout` | `APITimeoutError` (subclass of `APIConnectionError`) | yes |
| `unexpected_response` | `APIError`: a body that is not the v1 envelope (or a 2xx that is not JSON) | iff status ≥ 500 or 429 |

A code the SDK does not know maps by status: a plain `APIError` with the code as sent,
retryable iff status ≥ 500 or 429.

Hierarchy: `MagickVoiceError` ← `APIError` ← the HTTP classes above; `MagickVoiceError` ←
`APIConnectionError` ← `APITimeoutError`.

Not a `MagickVoiceError`:

- `MagickVoiceConfigError` (a `TypeError`): a bad key, option or argument, thrown before anything
  is sent.
- An abort through your `signal` rejects with the signal's reason, as `fetch` does.
