# spec/

`integrations-v1.yaml` is the OpenAPI 3.1 description of the MagickVoice Integrations API v1
(`/integrations/v1`). The SDK types in `packages/node/src/generated/v1.ts` are generated from it.

## Where it comes from

The source of truth is MagickVoice (Master): it generates `openapi/integrations-v1.yaml` from its
v1 request and response schemas. **Do not edit the copy here by hand**; change it in Master.

The file here now is the phase 1 draft (`info.version: 1.0.0-draft.1`), written from the shared
contract ahead of Master's generated spec. The first synced file from Master replaces it.

## How it is synced

Each Master release opens a pull request on this repo that replaces `spec/integrations-v1.yaml`
with the released file. That PR must also:

1. regenerate the types: `npm run generate` (writes `packages/node/src/generated/v1.ts`);
2. keep `npm run typecheck`, `npm test` and `npm run conformance` green, adding SDK methods or
   conformance cases for what the new spec adds.

CI's `generated` job fails when the committed types are not what the spec in the same commit
generates (`npm run check:generated`).

v1 changes are additive only: new routes, new optional fields, new error codes. An unknown error
code already maps by HTTP status, so an older SDK keeps working against a newer API.
