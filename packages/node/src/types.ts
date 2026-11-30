import type { components, operations } from './generated/v1.js';

type Schemas = components['schemas'];
type Query<Op extends keyof operations> = NonNullable<operations[Op]['parameters']['query']>;

/** GET /integrations/v1/me: who this integration key is. */
export type Me = Schemas['Me'];
/** A permission scope an integration key holds. */
export type Scope = Schemas['Scope'];
/** The closed list of error codes the v1 API sends. */
export type ErrorCode = Schemas['ErrorCode'];
/** The v1 error envelope. */
export type ErrorEnvelope = Schemas['ErrorEnvelope'];

/** One of the account's messaging connections (a sending number). */
export type Connection = Schemas['Connection'];
/** A messaging channel: `whatsapp` (a Business number, templates) or `whatsapp_personal` (free text). */
export type Channel = Schemas['Channel'];
/** A message template, with the parameters it requires. */
export type Template = Schemas['Template'];
/** One parameter a template requires; its `variable` is the key to use in `template.variables`. */
export type TemplateParameter = Schemas['TemplateParameter'];
export type TemplateStatus = Template['status'];
/** One message sent through v1. */
export type Message = Schemas['Message'];
/** `queued` -> `sent` -> `delivered` -> `read`, or `failed`. */
export type MessageStatus = Message['status'];
/** Set on a `failed` message. */
export type MessageFailure = NonNullable<Message['failure']>;
export type MessageFailureCode = MessageFailure['code'];

type SendMessageRequest = Schemas['SendMessageRequest'];
type SendMessageTemplateBody = NonNullable<SendMessageRequest['template']>;
/** The raw parameter form of a template (media or location parameters). */
export type TemplateComponent = Schemas['TemplateComponent'];
/** `template` in a send: `variables` (keyed by each parameter's `variable`) or `components`, not both. */
export type SendMessageTemplate = Omit<SendMessageTemplateBody, 'variables' | 'components'> &
  (
    | { variables?: SendMessageTemplateBody['variables']; components?: never }
    | { components: NonNullable<SendMessageTemplateBody['components']>; variables?: never }
  );
/** The body of `messages.send`: `connection_id`, `to` (E.164), and exactly one of `template` or `text`. */
export type SendMessageParams = Omit<SendMessageRequest, 'template' | 'text'> &
  ({ template: SendMessageTemplate; text?: never } | { text: string; template?: never });

/** Filters of `connections.list` (plus `cursor`, `limit`). */
export type ListConnectionsParams = Query<'listConnections'>;
/** Filters of `templates.list` (plus `cursor`, `limit`). */
export type ListTemplatesParams = Query<'listTemplates'>;
/** Filters of `messages.list` (plus `cursor`, `limit`). */
export type ListMessagesParams = Query<'listMessages'>;

/** `details.reason` of a 422 `validation_failed` from `messages.send` (the spec's enum). */
export type SendMessageValidationReason = Schemas['SendMessageValidationReason'];
/** `details` of a 422 `validation_failed` from `messages.send`: `reason`, and `field` / `variables` when they apply. */
export type SendMessageValidationDetails = Schemas['SendMessageValidationDetails'];

/**
 * Every `SendMessageValidationReason`, at run time. The compile-time checks below fail the build
 * when the generated enum and this list differ, so it follows the spec on every sync. A reason
 * a newer API adds still arrives (as a string) in `err.details.reason`.
 */
export const SEND_MESSAGE_VALIDATION_REASONS = [
  'template_not_found',
  'template_not_approved',
  'missing_variables',
  'unknown_variables',
  'components_required',
  'template_not_supported',
  'text_not_supported',
  'connection_inactive',
  'rejected_by_provider',
] as const satisfies readonly SendMessageValidationReason[];
type MissingReason = Exclude<SendMessageValidationReason, (typeof SEND_MESSAGE_VALIDATION_REASONS)[number]>;
type AssertNever<T extends never> = T;
// Fails to compile when the spec adds a reason this list lacks.
export type _EveryReasonListed = AssertNever<MissingReason>;

/** Codes the SDK itself produces; the API never sends these. */
export type ClientErrorCode = 'connection_error' | 'timeout' | 'unexpected_response';

/** Every v1 list returns this shape; `next_cursor` is null on the last page. */
export interface ListResponse<T> {
  data: T[];
  next_cursor: string | null;
}

/** A response body with the request id of the response that carried it (non-enumerable). */
export type WithRequestId<T> = T & { readonly requestId: string | null };

/**
 * What `messages.send` resolves to: the `Message`, plus (non-enumerable, so the object still
 * deep-equals the body) the request id, whether the API answered with a stored replay
 * (`Idempotent-Replayed: true`), and the `Idempotency-Key` the call sent.
 */
export type SentMessage = WithRequestId<Message> & {
  readonly idempotentReplayed: boolean;
  readonly idempotencyKey: string;
};

/** Options every SDK method takes. */
export interface RequestOptions {
  /**
   * Sent as `Idempotency-Key`. POSTs get a generated one when this is absent; the same key is
   * resent on every retry of the call. 1 to 255 printable ASCII characters.
   */
  idempotencyKey?: string;
  /** Per-attempt timeout for this call, in milliseconds. */
  timeoutMs?: number;
  /** Retries for this call (0 makes exactly one attempt). */
  maxRetries?: number;
  /** Aborts the call, including any wait between retries. */
  signal?: AbortSignal;
}
