import { randomUUID } from 'node:crypto';
import { APIConnectionError, APITimeoutError, MagickVoiceConfigError, MagickVoiceError, errorFromResponse } from './errors.js';
import { isObject, parseListResponse, unexpectedBody, unexpectedResponse, withRequestId } from './internal.js';
import { Page, PagePromise, repeatedCursor } from './pagination.js';
import { AutomationRuns, Automations, Connections, Events, Messages, Templates } from './resources.js';
import type {
  AutomationRunsResource,
  AutomationsResource,
  ConnectionsResource,
  EventsResource,
  MessagesResource,
  TemplatesResource,
} from './resources.js';
import { webhooks } from './webhooks.js';
import type { WebhooksResource } from './webhooks.js';
import { abortableSleep, parseRetryAfter, retryDelayMs } from './retry.js';
import type { Me, RequestOptions, WithRequestId } from './types.js';
import { VERSION } from './version.js';

export const DEFAULT_BASE_URL = 'https://appi.magickvoice.com';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;
/** Upper bound on `maxRetries`, to keep a typo from retrying forever. */
export const MAX_MAX_RETRIES = 10;

const LIVE_KEY = /^mvk_live_[0-9a-f]{40}$/;
const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,255}$/;

export interface ClientOptions {
  /** Default `https://appi.magickvoice.com`. */
  baseUrl?: string;
  /** Per-attempt timeout in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** Retries after the first attempt (network errors, timeouts, 409 `conflict`, 429, 5xx). Default 2; 0 = one attempt. */
  maxRetries?: number;
  /** A `fetch` implementation. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** For tests: replaces the wait between retries. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** For tests: the jitter source, a number in [0, 1). Default `Math.random`. */
  random?: () => number;
}

/** What callers depend on; `MagickVoice` and the testing `FakeMagickVoice` both implement it. */
export interface MagickVoiceClient {
  me(options?: RequestOptions): Promise<WithRequestId<Me>>;
  readonly connections: ConnectionsResource;
  readonly templates: TemplatesResource;
  readonly messages: MessagesResource;
  readonly automations: AutomationsResource;
  readonly automationRuns: AutomationRunsResource;
  readonly events: EventsResource;
  /** Verifies a signed delivery; needs no API key (also exported on its own as `webhooks`). */
  readonly webhooks: WebhooksResource;
}

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** How a list pages: the query parameter its cursor goes in. */
export interface ListOptions {
  /** Default `cursor`. */
  cursorParam?: string;
}

export interface RawRequest {
  method: HttpMethod;
  /** Path below the base URL, e.g. `/integrations/v1/me`. */
  path: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  /** JSON-encoded when present. */
  body?: unknown;
}

export interface RawResponse<T> {
  data: T;
  status: number;
  headers: Headers;
  requestId: string | null;
  /** The `Idempotency-Key` the call sent (the caller's, or one generated for a POST), else null. */
  idempotencyKey: string | null;
  /** Whether the response was a stored replay (`Idempotent-Replayed: true`). */
  idempotentReplayed: boolean;
}

/**
 * The MagickVoice Integrations API client.
 *
 * ```ts
 * const mv = new MagickVoice(process.env.MAGICKVOICE_API_KEY);
 * const me = await mv.me();
 * for await (const c of mv.connections.list({ channel: 'whatsapp' })) console.log(c.id);
 * const msg = await mv.messages.send(
 *   { connection_id, to: '+919876543210', template: { name: 'payment_reminder', language: 'en', variables } },
 *   { idempotencyKey: `reminder-${reminder.id}` },
 * );
 * ```
 */
export class MagickVoice implements MagickVoiceClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  /** The account's messaging connections: `list`, `get`. */
  readonly connections: ConnectionsResource;
  /** The account's message templates: `list`, `get`. */
  readonly templates: TemplatesResource;
  /** `send`, `get`, `list`. */
  readonly messages: MessagesResource;
  /** The account's `external.event` automations: `list`, `get`, `run`. */
  readonly automations: AutomationsResource;
  /** An automation run's status: `get`. */
  readonly automationRuns: AutomationRunsResource;
  /** The account's event feed: `list`. */
  readonly events: EventsResource;
  /** `verify` a signed delivery. */
  readonly webhooks: WebhooksResource = webhooks;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #random: () => number;

  /**
   * @param apiKey An integration key, `mvk_live_` + 40 lowercase hex. When undefined, read from
   *   the `MAGICKVOICE_API_KEY` environment variable.
   */
  constructor(apiKey?: string, options: ClientOptions = {}) {
    this.#apiKey = validateApiKey(apiKey ?? process.env.MAGICKVOICE_API_KEY);
    this.baseUrl = validateBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.timeoutMs = validateTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.maxRetries = validateMaxRetries(options.maxRetries ?? DEFAULT_MAX_RETRIES, 'maxRetries');
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new MagickVoiceConfigError('No fetch implementation: use Node 20 or later, or pass options.fetch.');
    }
    this.#fetch = fetchImpl;
    this.#sleep = options.sleep ?? abortableSleep;
    this.#random = options.random ?? Math.random;
    this.connections = new Connections(this);
    this.templates = new Templates(this);
    this.messages = new Messages(this);
    this.automations = new Automations(this);
    this.automationRuns = new AutomationRuns(this);
    this.events = new Events(this);
  }

  /** Who this integration key is: integration, key, scopes, account, tenant and capabilities. */
  async me(options?: RequestOptions): Promise<WithRequestId<Me>> {
    const res = await this._request<unknown>({ method: 'GET', path: '/integrations/v1/me' }, options);
    if (!isMe(res.data)) throw unexpectedBody(res, 'the /me identity');
    return withRequestId(res.data, res.requestId);
  }

  /**
   * Low-level: one call with this client's auth, timeout, retry and idempotency rules. Used by
   * the methods above and by the conformance suite; not part of the stable API.
   */
  async _request<T>(req: RawRequest, options: RequestOptions = {}): Promise<RawResponse<T>> {
    const maxRetries =
      options.maxRetries === undefined ? this.maxRetries : validateMaxRetries(options.maxRetries, 'options.maxRetries');
    const timeoutMs =
      options.timeoutMs === undefined ? this.timeoutMs : validateTimeout(options.timeoutMs, 'options.timeoutMs');
    let idempotencyKey = options.idempotencyKey;
    if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new MagickVoiceConfigError('options.idempotencyKey must be 1 to 255 printable ASCII characters.');
    }
    if (idempotencyKey === undefined && req.method === 'POST') idempotencyKey = randomUUID();

    const url = this.#url(req);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      Accept: 'application/json',
      'User-Agent': `magickvoice-node/${VERSION}`,
    };
    let body: string | undefined;
    if (req.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(req.body);
    }
    // One key per call, the same on every attempt: the server replays instead of acting twice.
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;

    for (let retryIndex = 0; ; retryIndex++) {
      if (options.signal?.aborted) throw options.signal.reason;
      try {
        const res = await this.#attempt<T>(req.method, url, headers, body, timeoutMs, options.signal);
        return {
          ...res,
          idempotencyKey: idempotencyKey ?? null,
          idempotentReplayed: res.headers.get('idempotent-replayed') === 'true',
        };
      } catch (err) {
        if (!(err instanceof MagickVoiceError) || !err.retryable || retryIndex >= maxRetries) throw err;
        const delay = retryDelayMs(retryIndex, err.retryAfter, this.#random);
        if (delay === null) throw err;
        await this.#sleep(delay, options.signal);
      }
    }
  }

  /**
   * Low-level: one page of a v1 list as an auto-paging `PagePromise`; the next page's cursor goes
   * in the query parameter `list.cursorParam` (default `cursor`; the events feed's is `after`).
   * Not part of the stable API.
   */
  _list<T>(
    path: string,
    query: RawRequest['query'] = {},
    options: RequestOptions = {},
    list: ListOptions = {},
  ): PagePromise<T> {
    const cursorParam = list.cursorParam ?? 'cursor';
    const fetchPage = async (cursor: string | null): Promise<Page<T>> => {
      const res = await this._request<unknown>(
        { method: 'GET', path, query: { ...query, ...(cursor === null ? {} : { [cursorParam]: cursor }) } },
        options,
      );
      const body = parseListResponse<T>(res.data);
      if (body === null) throw unexpectedBody(res, 'a list page ({ data: [], next_cursor })');
      if (cursor !== null && body.has_more && body.next_cursor === cursor) throw repeatedCursor(cursor, res.requestId);
      return new Page(body, fetchPage, res.requestId);
    };
    return new PagePromise(() => fetchPage(null));
  }

  async #attempt<T>(
    method: HttpMethod,
    url: string,
    headers: Record<string, string>,
    body: string | undefined,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<Omit<RawResponse<T>, 'idempotencyKey' | 'idempotentReplayed'>> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });

    let response: Response;
    let text: string;
    try {
      // Redirects are not followed: the Authorization header must not travel to another URL.
      response = await this.#fetch(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
      text = await response.text();
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      if (timedOut) throw new APITimeoutError();
      throw new APIConnectionError({ cause: err });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    const requestId = response.headers.get('x-request-id');
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw unexpectedResponse(
        `The MagickVoice API answered with a redirect (HTTP ${response.status}), which the SDK does not follow. Check baseUrl.`,
        response.status,
        requestId,
      );
    }
    if (!response.ok) {
      // A server message or details that echo the key never reach the error (message, details,
      // stack): the key is cut from the raw body before it is parsed.
      throw errorFromResponse({
        status: response.status,
        body: text.split(this.#apiKey).join('[redacted]'),
        requestId,
        retryAfter: parseRetryAfter(response.headers.get('retry-after')),
      });
    }
    let data: T;
    if (text === '') {
      data = undefined as T;
    } else {
      try {
        data = JSON.parse(text) as T;
      } catch {
        throw unexpectedResponse(
          `The MagickVoice API answered HTTP ${response.status} with a body that is not JSON.`,
          response.status,
          requestId,
        );
      }
    }
    return { data, status: response.status, headers: response.headers, requestId };
  }

  #url(req: RawRequest): string {
    const url = new URL(this.baseUrl);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/${req.path.replace(/^\/+/, '')}`;
    for (const [name, value] of Object.entries(req.query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
    }
    return url.toString();
  }

  toString(): string {
    return `MagickVoice { baseUrl: ${this.baseUrl} }`;
  }

  toJSON(): Record<string, unknown> {
    return { baseUrl: this.baseUrl, timeoutMs: this.timeoutMs, maxRetries: this.maxRetries };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `MagickVoice { baseUrl: '${this.baseUrl}', timeoutMs: ${this.timeoutMs}, maxRetries: ${this.maxRetries} }`;
  }
}

function validateApiKey(apiKey: unknown): string {
  if (apiKey === undefined || apiKey === null || apiKey === '') {
    throw new MagickVoiceConfigError(
      'No MagickVoice API key: pass one to new MagickVoice(apiKey) or set MAGICKVOICE_API_KEY.',
    );
  }
  if (typeof apiKey !== 'string') throw new MagickVoiceConfigError('The MagickVoice API key must be a string.');
  if (apiKey.startsWith('mvk_test_')) {
    throw new MagickVoiceConfigError('Test keys (mvk_test_...) are not available yet: use an mvk_live_ key.');
  }
  if (!LIVE_KEY.test(apiKey)) {
    // Never echo the key, not even part of it.
    throw new MagickVoiceConfigError(
      'The MagickVoice API key is malformed: expected mvk_live_ followed by 40 lowercase hex characters.',
    );
  }
  return apiKey;
}

function validateBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new MagickVoiceConfigError('options.baseUrl is not a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new MagickVoiceConfigError('options.baseUrl must be an https URL.');
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    throw new MagickVoiceConfigError(
      'options.baseUrl must use https; http is allowed only for localhost, 127.0.0.0/8 and [::1].',
    );
  }
  if (url.search !== '' || url.hash !== '' || baseUrl.includes('?') || baseUrl.includes('#')) {
    throw new MagickVoiceConfigError('options.baseUrl must not have a query or a fragment.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new MagickVoiceConfigError('options.baseUrl must not carry credentials.');
  }
  return url.toString().replace(/\/+$/, '');
}

function validateTimeout(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new MagickVoiceConfigError(`${name} must be a positive number of milliseconds.`);
  }
  return value;
}

function validateMaxRetries(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_MAX_RETRIES) {
    throw new MagickVoiceConfigError(`${name} must be a whole number from 0 to ${MAX_MAX_RETRIES}.`);
  }
  return value;
}

function isLoopback(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return m !== null && m.slice(1).every((n) => Number(n) <= 255);
}

function isIdName(value: unknown, fields: readonly string[]): boolean {
  return isObject(value) && fields.every((f) => typeof value[f] === 'string');
}

/** The required shape of GET /me (extra fields are allowed: v1 grows additively). */
function isMe(value: unknown): value is Me {
  return (
    isObject(value) &&
    isIdName(value.integration, ['id', 'name']) &&
    isIdName(value.key, ['id', 'prefix']) &&
    isIdName(value.account, ['id', 'name']) &&
    isIdName(value.tenant, ['id', 'name']) &&
    Array.isArray(value.scopes) &&
    value.scopes.every((s) => typeof s === 'string') &&
    isObject(value.capabilities) &&
    Object.values(value.capabilities).every((v) => typeof v === 'boolean')
  );
}
