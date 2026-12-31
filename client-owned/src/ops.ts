// ============================================================================
// Mizan client-owned deployment — operations checks + client alerts (slice 3)
// ============================================================================
// Extended maintenance checks run from the cron: token expiry risk, webhook
// failures, queue failures, AI usage limits, storage/retention pressure,
// update availability and license state. Alerts go ONLY to client-configured
// destinations (settings key 'alerts': {target: 'webhook'|'log', url}) — never
// to the vendor. Every check is best-effort: a missing table or binding is
// skipped, never allowed to break the cron or the data plane.

import type { DBLike } from "./db";
import { getLicenseState, licenseSummary } from "./license";
import { getActiveRelease, fetchLatestManifest, type ReleaseChannel } from "./updates";

export const TOKEN_AGE_WARN_DAYS = 60;

export type OpsCheck = {
  kind: string;
  status: "ok" | "warn" | "error";
  detail: string;
};

export type OpsReport = { checks: OpsCheck[]; alerted: number };

/** Record that a webhook handshake succeeded (dashboard: last successful webhook). */
export async function recordWebhookSuccess(db: DBLike): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('last_webhook_ok', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(String(now), now)
    .run();
}

async function readSetting(db: DBLike, key: string): Promise<unknown> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = ?`).first<{ value: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as unknown;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

async function checkTokenExpiryRisk(db: DBLike): Promise<OpsCheck> {
  const cutoff = Math.floor(Date.now() / 1000) - TOKEN_AGE_WARN_DAYS * 24 * 60 * 60;
  const stale = await db
    .prepare(`SELECT credential_type, updated_at FROM encrypted_credentials WHERE updated_at < ? ORDER BY updated_at ASC`)
    .bind(cutoff)
    .all<{ credential_type: string; updated_at: number }>();
  if (!stale.results.length) return { kind: "token_expiry_risk", status: "ok", detail: `no credential older than ${TOKEN_AGE_WARN_DAYS} days` };
  const oldest = stale.results[0]!;
  return {
    kind: "token_expiry_risk",
    status: "warn",
    detail: `${stale.results.length} credential(s) older than ${TOKEN_AGE_WARN_DAYS} days (oldest: ${oldest.credential_type}); consider rotating channel tokens`,
  };
}

async function checkWebhookFailures(db: DBLike): Promise<OpsCheck> {
  const failed = await db
    .prepare(`SELECT COUNT(*) AS n FROM failed_jobs WHERE resolved_at IS NULL AND job_type = 'process_message'`)
    .first<{ n: number }>();
  const lastOkRow = await db.prepare(`SELECT value FROM settings WHERE key = 'last_webhook_ok'`).first<{ value: string }>();
  const lastOk = lastOkRow ? Number(lastOkRow.value) : null;
  const unresolved = Number(failed?.n ?? 0);
  if (unresolved === 0) return { kind: "webhook_failures", status: "ok", detail: lastOk ? `last successful webhook at ${lastOk}` : "no webhook received yet" };
  return { kind: "webhook_failures", status: "warn", detail: `${unresolved} unresolved message job(s); last successful webhook ${lastOk ?? "never"}` };
}

async function checkQueueFailures(db: DBLike): Promise<OpsCheck> {
  const rows = await db
    .prepare(`SELECT job_type, COUNT(*) AS n FROM failed_jobs WHERE resolved_at IS NULL GROUP BY job_type`)
    .all<{ job_type: string; n: number }>();
  const total = rows.results.reduce((sum, row) => sum + Number(row.n), 0);
  if (total === 0) return { kind: "queue_failures", status: "ok", detail: "no unresolved failed jobs" };
  return { kind: "queue_failures", status: "warn", detail: `${total} unresolved failed job(s): ${rows.results.map((r) => `${r.job_type}=${r.n}`).join(", ")}` };
}

async function checkUsageLimits(db: DBLike): Promise<OpsCheck> {
  const caps = (await readSetting(db, "ai_caps")) as { dailyCap?: number } | null;
  if (!caps?.dailyCap) return { kind: "usage_limits", status: "ok", detail: "no AI daily cap configured" };
  const day = new Date().toISOString().slice(0, 10);
  const spent = await db
    .prepare(`SELECT COALESCE(SUM(cost_estimate), 0) AS total FROM ai_spend_ledger WHERE day = ?`)
    .bind(day)
    .first<{ total: number }>();
  const total = Number(spent?.total ?? 0);
  const ratio = caps.dailyCap > 0 ? total / caps.dailyCap : 0;
  if (ratio >= 1) return { kind: "usage_limits", status: "error", detail: `daily AI spend ${total} reached the cap ${caps.dailyCap}` };
  if (ratio >= 0.8) return { kind: "usage_limits", status: "warn", detail: `daily AI spend ${total} is at ${Math.round(ratio * 100)}% of cap ${caps.dailyCap}` };
  return { kind: "usage_limits", status: "ok", detail: `daily AI spend ${total} of cap ${caps.dailyCap}` };
}

async function checkStorageRetention(db: DBLike): Promise<OpsCheck> {
  const counts = await db
    .prepare(`SELECT (SELECT COUNT(*) FROM messages) AS messages, (SELECT COUNT(*) FROM failed_jobs) AS failed, (SELECT COUNT(*) FROM audit_events) AS audit`)
    .first<{ messages: number; failed: number; audit: number }>();
  const retention = await readSetting(db, "retention_days");
  const messages = Number(counts?.messages ?? 0);
  if (!retention) {
    return { kind: "storage_retention", status: messages > 500_000 ? "warn" : "ok", detail: `${messages} messages stored; RETENTION_DAYS not set — set it to bound storage growth` };
  }
  return { kind: "storage_retention", status: "ok", detail: `${messages} messages stored; retention deletes older than ${retention} days` };
}

async function checkUpdateAvailability(
  db: DBLike,
  env: { MIZAN_UPDATE_ENDPOINT?: string; fetchImpl?: (url: string, init?: RequestInit) => Promise<Response> },
): Promise<OpsCheck> {
  const active = await getActiveRelease(db);
  const channel = (active?.channel ?? "stable") as ReleaseChannel;
  const result = await fetchLatestManifest(env, channel);
  if (!result.ok || !result.manifest) {
    return { kind: "update_availability", status: "ok", detail: `no update check possible (${result.error ?? "no endpoint"}); running ${active?.version ?? "unknown"}` };
  }
  return {
    kind: "update_availability",
    status: "ok",
    detail: `update available: ${result.manifest.version} (${result.manifest.channel}); awaiting client review and approval — nothing is applied automatically`,
  };
}

// ---------------------------------------------------------------------------
// Alert delivery — client-configured destinations ONLY
// ---------------------------------------------------------------------------

export async function deliverAlerts(db: DBLike, checks: OpsCheck[], env: { fetchImpl?: (url: string, init?: RequestInit) => Promise<Response> }): Promise<number> {
  const alerts = (await readSetting(db, "alerts")) as { target?: string; url?: string | null } | null;
  const now = Math.floor(Date.now() / 1000);
  const problems = checks.filter((check) => check.status !== "ok");
  if (!problems.length) return 0;
  let delivered = 0;
  for (const problem of problems) {
    await db
      .prepare(`INSERT INTO ops_alerts (id, kind, severity, detail, created_at, delivered) VALUES (?, ?, ?, ?, ?, 0)`)
      .bind(crypto.randomUUID(), problem.kind, problem.status, problem.detail, now)
      .run();
  }
  if (alerts?.target === "log") {
    await db.prepare(`UPDATE ops_alerts SET delivered = 1 WHERE created_at = ?`).bind(now).run();
    delivered = problems.length;
  } else if (alerts?.target === "webhook" && alerts.url) {
    const doFetch = env.fetchImpl ?? fetch;
    try {
      const response = await doFetch(alerts.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "mizan_ops_alerts", at: now, alerts: problems }),
      });
      if (response.ok) {
        await db.prepare(`UPDATE ops_alerts SET delivered = 1 WHERE created_at = ?`).bind(now).run();
        delivered = problems.length;
      }
    } catch {
      // Delivery failure stays recorded (delivered = 0) for the dashboard; the
      // alerts webhook is the CLIENT's own destination, retried next cron.
    }
  }
  return delivered;
}

// ---------------------------------------------------------------------------
// Full ops pass
// ---------------------------------------------------------------------------

export async function runOpsChecks(
  env: {
    DB: DBLike;
    MIZAN_UPDATE_ENDPOINT?: string;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
    MIZAN_LICENSE_ENDPOINT?: string;
  },
): Promise<OpsReport> {
  const db = env.DB;
  const checks: OpsCheck[] = [];
  const guards: Array<[string, () => Promise<OpsCheck>]> = [
    ["token_expiry_risk", () => checkTokenExpiryRisk(db)],
    ["webhook_failures", () => checkWebhookFailures(db)],
    ["queue_failures", () => checkQueueFailures(db)],
    ["usage_limits", () => checkUsageLimits(db)],
    ["storage_retention", () => checkStorageRetention(db)],
    ["update_availability", () => checkUpdateAvailability(db, env)],
  ];
  for (const [kind, run] of guards) {
    try {
      checks.push(await run());
    } catch (error) {
      checks.push({ kind, status: "ok", detail: `check skipped: ${error instanceof Error ? error.message : "unavailable"}` });
    }
  }
  // License summary is informational only; expiry never disables the core.
  try {
    const license = await getLicenseState(db);
    const summary = licenseSummary(license);
    checks.push({ kind: "license_state", status: "ok", detail: `licensed=${summary.licensed} expired=${summary.expired} (expiry gates optional services only)` });
  } catch {
    // license_state table absent (pre-slice-3 schema): skip silently.
  }
  let alerted = 0;
  try {
    alerted = await deliverAlerts(db, checks, env);
  } catch {
    alerted = 0;
  }
  return { checks, alerted };
}
