export {
  MagickVoice,
  DEFAULT_BASE_URL,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  MAX_MAX_RETRIES,
} from './client.js';
export type { ClientOptions, HttpMethod, MagickVoiceClient, RawRequest, RawResponse } from './client.js';
export { Connections, Messages, Templates } from './resources.js';
export type { ConnectionsResource, MessagesResource, Requester, TemplatesResource } from './resources.js';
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
  errorForCode,
  errorFromResponse,
  isKnownErrorCode,
  isRetryableStatus,
} from './errors.js';
export type { AnyErrorCode, ErrorForCodeInit, ErrorFromResponseInput, MagickVoiceErrorInit } from './errors.js';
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
