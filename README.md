# MagickVoice SDKs

Client libraries for the MagickVoice Integrations API (`/integrations/v1`).

| Package | Path | Status |
|---|---|---|
| `@magick-comms/sdk` (Node.js 20+) | [`packages/node`](packages/node) | `me()`, connections, templates, messages (WhatsApp), automations and their runs, the event feed, `webhooks.verify`, errors, retries, idempotency, auto-paging lists, test fakes. `messages.retrieve` was renamed to `messages.get` (breaking) |
| Python | `packages/python` | later; will pass the same [conformance cases](conformance) |

```ts
import { MagickVoice } from '@magick-comms/sdk';

const mv = new MagickVoice(process.env.MAGICKVOICE_API_KEY);
const me = await mv.me();

for await (const c of mv.connections.list({ channel: 'whatsapp' })) console.log(c.id, c.status);
const message = await mv.messages.send(
  { connection_id, to: '+919876543210', template: { name: 'welcome', language: 'en' } },
  { idempotencyKey: `welcome-${customer.id}` },
);
const latest = await mv.messages.get(message.id);
```

## Docs

- [Quickstart](docs/quickstart.md)
- [Messaging](docs/messaging.md): connections, templates, sending, status, 422 reasons
- [Automations, events and signed deliveries](docs/automations-and-events.md): `automations`, `automationRuns`, `events`, `webhooks.verify`
- [Errors](docs/errors.md): classes, codes, fields
- [Retries and idempotency](docs/retries-and-idempotency.md)
- [Testing with the fake](docs/testing.md): `FakeMagickVoice`, `startFakeServer()`, `createFakeHandler()`,
  `FakeMessaging` (scriptable connections, templates, messages and their status), `FakeAutomations`,
  `FakeEventLog`, `signWebhook`

## Layout

```
spec/            integrations-v1.yaml, synced from MagickVoice; the types are generated from it
packages/node/   @magick-comms/sdk (src/generated/v1.ts is generated; the client is hand-written)
conformance/     language-neutral JSON cases + their schema; every SDK runs them
docs/            user docs
```

## Development

npm workspaces, Node 22 for development (`.nvmrc`), CI on Node 20 and 22.

```bash
npm ci
npm run lint            # eslint (typescript-eslint)
npm run typecheck       # tsc --noEmit over src, test and scripts
npm test                # vitest unit tests
npm run conformance     # conformance/cases against the fake server
npm run build           # tsup: ESM + CJS + .d.ts
npm run check:dist      # loads the build via require and import
npm run generate        # spec/integrations-v1.yaml -> packages/node/src/generated/v1.ts
npm run check:generated # fails if the generated types are stale
```

## Releasing

Releases are cut by release-please from Conventional Commit titles (`feat(node): ...`,
`fix(node): ...`); the component for `packages/node` is `node` (tags `node-v<version>`). Never
hand-edit a version, a `CHANGELOG.md` or `.release-please-manifest.json`. Merging the release pull
request tags the version, creates the GitHub release and publishes `@magick-comms/sdk` to npm
(the `publish-node` job in `.github/workflows/release-please.yml`). 0.1.0 and 0.2.0 were tagged
under the old name `@magickvoice/sdk` and never published.

0.1.0 was released (`node-v0.1.0`) with `"release-as": "0.1.0"` pinning the first release; the
pin is removed now, so release-please picks each next version from the commits. Before 1.0
(`bump-minor-pre-major: true`, `bump-patch-for-minor-pre-major: false`) a `feat` bumps the minor
(0.1.0 to 0.2.0), a `fix` the patch, and a breaking change (`!` or `BREAKING CHANGE:`) the minor
too. No `Release-As` footer is needed for 0.2.0.

The job signs in to npm with the trusted publisher configured for the package, or with the
`NPM_TOKEN` repository secret when there is none. The first publish needs the token, since a trusted
publisher can only be added to a package that exists. After it, add a trusted publisher in the
package's npm settings (GitHub Actions, `sapieonic` / `MagickVoice-sdk`, `release-please.yml`,
`npm publish` allowed), then delete the secret and revoke the token once a release has gone out
without it. npm expires a trusted publisher that has not published within 2 days of being added.

If a publish fails, fix the cause and run the `release-please` workflow by hand on the release's
tag (`node-v<version>`, not `main`): it publishes that tag.

npm checks provenance against `repository.url` in `packages/node/package.json`, case included, so
it must stay `sapieonic/MagickVoice-sdk`.

> **TODO (Manas's decision, before the first publish):** the licence. `license` is `UNLICENSED` for
> now, which npm shows as proprietary.
