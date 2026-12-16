# CRM & Customer Operations Implementation Plan

**Goal:** Exactly-once native CRM writes, follow-up lifecycle, verified opportunity updates,
and native CRM receipts — tenant-isolated, no Zoho adapter edits.

**Architecture:** Deterministic derived IDs (existing `inquiryId` pattern) + `INSERT OR IGNORE`
+ tenant-scoped re-read in `src/lib/business-core.ts`; wiring in `src/index.ts` (REST),
`src/lib/owner-tools.ts` (voice/chat tools), `src/lib/quote-requests.ts` (quote replay fix).

**Spec:** `docs/superpowers/specs/2026-12-16-crm-operations-design.md`

## Global Constraints

- Tenant isolation: every read/write scoped by tenant slug/tenant_id; signed-session tenant only.
- Idempotency keys for all retryable writes; replay returns first record, never a duplicate.
- Verify by re-reading D1 before reporting success; never claim Zoho success from local writes.
- Dummy data only in tests; no production actions.

## Tasks

### Task 1: Idempotent native writes + fixtures test (RED first)
- Test: `tests/crm-operations.test.mjs` — opportunity/task/document/request replay + conflict,
  tenant A/B isolation, quote replay creates one opportunity.
- Code: `derivedId` helper (keep `inquiryId` output identical), `INSERT OR IGNORE` +
  re-read + `replayed/conflict` in `createOpportunity`, `scheduleTask`, `recordDocument`,
  `registerBusinessRequest`; pass `idempotencyKey: quote:<id>` in `quote-requests.ts`.

### Task 2: Follow-up lifecycle + opportunity patch
- `updateTaskStatus` (terminal done/cancelled, optimistic status guard, re-read verify).
- `updateOpportunity` (stage/title/value patch, re-read verify); `updateOpportunityStage` delegates.
- REST: `PATCH /api/client/business/tasks/:id/status`; stage PATCH accepts title/value_egp.
- Owner tools: `update_followup`; `update_opportunity` accepts title/value_egp.

### Task 3: Native CRM receipts + booking exactly-once evidence
- `getBusinessReceipt(env, tenant, kind, id)`; REST `GET /api/client/business/receipts/:kind/:id`.
- `execution_receipts` owner tool gains tenant-scoped recent native records.
- Test: `calendarBooking` webhook replay calls provider once; unconfirmed response stays
  pending and is not retried blindly.

### Task 4: Wiring idempotency keys + verification
- REST POST opportunities/tasks accept `Idempotency-Key` header or `idempotency_key` body.
- Owner tools `create_opportunity`/`schedule_followup` accept `idempotency_key`, else derive
  a conversation-scoped key (mirrors `register_request`).
- Run: focused test, `npm run typecheck`, `npm run build`.
