-- S3 OAuth 2.1 hardening: revocation / kill list for MCP bearer tokens.
-- Holds SHA-256 hex hashes of revoked tokens (opaque or JWT). Checked on
-- every private-MCP request; a hit means deny (401). The check fails closed
-- when the database query itself throws.
CREATE TABLE IF NOT EXISTS mcp_token_revocations (
  token_hash TEXT PRIMARY KEY,
  revoked_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_token_revocations_revoked_at
  ON mcp_token_revocations (revoked_at);
