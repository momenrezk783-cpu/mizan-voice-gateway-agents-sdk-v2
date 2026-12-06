CREATE TABLE IF NOT EXISTS mobile_gateway_devices (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL REFERENCES tenants(slug),
    label TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    credential_version TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    last_heartbeat INTEGER,
    health_json TEXT
);
CREATE INDEX IF NOT EXISTS mobile_gateway_tenant ON mobile_gateway_devices(tenant_slug, created_at);
CREATE TABLE IF NOT EXISTS mobile_gateway_nonces (
    device_id TEXT NOT NULL REFERENCES mobile_gateway_devices(id),
    nonce TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (device_id, nonce)
);
CREATE INDEX IF NOT EXISTS mobile_gateway_nonce_time ON mobile_gateway_nonces(device_id, seen_at);
CREATE TABLE IF NOT EXISTS mobile_gateway_events (
    device_id TEXT NOT NULL REFERENCES mobile_gateway_devices(id),
    event_id TEXT NOT NULL,
    session_id TEXT,
    kind TEXT NOT NULL,
    outcome TEXT,
    callback_acknowledged_at INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (device_id, event_id)
);
