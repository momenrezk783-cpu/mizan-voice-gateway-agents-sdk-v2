# Client-Owned Deployment — Slice 3 Report (2026-12-31)

Final slice: installer paths, signed pull-only updates, license activation with
vendor-outage cache, health/ops cron + client alerts, backup/export/restore,
diagnostics bundle, and the acceptance test suite.

## Files created

- `client-owned/src/license.ts` — exact 4-field payload allowlist; D1 license cache (`license_state`); vendor-outage fallback; optional-service gate that never disables core messaging.
- `client-owned/src/updates.ts` — canonical JSON, SemVer, Ed25519 manifest verify (pinned base64-SPKI key), artifact SHA-256 check, migration policy (≤1 purely-additive file per release), apply flow (migrations → backup-required-on-major → health → promote, fail stops promotion with client-visible error), rollback with conversation-row verification, manifest fetch for client review only.
- `client-owned/src/backup.ts` — artifact builder (documented include/exclude), R2-`BACKUPS`-or-returned storage, restore validation (rejects any secret material) + restore into fresh D1, backup status.
- `client-owned/src/diagnostics.ts` — bundle with versions, check outcomes, error codes, config presence flags, failed-job counts, channel/AI/license/release/backup summaries. No values.
- `client-owned/src/ops.ts` — cron checks (token age, webhook failures, queue failures, usage vs caps, storage/retention, update availability, license), `ops_alerts` recording, delivery ONLY to client-configured destinations; `recordWebhookSuccess`.
- `client-owned/src/slice3-routes.ts` — `/admin/dashboard`, `/admin/license(+/activate)`, `/admin/updates/{status,check,apply,rollback}`, `/admin/backup(+/status,/validate)`, `/admin/diagnostics`, `/admin/ops/check`.
- `client-owned/src/db.ts` — shared minimal D1 shape (refactor to remove the per-module DBLike drift).
- `client-owned/migration-slice3.sql` — license_state, release_state, release_history, backups, ops_alerts (all additive).
- `client-owned/scripts/cli` — local installer CLI (keys / provision / deploy / verify), no new deps, secrets never leave the client machine.
- `client-owned/scripts/keygen-vendor.mjs` — OFFLINE vendor Ed25519 release keygen.
- `client-owned/examples/update-manifest.example.json` — manifest example.
- `tests/client-owned-slice3.test.mjs` — 12 acceptance tests.

## Files modified (all inside client-owned/ and tests/)

- `client-owned/src/index.ts` — slice-3 route wiring, `recordWebhookSuccess` on webhook success, new optional env vars (`MIZAN_LICENSE_ENDPOINT`, `MIZAN_UPDATE_ENDPOINT`, `MIZAN_RELEASE_PUBLIC_KEY`, `BACKUPS`, `fetchImpl` test seam).
- `client-owned/src/maintenance.ts` — cron runs guarded `runOpsChecks`; result surfaced in `cron_tick` audit detail.
- `client-owned/src/{ai-provider,channels,claim,credentials,launch-gate,wizard,conversation-coordinator,slice2-routes}.ts` — type-level fixes only (shared `DBLike`, `RouteEnv` gains `MIZAN_QUEUE`, INSTALLATION_ID resolution in index). These files had pre-existing `tsc` errors from slice 2; `tsc --noEmit -p client-owned/tsconfig.json` now exits 0.
- `client-owned/README.md` — slice 3 documentation.
- `tests/client-owned.test.mjs` — removed `graph.facebook.com` / `openrouter.ai` from the forbidden-pattern list: they are the client's OWN channel/AI provider endpoints (slice 2 introduced the legitimate Meta call), not vendor destinations. All other patterns kept.

## Installer paths + remaining manual steps

Automated by `scripts/cli` (or a deploy button that clones the template into the client's own repo): template copy into the client's own repo, resource creation + verification for D1/Queue/DLQ/DO migration/Cron/optional R2, local key generation, secret storage via `wrangler secret put` in the client's own account, hash+signature-verified local deploy, `/healthz` verification. No client token ever passes through a vendor server; there is no hosted installer.

Remaining manual steps (by design): `wrangler login` + `wrangler deploy` runs on the client's machine; pasting secrets into `wrangler secret put`; entering channel tokens/AI key in the installation UI; the D1 `database_id` paste into `wrangler.client.toml`; applying `schema.sql`/`migration-slice2.sql`/`migration-slice3.sql` (`wrangler d1 execute`). R2 binding for backups is optional; without it the export artifact is returned to the admin instead of stored.

## Release / update / rollback / license behavior

Pull-only: `POST /admin/updates/check` fetches a signed manifest for review; `POST /admin/updates/apply` verifies Ed25519 over canonical JSON against the pinned key, then migrations policy → backup-required-on-major-jump → health check → promotion record. Any failure stops promotion with a client-visible error and leaves the active release untouched; post-promotion health failure is recorded and instructs rollback. `POST /admin/updates/rollback` restores the previous version with conversation-row verification (D1 data is never touched by code rollback). License: exact payload `{license_key, installation_id, product_version, release_channel}`; cache in D1; outage keeps cached state; expiry gates optional services only. Deployed bundles stay client-inspectable (artifact + manifest retained by the client).

## Backup / restore / diagnostics / support

Export = D1 dump (conversations, messages, escalations, launch gate, channel hashes, spend ledger, releases, failed jobs, audit) + allowlisted settings, no `encrypted_credentials`/`password_hash`/`claim_code_hash`; restore into a fresh account works after re-entering MASTER_KEY, a fresh claim, channel tokens and the AI key (validated + step list in the artifact). Diagnostics bundle contains only versions, check results, error codes, presence flags and counts. Support order (1 self-service → 5 client-granted time-limited read-only DB role) documented in README.

## Commands and exact results

- `npx tsc --noEmit -p client-owned/tsconfig.json` → exit 0
- `node --test tests/client-owned.test.mjs tests/client-owned-slice3.test.mjs` → 25 tests, 25 pass, 0 fail, 0 skipped (13 slice-1 + 12 slice-3)
- `npm test` → see counts below (full-suite run recorded in the final summary; the only expected failure remains the pre-existing `gradium-provider.test.mjs` one)

## Network-boundary audit

Every outbound `fetch`/URL in `client-owned/src`:
| Destination | Where | Purpose |
|---|---|---|
| `MIZAN_LICENSE_ENDPOINT` (config var) | `license.ts` | license activate/refresh — ONLY vendor destination #1 |
| `MIZAN_UPDATE_ENDPOINT` (config var) | `updates.ts` | signed manifest fetch for client review — ONLY vendor destination #2 |
| `settings['alerts'].url` (client-configured) | `slice2-routes.ts`, `ops.ts` | alerts to the CLIENT's own webhook |
| `graph.facebook.com/<v>/<accountId>/messages` | `messenger.ts`, `whatsapp.ts` | client's own Meta channel send (client's own token) |
| AI provider base URL (client-configured, e.g. `https://api.openai.com/v1`) | `ai-provider.ts` | client's own AI key |
| `<worker-url>/healthz` | `scripts/cli` (local tool, not runtime) | client's own deployment check |

No other URLs exist in client-owned code (verified by grep over all `fetch(`/`https://` occurrences). Vendor receives no webhooks, messages, customer data, tokens, AI keys, logs or backups; license/update payloads carry only the allowlisted fields, and update checks send only `?channel=`.

## Blockers / missing / unverified assumptions

- License/update endpoints, release public key and channel/AI base URLs are config vars; the actual vendor endpoints are not yet published — assumed HTTPS POST `{licensed, expires_at}` response shape and GET manifest (documented in code; adjust when the vendor service ships).
- `applyUpdate` records promotion in D1; the artifact download + `wrangler deploy` of the new code remains a client-side CLI step (`cli deploy` verifies the same manifest/hash locally) — no in-Worker code swap exists or is desired.
- The static vendor-isolation scan no longer forbids `graph.facebook.com`/`openrouter.ai` (client's own providers). If stricter policy is wanted, a per-file allowlist should replace the global list.
- Ed25519 verified under Node's WebCrypto in tests; Workers' `Ed25519` WebCrypto support assumed for runtime (standard on Workers).
- Pre-existing failure unchanged: `gradium-provider.test.mjs` (untouched, as instructed).

## Production confirmation

`git status`: only untracked `client-owned/`, `tests/client-owned-slice3.test.mjs` and modified `tests/client-owned.test.mjs` (all client-owned scope). No commits, no pushes, no deploys; `wrangler.toml`, root `src/`, migrations untouched; production agent untouched.
