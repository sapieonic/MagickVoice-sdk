export {
  MagickVoice,
  DEFAULT_BASE_URL,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  MAX_MAX_RETRIES,
} from './client.js';
export type { ClientOptions, HttpMethod, ListOptions, MagickVoiceClient, RawRequest, RawResponse } from './client.js';
export { AutomationRuns, Automations, Connections, Events, Messages, Templates } from './resources.js';
export type {
  AutomationRunsResource,
  AutomationsResource,
  ConnectionsResource,
  EventsResource,
  MessagesResource,
  Requester,
  TemplatesResource,
} from './resources.js';
export {
  DEFAULT_WEBHOOK_TOLERANCE_SEC,
  MAX_WEBHOOK_SIGNATURES,
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  isAutomationRunFinishedEvent,
  isMessageEvent,
  webhooks,
} from './webhooks.js';
export type { WebhookHeaders, WebhookVerifyOptions, WebhooksResource } from './webhooks.js';
export { SEND_MESSAGE_VALIDATION_REASONS } from './types.js';
export {
  APIConnectionError,
  APIError,
  APITimeoutError,
  AuthenticationError,
  ConflictError,
  ERROR_CODES,
  InsufficientCreditsError,
  MagickVoiceConfigError,
  MagickVoiceError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ValidationError,
  WEBHOOK_SIGNATURE_ERROR_CODES,
  WebhookSignatureError,
  errorForCode,
  errorFromResponse,
  isKnownErrorCode,
  isRetryableStatus,
} from './errors.js';
export type {
  AnyErrorCode,
  ErrorForCodeInit,
  ErrorFromResponseInput,
  MagickVoiceErrorInit,
  WebhookSignatureErrorCode,
} from './errors.js';
export { Page, PagePromise, paginate } from './pagination.js';
export type { PageFetcher } from './pagination.js';
export {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  MAX_RETRY_AFTER_SECONDS,
  parseRetryAfter,
  retryDelayMs,
} from './retry.js';
export type {
  Automation,
  AutomationRun,
  AutomationRunError,
  AutomationRunErrorCode,
  AutomationRunFinishedEvent,
  AutomationRunStatus,
  AutomationStatus,
  EventType,
  ListAutomationsParams,
  ListEventsParams,
  MagickVoiceEvent,
  MessageEvent,
  MessageEventData,
  MessageEventType,
  RunAutomationParams,
  StartedAutomationRun,
  UnknownEvent,
  Channel,
  ClientErrorCode,
  Connection,
  ErrorCode,
  ErrorEnvelope,
  ListConnectionsParams,
  ListMessagesParams,
  ListResponse,
  ListTemplatesParams,
  Me,
  Message,
  MessageFailure,
  MessageFailureCode,
  MessageStatus,
  RequestOptions,
  Scope,
  SendMessageParams,
  SendMessageTemplate,
  SendMessageValidationDetails,
  SendMessageValidationReason,
  SentMessage,
  Template,
  TemplateComponent,
  TemplateParameter,
  TemplateStatus,
  WithRequestId,
} from './types.js';
export { VERSION } from './version.js';
export type { components, paths, operations } from './generated/v1.js';
