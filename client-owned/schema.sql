-- ============================================================================
-- Mizan client-owned deployment — minimal D1 schema (slice 1)
-- One installation = one client = one database owned by that client.
-- No tenant registry: every table is scoped to this single installation.
-- ============================================================================

-- Installation lifecycle (exactly one row, id = 'installation').
CREATE TABLE IF NOT EXISTS installation_state (
  id                TEXT PRIMARY KEY CHECK (id = 'installation'),
  installation_id   TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('unclaimed', 'claimed')),
  -- SHA-256 of the displayed claim code. The code itself is never stored.
  claim_code_hash   TEXT,
  claim_expires_at  INTEGER,
  claim_attempts    INTEGER NOT NULL DEFAULT 0,
  claimed_at        INTEGER,
  created_at        INTEGER NOT NULL
);

-- First admin account, created only after a successful claim.
CREATE TABLE IF NOT EXISTS admin_users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,            -- PBKDF2 "salt:hash" (src/lib/auth.ts)
  role          TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin')),
  created_at    INTEGER NOT NULL
);

-- Credentials (channel tokens, provider keys) encrypted with AES-256-GCM
-- bound to AAD = installation_id + credential type. Plaintext never stored.
CREATE TABLE IF NOT EXISTS encrypted_credentials (
  id             TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL,
  credential_type TEXT NOT NULL,          -- e.g. 'whatsapp', 'messenger', 'smtp'
  ciphertext     TEXT NOT NULL,           -- base64(nonce || ciphertext)
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (installation_id, credential_type)
);

-- Runtime settings for this installation.
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Conversations: the durable source of truth. The Durable Object is only a
-- coordination layer and must never be the only copy of a conversation.
CREATE TABLE IF NOT EXISTS conversations (
  id              TEXT PRIMARY KEY,
  channel         TEXT NOT NULL,          -- future: whatsapp/messenger/...
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  last_message_at INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  direction       TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  body            TEXT NOT NULL,
  external_id     TEXT UNIQUE,            -- provider message id: idempotency anchor
  dedupe_key      TEXT UNIQUE,            -- DO-coordination dedupe key
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);

-- Audit trail of administrative and lifecycle actions.
CREATE TABLE IF NOT EXISTS audit_events (
  id         TEXT PRIMARY KEY,
  actor      TEXT NOT NULL,               -- 'system' | admin user id
  action     TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

-- Queue messages that failed permanent processing; surfaced for admin retry.
CREATE TABLE IF NOT EXISTS failed_jobs (
  id             TEXT PRIMARY KEY,
  job_type       TEXT NOT NULL,
  payload        TEXT NOT NULL,           -- JSON snapshot
  error          TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  resolved_at    INTEGER
);
