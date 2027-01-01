# Client Zero — Delta Audit (2026-12-31)

Delta between the production website deployment inventory
(`/workspace/client-owned-audit.md`, verified against branch `main` @ `4f03b86`)
and the client-owned product (`client-owned/`, slices 1–3). Read-only audit;
production untouched; nothing committed or pushed.

## Verification evidence (this audit, run 2026-12-31)

| Check | Command | Result |
|---|---|---|
| Client-owned typecheck | `npx tsc --noEmit -p client-owned/tsconfig.json` | exit 0 |
| Slice 1 tests | `node --test tests/client-owned.test.mjs` | 13/13 pass |
| Slice 3 tests | `node --test tests/client-owned-slice3.test.mjs` | 12/12 pass |
| Slice 2 tests | `node --import ./tests/ts-register.mjs --test tests/slice2-client-owned.test.mjs` | **10/10 pass** |
| Template copies | `diff -rq mizan-landing/client-owned mizan-voice-gateway-agents-sdk-v2/client-owned` | identical (reconciled 2026-12-31: gateway copy is authoritative, landing copy synced) |

## P0 checklist — all closed

| # | Blocker found in Phase A | Resolution | Status |
|---|---|---|---|
| 1 | No delta audit existed | This document | **CLOSED** |
| 2 | Slice 2 had no completion report | `client-owned/SLICE2_REPORT.md` written from code + passing tests | **CLOSED** |
| 3 | Two divergent `client-owned/` copies | Gateway copy proven a strict superset (adds landing page); `mizan-landing/client-owned` synced to it byte-for-byte (verified identical). Only the gateway repo is the release template; the landing copy is a mirror. | **CLOSED** |
| 4 | Production-side state (deployed secrets, live D1 volumes, registered webhooks) unverifiable from repo | **Open — P1, not P0**: blocks cutover accuracy, not staging install. Staging runs on a fresh account with fresh resources; the gate forbids touching production. Must be closed by read-only Cloudflare/account inspection before Phase C migration and definitely before DNS/webhook/traffic cutover. | **P1 — carried to Phase C** |

## Gate statement

Fix slices 1, 2 and 3 are complete with passing tests and reports; no open P0
remains. **The hard gate to begin Phase B (staging installation) is MET.**
Phase B has NOT been started pending the user's go-ahead, and per the standing
constraints: no DNS/webhook/traffic cutover, no commit/push, no production
modification, and no plaintext secrets anywhere in these reports.

## Remaining P1s / decisions carried forward (none gate staging)

1. **Production-side read-only inventory** (item 4 above) — before cutover.
2. **Voice scope decision**: `MizanVoiceAgent` DO + Deepgram/ElevenLabs/TTS
   exist in production but not in the client-owned product. Either port them
   as generic product features (later slice) or declare voice
   INTENTIONALLY_DROPPED for Client Zero. Messaging-only staging proceeds
   regardless.
3. **Telegram / SMTP**: not ported to the product — same decision shape as
   voice; staging can run without them.
4. **Slice-2 test command getcha** documented in SLICE2_REPORT.md; the suite
   must be run with the ts-register loader. (Candidate: make
   `client-owned.test.mjs`-style bundling uniform in a later slice.)
5. **Subdomain**: `ai.mizanconsult.com` currently hosts the vendor AI Hub
   (`MIZAN_HUB_ORIGIN`). Staging on that hostname is NOT possible without
   cutover. Proposal for user approval: a dedicated subdomain, e.g.
   `clientzero-staging.mizanconsult.com`, or a separate Cloudflare account
   with its own domain. Decision + explicit approval required before any DNS.
6. **Separate account preference**: staging should use a separate Cloudflare
   account to prove the ownership boundary. If the same account is used, the
   weaker boundaries are: shared Workers Logs visibility, shared KV/DO
   namespace administration, and account-level admin (a super-user of the
   vendor account could reach staging resources) — the application-level
   isolation (fresh D1/Queue/DO/R2/secrets) still holds.
