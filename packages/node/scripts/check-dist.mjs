// Loads the built package the way consumers do (by name, through the exports map) in both
// module systems and checks the two entries share one set of error classes. Run after build.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const require = createRequire(import.meta.url);

const esm = await import('@magickvoice/sdk');
const esmTesting = await import('@magickvoice/sdk/testing');
const cjs = require('@magickvoice/sdk');
const cjsTesting = require('@magickvoice/sdk/testing');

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
    'Page', 'PagePromise', 'paginate',
  ]) {
    assert.equal(typeof sdk[name], 'function', `${label}: ${name}`);
  }
  assert.equal(typeof testing.FakeMagickVoice, 'function', `${label}: FakeMagickVoice`);
  assert.equal(typeof testing.startFakeServer, 'function', `${label}: startFakeServer`);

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
assert.deepEqual(pkg.dependencies ?? {}, {}, 'zero runtime dependencies');
console.log(`check:dist passed (${checks} module systems)`);
