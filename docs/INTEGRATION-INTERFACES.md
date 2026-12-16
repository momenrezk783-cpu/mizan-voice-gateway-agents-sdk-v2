# Integration interfaces for other workstreams

This document is the contract for consume/extension points added by external
integrations v1. It is also the checklist for adding a provider later. Human
setup and provider details are in [`docs/INTEGRATIONS.md`](INTEGRATIONS.md).

Nothing here changes existing public contracts: `exportSessionResult`,
`bookingAvailability`, `zohoApi`, business-skill implementations and Glass Box
internals were left untouched. The new layer is API-only and provider-agnostic
at its boundaries.

## Stability and ownership

| Surface | Location | Consumers | Stability expectation |
| --- | --- | --- | --- |
| Provider catalog/types | `src/lib/integrations/types.ts` | UI, business skills, internal adapters, tests | Additive; existing ids and operation ids are stable |
| Provider registry | `src/lib/integrations/registry.ts` | Status API, capabilities, adapters, UI | Additive; never declare unimplemented operations |
| Status discovery | `src/lib/integrations/status.ts` | API routes, capability discovery, portal | Read-only, tenant-scoped, never returns credentials |
| Connection store | `src/lib/integrations/store.ts` | Adapters, API routes, future UI/automation | Server-side only; callers always pass tenant slug |
| Adapter interface | `src/lib/integrations/adapters/types.ts` | New provider adapters, future execution callers | Build only on exported types |
| Adapter map | `src/lib/integrations/adapters/index.ts` | API routes, registry execution | `getTenantAdapter`, `manageableProviderIds` |
| HTTP boundary | `src/lib/integrations/http.ts` | Adapters and any new outbound provider code | Use `providerJson`; no raw provider fetch in adapters |
| API routes | `src/lib/integrations/api.ts`, wired in `src/index.ts` | Portal UI, admin UI, smoke script | Paths, auth and response shapes are documented below |
| Barrel | `src/lib/integrations/index.ts` | Other TypeScript modules | Re-exports the modules above |

Other workstreams should import from `src/lib/integrations` (or the specific
module) and should **not** query `integration_connections` or
`integration_actions` directly unless they are implementing an adapter or a
migration. In particular, do not read `secret_enc`, decrypt credentials, or
assume state from status alone.

## Registry contract

```ts
INTEGRATION_PROVIDER_IDS // readonly tuple of all 15 provider ids
INTEGRATION_PROVIDERS    // readonly IntegrationProviderDefinition[]
isIntegrationProviderId(value): value is IntegrationProviderId
getIntegrationProvider(id): IntegrationProviderDefinition | undefined
providerScopes(id): readonly string[]
operationDefinition(providerId, operationId): IntegrationOperationDefinition | null
operationScopes(providerId, operationId): readonly string[] | null
```

`IntegrationProviderDefinition` fields:

- `id`, `label`, `category` — stable identifiers/labels.
- `auth` — `IntegrationAuthKind` (`zoho_oauth_refresh`, `oauth2_refresh`,
  `access_token`, `smtp_password`, `platform_env`, `bot_token`,
  `meta_page_token`, `platform_api_key`, `connected_account`).
- `authOwner` — `platform_env | tenant_connection | existing_provider_table`.
  Provider authentication is always modelled separately from tenant identity.
- `manageable` — `true` only for providers this API can save, verify, execute
  and disconnect (`zoho_books`, `google_drive`, `google_sheets`, `github`,
  `instagram`, `composio`).
- `storage` — `existing | integration_connections`. `manageable` and
  `storage === "integration_connections"` should agree.
- `scopes` — provider-level least-privilege scopes issued by the server, never
  supplied by a request body.
- `operations` — each has `id`, `summary`, `access` (`read|write`), exact
  `scopes`, `retry` (`read_safe|provider_idempotent|no_auto_retry`) and the exact
  allowed `parameters` names. Only operations implemented by the owning path may
  appear here.

`getIntegrationProvider` returns a frozen definition; do not mutate it. The
registry is validated at module load: if `INTEGRATION_PROVIDER_IDS` and the
registry diverge the module throws, so adding an id requires both.

## Status contract

```ts
interface IntegrationStatus {
  provider: IntegrationProviderId;
  label: string;
  category: IntegrationCategory;
  auth: IntegrationAuthKind;
  authOwner: IntegrationProviderDefinition['authOwner'];
  manageable: boolean;
  state: 'configured' | 'unavailable' | 'unverified';
  configured: boolean;
  verified: boolean;
  verified_at: number | null;
  account_label: string | null;
  scopes: readonly string[];
  operations: readonly IntegrationOperationDefinition[];
}
listIntegrationStatuses(env, slug): Promise<IntegrationStatus[]>
```

Rules for callers:

- Status discovery is read-only and makes no provider requests.
- Tenant slug is supplied by the server (session or admin route), never by a
  request body/query.
- Missing optional tables (for example an older database without
  `migration-035.sql`) produce `state: "unverified"` rather than throwing.
- A connection that is verified stores `verified: true` and `verified_at`, but
  `state` remains `"configured"` in `IntegrationStatus`; storage row `state` uses
  `configured | verified | disabled`.
- Existing providers are reported from their existing tables/env (`zoho_*`
  services, customer channels, company page, Telegram links, mail config).
- `composio` is only reported configured when both a stored connection and
  `COMPOSIO_API_KEY` are present.
- Status objects never contain credentials, ciphertext, raw provider payloads or
  tenant secrets.

`discoverCapabilities` in `src/lib/capabilities.ts` uses the same status logic
for platform capability rows. New manageable providers should be represented in
both the registry and the capability catalog if they should be visible to the
owner dashboard. Capability rows never include secrets; the small
`integrationConnection` summary contains only state/verified/account label/time.

## Connection and action store contract

`src/lib/integrations/store.ts` is server-only. Every function takes an
`IntegrationStoreEnv` (`DB`, `CONTACT_ENC_KEY`) and an explicit tenant slug.

- `getConnection(env, slug, provider)` — active (`state <> 'disabled'`) row or
  `null`; never returns credentials in plaintext.
- `loadCredentials(env, row)` — decrypts and verifies the
  `{ v, tenant, provider, credentials }` envelope against the row. Throws
  `IntegrationError` (`credentials_missing`, `credentials_invalid`,
  `credential_scope_mismatch`).
- `saveConnection(env, slug, input)` — validates provider/config/scopes, protects
  cached OAuth tokens for refresh auth kinds, encrypts credentials, bumps
  `revision`, sets state to `configured`, clears verification and rejects a
  provider account already owned by another tenant
  (`provider_account_already_connected`, HTTP 409).
- `disconnectConnection(env, slug, provider)` — marks row `disabled`, clears
  ciphertext/account fields/label, clears verification and bumps `revision`.
  Returns `false` if there was no active row. This is local-only and does not
  revoke at the provider.
- `markConnectionVerified(env, slug, provider, revision, accountId?,
  accountLabel?)` — CAS on `revision` and active state; returns `false` if the
  connection changed concurrently (`connection_changed` at the API).
- `updateConnectionSecret(env, row, credentials)` — CAS on `revision` and prior
  `secret_enc`; used for OAuth token caching only.
- `claimIntegrationAction(env, input)` — commits a `pending` claim before an
  outbound write. Returns `{ record, replayed, retried? }`; throws
  `idempotency_conflict` (409) when the key is reused with a different operation
  or request hash, or `action_connection_changed` (409) when the connection
  revision differs. Confirmed/uncertain/pending actions replay without a new
  provider call; `failed` actions may be retried with the same key.
- `completeIntegrationAction(env, input)` — moves a pending claim to
  `confirmed | failed | uncertain` with an optional external id/error code; CAS
  guarded by revision and pending state.
- `getIntegrationAction`, `integrationRequestHash` — ledger lookup/canonical
  SHA-256 helper.

Schema (from `migration-035.sql`):

- `integration_connections(tenant_slug, provider, account_id, account_label,
  auth_kind, config_json, secret_enc, scopes_json, state, revision, verified_at,
  updated_at)` with `PRIMARY KEY(tenant_slug, provider)` and
  `UNIQUE(provider, account_id)` and provider/state/auth-kind CHECKs.
- `integration_actions(tenant_slug, provider, operation, idempotency_key,
  connection_revision, request_hash, state, external_id, error_code,
  created_at, updated_at)` with
  `PRIMARY KEY(tenant_slug, provider, idempotency_key)`.

Tenant identity invariants:

- Every query binds `tenant_slug` from the server/session, never from user JSON.
- `account_id` records provider identity separately. Do not use it as a tenant
  key or expose another tenant's row even if they share an upstream provider.
- Unique `(provider, account_id)` prevents two tenants from attaching the same
  provider account. Do not remove this constraint in future migrations.
- Encryption keys (`CONTACT_ENC_KEY`) stay in Worker env; never store them in
  D1 or return them.

## Adapter contract

`TenantAdapter` in `src/lib/integrations/adapters/types.ts`:

```ts
interface TenantAdapter {
  provider: IntegrationProviderId;
  prepare(env, config, credentials, existing): Promise<PreparedConnection>;
  verify(env, row, fetcher?): Promise<VerifyResult>;
  execute(env, row, operation, params, context?): Promise<AdapterExecuteResult>;
}
```

- `prepare` validates config and credentials, returns server-owned `scopes`,
  auth kind, config, optional credentials (omit to preserve an existing grant
  where allowed), `accountId` and `accountLabel`. It must not call the provider.
- `verify` must perform a real, bounded provider check and return provider
  identity/label updates; it may cache refreshed OAuth tokens via the store.
- `execute` must check `operationDefinition`/access, validate parameters against
  the registry's exact allowlist, enforce stored scopes and return
  `{ status: 'confirmed' | 'failed' | 'uncertain', data?, externalId?,
  errorCode?, retryable?, replayed? }`.
- Write adapters must use `claimIntegrationAction` before any outbound call,
  complete the ledger with the outcome, and never auto-retry ambiguous results.
  Only explicitly allowlisted write operations may be exposed by an adapter.
- All provider requests go through `providerJson` from
  `src/lib/integrations/http.ts` (HTTPS-only, bounded timeout/bytes, manual
  redirect rejection, safe error mapping, GET/HEAD retry only) or through the
  OAuth helper in `adapters/oauth.ts`, which also uses `providerJson`.
- Never include tokens/API keys in URLs, logs or response data. Map returned
  provider JSON to explicit allowlisted fields; do not pass through raw bodies.
- `fetcher` is injectable for tests; production uses `fetch`.
- Adapter env includes `COMPOSIO_API_KEY`, `COMPOSIO_ALLOWED_TOOLS`,
  `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `META_GRAPH_VERSION`.
  Platform credentials belong here, not in tenant rows.

## API contract

Wired in `src/index.ts`:

- `/api/client/integrations` — signed session; `clinic_admin` or `super_admin`;
  tenant from session.
- `/api/admin/tenants/:slug/integrations` — signed session; `super_admin`;
  tenant-existence check before mapping to the same route handler.
- Other paths return `null` from `integrationsApi`/`integrationsAdminApi` so the
  Worker continues its normal routing. Existing Zoho routes are matched before
  the generic routes, so `/api/client/integrations/zoho/...` is unaffected.

Callers should handle:

- `200` confirmed operations include `receipt.confirmed === true`. Do not treat
  `ok` without a receipt as proof of an external write.
- `502` with `status: "uncertain"` is not safe to auto-retry; surface
  reconciliation state. For a confirmed or uncertain outcome, replaying the
  same idempotency key returns the stored outcome without calling the provider.
  A failed provider-rejected action may be retried with the same key.
- `409` for managed-elsewhere providers (`provider_managed_elsewhere`), missing
  verification (`connection_not_verified`), conflicts, or provider rejection.
- `403` for role denial, bad Origin, suspended tenant, insufficient scope or a
  non-allowlisted Composio tool.
- `400/413/415` for invalid/oversized/non-JSON input; direct Worker mutations
  must send a JSON object body (use `{}` for verify/disconnect) and same-origin
  `Origin`.
- Error bodies are `{ error: string }` (or `{ error, retryable? }` for execute
  failures) and never carry provider bodies or credentials.

For UI/automation consumers, prefer `GET /api/client/integrations` for status
and display `manageable` to decide whether save/verify/execute/disconnect
controls should exist. Do not expose raw `execute` for non-manageable providers;
their operations are owned by existing flows.

## Adding a provider later

1. Add the id to `INTEGRATION_PROVIDER_IDS` and registry with truthful scopes,
   operations, auth kind/owner and `manageable` flag. Do not list unimplemented
   operations.
2. If storing in `integration_connections`, add an additive migration for any
   new provider/auth-kind CHECK constraints; do not edit historical migrations.
3. Implement an adapter using `providerJson`/OAuth helpers, allowlisted output
   fields and ledger claims for writes; register it in `adapters/index.ts` only
   when `prepare`/`verify`/`execute` are all implemented.
4. Add status/capability coverage if the provider should appear on the
   dashboard; keep missing-table degradation (`unverified`) working.
5. Add focused mocked tests for auth/tenant isolation, redaction, scopes,
   verification, write idempotency/ambiguity and route guards; update
   `docs/INTEGRATIONS.md` and the evidence record with actual commands/results.
6. Live verification is a separate step requiring sanctioned test accounts and
   explicit authorization; never report mocked results as provider-tested.

## Interface verification notes

Focused offline verification lives in `tests/integrations-*.test.mjs` and runs
with the existing esbuild + in-memory D1 harness:

```bash
node --test tests/integrations-store.test.mjs tests/integrations-http.test.mjs \
  tests/integrations-registry.test.mjs tests/integrations-adapters.test.mjs \
  tests/integrations-api.test.mjs
```

These tests prove local behavior and mocked provider transport only. See
`docs/evidence/integrations-2026-12-16.json` for executed results and the
remaining live-verification gap.
