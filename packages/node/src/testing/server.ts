import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ERROR_CODES, isKnownErrorCode } from '@magick-comms/sdk';
import type { AnyErrorCode, Me } from '@magick-comms/sdk';
import {
  FakeIdempotencyStore,
  IDEMPOTENCY_IN_FLIGHT_MESSAGE,
  IDEMPOTENCY_KEY,
  IDEMPOTENCY_KEY_INVALID_MESSAGE,
  IDEMPOTENCY_KEY_MISSING_MESSAGE,
  IDEMPOTENCY_KEY_REUSED_MESSAGE,
  apiKeyHash,
  requestHash,
  sendKeyFor,
} from './idempotency.js';
import { FakeAutomations } from './automations.js';
import type { FakeAutomationsOptions } from './automations.js';
import { FakeEventLog } from './events.js';
import { FakeMessaging, deepFreeze } from './messaging.js';
import type { FakeMessagingOptions, FakeRefusal } from './messaging.js';
import { resolveOperation } from './operations.js';
import type { Operation, OperationContext } from './operations.js';

/** The key the fake accepts unless told otherwise. Not a real key. */
export const FAKE_API_KEY = 'mvk_live_0123456789abcdef0123456789abcdef01234567';

/**
 * The identity the fake answers `/me` with unless told otherwise (`key.prefix` follows the key
 * used). Deeply frozen: copy it (`structuredClone`) to change it.
 */
export const FAKE_IDENTITY: Readonly<Me> = deepFreeze({
  integration: { id: 'int_fake_0001', name: 'Fake integration' },
  key: { id: 'key_fake_0001', prefix: FAKE_API_KEY.slice(0, 15) },
  scopes: ['messaging.send', 'messaging.read', 'automations.read', 'automations.trigger', 'events.read'],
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
  messaging?: Omit<FakeMessagingOptions, 'now' | 'events'>;
  /** The automations (default `FAKE_AUTOMATIONS`). Scripted through `handler.automationState`. */
  automations?: Omit<FakeAutomationsOptions, 'now' | 'events'>;
  /** The `account_id` events carry. Default `FAKE_IDENTITY.account.id`. */
  eventAccountId?: string;
  /** The clock for the timestamps the fake writes (messages, runs, events) and the 24 h window. Default `() => new Date()`. */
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
  /** The automations and their runs: add or change them, finish a run (`setRunStatus`). */
  readonly automationState: FakeAutomations;
  /** The event feed `GET /events` pages: message moves and finished runs land here; `add`, `expire`. */
  readonly eventLog: FakeEventLog;
  /** Clear the queue, the recorded requests and the idempotency store; the messaging, automations and events go back to their start. */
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

export { SEND_RETRY_AFTER_SECONDS } from './operations.js';

/** What `send` reports once an answer is complete (or the connection was reset instead). */
type Outcome = { reset: true } | { reset: false; status: number; payload: string; contentType: string | null };

/** A stored answer: what the API replays byte for byte. */
type StoredAnswer = { status: number; payload: string; contentType: string | null };

/** A queued response, and whether it is a `rate_limited` from `enqueueError` given no `retryAfter`. */
interface Queued {
  response: ScriptedResponse;
  defaultRetryAfter: boolean;
}

/** The v1 error envelope. */
function envelope(code: string, message: string, requestId: string, details?: Record<string, unknown>): unknown {
  return { error: { code, message, request_id: requestId, ...(details ? { details } : {}) } };
}

/** A refusal (from the messaging state, an operation or the fake's own checks) as the response it is. */
function refusalResponse(refusal: Pick<FakeRefusal, 'status' | 'code' | 'message' | 'details'>, requestId: string): ScriptedResponse {
  return { status: refusal.status, body: envelope(refusal.code, refusal.message, requestId, refusal.details) };
}

/** Builds the fake as a request handler (for embedding in another server). */
export function createFakeHandler(options: FakeServerOptions = {}): FakeHandler {
  const apiKeys = new Set(options.apiKeys ?? [FAKE_API_KEY]);
  /** Each accepted key's hash, once: what the idempotency store keys on, never the key. */
  const keyHashes = new Map([...apiKeys].map((k) => [k, apiKeyHash(k)]));
  let identity =
    options.identity ??
    ((key: string): Me => ({ ...structuredClone(FAKE_IDENTITY as Me), key: { ...FAKE_IDENTITY.key, prefix: key.slice(0, 15) } }));
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const testRoutes = options.testRoutes ?? false;
  const maxRecorded = options.maxRecordedRequests ?? 1000;
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const now = options.now;
  /** The fake's clock (`now`), also for the idempotency store's 24 h. */
  const clock = (): number => (now ? now().getTime() : Date.now());
  const idempotency = new FakeIdempotencyStore<StoredAnswer>({
    ...(options.maxIdempotencyKeys === undefined ? {} : { maxKeys: options.maxIdempotencyKeys }),
    ...(options.idempotencyTtlMs === undefined ? {} : { ttlMs: options.idempotencyTtlMs }),
    clock,
  });
  const items = options.items ?? Array.from({ length: 7 }, (_, i) => ({ id: `item_${i + 1}` }));
  const eventLog = new FakeEventLog({
    ...(now ? { now } : {}),
    accountId: options.eventAccountId ?? FAKE_IDENTITY.account.id,
  });
  const messaging = new FakeMessaging({ ...options.messaging, ...(now ? { now } : {}), events: eventLog });
  const automationState = new FakeAutomations({ ...options.automations, ...(now ? { now } : {}), events: eventLog });
  const queue: Queued[] = [];
  const requests: RecordedRequest[] = [];
  const timers = new Set<NodeJS.Timeout>();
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

  const findScripted = (rec: RecordedRequest): number =>
    queue.findIndex(
      ({ response: s }) =>
        (s.method === undefined || s.method.toUpperCase() === rec.method) && (s.path === undefined || s.path === rec.path),
    );

  /** Takes the queued response at `index`, with the operation's default `Retry-After` when it applies. */
  const takeScripted = (index: number, op: Operation | undefined): ScriptedResponse => {
    const { response, defaultRetryAfter } = queue.splice(index, 1)[0]!;
    return defaultRetryAfter && op?.defaultRetryAfter !== undefined
      ? { ...response, headers: { ...response.headers, 'retry-after': String(op.defaultRetryAfter) } }
      : response;
  };

  /** The operation's own answer, or 404 for a path no operation serves (after the key). */
  const routed = (op: Operation | undefined, ctx: OperationContext, requestId: string): ScriptedResponse => {
    if (op === undefined) return refusalResponse({ status: 404, code: 'not_found', message: 'No such route.' }, requestId);
    const outcome = op.handle(ctx);
    if (!outcome.ok) return refusalResponse(outcome, requestId);
    return {
      status: op.successStatus,
      body: outcome.value,
      ...(outcome.replayed ? { headers: { 'idempotent-replayed': 'true' } } : {}),
    };
  };

  /**
   * A v1 POST that reaches an endpoint (a queued answer or an idempotent operation), under the
   * API's `Idempotency-Key` rules (`FakeIdempotencyStore`): the key is required and claimed
   * before the endpoint runs; a replay, `conflict` and `idempotency_key_reused` never reach it.
   */
  const idempotentPost = (
    res: ServerResponse,
    rec: RecordedRequest,
    keyHash: string,
    pathAndQuery: string,
    requestId: string,
    index: number,
    op: Operation | undefined,
    ctx: OperationContext,
  ): void => {
    const fail = (status: number, code: string, message: string): void => send(res, requestId, refusalResponse({ status, code: code as FakeRefusal['code'], message }, requestId));
    const idemKey = ctx.idempotencyKey;
    if (idemKey === undefined) return fail(400, 'invalid_request', IDEMPOTENCY_KEY_MISSING_MESSAGE);
    if (!IDEMPOTENCY_KEY.test(idemKey)) return fail(400, 'invalid_request', IDEMPOTENCY_KEY_INVALID_MESSAGE);
    const hash = requestHash(rec.method, pathAndQuery, rec.body);
    const begun = idempotency.begin(keyHash, idemKey, hash);
    if (begun.kind === 'reused') return fail(409, 'idempotency_key_reused', IDEMPOTENCY_KEY_REUSED_MESSAGE);
    if (begun.kind === 'in_flight') return fail(409, 'conflict', IDEMPOTENCY_IN_FLIGHT_MESSAGE);
    if (begun.kind === 'replay') {
      const headers: Record<string, string> = { 'idempotent-replayed': 'true' };
      if (begun.answer.contentType !== null) headers['content-type'] = begun.answer.contentType;
      return send(res, requestId, { status: begun.answer.status, rawBody: begun.answer.payload, headers });
    }
    const finish = (outcome: Outcome): void =>
      outcome.reset
        ? idempotency.finish(begun.claim, null, { status: 0, payload: '', contentType: null })
        : idempotency.finish(begun.claim, outcome.status, outcome);
    ctx.sendKey = () => sendKeyFor(keyHash, idemKey, hash);
    if (index !== -1) send(res, null, takeScripted(index, op), finish);
    else send(res, requestId, routed(op, ctx, requestId), finish);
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
    // the key anywhere else either (a message, the idempotency store, which keys on its hash).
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
    const fail = (refusal: Pick<FakeRefusal, 'status' | 'code' | 'message' | 'details'>): void =>
      send(res, requestId, refusalResponse(refusal, requestId));
    if (outside) return fail({ status: 404, code: 'not_found', message: 'No such route.' });
    const index = findScripted(rec);
    // The key first, on every path, as the API authenticates before anything else: a 404 or a 413
    // goes only to a caller with a valid key. A queued response is withheld unless it opts out.
    if (!rec.authorized) {
      if (index !== -1 && queue[index]!.response.skipAuth) return send(res, null, queue.splice(index, 1)[0]!.response);
      return fail({ status: 401, code: 'unauthenticated', message: 'Missing or unknown integration key.' });
    }
    if (tooLarge) return fail({ status: 413, code: 'invalid_request', message: `The body is larger than ${maxBodyBytes} bytes.` });

    // Resolved once per request: the operation, the identity, the parsed body.
    const resolved = resolveOperation(rec.method, rec.path, testRoutes);
    const op = resolved?.op;
    let who: Me | undefined;
    const ctx: OperationContext = {
      messaging,
      automations: automationState,
      events: eventLog,
      get identity(): Me {
        return (who ??= typeof identity === 'function' ? identity(key) : identity);
      },
      id: resolved?.id,
      query: rec.query,
      body: undefined,
      idempotencyKey: rec.headers['idempotency-key'],
      sendKey: () => {
        throw new Error('sendKey is set by the Idempotency-Key step');
      },
      items,
    };
    // As the API: the key's scope, then the JSON body and its schema, all before the
    // Idempotency-Key (so neither refusal is claimed or stored) and before a queued response.
    if (op?.scope !== undefined && !ctx.identity.scopes.includes(op.scope)) {
      return fail({
        status: 403,
        code: 'permission_denied',
        message: `This integration key does not have the "${op.scope}" scope.`,
        details: { required_scope: op.scope },
      });
    }
    if (op?.parseBody === 'always' || (op?.parseBody === 'routed' && index === -1)) {
      try {
        ctx.body = rec.body === '' ? undefined : JSON.parse(rec.body);
      } catch {
        return fail({ status: 400, code: 'invalid_request', message: 'The body is not JSON.' });
      }
    }
    const problem = op?.checkBody?.(ctx.body);
    if (problem) return fail(problem);
    // A POST to a v1 endpoint goes through the Idempotency-Key rules; one to an unknown path gets
    // the 404 without them, as the API's catch-all does.
    if (rec.method === 'POST' && rec.path.startsWith(`${V1}/`) && (index !== -1 || op?.idempotent)) {
      const keyHash = keyHashes.get(key) ?? apiKeyHash(key);
      return idempotentPost(res, rec, keyHash, `${rec.path}${scrub(url.search)}`, requestId, index, op, ctx);
    }
    // A scripted response carries exactly the headers scripted; routed answers get an X-Request-Id.
    if (index !== -1) send(res, null, takeScripted(index, op));
    else send(res, requestId, routed(op, ctx, requestId));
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
  Object.defineProperty(handler, 'automationState', { value: automationState, enumerable: true });
  Object.defineProperty(handler, 'eventLog', { value: eventLog, enumerable: true });
  handler.enqueue = (...responses) => {
    queue.push(...responses.map((response) => ({ response, defaultRetryAfter: false })));
  };
  handler.enqueueError = (code, opts = {}) => {
    const status = opts.status ?? (isKnownErrorCode(code) ? ERROR_CODES[code].status : 500);
    const requestId = opts.requestId ?? `req_fake_scripted_${queue.length + 1}`;
    const headers: Record<string, string> = { 'x-request-id': requestId };
    if (opts.retryAfter !== undefined) headers['retry-after'] = String(opts.retryAfter);
    queue.push({
      response: {
        status,
        headers,
        body: envelope(code, opts.message ?? `Simulated ${code}.`, requestId, opts.details),
        ...(opts.delayMs === undefined ? {} : { delayMs: opts.delayMs }),
        ...(opts.method === undefined ? {} : { method: opts.method }),
        ...(opts.path === undefined ? {} : { path: opts.path }),
      },
      // The API's 429 on a send always carries Retry-After: the operation's default applies.
      defaultRetryAfter: code === 'rate_limited' && opts.retryAfter === undefined,
    });
  };
  handler.addApiKey = (apiKey) => {
    apiKeys.add(apiKey);
    keyHashes.set(apiKey, apiKeyHash(apiKey));
  };
  handler.revokeApiKey = (apiKey) => {
    apiKeys.delete(apiKey);
  };
  handler.setIdentity = (next) => {
    identity = next;
    // As FakeMagickVoice.setIdentity: events then carry the new account (a per-key function
    // names no one account, so the log keeps its own).
    if (typeof next !== 'function') eventLog.accountId = next.account.id;
  };
  handler.reset = () => {
    queue.length = 0;
    requests.length = 0;
    idempotency.clear();
    messaging.reset();
    automationState.reset();
    eventLog.reset();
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
    automationState: handler.automationState,
    eventLog: handler.eventLog,
    reset: handler.reset,
    close: async () => {
      handler.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
