import type {
  Connection,
  ErrorCode,
  ListResponse,
  Message,
  MessageFailure,
  MessageFailureCode,
  MessageStatus,
  SendMessageValidationReason,
  Template,
} from '@magickvoice/sdk';

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * The connections the fake starts with (and returns to on `reset()`). Deeply frozen. Ids are UUIDs,
 * as the API's `connection_id` must be.
 *
 * - `...0001` `whatsapp`, active: sends templates;
 * - `...0002` `whatsapp_personal`, active: sends free text;
 * - `...0003` `whatsapp`, inactive: every send is 422 `connection_inactive`.
 */
export const FAKE_CONNECTIONS: readonly Connection[] = deepFreeze([
  {
    id: 'c0000000-0000-4000-8000-000000000001',
    channel: 'whatsapp',
    name: 'Fake WhatsApp Business',
    status: 'active',
    phone_number: '+919800000001',
    created_at: '2026-01-01T00:00:01.000Z',
    updated_at: '2026-01-01T00:00:01.000Z',
  },
  {
    id: 'c0000000-0000-4000-8000-000000000002',
    channel: 'whatsapp_personal',
    name: 'Fake personal WhatsApp',
    status: 'active',
    phone_number: '+919800000002',
    created_at: '2026-01-01T00:00:02.000Z',
    updated_at: '2026-01-01T00:00:02.000Z',
  },
  {
    id: 'c0000000-0000-4000-8000-000000000003',
    channel: 'whatsapp',
    name: 'Fake inactive number',
    status: 'inactive',
    phone_number: null,
    created_at: '2026-01-01T00:00:03.000Z',
    updated_at: '2026-01-01T00:00:03.000Z',
  },
]);

/**
 * The templates the fake starts with (all `whatsapp`, language `en`). Deeply frozen.
 *
 * - `payment_reminder`, approved: `variables` `customer_name`, `amount` (body) and `button.0.1`
 *   (a url button);
 * - `welcome`, approved, no parameters;
 * - `order_update`, approved, an image header: needs `components` (`variables` is 422
 *   `components_required`), plus body `1`;
 * - `festive_offer`, pending: 422 `template_not_approved`.
 */
export const FAKE_TEMPLATES: readonly Template[] = deepFreeze([
  {
    id: '7e000000-0000-4000-8000-000000000001',
    channel: 'whatsapp',
    name: 'payment_reminder',
    language: 'en',
    category: 'utility',
    status: 'approved',
    header_format: null,
    requires_media_header: false,
    parameters: [
      { component: 'body', type: 'text', position: null, name: 'customer_name', example: 'Asha', variable: 'customer_name', button_index: null, button_sub_type: null },
      { component: 'body', type: 'text', position: null, name: 'amount', example: '1,250', variable: 'amount', button_index: null, button_sub_type: null },
      { component: 'button', type: 'text', position: 1, name: null, example: 'inv-123', variable: 'button.0.1', button_index: 0, button_sub_type: 'url' },
    ],
    created_at: '2026-01-01T00:00:01.000Z',
    updated_at: '2026-01-01T00:00:01.000Z',
  },
  {
    id: '7e000000-0000-4000-8000-000000000002',
    channel: 'whatsapp',
    name: 'welcome',
    language: 'en',
    category: 'marketing',
    status: 'approved',
    header_format: null,
    requires_media_header: false,
    parameters: [],
    created_at: '2026-01-01T00:00:02.000Z',
    updated_at: '2026-01-01T00:00:02.000Z',
  },
  {
    id: '7e000000-0000-4000-8000-000000000003',
    channel: 'whatsapp',
    name: 'order_update',
    language: 'en',
    category: 'utility',
    status: 'approved',
    header_format: 'image',
    requires_media_header: true,
    parameters: [
      { component: 'header', type: 'image', position: null, name: null, example: null, variable: null, button_index: null, button_sub_type: null },
      { component: 'body', type: 'text', position: 1, name: null, example: 'ORD-1', variable: '1', button_index: null, button_sub_type: null },
    ],
    created_at: '2026-01-01T00:00:03.000Z',
    updated_at: '2026-01-01T00:00:03.000Z',
  },
  {
    id: '7e000000-0000-4000-8000-000000000004',
    channel: 'whatsapp',
    name: 'festive_offer',
    language: 'en',
    category: 'marketing',
    status: 'pending',
    header_format: null,
    requires_media_header: false,
    parameters: [
      { component: 'body', type: 'text', position: 1, name: null, example: '20%', variable: '1', button_index: null, button_sub_type: null },
    ],
    created_at: '2026-01-01T00:00:04.000Z',
    updated_at: '2026-01-01T00:00:04.000Z',
  },
]);

export interface FakeMessagingOptions {
  /** Replace the default `FAKE_CONNECTIONS`. */
  connections?: Connection[];
  /** Replace the default `FAKE_TEMPLATES`. */
  templates?: Template[];
  /** Messages already sent (for list tests). Default none. */
  messages?: Message[];
  /** Sends left before 402 `insufficient_credits`; each accepted send uses one. Default null: unlimited. */
  credits?: number | null;
  /** The clock for new timestamps. Default `() => new Date()`. */
  now?: () => Date;
}

/** An API refusal: the status, code and message (and `details`) of the v1 error envelope. */
export interface FakeRefusal {
  ok: false;
  status: number;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}
export type FakeOutcome<T> = { ok: true; value: T } | FakeRefusal;

/** Options of `setMessageStatus`. */
export interface MessageStatusChange {
  /** For `failed`: the code (default `unknown`), or the whole failure. */
  failure?: MessageFailureCode | MessageFailure;
  /** When it happened. Default: the fake's clock. */
  at?: Date | string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E164 = /^\+[1-9]\d{6,14}$/;
const CHANNELS = ['whatsapp', 'whatsapp_personal'];
const TEMPLATE_STATUSES = ['approved', 'pending', 'rejected', 'disabled', 'draft'];
const MESSAGE_STATUSES: readonly MessageStatus[] = ['queued', 'sent', 'delivered', 'read', 'failed'];
const FAILURE_CODES: readonly MessageFailureCode[] = [
  'outside_service_window',
  'recipient_unavailable',
  'template_invalid',
  'template_paused',
  'rate_limited',
  'connection_unavailable',
  'provider_error',
  'unknown',
];
const PARAMETER_TYPES = ['text', 'image', 'video', 'document', 'location', 'currency', 'date_time'];
const RANK: Record<MessageStatus, number> = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(value).find((k) => !allowed.includes(k));
}

function refuse(status: number, code: ErrorCode, message: string, details?: Record<string, unknown>): FakeRefusal {
  return { ok: false, status, code, message, ...(details ? { details } : {}) };
}

function invalid(message: string): FakeRefusal {
  return refuse(400, 'invalid_request', message);
}

function unprocessable(reason: SendMessageValidationReason, message: string, variables?: string[]): FakeRefusal {
  return refuse(422, 'validation_failed', message, { reason, ...(variables ? { variables } : {}) });
}

function uuidFor(prefix: string, n: number): string {
  return `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/** Why a raw `template.components` entry is not the API's shape, or undefined. */
function componentProblem(component: unknown): string | undefined {
  if (!isObject(component)) return 'each template.components entry must be an object';
  const extra = onlyKeys(component, ['type', 'sub_type', 'index', 'parameters']);
  if (extra !== undefined) return `unknown field template.components[].${extra}`;
  if (!['header', 'body', 'button'].includes(component.type as string)) return 'template.components[].type must be header, body or button';
  if (component.sub_type !== undefined && !isString(component.sub_type, 0, 32)) return 'template.components[].sub_type must be a string of at most 32';
  if (component.index !== undefined && !(Number.isInteger(component.index) && (component.index as number) >= 0 && (component.index as number) <= 9)) {
    return 'template.components[].index must be 0 to 9';
  }
  if (!Array.isArray(component.parameters) || component.parameters.length > 20) return 'template.components[].parameters must be an array of at most 20';
  for (const p of component.parameters) {
    if (!isObject(p)) return 'each component parameter must be an object';
    const extraParam = onlyKeys(p, ['type', 'text', 'parameter_name', 'image', 'video', 'document', 'currency', 'date_time', 'location']);
    if (extraParam !== undefined) return `unknown field in a component parameter: ${extraParam}`;
    if (!PARAMETER_TYPES.includes(p.type as string)) return 'a component parameter type must be one of ' + PARAMETER_TYPES.join(', ');
    if (p.text !== undefined && !isString(p.text, 0, 1024)) return 'a component parameter text must be a string of at most 1024';
    if (p.parameter_name !== undefined && !isString(p.parameter_name, 0, 255)) return 'parameter_name must be a string of at most 255';
    for (const media of ['image', 'video', 'document', 'currency', 'date_time', 'location']) {
      if (p[media] !== undefined && !isObject(p[media])) return `a component parameter's ${media} must be an object`;
    }
  }
  return undefined;
}

/**
 * The messaging state behind both fakes (`FakeMagickVoice` and the fake server): connections,
 * templates, messages and credits, with the API's rules for listing, sending and refusing. Tests
 * script it through the methods below; the fakes call the `list*`, `get*`, `validateSendBody` and
 * `send` methods to answer.
 *
 * Every read returns a copy: changing what a method returned changes nothing in the fake.
 */
export class FakeMessaging {
  readonly #initial: Required<Omit<FakeMessagingOptions, 'now'>>;
  readonly #now: () => Date;
  #connections: Connection[] = [];
  #templates: Template[] = [];
  #messages: Message[] = [];
  #credits: number | null = null;
  #ids = 0;

  constructor(options: FakeMessagingOptions = {}) {
    this.#initial = structuredClone({
      connections: options.connections ?? (FAKE_CONNECTIONS as Connection[]),
      templates: options.templates ?? (FAKE_TEMPLATES as Template[]),
      messages: options.messages ?? [],
      credits: options.credits ?? null,
    });
    this.#now = options.now ?? (() => new Date());
    this.reset();
  }

  /** Back to the state it was built with. Ids restart, so a run after `reset()` repeats exactly. */
  reset(): this {
    const initial = structuredClone(this.#initial);
    this.#connections = initial.connections;
    this.#templates = initial.templates;
    this.#messages = initial.messages;
    this.#credits = initial.credits;
    this.#ids = 0;
    return this;
  }

  // ── Scripting ────────────────────────────────────────────────────────────

  get connections(): Connection[] {
    return structuredClone(this.#connections);
  }

  get templates(): Template[] {
    return structuredClone(this.#templates);
  }

  /** Every message, in the order they were created. */
  get messages(): Message[] {
    return structuredClone(this.#messages);
  }

  /** Sends left before 402 `insufficient_credits`; null is unlimited. */
  get credits(): number | null {
    return this.#credits;
  }

  setCredits(credits: number | null): this {
    if (credits !== null && !(Number.isInteger(credits) && credits >= 0)) throw new RangeError('credits must be a whole number or null.');
    this.#credits = credits;
    return this;
  }

  /** Adds a connection (defaults: `whatsapp`, active, a fresh UUID id). Returns a copy of it. */
  addConnection(init: Partial<Connection> = {}): Connection {
    const n = this.#nextId();
    const at = this.#iso();
    const connection: Connection = {
      id: uuidFor('c0000000', 1_000_000 + n),
      channel: 'whatsapp',
      name: `Fake connection ${n}`,
      status: 'active',
      phone_number: null,
      created_at: at,
      updated_at: at,
      ...structuredClone(init),
    };
    this.#assertNewId(this.#connections, connection.id);
    this.#connections.push(connection);
    return structuredClone(connection);
  }

  /** Changes a connection (e.g. `{ status: 'inactive' }`). Throws for an unknown id. */
  updateConnection(id: string, patch: Partial<Omit<Connection, 'id'>>): Connection {
    const connection = this.#find(this.#connections, id, 'connection');
    Object.assign(connection, structuredClone(patch), { updated_at: patch.updated_at ?? this.#iso() });
    return structuredClone(connection);
  }

  removeConnection(id: string): this {
    this.#connections.splice(this.#connections.indexOf(this.#find(this.#connections, id, 'connection')), 1);
    return this;
  }

  /** Adds a template (defaults: `whatsapp`, `en`, approved, no parameters). Returns a copy. */
  addTemplate(init: Partial<Template> = {}): Template {
    const n = this.#nextId();
    const at = this.#iso();
    const template: Template = {
      id: uuidFor('7e000000', 1_000_000 + n),
      channel: 'whatsapp',
      name: `fake_template_${n}`,
      language: 'en',
      category: 'utility',
      status: 'approved',
      header_format: null,
      requires_media_header: false,
      parameters: [],
      created_at: at,
      updated_at: at,
      ...structuredClone(init),
    };
    this.#assertNewId(this.#templates, template.id);
    this.#templates.push(template);
    return structuredClone(template);
  }

  /** Changes a template (e.g. `{ status: 'disabled' }`). Throws for an unknown id. */
  updateTemplate(id: string, patch: Partial<Omit<Template, 'id'>>): Template {
    const template = this.#find(this.#templates, id, 'template');
    Object.assign(template, structuredClone(patch), { updated_at: patch.updated_at ?? this.#iso() });
    return structuredClone(template);
  }

  removeTemplate(id: string): this {
    this.#templates.splice(this.#templates.indexOf(this.#find(this.#templates, id, 'template')), 1);
    return this;
  }

  /** Adds a message as if it had been sent earlier (for list and status tests). Returns a copy. */
  addMessage(init: Partial<Message> = {}): Message {
    const at = this.#iso();
    const message: Message = {
      id: uuidFor('3e000000', this.#nextId()),
      connection_id: FAKE_CONNECTIONS[0]!.id,
      channel: 'whatsapp',
      to: '+919876543210',
      type: 'template',
      template: { name: 'welcome', language: 'en' },
      status: 'queued',
      failure: null,
      created_at: at,
      updated_at: at,
      sent_at: null,
      delivered_at: null,
      read_at: null,
      failed_at: null,
      ...structuredClone(init),
    };
    this.#assertNewId(this.#messages, message.id);
    this.#messages.push(message);
    return structuredClone(message);
  }

  getMessage(id: string): Message | undefined {
    const message = this.#messages.find((m) => m.id === id);
    return message === undefined ? undefined : structuredClone(message);
  }

  /** The newest message, or undefined. Handy right after a send. */
  lastMessage(): Message | undefined {
    const last = this.#messages[this.#messages.length - 1];
    return last === undefined ? undefined : structuredClone(last);
  }

  /**
   * Moves a message on, as the provider's callbacks would: `queued` -> `sent` -> `delivered` ->
   * `read` (a step may be skipped; the skipped steps' timestamps are filled in), or `failed` from
   * `queued` or `sent`, with a failure code. Status only moves forward, as the API's does: any
   * other move throws, so a test cannot script what the API never reports.
   */
  setMessageStatus(id: string, status: MessageStatus, change: MessageStatusChange = {}): Message {
    const message = this.#find(this.#messages, id, 'message');
    if (!MESSAGE_STATUSES.includes(status)) throw new RangeError(`Unknown message status ${String(status)}.`);
    const from = message.status;
    const at = change.at === undefined ? this.#iso() : new Date(change.at).toISOString();
    if (status === 'failed') {
      if (from !== 'queued' && from !== 'sent') throw new RangeError(`A ${from} message cannot become failed.`);
      const failure =
        typeof change.failure === 'object' ? change.failure : { code: change.failure ?? 'unknown', message: '' };
      if (!FAILURE_CODES.includes(failure.code)) throw new RangeError(`Unknown failure code ${String(failure.code)}.`);
      message.status = 'failed';
      message.failure = { code: failure.code, message: failure.message || `Simulated failure: ${failure.code}.` };
      message.failed_at = at;
    } else {
      if (change.failure !== undefined) throw new RangeError('A failure goes only with status failed.');
      if (from === 'failed' || RANK[status] <= RANK[from]) throw new RangeError(`A ${from} message cannot move to ${status}.`);
      message.status = status;
      message.sent_at ??= at;
      if (RANK[status] >= RANK.delivered) message.delivered_at ??= at;
      if (status === 'read') message.read_at ??= at;
    }
    message.updated_at = at;
    return structuredClone(message);
  }

  // ── What the fakes answer ────────────────────────────────────────────────

  /** `GET /connections` with the query as strings (`cursor`, `limit`, `channel`). */
  listConnections(query: Record<string, string>): FakeOutcome<ListResponse<Connection>> {
    const extra = onlyKeys(query, ['cursor', 'limit', 'channel']);
    if (extra !== undefined) return invalid(`Unknown query parameter ${extra}.`);
    if (query.channel !== undefined && !CHANNELS.includes(query.channel)) return invalid('channel must be whatsapp or whatsapp_personal.');
    return this.#page(
      this.#connections.filter((c) => query.channel === undefined || c.channel === query.channel),
      query,
    );
  }

  getConnection(id: string): FakeOutcome<Connection> {
    const connection = this.#connections.find((c) => c.id === id);
    return connection ? { ok: true, value: structuredClone(connection) } : refuse(404, 'not_found', 'No such connection.');
  }

  /** `GET /templates` (`cursor`, `limit`, `language`, `status`). */
  listTemplates(query: Record<string, string>): FakeOutcome<ListResponse<Template>> {
    const extra = onlyKeys(query, ['cursor', 'limit', 'language', 'status']);
    if (extra !== undefined) return invalid(`Unknown query parameter ${extra}.`);
    if (query.language !== undefined && !isString(query.language, 1, 10)) return invalid('language must be 1 to 10 characters.');
    if (query.status !== undefined && !TEMPLATE_STATUSES.includes(query.status)) return invalid('Unknown template status.');
    return this.#page(
      this.#templates.filter(
        (t) => (query.language === undefined || t.language === query.language) && (query.status === undefined || t.status === query.status),
      ),
      query,
    );
  }

  getTemplate(id: string): FakeOutcome<Template> {
    const template = this.#templates.find((t) => t.id === id);
    return template ? { ok: true, value: structuredClone(template) } : refuse(404, 'not_found', 'No such template.');
  }

  /** `GET /messages` (`cursor`, `limit`, `connection_id`, `status`, `to`). */
  listMessages(query: Record<string, string>): FakeOutcome<ListResponse<Message>> {
    const extra = onlyKeys(query, ['cursor', 'limit', 'connection_id', 'status', 'to']);
    if (extra !== undefined) return invalid(`Unknown query parameter ${extra}.`);
    if (query.connection_id !== undefined && !UUID.test(query.connection_id)) return invalid('connection_id must be a UUID.');
    if (query.status !== undefined && !(MESSAGE_STATUSES as readonly string[]).includes(query.status)) return invalid('Unknown message status.');
    if (query.to !== undefined && !E164.test(query.to)) return invalid('to must be E.164, e.g. +919876543210');
    return this.#page(
      this.#messages.filter(
        (m) =>
          (query.connection_id === undefined || m.connection_id === query.connection_id) &&
          (query.status === undefined || m.status === query.status) &&
          (query.to === undefined || m.to === query.to),
      ),
      query,
    );
  }

  /** `GET /messages/{id}`. */
  retrieveMessage(id: string): FakeOutcome<Message> {
    const message = this.#messages.find((m) => m.id === id);
    return message ? { ok: true, value: structuredClone(message) } : refuse(404, 'not_found', 'No such message.');
  }

  /**
   * The request schema's checks on a send body, which the API makes before the `Idempotency-Key`
   * (a 400 is neither claimed nor stored): the shape, E.164, a UUID `connection_id`, exactly one
   * of `template` or `text`, and not both `variables` and `components`. Null when it passes.
   */
  validateSendBody(body: unknown): FakeRefusal | null {
    if (!isObject(body)) return invalid('The body must be a JSON object.');
    const extra = onlyKeys(body, ['connection_id', 'to', 'template', 'text']);
    if (extra !== undefined) return invalid(`Unknown field ${extra}.`);
    if (typeof body.connection_id !== 'string' || !UUID.test(body.connection_id)) return invalid('connection_id must be a UUID.');
    if (typeof body.to !== 'string' || !E164.test(body.to)) return invalid('to must be E.164, e.g. +919876543210');
    if ((body.template === undefined) === (body.text === undefined)) return invalid('Send exactly one of template or text.');
    if (body.text !== undefined && !isString(body.text, 1, 4096)) return invalid('text must be 1 to 4096 characters.');
    if (body.template !== undefined) {
      const t = body.template;
      if (!isObject(t)) return invalid('template must be an object.');
      const extraT = onlyKeys(t, ['name', 'language', 'variables', 'components']);
      if (extraT !== undefined) return invalid(`Unknown field template.${extraT}.`);
      if (!isString(t.name, 1, 255)) return invalid('template.name must be 1 to 255 characters.');
      if (!isString(t.language, 1, 10)) return invalid('template.language must be 1 to 10 characters.');
      if (t.variables !== undefined) {
        if (!isObject(t.variables) || !Object.values(t.variables).every((v) => isString(v, 0, 1024))) {
          return invalid('template.variables must map names to strings of at most 1024 characters.');
        }
      }
      if (t.components !== undefined) {
        if (!Array.isArray(t.components) || t.components.length > 12) return invalid('template.components must be an array of at most 12.');
        for (const c of t.components) {
          const problem = componentProblem(c);
          if (problem !== undefined) return invalid(`${problem}.`);
        }
      }
      if (t.variables !== undefined && t.components !== undefined) {
        return invalid('Send template.variables or template.components, not both.');
      }
    }
    return null;
  }

  /**
   * `POST /messages` for a body that passed `validateSendBody`, in the API's order: credits (402),
   * the connection (404, then 422 `connection_inactive`), the channel (422 `text_not_supported` /
   * `template_not_supported`), the template (422 `template_not_found`, `template_not_approved`),
   * its variables (422 `components_required`, `missing_variables`, `unknown_variables`, with
   * `details.variables` naming the keys, never their values). Accepted: a `queued` message.
   */
  send(body: unknown): FakeOutcome<Message> {
    const shape = this.validateSendBody(body);
    if (shape !== null) return shape;
    const req = body as {
      connection_id: string;
      to: string;
      text?: string;
      template?: { name: string; language: string; variables?: Record<string, string>; components?: unknown[] };
    };
    if (this.#credits !== null && this.#credits < 1) {
      return refuse(402, 'insufficient_credits', 'The account does not have enough credits to send this message.');
    }
    const connection = this.#connections.find((c) => c.id === req.connection_id);
    if (!connection) return refuse(404, 'not_found', 'No such connection.');
    if (connection.status !== 'active') return unprocessable('connection_inactive', 'The connection cannot send now.');
    if (req.text !== undefined && connection.channel === 'whatsapp') {
      return unprocessable('text_not_supported', 'This connection sends templates only.');
    }
    if (req.template !== undefined && connection.channel === 'whatsapp_personal') {
      return unprocessable('template_not_supported', 'This connection sends free text only.');
    }
    if (req.template !== undefined) {
      const { name, language } = req.template;
      const template = this.#templates.find((t) => t.name === name && t.language === language && t.channel === 'whatsapp');
      if (!template) return unprocessable('template_not_found', 'No template with this name and language.');
      if (template.status !== 'approved') return unprocessable('template_not_approved', 'The template is not approved.');
      if (req.template.components === undefined) {
        const problem = variablesProblem(template.parameters, req.template.variables ?? {});
        if (problem !== null) return problem;
      }
    }
    if (this.#credits !== null) this.#credits -= 1;
    const at = this.#iso();
    const message: Message = {
      id: uuidFor('3e000000', this.#nextId()),
      connection_id: connection.id,
      channel: connection.channel,
      to: req.to,
      type: req.template === undefined ? 'text' : 'template',
      template: req.template === undefined ? null : { name: req.template.name, language: req.template.language },
      status: 'queued',
      failure: null,
      created_at: at,
      updated_at: at,
      sent_at: null,
      delivered_at: null,
      read_at: null,
      failed_at: null,
    };
    this.#messages.push(message);
    return { ok: true, value: structuredClone(message) };
  }

  // ── Internals ────────────────────────────────────────────────────────────

  /** Newest first (by `created_at`, then the later-added first), cut at `cursor` / `limit`. */
  #page<T extends { created_at: string }>(items: T[], query: Record<string, string>): FakeOutcome<ListResponse<T>> {
    const limit = query.limit === undefined ? 25 : Number(query.limit);
    if (!/^\d+$/.test(query.limit ?? '25') || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return invalid('limit must be 1 to 100.');
    }
    let offset = 0;
    if (query.cursor !== undefined) {
      const m = /^cur_(\d+)$/.exec(query.cursor);
      if (!m) return invalid('Unknown cursor.');
      offset = Number(m[1]);
    }
    const sorted = items
      .map((item, index) => ({ item, index }))
      .sort((a, b) => (a.item.created_at === b.item.created_at ? b.index - a.index : a.item.created_at < b.item.created_at ? 1 : -1))
      .map(({ item }) => item);
    const data = structuredClone(sorted.slice(offset, offset + limit));
    const next = offset + limit < sorted.length ? `cur_${offset + limit}` : null;
    return { ok: true, value: { data, next_cursor: next } };
  }

  #find<T extends { id: string }>(list: T[], id: string, what: string): T {
    const item = list.find((i) => i.id === id);
    if (item === undefined) throw new RangeError(`The fake has no ${what} ${id}.`);
    return item;
  }

  #assertNewId(list: { id: string }[], id: string): void {
    if (list.some((i) => i.id === id)) throw new RangeError(`The fake already has ${id}.`);
  }

  #nextId(): number {
    this.#ids += 1;
    return this.#ids;
  }

  #iso(): string {
    return this.#now().toISOString();
  }
}

/** Master's check of `template.variables` against a template's parameters (names only, never values). */
function variablesProblem(parameters: Template['parameters'], variables: Record<string, string>): FakeRefusal | null {
  if (parameters.some((p) => p.variable === null)) {
    return unprocessable('components_required', 'The template has a media or location parameter: send template.components.');
  }
  const expected = new Set(parameters.map((p) => p.variable as string));
  const missing = [...expected].filter((v) => !Object.hasOwn(variables, v));
  if (missing.length > 0) return unprocessable('missing_variables', 'Some template variables are missing.', missing);
  const unknown = Object.keys(variables).filter((v) => !expected.has(v)).sort();
  if (unknown.length > 0) return unprocessable('unknown_variables', 'Some template variables are not in the template.', unknown);
  return null;
}

