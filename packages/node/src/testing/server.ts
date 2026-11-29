import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ERROR_CODES, isKnownErrorCode } from '@magickvoice/sdk';
import type { AnyErrorCode, Me } from '@magickvoice/sdk';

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
 * exactly the headers given (no `X-Request-Id` unless scripted).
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
   * Serve this even to a request without an accepted key. By default the key is checked first:
   * a request with a missing or unknown key gets 401 `unauthenticated` and leaves the queue as is.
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
  /** Sets `Retry-After` (seconds, or any string such as an HTTP date). */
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
   * (`Bearer mvk_live_012345...4567`), never the key itself.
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
   * a request outside it gets 404 `not_found`.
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
  /** The echo route's idempotency store keeps at most this many keys. Default 1000. */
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
  /** Clear the queue, the recorded requests and the idempotency store. */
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
  const items = options.items ?? Array.from({ length: 7 }, (_, i) => ({ id: `item_${i + 1}` }));
  const queue: ScriptedResponse[] = [];
  const requests: RecordedRequest[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const idempotency = new Map<string, { hash: string; status: number; body: unknown; at: number }>();
  let counter = 0;

  const send = (res: ServerResponse, requestId: string | null, scripted: ScriptedResponse): void => {
    if (scripted.reset) {
      res.socket?.destroy();
      return;
    }
    const answer = (): void => {
      if (res.destroyed || res.writableEnded) return;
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
      res.writeHead(scripted.status ?? 200, headers);
      if (scripted.stallBodyMs !== undefined && scripted.stallBodyMs > 0) {
        res.flushHeaders();
        later(scripted.stallBodyMs, () => {
          if (!res.destroyed) res.end(payload);
        });
        return;
      }
      res.end(payload);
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

  const route = (rec: RecordedRequest, key: string, requestId: string): ScriptedResponse => {
    const error = (status: number, code: string, message: string): ScriptedResponse => ({
      status,
      body: envelope(code, message, requestId),
    });
    if (!rec.path.startsWith(`${V1}/`)) return error(404, 'not_found', 'No such route.');
    if (!rec.authorized) return error(401, 'unauthenticated', 'Missing or unknown integration key.');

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
    if (testRoutes && rec.method === 'POST' && rec.path === `${V1}/_test/echo`) {
      const idemKey = rec.headers['idempotency-key'];
      let parsed: unknown = null;
      if (rec.body !== '') {
        try {
          parsed = JSON.parse(rec.body);
        } catch {
          return error(400, 'invalid_request', 'The body is not JSON.');
        }
      }
      const body = { received: parsed, idempotency_key: idemKey ?? null };
      if (idemKey === undefined) return { status: 200, body };
      const hash = createHash('sha256').update(rec.body).digest('hex');
      const storeKey = `${key}\n${idemKey}`;
      const now = Date.now();
      for (const [k, v] of idempotency) {
        if (now - v.at < idempotencyTtlMs) break; // oldest first: the rest are newer
        idempotency.delete(k);
      }
      const stored = idempotency.get(storeKey);
      if (stored) {
        if (stored.hash !== hash) return error(409, 'idempotency_key_reused', 'This Idempotency-Key was used for a different request.');
        return { status: stored.status, body: stored.body, headers: { 'idempotent-replayed': 'true' } };
      }
      idempotency.set(storeKey, { hash, status: 200, body, at: now });
      while (idempotency.size > maxIdempotencyKeys) idempotency.delete(idempotency.keys().next().value as string);
      return { status: 200, body };
    }
    return error(404, 'not_found', 'No such route.');
  };

  const takeScripted = (rec: RecordedRequest): ScriptedResponse | undefined => {
    const index = queue.findIndex(
      (s) => (s.method === undefined || s.method.toUpperCase() === rec.method) && (s.path === undefined || s.path === rec.path),
    );
    if (index === -1) return undefined;
    // The key is checked first, as the real API does, unless the response opts out.
    if (!rec.authorized && !queue[index]!.skipAuth) return undefined;
    return queue.splice(index, 1)[0];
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
    const rec: RecordedRequest = {
      method: (req.method ?? 'GET').toUpperCase(),
      path,
      query: Object.fromEntries(url.searchParams),
      headers,
      authorized: key !== '' && apiKeys.has(key),
      body: tooLarge ? '' : body,
    };
    requests.push(rec);
    if (requests.length > maxRecorded) requests.splice(0, requests.length - maxRecorded);
    counter += 1;
    const requestId = `req_fake_${String(counter).padStart(6, '0')}`;
    const fail = (status: number, code: string, message: string): void =>
      send(res, requestId, { status, body: envelope(code, message, requestId) });
    if (outside) return fail(404, 'not_found', 'No such route.');
    if (tooLarge) return fail(413, 'invalid_request', `The body is larger than ${maxBodyBytes} bytes.`);
    // A scripted response carries exactly the headers scripted; routed answers get an X-Request-Id.
    const scripted = takeScripted(rec);
    if (scripted) send(res, null, scripted);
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
  handler.enqueue = (...responses) => {
    queue.push(...responses);
  };
  handler.enqueueError = (code, opts = {}) => {
    const status = opts.status ?? (isKnownErrorCode(code) ? ERROR_CODES[code].status : 500);
    const requestId = opts.requestId ?? `req_fake_scripted_${queue.length + 1}`;
    const headers: Record<string, string> = { 'x-request-id': requestId };
    if (opts.retryAfter !== undefined) headers['retry-after'] = String(opts.retryAfter);
    queue.push({
      status,
      headers,
      body: envelope(code, opts.message ?? `Simulated ${code}.`, requestId, opts.details),
      ...(opts.delayMs === undefined ? {} : { delayMs: opts.delayMs }),
      ...(opts.method === undefined ? {} : { method: opts.method }),
      ...(opts.path === undefined ? {} : { path: opts.path }),
    });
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
    reset: handler.reset,
    close: async () => {
      handler.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
