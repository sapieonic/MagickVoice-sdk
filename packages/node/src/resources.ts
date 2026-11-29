import { MagickVoiceConfigError } from './errors.js';
import { hasStringId, isObject, unexpectedBody, withMeta, withRequestId } from './internal.js';
import type { PagePromise } from './pagination.js';
import type {
  Connection,
  ListConnectionsParams,
  ListMessagesParams,
  ListTemplatesParams,
  Message,
  RequestOptions,
  SendMessageParams,
  SentMessage,
  Template,
  WithRequestId,
} from './types.js';

const V1 = '/integrations/v1';

/** The client calls a resource needs (`MagickVoice` provides them). */
export interface Requester {
  _request<T>(
    req: { method: 'GET' | 'POST'; path: string; body?: unknown },
    options?: RequestOptions,
  ): Promise<{
    data: T;
    status: number;
    headers: Headers;
    requestId: string | null;
    idempotencyKey: string | null;
    idempotentReplayed: boolean;
  }>;
  _list<T>(path: string, query?: Record<string, string | number | boolean | null | undefined>, options?: RequestOptions): PagePromise<T>;
}

/** `mv.connections`: the account's messaging connections (sending numbers). Scope `messaging.read`. */
export interface ConnectionsResource {
  /** `GET /connections`, newest first. `await` it for the first page, or `for await` every connection. */
  list(params?: ListConnectionsParams, options?: RequestOptions): PagePromise<Connection>;
  /** `GET /connections/{id}`. Another account's id is `NotFoundError`. */
  get(id: string, options?: RequestOptions): Promise<WithRequestId<Connection>>;
}

/** `mv.templates`: the account's WhatsApp templates, with their parameters. Scope `messaging.read`. */
export interface TemplatesResource {
  /** `GET /templates`, newest first; filter by `language` and `status`. */
  list(params?: ListTemplatesParams, options?: RequestOptions): PagePromise<Template>;
  /** `GET /templates/{id}`. */
  get(id: string, options?: RequestOptions): Promise<WithRequestId<Template>>;
}

/** `mv.messages`: send a message and follow its status. */
export interface MessagesResource {
  /**
   * `POST /messages` (scope `messaging.send`): a template or free text to one E.164 number.
   * Resolves when the API accepted it (201, status `queued`); follow it with `retrieve`.
   *
   * Sent with an `Idempotency-Key`: `options.idempotencyKey` when given, else a generated UUID.
   * Every retry of the call resends the same key, so the API never sends or charges twice. Pass
   * your own key (for example your record's id) whenever the call itself may be repeated, by a
   * job retry or after a crash: a generated key protects only the retries inside this one call.
   */
  send(body: SendMessageParams, options?: RequestOptions): Promise<SentMessage>;
  /** `GET /messages/{id}`: the message and its current status. */
  retrieve(id: string, options?: RequestOptions): Promise<WithRequestId<Message>>;
  /** `GET /messages`, newest first; filter by `connection_id`, `status` and `to`. */
  list(params?: ListMessagesParams, options?: RequestOptions): PagePromise<Message>;
}

function idPath(collection: string, id: string, method: string): string {
  if (typeof id !== 'string' || id === '') {
    throw new MagickVoiceConfigError(`${method}(id): id must be a non-empty string.`);
  }
  // encodeURIComponent leaves dots alone, and the URL parser collapses a "." or ".." segment
  // (encoded or not), so these would reach another route (the list, or the v1 root).
  if (id === '.' || id === '..') {
    throw new MagickVoiceConfigError(`${method}(id): id must not be "." or "..".`);
  }
  return `${V1}/${collection}/${encodeURIComponent(id)}`;
}

function listParams(params: unknown, method: string): Record<string, string | number | boolean | null | undefined> {
  if (params === undefined) return {};
  if (!isObject(params)) throw new MagickVoiceConfigError(`${method}(params): params must be an object.`);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new MagickVoiceConfigError(`${method}(params): ${name} must be a string, number or boolean.`);
    }
  }
  // A copy: the pager is lazy, so a later change to the caller's object must not reach its requests.
  return { ...params } as Record<string, string | number | boolean | null | undefined>;
}

async function getOne<T extends object>(
  client: Requester,
  path: string,
  what: string,
  options?: RequestOptions,
): Promise<WithRequestId<T>> {
  const res = await client._request<unknown>({ method: 'GET', path }, options);
  if (!hasStringId(res.data)) throw unexpectedBody(res, what);
  return withRequestId(res.data as T, res.requestId);
}

export class Connections implements ConnectionsResource {
  readonly #client: Requester;

  constructor(client: Requester) {
    this.#client = client;
  }

  list(params?: ListConnectionsParams, options?: RequestOptions): PagePromise<Connection> {
    return this.#client._list<Connection>(`${V1}/connections`, listParams(params, 'connections.list'), options);
  }

  async get(id: string, options?: RequestOptions): Promise<WithRequestId<Connection>> {
    return getOne<Connection>(this.#client, idPath('connections', id, 'connections.get'), 'a Connection', options);
  }
}

export class Templates implements TemplatesResource {
  readonly #client: Requester;

  constructor(client: Requester) {
    this.#client = client;
  }

  list(params?: ListTemplatesParams, options?: RequestOptions): PagePromise<Template> {
    return this.#client._list<Template>(`${V1}/templates`, listParams(params, 'templates.list'), options);
  }

  async get(id: string, options?: RequestOptions): Promise<WithRequestId<Template>> {
    return getOne<Template>(this.#client, idPath('templates', id, 'templates.get'), 'a Template', options);
  }
}

export class Messages implements MessagesResource {
  readonly #client: Requester;

  constructor(client: Requester) {
    this.#client = client;
  }

  async send(body: SendMessageParams, options: RequestOptions = {}): Promise<SentMessage> {
    if (!isObject(body)) throw new MagickVoiceConfigError('messages.send(body): body must be an object.');
    // The request sends the caller's key, or generates one for the POST, the same on every retry.
    const res = await this.#client._request<unknown>({ method: 'POST', path: `${V1}/messages`, body }, options);
    if (!hasStringId(res.data)) throw unexpectedBody(res, 'a Message');
    return withMeta(res.data as Message, {
      requestId: res.requestId,
      idempotentReplayed: res.idempotentReplayed,
      idempotencyKey: res.idempotencyKey!,
    });
  }

  async retrieve(id: string, options?: RequestOptions): Promise<WithRequestId<Message>> {
    return getOne<Message>(this.#client, idPath('messages', id, 'messages.retrieve'), 'a Message', options);
  }

  list(params?: ListMessagesParams, options?: RequestOptions): PagePromise<Message> {
    return this.#client._list<Message>(`${V1}/messages`, listParams(params, 'messages.list'), options);
  }
}
