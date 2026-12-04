export interface PromptEnv {
  LANGFUSE_PUBLIC_KEY?: string;
  LANGFUSE_SECRET_KEY?: string;
  LANGFUSE_BASE_URL?: string;
  LANGFUSE_MANAGED_PROMPTS?: string;
}

export type PromptVariables = Record<string, string>;
type Prompt = { name: string; version: number; prompt: string; type: "text" };
const cache = new Map<string, { expires: number; result: Promise<Prompt | undefined> }>();

export function compilePrompt(template: string, variables: PromptVariables): string {
  const used = new Set<string>();
  const result = template.replace(/\{\{\s*([a-zA-Z_][\w]*)\s*\}\}/g, (_, key: string) => {
    if (!Object.hasOwn(variables, key)) throw new Error("Unknown prompt variable");
    used.add(key);
    return variables[key];
  });
  if (Object.keys(variables).some(key => !used.has(key))) throw new Error("Missing required prompt variable");
  return result;
}

export async function getPrompt(env: PromptEnv, name: string): Promise<Prompt | undefined> {
  if (env.LANGFUSE_MANAGED_PROMPTS !== "true" || !env.LANGFUSE_BASE_URL ||
      !env.LANGFUSE_PUBLIC_KEY || !env.LANGFUSE_SECRET_KEY) return undefined;
  try {
    const origin = new URL(env.LANGFUSE_BASE_URL);
    if (origin.protocol !== "https:" || origin.username || origin.password) return undefined;
    const key = JSON.stringify([origin.origin, env.LANGFUSE_PUBLIC_KEY, name]);
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return await hit.result;
    const result = (async () => {
      const response = await fetch(new URL(`/api/public/v2/prompts/${encodeURIComponent(name)}?label=production`, origin), {
        headers: { Authorization: `Basic ${btoa(env.LANGFUSE_PUBLIC_KEY + ":" + env.LANGFUSE_SECRET_KEY)}` },
        signal: AbortSignal.timeout(750), redirect: "error",
      });
      if (!response.ok) return undefined;
      const prompt = await response.json() as Prompt;
      if (prompt?.name !== name || prompt.type !== "text" || !Number.isSafeInteger(prompt.version) ||
          prompt.version < 1 || typeof prompt.prompt !== "string" || !prompt.prompt.trim() || prompt.prompt.length > 60000) return undefined;
      return prompt;
    })().catch(() => undefined);
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    const entry = { expires: Date.now() + 60_000, result };
    cache.set(key, entry);
    const prompt = await result;
    if (!prompt) entry.expires = Date.now() + 5000;
    return prompt;
  } catch {
    return undefined;
  }
}

export async function resolvePrompt(env: PromptEnv, name: string, fallback: string, variables: PromptVariables = {}) {
  const prompt = await getPrompt(env, name);
  if (prompt) {
    try {
      return {
        text: compilePrompt(prompt.prompt, variables),
        attributes: {
          "langfuse.observation.prompt.name": prompt.name,
          "langfuse.observation.prompt.version": prompt.version,
        },
      };
    } catch {
      // The last bundled version remains available if the remote template is incompatible.
    }
  }
  return { text: compilePrompt(fallback, variables), attributes: {} };
}
