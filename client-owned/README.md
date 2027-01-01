# Mizan — Client-Owned Deployment (slice 1–3)

One installation serves **one client** and runs entirely inside that client's
own Cloudflare account. The vendor (Mizan) owns only the product code,
releases, documentation and a minimal license/update service. The vendor
**never** receives webhooks, messages, customer names, phone numbers, channel
tokens, AI keys, conversation logs or permanent access to the client account.

## Ownership boundary

| Owned by client | Owned by vendor |
|---|---|
| Hosting account, deployed code copy | Product source code, releases |
| D1 database, DO state, queues, R2 | Documentation, license/update service |
| Channel tokens, AI provider account & key | (nothing else) |
| MASTER_KEY, conversations, logs, backups | |

No hosted installer ever asks the client to paste hosting or channel tokens
into a vendor website. License/support expiry never disables the installed
core product (cron expiry checks only gate optional services in later slices).

## What exists in slice 1

- **One Worker** (`src/index.ts`): dashboard/admin APIs, webhook intake, health.
- **`ConversationCoordinator` DO** (`src/conversation-coordinator.ts`): one
  instance per active conversation; duplicate suppression only. **D1 is the
  durable source of truth** — the DO never holds the only copy.
- **Queue** (`mizan-client-background`): message processing off the webhook
  response path; repeated failures land in `failed_jobs`.
- **Cron** (`*/15`): health check, claim-code expiry cleanup, optional
  retention deletion (`RETENTION_DAYS` var).
- **D1 schema** (`schema.sql`): installation state, admin account, encrypted
  credentials, settings, conversations, messages, audit events, failed jobs.
- **Health endpoint** `/healthz`: `{status, database, installation, version}` —
  no secrets, no client content.
- **R2**: optional, commented in `wrangler.client.toml` (slice 3).

## First-run claim flow

1. New install starts `unclaimed`. Client fetches a temporary claim code:
   `POST /setup/claim-code` → shown once, expires in 24 h.
2. Client proves control of their own hosting account:
   `wrangler secret put MIZAN_CLAIM_CODE` with that exact code.
3. `POST /setup/claim {code}` verifies: constant-time comparison against both
   the stored SHA-256 of the displayed code **and** the hosting-account
   secret; 24 h expiry; one-time use (status transition); 10-attempt rate
   limit. A visitor who cannot set secrets in the hosting account cannot claim.
4. Only after a successful claim may the first admin be created
   (`POST /setup/admin`).
5. After claim the code is invalidated in D1 and the setup flow instructs the
   client to **delete or rotate** `MIZAN_CLAIM_CODE`.

## Credential encryption

- `MASTER_KEY` — 32-byte key (`openssl rand -base64 32`), stored as a Worker
  secret in the **client's own account**, never transmitted or logged.
- Stored credentials use **AES-256-GCM** with a unique 12-byte nonce per
  secret and AAD binding: `mizan-client-owned:v1:<installation_id>:<type>`
  (`src/credentials.ts`).
- **Losing MASTER_KEY means stored credentials cannot be recovered.** The
  recovery is to reconnect each channel with fresh credentials; there is no
  vendor escrow, by design.

## Admin authentication

Reuses the existing product stack (`src/lib/auth.ts`): PBKDF2 (100k
iterations, SHA-256) password hashing and HMAC-SHA256 signed session cookies
(`__Host-mizan_session`, HttpOnly/Secure/SameSite=Strict). No custom weak
scheme was invented.

## Run

## Slice 3: installer, updates, license, backup, diagnostics

### Installer paths (both client-side only)

1. **Deploy-button / template copy path** — the client copies this repo (the
   template) into their OWN repository, then provisions resources in their OWN
   Cloudflare account: `wrangler d1 create mizan-client-db`,
   `wrangler queues create mizan-client-background` (+ `mizan-client-dlq`),
   optional `wrangler r2 bucket create mizan-client-media` (bind as `BACKUPS`
   for backup storage), then `npx wrangler deploy -c client-owned/
   wrangler.client.toml`. Every resource, secret and log stays in the client
   account; no client token ever passes through a vendor server.
2. **Local CLI path** — `client-owned/scripts/cli` (Node, no new deps):
   - `cli keys` — generates MASTER_KEY / SESSION_SECRET / claim code locally
     and prints the exact `wrangler secret put` commands. Nothing is uploaded.
   - `cli provision` — creates and verifies D1/Queue/DLQ/R2, printing a guided
     manual step + verification check whenever automation is not possible.
   - `cli deploy <bundle.tar.gz> <manifest.json> [--config ...]` — verifies the
     artifact SHA-256 against the manifest and the manifest Ed25519 signature
     against the pinned vendor key, then runs `wrangler deploy` locally.
   - `cli verify <worker-url>` — post-deploy `/healthz` check.
   Deployed bundles remain fully client-inspectable: keep the artifact,
   manifest and extracted source in the client's own repo and diff each release.

### Signed updates (pull-only, client-approved)

- Releases carry SemVer version, channel (`stable` default, `beta` opt-in),
  manifest, artifact SHA-256 and an Ed25519 signature (see
  `examples/update-manifest.example.json`). The vendor public key is pinned at
  install (`MIZAN_RELEASE_PUBLIC_KEY`, base64 SPKI; vendor-side offline keygen:
  `scripts/keygen-vendor.mjs`).
- `POST /admin/updates/check` fetches the manifest for review; nothing applies
  automatically. `POST /admin/updates/apply` verifies the signature, enforces
  the migration policy (at most ONE purely-additive migration per release, so
  the previous version still runs), requires a backup before a major jump,
  runs a health check, and records promotion in `release_state`/`release_history`.
  Failed health checks stop promotion with a client-visible error.
- `POST /admin/updates/rollback` restores the previous release record; the
  conversation row count is verified before/after — no conversation data loss.
  The actual code deploy is always `wrangler deploy` run by the CLIENT.

### License activation (the only vendor outbound calls)

- Outbound payload is an EXACT allowlist: `{license_key, installation_id,
  product_version, release_channel}` — extra fields are stripped, missing ones
  rejected (`src/license.ts`).
- License state is cached in D1 (`license_state`); a vendor outage keeps the
  cached state and messaging never stops. Entitlement expiry gates optional
  services only — never the core product.
- Update manifests are fetched from `MIZAN_UPDATE_ENDPOINT` for review only.

### Health / ops

The cron (every 15 min) additionally checks token-age risk, webhook and queue
failures, AI usage vs caps, storage/retention pressure, update availability and
license state (`src/ops.ts`). Alerts go ONLY to the client-configured
destination (`PUT /admin/alerts`, webhook or log) and are recorded in
`ops_alerts`. `GET /admin/dashboard` shows install version/channel, channel
health, AI cap status, last successful webhook, failed jobs and backup status —
never secrets.

### Backup / export / restore

- `POST /admin/backup` builds an artifact (D1 dump + config-without-secrets)
  stored in the client account (R2 `BACKUPS` binding when bound, else returned).
  Includes conversations, messages, escalations, channel connection hashes,
  spend ledger, releases, failed jobs, audit and allowlisted settings.
  Excludes `encrypted_credentials`, `claim_code_hash`, `password_hash`.
- Restore into a fresh account: apply schema + migrations, run
  `POST /admin/backup/validate` + `restoreBackup`, then re-enter MASTER_KEY
  (fresh claim), channel tokens and AI key. Documented step list is in the
  artifact and `validateBackupArtifact`.

### Diagnostics & support

- `GET /admin/diagnostics` — ONLY versions, health results, error codes,
  config presence flags, failed-job counts, channel/AI summaries. A scan test
  (`tests/client-owned-slice3.test.mjs`) proves no secrets and no conversation
  content in the default bundle.
- Support order: (1) self-service dashboard/diagnostics, (2) docs/community,
  (3) vendor support with bundle only, (4) client-run read-only queries,
  (5) last resort: time-limited, client-revocable read-only DB role in the
  CLIENT account. The vendor never holds standing credentials.

### Run

```sh
npx tsc --noEmit -p client-owned/tsconfig.json
npm run test:client-owned       # all three suites (35 tests)

# Exact per-slice commands (slice 2 needs the TS loader — running it bare
# fails with ERR_MODULE_NOT_FOUND):
npm run test:client-owned:slice1   # node --test tests/client-owned.test.mjs
npm run test:client-owned:slice2   # node --import ./tests/ts-register.mjs --test tests/slice2-client-owned.test.mjs
npm run test:client-owned:slice3   # node --test tests/client-owned-slice3.test.mjs
npx wrangler deploy -c client-owned/wrangler.client.toml   # in the CLIENT's account
```
