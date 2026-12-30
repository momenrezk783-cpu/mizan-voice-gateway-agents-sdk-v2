# Mizan — Client-Owned Deployment (slice 1)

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

```sh
npx tsc --noEmit -p client-owned/tsconfig.json
npm test                        # includes tests/client-owned-*.test.mjs
npx wrangler deploy -c client-owned/wrangler.client.toml   # in the CLIENT's account
```
