// ============================================================================
// Mizan client-owned deployment — slice 3 admin routes
// ============================================================================
// Dashboard, license, updates (review + approve + rollback), backup/export and
// diagnostics endpoints. All session-authenticated; responses never contain
// secret values — presence flags, hashes, counts and statuses only.

import type { ClientEnv } from "./index";
import { ensureInstallation } from "./claim";
import { getLicenseState, licenseSummary, refreshLicense, LICENSE_FIELDS } from "./license";
import {
  getActiveRelease, verifyManifest, applyUpdate, rollback, fetchLatestManifest,
  type ManifestWithSignature, type ReleaseChannel, type HealthCheck,
} from "./updates";
import { exportBackup, backupStatus, validateBackupArtifact, type BackupBucket } from "./backup";
import { generateDiagnostics } from "./diagnostics";
import { runOpsChecks } from "./ops";

type RouteEnv = ClientEnv & {
  INSTALLATION_ID?: string;
  MIZAN_LICENSE_ENDPOINT?: string;
  MIZAN_UPDATE_ENDPOINT?: string;
  MIZAN_RELEASE_PUBLIC_KEY?: string;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  BACKUPS?: BackupBucket;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

async function dbHealthCheck(env: ClientEnv): Promise<{ ok: boolean; detail: string }> {
  try {
    await env.DB.prepare(`SELECT 1 AS ok`).first();
    return { ok: true, detail: "database reachable" };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message.slice(0, 120) : "database unreachable" };
  }
}

function backupProbe(env: RouteEnv): () => Promise<{ exists: boolean; createdAt: number | null }> {
  return async () => {
    try {
      const status = await backupStatus(env.DB);
      return { exists: status.count > 0, createdAt: status.last?.createdAt ?? null };
    } catch {
      return { exists: false, createdAt: null };
    }
  };
}

/**
 * Client-side approval gate: verify a submitted manifest against the pinned
 * vendor public key BEFORE anything is applied. Nothing is fetched or applied
 * by the vendor — the client clicks and the endpoint does the verification.
 */
export async function handleAdminRoutes(request: Request, env: RouteEnv, url: URL, verifyAdmin: (request: Request) => Promise<boolean>): Promise<Response> {
  const unauthorized = () => json({ error: "unauthorized" }, 401);
  const installation = await ensureInstallation(env);

  // --- Dashboard -------------------------------------------------------------
  if (url.pathname === "/admin/dashboard" && request.method === "GET") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const now = Math.floor(Date.now() / 1000);
    let channelHealth: unknown = [];
    try {
      channelHealth = (await env.DB.prepare(`SELECT channel, status, last_test_ok, last_test_at FROM channel_connections`).all()).results;
    } catch {
      channelHealth = [];
    }
    let ai: unknown = {};
    try {
      const rows = (await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN ('ai_caps', 'ai_provider_name', 'ai_test')`).all<{ key: string; value: string }>()).results;
      const parsed: Record<string, unknown> = {};
      for (const row of rows) {
        try {
          parsed[row.key] = JSON.parse(row.value) as unknown;
        } catch {
          parsed[row.key] = row.value;
        }
      }
      ai = parsed;
    } catch {
      ai = {};
    }
    let lastWebhookOk: number | null = null;
    try {
      const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'last_webhook_ok'`).first<{ value: string }>();
      lastWebhookOk = row ? Number(row.value) : null;
    } catch {
      lastWebhookOk = null;
    }
    let failedJobs: unknown = { unresolved: 0 };
    try {
      const rows = (await env.DB.prepare(`SELECT job_type, COUNT(*) AS n FROM failed_jobs WHERE resolved_at IS NULL GROUP BY job_type`).all<{ job_type: string; n: number }>()).results;
      failedJobs = { unresolved: rows.reduce((sum, row) => sum + Number(row.n), 0), byType: Object.fromEntries(rows.map((row) => [row.job_type, Number(row.n)])) };
    } catch {
      failedJobs = { unresolved: 0 };
    }
    let backups: unknown = { count: 0, last: null };
    try {
      backups = await backupStatus(env.DB);
    } catch {
      backups = { count: 0, last: null };
    }
    let license: unknown = null;
    let release: unknown = { version: null, channel: null };
    try {
      license = licenseSummary(await getLicenseState(env.DB), now);
    } catch {
      license = null;
    }
    try {
      const active = await getActiveRelease(env.DB);
      release = { version: active?.version ?? null, channel: active?.channel ?? null };
    } catch {
      release = { version: null, channel: null };
    }
    return json({
      installationId: installation.installation_id,
      installationStatus: installation.status,
      version: env.VERSION ?? "unknown",
      channels: channelHealth,
      ai,
      lastWebhookOk,
      failedJobs,
      backups,
      license,
      release,
    });
  }

  // --- License ---------------------------------------------------------------
  if (url.pathname === "/admin/license" && request.method === "GET") {
    if (!(await verifyAdmin(request))) return unauthorized();
    try {
      return json({ state: licenseSummary(await getLicenseState(env.DB)) });
    } catch {
      return json({ error: "license state unavailable (apply migration-slice3.sql)" }, 500);
    }
  }
  if (url.pathname === "/admin/license/activate" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const input: Record<string, unknown> = {};
    for (const field of LICENSE_FIELDS) input[field] = body[field];
    // Deliberately pass through ANY extra fields too, to exercise the
    // allowlist: refreshLicense strips everything not in LICENSE_FIELDS.
    for (const [key, value] of Object.entries(body)) if (!(key in input)) input[key] = value;
    const result = await refreshLicense({ DB: env.DB, MIZAN_LICENSE_ENDPOINT: env.MIZAN_LICENSE_ENDPOINT }, input);
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ activated: result.state.licensed, cached: result.cached, state: licenseSummary(result.state) }, result.state.licensed ? 200 : 200);
  }

  // --- Updates -----------------------------------------------------------------
  if (url.pathname === "/admin/updates/status" && request.method === "GET") {
    if (!(await verifyAdmin(request))) return unauthorized();
    let active: unknown = null;
    try {
      active = await getActiveRelease(env.DB);
    } catch {
      active = null;
    }
    return json({
      active,
      channelOptIn: url.searchParams.get("optIn") === "beta" ? "beta" : "stable",
      releaseKeyPinned: Boolean(env.MIZAN_RELEASE_PUBLIC_KEY),
      updateEndpointConfigured: Boolean(env.MIZAN_UPDATE_ENDPOINT),
    });
  }
  if (url.pathname === "/admin/updates/check" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const result = await fetchLatestManifest({ MIZAN_UPDATE_ENDPOINT: env.MIZAN_UPDATE_ENDPOINT, fetchImpl: env.fetchImpl as never });
    if (!result.ok) return json({ error: result.error }, 502);
    // Fetched manifests are returned for REVIEW only — verification and apply
    // are separate, explicit client actions.
    return json({ manifest: result.manifest, note: "review, then POST /admin/updates/apply to verify + apply" });
  }
  if (url.pathname === "/admin/updates/apply" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    if (!env.MIZAN_RELEASE_PUBLIC_KEY) return json({ error: "no vendor release public key pinned (set MIZAN_RELEASE_PUBLIC_KEY)" }, 400);
    const body = (await request.json().catch(() => ({}))) as { manifest?: ManifestWithSignature; migrationContents?: Record<string, string>; optInBeta?: boolean };
    if (!body.manifest) return json({ error: "manifest required" }, 400);
    const verification = await verifyManifest(body.manifest, env.MIZAN_RELEASE_PUBLIC_KEY);
    if (!verification.ok) return json({ error: `manifest rejected: ${verification.error}` }, 400);
    const result = await applyUpdate(env.DB, verification.manifest, {
      migrationContents: body.migrationContents,
      backupProbe: backupProbe(env),
      healthCheck: () => dbHealthCheck(env),
      allowBeta: body.optInBeta === true,
    });
    if (!result.ok) return json({ stage: result.stage, error: result.error }, 409);
    return json({ applied: true, version: result.version, channel: result.channel, note: "run wrangler deploy with the matching release bundle from the CLIENT's own copy" }, 201);
  }
  if (url.pathname === "/admin/updates/rollback" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const result = await rollback(env.DB, { healthCheck: () => dbHealthCheck(env) });
    if (!result.ok) return json({ error: result.error }, 409);
    return json({ rolledBack: true, restored: result.restored, conversationRows: result.conversationRows, note: "run wrangler deploy of the previous release bundle from the CLIENT's own copy" });
  }

  // --- Backup / export ----------------------------------------------------------
  if (url.pathname === "/admin/backup" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const result = await exportBackup(env);
    if (!result.ok) return json({ error: result.error }, 500);
    return json(
      { exported: true, artifactKey: result.artifactKey, artifactSha256: result.artifactSha256, storedInsideClientAccount: result.storedRemotely, counts: result.counts },
      201,
    );
  }
  if (url.pathname === "/admin/backup/status" && request.method === "GET") {
    if (!(await verifyAdmin(request))) return unauthorized();
    try {
      return json(await backupStatus(env.DB));
    } catch {
      return json({ error: "backups table missing (apply migration-slice3.sql)" }, 500);
    }
  }
  if (url.pathname === "/admin/backup/validate" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const body = (await request.json().catch(() => null)) as unknown;
    const validation = validateBackupArtifact(body);
    return json(validation, validation.ok ? 200 : 400);
  }

  // --- Diagnostics ----------------------------------------------------------------
  if (url.pathname === "/admin/diagnostics" && request.method === "GET") {
    if (!(await verifyAdmin(request))) return unauthorized();
    return json(await generateDiagnostics(env));
  }

  // --- Ops checks (manual trigger; cron runs the same pass) -------------------------
  if (url.pathname === "/admin/ops/check" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    return json(await runOpsChecks(env));
  }

  return json({ error: "not found" }, 404);
}

export type { ReleaseChannel, HealthCheck };
