import { OpenRouter } from "@openrouter/sdk";

export const DEFAULT_OPENROUTER_MODEL = "nvidia/nemotron-3.5-lightning:free";

export interface OpenRouterEnv {
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_BASE_URL?: string;
}

export function getOpenRouterClient(env: OpenRouterEnv): OpenRouter {
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is not set");
  }
  return new OpenRouter({
    apiKey,
    httpReferer: "https://mizanconsult.com",
    appTitle: "Mizan Voice Gateway",
  });
}

export function getOpenRouterModel(env: OpenRouterEnv): string {
  return env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;
}

export async function generateOpenRouterReply(
  env: OpenRouterEnv,
  system: string,
  messages: { role: "user" | "assistant"; content: string }[],
  maxTokens = 500
): Promise<string> {
  const client = getOpenRouterClient(env);
  const model = getOpenRouterModel(env);

  const response = await client.chat.send({
    chatRequest: {
      model,
      messages: [
        { role: "system", content: system },
        ...messages,
      ],
      maxTokens,
      temperature: 0,
    },
  });

  if (!response.choices?.length) {
    throw new Error("OpenRouter returned no choices");
  }

  const choice = response.choices[0];
  const content = choice?.message?.content;
  if (!content) {
    throw new Error("OpenRouter returned empty content");
  }

  if (typeof content === "string") {
    return content;
  }

  const textPart = content.find((part) => part.type === "text");
  if (textPart && "text" in textPart) {
    return textPart.text;
  }

  throw new Error("OpenRouter returned no text content");
}