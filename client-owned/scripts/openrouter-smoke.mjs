#!/usr/bin/env node
// ============================================================================
// OpenRouter end-to-end smoke test — client-owned deployment
// ============================================================================
// One real chat-completions request through https://openrouter.ai/api/v1 with
// error handling. The key comes ONLY from the OPENROUTER_API_KEY environment
// variable; it is never logged, never stored, never committed.
//
// Usage:
//   OPENROUTER_API_KEY=sk-or-v1-... node client-owned/scripts/openrouter-smoke.mjs [model-slug]
// Default model: openai/gpt-4o-mini (cheap). Full catalog: openrouter.ai/models

import process from "node:process";

const BASE_URL = "https://openrouter.ai/api/v1";
const key = (process.env.OPENROUTER_API_KEY ?? "").trim();
const model = process.argv[2] ?? "openai/gpt-4o-mini";

if (!key) {
  console.error("OPENROUTER_API_KEY is not set. Create a key at https://openrouter.ai/keys then run:");
  console.error("  OPENROUTER_API_KEY=sk-or-v1-... node client-owned/scripts/openrouter-smoke.mjs");
  process.exit(2);
}

async function main() {
  let response;
  try {
    response = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with the single word OK." }],
        max_tokens: 10,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    console.error(`network error: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }

  if (!response.ok) {
    // Status only — response bodies can echo request material.
    console.error(`request failed: HTTP ${response.status} ${response.statusText}`);
    if (response.status === 401) console.error("(401 usually means the key is invalid or revoked)");
    if (response.status === 402) console.error("(402 usually means the account is out of credit)");
    if (response.status === 429) console.error("(429 usually means rate limited)");
    process.exit(1);
  }

  let body;
  try {
    body = await response.json();
  } catch (error) {
    console.error(`invalid JSON response: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  const text = body?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text) {
    console.error("unexpected response shape: no choices[0].message.content");
    process.exit(1);
  }
  console.log(`model: ${model}`);
  console.log(`reply: ${text.trim().slice(0, 200)}`);
  if (body.usage) {
    console.log(`usage: prompt_tokens=${body.usage.prompt_tokens} completion_tokens=${body.usage.completion_tokens}`);
  } else {
    console.log("usage: not reported by provider");
  }
}

await main();
