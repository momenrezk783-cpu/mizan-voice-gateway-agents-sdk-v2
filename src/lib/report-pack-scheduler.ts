// ============================================================================
// Report pack scheduler — src/lib/report-pack-scheduler.ts
// ============================================================================
// report-pack (src/lib/skills/report-pack.ts) says it plainly:
//   "SCHEDULING IS NEVER CLAIMED."
// This module closes that gap for the cron path. Rules:
//  * Runs ONLY from the Worker cron trigger — no skill can create schedules at
//    runtime, so there is nothing client-controlled to audit here.
//  * Pack definitions live in report_definitions (migration-047); a definition
//    whose JSON carries cadence "daily" | "weekly" | "monthly" is schedulable.
//    "one-off" (the default) is never auto-run.
//  * Last-run state lives in report_pack_runs (migration-051) — D1, not memory,
//    so it survives deploys and multiple isolates.
//  * Never throws: a dead pack is recorded as failed and skipped — cron keeps
//    running for every other tenant.
//  * The "how" is injected (runPack); this file owns ONLY the "when".

export interface SchedulerEnv {
  DB: D1Database;
}

interface PackRow {
  id: string;
  tenant_slug: string;
  definition: string;
}

interface PackDefinition {
  cadence?: string;
}

const CADENCE_MIN: Record<string, number> = { daily: 1440, weekly: 10080, monthly: 43200 };

export function isDue(lastRunSec: number | null, cadence: string | undefined, nowMs: number): boolean {
  const min = cadence ? CADENCE_MIN[cadence] : undefined;
  if (!min) return false; // one-off / unknown cadence: never auto-run
  const last = lastRunSec ? lastRunSec * 1000 : 0;
  return nowMs - last >= min * 60_000;
}

function cadenceOf(definition: string): string | undefined {
  try {
    const parsed = JSON.parse(definition) as PackDefinition;
    return typeof parsed.cadence === 'string' ? parsed.cadence : undefined;
  } catch { return undefined; }
}

export interface SchedulerResult { ran: number; skipped: number; failed: number }

/**
 * Run every due pack. Best-effort per pack.
 * @param runPack injected executor: (tenantSlug, definitionId) => Promise<void>
 */
export async function runDueReportPacks(
  env: SchedulerEnv,
  nowMs: number,
  runPack: (tenantSlug: string, definitionId: string) => Promise<void>,
): Promise<SchedulerResult> {
  const out: SchedulerResult = { ran: 0, skipped: 0, failed: 0 };
  let rows: PackRow[];
  try {
    const res = await env.DB.prepare(
      'SELECT id, tenant_slug, definition FROM report_definitions',
    ).all<PackRow>();
    rows = res.results ?? [];
  } catch (e) {
    console.error('report-pack-scheduler: report_definitions not ready', String((e as Error)?.message ?? e));
    return out; // migration not applied yet — cron keeps working
  }

  let lastRuns: Map<string, number | null>;
  try {
    const res = await env.DB.prepare('SELECT tenant_slug, definition_id, last_run_at, status FROM report_pack_runs')
      .all<{ tenant_slug: string; definition_id: string; last_run_at: number; status: string }>();
    lastRuns = new Map((res.results ?? []).filter(r => r.status === 'ok')
      .map(r => [`${r.tenant_slug}:${r.definition_id}`, r.last_run_at] as const));
  } catch (e) {
    console.error('report-pack-scheduler: report_pack_runs not ready', String((e as Error)?.message ?? e));
    return out;
  }

  for (const row of rows) {
    const key = `${row.tenant_slug}:${row.id}`;
    const cadence = cadenceOf(row.definition);
    try {
      if (!isDue(lastRuns.get(key) ?? null, cadence, nowMs)) { out.skipped++; continue; }
      await runPack(row.tenant_slug, row.id);
      await env.DB.prepare(
        `INSERT INTO report_pack_runs(tenant_slug,definition_id,last_run_at,status,detail)
         VALUES(?,?,unixepoch(),'ok',NULL)
         ON CONFLICT(tenant_slug,definition_id) DO UPDATE SET last_run_at=unixepoch(), status='ok', detail=NULL`,
      ).bind(row.tenant_slug, row.id).run();
      out.ran++;
    } catch (e) {
      out.failed++;
      const detail = String((e as Error)?.message ?? e).slice(0, 500);
      try {
        await env.DB.prepare(
          `INSERT INTO report_pack_runs(tenant_slug,definition_id,last_run_at,status,detail)
           VALUES(?,?,unixepoch(),'failed',?)
           ON CONFLICT(tenant_slug,definition_id) DO UPDATE SET last_run_at=unixepoch(), status='failed', detail=?`,
        ).bind(row.tenant_slug, row.id, detail, detail).run();
      } catch { /* bookkeeping failure must not mask the original error */ }
      console.error(`report-pack-scheduler: pack ${row.id} for ${row.tenant_slug} failed`, detail);
    }
  }
  return out;
}
