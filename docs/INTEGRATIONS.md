# External integrations v1

This change adds a truthful, server-owned integration layer for the providers in
the external-integrations audit. It does not deploy, apply remote migrations or
change existing business-skill/Glass Box behaviour. Existing Zoho, Meta,
Telegram, WhatsApp and Mail flows remain authoritative for their providers.

**Current verification level:** local + mock provider transport only. No live
provider account was contacted from this workspace because no test credentials
were available. The gated smoke script in `scripts/integrations-smoke.mjs` is the
prepared path for authorized staging verification. Results are recorded in
[`docs/evidence/integrations-2026-12-16.json`](evidence/integrations-2026-12-16.json).

## Provider coverage

`GET /api/client/integrations` (or the admin equivalent below) reports one entry
per registered provider. The registry in `src/lib/integrations/registry.ts` is
the source of truth; only operations listed there are declared.

| Provider id | Auth | Managed through this API | Least-privilege scopes | Implemented operations |
| --- | --- | --- | --- | --- |
| `zoho_crm` | `zoho_oauth_refresh` | No — existing Zoho flow; status read-only here | `ZohoCRM.modules.leads.CREATE`, `.UPDATE`, `ZohoCRM.modules.contacts.CREATE`, `.UPDATE`, `ZohoCRM.modules.leads.READ`, `ZohoCRM.modules.contacts.READ`, `ZohoCRM.org.READ` | `crm.contact.export` (write), `crm.contact.reconcile` (read) |
| `zoho_desk` | `zoho_oauth_refresh` | No — existing Zoho flow; status read-only here | `Desk.tickets.CREATE`, `Desk.contacts.CREATE`, `Desk.organizations.READ`, `Desk.tickets.READ` | `desk.ticket.export` (write), `desk.ticket.reconcile` (read) |
| `zoho_bookings` | `zoho_oauth_refresh` | No — existing Zoho flow; status read-only here | `zohobookings.data.CREATE` | `bookings.availability.read` (read), `bookings.appointment.create` (write) |
| `zoho_billing` | `zoho_oauth_refresh` | No — existing Zoho flow; status read-only here | `ZohoSubscriptions.invoices.CREATE`, `ZohoSubscriptions.customers.READ` | `billing.customer.read` (read), `billing.invoice.create` (write), `billing.invoice.send` (write) |
| `zoho_mail` | `platform_env` | No — Worker/SMTP configuration | `ZohoMail.messages.CREATE` | `mail.send` (write) |
| `zoho_books` | `zoho_oauth_refresh` | **Yes** — encrypted tenant connection | `ZohoBooks.invoices.READ`, `ZohoBooks.contacts.READ` | `invoices.list`, `invoices.get`, `contacts.list` (all read) |
| `google_drive` | `oauth2_refresh` | **Yes** — encrypted tenant connection | `https://www.googleapis.com/auth/drive.metadata.readonly` | `about.get`, `files.list`, `files.get` (all read) |
| `google_sheets` | `oauth2_refresh` | **Yes** — encrypted tenant connection | `https://www.googleapis.com/auth/spreadsheets.readonly` | `spreadsheets.get`, `values.get` (all read) |
| `github` | `access_token` | **Yes** — encrypted tenant connection | `account:read`, `repository.metadata:read`, `repository.issues:read` (fine-grained equivalents) | `user.get`, `repo.get`, `issues.list` (all read) |
| `instagram` | `meta_page_token` | **Yes** — encrypted tenant connection | `instagram_business_basic` | `account.read`, `media.list` (all read) |
| `composio` | `connected_account` | **Yes** — connected account id + platform key in env | `tools:execute:allowlisted` | `tool.execute` (write, allowlisted tools only) |
| `telegram` | `bot_token` | No — existing Telegram flow; status read-only here | `bot:send_message` | `message.send` (write) |
| `whatsapp` | `meta_page_token` | No — existing customer-channel flow; status read-only here | `whatsapp_business_messaging` | `message.send_reviewed_reply` (write) |
| `facebook` | `meta_page_token` | No — existing company page flow; status read-only here | `pages_read_engagement`, `pages_manage_posts` | `page.get` (read), `page.post.publish` (write) |
| `messenger` | `meta_page_token` | No — existing customer-channel flow; status read-only here | `pages_messaging` | `message.send_reviewed_reply` (write) |

Existing providers keep their current setup and execution paths (for example
`/api/client/integrations/zoho/...`, company publishing, customer messaging).
The generic integration API only reports their status and returns
`409 provider_managed_elsewhere` for save, verify, execute or disconnect
attempts. Their registry operation lists describe existing capability; they are
not executable through `/integrations/:provider/execute`.

The six manageable providers support verification, read operations and local
disconnect. Only Composio has a write operation, and only for tools listed in
`COMPOSIO_ALLOWED_TOOLS`. No writes are implemented for Zoho Books, Google
Drive, Google Sheets, GitHub or Instagram. No payments, publishing or messaging
actions were added to the generic layer.

## Configuration and storage

### Worker configuration

| Name | Kind | Purpose |
| --- | --- | --- |
| `CONTACT_ENC_KEY` | required secret | Encrypts tenant connection credentials with tenant/provider scope binding |
| `GOOGLE_OAUTH_CLIENT_ID` | secret (optional) | Fallback OAuth client id when a Drive/Sheets connection does not contain one |
| `GOOGLE_OAUTH_CLIENT_SECRET` | secret (optional) | Fallback OAuth client secret |
| `COMPOSIO_API_KEY` | secret (optional) | Composio platform API key, sent only as `x-api-key` to `backend.composio.dev` |
| `COMPOSIO_ALLOWED_TOOLS` | variable (optional) | Comma-separated allowlist of Composio tool slugs permitted for `tool.execute` |
| `META_GRAPH_VERSION` | variable (optional) | Instagram Graph API version override (default `v23.0`) |

Names and redacted presence flags are surfaced by `/api/admin/runtime-config`;
values are never returned or logged. See `.dev.vars.example` and
`docs/RUNTIME-CONFIG.md`.

### Migration

`migration-035.sql` is additive and repeatable. Apply locally with:

```bash
node scripts/db.mjs apply migration-035.sql --local
```

It adds:

- `integration_connections` — one row per `(tenant_slug, provider)` for the six
  manageable providers. `account_id` records the provider's own account
  identity separately from `tenant_slug`; `(provider, account_id)` is unique so
  one provider account cannot be attached to two tenants. `secret_enc` stores
  encrypted credentials; `revision` changes whenever a connection is saved or
  disconnected (CAS guard). `scopes_json` stores the server-issued scopes.
- `integration_actions` — durable write ledger keyed by
  `(tenant_slug, provider, idempotency_key)` with `connection_revision`,
  `request_hash`, `state` (`pending|confirmed|failed|uncertain`), `external_id`
  and `error_code`.

No remote migration was applied by this change. Status discovery tolerates a
missing `integration_connections` table and reports `unverified` rather than
failing.

## API

Routes are mounted for signed portal sessions in `src/index.ts`:

- Tenant routes: `/api/client/integrations` — role `clinic_admin` or
  `super_admin`; tenant is always taken from the signed session.
- Platform admin routes: `/api/admin/tenants/:slug/integrations` —
  `super_admin` only, with a tenant existence check.

Both surfaces share the same implementation (`src/lib/integrations/api.ts`).
All responses use `Cache-Control: no-store` and never include credentials,
ciphertext or arbitrary provider body fields.

Mutations require an `Origin` header equal to the API origin. Direct requests to
the Worker must send `Content-Type: application/json` and a JSON object body
(send `{}` for verify and disconnect); the existing Worker gate also bounds
request bodies to 64 KB. The integration API applies stricter 32 KB limits to
save and execute payloads.

### Endpoints

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| GET | `/integrations` | — | `{ integrations: IntegrationStatus[] }` |
| GET | `/integrations/:provider` | — | `{ integration: IntegrationStatus }` |
| PUT | `/integrations/:provider` | `{ config?, credentials?, account_label? }` | `{ ok: true, integration, revision }` |
| DELETE | `/integrations/:provider` | `{}` (through Worker) | `{ ok: true, integration }`; clears local secret and disables the row |
| POST | `/integrations/:provider/verify` | `{}` | `{ ok: true, integration }`; performs a real provider check |
| POST | `/integrations/:provider/execute` | `{ operation, parameters? }` + `Idempotency-Key` for writes | `{ ok, provider, operation, status, data?, receipt?, error?, replayed? }` |

Admin equivalents replace the `/integrations` prefix with
`/api/admin/tenants/:slug/integrations`.

`IntegrationStatus` fields: `provider`, `label`, `category`, `auth`,
`authOwner`, `manageable`, `state` (`configured|unavailable|unverified`),
`configured`, `verified` (true only after a successful verification of the
current revision), `verified_at`, `account_label`, `scopes` and declared
`operations`. A verified connection still reports `state: "configured"` with
`verified: true`; storage uses the internal states `configured`, `verified` and
`disabled`.

Save bodies reject unknown keys (including client-supplied scopes or
credentials not listed below). `account_label` is optional, at most 120
characters, and rejects control characters. Calling PUT without `credentials`
preserves the existing grant where the adapter permits it; changing a provider
identity (for example, changing Zoho Books region) requires credentials again.
DELETE only removes local access; it does not revoke the token at the provider.

### Provider inputs and operations

#### `zoho_books`

- `config`: `{ "region": "us|eu|in|au|jp|ca", "org_id": "<digit string>" }`
- `credentials`: `{ "client_id", "client_secret", "refresh_token" }`
- Operations: `invoices.list` (`page?` 1–1000, `per_page?` 1–50),
  `invoices.get` (`invoice_id` numeric string), `contacts.list` (`page?`,
  `per_page?`)
- Verification refreshes the token and reads one invoice page from the pinned
  regional Books API; the OAuth token's `api_domain` must match the region.

#### `google_drive`

- `config`: `{}`
- `credentials`: `{ "refresh_token", "client_id"?, "client_secret"? }`; client
  id/secret must both be present or both be omitted (Worker env fallback). A
  refresh token is required on first save.
- Operations: `about.get`, `files.list` (`pageSize?` 1–100), `files.get`
  (`fileId`)
- Verification forces a token refresh and reads `about`. Refreshed access tokens
  are cached encrypted with CAS revision checks; returned fields are allowlisted
  metadata.

#### `google_sheets`

- `config`: `{}`
- `credentials`: same shape as Google Drive
- Operations: `spreadsheets.get` (`spreadsheetId`), `values.get`
  (`spreadsheetId`, `range`)
- Verification requires the token response to report the read-only spreadsheets
  scope; otherwise it fails with `scope_unverified` / `insufficient_scope`.
  Returned spreadsheet metadata and up to 500 rows/100 cells per row are
  allowlisted.

#### `github`

- `config`: `{}`
- `credentials`: `{ "token" }` — fine-grained or classic token sent only in the
  `Authorization: Bearer` header
- Operations: `user.get`, `repo.get` (`owner`, `repo`), `issues.list` (`owner`,
  `repo`, `state?` = `open|closed|all`)
- Saved scopes are checked per operation; for example, `issues.list` requires
  `repository.issues:read` in addition to repository metadata. Only allowlisted
  repository/issue fields are returned.

#### `instagram`

- `config`: `{}`
- `credentials`: `{ "access_token" }` — durable Instagram business token sent
  only in the `Authorization: Bearer` header
- Operations: `account.read`, `media.list` (`limit?` 1–25)
- Graph requests use `https://graph.instagram.com/<META_GRAPH_VERSION>`.
  Returned fields are allowlisted. No publishing operation exists.

#### `composio`

- `config`: `{ "connected_account_id": "ca_...", "user_id"?: "..." }`
- `credentials`: omitted or `{}` only; the platform API key belongs in
  `COMPOSIO_API_KEY`, never in the request or database.
- Operation: `tool.execute` with parameters
  `{ "tool_slug": "<slug>", "arguments": { ... }, "idempotency_key"?: "..." }`
- `tool_slug` must be present in `COMPOSIO_ALLOWED_TOOLS` or the request fails
  with `403 tool_not_allowlisted`. The request is claimed in
  `integration_actions` before contacting Composio. `Idempotency-Key` is
  mandatory for this write operation; a confirmed or uncertain outcome replays
  the stored result for the same key/request without a second provider call.
  The same key with a different payload returns `409 idempotency_conflict`; a
  provider-rejected failed action may be retried with the same key.
- Verification reads `GET /api/v3/connected_accounts/:id` and requires
  `status === "ACTIVE"`. Execution calls
  `POST /api/v3/tools/execute/:tool_slug` and confirms only on
  `successful === true` with a provider `log_id`. Ambiguous or missing
  confirmation is recorded as `uncertain` and never automatically resent.

### Execute results and idempotency

- Only connections in verified storage state may execute; otherwise
  `409 connection_not_verified`.
- Read operations may be sent without an idempotency key. Write operations
  require `Idempotency-Key` matching `^[A-Za-z0-9_.:-]{8,128}$` (or Composio's
  `idempotency_key` parameter).
- `status` is `confirmed`, `failed` or `uncertain`. A confirmed result includes
  `receipt: { provider, operation, external_id, confirmed: true, replayed? }`.
  Treat only `receipt.confirmed === true` as a verified provider outcome.
- HTTP status mapping: confirmed `200`; uncertain `502`; retryable failed `503`;
  non-retryable failed `409`. A replayed confirmed receipt is still `200` with
  `receipt.replayed: true`; a replayed uncertain/failed action returns the
  stored state without contacting the provider.
- Provider reads are bounded and sanitized; provider response bodies and
  transport error messages are never returned.

Common route errors include `invalid_input`, `invalid_credentials`,
`invalid_parameters`, `unsupported_operation`, `invalid_idempotency_key`,
`idempotency_key_required`, `connection_not_verified`, `connection_changed`,
`provider_managed_elsewhere`, `provider_not_found`, `not_connected`,
`credentials_required`, `provider_account_already_connected`,
`insufficient_scope`, `tool_not_allowlisted`, `idempotency_conflict`,
`provider_auth_rejected`, `provider_rate_limited`, `provider_unavailable`,
`provider_timeout` and `provider_outcome_uncertain`.

### Existing providers

For reference, the existing flows remain the place to configure and run them:
Zoho CRM/Desk/Bookings/Billing/Mail via `docs/ZOHO_INTEGRATIONS.md` and the
existing `/api/client/integrations/zoho/...` APIs; Telegram, WhatsApp,
Messenger and Facebook via their existing customer messaging and company page
settings. The new integration layer only reports truthful status for them and
never duplicates or overrides their credentials.

## Security and privacy controls

- **Tenant identity vs provider identity:** tenant comes only from the signed
  session (or the admin path's explicit tenant slug after `super_admin` check).
  The provider account id is stored separately and is unique per provider across
  tenants; cross-tenant attempts to reuse an account return
  `409 provider_account_already_connected`.
- **Encryption:** credentials are encrypted with `CONTACT_ENC_KEY` inside an
  envelope bound to `{ tenant, provider }`; load verifies the envelope matches
  the row. Secrets are never returned by status, verify, execute, list or error
  responses.
- **No credential leakage:** secrets are not placed in URLs, logs or error
  messages. Identity and provider payload fields are allowlisted; unexpected
  provider fields are dropped.
- **Bounded outbound HTTP:** `src/lib/integrations/http.ts` enforces HTTPS,
  rejects redirects (`redirect: "manual"`), caps timeout (≤30 s) and response
  bytes (≤1 MB, default 256 KB) and maps provider HTTP statuses to safe codes
  without reading bodies. Only read-safe GET/HEAD calls retry once; OAuth token
  exchanges and all writes are never automatically retried.
- **OAuth token cache:** access tokens are cached encrypted and updated with a
  compare-and-swap on connection revision and prior ciphertext, so a replaced
  connection cannot be resurrected by an in-flight request. A rejected token is
  invalidated best-effort under the same guard.
- **Authorization and CSRF:** client routes require `clinic_admin` or
  `super_admin`; employees are forbidden. Admin routes require `super_admin`.
  State-changing calls require same-origin `Origin`; the Worker enforces the
  same rule globally.
- **Audit ledger:** Composio writes are claimed before the outbound call and
  completed with provider outcome or `uncertain`; ambiguous outcomes are never
  automatically replayed.

## Gated live verification

No live provider smoke was run for this change. When authorized test accounts in
an isolated staging/preview environment are available:

```bash
# Read the script header for all environment variable names. Example:
INTEGRATIONS_SMOKE=1 \
INTEGRATIONS_SMOKE_BASE_URL=https://<staging-worker-host> \
INTEGRATIONS_SMOKE_SESSION=<test-session-cookie-value> \
node --env-file-if-exists=.dev.vars scripts/integrations-smoke.mjs
```

or `npm run integrations:smoke` with `.dev.vars` containing the same variables.
The script:

- refuses to run unless `INTEGRATIONS_SMOKE=1` is set; production hostnames
  additionally require `INTEGRATIONS_SMOKE_ALLOW_PRODUCTION=1`;
- uses only the providers for which complete optional credential variables are
  supplied (Zoho Books, Google Drive, Google Sheets, GitHub, Instagram,
  Composio);
- checks status discovery and that responses contain no sensitive keys;
- saves, verifies, optionally executes one harmless read (except Composio, which
  is verify-only in smoke), and disconnects each connection in a `finally`
  block;
- redacts long token-like strings from any reported error and never prints
  credentials or provider bodies; and
- reports `passed_without_provider_operations_verified` when only status
  discovery ran, never `provider-tested`.

## Limitations and follow-ups

- Live provider verification, including actual provider data reads, remains
  pending sanctioned test accounts. Automated evidence is local + mocked.
- No portal UI page for the six generic connections was added in this change;
  the API is ready for a settings UI. No one-click OAuth consent/redirect flow
  was added; an operator supplies a refresh token/access token for the test
  account.
- Only allowlisted Composio tool execution is implemented as a write path.
  Zoho Books, Google Drive/Sheets, GitHub and Instagram are read-only.
- Existing providers are intentionally unchanged; broader operations should be
  added to their owning flows rather than bypassed here.
