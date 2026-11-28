export { FakeMagickVoice } from './fake-client.js';
export type { FakeCall, FakeMagickVoiceOptions } from './fake-client.js';
export { FAKE_API_KEY, FAKE_IDENTITY, createFakeHandler, redactKey, startFakeServer } from './server.js';
export type {
  FakeHandler,
  FakeServer,
  FakeServerOptions,
  RecordedRequest,
  ScriptedError,
  ScriptedResponse,
} from './server.js';
