import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ERROR_CODES, isKnownErrorCode } from '@magickvoice/sdk';
import type { AnyErrorCode, Me, Scope } from '@magickvoice/sdk';
import { FakeMessaging } from './messaging.js';
import type { FakeMessagingOptions, FakeOutcome } from './messaging.js';

/** The key the fake accepts unless told otherwise. Not a real key. */
export const FAKE_API_KEY = 'mvk_live_0123456789abcdef0123456789abcdef01234567';

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * The identity the fake answers `/me` with unless told otherwise (`key.prefix` follows the key
 * used). Deeply frozen: copy it (`structuredClone`) to change it.
 */
export const FAKE_IDENTITY: Readonly<Me> = deepFreeze({
  integration: { id: 'int_fake_0001', name: 'Fake integration' },
  key: { id: 'key_fake_0001', prefix: FAKE_API_KEY.slice(0, 15) },
  scopes: ['messaging.send', 'messaging.read'],
  account: { id: 'acc_fake_0001', name: 'Fake account' },
  tenant: { id: 'ten_fake_0001', name: 'Fake tenant' },
  // Master's governance catalog keys (dotted), as /me reports them.
  capabilities: { integrations: true, 'messaging.whatsapp': true, automations: true, calls: true },
} as Me);

/** How the fake records a bearer key: the 15-character prefix and the last 4 characters. */
export function redactKey(key: string): string {
  return key.length <= 19 ? '[redacted]' : `${key.slice(0, 15)}...${key.slice(-4)}`;
}

/**
 * A response the fake sends instead of its routes, once, to the next matching request. It carries
 * exactly the headers given: no `X-Request-Id` unless scripted. The real API always sends one, as
 * the fake's own (routed) answers do; leaving it out is a test hook for a client's fallback to the
 * envelope's `request_id`.
 *
 * It stands in for an endpoint's answer, so the checks the API makes first still apply: the key
 * (unless `skipAuth`), the body size and, on a v1 POST, the `Idempotency-Key` rules (a missing or
 * invalid key is 400, a key still in flight 409 `conflict`, a stored answer is replayed). Its own
 * answer is then stored under the key, or released, by the same rule as the API's.
 */
export interface ScriptedResponse {
  /** Default 200. */
  status?: number;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as-is (wins over `body`). */
  rawBody?: string;
  /** Wait this long before answering (to trigger client timeouts). */
  delayMs?: number;
  /** Destroy the socket instead of answering (connection reset). */
  reset?: boolean;
  /** Send the status and headers at once, then hold the body this long (timeouts mid-body). */
  stallBodyMs?: number;
  /**
   * Serve this even to a request without an accepted key, as is (no `Idempotency-Key` checks for
   * such a request). By default the key is checked first: a request with a missing or unknown key
   * gets 401 `unauthenticated` and leaves the queue as is.
   */
  skipAuth?: boolean;
  /** Only a request with this method takes this response. */
  method?: string;
  /** Only a request with this path (after `basePath`) takes this response. */
  path?: string;
}

export interface ScriptedError {
  /** Default: the contract's status for the code (500 for an unknown code). */
  status?: number;
  message?: string;
  /**
   * Sets `Retry-After` (seconds, or any string such as an HTTP date). A `rate_limited` without one
   * gets `Retry-After: 30` when a send (`POST /messages`) takes it, as the API's 429 on a send
   * always carries one; on any other route it has none.
   */
  retryAfter?: number | string;
  requestId?: string;
  details?: Record<string, unknown>;
  delayMs?: number;
  method?: string;
  path?: string;
}

export interface RecordedRequest {
  method: string;
  /** Path after `basePath`, without the query. */
  path: string;
  query: Record<string, string>;
  /**
   * Lower-case header names. `authorization` is recorded redacted
   * (`Bearer mvk_live_012345...4567`), never the key itself; the key is also cut from the
   * recorded body and query, wherever a caller put it.
   */
  headers: Record<string, string>;
  /** Whether the request carried a bearer key the fake accepts. */
  authorized: boolean;
  body: string;
}

export interface FakeServerOptions {
  /** Bearer keys the fake accepts. Default `[FAKE_API_KEY]`. */
  apiKeys?: string[];
  /** `/me` answer: fixed, or per key. Default `FAKE_IDENTITY` with the key's prefix. */
  identity?: Me | ((apiKey: string) => Me);
  /**
   * A prefix the host mounts the handler under, e.g. `/magickvoice`: stripped before routing;
   * a request outside it gets 404 `not_found` (it is not the API, so no key is checked).
   */
  basePath?: string;
  /**
   * Serve the test-only routes `GET /integrations/v1/_test/items` (a cursor list) and
   * `POST /integrations/v1/_test/echo` (idempotent echo). Default: off for `createFakeHandler`
   * (embedded in another server), on for `startFakeServer`.
   */
  testRoutes?: boolean;
  /** Items the test list serves. Default seven `{ id: 'item_1' }` ... `{ id: 'item_7' }`. */
  items?: unknown[];
  /** `requests` keeps only the latest this many. Default 1000. */
  maxRecordedRequests?: number;
  /** A larger request body gets 413 without being kept. Default 1 MiB. */
  maxBodyBytes?: number;
  /**
   * The messaging state: connections, templates, messages, credits (default `FAKE_CONNECTIONS`,
   * `FAKE_TEMPLATES`, no messages, unlimited credits). Scripted through `handler.messaging`.
   */
  messaging?: FakeMessagingOptions;
  /** The clock for the timestamps the fake writes (messages). Default `() => new Date()`. */
  now?: () => Date;
  /** The idempotency store (every v1 POST) keeps at most this many keys. Default 1000. */
  maxIdempotencyKeys?: number;
  /** ... for this long. Default 24 hours, as the API does. */
  idempotencyTtlMs?: number;
}

/** A `node:http` request handler with controls; mount it in any server. */
export interface FakeHandler {
  (req: IncomingMessage, res: ServerResponse): void;
  /** The requests received, in order (the latest `maxRecordedRequests`). */
  readonly requests: RecordedRequest[];
  /** Queue responses for the next matching requests (first in, first out). */
  enqueue(...responses: ScriptedResponse[]): void;
  /** Queue a v1 error envelope for `code`. */
  enqueueError(code: AnyErrorCode, options?: ScriptedError): void;
  /** Accept another key / stop accepting one. */
  addApiKey(apiKey: string): void;
  revokeApiKey(apiKey: string): void;
  setIdentity(identity: Me | ((apiKey: string) => Me)): void;
  /**
   * The connections, templates, messages and credits the messaging routes serve: add or change
   * them, move a message's status (`setMessageStatus`), read what was sent (`messages`).
   */
  readonly messaging: FakeMessaging;
  /** Clear the queue, the recorded requests and the idempotency store; the messaging state goes back to its start. */
  reset(): void;
  /** Cancel delayed answers still pending. */
  dispose(): void;
}

export interface FakeServer extends Omit<FakeHandler, 'dispose'> {
  /** Base URL to pass as `baseUrl`, e.g. `http://127.0.0.1:53211` or `http://[::1]:53211`. */
  readonly url: string;
  readonly port: number;
  readonly server: Server;
  readonly handler: FakeHandler;
  close(): Promise<void>;
}

const V1 = '/integrations/v1';

/** The `Retry-After` the API sends on a send's 429 when the messaging service gave none. */
export const SEND_RETRY_AFTER_SECONDS = 30;

/** A messaging route: which operation, its path id, and the scope it needs. */
interface MessagingRoute {
  op: 'listConnections' | 'getConnection' | 'listTemplates' | 'getTemplate' | 'sendMessage' | 'listMessages' | 'getMessage';
  id?: string;
  scope: Scope;
}

function messagingRoute(method: string, path: string): MessagingRoute | null {
  const m = /^\/integrations\/v1\/(connections|templates|messages)(?:\/([^/]+))?$/.exec(path);
  if (!m) return null;
  const [, collection, rawId] = m;
  let id: string | undefined;
  if (rawId !== undefined) {
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return null;
    }
  }
  if (method === 'POST') return collection === 'messages' && id === undefined ? { op: 'sendMessage', scope: 'messaging.send' } : null;
  if (method !== 'GET') return null;
  const ops = {
    connections: ['listConnections', 'getConnection'],
    templates: ['listTemplates', 'getTemplate'],
    messages: ['listMessages', 'getMessage'],
  } as const;
  const [list, get] = ops[collection as keyof typeof ops];
  return id === undefined ? { op: list, scope: 'messaging.read' } : { op: get, id, scope: 'messaging.read' };
}

/** The API's rule for an `Idempotency-Key`: 1 to 255 printable ASCII characters. */
const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,255}$/;

/**
 * Answers the API does not store under an `Idempotency-Key`: they mean "this did not happen" (or,
 * for 402, "run it again after a top-up"), so the claim is released and a retry runs afresh.
 */
function releasesClaim(status: number): boolean {
  return status >= 500 || status === 402 || status === 409 || status === 429;
}

/** JSON with object keys sorted at every depth, as the API hashes a request body. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
  return `{${entries.join(',')}}`;
}

/** "Same request" as the API decides it: method, path with query, and the body's value. */
function requestHash(method: string, pathAndQuery: string, body: string): string {
  let canonical: string;
  if (body === '') canonical = 'null';
  else {
    try {
      canonical = canonicalJson(JSON.parse(body));
    } catch {
      canonical = `raw:${body}`;
    }
  }
  return createHash('sha256').update(`${method}\n${pathAndQuery}\n${canonical}`).digest('hex');
}

type IdempotencyEntry =
  | { state: 'in_flight'; hash: string; at: number }
  | { state: 'stored'; hash: string; at: number; status: number; payload: string; contentType: string | null };

/** What `send` reports once an answer is complete (or the connection was reset instead). */
type Outcome = { reset: true } | { reset: false; status: number; payload: string; contentType: string | null };

/** Builds the fake as a request handler (for embedding in another server). */
export function createFakeHandler(options: FakeServerOptions = {}): FakeHandler {
  const apiKeys = new Set(options.apiKeys ?? [FAKE_API_KEY]);
  let identity =
    options.identity ??
    ((key: string): Me => ({ ...structuredClone(FAKE_IDENTITY as Me), key: { ...FAKE_IDENTITY.key, prefix: key.slice(0, 15) } }));
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const testRoutes = options.testRoutes ?? false;
  const maxRecorded = options.maxRecordedRequests ?? 1000;
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const maxIdempotencyKeys = options.maxIdempotencyKeys ?? 1000;
  const idempotencyTtlMs = options.idempotencyTtlMs ?? 24 * 60 * 60 * 1000;
  /** The fake's clock (`now`), also for the idempotency store's 24 h. */
  const clock = (): number => (options.now ? options.now().getTime() : Date.now());
  /** Errors from `enqueueError('rate_limited')` without `retryAfter`: a send's gets `Retry-After: 30`. */
  const defaultRetryAfter = new WeakSet<ScriptedResponse>();
  const withSendDefaults = (rec: RecordedRequest, scripted: ScriptedResponse): ScriptedResponse =>
    defaultRetryAfter.has(scripted) && rec.method === 'POST' && rec.path === `${V1}/messages`
      ? { ...scripted, headers: { ...scripted.headers, 'retry-after': String(SEND_RETRY_AFTER_SECONDS) } }
      : scripted;
  const items = options.items ?? Array.from({ length: 7 }, (_, i) => ({ id: `item_${i + 1}` }));
  const messaging = new FakeMessaging({ ...(options.now ? { now: options.now } : {}), ...options.messaging });
  const queue: ScriptedResponse[] = [];
  const requests: RecordedRequest[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const idempotency = new Map<string, IdempotencyEntry>();
  let counter = 0;

  /**
   * Sends `scripted`. `onDone` runs once the answer is complete, whether or not the client is
   * still there to read it (the API finishes a request whose caller hung up), or at once on a reset.
   */
  const send = (
    res: ServerResponse,
    requestId: string | null,
    scripted: ScriptedResponse,
    onDone?: (outcome: Outcome) => void,
  ): void => {
    if (scripted.reset) {
      res.socket?.destroy();
      onDone?.({ reset: true });
      return;
    }
    const answer = (): void => {
      const headers: Record<string, string> = requestId === null ? {} : { 'x-request-id': requestId };
      let payload = '';
      if (scripted.rawBody !== undefined) {
        payload = scripted.rawBody;
        headers['content-type'] = 'text/plain';
      } else if (scripted.body !== undefined) {
        payload = JSON.stringify(scripted.body);
        headers['content-type'] = 'application/json';
      }
      for (const [name, value] of Object.entries(scripted.headers ?? {})) headers[name.toLowerCase()] = value;
      const status = scripted.status ?? 200;
      const done = (): void => onDone?.({ reset: false, status, payload, contentType: headers['content-type'] ?? null });
      if (res.destroyed || res.writableEnded) return done();
      res.writeHead(status, headers);
      if (scripted.stallBodyMs !== undefined && scripted.stallBodyMs > 0) {
        res.flushHeaders();
        later(scripted.stallBodyMs, () => {
          if (!res.destroyed) res.end(payload);
          done();
        });
        return;
      }
      res.end(payload);
      done();
    };
    if (scripted.delayMs !== undefined && scripted.delayMs > 0) later(scripted.delayMs, answer);
    else answer();
  };

  const later = (ms: number, fn: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };

  const envelope = (code: string, message: string, requestId: string, details?: Record<string, unknown>): unknown => ({
    error: { code, message, request_id: requestId, ...(details ? { details } : {}) },
  });

  const me = (key: string): Me => (typeof identity === 'function' ? identity(key) : identity);

  const route = (rec: RecordedRequest, key: string, requestId: string, sendKey?: string): ScriptedResponse => {
    const error = (status: number, code: string, message: string): ScriptedResponse => ({
      status,
      body: envelope(code, message, requestId),
    });
    // The key was checked before this (handle), as the API authenticates before routing.
    if (rec.method === 'GET' && rec.path === `${V1}/me`) {
      return { status: 200, body: typeof identity === 'function' ? identity(key) : identity };
    }
    if (testRoutes && rec.method === 'GET' && rec.path === `${V1}/_test/items`) {
      const limit = rec.query.limit === undefined ? 25 : Number(rec.query.limit);
      const offset = rec.query.cursor === undefined ? 0 : Number(rec.query.cursor);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return error(400, 'invalid_request', 'limit must be 1 to 100.');
      if (!Number.isInteger(offset) || offset < 0) return error(400, 'invalid_request', 'Unknown cursor.');
      const data = items.slice(offset, offset + limit);
      const next = offset + limit < items.length ? String(offset + limit) : null;
      return { status: 200, body: { data, next_cursor: next } };
    }
    const mr = messagingRoute(rec.method, rec.path);
    if (mr !== null) {
      const answer = <T>(outcome: FakeOutcome<T>, status = 200): ScriptedResponse =>
        outcome.ok
          ? { status, body: outcome.value, ...(outcome.replayed ? { headers: { 'idempotent-replayed': 'true' } } : {}) }
          : { status: outcome.status, body: envelope(outcome.code, outcome.message, requestId, outcome.details) };
      switch (mr.op) {
        case 'listConnections':
          return answer(messaging.listConnections(rec.query));
        case 'getConnection':
          return answer(messaging.getConnection(mr.id!));
        case 'listTemplates':
          return answer(messaging.listTemplates(rec.query));
        case 'getTemplate':
          return answer(messaging.getTemplate(mr.id!));
        case 'listMessages':
          return answer(messaging.listMessages(rec.query));
        case 'getMessage':
          return answer(messaging.retrieveMessage(mr.id!));
        case 'sendMessage':
          // The shape was checked before the Idempotency-Key (handle).
          return answer(
            messaging.send(JSON.parse(rec.body), {
              capabilities: me(key).capabilities,
              ...(sendKey === undefined ? {} : { sendKey }),
            }),
            201,
          );
      }
    }
    if (isEcho(rec)) {
      // The body was checked to be JSON before the Idempotency-Key (handle).
      const received: unknown = rec.body === '' ? null : JSON.parse(rec.body);
      return { status: 200, body: { received, idempotency_key: rec.headers['idempotency-key'] ?? null } };
    }
    // `/integrations/v1` itself, unknown v1 paths and paths outside v1 alike (after the key).
    return error(404, 'not_found', 'No such route.');
  };

  const isEcho = (rec: RecordedRequest): boolean => testRoutes && rec.method === 'POST' && rec.path === `${V1}/_test/echo`;

  const findScripted = (rec: RecordedRequest): number =>
    queue.findIndex(
      (s) => (s.method === undefined || s.method.toUpperCase() === rec.method) && (s.path === undefined || s.path === rec.path),
    );

  /**
   * A v1 POST that reaches an endpoint (a scripted answer or the echo route), under the API's
   * `Idempotency-Key` rules: the key is required and claimed before the endpoint runs; the same
   * key while the first is still being answered is 409 `conflict`; with a different request, 409
   * `idempotency_key_reused`; once stored, the stored answer is replayed with
   * `Idempotent-Replayed: true`. 402, 409, 429 and 5xx answers (and a reset) release the claim.
   */
  const idempotentPost = (
    res: ServerResponse,
    rec: RecordedRequest,
    key: string,
    pathAndQuery: string,
    requestId: string,
    index: number,
  ): void => {
    const fail = (status: number, code: string, message: string): void =>
      send(res, requestId, { status, body: envelope(code, message, requestId) });
    const idemKey = rec.headers['idempotency-key'];
    if (idemKey === undefined) {
      return fail(400, 'invalid_request', 'The Idempotency-Key header is required on every POST.');
    }
    if (!IDEMPOTENCY_KEY.test(idemKey)) {
      return fail(400, 'invalid_request', 'Idempotency-Key must be 1 to 255 printable ASCII characters.');
    }
    const now = clock();
    for (const [k, v] of idempotency) {
      if (now - v.at < idempotencyTtlMs) break; // oldest first: the rest are newer
      idempotency.delete(k);
    }
    // Per API key, without holding the key itself: its hash.
    const storeKey = `${createHash('sha256').update(key).digest('hex')}\n${idemKey}`;
    const hash = requestHash(rec.method, pathAndQuery, rec.body);
    const existing = idempotency.get(storeKey);
    if (existing && existing.hash !== hash) {
      return fail(409, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request.');
    }
    if (existing?.state === 'in_flight') {
      return fail(409, 'conflict', 'A request with this Idempotency-Key is still in progress.');
    }
    if (existing?.state === 'stored') {
      const headers: Record<string, string> = { 'idempotent-replayed': 'true' };
      if (existing.contentType !== null) headers['content-type'] = existing.contentType;
      return send(res, requestId, { status: existing.status, rawBody: existing.payload, headers });
    }

    const claim: IdempotencyEntry = { state: 'in_flight', hash, at: now };
    idempotency.set(storeKey, claim);
    while (idempotency.size > maxIdempotencyKeys) idempotency.delete(idempotency.keys().next().value as string);
    const finish = (outcome: Outcome): void => {
      // Only this claim's own answer may store or release it: after a reset(), or once the claim
      // was evicted and the key claimed afresh, the late answer touches nothing.
      if (idempotency.get(storeKey) !== claim) return;
      idempotency.delete(storeKey);
      if (outcome.reset || releasesClaim(outcome.status)) return;
      idempotency.set(storeKey, {
        state: 'stored',
        hash,
        at: clock(),
        status: outcome.status,
        payload: outcome.payload,
        contentType: outcome.contentType,
      });
    };
    // The messaging service de-duplicates a send on a key derived from the API key, the
    // Idempotency-Key and the request: unlike the claim, it never expires.
    const sendKey = createHash('sha256').update(`${key}\n${idemKey}\n${hash}`).digest('hex');
    if (index !== -1) send(res, null, withSendDefaults(rec, queue.splice(index, 1)[0]!), finish);
    else send(res, requestId, route(rec, key, requestId, sendKey), finish);
  };

  const handle = (req: IncomingMessage, res: ServerResponse, body: string, tooLarge: boolean): void => {
    const url = new URL(req.url ?? '/', 'http://fake.invalid');
    let path = url.pathname;
    let outside = false;
    if (basePath !== '') {
      if (path === basePath || path.startsWith(`${basePath}/`)) path = path.slice(basePath.length) || '/';
      else outside = true;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
    }
    const auth = headers.authorization ?? '';
    const key = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    if (headers.authorization !== undefined) {
      headers.authorization = key === '' ? '[redacted]' : `Bearer ${redactKey(key)}`;
    }
    // The key never reaches a record, wherever a caller put it: it is cut from every other header,
    // the path, the query and the body too. The fake answers from this record, so it never stores
    // the key anywhere else either (a message, the idempotency store).
    const scrub = (text: string): string => (key.length < 8 ? text : text.split(key).join('[redacted]'));
    for (const [name, value] of Object.entries(headers)) if (name !== 'authorization') headers[name] = scrub(value);
    const rawBody = tooLarge ? '' : body;
    const rec: RecordedRequest = {
      method: (req.method ?? 'GET').toUpperCase(),
      path: scrub(path),
      query: Object.fromEntries([...url.searchParams].map(([k, v]) => [scrub(k), scrub(v)])),
      headers,
      authorized: key !== '' && apiKeys.has(key),
      body: scrub(rawBody),
    };
    requests.push(rec);
    if (requests.length > maxRecorded) requests.splice(0, requests.length - maxRecorded);
    counter += 1;
    const requestId = `req_fake_${String(counter).padStart(6, '0')}`;
    const fail = (status: number, code: string, message: string): void =>
      send(res, requestId, { status, body: envelope(code, message, requestId) });
    if (outside) return fail(404, 'not_found', 'No such route.');
    const index = findScripted(rec);
    // The key first, on every path, as the API authenticates before anything else: a 404 or a 413
    // goes only to a caller with a valid key. A queued response is withheld unless it opts out.
    if (!rec.authorized) {
      if (index !== -1 && queue[index]!.skipAuth) return send(res, null, queue.splice(index, 1)[0]!);
      return fail(401, 'unauthenticated', 'Missing or unknown integration key.');
    }
    if (tooLarge) return fail(413, 'invalid_request', `The body is larger than ${maxBodyBytes} bytes.`);
    const mr = messagingRoute(rec.method, rec.path);
    if (mr !== null) {
      // As the API: the key's scope, then the request schema (a 400 is neither claimed nor stored
      // under the Idempotency-Key), before a queued response is taken.
      if (!me(key).scopes.includes(mr.scope)) {
        return send(res, requestId, {
          status: 403,
          body: envelope('permission_denied', `This integration key does not have the "${mr.scope}" scope.`, requestId, {
            required_scope: mr.scope,
          }),
        });
      }
      if (mr.op === 'sendMessage') {
        let parsed: unknown;
        try {
          parsed = rec.body === '' ? undefined : JSON.parse(rec.body);
        } catch {
          return fail(400, 'invalid_request', 'The body is not JSON.');
        }
        const problem = messaging.validateSendBody(parsed);
        if (problem !== null) {
          return send(res, requestId, { status: problem.status, body: envelope(problem.code, problem.message, requestId, problem.details) });
        }
      }
    }
    if (index === -1 && isEcho(rec) && rec.body !== '') {
      // The API parses the body before it looks at the Idempotency-Key.
      try {
        JSON.parse(rec.body);
      } catch {
        return fail(400, 'invalid_request', 'The body is not JSON.');
      }
    }
    // A POST to a v1 endpoint goes through the Idempotency-Key rules; one to an unknown path gets
    // the 404 without them, as the API's catch-all does.
    if (rec.method === 'POST' && rec.path.startsWith(`${V1}/`) && (index !== -1 || isEcho(rec) || mr?.op === 'sendMessage')) {
      return idempotentPost(res, rec, key, `${rec.path}${scrub(url.search)}`, requestId, index);
    }
    // A scripted response carries exactly the headers scripted; routed answers get an X-Request-Id.
    if (index !== -1) send(res, null, queue.splice(index, 1)[0]!);
    else send(res, requestId, route(rec, key, requestId));
  };

  const handler = ((req: IncomingMessage, res: ServerResponse): void => {
    // A host framework may already have read and parsed the body.
    const preParsed = (req as IncomingMessage & { body?: unknown }).body;
    if (preParsed !== undefined) {
      const text = typeof preParsed === 'string' ? preParsed : JSON.stringify(preParsed);
      handle(req, res, text, Buffer.byteLength(text) > maxBodyBytes);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBodyBytes) chunks.push(chunk);
    });
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8'), size > maxBodyBytes));
    req.on('error', () => res.destroy());
  }) as FakeHandler;

  Object.defineProperty(handler, 'requests', { value: requests, enumerable: true });
  Object.defineProperty(handler, 'messaging', { value: messaging, enumerable: true });
  handler.enqueue = (...responses) => {
    queue.push(...responses);
  };
  handler.enqueueError = (code, opts = {}) => {
    const status = opts.status ?? (isKnownErrorCode(code) ? ERROR_CODES[code].status : 500);
    const requestId = opts.requestId ?? `req_fake_scripted_${queue.length + 1}`;
    const headers: Record<string, string> = { 'x-request-id': requestId };
    if (opts.retryAfter !== undefined) headers['retry-after'] = String(opts.retryAfter);
    const scripted: ScriptedResponse = {
      status,
      headers,
      body: envelope(code, opts.message ?? `Simulated ${code}.`, requestId, opts.details),
      ...(opts.delayMs === undefined ? {} : { delayMs: opts.delayMs }),
      ...(opts.method === undefined ? {} : { method: opts.method }),
      ...(opts.path === undefined ? {} : { path: opts.path }),
    };
    // The API's 429 on a send always carries Retry-After (the messaging service's, else 30).
    if (code === 'rate_limited' && opts.retryAfter === undefined) defaultRetryAfter.add(scripted);
    queue.push(scripted);
  };
  handler.addApiKey = (apiKey) => {
    apiKeys.add(apiKey);
  };
  handler.revokeApiKey = (apiKey) => {
    apiKeys.delete(apiKey);
  };
  handler.setIdentity = (next) => {
    identity = next;
  };
  handler.reset = () => {
    queue.length = 0;
    requests.length = 0;
    idempotency.clear();
    messaging.reset();
    counter = 0;
  };
  handler.dispose = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
  return handler;
}

/** `http://host:port`, with an IPv6 host in brackets. */
export function serverUrl(host: string, port: number): string {
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/** Starts the fake on its own `node:http` server (default `127.0.0.1`, a free port). */
export async function startFakeServer(
  options: FakeServerOptions & { port?: number; host?: string } = {},
): Promise<FakeServer> {
  const handler = createFakeHandler({ ...options, testRoutes: options.testRoutes ?? true });
  const server = createServer(handler);
  const host = options.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: serverUrl(host, port),
    port,
    server,
    handler,
    requests: handler.requests,
    enqueue: handler.enqueue,
    enqueueError: handler.enqueueError,
    addApiKey: handler.addApiKey,
    revokeApiKey: handler.revokeApiKey,
    setIdentity: handler.setIdentity,
    messaging: handler.messaging,
    reset: handler.reset,
    close: async () => {
      handler.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
