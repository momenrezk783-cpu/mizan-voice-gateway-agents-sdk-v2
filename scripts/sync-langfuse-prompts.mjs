import { promptCatalog } from "../src/lib/prompt-catalog.ts";

const apply = process.argv.includes("--apply");
const projectArg = process.argv.find(arg => arg.startsWith("--project="));
const projectId = projectArg?.slice("--project=".length);
const entries = Object.entries(promptCatalog);

if (!apply) {
  console.log(JSON.stringify(entries.map(([name, prompt]) => ({ name, type: "text", prompt, labels: ["production"] })), null, 2));
} else {
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY } = process.env;
  if (!projectId || !LANGFUSE_BASE_URL || !LANGFUSE_PUBLIC_KEY || !LANGFUSE_SECRET_KEY) {
    throw new Error("Set LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY, and pass --project=<id>.");
  }
  const origin = new URL(LANGFUSE_BASE_URL);
  if (origin.protocol !== "https:" || origin.username || origin.password) throw new Error("Expected an HTTPS Langfuse URL.");
  const headers = {
    Authorization: "Basic " + Buffer.from(LANGFUSE_PUBLIC_KEY + ":" + LANGFUSE_SECRET_KEY).toString("base64"),
    "Content-Type": "application/json",
  };
  const request = (path, options = {}) => fetch(new URL(path, origin), {
    ...options, headers, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  const projects = await request("/api/public/projects");
  if (!projects.ok) throw new Error("Could not authenticate Langfuse project (" + projects.status + ").");
  const data = (await projects.json()).data;
  if (!Array.isArray(data) || data.length !== 1 || data[0].id !== projectId) throw new Error("Credentials are not scoped to the requested project.");
  const pathFor = name => "/api/public/v2/prompts/" + encodeURIComponent(name) + "?label=production";
  const missing = [];
  for (const [name, prompt] of entries) {
    const current = await request(pathFor(name));
    if (current.status === 404) {
      missing.push([name, prompt]);
      continue;
    }
    if (!current.ok) throw new Error(name + " lookup failed (" + current.status + ").");
    const existing = await current.json();
    if (existing.type !== "text" || existing.prompt !== prompt) {
      throw new Error(name + " has a different production version. Resolve it in Langfuse before importing.");
    }
    console.log(name + " already matches.");
  }
  for (const [name, prompt] of missing) {
    const response = await request("/api/public/v2/prompts", {
      method: "POST", body: JSON.stringify({ name, type: "text", prompt, labels: ["production"] }),
    });
    if (!response.ok) throw new Error(name + " creation failed (" + response.status + ").");
    const check = await request(pathFor(name));
    if (!check.ok || (await check.json()).prompt !== prompt) throw new Error(name + " could not be verified.");
    console.log(name + " created and verified.");
  }
}
