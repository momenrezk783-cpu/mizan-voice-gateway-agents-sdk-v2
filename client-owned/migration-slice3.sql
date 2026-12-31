-- ============================================================================
-- Mizan client-owned deployment — slice 3 migration
-- License cache, release/update tracking, backups, ops alerts.
-- Applied on top of schema.sql + migration-slice2.sql in the client's own D1.
-- Every table is additive (backward compatible with the previous release).
-- ============================================================================

-- Cached license state (vendor outage tolerant). Never gates core messaging.
CREATE TABLE IF NOT EXISTS license_state (
  id          TEXT PRIMARY KEY CHECK (id = 'license'),
  licensed    INTEGER NOT NULL DEFAULT 0,
  expires_at  INTEGER,
  checked_at  INTEGER,
  last_error  TEXT NOT NULL DEFAULT ''
);

-- Currently active release: the version the client last verified + deployed.
CREATE TABLE IF NOT EXISTS release_state (
  id              TEXT PRIMARY KEY CHECK (id = 'active'),
  version         TEXT,
  channel         TEXT CHECK (channel IN ('stable', 'beta')),
  artifact_sha256 TEXT,
  manifest        TEXT NOT NULL DEFAULT '',
  activated_at    INTEGER
);

-- History of applied/rolled-back/failed releases (rollback source of truth).
CREATE TABLE IF NOT EXISTS release_history (
  id              TEXT PRIMARY KEY,
  version         TEXT NOT NULL,
  channel         TEXT NOT NULL,
  artifact_sha256 TEXT,
  direction       TEXT NOT NULL CHECK (direction IN ('apply', 'rollback')),
  status          TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'failed', 'rolled_back')),
  detail          TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);

-- Backup artifacts recorded inside the client account (R2 key or returned JSON).
CREATE TABLE IF NOT EXISTS backups (
  id              TEXT PRIMARY KEY,
  artifact_key    TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  scope           TEXT NOT NULL DEFAULT 'full',
  created_at      INTEGER NOT NULL,
  restored_at     INTEGER
);

-- Ops alerts raised by the cron checks; delivered only to client-configured
-- destinations (settings key 'alerts'). The vendor never receives these.
CREATE TABLE IF NOT EXISTS ops_alerts (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  severity   TEXT NOT NULL CHECK (severity IN ('ok', 'warn', 'error')),
  detail     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  delivered  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ops_alerts_created ON ops_alerts(created_at);
