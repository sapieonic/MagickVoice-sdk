// ─────────────────────────────────────────────────────────────────────────────────────────────────
// HAND-WRITTEN TYPES, TEMPORARY. The v1 spec in `spec/integrations-v1.yaml` does not describe the
// phase 3 routes yet (automations, automation runs, events, signed deliveries). Until MagickVoice
// (Master) publishes its generated spec with them and it is copied here unchanged (`npm run
// generate`), these types follow the agreed contract. When the spec lands, each type below becomes
// an alias of its generated schema in `types.ts` and this file is deleted; the compile-time checks
// there then pin the lists below to the spec.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

import type { MessageFailureCode, MessageStatus } from './types.js';

/** The scope that reads automations and their runs, not yet in the spec's `Scope` enum. */
export type AutomationsReadScope = 'automations.read';

/** An automation's state: only an `active` one can be run. */
export type AutomationStatus = 'active' | 'paused' | 'draft';

/** One of the key account's automations that start on the generic `external.event` trigger. */
export interface Automation {
  id: string;
  name: string;
  status: AutomationStatus;
  /** The event names the automation says it expects, when it names any. */
  event_names?: string[] | null;
  /** An example of the `data` it expects, when it has one. */
  sample_payload?: Record<string, unknown> | null;
  updated_at: string;
}

/** `queued` -> `running` -> `succeeded`, `failed` or `cancelled` (the last three are final). */
export type AutomationRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** Why a run failed or was cancelled. Branch on `code`, never on `message`. */
export interface AutomationRunError {
  code: string;
  message: string;
}

/** One run of an automation. */
export interface AutomationRun {
  id: string;
  automation_id: string;
  status: AutomationRunStatus;
  error?: AutomationRunError | null;
  created_at: string;
  finished_at?: string | null;
}

/** The body of `automations.run`. */
export interface RunAutomationParams {
  /** Whatever names the event on the caller's side, e.g. `call.dispositioned`. */
  event_name: string;
  /** Values for the automation's variables. */
  variables?: Record<string, string>;
  /** The event's own data. */
  data?: Record<string, unknown>;
}

/** Paging of `automations.list` (`cursor`, `limit`). */
export interface ListAutomationsParams {
  cursor?: string;
  limit?: number;
}

/** Paging of `events.list`: `after` (a `next_cursor` from an earlier page) and `limit`. */
export interface ListEventsParams {
  after?: string;
  limit?: number;
}

/** The message events. */
export type MessageEventType = 'message.sent' | 'message.delivered' | 'message.read' | 'message.failed';
/** Every event type this SDK knows. A newer API may send others (`UnknownEvent`). */
export type EventType = MessageEventType | 'automation_run.finished';

/** What every event carries. */
interface EventEnvelope {
  /** Unique: the key to de-duplicate on (delivery is at least once). */
  id: string;
  occurred_at: string;
  account_id: string;
  /**
   * The `Idempotency-Key` of the request the event is about: a message's send, an automation
   * run's start.
   */
  idempotency_key: string | null;
}

/** The message projection a `message.*` event carries. */
export interface MessageEventData {
  id: string;
  status: MessageStatus;
  to: string;
  /** Set on `message.failed`. */
  failure?: { code: MessageFailureCode; message?: string } | null;
  [field: string]: unknown;
}

/** `message.sent`, `message.delivered`, `message.read` or `message.failed`. */
export interface MessageEvent extends EventEnvelope {
  type: MessageEventType;
  version: 1;
  data: MessageEventData;
}

/** `automation_run.finished`: a run reached a final status. */
export interface AutomationRunFinishedEvent extends EventEnvelope {
  type: 'automation_run.finished';
  version: 1;
  data: {
    id: string;
    automation_id: string;
    status: Extract<AutomationRunStatus, 'succeeded' | 'failed' | 'cancelled'>;
    error?: AutomationRunError | null;
    finished_at?: string | null;
    [field: string]: unknown;
  };
}

/** An event of a type or version this SDK does not know (a newer API's): accept it, ignore it. */
export interface UnknownEvent extends EventEnvelope {
  type: string;
  version: number;
  data: unknown;
}

/**
 * Every event, as `webhooks.verify` returns it and `events.list` pages it. Narrow with
 * `isMessageEvent` / `isAutomationRunFinishedEvent` (a plain `event.type` check cannot rule out
 * `UnknownEvent`, whose `type` is any string).
 */
export type MagickVoiceEvent = MessageEvent | AutomationRunFinishedEvent | UnknownEvent;
