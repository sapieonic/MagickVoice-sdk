// Runs every language-neutral case in conformance/cases against startFakeServer().
// The format and the runner rules are in conformance/README.md; Python follows the same rules.
import { readFileSync, readdirSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MagickVoice, MagickVoiceConfigError, MagickVoiceError } from '../src/index.js';
import type { AutomationRunError, Me, MessageFailureCode, PagePromise, RequestOptions, RunAutomationParams, SendMessageParams } from '../src/index.js';
import { FAKE_API_KEY, FAKE_IDENTITY, startFakeServer } from '../src/testing/index.js';
import type { FakeServer, RecordedRequest, ScriptedResponse } from '../src/testing/index.js';

interface CaseResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  raw_body?: string;
  delay_ms?: number;
  reset?: boolean;
  stall_body_ms?: number;
  skip_auth?: boolean;
  error_code?: string;
}
interface CaseOptions {
  idempotency_key?: string;
  timeout_ms?: number;
  max_retries?: number;
}
type CaseMethod =
  | 'me'
  | 'post_test_echo'
  | 'list_connections'
  | 'get_connection'
  | 'list_templates'
  | 'get_template'
  | 'send_message'
  | 'get_message'
  | 'list_messages'
  | 'list_automations'
  | 'get_automation'
  | 'run_automation'
  | 'get_automation_run'
  | 'list_events'
  | 'verify_webhook';
interface CaseCall {
  method: CaseMethod;
  body?: unknown;
  params?: Record<string, string | number | boolean>;
  id?: string;
  options?: CaseOptions;
}
interface ConformanceCase {
  name: string;
  description: string;
  request: CaseCall & {
    override_headers?: Record<string, string | null>;
    webhook?: { raw_body: string; headers: Record<string, string>; secret: string; tolerance_sec?: number; now: string };
  };
  setup?: CaseCall[];
  fake_state?: { credits?: number | null; scopes?: string[]; capabilities?: Record<string, boolean> };
  clock_advance_ms?: number;
  after_setup?: {
    credits?: number | null;
    connection_status?: Record<string, 'active' | 'inactive'>;
    message_status?: Record<string, { status: 'sent' | 'delivered' | 'read' | 'failed'; failure?: string }>;
    run_status?: Record<string, { status: 'running' | 'succeeded' | 'failed' | 'cancelled'; error?: { code: string; message: string } }>;
    automations?: Record<string, unknown>[];
    events?: Record<string, unknown>[];
    integration_id?: string;
  };
  expect_fake_state?: { credits?: number | null; message_count?: number };
  client_options?: { api_key?: string; timeout_ms?: number; max_retries?: number };
  server: CaseResponse | CaseResponse[];
  expect:
    | { result: unknown; request_id?: string | null; idempotent_replayed?: boolean }
    | { config_error: true }
    | {
        error: {
          class: string;
          code: string;
          status: number | null;
          retryable: boolean;
          retry_after?: number | null;
          request_id?: string | null;
          details?: Record<string, unknown> | null;
        };
      };
  expect_request_lines?: { method: string; path: string; query: Record<string, string> }[];
  expect_attempts?: number;
  expect_delays_ms?: number[];
  expect_requests?: {
    present?: string[];
    absent?: string[];
    equal?: Record<string, string>;
    match?: Record<string, string>;
    authorized?: boolean;
    same_across_attempts?: string[];
    body_same_across_attempts?: boolean;
  };
}

const ROOT = new URL('../../../conformance/', import.meta.url);
const schema = JSON.parse(readFileSync(new URL('case.schema.json', ROOT), 'utf8')) as object;
const files = readdirSync(new URL('cases/', ROOT))
  .filter((f) => f.endsWith('.json'))
  .sort();
const cases = files.map((file) => ({
  file,
  data: JSON.parse(readFileSync(new URL(`cases/${file}`, ROOT), 'utf8')) as ConformanceCase,
}));

/** The fixed jitter source every runner uses, so backoff waits are exact. */
const RANDOM = 0.5;
/** The fake's fixed clock, so the timestamps it writes are exact. */
const FAKE_NOW = '2026-01-02T00:00:00.000Z';

interface CallResult {
  data: unknown;
  requestId: string | null;
  idempotentReplayed?: boolean;
}

/** One call through the SDK's public method for `call.method` (lists walked to the end). */
async function invoke(mv: MagickVoice, call: ConformanceCase['request'], options: RequestOptions): Promise<CallResult> {
  const walk = async <T>(pager: PagePromise<T>): Promise<CallResult> => {
    const first = await pager;
    const items: T[] = [];
    for await (const item of first) items.push(item);
    return { data: items, requestId: first.requestId };
  };
  const one = <T extends { requestId: string | null }>(r: T): CallResult => ({ data: r, requestId: r.requestId });
  const params = call.params as never;
  switch (call.method) {
    case 'me':
      return one(await mv.me(options));
    case 'post_test_echo': {
      const res = await mv._request({ method: 'POST', path: '/integrations/v1/_test/echo', body: call.body ?? {} }, options);
      return { data: res.data, requestId: res.requestId };
    }
    case 'list_connections':
      return walk(mv.connections.list(params, options));
    case 'list_templates':
      return walk(mv.templates.list(params, options));
    case 'list_messages':
      return walk(mv.messages.list(params, options));
    case 'get_connection':
      return one(await mv.connections.get(call.id!, options));
    case 'get_template':
      return one(await mv.templates.get(call.id!, options));
    case 'get_message':
      return one(await mv.messages.get(call.id!, options));
    case 'list_automations':
      return walk(mv.automations.list(params, options));
    case 'get_automation':
      return one(await mv.automations.get(call.id!, options));
    case 'get_automation_run':
      return one(await mv.automationRuns.get(call.id!, options));
    case 'list_events':
      return walk(mv.events.list(params, options));
    case 'run_automation': {
      const run = await mv.automations.run(call.id!, call.body as RunAutomationParams, options);
      return { data: run, requestId: run.requestId, idempotentReplayed: run.idempotentReplayed };
    }
    case 'verify_webhook': {
      const w = call.webhook!;
      const event = mv.webhooks.verify(w.raw_body, w.headers, w.secret, {
        now: new Date(w.now),
        ...(w.tolerance_sec === undefined ? {} : { toleranceSec: w.tolerance_sec }),
      });
      return { data: event, requestId: null };
    }
    case 'send_message': {
      const sent = await mv.messages.send(call.body as SendMessageParams, options);
      return { data: sent, requestId: sent.requestId, idempotentReplayed: sent.idempotentReplayed };
    }
  }
}

function toScripted(r: CaseResponse): ScriptedResponse {
  return {
    ...(r.status === undefined ? {} : { status: r.status }),
    ...(r.headers === undefined ? {} : { headers: r.headers }),
    ...(r.body === undefined ? {} : { body: r.body }),
    ...(r.raw_body === undefined ? {} : { rawBody: r.raw_body }),
    ...(r.delay_ms === undefined ? {} : { delayMs: r.delay_ms }),
    ...(r.reset === undefined ? {} : { reset: r.reset }),
    ...(r.stall_body_ms === undefined ? {} : { stallBodyMs: r.stall_body_ms }),
    ...(r.skip_auth === undefined ? {} : { skipAuth: r.skip_auth }),
  };
}

/**
 * The `override_headers` runner hook: a fetch that replaces headers on every attempt after the
 * SDK built the request (null removes one), so a case can send what the SDK never would.
 */
function overridingFetch(overrides: Record<string, string | null>): typeof fetch {
  return (input, init = {}) => {
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    return fetch(input, { ...init, headers });
  };
}

function toRequestOptions(o: CaseOptions | undefined): RequestOptions {
  return {
    ...(o?.idempotency_key === undefined ? {} : { idempotencyKey: o.idempotency_key }),
    ...(o?.timeout_ms === undefined ? {} : { timeoutMs: o.timeout_ms }),
    ...(o?.max_retries === undefined ? {} : { maxRetries: o.max_retries }),
  };
}

let server: FakeServer;
/** Added to the fake's fixed clock; 0 at the start of every case (`clock_advance_ms`). */
let clockOffsetMs = 0;
beforeAll(async () => {
  server = await startFakeServer({ now: () => new Date(Date.parse(FAKE_NOW) + clockOffsetMs) });
});
afterAll(async () => {
  await server.close();
});

describe('conformance case files', () => {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
  const validate = ajv.compile(schema);

  it('there are cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
  });

  it('a server step with error_code takes no other field (the runner would drop it)', () => {
    const base = { name: 'x', description: 'x', request: { method: 'me' }, expect: { result: {} } };
    expect(validate({ ...base, server: { error_code: 'rate_limited' } })).toBe(true);
    for (const extra of [{ status: 503 }, { headers: { 'retry-after': '3' } }, { delay_ms: 10 }, { reset: true }, { skip_auth: true }]) {
      expect(validate({ ...base, server: [{ error_code: 'rate_limited', ...extra }] }), JSON.stringify(extra)).toBe(false);
    }
  });

  it.each(cases)('$file matches case.schema.json and its name', ({ file, data }) => {
    const valid = validate(data);
    expect(validate.errors ?? [], file).toEqual([]);
    expect(valid).toBe(true);
    expect(`${data.name}.json`).toBe(file);
  });
});

describe('conformance', () => {
  it.each(cases)('$data.name', async ({ data: c }) => {
    server.reset();
    clockOffsetMs = 0;
    if (c.fake_state?.credits !== undefined) server.messaging.setCredits(c.fake_state.credits);
    const identity = structuredClone(FAKE_IDENTITY) as Me;
    identity.capabilities = { ...identity.capabilities, ...c.fake_state?.capabilities };
    if (c.fake_state?.scopes !== undefined) identity.scopes = c.fake_state.scopes as Me['scopes'];
    server.setIdentity(identity);
    const steps = Array.isArray(c.server) ? c.server : [c.server];
    for (const step of steps) {
      if (step.error_code === undefined) server.enqueue(toScripted(step));
      else if (Object.keys(step).length !== 1) throw new Error(`${c.name}: a step with error_code takes no other field`);
      else server.enqueueError(step.error_code);
    }

    const delays: number[] = [];
    const mv = new MagickVoice(c.client_options?.api_key ?? FAKE_API_KEY, {
      baseUrl: server.url,
      ...(c.request.override_headers === undefined ? {} : { fetch: overridingFetch(c.request.override_headers) }),
      ...(c.client_options?.timeout_ms === undefined ? {} : { timeoutMs: c.client_options.timeout_ms }),
      ...(c.client_options?.max_retries === undefined ? {} : { maxRetries: c.client_options.max_retries }),
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => RANDOM,
    });
    for (const call of c.setup ?? []) {
      // Setup outcomes are not checked (a setup send may be refused on purpose).
      await invoke(mv, call, toRequestOptions(call.options)).catch(() => undefined);
    }
    clockOffsetMs += c.clock_advance_ms ?? 0;
    if (c.after_setup?.credits !== undefined) server.messaging.setCredits(c.after_setup.credits);
    for (const [id, status] of Object.entries(c.after_setup?.connection_status ?? {})) {
      server.messaging.updateConnection(id, { status });
    }
    for (const [id, move] of Object.entries(c.after_setup?.message_status ?? {})) {
      server.messaging.setMessageStatus(id, move.status, move.failure === undefined ? {} : { failure: move.failure as MessageFailureCode });
    }
    for (const [id, move] of Object.entries(c.after_setup?.run_status ?? {})) {
      server.automationState.setRunStatus(id, move.status, move.error === undefined ? {} : { error: move.error as AutomationRunError });
    }
    for (const automation of c.after_setup?.automations ?? []) server.automationState.addAutomation(automation);
    if (c.after_setup?.integration_id !== undefined) {
      identity.integration = { ...identity.integration, id: c.after_setup.integration_id };
      server.setIdentity(identity);
    }
    for (const event of c.after_setup?.events ?? []) server.eventLog.add(event);
    const before = server.requests.length;
    delays.length = 0;

    let result: CallResult | undefined;
    let error: unknown;
    try {
      result = await invoke(mv, c.request, toRequestOptions(c.request.options));
    } catch (err) {
      error = err;
    }

    if ('result' in c.expect) {
      expect(error, 'expected a result, got an error').toBeUndefined();
      expect(result!.data).toEqual(c.expect.result);
      if (c.expect.request_id !== undefined) expect(result!.requestId).toBe(c.expect.request_id);
      if (c.expect.idempotent_replayed !== undefined) expect(result!.idempotentReplayed).toBe(c.expect.idempotent_replayed);
    } else if ('config_error' in c.expect) {
      expect(result, 'expected a config error, got a result').toBeUndefined();
      expect(error).toBeInstanceOf(MagickVoiceConfigError);
      expect(error).not.toBeInstanceOf(MagickVoiceError);
    } else {
      const want = c.expect.error;
      expect(result, 'expected an error, got a result').toBeUndefined();
      expect(error).toBeInstanceOf(MagickVoiceError);
      const got = error as MagickVoiceError;
      expect(got.constructor.name).toBe(want.class);
      expect(got.name).toBe(want.class);
      expect(got.code).toBe(want.code);
      expect(got.status).toBe(want.status);
      expect(got.retryable).toBe(want.retryable);
      if (want.retry_after !== undefined) expect(got.retryAfter).toBe(want.retry_after);
      if (want.request_id !== undefined) expect(got.requestId).toBe(want.request_id);
      if (want.details !== undefined) expect(got.details).toEqual(want.details);
    }

    if (c.expect_fake_state?.credits !== undefined) expect(server.messaging.credits, 'credits').toBe(c.expect_fake_state.credits);
    if (c.expect_fake_state?.message_count !== undefined) expect(server.messaging.messages, 'messages').toHaveLength(c.expect_fake_state.message_count);
    const requests: RecordedRequest[] = server.requests.slice(before);
    if (c.expect_request_lines !== undefined) {
      expect(requests.map((r) => ({ method: r.method, path: r.path, query: r.query }))).toEqual(c.expect_request_lines);
    }
    if (c.expect_attempts !== undefined) expect(requests).toHaveLength(c.expect_attempts);
    if (c.expect_delays_ms !== undefined) expect(delays).toEqual(c.expect_delays_ms);
    const checks = c.expect_requests;
    if (checks) {
      expect(requests.length).toBeGreaterThan(0);
      for (const req of requests) {
        if (checks.authorized !== undefined) expect(req.authorized, 'authorized').toBe(checks.authorized);
        for (const name of checks.present ?? []) expect(req.headers[name], name).toBeDefined();
        for (const name of checks.absent ?? []) expect(req.headers[name], name).toBeUndefined();
        for (const [name, value] of Object.entries(checks.equal ?? {})) expect(req.headers[name], name).toBe(value);
        for (const [name, pattern] of Object.entries(checks.match ?? {})) expect(req.headers[name], name).toMatch(new RegExp(pattern));
      }
      for (const name of checks.same_across_attempts ?? []) {
        const values = new Set(requests.map((r) => r.headers[name]));
        expect(values.size, `${name} identical on every attempt`).toBe(1);
        expect([...values][0], name).toBeDefined();
      }
      if (checks.body_same_across_attempts) expect(new Set(requests.map((r) => r.body)).size).toBe(1);
    }
  });
});
