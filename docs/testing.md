# Testing with the fake

`@magickvoice/sdk/testing` ships two fakes. Neither needs network access or a real key.

## In-memory: `FakeMagickVoice`

Same public methods as `MagickVoice` (both implement `MagickVoiceClient`), so type your code
against the interface and pass the fake in tests:

```ts
import type { MagickVoiceClient } from '@magickvoice/sdk';
import { FakeMagickVoice, FAKE_IDENTITY } from '@magickvoice/sdk/testing';

const fake = new FakeMagickVoice({ identity: { ...FAKE_IDENTITY, scopes: ['messaging.send'] } });
fake.failNext('rate_limited', { retryAfter: 3 }).failNext('capability_disabled');

await expect(connect(fake)).rejects.toMatchObject({ code: 'rate_limited' });
expect(fake.calls).toEqual([{ method: 'me', options: undefined }]);
```

- `failNext(code | error, { status?, message?, retryAfter?, requestId?, details? })` queues an
  error for the next call; it is built exactly as the real client would build it (same class,
  status and `retryable`). The fake does not retry: a queued error is the final outcome.
- `calls`, `setIdentity(me)`, `reset()`.
- `new FakeMagickVoice({ apiKey })` checks the key with the real rules.

## Over HTTP: `startFakeServer()`

A small `node:http` server speaking the v1 API, for tests that should exercise the real client
(headers, retries, timeouts):

```ts
import { MagickVoice } from '@magickvoice/sdk';
import { FAKE_API_KEY, FAKE_IDENTITY, startFakeServer } from '@magickvoice/sdk/testing';

const server = await startFakeServer();             // 127.0.0.1, a free port
const mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url });

server.enqueueError('service_unavailable');         // next request: 503 envelope
server.enqueue({ status: 200, body: FAKE_IDENTITY, delayMs: 5_000 }); // slow (timeouts)
server.enqueue({ reset: true });                    // connection reset
server.enqueue({ status: 502, rawBody: '<html>' }); // not the envelope
server.enqueueError('rate_limited', { retryAfter: 2 });

await mv.me();
server.requests;   // what arrived: method, path, query, headers (lower-case), body
server.reset();    // clear queue, requests, idempotency store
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
   response, or the route). Keys are per API key, kept for `idempotencyTtlMs`.

Routes, when nothing is queued:

- `GET /integrations/v1/me`: answers `identity` (default `FAKE_IDENTITY` with the key's prefix;
  `setIdentity` takes a value or a function of the key).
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
  `authorized: boolean`; never the key. It keeps the latest `maxRecordedRequests` (1000).
- A body over `maxBodyBytes` (1 MiB) gets 413 and is not kept.
- The idempotency store keeps at most `maxIdempotencyKeys` (1000) for `idempotencyTtlMs` (24 h).
- `FAKE_IDENTITY` is deeply frozen; `/me` and `FakeMagickVoice` answer fresh copies.
- `startFakeServer({ host: '::1' })` gives `http://[::1]:<port>`.

## Embedding: `createFakeHandler()`

The same fake as a plain `(req, res)` handler, to mount inside another server (Agency's e2e
simulator does this). `basePath` strips a mount prefix, and a request outside it gets 404; a
body a framework already parsed onto `req.body` is used as is. The test-only `_test/*` routes
are **off** here unless `testRoutes: true` (they are on by default only in `startFakeServer`).

```ts
import { createFakeHandler } from '@magickvoice/sdk/testing';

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

## ESM and CommonJS together

If your app loads the SDK as ESM and your test runner loads it as CommonJS (or the other way
round), Node loads two copies of the package. `instanceof` still works across them: the error
classes check a shared `Symbol.for` brand rather than object identity. Even so, prefer
`err.code === 'rate_limited'` (or `toMatchObject({ code })`) in assertions: codes are the stable
contract.
