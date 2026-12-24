import { randomUUID } from 'node:crypto';
import {
  AutomationRuns,
  Automations,
  Connections,
  Events,
  MagickVoice,
  MagickVoiceConfigError,
  MagickVoiceError,
  Messages,
  Page,
  PagePromise,
  Templates,
  errorForCode,
  webhooks,
} from '@magick-comms/sdk';
import type {
  AnyErrorCode,
  AutomationRunsResource,
  AutomationsResource,
  ConnectionsResource,
  EventsResource,
  ErrorForCodeInit,
  ListResponse,
  MagickVoiceClient,
  Me,
  MessagesResource,
  RequestOptions,
  Requester,
  TemplatesResource,
  WebhooksResource,
  WithRequestId,
} from '@magick-comms/sdk';
import { FakeAutomations } from './automations.js';
import type { FakeAutomationsOptions } from './automations.js';
import { FakeEventLog } from './events.js';
import { FakeIdempotencyStore, IDEMPOTENCY_KEY, IDEMPOTENCY_KEY_REUSED_MESSAGE, apiKeyHash, requestHash, sendKeyFor } from './idempotency.js';
import { FakeMessaging } from './messaging.js';
import type { FakeMessagingOptions, FakeOutcome, FakeRefusal } from './messaging.js';
import { FAKE_METHODS, operationNamed, resolveOperation } from './operations.js';
import type { FakeMethod, Operation } from './operations.js';
import { FAKE_API_KEY, FAKE_IDENTITY } from './server.js';

export type { FakeMethod } from './operations.js';

/** One call, as `FakeMagickVoice.calls` records it. A list records one call per page fetched. */
export interface FakeCall {
  method: FakeMethod;
  options: RequestOptions | undefined;
  /** `get`: the id asked for. */
  id?: string;
  /**
   * A list: the filters, plus, for a page after the first, its cursor under the list's own cursor
   * parameter (`cursor`, or `after` for `events.list`).
   */
  params?: Record<string, unknown>;
  /** `messages.send`, `automations.run`: the body, as JSON carries it. */
  body?: unknown;
  /** `messages.send`, `automations.run`: the `Idempotency-Key` used (yours, or the generated one). */
  idempotencyKey?: string;
}

export interface FakeMagickVoiceOptions {
  /** What `me()` answers, and the scopes the messaging methods check. Default `FAKE_IDENTITY`. */
  identity?: Me;
  /** When given, checked with the real client's key rules (so a bad key fails here too). */
  apiKey?: string;
  /** The messaging state (default `FAKE_CONNECTIONS`, `FAKE_TEMPLATES`, no messages); its clock is `now`. */
  messaging?: Omit<FakeMessagingOptions, 'now' | 'events'>;
  /** The automations (default `FAKE_AUTOMATIONS`); its clock is `now`, its events go to `events`. */
  automations?: Omit<FakeAutomationsOptions, 'now' | 'events'>;
  /** The clock for message timestamps and the 24 h idempotency window. Default `() => new Date()`. */
  now?: () => Date;
}

/** `failNext`'s options: the error's fields, and optionally the one method it is for. */
export interface FailNextInit extends ErrorForCodeInit {
  /** Only the next call of this method fails (default: the next call of any method). */
  method?: FakeMethod;
}

type QueuedError = { error: MagickVoiceError } | { code: AnyErrorCode; init: ErrorForCodeInit; requestId: string };

/** What a key replays: the operation's outcome, or a scripted error (`failNext`). */
type StoredAnswer = { outcome: FakeOutcome<unknown> } | { error: MagickVoiceError };

/** What the fake's requester answers, as the real client's `_request` does. */
type FakeResponse<T> = Awaited<ReturnType<Requester['_request']>> & { data: T };

/**
 * An in-memory stand-in for `MagickVoice`: the same public methods, no network. Its resources are
 * the real `Connections`, `Templates` and `Messages` (so the argument checks and the result
 * metadata are the client's own) over a fake requester that answers each request with the fake
 * server's operation table, from `messaging`, under the API's rules: scopes, the body checks,
 * and `Idempotency-Key` with the fake server's store (the same key and body again is the first
 * answer with `idempotentReplayed: true`; the same key with another body is `ConflictError`
 * `idempotency_key_reused`). It does not retry: a queued error is what the real client would
 * throw after its retries.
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
  readonly automations: AutomationsResource;
  readonly automationRuns: AutomationRunsResource;
  readonly events: EventsResource;
  /** The real `webhooks` (it needs no API): verify what `signWebhook` signed. */
  readonly webhooks: WebhooksResource = webhooks;
  /** The event feed `events.list` pages: message moves and finished runs are recorded here. */
  readonly eventLog: FakeEventLog;
  /** Automations and their runs: script them here (`setRunStatus` finishes a run). */
  readonly automationState: FakeAutomations;
  readonly #errors: (QueuedError & { method: FakeMethod | undefined })[] = [];
  readonly #keyHash: string;
  readonly #idempotency: FakeIdempotencyStore<StoredAnswer>;
  #counter = 0;

  constructor(options: FakeMagickVoiceOptions = {}) {
    if (options.apiKey !== undefined) new MagickVoice(options.apiKey);
    this.identity = structuredClone(options.identity ?? (FAKE_IDENTITY as Me));
    const now = options.now ?? (() => new Date());
    this.eventLog = new FakeEventLog({ now, accountId: this.identity.account.id });
    this.messaging = new FakeMessaging({ ...options.messaging, now, events: this.eventLog });
    this.automationState = new FakeAutomations({ ...options.automations, now, events: this.eventLog });
    // Per API key, as the API's store: the key given, else the fake server's default key.
    this.#keyHash = apiKeyHash(options.apiKey ?? FAKE_API_KEY);
    this.#idempotency = new FakeIdempotencyStore<StoredAnswer>({ clock: () => now().getTime() });
    const requester: Requester = {
      _request: <T>(req: { method: 'GET' | 'POST'; path: string; body?: unknown }, opts?: RequestOptions) =>
        this.#request<T>(req.method, req.path, {}, req.body, opts),
      _list: <T>(
        path: string,
        query: Record<string, string | number | boolean | null | undefined> = {},
        opts?: RequestOptions,
        list?: { cursorParam?: string },
      ) => this.#list<T>(path, query, opts, list?.cursorParam ?? 'cursor'),
    };
    this.connections = new Connections(requester);
    this.templates = new Templates(requester);
    this.messages = new Messages(requester);
    this.automations = new Automations(requester);
    this.automationRuns = new AutomationRuns(requester);
    this.events = new Events(requester);
  }

  async me(options?: RequestOptions): Promise<WithRequestId<Me>> {
    const op = operationNamed('me');
    this.#begin({ method: 'me', options });
    this.#checkScope(op);
    this.#takeQueuedError(op);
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
    // A misspelt or renamed method (e.g. 'messages.retrieve') would leave the error queued for ever.
    if (method !== undefined && !FAKE_METHODS.includes(method)) {
      throw new RangeError(`failNext: unknown method ${JSON.stringify(method)}; one of ${FAKE_METHODS.join(', ')}.`);
    }
    // A code is built when it is thrown, so a send's `rate_limited` can take the operation's
    // default Retry-After (30) when none is given.
    this.#errors.push(
      error instanceof MagickVoiceError
        ? { error, method }
        : { code: error, init: rest, requestId: this.#nextRequestId(), method },
    );
    return this;
  }

  setIdentity(identity: Me): this {
    this.identity = structuredClone(identity);
    this.eventLog.accountId = this.identity.account.id;
    return this;
  }

  /** Forget calls, queued errors and stored idempotency keys; the messaging, automations and events go back to their start. */
  reset(): this {
    this.calls.length = 0;
    this.#errors.length = 0;
    this.#idempotency.clear();
    this.messaging.reset();
    this.automationState.reset();
    this.eventLog.reset();
    return this;
  }

  /** Records the call and honours an abort. */
  #begin(call: FakeCall): void {
    this.calls.push(call);
    if (call.options?.signal?.aborted) throw call.options.signal.reason;
  }

  /** As the API: an operation's scope is checked first (403 `permission_denied`). */
  #checkScope(op: Operation): void {
    if (op.scope !== undefined && !this.identity.scopes.includes(op.scope)) {
      throw this.#refusal({
        ok: false,
        status: 403,
        code: 'permission_denied',
        message: `This integration key does not have the "${op.scope}" scope.`,
        details: { required_scope: op.scope },
      });
    }
  }

  /**
   * A non-idempotent operation's queued error, thrown once its scope and body checks passed (as
   * the fake server takes a queued response only then). An idempotent one (a send) takes its
   * queued error only once it holds its claim.
   */
  #takeQueuedError(op: Operation): void {
    if (op.idempotent) return;
    const error = this.#takeError(op);
    if (error !== undefined) throw error;
  }

  /** The next queued error for `op`, built now (a `rate_limited` takes the operation's default Retry-After). */
  #takeError(op: Operation): MagickVoiceError | undefined {
    const index = this.#errors.findIndex((e) => e.method === undefined || e.method === op.name);
    if (index === -1) return undefined;
    const queued = this.#errors.splice(index, 1)[0]!;
    if ('error' in queued) return queued.error;
    const retryAfter =
      queued.init.retryAfter === undefined && queued.code === 'rate_limited' ? op.defaultRetryAfter : queued.init.retryAfter;
    return errorForCode(queued.code, {
      requestId: queued.requestId,
      ...queued.init,
      ...(retryAfter === undefined ? {} : { retryAfter }),
    });
  }

  #refusal(refusal: FakeRefusal): MagickVoiceError {
    return errorForCode(refusal.code, {
      status: refusal.status,
      message: refusal.message,
      requestId: this.#nextRequestId(),
      ...(refusal.details ? { details: structuredClone(refusal.details) } : {}),
    });
  }

  /** The fake's `_list`: each page is one request, recorded as one call. */
  #list<T>(path: string, query: Record<string, unknown>, options: RequestOptions | undefined, cursorParam: string): PagePromise<T> {
    const fetchPage = async (cursor: string | null): Promise<Page<T>> => {
      const params = cursor === null ? { ...query } : { ...query, [cursorParam]: cursor };
      const res = await this.#request<ListResponse<T>>('GET', path, params, undefined, options);
      return new Page(res.data, fetchPage, res.requestId);
    };
    return new PagePromise(() => fetchPage(null));
  }

  /**
   * The fake's `_request`: the operation for `method` and `path`, its scope and body checks, the
   * Idempotency-Key rules for an idempotent one, and its answer, as the fake server applies them
   * (the API's order).
   */
  async #request<T>(
    method: 'GET' | 'POST',
    path: string,
    params: Record<string, unknown>,
    body: unknown,
    options: RequestOptions | undefined,
  ): Promise<FakeResponse<T>> {
    const resolved = resolveOperation(method, path, false);
    if (resolved === null) throw new Error(`FakeMagickVoice serves no ${method} ${path}.`);
    const { op, id } = resolved;
    if (options?.idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(options.idempotencyKey)) {
      throw new MagickVoiceConfigError('options.idempotencyKey must be 1 to 255 printable ASCII characters.');
    }
    const idempotencyKey = options?.idempotencyKey ?? (method === 'POST' ? randomUUID() : undefined);
    // What the API receives: the body as JSON carries it (undefined fields dropped).
    const wire = body === undefined ? undefined : (JSON.parse(JSON.stringify(body)) as unknown);
    this.#begin(
      {
        method: op.name as FakeMethod,
        options,
        ...(id === undefined ? {} : { id }),
        ...(method === 'GET' && id === undefined ? { params: structuredClone(params) } : {}),
        ...(method === 'POST' ? { body: wire, idempotencyKey: idempotencyKey! } : {}),
      },
    );
    // As the API and the fake server: the scope, then the body's schema (before the key, so a
    // refusal is not stored), and only then a queued error, which stays queued on a refusal.
    this.#checkScope(op);
    const problem = op.checkBody?.(wire);
    if (problem) throw this.#refusal(problem);
    this.#takeQueuedError(op);

    // As the query string carries them: strings, without undefined or null.
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) query[k] = String(v);
    let sendKey = (): string => {
      throw new Error('sendKey is set by the Idempotency-Key step');
    };
    const answer = (): FakeOutcome<unknown> =>
      op.handle({
        messaging: this.messaging,
        automations: this.automationState,
        events: this.eventLog,
        identity: this.identity,
        id,
        query,
        body: wire,
        idempotencyKey,
        sendKey,
        items: [],
      });

    let stored: StoredAnswer;
    let replayed = false;
    if (!op.idempotent) {
      stored = { outcome: answer() };
    } else {
      const hash = requestHash(method, path, JSON.stringify(wire) ?? '');
      const begun = this.#idempotency.begin(this.#keyHash, idempotencyKey!, hash);
      if (begun.kind === 'reused' || begun.kind === 'in_flight') {
        throw errorForCode(begun.kind === 'reused' ? 'idempotency_key_reused' : 'conflict', {
          ...(begun.kind === 'reused' ? { message: IDEMPOTENCY_KEY_REUSED_MESSAGE } : {}),
          requestId: this.#nextRequestId(),
        });
      }
      if (begun.kind === 'replay') {
        stored = begun.answer;
        replayed = true;
      } else {
        // As the server fake and the API: a queued error is the endpoint's answer, taken only by
        // a request that holds the claim, and stored under the key unless it releases it.
        sendKey = () => sendKeyFor(this.#keyHash, idempotencyKey!, hash);
        const error = this.#takeError(op);
        stored = error !== undefined ? { error } : { outcome: answer() };
        const status = 'error' in stored ? stored.error.status : stored.outcome.ok ? op.successStatus : stored.outcome.status;
        this.#idempotency.finish(begun.claim, status, stored);
      }
    }

    if ('error' in stored) {
      if (!replayed) throw stored.error;
      const e = stored.error;
      throw errorForCode(e.code, {
        ...(e.status === null ? {} : { status: e.status }),
        message: e.message,
        retryAfter: e.retryAfter,
        details: e.details,
        requestId: this.#nextRequestId(),
      });
    }
    const outcome = stored.outcome;
    if (!outcome.ok) throw this.#refusal(outcome);
    return {
      data: structuredClone(outcome.value) as T,
      status: op.successStatus,
      headers: new Headers(),
      requestId: this.#nextRequestId(),
      idempotencyKey: idempotencyKey ?? null,
      idempotentReplayed: replayed || outcome.replayed === true,
    };
  }

  #nextRequestId(): string {
    this.#counter += 1;
    return `req_fake_${String(this.#counter).padStart(6, '0')}`;
  }
}
