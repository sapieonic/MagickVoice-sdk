# MagickVoice SDKs

Client libraries for the MagickVoice Integrations API (`/integrations/v1`).

| Package | Path | Status |
|---|---|---|
| `@magickvoice/sdk` (Node.js 20+) | [`packages/node`](packages/node) | 0.1: `me()`, errors, retries, idempotency, pagination helper, test fakes |
| Python | `packages/python` | later; will pass the same [conformance cases](conformance) |

```ts
import { MagickVoice } from '@magickvoice/sdk';

const mv = new MagickVoice(process.env.MAGICKVOICE_API_KEY);
const me = await mv.me();
```

## Docs

- [Quickstart](docs/quickstart.md)
- [Errors](docs/errors.md): classes, codes, fields
- [Retries and idempotency](docs/retries-and-idempotency.md)
- [Testing with the fake](docs/testing.md): `FakeMagickVoice`, `startFakeServer()`, `createFakeHandler()`

## Layout

```
spec/            integrations-v1.yaml, synced from MagickVoice; the types are generated from it
packages/node/   @magickvoice/sdk (src/generated/v1.ts is generated; the client is hand-written)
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
hand-edit a version, a `CHANGELOG.md` or `.release-please-manifest.json`. Nothing is published
to npm yet: the workflow opens and updates the release pull request only.

**The first release is 0.1.0.** The manifest already says `0.1.0` (the version in
`package.json`), but no `node-v0.1.0` release exists, so release-please would treat 0.1.0 as
released and propose 0.2.0 from the `feat` commits. `"release-as": "0.1.0"` on `packages/node`
in `release-please-config.json` is release-please's standard way to pin the next version: the
first release pull request is 0.1.0. **Remove `release-as` in the pull request after that
release is merged**, or every later release pull request stays pinned to 0.1.0. (A
`bootstrap-sha` only limits which commits go into the first changelog; it does not set the
version, so it is not needed here.)

`packages/node/package.json` is ready for publishing (`publishConfig`: `access: public`,
`provenance: true`; `repository` is set, which npm's provenance check requires). Provenance
needs the publish to run in GitHub Actions with `id-token: write`.

> **TODO (Manas's decisions, before the first publish):** the licence (`license` is
> `UNLICENSED` for now, which npm shows as proprietary), and the npm organisation `@magickvoice`
> with the token or trusted publisher the workflow publishes with. Until both are settled,
> nothing is published.
