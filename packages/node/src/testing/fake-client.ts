import { randomUUID } from 'node:crypto';
import { MagickVoice, MagickVoiceConfigError, MagickVoiceError, Page, PagePromise, errorForCode } from '@magickvoice/sdk';
import type {
  AnyErrorCode,
  Connection,
  ConnectionsResource,
  ErrorForCodeInit,
  ListConnectionsParams,
  ListMessagesParams,
  ListResponse,
  ListTemplatesParams,
  MagickVoiceClient,
  Me,
  Message,
  MessagesResource,
  RequestOptions,
  Scope,
  SendMessageParams,
  SentMessage,
  Template,
  TemplatesResource,
  WithRequestId,
} from '@magickvoice/sdk';
import { FakeMessaging } from './messaging.js';
import type { FakeMessagingOptions, FakeOutcome, FakeRefusal } from './messaging.js';
import { FakeIdempotencyStore, IDEMPOTENCY_KEY, IDEMPOTENCY_KEY_REUSED_MESSAGE, apiKeyHash, requestHash, sendKeyFor } from './idempotency.js';
import { FAKE_API_KEY, FAKE_IDENTITY, SEND_RETRY_AFTER_SECONDS } from './server.js';

/** The public methods of the client, by name. */
export type FakeMethod =
  | 'me'
  | 'connections.list'
  | 'connections.get'
  | 'templates.list'
  | 'templates.get'
  | 'messages.send'
  | 'messages.retrieve'
  | 'messages.list';

/** One call, as `FakeMagickVoice.calls` records it. A list records one call per page fetched. */
export interface FakeCall {
  method: FakeMethod;
  options: RequestOptions | undefined;
  /** `get` / `retrieve`: the id asked for. */
  id?: string;
  /** A list: the filters, plus `cursor` for a page after the first. */
  params?: Record<string, unknown>;
  /** `messages.send`: the body (a copy). */
  body?: unknown;
  /** `messages.send`: the `Idempotency-Key` used (yours, or the generated one). */
  idempotencyKey?: string;
}

export interface FakeMagickVoiceOptions {
  /** What `me()` answers, and the scopes the messaging methods check. Default `FAKE_IDENTITY`. */
  identity?: Me;
  /** When given, checked with the real client's key rules (so a bad key fails here too). */
  apiKey?: string;
  /** The messaging state (default `FAKE_CONNECTIONS`, `FAKE_TEMPLATES`, no messages). */
  messaging?: FakeMessagingOptions;
  /** The clock for message timestamps and the idempotency window. Default `() => new Date()`. */
  now?: () => Date;
  /** How long a send's answer is replayed under its key. Default 24 hours, as the API does. */
  idempotencyTtlMs?: number;
}

/** `failNext`'s options: the error's fields, and optionally the one method it is for. */
export interface FailNextInit extends ErrorForCodeInit {
  /** Only the next call of this method fails (default: the next call of any method). */
  method?: FakeMethod;
}

/** What a send's key replays: the messaging outcome, or a scripted error (`failNext`). */
type SendAnswer = { outcome: FakeOutcome<Message> } | { error: MagickVoiceError };
type QueuedError = { error: MagickVoiceError } | { code: AnyErrorCode; init: ErrorForCodeInit; requestId: string };

/**
 * An in-memory stand-in for `MagickVoice`: the same public methods, no network. It does not
 * retry: a queued error is what the real client would throw after its retries. Its messaging
 * methods answer from `messaging` (a `FakeMessaging`) under the API's rules, `Idempotency-Key`
 * included: the same key and body again is the first answer with `idempotentReplayed: true`; the
 * same key with another body is `ConflictError` `idempotency_key_reused`.
 */
export class FakeMagickVoice implements MagickVoiceClient {
  identity: Me;
  /** Every call, in order. */
  readonly calls: FakeCall[] = [];
  /** Connections, templates, messages and credits: script them here. */
  readonly messaging: FakeMessaging;
  readonly connections: ConnectionsResource;
  readonly templates: TemplatesResource;
  readonly messages: MessagesResource;
  readonly #errors: (QueuedError & { method: FakeMethod | undefined })[] = [];
  readonly #now: () => Date;
  readonly #keyHash: string;
  readonly #sends: FakeIdempotencyStore<SendAnswer>;
  #counter = 0;

  constructor(options: FakeMagickVoiceOptions = {}) {
    if (options.apiKey !== undefined) new MagickVoice(options.apiKey);
    this.identity = structuredClone(options.identity ?? (FAKE_IDENTITY as Me));
    this.#now = options.now ?? (() => new Date());
    // Per API key, as the API's store: the key given, else the fake server's default key.
    this.#keyHash = apiKeyHash(options.apiKey ?? FAKE_API_KEY);
    this.#sends = new FakeIdempotencyStore<SendAnswer>({
      clock: () => this.#now().getTime(),
      ...(options.idempotencyTtlMs === undefined ? {} : { ttlMs: options.idempotencyTtlMs }),
    });
    this.messaging = new FakeMessaging({ ...(options.now ? { now: options.now } : {}), ...options.messaging });
    const m = this.messaging;
    this.connections = {
      list: (params?: ListConnectionsParams, opts?: RequestOptions) =>
        this.#list('connections.list', params, opts, (q) => m.listConnections(q)),
      get: async (id: string, opts?: RequestOptions) =>
        this.#one('connections.get', id, opts, () => m.getConnection(id)) as Promise<WithRequestId<Connection>>,
    };
    this.templates = {
      list: (params?: ListTemplatesParams, opts?: RequestOptions) =>
        this.#list('templates.list', params, opts, (q) => m.listTemplates(q)),
      get: async (id: string, opts?: RequestOptions) =>
        this.#one('templates.get', id, opts, () => m.getTemplate(id)) as Promise<WithRequestId<Template>>,
    };
    this.messages = {
      send: (body: SendMessageParams, opts?: RequestOptions) => this.#send(body, opts),
      retrieve: async (id: string, opts?: RequestOptions) =>
        this.#one('messages.retrieve', id, opts, () => m.retrieveMessage(id)) as Promise<WithRequestId<Message>>,
      list: (params?: ListMessagesParams, opts?: RequestOptions) =>
        this.#list('messages.list', params, opts, (q) => m.listMessages(q)),
    };
  }

  async me(options?: RequestOptions): Promise<WithRequestId<Me>> {
    this.#begin({ method: 'me', options });
    const data = structuredClone(this.identity);
    Object.defineProperty(data, 'requestId', { value: this.#nextRequestId(), enumerable: false });
    return data as WithRequestId<Me>;
  }

  /**
   * Makes the next call throw: pass an error, or a code (built exactly as the real client
   * would, e.g. `failNext('rate_limited', { retryAfter: 3 })`). With `method`, only the next call
   * of that method (`failNext('validation_failed', { method: 'messages.send', details: { reason:
   * 'rejected_by_provider' } })`). Calls queue up.
   */
  failNext(error: MagickVoiceError | AnyErrorCode, init: FailNextInit = {}): this {
    const { method, ...rest } = init;
    // A code is built when it is thrown, so a send's `rate_limited` can take the API's default
    // Retry-After (30) when none is given.
    this.#errors.push(
      error instanceof MagickVoiceError
        ? { error, method }
        : { code: error, init: rest, requestId: this.#nextRequestId(), method },
    );
    return this;
  }

  setIdentity(identity: Me): this {
    this.identity = structuredClone(identity);
    return this;
  }

  /** Forget calls, queued errors and stored idempotency keys; the messaging state goes back to its start. */
  reset(): this {
    this.calls.length = 0;
    this.#errors.length = 0;
    this.#sends.clear();
    this.messaging.reset();
    return this;
  }

  /** Records the call, then honours an abort and a queued error for it. */
  /**
   * Records the call and honours an abort. Then a queued error for it is thrown, except on a
   * send, which takes its queued error only once it holds its Idempotency-Key claim (`#send`).
   */
  #begin(call: FakeCall): void {
    this.calls.push(call);
    if (call.options?.signal?.aborted) throw call.options.signal.reason;
    if (call.method === 'messages.send') return;
    const error = this.#takeError(call.method);
    if (error !== undefined) throw error;
  }

  /** The next queued error for `method`, built now (a send's `rate_limited` gets Retry-After 30). */
  #takeError(method: FakeMethod): MagickVoiceError | undefined {
    const index = this.#errors.findIndex((e) => e.method === undefined || e.method === method);
    if (index === -1) return undefined;
    const queued = this.#errors.splice(index, 1)[0]!;
    if ('error' in queued) return queued.error;
    const retryAfter =
      queued.init.retryAfter === undefined && queued.code === 'rate_limited' && method === 'messages.send'
        ? SEND_RETRY_AFTER_SECONDS
        : queued.init.retryAfter;
    return errorForCode(queued.code, {
      requestId: queued.requestId,
      ...queued.init,
      ...(retryAfter === undefined ? {} : { retryAfter }),
    });
  }

  #checkScope(scope: Scope): void {
    if (!this.identity.scopes.includes(scope)) {
      throw errorForCode('permission_denied', {
        message: `This integration key does not have the "${scope}" scope.`,
        requestId: this.#nextRequestId(),
        details: { required_scope: scope },
      });
    }
  }

  #refusal(refusal: FakeRefusal): MagickVoiceError {
    return errorForCode(refusal.code, {
      status: refusal.status,
      message: refusal.message,
      requestId: this.#nextRequestId(),
      ...(refusal.details ? { details: structuredClone(refusal.details) } : {}),
    });
  }

  async #one<T extends object>(
    method: FakeMethod,
    id: string,
    options: RequestOptions | undefined,
    answer: () => FakeOutcome<T>,
  ): Promise<WithRequestId<T>> {
    if (typeof id !== 'string' || id === '') throw new MagickVoiceConfigError(`${method}(id): id must be a non-empty string.`);
    this.#begin({ method, options, id });
    this.#checkScope('messaging.read');
    const outcome = answer();
    if (!outcome.ok) throw this.#refusal(outcome);
    return Object.defineProperty(outcome.value, 'requestId', { value: this.#nextRequestId(), enumerable: false }) as WithRequestId<T>;
  }

  #list<T>(
    method: FakeMethod,
    params: object | undefined,
    options: RequestOptions | undefined,
    answer: (query: Record<string, string>) => FakeOutcome<ListResponse<T>>,
  ): PagePromise<T> {
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
      throw new MagickVoiceConfigError(`${method}(params): params must be an object.`);
    }
    const filters = { ...(params as Record<string, unknown> | undefined) };
    for (const [name, value] of Object.entries(filters)) {
      if (value !== undefined && value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
        throw new MagickVoiceConfigError(`${method}(params): ${name} must be a string, number or boolean.`);
      }
    }
    const fetchPage = async (cursor: string | null): Promise<Page<T>> => {
      const asked = cursor === null ? filters : { ...filters, cursor };
      this.#begin({ method, options, params: structuredClone(asked) });
      this.#checkScope('messaging.read');
      // As the query string carries them: strings, without undefined or null.
      const query: Record<string, string> = {};
      for (const [k, v] of Object.entries(asked)) if (v !== undefined && v !== null) query[k] = String(v);
      const outcome = answer(query);
      if (!outcome.ok) throw this.#refusal(outcome);
      return new Page(outcome.value, fetchPage, this.#nextRequestId());
    };
    return new PagePromise(() => fetchPage(null));
  }

  async #send(body: SendMessageParams, options: RequestOptions = {}): Promise<SentMessage> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new MagickVoiceConfigError('messages.send(body): body must be an object.');
    }
    const idempotencyKey = options.idempotencyKey ?? randomUUID();
    if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new MagickVoiceConfigError('options.idempotencyKey must be 1 to 255 printable ASCII characters.');
    }
    // What the API receives: the body as JSON carries it (undefined fields dropped).
    const wire = JSON.parse(JSON.stringify(body)) as unknown;
    this.#begin({ method: 'messages.send', options, body: structuredClone(wire), idempotencyKey });
    this.#checkScope('messaging.send');
    // As the API: the scope and the body shape come before the key, so neither is stored.
    const shape = this.messaging.validateSendBody(wire);
    if (shape !== null) throw this.#refusal(shape);

    const hash = requestHash('POST', '/integrations/v1/messages', JSON.stringify(wire));
    const begun = this.#sends.begin(this.#keyHash, idempotencyKey, hash);
    if (begun.kind === 'reused' || begun.kind === 'in_flight') {
      throw errorForCode(begun.kind === 'reused' ? 'idempotency_key_reused' : 'conflict', {
        ...(begun.kind === 'reused' ? { message: IDEMPOTENCY_KEY_REUSED_MESSAGE } : {}),
        requestId: this.#nextRequestId(),
      });
    }
    let answer: SendAnswer;
    let replayed = begun.kind === 'replay';
    if (begun.kind === 'replay') answer = begun.answer;
    else {
      // As the server fake and the API: a queued error is the endpoint's answer, taken only by a
      // request that holds the claim, and stored under the key unless it releases it.
      const error = this.#takeError('messages.send');
      answer =
        error !== undefined
          ? { error }
          : {
              outcome: this.messaging.send(wire, {
                capabilities: this.identity.capabilities,
                sendKey: sendKeyFor(this.#keyHash, idempotencyKey, hash),
              }),
            };
      const status = 'error' in answer ? answer.error.status : answer.outcome.ok ? 201 : answer.outcome.status;
      this.#sends.finish(begun.claim, status, answer);
    }
    if ('error' in answer) {
      if (!replayed) throw answer.error;
      const e = answer.error;
      throw errorForCode(e.code, {
        ...(e.status === null ? {} : { status: e.status }),
        message: e.message,
        retryAfter: e.retryAfter,
        details: e.details,
        requestId: this.#nextRequestId(),
      });
    }
    const outcome = answer.outcome;
    replayed ||= outcome.ok && outcome.replayed === true;
    if (!outcome.ok) throw this.#refusal(outcome);
    const data = structuredClone(outcome.value);
    for (const [name, value] of Object.entries({ requestId: this.#nextRequestId(), idempotentReplayed: replayed, idempotencyKey })) {
      Object.defineProperty(data, name, { value, enumerable: false });
    }
    return data as SentMessage;
  }

  #nextRequestId(): string {
    this.#counter += 1;
    return `req_fake_${String(this.#counter).padStart(6, '0')}`;
  }
}
