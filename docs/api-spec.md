# API Specification Artifacts

Open Foundry publishes three machine-readable API contracts. These are generated
from the merged schema at build time and attached to every GitHub release,
alongside a CycloneDX SBOM and a build provenance attestation (see
[`SECURITY.md`](../SECURITY.md#supply-chain)).

## Artifacts

| File | Format | Covers |
|------|--------|--------|
| `openapi.yaml` | OpenAPI 3.0.3 | REST endpoints — CRUD, actions, filters, pagination |
| `schema.graphql` | GraphQL SDL | Full GraphQL API — queries, mutations, subscriptions |
| `asyncapi.yaml` | AsyncAPI 2.6.0 | WebSocket subscription channels and event payloads |

## Where to Find Them

- **Release assets** — attached to every `v*` tagged release on GitHub. The
  release also carries `sbom.cyclonedx.json`; artifacts are attested, so
  `gh attestation verify <file> --repo syzygyhack/open-foundry` confirms they
  were built by the release workflow from that tag.
- **Local generation** — `pnpm --filter @openfoundry/api spec:all` writes all three to `packages/api/spec/`
- **Live endpoint** — `GET /api/v1/openapi.json` returns the OpenAPI spec from the running server

## Generating Specs Locally

```bash
# Build first (CLIs run from dist/)
pnpm run build

# Generate all three
pnpm --filter @openfoundry/api spec:all

# Or individually
pnpm --filter @openfoundry/api spec:openapi spec/openapi.yaml
pnpm --filter @openfoundry/api spec:graphql spec/schema.graphql
pnpm --filter @openfoundry/api spec:asyncapi spec/asyncapi.yaml
```

The specs reflect whichever domain packs are configured via `DOMAIN_PACKS_DIR`,
`DOMAIN_PACKS`, and `DOMAIN_PACKS_EXTRA_DIRS`. To generate for a specific pack
combination:

```bash
DOMAIN_PACKS=core,nhs-acute pnpm --filter @openfoundry/api spec:all
```

## Pack Composition

The generated specs cover **all loaded packs**. If you load packs `core` +
`nhs-acute` + `my-custom-pack`, the OpenAPI spec will contain routes for every
object type and action across all three.

To generate a spec for a subset of packs, set `DOMAIN_PACKS` before running the
dump CLI.

## Consuming from Other Languages

### Python (openapi-generator)

```bash
openapi-generator-cli generate \
  -i openapi.yaml \
  -g python \
  -o ./generated/python \
  --additional-properties=packageName=openfoundry
```

### Rust (progenitor / openapi-generator)

```bash
# Using openapi-generator
openapi-generator-cli generate \
  -i openapi.yaml \
  -g rust \
  -o ./generated/rust

# Or using progenitor (Oxide's Rust-native generator)
# Add to build.rs — see Phase 1 of the SDK plan
```

### TypeScript (graphql-codegen)

```bash
npx graphql-codegen \
  --schema schema.graphql \
  --generates ./generated/types.ts
```

### AsyncAPI (any language)

```bash
npx @asyncapi/generator asyncapi.yaml @asyncapi/typescript-template -o ./generated/events
```

## Bulk upsert

`POST /api/v1/bulk/upsert` loads a batch of objects and links in one atomic
transaction. It exists for connector loads (the CT bridge), not for application
writes. It is deployment-gated and is not listed in the generated OpenAPI or
GraphQL contracts.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `BULK_UPSERT_CLIENT_IDS` | unset | Comma-separated `azp` values allowed to call the route. |
| `BULK_UPSERT_TENANTS` | unset | Comma-separated tenant ids the token's tenant must be in. |
| `BULK_UPSERT_TYPES` | unset | Comma-separated object **and** link type names the bridge may write. A batch naming any other type is refused (`400 TYPE_NOT_ALLOWED`). |
| `BULK_UPSERT_TUPLE_LINK_TYPES` | unset | Comma-separated link types whose created or revived links mint ReBAC tuples. Unset: no tuples are minted. |
| `BULK_UPSERT_ROLE` | `bridge` | Role the caller's token must carry, in addition to an allowed client. |
| `BULK_UPSERT_MAX_OPS` | `1000` | Operations per batch. Values above 1000 are capped at 1000. |
| `BULK_UPSERT_MAX_BYTES` | `4mb` | Largest request body (`b`, `kb` or `mb` suffix). |

**The route is mounted only when `BULK_UPSERT_CLIENT_IDS`, `BULK_UPSERT_TENANTS` and
`BULK_UPSERT_TYPES` are all set and non-empty; otherwise it returns 404.** Each list is
comma-separated, trimmed, and has empty entries dropped. A `*` in any of them is refused
at startup, naming the variable.

**Tuples need a single tenant.** A relationship tuple carries no tenant, so
`BULK_UPSERT_TUPLE_LINK_TYPES` is refused at startup (naming the variable) when
`BULK_UPSERT_TENANTS` lists more than one tenant. Tenant-qualified tuples are a later change.

**Tuple link types stay inside the allowlist.** Every entry of
`BULK_UPSERT_TUPLE_LINK_TYPES` must also be in `BULK_UPSERT_TYPES`, and both of its endpoint
types must be too. Otherwise startup fails, naming the variable or the missing endpoint type.

### Request and response

```json
{"batchId":"b-0001","compareProperty":"ontHash","operations":[
 {"op":"upsertObject","type":"Invoice","id":"inv.bpi.1","properties":{"amountEur":10.5}},
 {"op":"upsertLink","linkType":"BilledBy","from":"inv.bpi.1","to":"sup.bpi.9","properties":{}}]}
```

- `batchId` is required; it is also the idempotency key and the audit action id.
  It must match `^[A-Za-z0-9][A-Za-z0-9._@-]{0,199}$`. Object and link ids follow
  the same rule. `:` and `#` are refused (`400 INVALID_ID`) because object ids become
  OpenFGA object ids, which OpenFGA rejects when they contain either character. Use `.`
  as the separator (`inv.fixture.000001`).
  OpenFGA also limits an object string (the type, `:`, then the id) to 256 characters. An
  id long enough to exceed that makes its tuple write fail: the row is still written, and
  the tuple is counted in `tuples.failed`.
- The tenant comes only from the token. A `tenantId` anywhere in the body is `400 TENANT_IN_BODY`.
- Only declared, stored properties of schema types are accepted. Fields named
  `_*` or `id`, computed fields and link fields are `PROTECTED_FIELD`. A
  list-typed property is `UNSUPPORTED_TYPE`. A `JSON` value nests at most 32 levels of
  arrays and objects; a deeper value is `INVALID_VALUE`. Its length is not limited.
- `compareProperty` must be a declared property of every object type in the batch.
  An object whose stored value of it is equal is `unchanged` and gets no write and no version.
  Without it, an object is unchanged only when every declared property is equal.
- A soft-deleted row sent again is revived (`updated`).
- A link key is its `id` when given, otherwise a deterministic key derived from the
  link type and its two endpoints.
- `deleteObject` (`op`, `type`, `id`) soft-deletes a live object and cascades to its live
  links in both directions. There is no hard delete. `deleteLink` (`op`, `linkType`, and
  either `id` or both `from` and `to`) soft-deletes one link; its `from`/`to` form uses the
  derived key. Deleting an absent or already deleted row is `unchanged`, not an error.
- `upsertLink` takes `"replaceExisting": true` on a MANY_TO_ONE link type: the other live
  links of that type from the same `from` are soft-deleted in the same transaction (a
  re-target). On any other cardinality it is `INVALID_VALUE`.
- A cascade over 10,000 links refuses the whole batch with `413 CASCADE_LIMIT_EXCEEDED`.
  Split the batch.
- Deletes and re-targets are refused with `TYPE_NOT_ALLOWED` on a tuple link type, and a
  delete of an object type that is an endpoint of one: tuple revocation is not built yet.
- Operation order inside the batch is fixed: object upserts, explicit link deletes, object
  deletes with their cascade, then link upserts (each after its re-target).

`200` returns `{"data":{"batchId","objects":{created,updated,unchanged,deleted},"links":{created,updated,unchanged,deleted,replaced,cascaded},"tuples":{"minted","failed"}}}`.
`deleted`, `replaced` and `cascaded` are `0` when unused.

Errors use the standard envelope, and every error carries the request's `traceId`. A
`400` carries `details.errorCount` and the first 20 entries of `details.errors` as
`{index, code, field?}`; `index` is `-1` for a batch-level problem, and `field` is cut
to 100 characters. A storage refusal lists up to 20 failing operation indexes. Responses
never contain a property value, a key, or the text of a non-platform error (which is
`INTERNAL_ERROR`).

Across providers, only the error **code** is guaranteed identical. Which index or type is
reported first may differ between the Postgres and memory providers.

| Status | Code | Cause |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Any validation issue, including a required property missing, `compareProperty` missing on an object, a NUL or lone surrogate in text, or a value of the wrong type. Nothing is written. |
| 400 | `TYPE_NOT_ALLOWED` | The batch names a type outside `BULK_UPSERT_TYPES`, or a delete or re-target on a tuple link type. Nothing is written. |
| 400 | `INVALID_OPERATION` | A `deleteLink` with both or neither of `id` and `from`/`to`, or an unknown `op`. |
| 400 | `INVALID_VALUE` | `replaceExisting` is not a boolean, or is set on a link type that is not MANY_TO_ONE. |
| 400 | `DUPLICATE_KEY` | The same row twice in a batch (across upserts and deletes), or two operations from one object of which one is a re-target. |
| 413 | `CASCADE_LIMIT_EXCEEDED` | The deletes would cascade more than 10,000 links. Nothing is written. |
| 400 | `LINK_ENDPOINT_NOT_FOUND` | A link endpoint is missing or soft-deleted in the tenant. |
| 401 | `UNAUTHENTICATED` | No Bearer token (required even in development), or an invalid token. |
| 403 | `FORBIDDEN` | The token's `azp` is not allowed, its tenant is not in `BULK_UPSERT_TENANTS`, or the role is missing. A denied audit record is written at most once per principal per minute. |
| 409 | `CARDINALITY_VIOLATION`, `LINK_KEY_CONFLICT`, `ID_CONFLICT` | Storage refused the batch. Nothing is written. |
| 413 | `BATCH_TOO_LARGE` | More than the operation limit, or a body over the byte limit. |
| 429 | `RATE_LIMITED` | The rate limiter refused an allowed caller. The limiter runs after the client gate, so a caller refused by the gate is audited (above) even when it is also over the limit. Nothing is written. |
| 500 | `AUDIT_WRITE_FAILED` | The batch committed but its audit record was not saved. Retrying is safe: every row is then `unchanged`. |
| 503 | `BATCH_TIMEOUT` | The batch could not get its row locks in 5 s, or ran past its statement (30 s) or transaction (60 s) limit. Retryable; nothing is written. |

Postgres bounds each batch's transaction with `lock_timeout` (5 s), `statement_timeout`
(30 s) and `transaction_timeout` (60 s), set for that transaction only. A lock wait, a
statement timeout or a transaction timeout is refused as `BATCH_TIMEOUT`. A deadlock
victim is rerun by the storage layer, up to three attempts.

### Relationship tuples

A tuple is minted for each link this batch **created**, or **revived** (a soft-deleted
link sent again), when its type is both in the OpenFGA link map and in
`BULK_UPSERT_TUPLE_LINK_TYPES`. The tuple is `(toType:toId, relation, fromType:fromId)`,
written after the commit in chunks of 100. Updated and unchanged links write nothing.
A tuple whose subject is the OpenFGA `user` type is never minted. Each write asks OpenFGA
to ignore duplicates (`on_duplicate: ignore`), but the pinned OpenFGA 1.8.2 server does not
honour that, so a chunk that contains one existing tuple is rejected whole. A rejected chunk
is therefore written again one tuple at a time: a tuple that already exists counts as
minted, so a replayed batch is harmless. Tuple writes are best effort: a tuple that still
cannot be written is counted in `tuples.failed`, and the batch still returns `200`. When OpenFGA is not
configured (including development), or `BULK_UPSERT_TUPLE_LINK_TYPES` is unset, nothing
is written. Tuples are minted only for a single bulk tenant (see Configuration).

### Audit

One audit record per batch, written after the commit, also for `400`, `403` and `409`
responses. It records `actor.type = connector`, the counts (with the delete, replace and cascade
counts), the count of each operation kind, the object and link type names, the tuple
counts and the error codes. It holds no object or link ids and no property
values; it does record the batch id and the actor id.
A `413` is not audited, because no batch was accepted for processing. A caller refused
at the gate gets at most one denied record per principal per minute, so a refused
client cannot make the audit store grow without bound.

**Known limitation:** the audit record is written after the commit, not in the same
transaction. If the process crashes after the commit and before the audit write, the
batch's created and updated counts are lost (the rows are written). A retry of the same
batch then reports them `unchanged`.

### Behaviour notes

- Bulk writes do not update the AGE graph mirror, and they emit no per-row
  change events. Downstream consumers must read the batch response or the audit trail.
- Memory and Postgres apply the same rules and return the same error codes. The reported
  index and type of a refusal may differ between them.
- FGA object ids are global across tenants. Tuples are therefore enforced to a single
  tenant (see Relationship tuples); review this before any multi-tenant use.

### Known limitations

- The memory provider keys objects globally, so an `ID_CONFLICT` across tenants reveals
  that an id exists in another tenant. Postgres keys rows per tenant. Development only.

### Keycloak client for the bridge

Guidance for the `ct-bridge` client in the realm used by the platform:

- Confidential client (`publicClient: false`), `serviceAccountsEnabled: true`,
  standard flow, direct access grants and implicit flow off, access token lifetime 300 s.
- Realm role `bridge` assigned to the `service-account-ct-bridge` user.
- Protocol mappers:
  - `oidc-audience-mapper` with `included.client.audience = openfoundry`. This is
    required because `aud` must equal `OIDC_CLIENT_ID`.
  - `oidc-hardcoded-claim-mapper` setting `tenant_id = ct`.
  - `oidc-usermodel-realm-role-mapper` with `claim.name = roles`.
- `azp` is `ct-bridge` automatically.
- Standard flow, direct access grants and implicit flow must stay **off** for `ct-bridge`.
  A token that a user obtains through either flow would carry the same `azp` and the bridge role.
- If the deployment's `roleMapping.mappings` is non-empty, a Keycloak role must map to
  `bridge` for the service account. Otherwise the `bridge` role is never granted and every
  call is refused with `403`.
- API environment: `BULK_UPSERT_CLIENT_IDS=ct-bridge`, `BULK_UPSERT_TENANTS=ct`,
  `BULK_UPSERT_TYPES=<the pack's object and link types the bridge writes>`,
  `BULK_UPSERT_TUPLE_LINK_TYPES=<the link types that mint tuples>`, `BULK_UPSERT_ROLE=bridge`.

## Storage schema version

Boot applies the pack with `applySchema(ctx, schema, { autoVersion: true })`. The storage
chooses the version from the checksum of the DDL it applies, under its migration lock: the same
DDL as the latest recorded version is no new version; any other DDL takes the next version
(`max + 1`). The chosen version is returned as `toVersion`, and the server logs
`Storage schema version N (new|unchanged)`. A changed pack therefore starts on an existing
database. Where a unique field is no longer declared unique, the Postgres provider also drops
the `uq_` index it created for that field in the new-version path. Without options, `applySchema`
keeps the explicit `schema.version` and refuses a version whose DDL checksum differs.

## Versioning

Released spec metadata is stamped with the platform version from the root
`package.json`; it does not have an independent version track. API compatibility
therefore follows the platform's SemVer policy. While the platform is pre-1.0,
breaking contract changes require a minor release and compatible fixes use a
patch release.

## Validation

The spec round-trip test (`src/__tests__/spec-roundtrip.test.ts`) validates:

- All OpenAPI `$ref` pointers resolve to defined component schemas
- Every path operation has at least one response defined
- GraphQL SDL parses without errors and contains Query, Mutation, Subscription roots
- AsyncAPI channels have valid payloads with required ChangeEvent fields
- All three specs cover the same set of object types (cross-spec consistency)

Run the validation:

```bash
pnpm --filter @openfoundry/api test spec-roundtrip
```

## Release Workflow

The `.github/workflows/release.yml` workflow runs on every `v*` tag push:

1. Require the full `CI` workflow to have succeeded for the exact tagged commit
   as a `main` branch push.
2. Verify the tag, package, Helm chart, default image tag, changelog, and install
   example all name the same version, and that the commit remains on `main`.
3. Install frozen dependencies, build, and generate the API contracts via
   `spec:all`.
4. Build and push the service images and versioned Helm chart, then generate the
   image-digest list and CycloneDX SBOM.
5. Attach the contracts, chart, digests, and SBOM to a draft GitHub release,
   attest their provenance, and only then publish the release.

Tests are not rerun in the release job; the exact-SHA CI gate is authoritative
and includes the complete test, integration, Helm, image-build, and security
matrix. The maintainer checklist is in
[`CONTRIBUTING.md`](../CONTRIBUTING.md#cutting-a-release-maintainers).
