import { resolvePrompt } from "../src/lib/managed-prompts.ts";
import { promptCatalog } from "../src/lib/prompt-catalog.ts";
import { VoiceTrace } from "../src/lib/tracing.ts";
import { OpenRouter } from "@openrouter/sdk";

const apiKey = process.env.OPENROUTER_API_KEY?.trim();
const modelId = process.env.OPENROUTER_MODEL?.trim() || "google/gemma-4-26b-a4b-it:free";

if (!apiKey) {
  console.error(
    "OPENROUTER_API_KEY is not set. Create one at https://openrouter.ai/keys, then set it in the environment or in .dev.vars. Never commit it."
  );
  process.exit(2);
}

const name = "mizan-openrouter-smoke";
let prompt = await resolvePrompt(process.env, name, promptCatalog[name]);
const split = (value) => value.split("\n---user---\n");
if (split(prompt.text).length !== 2 || split(prompt.text).some(part => !part.trim())) {
  prompt = { text: promptCatalog[name], attributes: {} };
}
const [system, user] = split(prompt.text);
const tracing = VoiceTrace.start(process.env, "openrouter-smoke", "smoke", name);
try {
  const client = new OpenRouter({
    apiKey,
    httpReferer: "https://mizanconsult.com",
    appTitle: "Mizan Voice Gateway",
  });

  const response = await tracing.step(name, "generation", () => client.chat.send({
    chatRequest: {
      model: modelId,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: 100,
      temperature: 0,
    },
  }), { "langfuse.observation.model.name": modelId, ...prompt.attributes });

  const content = response.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("OpenRouter returned empty content");
  }

  console.log(`model: ${modelId}`);
  console.log(content);
} catch (error) {
  const status = error && typeof error === "object" && "statusCode" in error ? ` HTTP ${error.statusCode}` : "";
  const message = error instanceof Error ? error.message : String(error);
  console.error(`OpenRouter request failed:${status} ${message}`);
  process.exitCode = 1;
} finally {
  await tracing.finish();
}