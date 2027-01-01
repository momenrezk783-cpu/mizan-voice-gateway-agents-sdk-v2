// ============================================================================
// Mizan client-owned deployment — AI provider configuration & spend caps
// ============================================================================
// The client's AI key is entered inside the client's own installation and
// stored with slice-1 AES-256-GCM credential encryption. Daily and
// per-conversation spend caps are enforced BEFORE any AI call. Usage is
// recorded only at the precision the provider actually reports; when exact
// usage is unavailable the row says so instead of inventing numbers.

import { readCredential, storeCredential } from "./credentials";
import type { DBLike, FetchLike } from "./db";

export type { DBLike, FetchLike };

export const AI_PROVIDERS = ["openai-compatible", "mock"] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export type SpendCaps = { dailyCap: number; perConversationCap: number };

export type UsageRecord = {
  provider: AiProvider;
  conversationId: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costEstimate: number;
  usagePrecision: "provider_reported" | "estimated" | "unavailable";
};

const CAPS_KEY = "ai_caps";
const AI_TEST_KEY = "ai_test";
const AI_PROVIDER_KEY = "ai_provider_name";

function utcDay(timestamp = Date.now()): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

async function readSetting<T>(db: DBLike, key: string): Promise<T | null> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = ?`).bind(key).first<{ value: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

async function writeSetting(db: DBLike, key: string, value: unknown): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(key, JSON.stringify(value), Math.floor(Date.now() / 1000))
    .run();
}

function credentialType(provider: AiProvider): string {
  return `ai:${provider}`;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export type AiConfigInput = { provider: AiProvider; apiKey: string; dailyCap: number; perConversationCap: number; baseUrl?: string };

const AI_BASE_URL_KEY = "ai_base_url";

/** Base URL for openai-compatible providers (e.g. https://openrouter.ai/api/v1). */
export async function getAiBaseUrl(db: DBLike): Promise<string | null> {
  const row = await readSetting<{ baseUrl: string }>(db, AI_BASE_URL_KEY);
  return row?.baseUrl ?? null;
}

/** Store the provider key (encrypted) + caps. Caps must be positive numbers. */
export async function configureAiProvider(
  env: { DB: DBLike; MASTER_KEY: string },
  installationId: string,
  input: AiConfigInput,
): Promise<{ stored: true; provider: AiProvider; caps: SpendCaps; baseUrl: string | null }> {
  if (!AI_PROVIDERS.includes(input.provider)) throw new Error(`unsupported AI provider: ${input.provider}`);
  if (!input.apiKey || !input.apiKey.trim()) throw new Error("AI key must not be empty");
  const caps: SpendCaps = { dailyCap: Number(input.dailyCap), perConversationCap: Number(input.perConversationCap) };
  if (!Number.isFinite(caps.dailyCap) || caps.dailyCap <= 0) throw new Error("dailyCap must be a positive number");
  if (!Number.isFinite(caps.perConversationCap) || caps.perConversationCap <= 0) throw new Error("perConversationCap must be a positive number");
  const baseUrl = input.baseUrl?.trim() ? input.baseUrl.trim().replace(/\/+$/u, "") : null;
  await storeCredential(env, installationId, credentialType(input.provider), input.apiKey.trim());
  await writeSetting(env.DB, CAPS_KEY, caps);
  await writeSetting(env.DB, AI_PROVIDER_KEY, { provider: input.provider });
  await writeSetting(env.DB, AI_BASE_URL_KEY, { baseUrl });
  return { stored: true, provider: input.provider, caps, baseUrl };
}

export async function getCaps(db: DBLike): Promise<SpendCaps | null> {
  return readSetting<SpendCaps>(db, CAPS_KEY);
}

export async function getSelectedProvider(db: DBLike): Promise<AiProvider | null> {
  return (await readSetting<{ provider: AiProvider }>(db, AI_PROVIDER_KEY))?.provider ?? null;
}

export async function readAiKey(env: { DB: DBLike; MASTER_KEY: string }, installationId: string, provider: AiProvider): Promise<string | null> {
  return readCredential(env, installationId, credentialType(provider));
}

export async function capsActive(db: DBLike): Promise<boolean> {
  return (await getCaps(db)) !== null;
}

export type AiTestResult = { ok: boolean; at: number; detail: string };

/**
 * Real provider test, executed from the client installation. `fetchImpl`
 * defaults to global fetch; tests inject a mock transport. No key material
 * or raw response body is ever stored in the recorded detail.
 */
export async function testAiProvider(
  env: { DB: DBLike; MASTER_KEY: string },
  installationId: string,
  options: { provider?: AiProvider; baseUrl?: string; model?: string; fetchImpl?: FetchLike; testPrompt?: string } = {},
): Promise<AiTestResult> {
  const provider = options.provider ?? (await getSelectedProvider(env.DB));
  if (!provider) throw new Error("No AI provider configured");
  const key = await readAiKey(env, installationId, provider);
  if (!key) throw new Error("AI key not stored for provider");
  const storedBaseUrl = await getAiBaseUrl(env.DB);
  const now = Math.floor(Date.now() / 1000);
  let result: AiTestResult;
  try {
    if (provider === "mock") {
      const response = await (options.fetchImpl ?? globalThis.fetch)("mock://ai/test", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: JSON.stringify({ prompt: options.testPrompt ?? "ping" }),
      });
      if (!response.ok) throw new Error(`provider returned status ${response.status}`);
      result = { ok: true, at: now, detail: "mock provider test succeeded" };
    } else {
      const baseUrl = (options.baseUrl ?? storedBaseUrl ?? "https://api.openai.com/v1").replace(/\/+$/u, "");
      const response = await (options.fetchImpl ?? globalThis.fetch)(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: options.model ?? "gpt-4o-mini",
          messages: [{ role: "user", content: options.testPrompt ?? "Reply with the single word OK." }],
          max_tokens: 5,
        }),
      });
      if (!response.ok) {
        // Status only: response bodies can echo request material, never store them.
        throw new Error(`provider returned status ${response.status}`);
      }
      const body = (await response.json()) as { choices?: unknown; usage?: unknown };
      if (!body || !Array.isArray(body.choices)) throw new Error("unexpected provider response shape");
      result = { ok: true, at: now, detail: `provider test succeeded (usage shape: ${body.usage ? "reported" : "not reported"})` };
    }
  } catch (error) {
    result = { ok: false, at: now, detail: error instanceof Error ? error.message : "provider test failed" };
  }
  await writeSetting(env.DB, AI_TEST_KEY, result);
  return result;
}

export async function getAiTestResult(db: DBLike): Promise<AiTestResult | null> {
  return readSetting<AiTestResult>(db, AI_TEST_KEY);
}

// ---------------------------------------------------------------------------
// Spend caps — enforced BEFORE every AI call
// ---------------------------------------------------------------------------

export type CapDecision = { allowed: true } | { allowed: false; reason: "daily_cap_reached" | "conversation_cap_reached" };

export async function checkCaps(db: DBLike, conversationId: string, extraSpend = 0): Promise<CapDecision> {
  const caps = await getCaps(db);
  if (!caps) return { allowed: false, reason: "daily_cap_reached" }; // fail closed: no caps configured, no AI calls
  const dayRow = await db
    .prepare(`SELECT COALESCE(SUM(cost_estimate), 0) AS total FROM ai_spend_ledger WHERE day = ?`)
    .bind(utcDay())
    .first<{ total: number }>();
  if ((dayRow?.total ?? 0) + extraSpend >= caps.dailyCap) return { allowed: false, reason: "daily_cap_reached" };
  const convRow = await db
    .prepare(`SELECT COALESCE(SUM(cost_estimate), 0) AS total FROM ai_spend_ledger WHERE conversation_id = ?`)
    .bind(conversationId)
    .first<{ total: number }>();
  if ((convRow?.total ?? 0) + extraSpend >= caps.perConversationCap) return { allowed: false, reason: "conversation_cap_reached" };
  return { allowed: true };
}

/** Record one usage row at the precision actually available. */
export async function recordUsage(db: DBLike, usage: UsageRecord): Promise<void> {
  await db
    .prepare(
      `INSERT INTO ai_spend_ledger (id, day, conversation_id, provider, prompt_tokens, completion_tokens, cost_estimate, usage_precision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      utcDay(),
      usage.conversationId,
      usage.provider,
      usage.promptTokens,
      usage.completionTokens,
      usage.costEstimate,
      usage.usagePrecision,
      Math.floor(Date.now() / 1000),
    )
    .run();
}

export type SpendSummary = { day: string; dayTotal: number; conversationTotal: number; precisionNote: string };

/** Aggregated spend for the wizard / admin UI, including the precision caveat. */
export async function spendSummary(db: DBLike, conversationId: string | null): Promise<SpendSummary> {
  const caps = await getCaps(db);
  const dayRow = await db.prepare(`SELECT COALESCE(SUM(cost_estimate), 0) AS total FROM ai_spend_ledger WHERE day = ?`).bind(utcDay()).first<{ total: number }>();
  const convRow = conversationId
    ? await db.prepare(`SELECT COALESCE(SUM(cost_estimate), 0) AS total FROM ai_spend_ledger WHERE conversation_id = ?`).bind(conversationId).first<{ total: number }>()
    : { total: 0 };
  const precisionRow = await db
    .prepare(`SELECT usage_precision, COUNT(*) AS n FROM ai_spend_ledger GROUP BY usage_precision`)
    .all<{ usage_precision: string; n: number }>();
  const counts = Object.fromEntries((precisionRow.results ?? []).map((r) => [r.usage_precision, r.n]));
  const notes: string[] = [];
  if (counts["unavailable"]) notes.push(`${counts["unavailable"]} rows have no provider-reported usage; their cost contribution is 0`);
  if (counts["estimated"]) notes.push(`${counts["estimated"]} rows use a documented estimate, not exact usage`);
  return {
    day: utcDay(),
    dayTotal: dayRow?.total ?? 0,
    conversationTotal: convRow?.total ?? 0,
    precisionNote: notes.length > 0 ? notes.join("; ") : "all recorded rows carry provider-reported usage",
    ...(caps ? {} : {}),
  };
}

export type AiReplyResult =
  | { ok: true; text: string; usage: UsageRecord }
  | { ok: false; reason: "caps" | "provider_error" | "not_configured"; detail?: string; capReason?: "daily_cap_reached" | "conversation_cap_reached" };

/**
 * Enforce caps first, then call the provider. Usage is recorded from the
 * provider response when present; otherwise the row is marked 'unavailable'
 * with zero cost — the limitation is stated, never faked.
 */
export async function aiReply(
  env: { DB: DBLike; MASTER_KEY: string },
  installationId: string,
  input: { conversationId: string; systemPrompt: string; userMessage: string; model?: string; baseUrl?: string; costEstimator?: (usage: { promptTokens: number; completionTokens: number }) => number; fetchImpl?: FetchLike },
): Promise<AiReplyResult> {
  const caps = await getCaps(env.DB);
  if (!caps) return { ok: false, reason: "not_configured", detail: "spend caps not configured; AI calls are blocked" };
  const preflight = await checkCaps(env.DB, input.conversationId);
  if (!preflight.allowed) return { ok: false, reason: "caps", capReason: preflight.reason };
  const provider = await getSelectedProvider(env.DB);
  if (!provider) return { ok: false, reason: "not_configured", detail: "no AI provider selected" };
  const key = await readAiKey(env, installationId, provider);
  if (!key) return { ok: false, reason: "not_configured", detail: "AI key missing for selected provider" };
  const storedBaseUrl = await getAiBaseUrl(env.DB);

  let text = "";
  let usage: UsageRecord;
  try {
    if (provider === "mock") {
      const response = await (input.fetchImpl ?? globalThis.fetch)("mock://ai/reply", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: JSON.stringify({ system: input.systemPrompt, message: input.userMessage }),
      });
      if (!response.ok) throw new Error(`provider returned status ${response.status}`);
      const body = (await response.json()) as { text?: string; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      text = String(body.text ?? "");
      usage = body.usage
        ? {
            provider,
            conversationId: input.conversationId,
            promptTokens: body.usage.prompt_tokens ?? null,
            completionTokens: body.usage.completion_tokens ?? null,
            costEstimate: input.costEstimator
              ? input.costEstimator({ promptTokens: body.usage.prompt_tokens ?? 0, completionTokens: body.usage.completion_tokens ?? 0 })
              : 0,
            usagePrecision: "provider_reported",
          }
        : { provider, conversationId: input.conversationId, promptTokens: null, completionTokens: null, costEstimate: 0, usagePrecision: "unavailable" };
    } else {
      const baseUrl = (input.baseUrl ?? storedBaseUrl ?? "https://api.openai.com/v1").replace(/\/+$/u, "");
      const response = await (input.fetchImpl ?? globalThis.fetch)(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: input.model ?? "gpt-4o-mini",
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userMessage },
          ],
        }),
      });
      if (!response.ok) throw new Error(`provider returned status ${response.status}`);
      const body = (await response.json()) as {
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      text = String(body.choices?.[0]?.message?.content ?? "");
      if (!text) throw new Error("provider returned no completion text");
      usage = body.usage
        ? {
            provider,
            conversationId: input.conversationId,
            promptTokens: body.usage.prompt_tokens ?? null,
            completionTokens: body.usage.completion_tokens ?? null,
            costEstimate: input.costEstimator
              ? input.costEstimator({ promptTokens: body.usage.prompt_tokens ?? 0, completionTokens: body.usage.completion_tokens ?? 0 })
              : 0,
            usagePrecision: "provider_reported",
          }
        : { provider, conversationId: input.conversationId, promptTokens: null, completionTokens: null, costEstimate: 0, usagePrecision: "unavailable" };
    }
  } catch (error) {
    return { ok: false, reason: "provider_error", detail: error instanceof Error ? error.message : "provider call failed" };
  }
  await recordUsage(env.DB, usage);
  return { ok: true, text, usage };
}
