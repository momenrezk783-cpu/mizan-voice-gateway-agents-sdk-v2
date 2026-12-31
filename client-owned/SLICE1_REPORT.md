# Client-Owned Deployment — Slice 1 Report (2026-12-31)

## Extraction map (full audit: /workspace/client-owned-audit.md)

| Component | Classification |
|---|---|
| D1 schema/core (`schema.sql`, migrations) | adapt — minimal client subset in `client-owned/schema.sql` |
| Session/admin auth (`src/lib/auth.ts`) | keep-as-is (reused: PBKDF2 + HMAC session cookie) |
| Crypto (`src/lib/crypto.ts`) | adapt — new AAD-bound AES-256-GCM in `client-owned/src/credentials.ts` |
| Tenant registry (`tenants`, `resolveTenant`, KV `TENANT_CONFIG`, `hub_tenant_links`) | **remove** from client runtime — absent by design |
| Central auth / AI Hub (`src/lib/central-auth.ts`, `MIZAN_HUB_*`) | **remove** |
| Langfuse tracing, Analytics Engine, Workers-logs-dependent dashboards | **remove** |
| Zoho remnants (`zoho_*` tables/docs) | **remove** (no HTTP client in src; provenance unknown) |
| Integrations (Composio, GitHub, Google, Instagram, Telegram, Cal.com) | remove from slice 1; re-add per-channel in later slices |
| Channel webhooks (Meta/WhatsApp/Messenger/Telegram) | adapt — generic `/webhooks/:channel` intake with encrypted per-channel token (fail-closed) |
| Queue + background outbox (`src/lib/background*.ts`) | adapt — new minimal queue consumer in `client-owned/src/maintenance.ts` |
| Cron handlers | adapt — health / claim-expiry / retention in `runCron` |
| Voice agent (Deepgram/Workers AI/ElevenLabs/Gemini/Gradium/Kemetone) | adapt later (slice 2/3); outbound providers listed in audit |
| Payments (Paymob, XPay), QR service, social share | remove from client runtime |
| Cross-script DOs (`opencode-harness-example`, `mizan-company`) | **remove** |
| R2 (`AUDIO_BUCKET`) | missing-unknown — declared but never wired; optional R2 binding in `wrangler.client.toml` for slice 3 |

## Files created (nothing modified; nothing committed/pushed)

- `client-owned/schema.sql` — installation_state, admin_users, encrypted_credentials, settings, conversations, messages, audit_events, failed_jobs
- `client-owned/src/credentials.ts` — AES-256-GCM, unique 12-byte nonce, AAD `mizan-client-owned:v1:<installation_id>:<type>`
- `client-owned/src/claim.ts` — claim issuance/verification (constant-time, 24 h expiry, one-time status transition, 10-attempt budget), first-admin gate, admin login
- `client-owned/src/conversation-coordinator.ts` — per-conversation DO, dedupe only; D1 is the durable copy (DO hydrates/records after D1 write)
- `client-owned/src/maintenance.ts` — queue consumer (idempotent persist → failed_jobs) + cron (health, claim expiry, RETENTION_DAYS)
- `client-owned/src/index.ts` — Worker: `/healthz`, `/setup/*`, `/admin/*`, `/webhooks/:channel`, scheduled, queue
- `client-owned/wrangler.client.toml` — client-account resources, DO migration, queue+DLQ, cron, optional R2
- `client-owned/tsconfig.json`, `client-owned/README.md`
- `tests/client-owned.test.mjs` — 13 tests

## Security decisions

- Claim = knowledge of displayed code (SHA-256 stored, plaintext shown once) AND ability to set `MIZAN_CLAIM_CODE` secret in the client's own account. Constant-time compare, expiry, one-time transition `unclaimed→claimed`, attempt budget; code invalidated after claim; README instructs rotation/deletion.
- Admin auth reuses `src/lib/auth.ts` (PBKDF2 100k, signed `__Host-mizan_session` cookie). No new weak scheme.
- `MASTER_KEY` (32-byte, `openssl rand -base64 32`) lives only as a client-account secret; loss = unrecoverable credentials, documented reconnect path, no vendor escrow.
- Webhook tokens: encrypted per-channel credential, fail-closed when unset; Bearer compare in constant time.
- `/healthz` returns only `{status, database, installation, version}`.

## Commands and results

- `npx tsc --noEmit -p client-owned/tsconfig.json` → exit 0
- `npx tsc --noEmit` (root) → exit 0
- `node --test tests/client-owned.test.mjs` → 13/13 pass
- `npm test` → 389 tests: 385 pass, 1 fail (pre-existing `gradium-provider.test.mjs:74`, TTS fallback order, fails without my files too), 3 skipped

## Blockers / missing / unverified

- Pre-existing gradium TTS test failure (out of slice; not fixed to avoid touching production code).
- `ADMIN_PASSKEY_HASH` declared but unenforced in repo; `AUDIO_BUCKET` unwired; Zoho tables without client code; OpenCodeAgent DO source not in repo (audit details).
- Production D1 re-key on extraction: rows encrypted under vendor-held `CONTACT_ENC_KEY`/`SESSION_SECRET` need rotation (slice 3 tooling).
- Claim rate limit uses the D1 counter (per-installation, survives restarts) — correct but coarse; no per-IP limiting yet.
- Channel signature verification (Meta X-Hub-Signature-256 etc.) deferred to slice 2 with the channel connection work.

## Production confirmation

`git status` shows only untracked `client-owned/` and `tests/client-owned.test.mjs`. No commits, no pushes, no deploys; `wrangler.toml`, `src/`, migrations untouched.
