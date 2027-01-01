# Client Zero Staging — Install Log (started 2026-12-31)

Canonical source: `/workspace/mizan-voice-gateway-agents-sdk-v2/client-owned/`
(mirror `mizan-landing/client-owned` = byte-identical sync target only).
Installer path: `client-owned/scripts/cli` — the client installer CLI, run
against the client's own separate Cloudflare account. No vendor account, no
production secrets/webhooks/data, no DNS, no cutover, no commit/push.

## Preflight evidence

| Item | Evidence | Status |
|---|---|---|
| Canonical tree snapshot | 37 files; reproducible hash `343dc52ac5a4083fdde8251ffbf722106da83d2510cac06603e9434e8c42f2f5` (`find . -type f -print0 \| sort -z \| xargs -0 sha256sum \| sha256sum` from `client-owned/`) | recorded |
| Mirror byte-identical | `diff -rq mizan-landing/client-owned mizan-voice-gateway-agents-sdk-v2/client-owned` → identical (re-synced after README edit) | CLOSED |
| P0-1 delta audit missing | `client-owned/DELTA_AUDIT.md` written | CLOSED |
| P0-2 slice-2 report missing | `client-owned/SLICE2_REPORT.md` written | CLOSED |
| P0-3 divergent template copies | Landing copy proven a strict subset; synced; mirror check green | CLOSED |
| P0-4 production-side verification | NOT performed yet (no Cloudflare access) — read-only, before cutover only | STILL_OPEN (P1, does not gate staging) |
| P1 voice/Telegram/SMTP | DEFERRED per owner decision (not dropped); out of staging scope; blocks cutover only if production inventory proves active dependency | PARTIALLY_CLOSED (finding pending P0-4) |
| P1 subdomain | `ai.mizanconsult.com` hosts vendor AI Hub → NOT usable. Decision locked: separate CF account + `clientzero-staging.mizanconsult.com` reserved (no DNS change); first deploy on workers.dev | CLOSED for staging (delegation plan pending, after staging passes) |
| P1 slice-2 test discoverability | `npm run test:client-owned` + per-slice scripts added to package.json; exact commands documented in `client-owned/README.md`. Verified: 13 + 10 + 12 = 35/35 pass | CLOSED |
| Gate scope | Open **for internal staging only** — NOT for cutover or client pilot | recorded |

## Credential storage model (verified from code — not a blocker)

- **Ciphertext (full)**: `encrypted_credentials` D1 table —
  `base64(12-byte nonce ‖ AES-256-GCM ciphertext)` with AAD
  `mizan-client-owned:v1:<installation_id>:<type>` (types e.g.
  `whatsapp:access_token`, `whatsapp:app_secret`, `messenger:access_token`,
  `ai` provider credentials). Written by `storeCredential` on connect/config.
- **Hash + hint only**: `channel_connections.verify_token_hash` (SHA-256) +
  `verify_token_hint` (first 4 chars) — metadata for the webhook verify
  token, not a substitute for the stored secret. Also `claim_code_hash` and
  `password_hash` (PBKDF2) — verification-only.
- **Runtime decryption**: the Worker holds `MASTER_KEY` as a Cloudflare
  account secret (never in D1, never logged); `readCredential` imports it as
  an AES-GCM key and decrypts with the AAD binding, so a ciphertext copied
  out of D1 to another installation/type is undecryptable. Losing
  `MASTER_KEY` = unrecoverable credentials; recovery is re-entering each
  credential through the supported setup flow.
- **No plaintext anywhere in D1** — verified by the slice-3 diagnostics scan
  test; the backup artifact excludes `encrypted_credentials` entirely.

## Installation timeline (t=0 at install start)

- t0: preflight complete; wrangler 4.177.0 installed; `wrangler whoami` →
  not authenticated. **PAUSED for the owner's manual login to the separate
  Cloudflare account.**

## Manual steps taken

1. Owner logged in to the separate staging Cloudflare account
   (`Mizan-consult`, account id `521fa9cb065a685d9cc5ad6b6a6f0f89`) via
   `wrangler login --browser=false` + manual OAuth callback handoff (the
   localhost:8976 callback cannot fire on the owner's machine — first
   attempt timed out and was redone with a fresh link).
2. Owner-confirmed empty account (no D1/queues/R2 — verified NOT the vendor
   production account). R2 is not enabled on this account yet.

## Installer defects found so far

1. **`cli provision` calls bare `wrangler`,** which is not on PATH (needs
   `npx`); every automated creation silently "failed" and fell back to
   manual-step instructions. Product defect.
2. **`cli keys` prints secrets but the CLI never puts them with the client
   config** — following its output naively with plain `wrangler secret put`
   targeted the WRONG worker (default wrangler.toml, name
   `mizan-voice-gateway`): a draft worker with that name was created in the
   staging account and had to be deleted. The README documents the correct
   `-c wrangler.client.toml` form but the CLI output itself does not.
3. **`scripts/cli`: `createPublicKey` not imported** → signature verification
   crashed with ReferenceError. Fixed in `scripts/cli` (ships to clients).
4. **`ConversationCoordinator` was not exported from `src/index.ts`** →
   `wrangler deploy` rejected the DO binding. Fixed with a re-export (ships
   to clients). Rebuilt artifact `0.1.0-staging.3` after this fix.
5. **`cli deploy` reports failure even when `wrangler deploy` succeeded**
   (npx/exit-code handling); the deploy had actually landed. False alarm.

## Install progress (t≈35 min)

| Step | Evidence |
|---|---|
| Provision | D1 `mizan-client-db` (`d1e30ae1-e07d-4b16-9488-4386da316190`), queues `mizan-client-background` + `mizan-client-dlq`. R2 skipped: account has R2 not enabled → BACKUPS stays in returned-artifact mode (optional feature). |
| Schema | `schema.sql`, `migration-slice2.sql`, `migration-slice3.sql` applied to remote D1 |
| Secrets | `MASTER_KEY`, `SESSION_SECRET`, `MIZAN_CLAIM_CODE` generated by `cli keys` locally and stored via `wrangler secret put -c wrangler.client.toml`; values never printed to chat |
| Release path | Offline Ed25519 keygen → bundle tar.gz (`client-owned-bundle.tar.gz`, sha256 `7c725488…48e1c1`) → signed manifest `0.1.0-staging.3` → `cli deploy` verified hash + signature before deploying |
| Deploy | `https://mizan-client-owned.mizan-consult.workers.dev` — version `38218c5b-b019-4449-96bd-10def0318b6d` |
| healthz | 200 `{status:ok, database:true, installation:"unclaimed"}` |
| Claim flow (real, no seeding) | wrong-code → `Claim rejected` (403); claim code issued via `POST /setup/claim-code`; hosting-account secret set to the displayed code; claim succeeded → `{claimed:true, installationId:98cc189c-…}`. First two successful-code attempts hit secret propagation delay — recorded as installer friction (no retry guidance in output). Attempt budget shows in D1 (claim_attempts=3). |
| Claim secret rotated | `MIZAN_CLAIM_CODE` deleted from the worker after claim |
| First admin | Created via `POST /setup/admin` (`staging-admin@mizan-consult.local`; password generated locally, kept at `/tmp/staging-admin-pw`, not shown in chat) |
| Admin login | Correct creds → 200 `{authenticated:true}` on `POST /admin/login`; wrong password → 401 `Invalid credentials` |
| Wizard state | 6 steps, 0 completed — next: account_checklist, business_profile, ai_provider … |

**PAUSED** at the AI-provider step: configuring a test AI key is a
provider-approval step owned by the operator (see chat).

## Update: OpenRouter integration (2026-12-31, t≈70 min)

- Read the OpenRouter quickstart; the product already supported
  openai-compatible providers, but `/admin/ai/config` could not set the base
  URL — **installer defect #6** fixed (additive, ships to clients): optional
  `baseUrl` in config, persisted in settings, used by both test and reply
  paths.
- **Installer defect #7 (most severe):** admin session verification re-read
  the legacy multi-user tables absent from the client schema, so every
  `/admin/*` route returned 401 forever after login. Fixed with a client
  session verifier that re-authorizes live against `admin_users`
  (`client-owned/src/admin-session.ts` — same fail-closed semantics; ships
  to clients).
- `client-owned/scripts/openrouter-smoke.mjs` added: one end-to-end
  chat-completions request with error handling, key from
  `OPENROUTER_API_KEY` env only.
- Deployed `0.1.0-staging.5` (sha256 `ff9ca11f…660b74`, version
  `328ffd91-3452-495b-a77a-3dcb3daa03d2`) after 35/35 tests + tsc exit 0.
- Staging configuration through the supported setup flow: admin login →
  `POST /admin/ai/config` (provider `openai-compatible`, key stored
  encrypted, baseUrl `https://openrouter.ai/api/v1`, dailyCap 0.5,
  perConversationCap 0.05) → `POST /admin/ai/test` → **real provider test
  through the worker succeeded** (usage shape: reported). Key entered once
  via the API and never printed; owner was advised to rotate it since it
  transited chat.

## Update: slice-4 (2027-01-01)

Scope: profile versioning + derived setup checklist + real-traffic launch-gate
evidence + webhook_events (redacted) + gate evidence invalidation on channel
change.

Changes (additive only):
- `migration-slice4.sql`: new tables `profile_versions`, `webhook_events`
  (redacted references only — no PSIDs/phone numbers/raw payloads). Applied to
  the staging D1 remotely: num_tables 20, rows_written 11.
- `src/wizard.ts`: extended `BusinessProfile` (description, services, hours,
  location, contact, policies, languageTone, handoffContact), profile
  normalization, `getBusinessProfileVersion`. Versioning is best-effort: saves
  never block if `profile_versions` does not exist yet (pre-migration).
- `src/setup-status.ts` (NEW): `deriveSetupChecklist` — checklist derived from
  STORED EVIDENCE, never manual checkboxes; disabled channels do not block
  launch; enabled channels must be verified.
- `src/channels.ts`: `timingSafeEqualHex` for hub challenge verify-token
  compare; `invalidateChannelGateEvidence` on every connect/reconnect/rotate
  (drops channel-scoped gate evidence + checks, audits the invalidation);
  `recordGateEvidence`; AI reply pipeline now builds its system prompt from the
  CURRENT business profile (persona, knowledge, boundaries, escalation) instead
  of a hard-coded string; real signed-webhook traffic records evidence for
  `inbound_test_received`, `spend_caps_active`, `outbound_test_sent` (redacted
  sha256 refs only) via the `evidence` flag — self-tests never record evidence.
- `src/client-queue.ts`: passes `evidence: true` (reached only through
  signature-verified live webhooks).

Release: v0.1.0-staging.6
- bundle sha256: ad52946e1a03aba19d01b45299d1386adeebe7593a47f7bcfcd661dc0b9e3571
- manifest signed Ed25519, verified by `cli deploy` against the pinned key
- wrangler version id: 7b042a15-5381-4056-85dd-fc32f956fbe5
- `GET /healthz` → {"status":"ok","database":true,"installation":"claimed"}

Verification:
- `npx tsc --noEmit -p client-owned/tsconfig.json` → exit 0
- `npm run test:client-owned` → 13/13 + 10/10 + 12/12 (35/35)

Defects noted this slice:
- #8: `cli deploy` expects the manifest field `artifactSha256`; an early draft
  manifest with `bundleSha256` was rejected (correctly stopped, good gate) but
  the example manifest in the docs does not document the exact field set.
- #5 recurrence: after a fully successful deploy, `cli deploy` still prints
  "wrangler deploy failed — MANUAL STEP" (false negative).

Mirror: resynced after slice-4 → `diff -rq -x .wrangler` → MIRROR_IDENTICAL.
Gate status unchanged: open for INTERNAL STAGING ONLY — no cutover, no DNS,
no client pilot.

## Update: slice-4.1 acceptance audit (2027-01-01)

Fixes and evidence audit — staging only, no DNS/cutover/production/commit.

### 1. Evidence audit (read-only, pre-fix)
- launch_gate_checks: EMPTY (no rows). channel_connections: EMPTY (no rows).
  launch_gate_evidence: EMPTY. Nothing was ever recorded because no real
  signed Meta webhook ever reached the staging worker — no Messenger or
  WhatsApp assets were ever connected.
- callers of handleInboundMessage with evidence: audit proved only
  client-queue.ts sets evidence:true; the admin gate "drive" self-test and
  all tests call it without the flag. A regression test now enforces this
  statically (evidence:true may only appear in client-queue.ts).
- DEFECT FOUND + FIXED: stored refs were plain sha256(externalId) prefixes
  (unsalted, linkable across installations). Replaced with HMAC-SHA256
  (HKDF from MASTER_KEY, salt "mizan:gate-evidence:v1", info
  "installation:<id>" — domain-separated, installation-specific),
  prefixed "hmac:". Tests prove ref != sha256 and differs per installation.

### 2. Test coverage
- Why the total stayed 35: slice-4 code shipped with NO dedicated test file;
  slice-4 behavior was only indirectly covered by pre-existing slice 1-3
  tests. NOT acceptable — fixed.
- NEW tests/client-owned-slice4.test.mjs (11 tests, run via
  test:client-owned:slice4): HMAC-not-sha256, per-installation ref difference,
  evidence-flag isolation (no flag -> zero rows; flag -> three checks),
  static caller audit, migration-degraded checklist (missing tables ->
  migration_required item, gate stays closed), migration ledger present ->
  no degraded item, manifest fixture (documented example accepted; bad
  artifactSha256 rejected naming field + expected type), hostile profile
  capped + DATA-labelled + operator rules keep final word, null-profile
  fallback.
- New total: 46/46 (13 + 10 + 12 + 11). tsc exit 0.

### 3. Migration safety
- Fixed: deriveSetupChecklist now detects missing slice-4 tables / missing
  ledger row and reports DEGRADED + forces launchGateOpen=false (no silent
  healthy fallback).
- migration-slice4.sql is idempotent (IF NOT EXISTS everywhere) and now
  records into a schema_migrations ledger ('slice4', INSERT OR IGNORE).
  Re-ran remotely: idempotent, ledger row present.
- Installer application path: fresh clients get schema.sql + migrations via
  `cli provision`/documented wrangler d1 execute steps; upgrades re-run
  migration-slice4.sql (idempotent) — the checklist reports degraded until
  the ledger row exists.
- Staging tables: 20. NO pre-migration export existed before the first
  slice-4 apply (gap — noted; first apply happened before this audit).
  Nothing destructive was rerun. Recommend taking a backup export before
  any future migration.

### 4. Installer defects
- #5 FIXED: cli deploy success = wrangler exit status 0 AND post-deploy
  healthz 200 (never output matching). Proven live: deploy v0.1.0-staging.7
  printed "post-deploy healthz check PASSED".
- #8 FIXED: manifest schema documented (client-owned/docs/RELEASE_MANIFEST.md)
  with complete example; artifactSha256 stays canonical (bundleSha256
  accepted with deprecation warning); validation errors name field + expected
  type; new `cli validate-manifest` subcommand + fixture tests.

### 5. Profile prompt safety
- normalizeProfile now caps every field (120/300/1000/4000 chars by role) and
  strips control chars; prompt wraps profile in <client_profile> DATA-ONLY
  delimiters with operator boundaries + escalation repeated AFTER the block.
- Hostile-profile test (20k-char injection payload) passes.

### Release: v0.1.0-staging.7
- bundle sha256: dac10e65b27eb9aac4374e8962adfa70fb2c9f51c7883e263d35b6ac6b144a13
- Ed25519-signed manifest, validate-manifest OK, deploy + healthz PASSED.

### Real-channel acceptance (explicit)
- Real Messenger inbound + outbound: FAIL/INCOMPLETE — never attempted; no
  Meta app/page connected.
- Real WhatsApp inbound + outbound: FAIL/INCOMPLETE — never attempted; no
  WhatsApp business number connected.
- Gate: CLOSED (correct — no channels configured, gate checks empty).

### Blockers before real-channel acceptance / Phase C
1. Test Meta assets needed: one Meta app (or two) with a test page (Messenger)
   and a WhatsApp test number; webhook subscription pointed at
   https://mizan-client-owned.mizan-consult.workers.dev/webhooks/{messenger|whatsapp}.
2. Owner must connect channels through the admin setup flow (no secrets in chat).
3. Real inbound message + provider-accepted outbound reply to arm gate evidence.
4. R2 still not enabled in the staging account (optional backups run degraded).
5. Rotate the OpenRouter key that transited chat earlier.
