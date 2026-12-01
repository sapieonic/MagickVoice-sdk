import { MagickVoiceConfigError } from './errors.js';
import { hasStringId, isObject, unexpectedBody, withMeta, withRequestId } from './internal.js';
import type { PagePromise } from './pagination.js';
import type {
  Automation,
  AutomationRun,
  Connection,
  ListAutomationsParams,
  ListEventsParams,
  MagickVoiceEvent,
  RunAutomationParams,
  StartedAutomationRun,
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
  _list<T>(
    path: string,
    query?: Record<string, string | number | boolean | null | undefined>,
    options?: RequestOptions,
    list?: { cursorParam?: string },
  ): PagePromise<T>;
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
   * Resolves when the API accepted it (201, status `queued`); follow it with `get`.
   *
   * Sent with an `Idempotency-Key`: `options.idempotencyKey` when given, else a generated UUID.
   * Every retry of the call resends the same key, so the API never sends or charges twice. Pass
   * your own key (for example your record's id) whenever the call itself may be repeated, by a
   * job retry or after a crash: a generated key protects only the retries inside this one call.
   */
  send(body: SendMessageParams, options?: RequestOptions): Promise<SentMessage>;
  /** `GET /messages/{id}`: the message and its current status. */
  get(id: string, options?: RequestOptions): Promise<WithRequestId<Message>>;
  /** `GET /messages`, newest first; filter by `connection_id`, `status` and `to`. */
  list(params?: ListMessagesParams, options?: RequestOptions): PagePromise<Message>;
}

/**
 * `mv.automations`: the key account's automations that start on the generic `external.event`
 * trigger. `list` and `get` need the scope `automations.read`, `run` the scope
 * `automations.trigger`.
 */
export interface AutomationsResource {
  /**
   * `GET /automations`, newest first by creation (an automation edited while you page keeps its
   * place). `await` it for the first page, or `for await` every automation.
   */
  list(params?: ListAutomationsParams, options?: RequestOptions): PagePromise<Automation>;
  /** `GET /automations/{id}`. Another account's id is `NotFoundError`. */
  get(id: string, options?: RequestOptions): Promise<WithRequestId<Automation>>;
  /**
   * `POST /automations/{id}/runs`: starts the automation for one event. Resolves when the API
   * accepted it (202): status `queued`, or already `cancelled` with `error.code`
   * `event_not_accepted` (the automation does not listen for this `event_name`) or
   * `conditions_not_met` (its conditions did not match) when the run does nothing. Follow a queued
   * run with `automationRuns.get`, or the signed `automation_run.finished` event.
   *
   * Sent with an `Idempotency-Key` (`options.idempotencyKey`, else a generated UUID), the same on
   * every retry: the same key and body again answer the original run (`idempotentReplayed`), never
   * a second one. Pass your own key (your record's id) whenever the call itself may be repeated.
   * A run of an automation that is not `active` is `ValidationError` (422 `validation_failed`).
   */
  run(id: string, body: RunAutomationParams, options?: RequestOptions): Promise<StartedAutomationRun>;
}

/** `mv.automationRuns`: one run and its status now. Scope `automations.read`. */
export interface AutomationRunsResource {
  /** `GET /automation-runs/{id}`. */
  get(id: string, options?: RequestOptions): Promise<WithRequestId<AutomationRun>>;
}

/**
 * `mv.events`: the account's events (`message.*` for messages this integration sent,
 * `automation_run.finished`), oldest first. Scope `events.read`.
 */
export interface EventsResource {
  /**
   * `GET /events?after=&limit=`: the events after the cursor `after` (from the start of what the
   * API keeps when absent). `for await` walks them to the newest; to poll, walk `.pages()` and keep
   * the last page's `nextCursor`, then pass it as `after` next time.
   */
  list(params?: ListEventsParams, options?: RequestOptions): PagePromise<MagickVoiceEvent>;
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

/**
 * An idempotent POST: the caller's `Idempotency-Key`, or one the request generates, the same on
 * every retry. Resolves to the created resource with its request id, replay flag and key.
 */
async function postIdempotent<T extends object>(
  client: Requester,
  path: string,
  body: unknown,
  what: string,
  options: RequestOptions,
): Promise<WithRequestId<T> & { readonly idempotentReplayed: boolean; readonly idempotencyKey: string }> {
  const res = await client._request<unknown>({ method: 'POST', path, body }, options);
  if (!hasStringId(res.data)) throw unexpectedBody(res, what);
  return withMeta(res.data as T, {
    requestId: res.requestId,
    idempotentReplayed: res.idempotentReplayed,
    idempotencyKey: res.idempotencyKey!,
  });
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

/** The run's path: the automation's id, checked as every id is. */
function runsPath(id: string): string {
  return `${idPath('automations', id, 'automations.run')}/runs`;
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
    return postIdempotent<Message>(this.#client, `${V1}/messages`, body, 'a Message', options);
  }

  async get(id: string, options?: RequestOptions): Promise<WithRequestId<Message>> {
    return getOne<Message>(this.#client, idPath('messages', id, 'messages.get'), 'a Message', options);
  }

  list(params?: ListMessagesParams, options?: RequestOptions): PagePromise<Message> {
    return this.#client._list<Message>(`${V1}/messages`, listParams(params, 'messages.list'), options);
  }
}

export class Automations implements AutomationsResource {
  readonly #client: Requester;

  constructor(client: Requester) {
    this.#client = client;
  }

  list(params?: ListAutomationsParams, options?: RequestOptions): PagePromise<Automation> {
    return this.#client._list<Automation>(`${V1}/automations`, listParams(params, 'automations.list'), options);
  }

  async get(id: string, options?: RequestOptions): Promise<WithRequestId<Automation>> {
    return getOne<Automation>(this.#client, idPath('automations', id, 'automations.get'), 'an Automation', options);
  }

  async run(id: string, body: RunAutomationParams, options: RequestOptions = {}): Promise<StartedAutomationRun> {
    const path = runsPath(id);
    if (!isObject(body)) throw new MagickVoiceConfigError('automations.run(id, body): body must be an object.');
    return postIdempotent<AutomationRun>(this.#client, path, body, 'an AutomationRun', options);
  }
}

export class AutomationRuns implements AutomationRunsResource {
  readonly #client: Requester;

  constructor(client: Requester) {
    this.#client = client;
  }

  async get(id: string, options?: RequestOptions): Promise<WithRequestId<AutomationRun>> {
    return getOne<AutomationRun>(this.#client, idPath('automation-runs', id, 'automationRuns.get'), 'an AutomationRun', options);
  }
}

export class Events implements EventsResource {
  readonly #client: Requester;

  constructor(client: Requester) {
    this.#client = client;
  }

  list(params?: ListEventsParams, options?: RequestOptions): PagePromise<MagickVoiceEvent> {
    return this.#client._list<MagickVoiceEvent>(`${V1}/events`, listParams(params, 'events.list'), options, {
      cursorParam: 'after',
    });
  }
}
