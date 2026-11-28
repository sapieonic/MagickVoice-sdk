import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ERROR_CODES, isKnownErrorCode } from '@magickvoice/sdk';
import type { AnyErrorCode, Me } from '@magickvoice/sdk';

/** The key the fake accepts unless told otherwise. Not a real key. */
export const FAKE_API_KEY = 'mvk_live_0123456789abcdef0123456789abcdef01234567';

/** The identity the fake answers `/me` with unless told otherwise (`key.prefix` follows the key used). */
export const FAKE_IDENTITY: Readonly<Me> = Object.freeze({
  integration: { id: 'int_fake_0001', name: 'Fake integration' },
  key: { id: 'key_fake_0001', prefix: FAKE_API_KEY.slice(0, 15) },
  scopes: ['messaging.send', 'messaging.read'],
  account: { id: 'acc_fake_0001', name: 'Fake account' },
  tenant: { id: 'ten_fake_0001', name: 'Fake tenant' },
  capabilities: { integrations: true, whatsapp: true },
}) as Me;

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
  /** Lower-case header names. */
  headers: Record<string, string>;
  body: string;
}

export interface FakeServerOptions {
  /** Bearer keys the fake accepts. Default `[FAKE_API_KEY]`. */
  apiKeys?: string[];
  /** `/me` answer: fixed, or per key. Default `FAKE_IDENTITY` with the key's prefix. */
  identity?: Me | ((apiKey: string) => Me);
  /** A prefix the host mounts the handler under (stripped before routing), e.g. `/magickvoice`. */
  basePath?: string;
  /**
   * Serve the test-only routes `GET /integrations/v1/_test/items` (a cursor list) and
   * `POST /integrations/v1/_test/echo` (idempotent echo). Default true.
   */
  testRoutes?: boolean;
  /** Items the test list serves. Default seven `{ id: 'item_1' }` ... `{ id: 'item_7' }`. */
  items?: unknown[];
}

/** A `node:http` request handler with controls; mount it in any server. */
export interface FakeHandler {
  (req: IncomingMessage, res: ServerResponse): void;
  /** Every request received, in order. */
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
  /** Base URL to pass as `baseUrl`, e.g. `http://127.0.0.1:53211`. */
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
  let identity = options.identity ?? ((key: string): Me => ({ ...FAKE_IDENTITY, key: { ...FAKE_IDENTITY.key, prefix: key.slice(0, 15) } }));
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const testRoutes = options.testRoutes ?? true;
  const items = options.items ?? Array.from({ length: 7 }, (_, i) => ({ id: `item_${i + 1}` }));
  const queue: ScriptedResponse[] = [];
  const requests: RecordedRequest[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const idempotency = new Map<string, { hash: string; status: number; body: unknown }>();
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
      res.end(payload);
    };
    if (scripted.delayMs !== undefined && scripted.delayMs > 0) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        answer();
      }, scripted.delayMs);
      timers.add(timer);
    } else {
      answer();
    }
  };

  const envelope = (code: string, message: string, requestId: string, details?: Record<string, unknown>): unknown => ({
    error: { code, message, request_id: requestId, ...(details ? { details } : {}) },
  });

  const route = (rec: RecordedRequest, requestId: string): ScriptedResponse => {
    const error = (status: number, code: string, message: string): ScriptedResponse => ({
      status,
      body: envelope(code, message, requestId),
    });
    if (!rec.path.startsWith(`${V1}/`)) return error(404, 'not_found', 'No such route.');
    const auth = rec.headers.authorization ?? '';
    const key = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    if (!apiKeys.has(key)) return error(401, 'unauthenticated', 'Missing or unknown integration key.');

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
      const stored = idempotency.get(`${key}\n${idemKey}`);
      if (stored) {
        if (stored.hash !== hash) return error(409, 'idempotency_key_reused', 'This Idempotency-Key was used for a different request.');
        return { status: stored.status, body: stored.body, headers: { 'idempotent-replayed': 'true' } };
      }
      idempotency.set(`${key}\n${idemKey}`, { hash, status: 200, body });
      return { status: 200, body };
    }
    return error(404, 'not_found', 'No such route.');
  };

  const takeScripted = (rec: RecordedRequest): ScriptedResponse | undefined => {
    const index = queue.findIndex(
      (s) => (s.method === undefined || s.method.toUpperCase() === rec.method) && (s.path === undefined || s.path === rec.path),
    );
    return index === -1 ? undefined : queue.splice(index, 1)[0];
  };

  const handle = (req: IncomingMessage, res: ServerResponse, body: string): void => {
    const url = new URL(req.url ?? '/', 'http://fake.invalid');
    let path = url.pathname;
    if (basePath !== '' && (path === basePath || path.startsWith(`${basePath}/`))) path = path.slice(basePath.length) || '/';
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
    }
    const rec: RecordedRequest = {
      method: (req.method ?? 'GET').toUpperCase(),
      path,
      query: Object.fromEntries(url.searchParams),
      headers,
      body,
    };
    requests.push(rec);
    counter += 1;
    const requestId = `req_fake_${String(counter).padStart(6, '0')}`;
    // A scripted response carries exactly the headers scripted; routed answers get an X-Request-Id.
    const scripted = takeScripted(rec);
    if (scripted) send(res, null, scripted);
    else send(res, requestId, route(rec, requestId));
  };

  const handler = ((req: IncomingMessage, res: ServerResponse): void => {
    // A host framework may already have read and parsed the body.
    const preParsed = (req as IncomingMessage & { body?: unknown }).body;
    if (preParsed !== undefined) {
      handle(req, res, typeof preParsed === 'string' ? preParsed : JSON.stringify(preParsed));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8')));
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

/** Starts the fake on its own `node:http` server (default `127.0.0.1`, a free port). */
export async function startFakeServer(
  options: FakeServerOptions & { port?: number; host?: string } = {},
): Promise<FakeServer> {
  const handler = createFakeHandler(options);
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
    url: `http://${host}:${port}`,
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
