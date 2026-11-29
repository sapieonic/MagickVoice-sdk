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
/** `replayed`: a send answered with the message an earlier send with the same `sendKey` recorded. */
export type FakeOutcome<T> = { ok: true; value: T; replayed?: boolean } | FakeRefusal;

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

/** Master's 400 for a request that fails its schema: the failing field paths, never the values. */
function invalidFields(fields: string[], message = 'The request is not valid.'): FakeRefusal {
  return refuse(400, 'invalid_request', message, { fields: [...new Set(fields)] });
}

/** Master's fixed copy for each 422 reason (`messaging.routes.ts`). */
const VALIDATION_MESSAGES: Record<SendMessageValidationReason, string> = {
  template_not_found: 'No approved template with this name and language exists for this account.',
  template_not_approved: 'This template is not approved, so it cannot be sent.',
  missing_variables: 'Some template variables are missing.',
  unknown_variables: 'Some variables are not used by this template.',
  components_required: 'This template has media or location parameters: send it with template.components.',
  template_not_supported: 'This connection sends free text only, not templates.',
  text_not_supported: 'This connection sends approved templates only, not free text.',
  connection_inactive: 'This connection cannot send right now.',
  rejected_by_provider: 'The message was refused by the messaging service.',
};

function unprocessable(reason: SendMessageValidationReason, extra: Record<string, unknown> = {}): FakeRefusal {
  return refuse(422, 'validation_failed', VALIDATION_MESSAGES[reason], { reason, ...extra });
}

/** The capability each channel needs on top of `messaging` (Master's `PROVIDER_CAPABILITY`). */
const CHANNEL_CAPABILITY: Record<string, string> = {
  whatsapp: 'messaging.whatsapp',
  whatsapp_personal: 'messaging.whatsapp_personal',
};

function uuidFor(prefix: string, n: number): string {
  return `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/** Master's opaque keyset cursor: base64url JSON `{ v: 1, k: [created_at, id] }`. */
function encodeCursor(key: [string, string]): string {
  return Buffer.from(JSON.stringify({ v: 1, k: key }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): [string, string] | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed.v !== 1 || !Array.isArray(parsed.k) || parsed.k.length !== 2) return null;
  const [at, id] = parsed.k as unknown[];
  return typeof at === 'string' && typeof id === 'string' ? [at, id] : null;
}

/** The failing field paths of a raw `template.components`, as Zod reports them. */
function componentFields(components: unknown): string[] {
  const base = 'template.components';
  if (!Array.isArray(components) || components.length > 12) return [base];
  const fields: string[] = [];
  components.forEach((component, i) => {
    const at = `${base}.${i}`;
    if (!isObject(component)) return void fields.push(at);
    if (!['header', 'body', 'button'].includes(component.type as string)) fields.push(`${at}.type`);
    if (component.sub_type !== undefined && !isString(component.sub_type, 0, 32)) fields.push(`${at}.sub_type`);
    const index = component.index;
    if (index !== undefined && !(Number.isInteger(index) && (index as number) >= 0 && (index as number) <= 9)) fields.push(`${at}.index`);
    if (!Array.isArray(component.parameters) || component.parameters.length > 20) fields.push(`${at}.parameters`);
    else {
      component.parameters.forEach((p, j) => {
        const pat = `${at}.parameters.${j}`;
        if (!isObject(p)) return void fields.push(pat);
        if (!PARAMETER_TYPES.includes(p.type as string)) fields.push(`${pat}.type`);
        if (p.text !== undefined && !isString(p.text, 0, 1024)) fields.push(`${pat}.text`);
        if (p.parameter_name !== undefined && !isString(p.parameter_name, 0, 255)) fields.push(`${pat}.parameter_name`);
        for (const media of ['image', 'video', 'document', 'currency', 'date_time', 'location']) {
          if (p[media] !== undefined && !isObject(p[media])) fields.push(`${pat}.${media}`);
        }
        if (onlyKeys(p, ['type', 'text', 'parameter_name', 'image', 'video', 'document', 'currency', 'date_time', 'location']) !== undefined) fields.push(pat);
      });
    }
    if (onlyKeys(component, ['type', 'sub_type', 'index', 'parameters']) !== undefined) fields.push(at);
  });
  return fields;
}

/** A positive whole number, as Master's `blankAsUnset(z.coerce.number().int().min(1).max(100).default(25))` reads it. */
function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return 25;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

/** Options of `FakeMessaging.send`: what the identity says about the account. */
export interface FakeSendContext {
  /** The identity's capabilities: only an explicit `false` turns one off, as the API's kill switch reads it. */
  capabilities?: Record<string, boolean>;
  /**
   * What the messaging service de-duplicates a send on (the API derives it from the API key, the
   * `Idempotency-Key` and the request hash). It never expires: a send with a `sendKey` that
   * already recorded a message answers that message again (`replayed`), sends nothing and uses
   * no credit, as the API does when a key is reused with the same body after its 24 h window.
   */
  sendKey?: string;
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
  /** sendKey -> message id: the messaging service's own de-duplication, which never expires. */
  readonly #bindings = new Map<string, string>();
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
    this.#bindings.clear();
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
    const n = this.#freshNumber(this.#connections, 'c0000000', 1_000_000);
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
    const n = this.#freshNumber(this.#templates, '7e000000', 1_000_000);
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
    // The fake's own first connection (custom connections replace the defaults).
    const connection = this.#connections[0] ?? FAKE_CONNECTIONS[0]!;
    const message: Message = {
      id: uuidFor('3e000000', this.#freshNumber(this.#messages, '3e000000', 0)),
      connection_id: connection.id,
      channel: connection.channel,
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
    return this.#list(query, { channel: (v) => CHANNELS.includes(v) }, this.#connections, (c, f) =>
      f.channel === undefined || c.channel === f.channel,
    );
  }

  getConnection(id: string): FakeOutcome<Connection> {
    const connection = this.#connections.find((c) => c.id === id);
    return connection ? { ok: true, value: structuredClone(connection) } : refuse(404, 'not_found', 'No such connection.');
  }

  /** `GET /templates` (`cursor`, `limit`, `language`, `status`). */
  listTemplates(query: Record<string, string>): FakeOutcome<ListResponse<Template>> {
    return this.#list(
      query,
      { language: (v) => isString(v, 1, 10), status: (v) => TEMPLATE_STATUSES.includes(v) },
      this.#templates,
      (t, f) => (f.language === undefined || t.language === f.language) && (f.status === undefined || t.status === f.status),
    );
  }

  getTemplate(id: string): FakeOutcome<Template> {
    const template = this.#templates.find((t) => t.id === id);
    return template ? { ok: true, value: structuredClone(template) } : refuse(404, 'not_found', 'No such template.');
  }

  /** `GET /messages` (`cursor`, `limit`, `connection_id`, `status`, `to`). */
  listMessages(query: Record<string, string>): FakeOutcome<ListResponse<Message>> {
    // A literal `+` in a query string decodes to a space: the API reads a leading space as the `+`.
    if (query.to?.startsWith(' ')) query = { ...query, to: `+${query.to.slice(1)}` };
    return this.#list(
      query,
      {
        connection_id: (v) => UUID.test(v),
        status: (v) => (MESSAGE_STATUSES as readonly string[]).includes(v),
        to: (v) => E164.test(v),
      },
      this.#messages,
      (m, f) =>
        (f.connection_id === undefined || m.connection_id === f.connection_id) &&
        (f.status === undefined || m.status === f.status) &&
        (f.to === undefined || m.to === f.to),
    );
  }

  /** `GET /messages/{id}`. */
  retrieveMessage(id: string): FakeOutcome<Message> {
    const message = this.#messages.find((m) => m.id === id);
    return message ? { ok: true, value: structuredClone(message) } : refuse(404, 'not_found', 'No such message.');
  }

  /**
   * The request schema's checks on a send body, which the API makes (with the scope) before the
   * `Idempotency-Key`, so a 400 is neither claimed nor stored: the shape, E.164, a UUID
   * `connection_id`, exactly one of `template` or `text`, and not both `variables` and
   * `components`. A refusal is Master's: 400 `invalid_request` with `details.fields`, the failing
   * field paths as Zod reports them (`(body)` for the body itself or an unknown field), never the
   * values. Null when it passes.
   */
  validateSendBody(body: unknown): FakeRefusal | null {
    if (!isObject(body)) return invalidFields(['(body)']);
    const fields: string[] = [];
    if (typeof body.connection_id !== 'string' || !UUID.test(body.connection_id)) fields.push('connection_id');
    if (typeof body.to !== 'string' || !E164.test(body.to)) fields.push('to');
    const t = body.template;
    if (t !== undefined) {
      if (!isObject(t)) fields.push('template');
      else {
        if (!isString(t.name, 1, 255)) fields.push('template.name');
        if (!isString(t.language, 1, 10)) fields.push('template.language');
        if (t.variables !== undefined) {
          if (!isObject(t.variables)) fields.push('template.variables');
          else for (const [k, v] of Object.entries(t.variables)) if (!isString(v, 0, 1024)) fields.push(`template.variables.${k}`);
        }
        if (t.components !== undefined) fields.push(...componentFields(t.components));
        if (onlyKeys(t, ['name', 'language', 'variables', 'components']) !== undefined) fields.push('template');
      }
    }
    if (body.text !== undefined && !isString(body.text, 1, 4096)) fields.push('text');
    // An unknown field does not stop the cross-field rules below; a bad field does (Zod's order).
    const unknown = onlyKeys(body, ['connection_id', 'to', 'template', 'text']) !== undefined;
    if (unknown) fields.push('(body)');
    if (fields.length > 0 && !(unknown && fields.length === 1)) return invalidFields(fields);
    if ((body.template === undefined) === (body.text === undefined)) fields.push('template');
    if (isObject(t) && t.variables !== undefined && t.components !== undefined) fields.push('template.components');
    return fields.length > 0 ? invalidFields(fields) : null;
  }

  /**
   * `POST /messages` for a body that passed `validateSendBody`, in Master's order: the connection
   * (404), the capabilities `messaging` and the channel's (`messaging.whatsapp`,
   * `messaging.whatsapp_personal`; 403 `capability_disabled` with `details.capability`, read
   * from `context.capabilities`), then 422: `connection_inactive`, the channel
   * (`text_not_supported` / `template_not_supported`), the template by name and language
   * (`template_not_found`, `template_not_approved`), its variables (`components_required`,
   * `missing_variables`, `unknown_variables`, with `details.variables` naming keys, never values),
   * each with `details.field`; and only then credits (402). Accepted: a `queued` message.
   */
  send(body: unknown, context: FakeSendContext = {}): FakeOutcome<Message> {
    const shape = this.validateSendBody(body);
    if (shape !== null) return shape;
    const req = body as {
      connection_id: string;
      to: string;
      text?: string;
      template?: { name: string; language: string; variables?: Record<string, string>; components?: unknown[] };
    };
    const connection = this.#connections.find((c) => c.id === req.connection_id);
    if (!connection) return refuse(404, 'not_found', 'No such connection.');
    for (const capability of ['messaging', CHANNEL_CAPABILITY[connection.channel] ?? 'messaging']) {
      if (context.capabilities?.[capability] === false) {
        return refuse(403, 'capability_disabled', 'This messaging channel is not enabled for this account.', { capability });
      }
    }
    if (connection.status !== 'active') return unprocessable('connection_inactive');
    if (req.text !== undefined && connection.channel === 'whatsapp') return unprocessable('text_not_supported', { field: 'text' });
    if (req.template !== undefined && connection.channel !== 'whatsapp') return unprocessable('template_not_supported', { field: 'template' });
    if (req.template !== undefined) {
      const { name, language } = req.template;
      const template = this.#templates.find((t) => t.name === name && t.language === language);
      if (!template) return unprocessable('template_not_found', { field: 'template' });
      if (template.status !== 'approved') return unprocessable('template_not_approved', { field: 'template' });
      if (req.template.components === undefined) {
        const problem = variablesProblem(template.parameters, req.template.variables ?? {});
        if (problem !== null) return problem;
      }
    }
    if (this.#credits !== null && this.#credits < 1) {
      return refuse(402, 'insufficient_credits', 'The account does not have enough credits to send this message.');
    }
    // The messaging service's de-duplication: the API still reserves a credit (so the 402 above
    // applies), then releases it when the service answers with the message it already has.
    const boundId = context.sendKey === undefined ? undefined : this.#bindings.get(context.sendKey);
    const bound = boundId === undefined ? undefined : this.#messages.find((m) => m.id === boundId);
    if (bound !== undefined) return { ok: true, value: structuredClone(bound), replayed: true };
    if (this.#credits !== null) this.#credits -= 1;
    const at = this.#iso();
    const message: Message = {
      id: uuidFor('3e000000', this.#freshNumber(this.#messages, '3e000000', 0)),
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
    if (context.sendKey !== undefined) this.#bindings.set(context.sendKey, message.id);
    return { ok: true, value: structuredClone(message) };
  }

  // ── Internals ────────────────────────────────────────────────────────────

  /**
   * A list as Master answers it: the query checked (unknown parameters are `(body)`, as Zod's
   * strict query reports them; each bad value its own field), then newest first by
   * (`created_at`, `id`), paged by keyset. The cursor holds the last served row's key, so rows
   * added between pages are neither repeated nor skipped.
   */
  #list<T extends { created_at: string; id: string }>(
    query: Record<string, string>,
    filters: Record<string, (value: string) => boolean>,
    items: T[],
    keep: (item: T, filters: Record<string, string | undefined>) => boolean,
  ): FakeOutcome<ListResponse<T>> {
    const fields: string[] = [];
    if (query.cursor !== undefined && !isString(query.cursor, 1, 1024)) fields.push('cursor');
    const limit = parseLimit(query.limit);
    if (limit === null) fields.push('limit');
    for (const [name, ok] of Object.entries(filters)) if (query[name] !== undefined && !ok(query[name]!)) fields.push(name);
    if (onlyKeys(query, ['cursor', 'limit', ...Object.keys(filters)]) !== undefined) fields.push('(body)');
    if (fields.length > 0) return invalidFields(fields);
    let after: [string, string] | null = null;
    if (query.cursor !== undefined) {
      after = decodeCursor(query.cursor);
      if (after === null) {
        return invalidFields(['cursor'], 'cursor is not valid; pass back a next_cursor exactly as it was returned');
      }
    }
    const sorted = items
      .filter((item) => keep(item, query))
      .sort((a, b) => (a.created_at !== b.created_at ? (a.created_at < b.created_at ? 1 : -1) : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const start = after === null ? 0 : sorted.findIndex((r) => r.created_at < after[0] || (r.created_at === after[0] && r.id < after[1]));
    const rest = start < 0 ? [] : sorted.slice(start, start + limit! + 1);
    const served = rest.slice(0, limit!);
    const last = served[served.length - 1];
    const next = rest.length > limit! && last !== undefined ? encodeCursor([last.created_at, last.id]) : null;
    return { ok: true, value: { data: structuredClone(served), next_cursor: next } };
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

  /**
   * The next id number whose UUID (`prefix`, `base + n`) no item in `list` has yet: ids seeded
   * through the options or `add*({ id })` are skipped, never reused.
   */
  #freshNumber(list: { id: string }[], prefix: string, base: number): number {
    const taken = new Set(list.map((i) => i.id));
    let n = this.#nextId();
    while (taken.has(uuidFor(prefix, base + n))) n = this.#nextId();
    return n;
  }

  #iso(): string {
    return this.#now().toISOString();
  }
}

/** Master's check of `template.variables` against a template's parameters (names only, never values). */
function variablesProblem(parameters: Template['parameters'], variables: Record<string, string>): FakeRefusal | null {
  if (parameters.some((p) => p.variable === null)) return unprocessable('components_required', { field: 'template.components' });
  const expected = new Set(parameters.map((p) => p.variable as string));
  const missing = [...expected].filter((v) => !Object.hasOwn(variables, v));
  if (missing.length > 0) return unprocessable('missing_variables', { field: 'template.variables', variables: missing });
  const unknown = Object.keys(variables).filter((v) => !expected.has(v)).sort();
  if (unknown.length > 0) return unprocessable('unknown_variables', { field: 'template.variables', variables: unknown });
  return null;
}

