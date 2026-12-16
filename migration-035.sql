-- Generic external integration connections and durable action ledger.
-- Additive and repeatable. Existing Zoho/Meta/Telegram/WhatsApp tables stay
-- authoritative for their providers; this table covers providers that had no
-- connection path (Books, Google Drive/Sheets, GitHub, Instagram, Composio).
CREATE TABLE IF NOT EXISTS integration_connections (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('zoho_books','google_drive','google_sheets','github','instagram','composio')),
  account_id TEXT,
  account_label TEXT,
  auth_kind TEXT NOT NULL CHECK(auth_kind IN ('zoho_oauth_refresh','oauth2_refresh','access_token','meta_page_token','connected_account')),
  config_json TEXT NOT NULL DEFAULT '{}',
  secret_enc TEXT,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK(state IN ('configured','verified','disabled')),
  revision TEXT NOT NULL,
  verified_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT(unixepoch()),
  PRIMARY KEY(tenant_slug, provider),
  UNIQUE(provider, account_id)
);
CREATE INDEX IF NOT EXISTS integration_connections_provider ON integration_connections(provider, account_id);

-- Idempotent external writes. A claim is committed before the provider request;
-- ambiguous outcomes stay 'uncertain' and are never automatically replayed.
CREATE TABLE IF NOT EXISTS integration_actions (
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  connection_revision TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','confirmed','failed','uncertain')),
  external_id TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL DEFAULT(unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT(unixepoch()),
  PRIMARY KEY(tenant_slug, provider, idempotency_key)
);
CREATE INDEX IF NOT EXISTS integration_actions_recent ON integration_actions(tenant_slug, provider, created_at DESC);
