-- ============================================================================
-- Mizan client-owned deployment — slice 4 migration
-- Business-profile versioning, webhook status events, launch-gate evidence.
-- Applied on top of schema.sql + slice2/3 migrations in the client's own D1.
-- No vendor-owned tables. All purely additive.
-- ============================================================================

-- Every save of the business profile creates an immutable version row; the
-- wizard state always points at the current one. The reply builder reads the
-- current profile only.
-- Migration ledger: applied once, INSERT OR IGNORE keeps re-runs idempotent.
CREATE TABLE IF NOT EXISTS schema_migrations (
  id         TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES ('slice4', strftime('%s','now'));

-- slice-4 additive tables (safe to re-run: IF NOT EXISTS everywhere).
CREATE TABLE IF NOT EXISTS profile_versions (
  id          TEXT PRIMARY KEY,
  version     INTEGER NOT NULL,
  profile     TEXT NOT NULL,            -- full JSON business profile
  created_at  INTEGER NOT NULL
);

-- Non-message webhook deliveries (delivery/read/status events) recorded with
-- redacted references only — no PSIDs, no phone numbers, no raw payloads.
CREATE TABLE IF NOT EXISTS webhook_events (
  id           TEXT PRIMARY KEY,
  channel      TEXT NOT NULL CHECK (channel IN ('messenger', 'whatsapp')),
  event_kind   TEXT NOT NULL,           -- 'status' | 'unsupported' | 'invalid_signature'
  provider_ref TEXT,                    -- redacted/hashed provider reference (e.g. mid hash)
  detail       TEXT NOT NULL DEFAULT '',-- short, redacted description
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_events_channel ON webhook_events(channel, created_at);

-- Launch-gate evidence produced by REAL traffic (not self-tests). Every row
-- binds evidence to the channel config version (and a redacted provider
-- reference) so later config changes can invalidate it.
CREATE TABLE IF NOT EXISTS launch_gate_evidence (
  id                 TEXT PRIMARY KEY,
  check_id           TEXT NOT NULL,
  channel            TEXT NOT NULL,
  evidence_type      TEXT NOT NULL,     -- 'signed_inbound' | 'outbound_accepted' | 'ai_reply_in_caps' | 'signature_rejected' | 'duplicate_suppressed' | 'config_validated'
  config_version     INTEGER,           -- channel_connections.config_version at evidence time
  provider_ref       TEXT,              -- redacted/hashed provider message reference
  detail             TEXT NOT NULL DEFAULT '',
  recorded_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gate_evidence_check ON launch_gate_evidence(check_id, channel, recorded_at);
