# Changelog

## [0.4.1](https://github.com/sapieonic/MagickVoice-sdk/compare/node-v0.4.0...node-v0.4.1) (2026-12-26)


### Bug Fixes

* **node:** default to the production API host, https://appi.magickvoice.com ([#10](https://github.com/sapieonic/MagickVoice-sdk/issues/10)) ([28e0282](https://github.com/sapieonic/MagickVoice-sdk/commit/28e0282147444b1dcfde312eaa5f9dde16de79db))

## [0.4.0](https://github.com/sapieonic/MagickVoice-sdk/compare/node-v0.3.0...node-v0.4.0) (2026-12-25)


### Features

* **node:** what an automation does, and what became of each step of a run ([#8](https://github.com/sapieonic/MagickVoice-sdk/issues/8)) ([4057b90](https://github.com/sapieonic/MagickVoice-sdk/commit/4057b9097f6372875e403b69b52d584935084818))

## [0.3.0](https://github.com/sapieonic/MagickVoice-sdk/compare/node-v0.2.0...node-v0.3.0) (2026-12-24)


### ⚠ BREAKING CHANGES

* **node:** the package is `@magick-comms/sdk` (was `@magickvoice/sdk`, never published to npm); update imports, `/testing` included.

### Features

* **node:** rename to @magick-comms/sdk and publish it to npm on release ([#6](https://github.com/sapieonic/MagickVoice-sdk/issues/6)) ([251c1d9](https://github.com/sapieonic/MagickVoice-sdk/commit/251c1d9fc26859d1ca743a758c445556938b6ca6))

## [0.2.0](https://github.com/sapieonic/MagickVoice-sdk/compare/node-v0.1.0...node-v0.2.0) (2026-12-01)


### ⚠ BREAKING CHANGES

* **node:** in `@magickvoice/sdk/testing`, `FakeMethod` `'messages.retrieve'` is now `'messages.get'`; `failNext` throws for an unknown `method`; `FAKE_IDENTITY.scopes` adds `automations.read`, `automations.trigger` and `events.read`. `MagickVoiceClient` gained `automations`, `automationRuns`, `events` and `webhooks`, so a hand-written implementation of it must add them.
* **node:** `messages.retrieve` is removed; call `messages.get` instead.

### Features

* **node:** automations, automation runs, the event feed and webhooks.verify ([c2612ec](https://github.com/sapieonic/MagickVoice-sdk/commit/c2612ec20f1d3ef95feeb8dba3f58492e92d4b33))
* **node:** connections, templates and messages (WhatsApp) ([#3](https://github.com/sapieonic/MagickVoice-sdk/issues/3)) ([d644880](https://github.com/sapieonic/MagickVoice-sdk/commit/d644880a74340e431786c055d3db162357cdfe7d))
* **node:** follow Master's phase 3 schemas in the fakes and types ([7503724](https://github.com/sapieonic/MagickVoice-sdk/commit/75037249046b6a4814ab75c3434a40822832e6ac))
* **node:** rename messages.retrieve to messages.get ([2e04def](https://github.com/sapieonic/MagickVoice-sdk/commit/2e04def2742f0b3de8340f1218ba798c12b62183))


### Bug Fixes

* **node:** an automation run is readable only by the integration that started it ([59f332d](https://github.com/sapieonic/MagickVoice-sdk/commit/59f332d08b73eb0814bfd650b9b0d76187d5a8a3))
* **node:** FakeMagickVoice.failNext refuses a method it does not have ([3c7a2d5](https://github.com/sapieonic/MagickVoice-sdk/commit/3c7a2d5f030fe69c0cf7e73a07814110ba278fe8))
* **node:** setMessageStatus sets only the new status's timestamp ([f325833](https://github.com/sapieonic/MagickVoice-sdk/commit/f325833a93a6e73659e8393b6de757cf309701e9))
* **node:** the fake refuses a blank limit on /events, as Master does ([52b5467](https://github.com/sapieonic/MagickVoice-sdk/commit/52b54675d944bf55acad2c9f95d0c898f059f252))
* **node:** the fake server's setIdentity moves the account events carry ([480ca2f](https://github.com/sapieonic/MagickVoice-sdk/commit/480ca2fab658b6974fcf58956f31e1e8db1c9fb4))
* **node:** the fake serves an expired after cursor instead of refusing it ([f63eb6e](https://github.com/sapieonic/MagickVoice-sdk/commit/f63eb6e6d269211d3bcd20631afff27a9562bb82))
* **node:** the fakes cancel a run Master would not accept, and gate the reads ([7d0eaac](https://github.com/sapieonic/MagickVoice-sdk/commit/7d0eaac25c44b32c1f6d834b6dc16a0a3e2c0656))
* **node:** the fakes issue and check automations cursors as Master does ([0729c72](https://github.com/sapieonic/MagickVoice-sdk/commit/0729c72bd38f08e943205d11882de1d106dbabcf))
* **node:** the fakes page automations by creation, as Master does ([74d5289](https://github.com/sapieonic/MagickVoice-sdk/commit/74d5289006e80c858f17462f14197b9d432cd7eb))
* **node:** the fakes read a blank events limit as unset, as Master does ([a9d4c53](https://github.com/sapieonic/MagickVoice-sdk/commit/a9d4c53301632473d9b974998bac132bfdb545b7))
* **node:** the fakes serve an empty event_names as null, as Master does ([a72bce4](https://github.com/sapieonic/MagickVoice-sdk/commit/a72bce40f8d889ad48c57ea86bb88de962648a77))
* **node:** the fakes serve no draft automation, as Master serves none ([7cc3547](https://github.com/sapieonic/MagickVoice-sdk/commit/7cc3547ebb066a51728c4e41b8b22cb9017582c0))
* **node:** the fakes' paused-run 422 says Master's sentence ([64d9251](https://github.com/sapieonic/MagickVoice-sdk/commit/64d92518a219b4075ea1762af0bdb30f2efd68ff))
* **node:** the fakes' run and automation ids, and a standalone fake's own event log, reset ([0d6ac22](https://github.com/sapieonic/MagickVoice-sdk/commit/0d6ac22ef3264e8030222eb013003ad3c2e96989))
* **node:** webhooks.verify checks the envelope's base shape, not data per type ([aced262](https://github.com/sapieonic/MagickVoice-sdk/commit/aced262c360e16fd2cc3a61850422e552c907983))
* **node:** webhooks.verify refuses a now that is not a Date with MagickVoiceConfigError ([e6ecf85](https://github.com/sapieonic/MagickVoice-sdk/commit/e6ecf8546eadeb19c00571b37442c59154c98844))

## [0.1.0](https://github.com/sapieonic/MagickVoice-sdk/compare/node-v0.1.0...node-v0.1.0) (2026-11-29)


### Features

* **node:** @magickvoice/sdk 0.1.0 with me(), typed errors, retries, test fakes and conformance ([#1](https://github.com/sapieonic/MagickVoice-sdk/issues/1)) ([9d062ea](https://github.com/sapieonic/MagickVoice-sdk/commit/9d062ea398da5db26588c3a489e156a87893bb85))
