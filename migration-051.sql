-- Operations additions, AFTER 001–050. Additive and repeatable; no existing table rebuild.
-- Booking availability engine: the missing piece between "a booking request"
-- (booking_operations, status pending/confirmed) and an ACTUAL confirmed slot.
-- Design notes:
--  * tenant_business_hours: per-tenant weekly hours config (JSON), one row per tenant.
--  * booking_schedule: the concrete slot a booking occupies. One active schedule row
--    per booking idempotency key; UNIQUE(tenant_slug, slot_start) prevents double
--    booking of the same time slot without any read-then-write race.
--  * Nothing here rebuilds or alters existing tables.

CREATE TABLE IF NOT EXISTS tenant_business_hours (
 tenant_slug TEXT PRIMARY KEY REFERENCES tenants(slug),
 config_json TEXT NOT NULL CHECK(length(config_json) BETWEEN 2 AND 4000),
 timezone TEXT NOT NULL DEFAULT 'Africa/Cairo',
 updated_at INTEGER NOT NULL DEFAULT(unixepoch())
);

CREATE TABLE IF NOT EXISTS booking_schedule (
 tenant_slug TEXT NOT NULL,
 idempotency_key TEXT NOT NULL,
 slot_start INTEGER NOT NULL CHECK(slot_start > 0),
 duration_min INTEGER NOT NULL DEFAULT 30 CHECK(duration_min BETWEEN 5 AND 480),
 service TEXT,
 created_at INTEGER NOT NULL DEFAULT(unixepoch()),
 PRIMARY KEY(tenant_slug, idempotency_key),
 FOREIGN KEY(tenant_slug, idempotency_key) REFERENCES booking_operations(tenant_slug, idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_booking_per_slot
 ON booking_schedule(tenant_slug, slot_start);
CREATE INDEX IF NOT EXISTS slot_lookup ON booking_schedule(tenant_slug, slot_start);

-- Cron-side bookkeeping for scheduled report packs: last successful run per
-- definition. State lives in D1 (never in memory) and survives deploys.
CREATE TABLE IF NOT EXISTS report_pack_runs (
 tenant_slug TEXT NOT NULL,
 definition_id TEXT NOT NULL,
 last_run_at INTEGER NOT NULL DEFAULT(unixepoch()),
 status TEXT NOT NULL CHECK(status IN ('ok','failed')),
 detail TEXT,
 PRIMARY KEY(tenant_slug, definition_id)
);
