/**
 * Workspace discovery: what this user can actually use right now.
 *
 * Nothing here is decorative. Tools are the exact registry handed to the agent
 * for this session; skills and integrations reuse the existing capability
 * discovery (configuration is read from D1, not guessed); agent profiles are
 * responsibilities of the same Mizan runtime, never a second runtime. An entry
 * that cannot execute is reported unavailable with the reason, not hidden.
 */
import { businessSkillLabels } from "./business-skills";
import { browserNodeConfigured } from "./browser-node";
import type { SessionUser } from "./auth";
import type { OwnerRole } from "./capabilities";
import { buildRuntimeContext } from "./runtime-context";
import { MIZAN_PROFILE } from "./mizan-profile";
import { VoiceTrace } from "./tracing";
import { ownerTools } from "./owner-tools";
import type { WorkspaceEnv } from "./workspace-conversations";

export const WORKSPACE_CATALOG_CONTRACT = "mizan.workspace.catalog.v1" as const;

interface AgentProfile {
  id: string;
  ar: string;
  en: string;
  purpose: { ar: string; en: string };
  capability?: string;
  skill?: string;
}

/**
 * Profiles of one runtime. Delegation uses the existing company task contract
 * (company_tasks.parent_id), so no parallel agent registry is introduced.
 */
export const AGENT_PROFILES: readonly AgentProfile[] = [
  { id: "mizan", ar: "ميزان", en: "Mizan", purpose: { ar: "المساعد العام للمحادثة وتخطيط الخطوات.", en: "General conversation and planning assistant." } },
  { id: "crm-agent", ar: "مساعد علاقات العملاء", en: "CRM assistant", purpose: { ar: "قراءة وإعداد عمليات CRM المصرح بها.", en: "Reads and prepares authorized CRM operations." } },
  { id: "desk-agent", ar: "مساعد الدعم", en: "Desk assistant", purpose: { ar: "متابعة تذاكر الدعم وإعداد التصدير.", en: "Follows support tickets and prepares exports." } },
  { id: "bookings-agent", ar: "مساعد الحجوزات", en: "Bookings assistant", purpose: { ar: "التحقق من التوفر وإعداد الحجز.", en: "Checks availability and prepares bookings." } },
  { id: "research-agent", ar: "وكيل البحث", en: "Research agent", purpose: { ar: "فحص صفحات عامة مسموح بها عبر عقدة المتصفح المعتمدة.", en: "Scans allowed public pages through the approved browser node." } },
  { id: "content-agent", ar: "وكيل المحتوى", en: "Content agent", purpose: { ar: "إعداد مسودات المحتوى بنبرة العلامة.", en: "Drafts content in the brand voice." }, skill: "social-content-engine" },
  { id: "knowledge-agent", ar: "وكيل المعرفة", en: "Knowledge agent", purpose: { ar: "الإجابة من بنود معرفة المنشأة المعتمدة بمصادرها.", en: "Answers from approved tenant knowledge with sources." }, skill: "knowledge-answer" },
];

function agentAvailability(profile: AgentProfile, capabilities: Awaited<ReturnType<typeof buildRuntimeContext>>["capabilities"], env: WorkspaceEnv, browserOnline: boolean) {
  if (profile.id === "mizan") return { status: "available" as const, reason: null };
  if (profile.capability) {
    const capability = capabilities.find(entry => entry.id === profile.capability);
    const configured = capability?.status === "configured" || capability?.status === "operational";
    return { status: configured ? "available" as const : "unavailable" as const, reason: configured ? null : (capability?.status ?? "unverified") };
  }
  if (profile.skill) {
    const capability = capabilities.find(entry => entry.id === profile.skill);
    const available = capability?.status === "implemented" && capability.visibleToActor;
    return { status: available ? "available" as const : "unavailable" as const, reason: available ? null : (capability?.status ?? "unavailable") };
  }
  if (profile.id === "research-agent") {
    if (!browserNodeConfigured(env)) return { status: "unavailable" as const, reason: "browser_node_unconfigured" };
    return browserOnline
      ? { status: "available" as const, reason: null }
      : { status: "unavailable" as const, reason: "browser_node_offline" };
  }
  return { status: "unavailable" as const, reason: "unverified" };
}

/** The node's own heartbeat (poll every 45 s) is the on/off switch, two minutes wide. */
async function browserNodeOnline(env: WorkspaceEnv) {
  if (!browserNodeConfigured(env)) return false;
  try {
    const row = await env.DB.prepare("SELECT seen_at FROM hq_browser_node WHERE id = 1").first<{ seen_at: number }>();
    return !!row && row.seen_at > Math.floor(Date.now() / 1000) - 120;
  } catch {
    return false;
  }
}

/** Known profile ids only; profiles are responsibilities on the one Mizan runtime. */
export function isWorkspaceAgentId(value: string): boolean {
  return AGENT_PROFILES.some(profile => profile.id === value);
}

/**
 * Check whether a conversation may be created with this agent profile.
 * `mizan` is the always-available default; every other profile is resolved
 * through the same real capability discovery used by the catalog.
 */
export async function workspaceAgentAvailability(
  env: WorkspaceEnv, user: SessionUser, role: OwnerRole, agentId: string,
): Promise<{ status: "available" | "unavailable"; reason: string | null }> {
  if (!isWorkspaceAgentId(agentId)) return { status: "unavailable", reason: "unknown_agent" };
  if (agentId === "mizan") return { status: "available", reason: null };
  const catalog = await workspaceCatalog(env, user, role);
  if (catalog.source_status !== "available") return { status: "unavailable", reason: catalog.source_status };
  const agent = catalog.agents.find(entry => entry.id === agentId);
  return agent
    ? { status: agent.status === "available" ? "available" : "unavailable", reason: agent.reason ?? null }
    : { status: "unavailable", reason: "unknown_agent" };
}

export async function workspaceCatalog(env: WorkspaceEnv, user: SessionUser, role: OwnerRole) {
  const actor = { channel: "dashboard", sender: user.id, role, conversationId: "owner:" + user.id };
  const context = await buildRuntimeContext(env, user.tenantSlug, actor);
  if (context.status === "suspended" || context.status === "unavailable") {
    return { contract: WORKSPACE_CATALOG_CONTRACT, tenant_scope: user.tenantSlug, source_status: "unavailable" as const };
  }
  const trace = VoiceTrace.start(env, "catalog:" + user.tenantSlug, user.tenantSlug, "workspace-catalog");
  let tools: ReturnType<typeof ownerTools> | null = null;
  try { tools = ownerTools(env, context, trace, []); } catch { tools = null; }
  const capabilities = context.capabilities.filter(entry => entry.visibleToActor);
  const browserOnline = await browserNodeOnline(env);
  const skills = Object.entries(businessSkillLabels)
    .map(([id, label]) => {
      const capability = capabilities.find(entry => entry.id === id);
      return { id, label, status: capability?.status ?? "unavailable", available: capability?.status === "implemented" };
    })
    .filter(entry => capabilities.some(capability => capability.id === entry.id));
  const catalog = {
    contract: WORKSPACE_CATALOG_CONTRACT,
    tenant_scope: user.tenantSlug,
    generated_at: Math.floor(Date.now() / 1000),
    source_status: "available" as const,
    identity: {
      name: "Mizan",
      agent_name: "Mizan",
      organization: MIZAN_PROFILE.name,
      default_language: "ar-EG",
      languages: ["ar-EG", "en"],
      dialect: "Egyptian Arabic (default); English on request",
      centrally_controlled: true,
      tenant_prompt_override: false,
      note: "One identity across workspace, voice and delegated agents; a tenant cannot redefine it.",
    },
    tools: tools ? tools.inventory.map(entry => ({
      ...entry,
      // Registered in this session's registry. A backend may still refuse at
      // call time; that reason is returned to the conversation, never hidden.
      availability: "registered",
    })) : [],
    tools_status: tools ? "available" : "unavailable",
    skills,
    integrations: capabilities.filter(entry => entry.permission === "integration").map(entry => ({
      id: entry.id, label: entry.label, status: entry.status,
      customerInbox: entry.customerInbox ?? null,
    })),
    agents: AGENT_PROFILES.map(profile => ({
      id: profile.id, label: { ar: profile.ar, en: profile.en }, purpose: profile.purpose,
      ...agentAvailability(profile, capabilities, env, browserOnline),
      runtime: "mizan-agent-runtime",
      delegation: "company_tasks.parent_id",
    })),
    runtime: {
      agent_runtime: "existing Mizan agent runtime (Cloudflare Agents SDK / company task executor)",
      second_runtime_introduced: false,
      delegation_contract: "company_tasks.parent_id",
    },
  };
  await trace.finish();
  return catalog;
}
