// ============================================================================
// Mizan client-owned deployment — diagnostics bundle (slice 3)
// ============================================================================
// A support bundle a client can hand to support WITHOUT exposing anything
// sensitive. It contains ONLY: timestamps, versions, health check outcomes,
// error codes / counts, config PRESENCE flags (never values), failed-job
// counts and channel/AI status summaries. A scan test asserts the default
// bundle contains no secret values and no conversation content.
//
// Support escalation order (docs/README):
//   1. Self-service: dashboard + diagnostics bundle (no data shared).
//   2. Community/docs.
//   3. Vendor support WITHOUT any database access (bundle only).
//   4. Vendor support with client-supplied, time-limited, client-revocable
//      read-only DB snapshot — client runs the query, shares the result.
//   5. Last resort: client grants vendor personnel a read-only DB role inside
//      the CLIENT account, scoped and revoked after the incident. The vendor
//      never holds standing credentials; core product never depends on it.

import type { ClientEnv } from "./index";
import { ensureInstallation } from "./claim";
import { getLicenseState, licenseSummary } from "./license";
import { getActiveRelease } from "./updates";
import { backupStatus } from "./backup";

export type DiagnosticBundle = {
  generatedAt: number;
  version: string;
  installation: { status: string; database: boolean };
  configPresence: Record<string, boolean>;
  channelStatus: Array<{ channel: string; status: string; lastTestOk: boolean | null; lastTestAt: number | null }>;
  aiStatus: { providerConfigured: boolean; capsConfigured: boolean; lastTestOk: boolean | null };
  failedJobs: { unresolved: number; byType: Record<string, number>; errorCodes: string[] };
  healthChecks: Array<{ check: string; passed: boolean; code?: string }>;
  license: ReturnType<typeof licenseSummary> | null;
  release: { version: string | null; channel: string | null };
  backups: { count: number; lastCreatedAt: number | null };
};

function errorCodes(errors: string[]): string[] {
  return [...new Set(errors.map((error) => error.trim()).filter(Boolean))].slice(0, 20);
}

/** Build the diagnostics bundle. Never includes secret values or message text. */
export async function generateDiagnostics(env: ClientEnv): Promise<DiagnosticBundle> {
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);

  let database = false;
  try {
    await db.prepare(`SELECT 1 AS ok`).first();
    database = true;
  } catch {
    database = false;
  }

  const bundle: DiagnosticBundle = {
    generatedAt: now,
    version: env.VERSION ?? "unknown",
    installation: { status: "unknown", database },
    configPresence: {},
    channelStatus: [],
    aiStatus: { providerConfigured: false, capsConfigured: false, lastTestOk: null },
    failedJobs: { unresolved: 0, byType: {}, errorCodes: [] },
    healthChecks: [],
    license: null,
    release: { version: null, channel: null },
    backups: { count: 0, lastCreatedAt: null },
  };

  try {
    const installation = await ensureInstallation(env);
    bundle.installation.status = installation.status;
  } catch (error) {
    bundle.healthChecks.push({ check: "installation_state", passed: false, code: error instanceof Error ? error.message.slice(0, 80) : "installation_read_failed" });
  }

  // Credential presence only — types, never values.
  try {
    const types = await db.prepare(`SELECT credential_type FROM encrypted_credentials`).all<{ credential_type: string }>();
    for (const row of types.results) bundle.configPresence[`credential:${row.credential_type}`] = true;
  } catch {
    bundle.healthChecks.push({ check: "credentials", passed: false, code: "credentials_unreadable" });
  }
  bundle.configPresence["masterKey"] = Boolean(env.MASTER_KEY);
  bundle.configPresence["sessionSecret"] = Boolean(env.SESSION_SECRET);
  bundle.configPresence["licenseEndpoint"] = Boolean(env.MIZAN_LICENSE_ENDPOINT);
  bundle.configPresence["updateEndpoint"] = Boolean(env.MIZAN_UPDATE_ENDPOINT);
  bundle.configPresence["releaseKeyPinned"] = Boolean(env.MIZAN_RELEASE_PUBLIC_KEY);
  bundle.configPresence["alertDestination"] = false;
  bundle.configPresence["queue"] = Boolean(env.MIZAN_QUEUE);
  bundle.configPresence["coordinator"] = Boolean(env.CONVERSATION_COORDINATOR);

  // Channel status summary (slice-2 tables may be absent pre-migration).
  try {
    const channels = await db
      .prepare(`SELECT channel, status, last_test_ok, last_test_at FROM channel_connections`)
      .all<{ channel: string; status: string; last_test_ok: number | null; last_test_at: number | null }>();
    bundle.channelStatus = channels.results.map((row) => ({
      channel: row.channel,
      status: row.status,
      lastTestOk: row.last_test_ok === null ? null : row.last_test_ok === 1,
      lastTestAt: row.last_test_at,
    }));
  } catch {
    bundle.healthChecks.push({ check: "channel_connections", passed: false, code: "table_missing" });
  }
  if (!bundle.channelStatus.length) {
    for (const channel of ["messenger", "whatsapp"]) {
      bundle.channelStatus.push({ channel, status: "unknown", lastTestOk: null, lastTestAt: null });
    }
  }

  // AI status summary: presence of caps/test only.
  try {
    const rows = await db
      .prepare(`SELECT key, value FROM settings WHERE key IN ('ai_caps', 'ai_provider_name', 'ai_test', 'alerts')`)
      .all<{ key: string; value: string }>();
    for (const row of rows.results) {
      if (row.key === "ai_caps") bundle.aiStatus.capsConfigured = true;
      if (row.key === "ai_provider_name") bundle.aiStatus.providerConfigured = true;
      if (row.key === "ai_test") {
        try {
          bundle.aiStatus.lastTestOk = (JSON.parse(row.value) as { ok?: boolean }).ok === true;
        } catch {
          bundle.aiStatus.lastTestOk = null;
        }
      }
      if (row.key === "alerts") bundle.configPresence["alertDestination"] = true;
    }
  } catch {
    bundle.healthChecks.push({ check: "settings", passed: false, code: "settings_unreadable" });
  }

  // Failed jobs: counts and short error codes (error messages truncated,
  // never payloads).
  try {
    const totals = await db
      .prepare(`SELECT job_type, COUNT(*) AS n FROM failed_jobs WHERE resolved_at IS NULL GROUP BY job_type`)
      .all<{ job_type: string; n: number }>();
    for (const row of totals.results) bundle.failedJobs.byType[row.job_type] = Number(row.n);
    bundle.failedJobs.unresolved = Object.values(bundle.failedJobs.byType).reduce((a, b) => a + b, 0);
    const errors = await db
      .prepare(`SELECT error FROM failed_jobs WHERE resolved_at IS NULL ORDER BY created_at DESC LIMIT 20`)
      .all<{ error: string }>();
    bundle.failedJobs.errorCodes = errorCodes(errors.results.map((row) => row.error.split("\n")[0]!.slice(0, 80)));
  } catch {
    bundle.healthChecks.push({ check: "failed_jobs", passed: false, code: "table_missing" });
  }

  bundle.healthChecks.push({ check: "database", passed: database, code: database ? undefined : "database_unreachable" });

  try {
    bundle.license = licenseSummary(await getLicenseState(db));
  } catch {
    bundle.license = null;
  }
  try {
    const active = await getActiveRelease(db);
    bundle.release = { version: active?.version ?? null, channel: active?.channel ?? null };
  } catch {
    bundle.release = { version: null, channel: null };
  }
  try {
    const backups = await backupStatus(db);
    bundle.backups = { count: backups.count, lastCreatedAt: backups.last?.createdAt ?? null };
  } catch {
    bundle.backups = { count: 0, lastCreatedAt: null };
  }

  return bundle;
}
