// ============================================================================
// Mizan Voice Gateway — Channel chat
// ============================================================================
// One thread per person per channel, inside one tenant. Today the channel is
// the Facebook Page inbox: a customer writes to the Page and the assistant
// answers from that business's own knowledge only. It replies; it never books,
// confirms, charges or changes a setting.
//
// The model is called the same way support.ts and business-skills.ts call it:
// through the AI SDK wrapper, not through the legacy binding.run() shape.

import { generateText } from "ai";
import { createAI, type CloudflareLanguageModelId } from "agents/models/ai-sdk";
import { renderCustomerChatPrompt, type AccountFacts } from "./mizan-persona";

export type ChannelRole = "customer" | "mizan";

const DEFAULT_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const HISTORY_TURNS = 12;
const MAX_BODY = 2000;

let schemaReady = false;

export async function ensureChannelSchema(db: any): Promise<void> {
  if (schemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS channel_messages (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
      "tenant_slug TEXT NOT NULL, " +
      "channel TEXT NOT NULL, " +
      "external_id TEXT NOT NULL, " +
      "role TEXT NOT NULL, " +
      "body TEXT NOT NULL, " +
      "created_at INTEGER NOT NULL DEFAULT (unixepoch()))"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_channel_thread ON channel_messages(tenant_slug, channel, external_id, id)"
  ).run();
  schemaReady = true;
}

export async function addChannelMessage(
  db: any,
  channel: string,
  externalId: string,
  slug: string,
  role: ChannelRole,
  body: string
): Promise<void> {
  await db
    .prepare("INSERT INTO channel_messages (tenant_slug, channel, external_id, role, body) VALUES (?, ?, ?, ?, ?)")
    .bind(slug, channel, externalId, role, String(body).slice(0, MAX_BODY))
    .run();
}

interface ChannelMessage {
  id: number;
  role: string;
  body: string;
}

async function listChannelMessages(
  db: any,
  channel: string,
  externalId: string,
  slug: string
): Promise<ChannelMessage[]> {
  const rows = await db
    .prepare(
      "SELECT id, role, body FROM channel_messages " +
        "WHERE tenant_slug = ? AND channel = ? AND external_id = ? ORDER BY id DESC LIMIT 100"
    )
    .bind(slug, channel, externalId)
    .all();
  const list = (rows && rows.results) || [];
  return list
    .map((r: any) => ({ id: Number(r.id), role: String(r.role), body: String(r.body) }))
    .reverse();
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

// Null means no reply could be produced. The caller then stays silent, which
// is safer on a public page than guessing.
export async function generateChannelReply(
  env: any,
  slug: string,
  channel: string,
  externalId: string
): Promise<string | null> {
  if (!env.AI) {
    console.error("mizan-channel: env.AI binding is missing");
    return null;
  }
  const history = await listChannelMessages(env.DB, channel, externalId, slug);
  const account = await loadAccount(env, slug);
  const modelId = (env.PRIMARY_LLM || DEFAULT_MODEL) as CloudflareLanguageModelId;

  const transcript = history
    .slice(-HISTORY_TURNS)
    .map((m) => (m.role === "customer" ? "العميل: " : "ميزان: ") + m.body)
    .join("\n");

  try {
    const result = await generateText({
      model: createAI({ binding: env.AI })(modelId),
      system: renderCustomerChatPrompt(account),
      prompt: transcript,
      maxOutputTokens: 500,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(20000),
    });
    const text = String(result.text || "").trim();
    if (!text) {
      console.error("mizan-channel: empty AI response", modelId);
      return null;
    }
    return text;
  } catch (e: any) {
    console.error("mizan-channel: AI call failed", modelId, String((e && e.message) || e).slice(0, 300));
    return null;
  }
}
