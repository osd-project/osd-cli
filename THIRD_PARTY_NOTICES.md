# Third-party notices

OSD profiles [Agentic Resource Discovery (ARD)](https://github.com/ards-project/ard-spec).
This package vendors JSON schemas derived from the ARD specification
repository under `contracts/schemas/`. Twelve schemas in total are derived from
upstream files: three copies of upstream JSON Schema files and nine OSD schemas
derived from the upstream OpenAPI definitions. All of them are embedded in the
published package in `dist/generated/schemas.js`.

## Upstream copyright and license

The ARD schemas are licensed under the Apache License, Version 2.0. The
upstream `LICENSE` file at both pinned revisions below carries this copyright
line:

    Copyright 2026 Agentic Resource Discovery project

The Apache License 2.0 text is in the [LICENSE](LICENSE) file at the root of
this repository. The upstream repository has no `NOTICE` file at either pinned
revision.

## Vendored schemas and upstream revisions

### Copies of upstream JSON Schema files

| File in this repository | Upstream file | Upstream revision |
|-------------------------|---------------|-------------------|
| `contracts/schemas/ard-entry/0.3.0.schema.json` | `spec/schemas/ard-entry.schema.json` (ARD v0.91) | `aa3e598bb7752a9175897823234311216acfa864` |
| `contracts/schemas/ard-ai-catalog/0.1.0.schema.json` | `spec/schemas/ai-catalog.schema.json` (ARD v0.9) | `5fa2f5aef790b478319f6a3b43adf4661b0ed0e0` |
| `contracts/schemas/ard-ai-catalog/0.2.0.schema.json` | `spec/schemas/ai-catalog.schema.json` (ARD v0.9) | `5fa2f5aef790b478319f6a3b43adf4661b0ed0e0` |

### OSD schemas derived from the upstream OpenAPI definitions

These nine files are OSD schemas, not copies. They are JSON Schema versions of
components in the upstream OpenAPI file `spec/schemas/ard.openapi.yaml`.

| File in this repository | Upstream OpenAPI component | Upstream revision |
|-------------------------|----------------------------|-------------------|
| `contracts/schemas/registry-search-request/0.1.0.schema.json` | `SearchRequest` (ARD v0.9) | `5fa2f5aef790b478319f6a3b43adf4661b0ed0e0` |
| `contracts/schemas/registry-search-request/0.2.0.schema.json` | `SearchRequest` (ARD v0.9) | `5fa2f5aef790b478319f6a3b43adf4661b0ed0e0` |
| `contracts/schemas/registry-search-request/0.3.0.schema.json` | `SearchRequest` (ARD v0.91) | `aa3e598bb7752a9175897823234311216acfa864` |
| `contracts/schemas/registry-search-response/0.1.0.schema.json` | `SearchResponse`, `SearchResultItem`, `RegistryReferral` (ARD v0.9) | `5fa2f5aef790b478319f6a3b43adf4661b0ed0e0` |
| `contracts/schemas/registry-search-response/0.2.0.schema.json` | `SearchResponse`, `SearchResultItem`, `RegistryReferral` (ARD v0.9) | `5fa2f5aef790b478319f6a3b43adf4661b0ed0e0` |
| `contracts/schemas/registry-search-response/0.3.0.schema.json` | `SearchResponse`, `SearchResultItem`, `RegistryReferral` (ARD v0.91) | `aa3e598bb7752a9175897823234311216acfa864` |
| `contracts/schemas/error-response/0.1.0.schema.json` | `Error` (ARD v0.9) | `5fa2f5aef790b478319f6a3b43adf4661b0ed0e0` |
| `contracts/schemas/error-response/0.2.0.schema.json` | `Error` (ARD v0.9) | `5fa2f5aef790b478319f6a3b43adf4661b0ed0e0` |
| `contracts/schemas/error-response/0.3.0.schema.json` | `Error` (ARD v0.91) | `aa3e598bb7752a9175897823234311216acfa864` |

Upstream repository: https://github.com/ards-project/ard-spec

## Changes made to the vendored schemas

- `ard-entry/0.3.0`: the schema `$id` is replaced with an OSD schema ID and a
  `$comment` source annotation is added. No other change to the schema
  content.
- `ard-ai-catalog/0.1.0`: the schema `$id` is replaced with an OSD schema ID
  and a `$comment` source annotation is added. In addition, `additionalProperties`
  of `catalogEntry.metadata` is `true` (any JSON value) instead of
  restricting values to string, number, boolean or null.
- `ard-ai-catalog/0.2.0`: the schema `$id` is replaced with an OSD schema ID
  and a `$comment` source annotation is added. The file is also reformatted
  (whitespace and line breaks only); the schema content is otherwise the same
  as upstream.

The nine OpenAPI-derived schemas differ from upstream as follows:

- They are converted from OpenAPI schema objects to standalone JSON Schema
  (draft 2020-12) files, each with an OSD `$id`, a `title` and a `$comment`
  source annotation.
- Property names, types, enums, defaults, required lists, numeric bounds and
  `additionalProperties: false` on the request and response envelopes follow
  upstream. Many property descriptions are shortened or reworded, and the
  upstream `example` values are not carried into the schemas.
- `registry-search-request`: `QueryModel` and `SearchQueryModel` become the
  `query` and `searchQuery` definitions. In 0.1.0 and 0.2.0 the upstream
  v0.9 text is the basis; the 0.2.0 file also has a `@context` query property,
  which the ARD v0.9 OpenAPI file does not have (it appears in ARD v0.91). The
  0.3.0 file follows the ARD v0.91 definition, with a shortened `@context`
  and `filter` description.
- `registry-search-response`: the result item references the OSD catalog entry
  schema of the same contract version, not the upstream catalog entry or
  `EntryFields` schema, and then adds the upstream `score` and `source`
  fields. The upstream `RegistryReferral` shape is kept (identifier,
  displayName, type, url).
- `error-response`: the `errorCode` and `message` properties are kept. The
  files for 0.1.0 and 0.2.0 differ only in `$id` and formatting.

The fixtures under `contracts/fixtures/` in the source repository (not in the
npm package) reuse the referral example values from the upstream OpenAPI file
(`urn:air:nlweb.ai:registry:public`, "Public Agent Finder",
`https://finder.nlweb.ai/search`) in the `registry-search-response-referral`
valid fixtures for each contract version, and in the 0.1.0
`registry-search-response-referral-bad-type` invalid fixture.

These files are vendored copies. Changes to them are made in the OSD contracts
source and re-synced, not edited in place here.
