-- One-time Zoho CRM authorization state. OAuth credentials stay in zoho_integrations.
CREATE TABLE IF NOT EXISTS zoho_oauth_states (
 state_hash TEXT PRIMARY KEY,
 tenant_slug TEXT NOT NULL,
 actor_id TEXT NOT NULL,
 config_json TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 UNIQUE(tenant_slug, actor_id)
);
