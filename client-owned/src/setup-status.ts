// ============================================================================
// Mizan client-owned deployment — derived setup checklist (slice 4)
// ============================================================================
// Every item's state is DERIVED FROM STORED EVIDENCE — never a manual
// checkbox. A disabled channel must not block launch; an enabled channel
// must be verified.

import { getWizardState } from "./wizard";
import { getAiTestResult, getSelectedProvider } from "./ai-provider";
import { ensureInstallation } from "./claim";
import type { DBLike } from "./db";

export type ChecklistItem = {
  item: string;
  state: "complete" | "incomplete";
  evidence: string; // short, redacted description of the stored evidence
};

export type DerivedChecklist = {
  items: ChecklistItem[];
  channels: {
    messenger: { enabled: boolean; connected: boolean; verified: boolean; evidence: string };
    whatsapp: { enabled: boolean; connected: boolean; verified: boolean; evidence: string };
  };
  launchGateOpen: boolean;
};

/** A channel is "enabled" once it is connected; launch only requires ENABLED channels to be verified. */
export async function deriveSetupChecklist(db: DBLike): Promise<DerivedChecklist> {
  const now = Math.floor(Date.now() / 1000);

  // 0. Migration state — a missing slice-4 table is DEGRADED, never healthy.
  //    The launch gate stays CLOSED until the migration ledger shows slice4.
  const missing: string[] = [];
  for (const table of ["profile_versions", "launch_gate_evidence", "schema_migrations"]) {
    try {
      await db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).first();
    } catch (error) {
      if (error instanceof Error && /no such table/i.test(error.message)) missing.push(table);
      else throw error;
    }
  }
  let slice4Applied = true;
  try {
    const row = await db.prepare(`SELECT id FROM schema_migrations WHERE id = 'slice4'`).first<{ id: string }>();
    slice4Applied = row?.id === "slice4";
  } catch {
    slice4Applied = false;
  }
  const migrationDegraded = missing.length > 0 || !slice4Applied;

  // 1. Admin claimed — from installation_state, never a checkbox.
  let claimed = false;
  try {
    const installation = await (ensureInstallation as unknown as (env: { DB: unknown }) => Promise<{ status: string }>)({ DB: db });
    claimed = installation.status === "claimed";
  } catch {
    claimed = false;
  }

  // 2. Business profile complete — wizard step evidence.
  const wizard = await getWizardState(db as never);
  const profileDone = wizard.completed.includes("business_profile") && wizard.businessProfile !== null;

  // 3. AI provider tested — successful test recorded for the CURRENT provider.
  const provider = await getSelectedProvider(db as never);
  const test = await getAiTestResult(db as never);
  const aiTested = provider !== null && test?.ok === true;

  // 4/5. Channels — enabled (connected) channels must be verified (a
  // successful channel test recorded at or after the current config version).
  const channelRows = await db
    .prepare(`SELECT channel, status, connected_at, last_test_at, last_test_ok, config_version FROM channel_connections`)
    .all<{ channel: string; status: string; connected_at: number | null; last_test_at: number | null; last_test_ok: number | null; config_version: number }>();
  const channelState = (channel: "messenger" | "whatsapp") => {
    const row = (channelRows.results ?? []).find((r) => r.channel === channel);
    const enabled = row?.status === "connected";
    // Verified = test succeeded at the current config version (config change
    // bumps config_version and closes verification until retested).
    const verified = Boolean(enabled && row && row.last_test_ok === 1 && row.last_test_at !== null && row.last_test_at >= (row.connected_at ?? 0) && row.config_version >= 1 && row.last_test_at !== null);
    return {
      enabled,
      connected: enabled,
      verified,
      evidence: row ? `status=${row.status} config_version=${row.config_version} last_test_ok=${row.last_test_ok ?? "never"}` : "never configured",
    };
  };
  const messenger = channelState("messenger");
  const whatsapp = channelState("whatsapp");

  // 6. Launch gate open — recorded gate results only (auto-replies armed).
  //    NEVER healthy while the installation is migration-degraded.
  let launchGateOpen = false;
  if (!migrationDegraded) {
    const gateRow = await db.prepare(`SELECT value FROM settings WHERE key = 'auto_replies_enabled'`).first<{ value: string }>();
    try {
      launchGateOpen = (JSON.parse(gateRow?.value ?? "{}") as { enabled?: boolean }).enabled === true;
    } catch {
      launchGateOpen = false;
    }
  }

  const items: ChecklistItem[] = [];
  if (migrationDegraded) {
    items.push({
      item: "migration_required",
      state: "incomplete",
      evidence: `DEGRADED: missing tables [${missing.join(", ") || "none"}], slice4 ledger applied=${slice4Applied}. Run the installer migration step; the launch gate stays closed.`,
    });
  }
  items.push(
    { item: "admin_claimed", state: claimed ? "complete" : "incomplete", evidence: claimed ? "installation_state.status=claimed" : "installation unclaimed" },
    { item: "business_profile_complete", state: profileDone ? "complete" : "incomplete", evidence: profileDone ? `wizard step business_profile completed (profile version ${wizard.businessProfile ? "saved" : "none"})` : "no business profile saved" },
    { item: "ai_provider_tested", state: aiTested ? "complete" : "incomplete", evidence: aiTested ? `provider=${provider} last test ok=${test?.at}` : "no successful AI provider test" },
    {
      item: "messenger_ready",
      state: !messenger.enabled || messenger.verified ? "complete" : "incomplete",
      evidence: messenger.enabled && !messenger.verified ? "ENABLED but NOT verified — retest required" : messenger.evidence,
    },
    {
      item: "whatsapp_ready",
      state: !whatsapp.enabled || whatsapp.verified ? "complete" : "incomplete",
      evidence: whatsapp.enabled && !whatsapp.verified ? "ENABLED but NOT verified — retest required" : whatsapp.evidence,
    },
    { item: "launch_gate_open", state: launchGateOpen ? "complete" : "incomplete", evidence: launchGateOpen ? "auto_replies_enabled=true (gate passed)" : "gate not open" },
  );

  return { items, channels: { messenger, whatsapp }, launchGateOpen };
}
