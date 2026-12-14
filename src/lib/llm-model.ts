import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createAI, type CloudflareLanguageModelId } from "agents/models/ai-sdk";
import type { LanguageModel } from "ai";
import { workersAiBinding } from "./workers-ai";
import { generateOpenRouterReply, getOpenRouterModel, type OpenRouterEnv } from "./openrouter";

export const DEFAULT_OPENROUTER_MODEL = "nvidia/nemotron-3.5-lightning:free";
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export type LlmProvider = "workers-ai" | "openrouter";
export type LlmRole = "primary" | "fallback";

export interface LlmEnv extends OpenRouterEnv {
  AI?: Ai;
  PRIMARY_LLM?: string;
  FALLBACK_LLM?: string;
  VOICE_LLM_PROVIDER?: string;
}

function configuredProvider(env: LlmEnv): string {
  return (env.VOICE_LLM_PROVIDER || "workers-ai").trim().toLowerCase();
}

export function resolveLlmProvider(env: LlmEnv): LlmProvider {
  const configured = configuredProvider(env);
  const hasOpenRouterKey = Boolean(env.OPENROUTER_API_KEY?.trim());
  if (configured === "openrouter" || (configured === "auto" && hasOpenRouterKey)) return "openrouter";
  return "workers-ai";
}

export function openRouterModelId(env: LlmEnv): string {
  return getOpenRouterModel(env);
}

function createWorkersAiModel(env: LlmEnv, role: LlmRole, sessionId?: string): LanguageModel {
  if (!env.AI) throw new Error("AI binding is not set");
  const modelId = role === "fallback"
    ? env.FALLBACK_LLM?.trim() || env.PRIMARY_LLM?.trim()
    : env.PRIMARY_LLM?.trim();
  if (!modelId) throw new Error(`${role === "fallback" ? "FALLBACK_LLM" : "PRIMARY_LLM"} is not set`);
  return createAI({ binding: workersAiBinding(env.AI, modelId) })(
    modelId as CloudflareLanguageModelId,
    sessionId ? { sessionAffinity: sessionId } : undefined
  );
}

export function createLlmModel(env: LlmEnv, role: LlmRole = "primary", sessionId?: string): LanguageModel {
  const configured = configuredProvider(env);
  const useOpenRouter = resolveLlmProvider(env) === "openrouter" &&
    (role === "primary" || configured === "openrouter");

  if (useOpenRouter) {
    const apiKey = env.OPENROUTER_API_KEY?.trim();
    if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
    const provider = createOpenAICompatible({
      name: "openrouter",
      baseURL: env.OPENROUTER_BASE_URL?.trim() || DEFAULT_OPENROUTER_BASE_URL,
      apiKey,
      headers: {
        "HTTP-Referer": "https://mizanconsult.com",
        "X-OpenRouter-Title": "Mizan Voice Gateway",
      },
    });
    return provider.chatModel(openRouterModelId(env));
  }

  return createWorkersAiModel(env, role, sessionId);
}

export async function generateLlmReply(
  env: LlmEnv,
  system: string,
  messages: { role: "user" | "assistant"; content: string }[],
  maxTokens = 500
): Promise<string> {
  if (resolveLlmProvider(env) === "openrouter") {
    return generateOpenRouterReply(env, system, messages, maxTokens);
  }
  throw new Error("Workers AI path must use createLlmModel with AI SDK");
}