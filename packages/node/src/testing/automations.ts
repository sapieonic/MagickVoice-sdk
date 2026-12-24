import type {
  Automation,
  AutomationRun,
  AutomationRunError,
  AutomationRunErrorCode,
  AutomationRunStatus,
  AutomationRunStep,
  AutomationRunStepErrorCode,
  ListResponse,
} from '@magick-comms/sdk';
import { FakeEventLog } from './events.js';
import { deepFreeze } from './messaging.js';
import type { FakeOutcome, FakeRefusal } from './messaging.js';
import { decodeAutomationsCursor, invalidFields, isObject, keysetPage, microsTimestamp, parseLimit, queryProblems, refuse, uuidFor } from './shared.js';

// The automations and their runs behind both fakes, as the spec's automation routes describe them.

/**
 * The automations the fake starts with (and returns to on `reset()`). Deeply frozen. Each was
 * created at its `updated_at` (the list pages newest first by creation, so `...0003` comes first).
 *
 * - `...0001` "Payment follow-up", active, expects `call.dispositioned` with a sample payload;
 * - `...0002` "Old flow", paused: a run is 422 `validation_failed` (`automation_paused`);
 * - `...0003` "Any event", active, no `event_names`: any event name starts it.
 *
 * No fixture is `draft`: the API reserves that status and serves none today. A test can still add
 * one (`addAutomation({ status: 'draft' })`); a run of it is refused like a paused one.
 */
export const FAKE_AUTOMATIONS: readonly Automation[] = deepFreeze([
  {
    id: 'a0000000-0000-4000-8000-000000000001',
    name: 'Payment follow-up',
    status: 'active',
    event_names: ['call.dispositioned'],
    sample_payload: { variables: { customer_name: 'Asha' }, data: { disposition: 'interested' } },
    updated_at: '2026-01-01T00:00:01.000Z',
  },
  {
    id: 'a0000000-0000-4000-8000-000000000002',
    name: 'Old flow',
    status: 'paused',
    event_names: null,
    sample_payload: null,
    updated_at: '2026-01-01T00:00:02.000Z',
  },
  {
    id: 'a0000000-0000-4000-8000-000000000003',
    name: 'Any event',
    status: 'active',
    event_names: null,
    sample_payload: null,
    updated_at: '2026-01-01T00:00:03.000Z',
  },
]);

/** The `details.reason` of the 422 for a run of an automation that is not `active`. */
export const AUTOMATION_PAUSED_REASON = 'automation_paused';

/** Fixed copy for each run error code (as the API's). */
const RUN_ERROR_MESSAGES: Record<AutomationRunErrorCode, string> = {
  conditions_not_met: "The automation's conditions did not match this run, so it did nothing.",
  event_not_accepted: 'The automation does not listen for this event name, so it did nothing.',
  automation_paused: 'The automation was paused before this run finished.',
  automation_deleted: 'The automation was deleted before this run finished.',
  cancelled: 'A person stopped this run.',
  engine_error: 'The run could not continue. Quote the run id if you contact support.',
};
const EVENT_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const VARIABLE_NAME = /^[A-Za-z0-9_]{1,64}$/;

const RUN_STATUSES: readonly AutomationRunStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];
const FINAL: readonly AutomationRunStatus[] = ['succeeded', 'failed', 'cancelled'];

export interface FakeAutomationsOptions {
  /** Replace the default `FAKE_AUTOMATIONS`. */
  automations?: Automation[];
  /** The clock for new timestamps. Default `() => new Date()`. */
  now?: () => Date;
  /** Where `automation_run.finished` is recorded. Default: a log of its own. */
  events?: FakeEventLog;
  /** Answer as a server from before `source` and `steps`: see `FakeAutomations.olderServer`. Default false. */
  olderServer?: boolean;
}

/**
 * One step of a run to change (`setRunSteps`): its `index`, and the fields to set. `error_code`
 * takes any string, so a test can script a code a newer API might send.
 */
export type RunStepChange = Partial<Omit<AutomationRunStep, 'index' | 'error_code'>> & {
  index: number;
  error_code?: AutomationRunStepErrorCode | (string & {}) | null;
};

/** Options of `setRunSteps`. */
export interface RunStepsOptions {
  /** When the current wait ends; null when the run is not waiting. Left out: unchanged (null at first). */
  waitingUntil?: Date | string | null;
}

/** Options of `setRunStatus`. */
export interface RunStatusChange {
  /** For `failed` (default `engine_error`) or `cancelled` (default `cancelled`); a code alone takes the API's copy. */
  error?: AutomationRunError | AutomationRunErrorCode;
  /** When it happened. Default: the fake's clock. */
  at?: Date | string;
  /** Steps to change first, as `setRunSteps` does: what became of them before the run moved. */
  steps?: RunStepChange[];
}

/** What a run's start knows about the request (the fakes pass it). */
export interface FakeRunContext {
  /** The identity's capabilities: only an explicit `false` turns `automations` off. */
  capabilities?: Record<string, boolean>;
  /** The `Idempotency-Key` the run was started with (its `automation_run.finished` carries it). */
  idempotencyKey?: string;
  /** As a send's: the same key and body after the 24 h window still answer the original run. */
  sendKey?: string;
  /** The integration starting it (`identity.integration.id`): only it can read the run back. */
  integrationId?: string;
}

/** As the API serves an automation: an empty `event_names` (any name) is `null`. Changes it in place. */
function asServed(automation: Automation): Automation {
  if (Array.isArray(automation.event_names) && automation.event_names.length === 0) automation.event_names = null;
  return automation;
}

/** What only `GET /automations/{id}` serves; the list never does. */
const DETAIL_FIELDS = ['inputs', 'steps', 'ready', 'problems'] as const;
/** What a server from before these fields never sends. */
const NEW_AUTOMATION_FIELDS = ['source', ...DETAIL_FIELDS] as const;
const NEW_RUN_FIELDS = ['steps', 'waiting_until'] as const;

/** A copy of `value` without `fields`, nor any field set to undefined (JSON would not carry it). */
function without<T extends object>(value: T, fields: readonly (keyof T)[]): T {
  const entries = Object.entries(value).filter(([k, v]) => v !== undefined && !fields.includes(k as keyof T));
  return structuredClone(Object.fromEntries(entries)) as T;
}

/** A described automation's run starts with one `pending` entry per `send` or `webhook` step. */
function pendingSteps(automation: Automation): AutomationRunStep[] | undefined {
  return automation.steps?.flatMap((s) =>
    s.kind === 'send' || s.kind === 'webhook'
      ? [
          {
            ...newRunStep(s.index),
            step_id: s.step_id,
            kind: s.kind,
            channel: s.channel,
            connection_name: s.connection?.name || null,
            template_name: s.template?.name ?? null,
          },
        ]
      : [],
  );
}

function newRunStep(index: number): AutomationRunStep {
  return {
    index,
    step_id: null,
    kind: 'send',
    channel: null,
    status: 'pending',
    error_code: null,
    blank: null,
    connection_name: null,
    template_name: null,
  };
}

/** `steps` with `changes` made to the entries they name; an index not there yet is added in order. */
function changeSteps(steps: readonly AutomationRunStep[], changes: readonly RunStepChange[]): AutomationRunStep[] {
  const byIndex = new Map(steps.map((s) => [s.index, s]));
  for (const change of changes) {
    if (!Number.isInteger(change.index) || change.index < 0) {
      throw new RangeError(`A step's index is a whole number from 0, not ${String(change.index)}.`);
    }
    const step = { ...(byIndex.get(change.index) ?? newRunStep(change.index)), ...without(change, []) } as AutomationRunStep;
    if (step.status === 'failed') step.error_code ??= 'step_failed';
    else if (change.error_code != null || change.blank != null) throw new RangeError('An error_code or a blank goes only with status failed.');
    else Object.assign(step, { error_code: null, blank: null });
    byIndex.set(change.index, step);
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

/** What a read of automations or runs knows about the request (the fakes pass it). */
export interface FakeReadContext {
  /** The identity's capabilities: only an explicit `false` turns `automations` off (403). */
  capabilities?: Record<string, boolean>;
  /** The integration reading (`identity.integration.id`): another integration's run is 404. */
  integrationId?: string;
}

function capabilityOff(context: FakeReadContext): FakeRefusal | null {
  return context.capabilities?.automations === false
    ? refuse(403, 'capability_disabled', 'Automations are not enabled for this account.', { capability: 'automations' })
    : null;
}

/** A run body `validateRunBody` passed. */
export interface CheckedRunBody {
  event_name: string;
  variables?: Record<string, string>;
  data?: Record<string, unknown>;
}

/**
 * The request schema's checks on a run body (`{ event_name, variables?, data? }`), made with the
 * scope before the `Idempotency-Key`: 400 `invalid_request` with `details.fields`. `event_name`
 * letters, digits and `. _ : -`, 1 to 128; `variables` at most 50, names `[A-Za-z0-9_]{1,64}`,
 * values text up to 2000; `data` an object of at most 16 KiB as JSON; no other field. Null when
 * it passes.
 */
export function validateRunBody(body: unknown): FakeRefusal | null {
  if (!isObject(body)) return invalidFields(['(body)']);
  const fields: string[] = [];
  if (typeof body.event_name !== 'string' || !EVENT_NAME.test(body.event_name)) fields.push('event_name');
  if (body.variables !== undefined) {
    if (!isObject(body.variables) || Object.keys(body.variables).length > 50) fields.push('variables');
    else {
      for (const [k, v] of Object.entries(body.variables)) {
        if (!VARIABLE_NAME.test(k) || typeof v !== 'string' || v.length > 2000) fields.push(`variables.${k}`);
      }
    }
  }
  if (body.data !== undefined && (!isObject(body.data) || Buffer.byteLength(JSON.stringify(body.data)) > 16 * 1024)) fields.push('data');
  if (Object.keys(body).some((k) => !['event_name', 'variables', 'data'].includes(k))) fields.push('(body)');
  return fields.length > 0 ? invalidFields(fields) : null;
}

/**
 * The automations and runs behind both fakes: `GET /automations` (newest first by creation,
 * keyset paging on (creation time, id), `has_more`), `GET /automations/{id}`, `POST /automations/{id}/runs` and
 * `GET /automation-runs/{id}`. A run is checked in this order: the automation (404), the
 * `automations` capability (403 `capability_disabled`), `active` (422 `validation_failed`,
 * `details.reason` `automation_paused`); accepted, it is `queued`. Tests move it with
 * `setRunStatus`. Every read returns a copy.
 *
 * `source`, `inputs`, `steps`, `ready` and `problems` are served as scripted (`addAutomation`,
 * `updateAutomation`): `source` by the list and the get, the rest by the get alone, as at the API.
 * An automation scripted without them, as every fixture is, is what an older server sends. A run of
 * an automation with `steps` has `steps` too (`setRunSteps`), and so has its finished event.
 */
export class FakeAutomations {
  readonly #initial: Automation[];
  readonly #now: () => Date;
  readonly events: FakeEventLog;
  /**
   * True: the fake answers as a server from before `source`, `inputs`, `steps`, `ready`, `problems`
   * and a run's `steps` and `waiting_until`: none of them is served, nor put in the event of a run
   * that finishes, even where scripted. `automations`, `runs` and `getRun` still show them.
   */
  olderServer: boolean;
  readonly #startsOlder: boolean;
  #automations: Automation[] = [];
  /**
   * automation id -> when it was created (ISO). The API pages on the IMMUTABLE `created_at`, which
   * the wire `Automation` does not carry, so the fake keeps it beside: an automation it starts with
   * was created at its `updated_at`, one added at the clock's time; an edit never moves it.
   */
  readonly #createdAt = new Map<string, string>();
  #runs: AutomationRun[] = [];
  /** run id -> the Idempotency-Key it was started with. */
  readonly #keys = new Map<string, string>();
  /** run id -> the integration that started it. */
  readonly #runIntegrations = new Map<string, string | undefined>();
  /** run id -> the event_name it was started with. */
  readonly #eventNames = new Map<string, string>();
  /** sendKey -> the run it started (never expires, as the API's binding). */
  readonly #bindings = new Map<string, AutomationRun>();
  /** Counters for `addAutomation` and for runs, each from 1 after a reset. */
  #automationIds = 0;
  #runIds = 0;
  /** Whether `events` is this instance's own log (none was given), which `reset()` then empties. */
  readonly #ownsEvents: boolean;

  constructor(options: FakeAutomationsOptions = {}) {
    this.#initial = structuredClone(options.automations ?? (FAKE_AUTOMATIONS as Automation[])).map(asServed);
    this.#now = options.now ?? (() => new Date());
    this.#startsOlder = options.olderServer ?? false;
    this.olderServer = this.#startsOlder;
    this.#ownsEvents = options.events === undefined;
    this.events = options.events ?? new FakeEventLog({ now: this.#now });
    this.reset();
  }

  /**
   * Back to the automations (and `olderServer`) it was built with, no runs, ids restarting. Empties `events` only when
   * it is this instance's own log (a log passed in is the owner's to reset).
   */
  reset(): this {
    this.olderServer = this.#startsOlder;
    this.#automations = structuredClone(this.#initial);
    this.#createdAt.clear();
    for (const a of this.#automations) this.#createdAt.set(a.id, a.updated_at);
    this.#runs = [];
    this.#keys.clear();
    this.#eventNames.clear();
    this.#runIntegrations.clear();
    this.#bindings.clear();
    this.#automationIds = 0;
    this.#runIds = 0;
    if (this.#ownsEvents) this.events.reset();
    return this;
  }

  get automations(): Automation[] {
    return structuredClone(this.#automations);
  }

  /** Every run, oldest first. */
  get runs(): AutomationRun[] {
    return structuredClone(this.#runs);
  }

  getRun(id: string): AutomationRun | undefined {
    const run = this.#runs.find((r) => r.id === id);
    return run === undefined ? undefined : structuredClone(run);
  }

  lastRun(): AutomationRun | undefined {
    const last = this.#runs[this.#runs.length - 1];
    return last === undefined ? undefined : structuredClone(last);
  }

  /** Adds an automation (defaults: active, a fresh UUID id, no event names). Returns a copy. */
  addAutomation(init: Partial<Automation> = {}): Automation {
    let n = ++this.#automationIds;
    while (this.#automations.some((a) => a.id === uuidFor('a0000000', 1_000_000 + n))) n = ++this.#automationIds;
    const automation: Automation = {
      id: uuidFor('a0000000', 1_000_000 + n),
      name: `Fake automation ${n}`,
      status: 'active',
      event_names: null,
      sample_payload: null,
      updated_at: this.#now().toISOString(),
      ...structuredClone(init),
    };
    asServed(automation);
    if (this.#automations.some((a) => a.id === automation.id)) throw new RangeError(`The fake already has ${automation.id}.`);
    this.#automations.push(automation);
    this.#createdAt.set(automation.id, this.#now().toISOString());
    return structuredClone(automation);
  }

  /** Changes an automation (e.g. `{ status: 'paused' }`). Throws for an unknown id. */
  updateAutomation(id: string, patch: Partial<Omit<Automation, 'id'>>): Automation {
    const automation = this.#find(id);
    Object.assign(automation, structuredClone(patch), { updated_at: patch.updated_at ?? this.#now().toISOString() });
    asServed(automation);
    return structuredClone(automation);
  }

  removeAutomation(id: string): this {
    this.#automations.splice(this.#automations.indexOf(this.#find(id)), 1);
    this.#createdAt.delete(id);
    return this;
  }

  /**
   * Changes a run's steps, in any status: each entry names a step by `index` and the fields to set
   * (a step not there yet is added as a `pending` send step); the others stay. `failed` without an
   * `error_code` is `step_failed`, and any other status clears `error_code` and `blank`. Records no
   * event, so on a finished run it is a message that failed later: `automationRuns.get` shows it,
   * the event already recorded does not.
   */
  setRunSteps(id: string, steps: RunStepChange[], options: RunStepsOptions = {}): AutomationRun {
    const run = this.#findRun(id);
    const until = options.waitingUntil === undefined ? run.waiting_until ?? null : options.waitingUntil;
    if (until !== null && FINAL.includes(run.status)) throw new RangeError(`A ${run.status} run is not waiting.`);
    const waitingUntil = until === null ? null : new Date(until).toISOString();
    run.steps = changeSteps(run.steps ?? [], steps);
    run.waiting_until = waitingUntil;
    return structuredClone(run);
  }

  /**
   * Moves a run on: `queued` -> `running` -> `succeeded`, `failed` or `cancelled` (a step may be
   * skipped). A final status sets `finished_at` (and on `failed` / `cancelled` an `error`) and
   * records `automation_run.finished` (data: `id`, `automation_id`, `status`, `error`,
   * `finished_at`, `event_name`, and the run's `steps` and `waiting_until` when it has steps) with
   * the run's `Idempotency-Key`. Its steps still `pending` or `waiting` are then `skipped`. A final
   * run never moves again: that throws.
   */
  setRunStatus(id: string, status: AutomationRunStatus, change: RunStatusChange = {}): AutomationRun {
    const run = this.#findRun(id);
    if (!RUN_STATUSES.includes(status)) throw new RangeError(`Unknown run status ${String(status)}.`);
    if (FINAL.includes(run.status)) throw new RangeError(`A ${run.status} run cannot move to ${status}.`);
    if (status === 'queued' || (status === 'running' && run.status === 'running')) {
      throw new RangeError(`A ${run.status} run cannot move to ${status}.`);
    }
    if (change.error !== undefined && status !== 'failed' && status !== 'cancelled') {
      throw new RangeError('An error goes only with status failed or cancelled.');
    }
    if (change.steps !== undefined) this.setRunSteps(id, change.steps);
    run.status = status;
    if (FINAL.includes(status)) {
      const at = change.at === undefined ? this.#now().toISOString() : new Date(change.at).toISOString();
      run.finished_at = at;
      const error = change.error ?? (status === 'failed' ? 'engine_error' : status === 'cancelled' ? 'cancelled' : undefined);
      if (error !== undefined && !Object.hasOwn(RUN_ERROR_MESSAGES, typeof error === 'string' ? error : error.code)) {
        throw new RangeError(`Unknown run error code ${String(typeof error === 'string' ? error : error.code)}.`);
      }
      run.error = error === undefined ? null : typeof error === 'string' ? { code: error, message: RUN_ERROR_MESSAGES[error] } : error;
      if (run.steps !== undefined) {
        run.steps = run.steps.map((s) => (s.status === 'pending' || s.status === 'waiting' ? { ...s, status: 'skipped' } : s));
        run.waiting_until = null;
      }
      const { steps, waiting_until } = this.#servedRun(run);
      this.events.record(
        'automation_run.finished',
        {
          id: run.id,
          automation_id: run.automation_id,
          status,
          error: run.error,
          finished_at: at,
          event_name: this.#eventNames.get(run.id) ?? null,
          ...(steps === undefined ? {} : { steps, waiting_until }),
        },
        this.#keys.get(run.id) ?? null,
        at,
      );
    }
    return structuredClone(run);
  }

  // ── What the fakes answer ────────────────────────────────────────────────

  /** `GET /automations` (`cursor`, `limit`). */
  listAutomations(query: Record<string, string>, context: FakeReadContext = {}): FakeOutcome<ListResponse<Automation>> {
    const off = capabilityOff(context);
    if (off) return off;
    const fields = queryProblems(query, ['cursor', 'limit']);
    if (query.cursor !== undefined && (query.cursor === '' || query.cursor.length > 1024)) fields.push('cursor');
    if (fields.length > 0) return invalidFields(fields);
    const limit = parseLimit(query.limit)!;
    let after: [string, string] | null = null;
    if (query.cursor !== undefined) {
      after = decodeAutomationsCursor(query.cursor);
      if (after === null) {
        return invalidFields(['cursor'], 'cursor is not valid; pass back a next_cursor exactly as it was returned');
      }
    }
    // Keyed like Master's cursor (`cursor_created_at`: microseconds), so a cursor round-trips. On
    // the creation time, never `updated_at`: an automation edited between pages keeps its place.
    const page = keysetPage(this.#automations, (a) => microsTimestamp(this.#createdAt.get(a.id)!), after, limit);
    return {
      ok: true,
      value: {
        data: page.served.map((a) => without(a, this.olderServer ? NEW_AUTOMATION_FIELDS : DETAIL_FIELDS)),
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      },
    };
  }

  getAutomation(id: string, context: FakeReadContext = {}): FakeOutcome<Automation> {
    const off = capabilityOff(context);
    if (off) return off;
    const automation = this.#automations.find((a) => a.id === id);
    if (automation === undefined) return refuse(404, 'not_found', 'No such automation.');
    return { ok: true, value: without(automation, this.olderServer ? NEW_AUTOMATION_FIELDS : []) };
  }

  getAutomationRun(id: string, context: FakeReadContext = {}): FakeOutcome<AutomationRun> {
    const off = capabilityOff(context);
    if (off) return off;
    const run = this.#runs.find((r) => r.id === id);
    // As the API: a run is the integration's that started it; another integration's is 404.
    const mine = run !== undefined && this.#runIntegrations.get(run.id) === context.integrationId;
    return run && mine ? { ok: true, value: this.#servedRun(run) } : refuse(404, 'not_found', 'No such automation run.');
  }

  /** `POST /automations/{id}/runs` for a body `validateRunBody` passed. */
  startRun(automationId: string, body: CheckedRunBody, context: FakeRunContext = {}): FakeOutcome<AutomationRun> {
    const automation = this.#automations.find((a) => a.id === automationId);
    if (!automation) return refuse(404, 'not_found', 'No such automation.');
    const off = capabilityOff(context);
    if (off) return off;
    if (automation.status !== 'active') {
      return refuse(422, 'validation_failed', 'This automation is paused. Switch it on before starting a run.', {
        reason: AUTOMATION_PAUSED_REASON,
      });
    }
    const bound = context.sendKey === undefined ? undefined : this.#bindings.get(context.sendKey);
    if (bound !== undefined) return { ok: true, value: this.#servedRun(bound), replayed: true };
    let n = ++this.#runIds;
    while (this.#runs.some((r) => r.id === uuidFor('b0000000', n))) n = ++this.#runIds;
    const steps = pendingSteps(automation);
    const run: AutomationRun = {
      id: uuidFor('b0000000', n),
      automation_id: automation.id,
      status: 'queued',
      error: null,
      created_at: this.#now().toISOString(),
      finished_at: null,
      ...(steps === undefined ? {} : { steps, waiting_until: null }),
    };
    this.#runs.push(run);
    if (context.idempotencyKey !== undefined) this.#keys.set(run.id, context.idempotencyKey);
    this.#eventNames.set(run.id, body.event_name);
    this.#runIntegrations.set(run.id, context.integrationId);
    if (context.sendKey !== undefined) this.#bindings.set(context.sendKey, run);
    // As the API: an event name the automation's non-empty event_names does not list is recorded
    // and ends at once, cancelled with event_not_accepted (still a 202).
    const names = automation.event_names;
    if (names !== null && !names.includes(body.event_name)) {
      this.setRunStatus(run.id, 'cancelled', { error: 'event_not_accepted' });
    }
    return { ok: true, value: this.#servedRun(run) };
  }

  #servedRun(run: AutomationRun): AutomationRun {
    return without(run, this.olderServer ? NEW_RUN_FIELDS : []);
  }

  #findRun(id: string): AutomationRun {
    const run = this.#runs.find((r) => r.id === id);
    if (run === undefined) throw new RangeError(`The fake has no automation run ${id}.`);
    return run;
  }

  #find(id: string): Automation {
    const automation = this.#automations.find((a) => a.id === id);
    if (automation === undefined) throw new RangeError(`The fake has no automation ${id}.`);
    return automation;
  }
}
