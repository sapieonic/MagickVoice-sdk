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

Releases are cut by release-please from Conventional Commit titles (`feat(node): ...`,
`fix(node): ...`); the component for `packages/node` is `node`. Nothing is published to npm yet.
