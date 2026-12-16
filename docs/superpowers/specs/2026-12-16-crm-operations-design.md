# CRM & Customer Operations — Design

**Intent.** Complete the native (Mizan-owned) customer lifecycle: contacts/profiles,
register requests, opportunities (create/update/list), follow-up scheduling/listing and
lifecycle, booking status/availability read paths, customer-request tracking, exactly-once
writes, and CRM/Desk execution receipts — without inventing Zoho operations and without
editing the integration adapter internals (`src/lib/zoho/*`, owned by the integrations
workstream).

**What already exists (verified in code).**

- Contacts/profiles: `secure-crm.ts` encrypted contacts keyed by tenant+phone_key;
  `business-core.ts#getCustomerProfile` (contact + requests/opportunities/tasks/documents/calls);
  `GET /api/client/contacts` (masked), `customer_profile` owner tool.
- Register requests: `business-core.ts#registerBusinessRequest` onto `client_queries`,
  already idempotent when a key is supplied (`inquiryId`, main PR #172). Request tracking:
  `crm.ts#listTenantRequests`/`updateTenantRequestStatus`, `GET|PATCH /api/client/requests`.
- Opportunities: create / stage-update / list in `business-core.ts`, API + owner tools.
- Follow-ups: `scheduleTask`/`listTasks` exist; **no status lifecycle update**.
- Booking: `operations.ts#calendarBooking` is already exactly-once (claim row, pending on
  ambiguity, `confirmedBookingId` verification, verified re-read semantics via\n  `booking_operations`); availability is `zoho/api.ts#bookingAvailability` (adapter, read-only
  use); booking status reads exist in workspace executions and owner tools.
- Provider receipts: `zoho_exports` (CRM/Desk) via adapter + `ownerActionStatus`;
  `execution_receipts` owner tool reads exports+bookings but **not** native CRM records.

**Gaps this work closes.**

1. `createOpportunity`, `scheduleTask`, `recordDocument` generate a fresh UUID per call —
   any retry (voice turn, tool retry, HTTP retry) duplicates the record. The quote-intake
   path (`quote-requests.ts#submitQuote`) replays `createOpportunity` on every resubmission
   of the same `requestId`, producing duplicate opportunities today.
2. No follow-up lifecycle transitions (open → in_progress → done/cancelled).
3. Opportunity update is stage-only and not re-read-verified; title/value cannot be corrected.
4. No tenant-scoped receipt read for native CRM records (opportunity/task/request/document).

**Approach (chosen).** Extend the existing `inquiryId` pattern in `business-core.ts` —
deterministic SHA-256-derived IDs per (tenant, operation, idempotency key), `INSERT OR IGNORE`,
then tenant-scoped re-read; a replay returns the first record (`replayed:true`), and a key
reused with a different subject/title is a conflict (`ok:false, conflict:true`), never a
second row and never a silent overwrite. No schema change, no migration. Wire keys through
the REST API (`Idempotency-Key` header or `idempotency_key` body), owner tools (explicit key
or conversation-derived key, mirroring `register_request`), and the quote path
(`quote:<quoteId>`).

Rejected alternatives: a new idempotency table (needs migration, duplicates the deterministic-ID
ledger already used for requests/bookings); natural-key dedupe on title/phone (unsafe —
legitimate repeats exist).

**Interfaces required from the integrations workstream (not implemented here).**

- `exportSessionResult(env, slug, sessionId, 'crm'|'desk', fetcher)` → `{status, external_id,
  replayed?, reconciliation_required?}` — consumed as-is for CRM/Desk receipts.
- `bookingAvailability(env, slug, date, fetcher)` → `{date, slots, time_zone}` — consumed as-is.
- Native CRM records are authoritative locally; any future Zoho CRM/Desk sync of opportunities
  or tasks must go through a claim/receipt ledger equivalent to `zoho_exports` and must not
  report success without a provider-confirmed external id. No such sync is claimed here.

**Non-goals.** No Zoho adapter edits, no production actions, no new tables, no UI redesign,
no changes to `crm.ts` request-status semantics (its update already verifies via row change).

**Verification.** New focused dummy-data test `tests/crm-operations.test.mjs` (tenant A/B
isolation, replay/conflict, lifecycle, receipts, quote replay, booking exactly-once with a
fake webhook provider). Release validation per AGENTS.md: `npm run typecheck` + `npm run build`.
