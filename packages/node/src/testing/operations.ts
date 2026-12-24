import type { Me, Scope } from '@magick-comms/sdk';
import { validateRunBody } from './automations.js';
import type { CheckedRunBody, FakeAutomations } from './automations.js';
import type { FakeEventLog } from './events.js';
import { sendChecked, validateSendBody } from './messaging.js';
import type { CheckedSendBody, FakeMessaging, FakeOutcome, FakeRefusal } from './messaging.js';

/** The public methods of the client, by name. */
export type FakeMethod =
  | 'me'
  | 'connections.list'
  | 'connections.get'
  | 'templates.list'
  | 'templates.get'
  | 'messages.send'
  | 'messages.get'
  | 'messages.list'
  | 'automations.list'
  | 'automations.get'
  | 'automations.run'
  | 'automationRuns.get'
  | 'events.list';

/** The `Retry-After` the API sends on a send's 429 when the messaging service gave none. */
export const SEND_RETRY_AFTER_SECONDS = 30;

/** What an operation answers from: resolved once per request by the fake that serves it. */
export interface OperationContext {
  messaging: FakeMessaging;
  automations: FakeAutomations;
  events: FakeEventLog;
  identity: Me;
  /** The path's id, decoded. */
  id: string | undefined;
  /** The query, as strings. */
  query: Record<string, string>;
  /** The JSON body, parsed once (undefined for none). */
  body: unknown;
  idempotencyKey: string | undefined;
  /** The messaging service's de-duplication key for a send; computed only when a send asks. */
  sendKey: () => string;
  /** The test list's items (fake server only). */
  items: readonly unknown[];
}

/**
 * One v1 operation as both fakes serve it. Each step is applied generically in the API's order:
 * the scope (403), the JSON body (`parseBody`) and its schema (`checkBody`, 400; neither is
 * stored), then for an `idempotent` operation the `Idempotency-Key` rules, then the answer
 * (a queued one, or `handle`).
 */
export interface Operation {
  name: FakeMethod | '_test.items' | '_test.echo';
  method: 'GET' | 'POST';
  /** The path below the base URL; group 1, when present, is the id. */
  pattern: RegExp;
  scope?: Scope;
  /** Parse the body as JSON before the key: always, or only when the route itself answers. */
  parseBody?: 'always' | 'routed';
  /** The request schema, checked before the key. */
  checkBody?: (body: unknown) => FakeRefusal | null;
  idempotent: boolean;
  /** `Retry-After` for a scripted `rate_limited` given none (the API's 429 on a send carries one). */
  defaultRetryAfter?: number;
  successStatus: number;
  /** Served only with `testRoutes` (the fake server's test-only routes). */
  testOnly?: boolean;
  handle(ctx: OperationContext): FakeOutcome<unknown>;
}

const V1 = '/integrations/v1';
const read: Pick<Operation, 'method' | 'scope' | 'idempotent' | 'successStatus'> = {
  method: 'GET',
  scope: 'messaging.read',
  idempotent: false,
  successStatus: 200,
};

/** The test list's answer: an offset cursor over `items`. */
function testItems(ctx: OperationContext): FakeOutcome<unknown> {
  const invalid = (message: string): FakeRefusal => ({ ok: false, status: 400, code: 'invalid_request', message });
  const limit = ctx.query.limit === undefined ? 25 : Number(ctx.query.limit);
  const offset = ctx.query.cursor === undefined ? 0 : Number(ctx.query.cursor);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return invalid('limit must be 1 to 100.');
  if (!Number.isInteger(offset) || offset < 0) return invalid('Unknown cursor.');
  const next = offset + limit < ctx.items.length ? String(offset + limit) : null;
  return { ok: true, value: { data: ctx.items.slice(offset, offset + limit), next_cursor: next } };
}

export const OPERATIONS: readonly Operation[] = [
  {
    name: 'me',
    method: 'GET',
    pattern: /^\/integrations\/v1\/me$/,
    idempotent: false,
    successStatus: 200,
    handle: (ctx) => ({ ok: true, value: ctx.identity }),
  },
  { ...read, name: 'connections.list', pattern: /^\/integrations\/v1\/connections$/, handle: (ctx) => ctx.messaging.listConnections(ctx.query) },
  { ...read, name: 'connections.get', pattern: /^\/integrations\/v1\/connections\/([^/]+)$/, handle: (ctx) => ctx.messaging.getConnection(ctx.id!) },
  { ...read, name: 'templates.list', pattern: /^\/integrations\/v1\/templates$/, handle: (ctx) => ctx.messaging.listTemplates(ctx.query) },
  { ...read, name: 'templates.get', pattern: /^\/integrations\/v1\/templates\/([^/]+)$/, handle: (ctx) => ctx.messaging.getTemplate(ctx.id!) },
  { ...read, name: 'messages.list', pattern: /^\/integrations\/v1\/messages$/, handle: (ctx) => ctx.messaging.listMessages(ctx.query) },
  { ...read, name: 'messages.get', pattern: /^\/integrations\/v1\/messages\/([^/]+)$/, handle: (ctx) => ctx.messaging.retrieveMessage(ctx.id!) },
  {
    name: 'messages.send',
    method: 'POST',
    pattern: /^\/integrations\/v1\/messages$/,
    scope: 'messaging.send',
    parseBody: 'always',
    checkBody: validateSendBody,
    idempotent: true,
    defaultRetryAfter: SEND_RETRY_AFTER_SECONDS,
    successStatus: 201,
    handle: (ctx) =>
      ctx.messaging[sendChecked](ctx.body as CheckedSendBody, {
        capabilities: ctx.identity.capabilities,
        sendKey: ctx.sendKey(),
        ...(ctx.idempotencyKey === undefined ? {} : { idempotencyKey: ctx.idempotencyKey }),
      }),
  },
  {
    ...read,
    scope: 'automations.read',
    name: 'automations.list',
    pattern: /^\/integrations\/v1\/automations$/,
    handle: (ctx) => ctx.automations.listAutomations(ctx.query, { capabilities: ctx.identity.capabilities }),
  },
  {
    ...read,
    scope: 'automations.read',
    name: 'automations.get',
    pattern: /^\/integrations\/v1\/automations\/([^/]+)$/,
    handle: (ctx) => ctx.automations.getAutomation(ctx.id!, { capabilities: ctx.identity.capabilities }),
  },
  {
    name: 'automations.run',
    method: 'POST',
    pattern: /^\/integrations\/v1\/automations\/([^/]+)\/runs$/,
    scope: 'automations.trigger',
    parseBody: 'always',
    checkBody: validateRunBody,
    idempotent: true,
    successStatus: 202,
    handle: (ctx) =>
      ctx.automations.startRun(ctx.id!, ctx.body as CheckedRunBody, {
        capabilities: ctx.identity.capabilities,
        integrationId: ctx.identity.integration.id,
        sendKey: ctx.sendKey(),
        ...(ctx.idempotencyKey === undefined ? {} : { idempotencyKey: ctx.idempotencyKey }),
      }),
  },
  {
    ...read,
    scope: 'automations.read',
    name: 'automationRuns.get',
    pattern: /^\/integrations\/v1\/automation-runs\/([^/]+)$/,
    handle: (ctx) =>
      ctx.automations.getAutomationRun(ctx.id!, {
        capabilities: ctx.identity.capabilities,
        integrationId: ctx.identity.integration.id,
      }),
  },
  {
    ...read,
    scope: 'events.read',
    name: 'events.list',
    pattern: /^\/integrations\/v1\/events$/,
    handle: (ctx) => ctx.events.list(ctx.query),
  },
  {
    name: '_test.items',
    method: 'GET',
    pattern: /^\/integrations\/v1\/_test\/items$/,
    idempotent: false,
    successStatus: 200,
    testOnly: true,
    handle: testItems,
  },
  {
    name: '_test.echo',
    method: 'POST',
    pattern: /^\/integrations\/v1\/_test\/echo$/,
    parseBody: 'routed',
    idempotent: true,
    successStatus: 200,
    testOnly: true,
    handle: (ctx) => ({ ok: true, value: { received: ctx.body ?? null, idempotency_key: ctx.idempotencyKey ?? null } }),
  },
];

/** The operation for a request (`path` below the base URL, without the query), with its id. */
export function resolveOperation(
  method: string,
  path: string,
  testRoutes: boolean,
): { op: Operation; id: string | undefined } | null {
  if (!path.startsWith(`${V1}/`)) return null;
  for (const op of OPERATIONS) {
    if (op.method !== method || (op.testOnly && !testRoutes)) continue;
    const m = op.pattern.exec(path);
    if (!m) continue;
    if (m[1] === undefined) return { op, id: undefined };
    try {
      return { op, id: decodeURIComponent(m[1]) };
    } catch {
      return null;
    }
  }
  return null;
}

/** The client methods the fakes answer, by name (`FakeMethod`), at run time. */
export const FAKE_METHODS: readonly FakeMethod[] = Object.freeze(
  OPERATIONS.filter((op) => !op.testOnly).map((op) => op.name as FakeMethod),
);

/** The operation the client method `name` calls. */
export function operationNamed(name: FakeMethod): Operation {
  return OPERATIONS.find((op) => op.name === name)!;
}
