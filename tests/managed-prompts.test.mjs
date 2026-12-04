import assert from "node:assert/strict";
import { compilePrompt, resolvePrompt } from "../src/lib/managed-prompts.ts";
import { promptCatalog } from "../src/lib/prompt-catalog.ts";

const env = {
  LANGFUSE_PUBLIC_KEY: "pk-fixture",
  LANGFUSE_SECRET_KEY: "sk-fixture",
  LANGFUSE_BASE_URL: "https://langfuse.example.invalid",
  LANGFUSE_MANAGED_PROMPTS: "true",
};
let requests = 0;
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async (url, config) => {
    requests++;
    assert.equal(config.redirect, "error");
    const name = new URL(url).pathname.split("/").pop();
    assert.equal(new URL(url).searchParams.get("label"), "production");
    assert.equal(config.headers.Authorization, "Basic " + btoa("pk-fixture:sk-fixture"));
    if (name === "missing") return new Response(null, { status: 404 });
    return Response.json({ name, type: "text", version: 7, prompt: "Managed {{business}}" });
  };
  const variables = { business: "ميزان {{untouched}}" };
  const [first, second] = await Promise.all([
    resolvePrompt(env, "managed", "Local {{business}}", variables),
    resolvePrompt(env, "managed", "Local {{business}}", variables),
  ]);
  assert.equal(requests, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(first, {
    text: "Managed ميزان {{untouched}}",
    attributes: { "langfuse.observation.prompt.name": "managed", "langfuse.observation.prompt.version": 7 },
  });
  assert.deepEqual(await resolvePrompt(env, "missing", "Local {{business}}", variables), {
    text: "Local ميزان {{untouched}}", attributes: {},
  });
  assert.deepEqual(await resolvePrompt(env, "managed", "Local {{tenant}}", { tenant: "ميزان" }), {
    text: "Local ميزان", attributes: {},
  });
  assert.deepEqual(await resolvePrompt({}, "managed", "Local"), { text: "Local", attributes: {} });
  assert.equal(requests, 2);
  for (const fallback of Object.values(promptCatalog)) {
    const values = Object.fromEntries([...fallback.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map(match => [match[1], "fixture"]));
    assert.ok(compilePrompt(fallback, values).trim());
  }
} finally {
  globalThis.fetch = originalFetch;
}
