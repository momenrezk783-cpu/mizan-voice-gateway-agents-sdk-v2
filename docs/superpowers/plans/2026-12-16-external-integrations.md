# External Integrations v1 Implementation Plan

> Execute task-by-task with TDD (failing test first), then commit.

**Goal:** Add a truthful, extensible external-integration layer for the providers listed in the integrations mission without changing existing business skills, Glass Box internals, or existing Zoho/Meta/Telegram/WhatsApp behaviour.

**Architecture:** A static provider registry describes only implemented operations, auth kind, and least-privilege scopes. A new additive migration stores encrypted tenant-scoped connections for providers that had no path (`zoho_books`, `google_drive`, `google_sheets`, `github`, `instagram`, `composio`) and a durable action ledger for idempotent writes. Local adapters implement read-first provider operations with bounded, redirect-free HTTP and explicit retry rules. Existing Zoho/Meta/Telegram/WhatsApp/Mail/Facebook adapters are registered and surfaced, not rewritten. A gated live-smoke script exists for when test accounts are supplied; automated verification uses synthetic data and mocked provider transport only.

**Tech Stack:** TypeScript, Cloudflare Workers/D1, existing `crypto.ts` PII encryption, Node `node:test` + esbuild bundle harness (`tests/security-helpers.mjs`).

**Spec:** Owner mission in session (external integrations audit, 2026-12-16).

## Global Constraints

- Do not modify business skill implementations (`business-skills.ts`, `business-core.ts`, `owner-tasks.ts` skill runners) or Glass Box internals (`glassbox*.ts`).
- No production deployment, no remote D1 writes, no live PII sent to providers.
- Never log or return credentials or arbitrary provider bodies.
- Provider authentication stays separate from tenant identity: platform app credentials live in Worker env; tenant connections store only encrypted per-tenant grants and record provider `account_id` separately from `tenant_slug`.
- Least-privilege scopes only; saved scopes come from the server registry, never the request body.
- No automatic retry of an ambiguous provider write; use a durable claim before the request.
- Existing public exports used by other workstreams stay stable (`exportSessionResult`, `bookingAvailability`, `zohoApi`).

## Review Focus

- Missing migration or older local D1 schema: status discovery must not crash; report unverified/unavailable.
- Cross-tenant connection reuse: tenant B cannot read, verify, disconnect, or execute with tenant A's provider account or revision.
- Secret leakage in API errors, database plaintext, or operation payloads.
- Ambiguous write response: retry with the same idempotency key must not send a second provider request.
- Existing capability discovery and owner booking/tool paths must keep working with the new registry.

---

## Tasks

### Task 1: Migration + connection/action store
- Create `migration-035.sql` (`integration_connections`, `integration_actions`).
- Create `src/lib/integrations/types.ts`, `store.ts`.
- Tests: encrypted credential scope binding, unique provider account ownership, revision bump on save/disconnect, action claim/replay/conflict, failed action retry, ambiguous state never confirmed.

### Task 2: Safe provider HTTP
- Create `src/lib/integrations/http.ts`.
- Tests: timeout/redirect/size rejection, 429/5xx mapping without provider body, read retry only for idempotent GET, no write retry.

### Task 3: Registry + status discovery
- Create `src/lib/integrations/registry.ts`, update `src/lib/capabilities.ts`.
- Tests: every listed provider present; only implemented operations declared; least-privilege scopes; status for existing Zoho/channel/company/mail plus new connection rows; tenant isolation.

### Task 4: New local adapters
- `adapters/zoho-books.ts` (read-only list/read invoices, contacts, org verify).
- `adapters/google.ts` (Drive + Sheets OAuth refresh, scoped read-only operations, CAS token cache).
- `adapters/github.ts` (fine-grained PAT, repo read + issues list).
- `adapters/instagram.ts` (Graph read-only account + media list).
- Tests with mocked provider transport, scope enforcement, region/ID validation, no token in URL/logs.

### Task 5: Composio adapter + generic write ledger
- `adapters/composio.ts` (platform key env, per-tenant connected account id, allowlisted tool execute via `integration_actions`).
- Tests: allowlist enforcement, claim-before-write, replay returns stored receipt with one provider call, timeout -> uncertain no auto-resend.

### Task 6: API routes + wiring
- `src/lib/integrations/api.ts`, export index, wire in `src/index.ts` client and admin routes; update `.dev.vars.example`, `runtime-config.ts` secret names.
- Tests through actual route function with signed-role fixtures: admin-only, same-origin, CSRF, body limits, no secret in responses, cross-tenant denial, new connection flows, existing provider mutations rejected as managed elsewhere.

### Task 7: Docs, interfaces, smoke script, evidence, PR
- `docs/INTEGRATIONS.md`, `docs/INTEGRATION-INTERFACES.md`, `scripts/integrations-smoke.mjs`, `docs/evidence/integrations-2026-12-16.json`.
- Run focused tests, existing Zoho tests, build/typecheck comparison, `git diff --check`. Record actual results and live-verification gaps.
