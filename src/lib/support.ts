import { resolvePrompt } from "./managed-prompts";
import { promptCatalog } from "./prompt-catalog";
import { VoiceTrace, generationUsage } from "./tracing";
// ============================================================================
// Mizan Voice Gateway — Account chat
// ============================================================================
// One thread per tenant. The assistant speaks to the account owner as their own
// assistant, in Mizan's voice, grounded in that business's own data. Anything it
// cannot ground is handed to Mizan instead of guessed. No pricing, no dates.
//
// The model is called the same way agent.ts and business-skills.ts call it:
// through the AI SDK wrapper, not through the legacy binding.run() shape.

import { generateText } from "ai";
import { createLlmModel, openRouterModelId, resolveLlmProvider } from "./llm-model";
import { renderAccountBlock, type AccountFacts } from "./mizan-persona";

export type SupportRole = "tenant" | "mizan";

export interface SupportMessage {
  id: number;
  role: SupportRole;
  body: string;
  createdAt: number;
}

const ESCALATE = "ESCALATE:";
const DAILY_LIMIT = 20;
const MAX_BODY = 2000;

let schemaReady = false;

export async function ensureSupportSchema(db: any): Promise<void> {
  if (schemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS support_messages (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
      "tenant_slug TEXT NOT NULL, " +
      "role TEXT NOT NULL, " +
      "body TEXT NOT NULL, " +
      "created_at INTEGER NOT NULL DEFAULT (unixepoch()))"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_support_tenant ON support_messages(tenant_slug, id)"
  ).run();
  schemaReady = true;
}

export async function listSupportMessages(db: any, slug: string): Promise<SupportMessage[]> {
  const rows = await db
    .prepare("SELECT id, role, body, created_at FROM support_messages WHERE tenant_slug = ? ORDER BY id DESC LIMIT 100")
    .bind(slug)
    .all();
  const list = (rows && rows.results) || [];
  return list
    .map((r: any) => ({ id: r.id, role: r.role, body: r.body, createdAt: r.created_at }))
    .reverse();
}

export async function addSupportMessage(db: any, slug: string, role: SupportRole, body: string): Promise<void> {
  await db
    .prepare("INSERT INTO support_messages (tenant_slug, role, body) VALUES (?, ?, ?)")
    .bind(slug, role, body)
    .run();
}

export async function tenantMessagesToday(db: any, slug: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM support_messages WHERE tenant_slug = ? AND role = 'tenant' AND created_at >= unixepoch() - 86400")
    .bind(slug)
    .first();
  return (row && Number(row.n)) || 0;
}

export async function listSupportThreads(db: any): Promise<any[]> {
  const rows = await db
    .prepare(
      "SELECT tenant_slug, MAX(id) AS last_id, COUNT(*) AS total FROM support_messages GROUP BY tenant_slug ORDER BY last_id DESC LIMIT 50"
    )
    .all();
  return ((rows && rows.results) || []).map((r: any) => ({ slug: r.tenant_slug, total: r.total }));
}

export function validateSupportBody(raw: unknown): { body?: string; error?: string } {
  const body = typeof raw === "string" ? raw.trim() : "";
  if (body.length < 1) return { error: "الرسالة فاضية." };
  if (body.length > MAX_BODY) return { error: "الرسالة طويلة. خلّيها أقل من ٢٠٠٠ حرف." };
  return { body };
}

async function loadAccount(env: any, slug: string): Promise<AccountFacts> {
  let businessName = "النشاط";
  let status = "active";
  try {
    const t = await env.DB.prepare("SELECT name, status FROM tenants WHERE slug = ?").bind(slug).first();
    if (t && t.name) businessName = String(t.name);
    if (t && t.status) status = String(t.status);
  } catch {
    // Keep the generic name; the identity block is unchanged.
  }
  const knowledge: string[] = [];
  try {
    const rows = await env.DB.prepare(
      "SELECT category, faq_text FROM tenant_knowledge WHERE tenant_slug = ? ORDER BY updated_at DESC LIMIT 20"
    ).bind(slug).all();
    for (const r of ((rows && rows.results) || [])) {
      knowledge.push("[" + String(r.category) + "] " + String(r.faq_text).slice(0, 600));
    }
  } catch {
    // No knowledge rows yet.
  }
  return { businessName, status, knowledge };
}

export async function generateSupportReply(
  env: any,
  slug: string,
  history: SupportMessage[]
): Promise<{ body: string; escalate: boolean }> {
  const account = await loadAccount(env, slug);
  const modelId = resolveLlmProvider(env) === "openrouter" ? openRouterModelId(env) : env.PRIMARY_LLM;
  const transcript = history
    .slice(-12)
    .map((m) => (m.role === "tenant" ? "صاحب الحساب: " : "ميزان: ") + m.body)
    .join("\n");

  let text = "";
  if (!env.AI) {
    console.error("mizan-support: env.AI binding is missing");
  } else {
    const tracing = VoiceTrace.start(env, "support:" + slug, slug, "account-support");
    try {
      const name = "mizan-owner-chat";
      const prompt = await resolvePrompt(env, name, promptCatalog[name], { account: renderAccountBlock(account), escalate_marker: ESCALATE });
      const result = await tracing.step("generate-support-reply", "generation", () => generateText({
        model: createLlmModel(env, "primary"),
        system: prompt.text,
        prompt: transcript,
        maxOutputTokens: 500,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(20000),
      }), { "langfuse.observation.model.name": modelId, ...prompt.attributes }, generationUsage);
      text = String(result.text || "").trim();
      if (!text) console.error("mizan-support: empty AI response", modelId);
    } catch (e: any) {
      console.error("mizan-support: AI call failed", modelId, String((e && e.message) || e).slice(0, 300));
      text = "";
    } finally {
      await tracing.finish();
    }
  }

  if (!text) {
    return { body: "مش قادر أرد دلوقتي. هسأل ميزان وأرجع لك.", escalate: true };
  }
  if (text.indexOf(ESCALATE) === 0) {
    const rest = text.slice(ESCALATE.length).trim();
    return { body: rest || "هسأل ميزان وأرجع لك.", escalate: true };
  }
  return { body: text, escalate: false };
}
