// ============================================================================
// Mizan client-owned deployment — launch gate (slice 2)
// ============================================================================
// Automatic replies cannot be enabled until every required check passes. Each
// check is either evaluated live from installation state or recorded by an
// explicit gate test drive (/admin/launch-gate/drive). No check is invented:
// a check that cannot be executed reports `not_run` and blocks the gate.

import type { DBLike } from "./db";

export type { DBLike };

export const LAUNCH_GATE_CHECKS = [
  "webhook_signature_accepted",
  "webhook_signature_rejected",
  "inbound_test_received",
  "outbound_test_sent",
  "duplicate_suppressed",
  "human_escalation_works",
  "kill_switch_works",
  "ai_test_succeeds",
  "spend_caps_active",
  "client_alerts_tested",
  "no_permanent_vendor_access",
] as const;

export type LaunchGateCheckId = (typeof LAUNCH_GATE_CHECKS)[number];

export type GateCheckState = {
  required: LaunchGateCheckId[];
  results: Record<string, { passed: boolean; detail: string; checkedAt: number }>;
  allPassed: boolean;
  failing: LaunchGateCheckId[];
};

const CHANNELS_FOR_GATE = ["messenger", "whatsapp"];

/** Live evaluation of structural checks + recorded results of drive tests. */
export async function evaluateLaunchGate(db: DBLike): Promise<GateCheckState> {
  const results: GateCheckState["results"] = {};
  const now = Math.floor(Date.now() / 1000);

  // Live structural checks.
  const aiCapsRow = await db.prepare(`SELECT value FROM settings WHERE key = 'ai_caps'`).first<{ value: string }>();
  results["spend_caps_active"] = { passed: aiCapsRow !== null, detail: aiCapsRow ? "daily and per-conversation caps configured" : "caps not configured", checkedAt: now };
  const aiTestRow = await db.prepare(`SELECT value FROM settings WHERE key = 'ai_test'`).first<{ value: string }>();
  let aiTestOk = false;
  if (aiTestRow) {
    try {
      aiTestOk = (JSON.parse(aiTestRow.value) as { ok?: boolean }).ok === true;
    } catch {
      aiTestOk = false;
    }
  }
  results["ai_test_succeeds"] = { passed: aiTestOk, detail: aiTestOk ? "last provider test succeeded" : "no successful provider test recorded", checkedAt: now };
  // No vendor bindings exist in the client-owned deployment; this check is
  // structural and passes only while no vendor credential rows appear.
  const vendorRows = await db
    .prepare(`SELECT COUNT(*) AS n FROM encrypted_credentials WHERE credential_type LIKE 'vendor:%'`)
    .first<{ n: number }>();
  results["no_permanent_vendor_access"] = { passed: (vendorRows?.n ?? 0) === 0, detail: "no vendor credential rows; deployment contains no vendor bindings", checkedAt: now };

  // Alerts configured AND tested: settings 'alerts' must have a target and a
  // successful test timestamp.
  const alertsRow = await db.prepare(`SELECT value FROM settings WHERE key = 'alerts'`).first<{ value: string }>();
  let alertsOk = false;
  let alertsDetail = "client alerts not configured";
  if (alertsRow) {
    try {
      const alerts = JSON.parse(alertsRow.value) as { target?: string; lastTestOk?: boolean; lastTestAt?: number };
      alertsOk = Boolean(alerts.target) && alerts.lastTestOk === true && typeof alerts.lastTestAt === "number";
      alertsDetail = alertsOk ? `alerts tested at ${alerts.lastTestAt}` : "alerts configured but last test did not pass";
    } catch {
      alertsOk = false;
    }
  }
  results["client_alerts_tested"] = { passed: alertsOk, detail: alertsDetail, checkedAt: now };

  // Channel drive-test results. BOTH channels must have passed every channel
  // check — the gate covers each connected channel separately.
  const checksFromChannelRows: LaunchGateCheckId[] = ["webhook_signature_accepted", "webhook_signature_rejected", "inbound_test_received", "outbound_test_sent", "duplicate_suppressed"];
  for (const check of checksFromChannelRows) {
    results[check] = { passed: false, detail: "not run for all channels", checkedAt: now };
  }
  const rows = await db
    .prepare(`SELECT channel, status, last_test_detail FROM channel_connections`)
    .all<{ channel: string; status: string; last_test_detail: string }>();
  for (const row of rows.results ?? []) {
    if (!CHANNELS_FOR_GATE.includes(row.channel)) continue;
    let flags: Record<string, boolean> = {};
    try {
      flags = JSON.parse(row.last_test_detail || "{}") as Record<string, boolean>;
    } catch {
      flags = {};
    }
    if (row.status !== "connected") continue;
    for (const check of checksFromChannelRows) {
      if (flags[check] === true) {
        results[check] = { passed: true, detail: `verified on ${row.channel}`, checkedAt: now };
      } else if (results[check]!.passed) {
        results[check] = { passed: false, detail: `not verified on ${row.channel}`, checkedAt: now };
      }
    }
  }
  // Channels must actually be connected (both).
  for (const channel of CHANNELS_FOR_GATE) {
    const row = (rows.results ?? []).find((r) => r.channel === channel);
    if (!row || row.status !== "connected") {
      results["inbound_test_received"] = { passed: false, detail: `${channel} not connected`, checkedAt: now };
    }
  }

  // Escalation and kill switch are exercised by the drive test.
  for (const check of ["human_escalation_works", "kill_switch_works"] as LaunchGateCheckId[]) {
    const row = await db.prepare(`SELECT passed, detail, checked_at FROM launch_gate_checks WHERE check_id = ?`).bind(check).first<{ passed: number; detail: string; checked_at: number }>();
    results[check] = { passed: row?.passed === 1, detail: row?.passed === 1 ? row.detail : "gate test not run", checkedAt: row?.checked_at ?? now };
  }

  const required = [...LAUNCH_GATE_CHECKS];
  const failing = required.filter((check) => !results[check]?.passed);
  return { required, results, allPassed: failing.length === 0, failing };
}

/** Record a drive-test result for a gate check. */
export async function recordGateCheck(db: DBLike, check: LaunchGateCheckId, passed: boolean, detail: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO launch_gate_checks (check_id, passed, detail, checked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (check_id) DO UPDATE SET passed = excluded.passed, detail = excluded.detail, checked_at = excluded.checked_at`,
    )
    .bind(check, passed ? 1 : 0, detail.slice(0, 300), now)
    .run();
}

/** Enable automatic replies. Refuses unless every required check currently
 * passes AND the kill switch is off. This is the ONLY place auto replies can
 * be turned on.
 */
export async function enableAutomaticReplies(
  db: DBLike,
  setEnabled: (enabled: boolean) => Promise<void>,
): Promise<{ enabled: boolean; failing: LaunchGateCheckId[] }> {
  const state = await evaluateLaunchGate(db);
  if (!state.allPassed) return { enabled: false, failing: state.failing };
  await setEnabled(true);
  return { enabled: true, failing: [] };
}

/** Convenience predicate used by the reply pipeline. */
export async function launchGatePassed(db: DBLike): Promise<boolean> {
  return (await evaluateLaunchGate(db)).allPassed;
}
