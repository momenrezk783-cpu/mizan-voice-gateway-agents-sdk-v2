/**
 * Commercial entitlement gate for voice admission (Mizan unified contract v1).
 *
 * A tenant may place a call only when the latest Voice entitlement revision is
 * active, inside its validity window and grants a positive voice_seconds budget
 * and concurrent_calls limit. Missing entitlement, missing limits, zero limits,
 * unknown states or an unparseable row all deny: the absence of a grant is never
 * treated as unlimited access. The gate is one read-only check; the reservation
 * itself stays atomic in voice-access.ts.
 */
export interface VoiceEntitlementLimits {
  voice_seconds?: number;
  concurrent_calls?: number;
  [limit: string]: number | undefined;
}

export interface VoiceEntitlement {
  tenant_id: string;
  product: "voice";
  plan_id: string;
  revision: number;
  state: "active";
  valid_from: string;
  valid_until: string | null;
  limits: VoiceEntitlementLimits;
  features: string[];
}

export type VoiceEntitlementDecision =
  | { allowed: true; entitlement: VoiceEntitlement; concurrentLimit: number; remainingSeconds: number }
  | { allowed: false; code: "entitlement_missing" | "entitlement_inactive" | "entitlement_unverifiable" | "limit_missing" | "seconds_exhausted" };

interface EntitlementRow {
  revision: number;
  state: string;
  valid_from: string;
  valid_until: string | null;
  limits_json: string;
  features_json: string;
  tenant_id: string;
  plan_id: string;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseJson(value: string | null): unknown {
  if (typeof value !== "string" || !value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

/** Seconds already consumed or reserved in the current period for a tenant. */
async function committedSeconds(db: D1Database, slug: string, period: string, now: number): Promise<number | null> {
  // A failed read must deny, not look like zero usage: null is propagated as a failure.
  try {
    const row = await db.prepare(`SELECT COALESCE(SUM(CASE WHEN started_at IS NULL AND expires_at<=? THEN 0
        ELSE COALESCE(used_seconds,reserved_seconds) END),0) AS used
      FROM usage_reservations WHERE tenant_slug=? AND period=?`).bind(now, slug, period).first<{ used: number }>();
    const used = Number(row?.used);
    return Number.isFinite(used) ? Math.max(0, used) : null;
  } catch { return null; }
}

/**
 * Decides admission against the latest entitlement revision for the tenant.
 * `now` is injectable so validity windows are testable without waiting.
 */
export async function checkVoiceEntitlement(
  db: D1Database,
  slug: string,
  period: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<VoiceEntitlementDecision> {
  const row = await db.prepare(
    `SELECT tenant_id, plan_id, revision, state, valid_from, valid_until, limits_json, features_json
     FROM tenant_entitlements WHERE tenant_slug=? AND product='voice' ORDER BY revision DESC LIMIT 1`
  ).bind(slug).first<EntitlementRow>();
  if (!row) return { allowed: false, code: "entitlement_missing" };

  const limits = parseJson(row.limits_json) as VoiceEntitlementLimits | null;
  const features = parseJson(row.features_json);
  const validFrom = Date.parse(row.valid_from);
  const validUntil = row.valid_until ? Date.parse(row.valid_until) : null;
  if (!limits || typeof limits !== "object" || !Array.isArray(features) ||
      !Number.isFinite(validFrom) || (validUntil !== null && !Number.isFinite(validUntil))) {
    return { allowed: false, code: "entitlement_unverifiable" };
  }
  const nowMs = now * 1000;
  if (row.state !== "active" || validFrom > nowMs || (validUntil !== null && validUntil <= nowMs)) {
    return { allowed: false, code: "entitlement_inactive" };
  }

  const voiceSeconds = positiveInteger((limits as VoiceEntitlementLimits).voice_seconds);
  const concurrent = positiveInteger((limits as VoiceEntitlementLimits).concurrent_calls);
  if (voiceSeconds === null || concurrent === null) return { allowed: false, code: "limit_missing" };

  const used = await committedSeconds(db, slug, period, now);
  if (used === null) return { allowed: false, code: "entitlement_unverifiable" };
  const remainingSeconds = voiceSeconds - used;
  if (remainingSeconds <= 0) return { allowed: false, code: "seconds_exhausted" };

  return {
    allowed: true,
    entitlement: {
      tenant_id: row.tenant_id,
      product: "voice",
      plan_id: row.plan_id,
      revision: row.revision,
      state: "active",
      valid_from: row.valid_from,
      valid_until: row.valid_until,
      limits,
      features,
    },
    concurrentLimit: concurrent,
    remainingSeconds,
  };
}
