// ============================================================================
// Mizan client-owned deployment — setup wizard (slice 2)
// ============================================================================
// Sequential, gated wizard state stored in the `settings` table. A step can
// only be completed when every earlier step is complete. Nothing here talks
// to the vendor; the wizard runs entirely inside the client's installation.

import type { DBLike } from "./db";

export type { DBLike };

export const WIZARD_STEPS = [
  "account_checklist",
  "business_profile",
  "ai_provider",
  "channel_messenger",
  "channel_whatsapp",
  "launch_gate",
] as const;

export type WizardStep = (typeof WIZARD_STEPS)[number];

export type AccountChecklist = {
  hostingAccount: boolean;
  businessAndMessagingAssets: boolean;
  aiProviderAccount: boolean;
  paymentMethodsClientBilled: boolean;
};

const WIZARD_KEY = "wizard_state";

type WizardState = {
  completed: WizardStep[];
  checklist?: AccountChecklist;
  businessProfile?: BusinessProfile;
};

async function readState(db: DBLike): Promise<WizardState> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = ?`).bind(WIZARD_KEY).first<{ value: string }>();
  if (!row) return { completed: [] };
  try {
    const parsed = JSON.parse(row.value) as WizardState;
    return { ...parsed, completed: Array.isArray(parsed.completed) ? parsed.completed : [] };
  } catch {
    return { completed: [] };
  }
}

async function writeState(db: DBLike, state: WizardState): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(WIZARD_KEY, JSON.stringify(state), now)
    .run();
}

export async function getWizardState(db: DBLike): Promise<WizardState> {
  return readState(db);
}

export function stepComplete(state: WizardState, step: WizardStep): boolean {
  return state.completed.includes(step);
}

/** Sequential gate: a step can only be marked done when all earlier steps are done. */
function assertSequence(state: WizardState, step: WizardStep): void {
  const index = WIZARD_STEPS.indexOf(step);
  if (index < 0) throw new Error(`unknown wizard step: ${step}`);
  for (let i = 0; i < index; i++) {
    if (!state.completed.includes(WIZARD_STEPS[i]!)) {
      throw new Error(`wizard step '${WIZARD_STEPS[i]}' must be completed before '${step}'`);
    }
  }
}

async function completeStep(db: DBLike, step: WizardStep, mutate?: (state: WizardState) => WizardState): Promise<WizardState> {
  const state = await readState(db);
  assertSequence(state, step);
  const next = mutate ? mutate(state) : state;
  if (!next.completed.includes(step)) next.completed.push(step);
  next.completed = WIZARD_STEPS.filter((s) => next.completed.includes(s));
  await writeState(db, next);
  return next;
}

const CHECKLIST_FIELDS: (keyof AccountChecklist)[] = [
  "hostingAccount",
  "businessAndMessagingAssets",
  "aiProviderAccount",
  "paymentMethodsClientBilled",
];

/** Step 1: the client confirms each account/asset item is under their control. */
export async function completeAccountChecklist(db: DBLike, checklist: Partial<AccountChecklist>): Promise<WizardState> {
  const normalized = {} as AccountChecklist;
  for (const field of CHECKLIST_FIELDS) {
    if (checklist[field] !== true) {
      throw new Error(`account checklist item not confirmed: ${field}`);
    }
    normalized[field] = true;
  }
  return completeStep(db, "account_checklist", (state) => ({ ...state, checklist: normalized }));
}

/** Step 2: business profile. Escalation rules must include a human handoff. */
export type BusinessProfile = {
  businessName: string;
  agentPersona: string;
  knowledgeBase: string;
  actionBoundaries: string[];
  escalationRules: string[];
  // Slice-4 extensions (optional at save time, always present on the
  // normalized profile as empty strings/arrays so the reply builder can
  // interpolate without branching):
  description?: string;
  services?: string[];
  hours?: string;
  location?: string;
  contactEmail?: string;
  contactPhone?: string;
  policies?: string;
  languageTone?: string;
  handoffContact?: string;
};

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((s) => String(s).trim()).filter(Boolean) : [];
}

/** Current profile version counter (number of saved versions). */
export async function getBusinessProfileVersion(db: DBLike): Promise<number> {
  try {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM profile_versions`).first<{ n: number }>();
    return row?.n ?? 0;
  } catch (error) {
    // profile_versions may not exist until migration-slice4 runs — fall back to 0.
    if (error instanceof Error && /no such table/i.test(error.message)) return 0;
    throw error;
  }
}

function normalizeProfile(profile: Partial<BusinessProfile>): { errors: string[]; normalized: BusinessProfile } {
  const errors: string[] = [];
  // Hard caps keep any single profile field from dominating the system prompt.
  const cap = (value: string | undefined, max: number): string =>
    typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").slice(0, max) : "";

  const name = cap(profile.businessName, 120).trim();
  const persona = cap(profile.agentPersona, 1000).trim();
  const knowledge = cap(profile.knowledgeBase, 4000).trim();
  const boundaries = asStringArray(profile.actionBoundaries);
  const escalation = asStringArray(profile.escalationRules);
  if (!name) errors.push("businessName is required");
  if (!persona) errors.push("agentPersona is required");
  if (!knowledge) errors.push("knowledgeBase is required");
  if (boundaries.length === 0) errors.push("at least one actionBoundary is required");
  if (escalation.length === 0) errors.push("at least one escalationRule is required");
  if (escalation.length > 0 && !escalation.some((rule) => /human|agent|person|staff|employee/iu.test(rule))) {
    errors.push("escalationRules must include a human-handoff trigger");
  }
  const normalized: BusinessProfile = {
    businessName: name,
    agentPersona: persona,
    knowledgeBase: knowledge,
    actionBoundaries: boundaries,
    escalationRules: escalation,
    description: cap(profile.description, 1000).trim(),
    services: asStringArray(profile.services),
    hours: cap(profile.hours, 300).trim(),
    location: cap(profile.location, 300).trim(),
    contactEmail: cap(profile.contactEmail, 200).trim(),
    contactPhone: cap(profile.contactPhone, 40).trim(),
    policies: cap(profile.policies, 4000).trim(),
    languageTone: cap(profile.languageTone, 300).trim(),
    handoffContact: cap(profile.handoffContact, 300).trim(),
  };
  return { errors, normalized };
}

export async function saveBusinessProfile(db: DBLike, profile: Partial<BusinessProfile>): Promise<WizardState> {
  const { errors, normalized } = normalizeProfile(profile);
  if (errors.length > 0) throw new Error(`invalid business profile: ${errors.join("; ")}`);
  const now = Math.floor(Date.now() / 1000);
  const version = (await getBusinessProfileVersion(db)) + 1;
  try {
    await db
      .prepare(`INSERT INTO profile_versions (id, version, profile, created_at) VALUES (?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), version, JSON.stringify(normalized), now)
      .run();
  } catch (error) {
    // profile_versions may not exist until migration-slice4 runs — versioning
    // is best-effort history and must never block saving the current profile.
    if (!(error instanceof Error) || !/no such table/i.test(error.message)) throw error;
  }
  const state = await completeStep(db, "business_profile", (state) => ({ ...state, businessProfile: normalized }));
  await db
    .prepare(`INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, 'system', 'business_profile_saved', ?, ?)`)
    .bind(crypto.randomUUID(), `version=${version}`, now)
    .run();
  return state;
}

export async function getBusinessProfile(db: DBLike): Promise<BusinessProfile | null> {
  return (await readState(db)).businessProfile ?? null;
}
