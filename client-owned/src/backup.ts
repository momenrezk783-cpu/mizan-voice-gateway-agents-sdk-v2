// ============================================================================
// Mizan client-owned deployment — backup / export / restore (slice 3)
// ============================================================================
// The export produces a backup artifact stored INSIDE the client's own account
// (R2 binding `BACKUPS` when present, otherwise returned to the caller) and
// recorded in the `backups` D1 table.
//
// Include list (documented contract):
//   installation_state   (WITHOUT claim_code_hash / claim_expires_at)
//   admin_users          (WITHOUT password_hash)
//   conversations, messages, escalations, launch_gate_checks,
//   channel_connections  (hashes/hints only by design),
//   ai_spend_ledger, release_state, release_history, failed_jobs, audit_events,
//   settings             (allowlisted non-secret keys only)
//
// Exclude list:
//   encrypted_credentials — restore re-encrypts nothing; the client re-enters
//     MASTER_KEY, claim code, channel tokens and the AI key after a restore
//     into a fresh account (documented in README).
//   settings keys outside the allowlist (may contain destination URLs or
//     provider-specific state).
//
// A backup artifact NEVER contains plaintext credentials, passwords, license
// keys or conversation secrets beyond the message bodies the data plane
// already stores (they are the client's own data — that is the point of the
// backup).

import type { DBLike } from "./db";

/** Minimal R2-shaped bucket the client can bind for backup storage. */
export type BackupBucket = {
  put(key: string, value: ArrayBuffer | string): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream; arrayBuffer(): Promise<ArrayBuffer> } | null>;
};

export const EXPORTED_TABLES = [
  "conversations",
  "messages",
  "escalations",
  "launch_gate_checks",
  "channel_connections",
  "ai_spend_ledger",
  "release_state",
  "release_history",
  "failed_jobs",
  "audit_events",
] as const;

/** Settings keys that are safe (non-secret) to carry across a restore. */
export const SETTINGS_ALLOWLIST = [
  "ai_caps",
  "ai_provider_name",
  "ai_test",
  "wizard_state",
  "alerts",
  "retention_days",
  "launch_gate_auto_replies",
  "kill_switch",
] as const;

export const EXCLUDED = ["encrypted_credentials", "installation_state.claim_code_hash", "admin_users.password_hash"] as const;

export type BackupArtifact = {
  meta: {
    format: "mizan-client-backup";
    version: 1;
    exportedAt: number;
    includes: string[];
    excludes: string[];
    requiresSecretReentry: string[];
    counts: Record<string, number>;
  };
  data: {
    installation: Record<string, unknown> | null;
    admins: Array<Record<string, unknown>>;
    settings: Record<string, unknown>;
    tables: Partial<Record<(typeof EXPORTED_TABLES)[number], Array<Record<string, unknown>>>>;
  };
};

export type ExportResult =
  | { ok: true; artifactKey: string; artifactSha256: string; storedRemotely: boolean; counts: Record<string, number>; artifact?: string }
  | { ok: false; error: string };

async function sha256OfText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function dumpTable(db: DBLike, table: string): Promise<Array<Record<string, unknown>>> {
  const result = (await db.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>()).results;
  return result;
}

/** Build the backup artifact JSON (never includes secret material). */
export async function buildBackupArtifact(
  db: DBLike,
  version: string,
  now = Math.floor(Date.now() / 1000),
): Promise<BackupArtifact> {
  const installationRow = await db
    .prepare(`SELECT installation_id, status, claimed_at, created_at FROM installation_state WHERE id = 'installation'`)
    .first<Record<string, unknown>>();
  const adminRows = (await db.prepare(`SELECT id, email, role, created_at FROM admin_users`).all<Record<string, unknown>>()).results;
  const settingRows = (await db.prepare(`SELECT key, value FROM settings`).all<{ key: string; value: string }>()).results;
  const settings: Record<string, unknown> = {};
  for (const row of settingRows) {
    if ((SETTINGS_ALLOWLIST as readonly string[]).includes(row.key)) {
      try {
        settings[row.key] = JSON.parse(row.value) as unknown;
      } catch {
        settings[row.key] = row.value;
      }
    }
  }
  const tables: BackupArtifact["data"]["tables"] = {};
  const counts: Record<string, number> = {};
  for (const table of EXPORTED_TABLES) {
    try {
      const rows = await dumpTable(db, table);
      tables[table] = rows;
      counts[table] = rows.length;
    } catch {
      counts[table] = -1; // table absent (pre-slice-2/3 schema): skipped
    }
  }
  return {
    meta: {
      format: "mizan-client-backup",
      version: 1,
      exportedAt: now,
      includes: [...EXPORTED_TABLES, "installation_state (sans claim hash)", "admin_users (sans password hash)", "settings (allowlisted keys)"],
      excludes: [...EXCLUDED],
      requiresSecretReentry: ["MASTER_KEY", "MIZAN_CLAIM_CODE (new claim)", "channel tokens", "AI key"],
      counts,
    },
    data: { installation: installationRow ?? null, admins: adminRows, settings, tables },
  };
}

/** Export a backup: store inside the client account (R2) when possible. */
export async function exportBackup(
  env: { DB: DBLike; BACKUPS?: BackupBucket; VERSION?: string },
  now = Math.floor(Date.now() / 1000),
): Promise<ExportResult> {
  const artifact = await buildBackupArtifact(env.DB, env.VERSION ?? "unknown", now);
  const json = JSON.stringify(artifact);
  const artifactSha256 = await sha256OfText(json);
  const artifactKey = `backups/${now}-${artifactSha256.slice(0, 12)}.json`;
  let storedRemotely = false;
  if (env.BACKUPS) {
    try {
      await env.BACKUPS.put(artifactKey, json);
      storedRemotely = true;
    } catch (error) {
      return { ok: false, error: `failed to store backup in R2: ${error instanceof Error ? error.message : "unknown"}` };
    }
  }
  await env.DB
    .prepare(`INSERT INTO backups (id, artifact_key, artifact_sha256, scope, created_at) VALUES (?, ?, ?, 'full', ?)`)
    .bind(crypto.randomUUID(), artifactKey, artifactSha256, now)
    .run();
  return {
    ok: true,
    artifactKey,
    artifactSha256,
    storedRemotely,
    counts: artifact.meta.counts,
    artifact: storedRemotely ? undefined : json, // returned, not logged, when no bucket is bound
  };
}

export async function backupStatus(db: DBLike): Promise<{ count: number; last: { artifactKey: string; artifactSha256: string; createdAt: number } | null }> {
  const count = await db.prepare(`SELECT COUNT(*) AS n FROM backups`).first<{ n: number }>();
  const last = await db
    .prepare(`SELECT artifact_key, artifact_sha256, created_at FROM backups ORDER BY created_at DESC LIMIT 1`)
    .first<{ artifact_key: string; artifact_sha256: string; created_at: number }>();
  return {
    count: Number(count?.n ?? 0),
    last: last ? { artifactKey: last.artifact_key, artifactSha256: last.artifact_sha256, createdAt: last.created_at } : null,
  };
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

export type RestoreValidation = { ok: boolean; error?: string; warnings: string[]; steps: string[] };

/**
 * Validate a backup artifact before a restore into a fresh account. Secrets
 * are NEVER part of the artifact — restore succeeds only after the client
 * re-enters MASTER_KEY, completes a fresh claim, reconnects channels and
 * re-enters the AI key.
 */
export function validateBackupArtifact(raw: unknown): RestoreValidation {
  const warnings: string[] = [];
  const steps = [
    "Deploy the code release into the fresh account (wrangler deploy with the client wrangler config)",
    "Apply schema.sql + all migrations to the fresh D1",
    "Restore conversations/messages/settings/admins from this artifact (restore script)",
    "wrangler secret put MASTER_KEY (a NEW key is fine: credentials are not restored)",
    "Complete a fresh claim: POST /setup/claim-code, wrangler secret put MIZAN_CLAIM_CODE, POST /setup/claim",
    "Reconnect channels (Messenger/WhatsApp tokens) and re-enter the AI provider key",
    "Verify /admin/dashboard shows channels connected and health ok",
  ];
  if (!raw || typeof raw !== "object") return { ok: false, error: "not an object", warnings, steps };
  const artifact = raw as BackupArtifact;
  if (artifact.meta?.format !== "mizan-client-backup") return { ok: false, error: "unrecognized backup format", warnings, steps };
  if (artifact.data?.tables && artifact.data.tables.messages && !artifact.data.tables.conversations) {
    warnings.push("messages without conversations will be restored with placeholder conversations");
  }
  const text = JSON.stringify(raw);
  if (/"ciphertext"\s*:|password_hash"\s*:|claim_code_hash"\s*:/u.test(text)) {
    return { ok: false, error: "artifact contains secret material and was rejected", warnings, steps };
  }
  return { ok: true, warnings, steps };
}

/** Restore the data portion into a fresh D1 (same schema, empty tables). */
export async function restoreBackup(
  env: { DB: DBLike },
  artifact: BackupArtifact,
  now = Math.floor(Date.now() / 1000),
): Promise<{ ok: boolean; restored: Record<string, number>; error?: string }> {
  const validation = validateBackupArtifact(artifact);
  if (!validation.ok) return { ok: false, restored: {}, error: validation.error };
  const restored: Record<string, number> = {};
  const db = env.DB;
  for (const [table, rows] of Object.entries(artifact.data.tables ?? {})) {
    if (!Array.isArray(rows) || !rows.length) continue;
    for (const row of rows as Array<Record<string, unknown>>) {
      const columns = Object.keys(row);
      const placeholders = columns.map(() => "?").join(", ");
      const values = columns.map((column) => {
        const value = row[column];
        return value === null || value === undefined ? null : typeof value === "object" ? JSON.stringify(value) : value;
      });
      await db
        .prepare(`INSERT OR IGNORE INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`)
        .bind(...values)
        .run();
    }
    restored[table] = rows.length;
  }
  if (artifact.data.installation) {
    const installation = artifact.data.installation as Record<string, unknown>;
    await db
      .prepare(
        `INSERT OR IGNORE INTO installation_state (id, installation_id, status, claim_attempts, created_at)
         VALUES ('installation', ?, 'unclaimed', 0, ?)`,
      )
      .bind(String(installation.installation_id ?? ""), Number(installation.created_at ?? now))
      .run();
    restored.installation_state = 1;
  }
  for (const admin of artifact.data.admins ?? []) {
    await db
      .prepare(`INSERT OR IGNORE INTO admin_users (id, email, role, created_at) VALUES (?, ?, ?, ?)`)
      .bind(String(admin.id), String(admin.email), String(admin.role ?? "admin"), Number(admin.created_at ?? now))
      .run();
    // NOTE: password_hash is NOT restored — the client sets a fresh password.
  }
  for (const [key, value] of Object.entries(artifact.data.settings ?? {})) {
    await db
      .prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)`)
      .bind(key, JSON.stringify(value), now)
      .run();
    restored[`settings:${key}`] = 1;
  }
  await db
    .prepare(`INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, 'system', 'backup_restored', ?, ?)`)
    .bind(crypto.randomUUID(), JSON.stringify(restored), now)
    .run();
  return { ok: true, restored };
}
