-- ============================================================================
-- Mizan client-owned deployment — slice 2 migration
-- Setup wizard, AI provider caps, channel connections, launch gate.
-- Applied on top of client-owned/schema.sql in the client's own D1.
-- No vendor-owned tables, no tenant registry.
-- ============================================================================

-- Channel connection state for this installation. Tokens themselves live
-- encrypted in encrypted_credentials (slice 1); only hashes/hints here.
CREATE TABLE IF NOT EXISTS channel_connections (
  channel           TEXT PRIMARY KEY CHECK (channel IN ('messenger', 'whatsapp')),
  status            TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'connected', 'error')),
  verify_token_hash TEXT,                 -- SHA-256 of the webhook verify token
  verify_token_hint TEXT,                 -- first 4 chars, display only
  config_version    INTEGER NOT NULL DEFAULT 1,
  connected_at      INTEGER,
  last_test_at      INTEGER,
  last_test_ok      INTEGER,
  last_test_detail  TEXT NOT NULL DEFAULT '',
  updated_at        INTEGER NOT NULL
);

-- AI usage / spend ledger. Cost figures are what the client's provider
-- reports or a documented estimate; 'unavailable' rows say so explicitly.
CREATE TABLE IF NOT EXISTS ai_spend_ledger (
  id              TEXT PRIMARY KEY,
  day             TEXT NOT NULL,           -- UTC YYYY-MM-DD
  conversation_id TEXT,
  provider        TEXT NOT NULL,
  prompt_tokens   INTEGER,
  completion_tokens INTEGER,
  cost_estimate   REAL NOT NULL DEFAULT 0,
  usage_precision TEXT NOT NULL CHECK (usage_precision IN ('provider_reported', 'estimated', 'unavailable')),
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spend_day ON ai_spend_ledger(day);
CREATE INDEX IF NOT EXISTS idx_spend_conversation ON ai_spend_ledger(conversation_id);

-- Launch gate check results. Every row is the latest result of one check;
-- automatic replies cannot be enabled while any required check fails.
CREATE TABLE IF NOT EXISTS launch_gate_checks (
  check_id   TEXT PRIMARY KEY,
  passed     INTEGER NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  checked_at INTEGER NOT NULL
);

-- Human escalation requests (conversations.status has a CHECK constraint in
-- the slice-1 schema, so escalation state lives beside it, not inside it).
CREATE TABLE IF NOT EXISTS escalations (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  channel         TEXT NOT NULL,
  reason          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at      INTEGER NOT NULL,
  resolved_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_escalations_conversation ON escalations(conversation_id, status);
