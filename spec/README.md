# spec/

`integrations-v1.yaml` is the OpenAPI 3.1 description of the MagickVoice Integrations API v1
(`/integrations/v1`). The SDK types in `packages/node/src/generated/v1.ts` are generated from it.

## Where it comes from

The source of truth is MagickVoice (Master): it generates `openapi/integrations-v1.yaml` from its
v1 request and response schemas. **Never change the copy here**: change it in Master, then copy
Master's file over it unchanged.

The file here is Master's generated spec (`info.version: 1.0.0`), copied from Master's
`openapi/integrations-v1.yaml`; it replaced the phase 1 draft (`1.0.0-draft.1`).

## How it is synced

**Today, manually.** Someone copies Master's `openapi/integrations-v1.yaml`, unchanged, over
`spec/integrations-v1.yaml` in a pull request here. An automated sync (each Master release
opening that pull request) is planned, not built: nothing in Master or here does it yet.

Either way, the pull request that changes the spec must also:

1. regenerate the types: `npm run generate` (writes `packages/node/src/generated/v1.ts`);
2. keep `npm run typecheck`, `npm test` and `npm run conformance` green, adding SDK methods or
   conformance cases for what the new spec adds.

CI's `generated` job fails when the committed types are not what the spec in the same commit
generates (`npm run check:generated`).

v1 changes are additive only: new routes, new optional fields, new error codes. An unknown error
code already maps by HTTP status, so an older SDK keeps working against a newer API.
