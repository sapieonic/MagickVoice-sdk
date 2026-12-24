// Loads the built package the way consumers do (by name, through the exports map) in both
// module systems and checks the two entries share one set of error classes. Run after build.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const require = createRequire(import.meta.url);

const esm = await import('@magick-comms/sdk');
const esmTesting = await import('@magick-comms/sdk/testing');
const cjs = require('@magick-comms/sdk');
const cjsTesting = require('@magick-comms/sdk/testing');

let checks = 0;
for (const [label, sdk, testing] of [
  ['esm', esm, esmTesting],
  ['cjs', cjs, cjsTesting],
]) {
  assert.equal(typeof sdk.MagickVoice, 'function', `${label}: MagickVoice`);
  assert.equal(sdk.VERSION, pkg.version, `${label}: VERSION matches package.json`);
  for (const name of [
    'MagickVoiceError', 'APIError', 'AuthenticationError', 'PermissionDeniedError',
    'InsufficientCreditsError', 'ValidationError', 'NotFoundError', 'RateLimitError',
    'ConflictError', 'APIConnectionError', 'APITimeoutError', 'MagickVoiceConfigError',
    'Page', 'PagePromise', 'paginate', 'Connections', 'Templates', 'Messages',
    'Automations', 'AutomationRuns', 'Events', 'WebhookSignatureError', 'isMessageEvent',
    'isAutomationRunFinishedEvent',
  ]) {
    assert.equal(typeof sdk[name], 'function', `${label}: ${name}`);
  }
  assert.equal(typeof testing.FakeMagickVoice, 'function', `${label}: FakeMagickVoice`);
  assert.equal(typeof testing.startFakeServer, 'function', `${label}: startFakeServer`);
  assert.equal(typeof testing.FakeMessaging, 'function', `${label}: FakeMessaging`);
  assert.equal(typeof testing.FakeAutomations, 'function', `${label}: FakeAutomations`);
  assert.equal(typeof testing.FakeEventLog, 'function', `${label}: FakeEventLog`);

  // A signed delivery from the testing entry verifies with the main entry; a changed body throws its class.
  const event = { id: 'evt_1', type: 'call.custom', version: 1, occurred_at: '2026-01-02T00:00:00.000Z', account_id: 'acc', idempotency_key: null, data: {} };
  const delivery = testing.signedDelivery(event, testing.FAKE_WEBHOOK_SECRET);
  assert.deepEqual(sdk.webhooks.verify(delivery.rawBody, delivery.headers, testing.FAKE_WEBHOOK_SECRET), event, `${label}: webhooks.verify`);
  assert.throws(
    () => sdk.webhooks.verify(`${delivery.rawBody} `, delivery.headers, testing.FAKE_WEBHOOK_SECRET),
    (err) => err instanceof sdk.WebhookSignatureError && err instanceof sdk.MagickVoiceError && err.code === 'mismatch',
  );
  assert.ok(sdk.SEND_MESSAGE_VALIDATION_REASONS.includes('missing_variables'), `${label}: SEND_MESSAGE_VALIDATION_REASONS`);

  // The testing entry must throw the main entry's classes (one copy, so instanceof holds).
  const fake = new testing.FakeMagickVoice().failNext('rate_limited', { retryAfter: 2 });
  await assert.rejects(fake.me(), (err) => err instanceof sdk.RateLimitError && err.retryAfter === 2);

  // A real round trip against the fake server.
  const server = await testing.startFakeServer();
  try {
    const mv = new sdk.MagickVoice(testing.FAKE_API_KEY, { baseUrl: server.url });
    const me = await mv.me();
    assert.equal(me.integration.id, testing.FAKE_IDENTITY.integration.id);
    assert.equal(server.requests[0].headers['user-agent'], `magickvoice-node/${pkg.version}`);
    // Messaging: a send and its replay, and a 422 thrown as the main entry's class.
    const body = { connection_id: testing.FAKE_CONNECTIONS[0].id, to: '+919876543210', template: { name: 'welcome', language: 'en' } };
    const sent = await mv.messages.send(body, { idempotencyKey: `dist-${label}` });
    const again = await mv.messages.send(body, { idempotencyKey: `dist-${label}` });
    assert.equal(again.id, sent.id);
    assert.equal(again.idempotentReplayed, true, `${label}: replay`);
    await assert.rejects(
      mv.messages.send({ ...body, template: { name: 'nope', language: 'en' } }),
      (err) => err instanceof sdk.ValidationError && err.details.reason === 'template_not_found',
    );
    let n = 0;
    for await (const _c of mv.connections.list({ limit: 1 })) n += 1;
    assert.equal(n, testing.FAKE_CONNECTIONS.length, `${label}: auto-paging`);
    // Phase 3: a run, its finish, and the event feed paged with after.
    // An event name the automation listens for, then the moves the API makes: running, then succeeded.
    const run = await mv.automations.run(testing.FAKE_AUTOMATIONS[0].id, { event_name: 'call.dispositioned' }, { idempotencyKey: `run-${label}` });
    assert.equal(run.status, 'queued', `${label}: automations.run`);
    server.automationState.setRunStatus(run.id, 'running');
    server.automationState.setRunStatus(run.id, 'succeeded');
    assert.equal((await mv.automationRuns.get(run.id)).status, 'succeeded', `${label}: automationRuns.get`);
    const types = [];
    for await (const e of mv.events.list({ limit: 1 })) types.push(e.type);
    assert.deepEqual(types, ['automation_run.finished'], `${label}: events.list`);
  } finally {
    await server.close();
  }
  checks += 1;
  console.log(`dist ${label}: ok`);
}

assert.equal(esm.MagickVoice === cjs.MagickVoice, false, 'esm and cjs are separate builds');
// Dual-package hazard: an error from one build must still pass instanceof against the other.
const fromCjs = cjs.errorForCode('rate_limited');
const fromEsm = esm.errorForCode('capability_disabled');
assert.ok(fromCjs instanceof esm.RateLimitError && fromCjs instanceof esm.MagickVoiceError, 'cjs error instanceof esm class');
assert.ok(fromEsm instanceof cjs.PermissionDeniedError && !(fromEsm instanceof cjs.RateLimitError), 'esm error instanceof cjs class');
assert.ok(new cjs.WebhookSignatureError('expired') instanceof esm.WebhookSignatureError, 'cjs WebhookSignatureError instanceof esm class');
assert.deepEqual(pkg.dependencies ?? {}, {}, 'zero runtime dependencies');
console.log(`check:dist passed (${checks} module systems)`);
