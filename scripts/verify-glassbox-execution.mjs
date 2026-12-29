// Focused functional verification for the Glass Box execution-event contract.
// Not a release gate: it runs the real module against an in-memory SQLite D1
// shim built from the repository schema and migrations.
// Usage: node scripts/verify-glassbox-execution.mjs
import { createRequire } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");
const sqlite = new DatabaseSync(":memory:");
sqlite.exec("PRAGMA foreign_keys = OFF");

function applySql(sql) {
  try { sqlite.exec(sql); }
  catch (e) {
    if (/duplicate column|already exists/i.test(String(e))) {
      for (const stmt of sql.split(";").map(s => s.trim()).filter(Boolean)) {
        try { sqlite.exec(stmt + ";"); } catch (e2) { if (!/already exists|duplicate column|no such table: main\./i.test(String(e2))) throw e2; }
      }
      return;
    }
    throw e;
  }
}
for (const f of ["schema.sql", ...Array.from({ length: 25 }, (_, i) => `migration-${String(i + 1).padStart(3, "0")}.sql`)]) {
  const p = path.join(root, f);
  if (existsSync(p)) applySql(readFileSync(p, "utf8"));
}

class Prepared {
  constructor(sql) { this.sql = sql; this.params = []; }
  bind(...p) { this.params = p; return this; }
  _run(method) {
    const stmt = sqlite.prepare(this.sql);
    return method === "all" ? stmt.all(...this.params)
      : method === "first" ? (stmt.get(...this.params) ?? null)
      : stmt.run(...this.params);
  }
  async run() { const r = this._run("run"); return { success: true, meta: { changes: r.changes } }; }
  async all() { const rows = this._run("all"); return { results: rows, success: true, meta: {} }; }
  async first() { return this._run("first"); }
}
const DB = { prepare: sql => new Prepared(sql) };

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  OK  ${name}`); } else { fail++; console.log(`  FAIL ${name} ${extra}`); } };

async function loadModule(entry, name) {
  const esbuild = require(path.join(root, "node_modules/esbuild/lib/main.js"));
  const tmp = `/tmp/mizan-verify-${name}.mjs`;
  await esbuild.build({ entryPoints: [path.join(root, entry)], bundle: true, format: "esm", platform: "node", outfile: tmp, external: ["node:*"] });
  return import(tmp + "?t=" + Date.now());
}

const now = Math.floor(Date.now() / 1000);

function seed() {
  sqlite.prepare("INSERT INTO tenants (slug,name,status) VALUES ('tenant-a','A','active'),('tenant-b','B','active'),('tenant-c','C','suspended')").run();
  sqlite.prepare("INSERT INTO portal_users (id,tenant_slug,email,password_hash,role) VALUES ('ua','tenant-a','a@example.test','x','clinic_admin'),('ub','tenant-b','b@example.test','x','clinic_admin'),('uc','tenant-c','c@example.test','x','clinic_admin')").run();
  sqlite.prepare("INSERT INTO call_sessions (id,tenant_slug,direction,call_status,started_at) VALUES ('sess-a','tenant-a','inbound','completed',?),('sess-b','tenant-b','inbound','completed',?)").run(now - 100, now - 100);

  const task = sqlite.prepare("INSERT INTO company_tasks (id,tenant_slug,role,brief,state,result,created_at,touched,delivery_id,failure_code,parent_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  task.run("task-ok", "tenant-a", "content", "SECRET BRIEF A", "published", "SECRET RESULT A", now - 90, now - 80, "POST-1", null, null);
  task.run("task-unverified", "tenant-a", "content", "SECRET BRIEF B", "published", "SECRET RESULT B", now - 80, now - 70, null, null, null);
  task.run("task-timeout", "tenant-a", "build", "SECRET BRIEF C", "failed", null, now - 70, now - 60, null, "execution_timeout", null);
  task.run("task-blocked", "tenant-a", "hiring-egypt", "SECRET BRIEF D", "blocked", null, now - 60, now - 50, null, "executor_unconfigured", null);
  task.run("task-child", "tenant-a", "spec", "SECRET BRIEF E", "queued", null, now - 50, now - 40, null, null, "task-ok");
  task.run("task-other", "tenant-b", "content", "SECRET BRIEF F", "published", "SECRET RESULT F", now - 40, now - 30, "POST-B", null, null);

  sqlite.prepare("INSERT INTO background_events (event_id,processed_at) VALUES ('q-done',?)").run(now - 20);
  const outbox = sqlite.prepare("INSERT INTO voice_background_outbox (event_id,tenant_slug,session_id,event_type,payload_enc,created_at,next_attempt_at,recovery_attempts) VALUES (?,?,?,?,?,?,?,?)");
  outbox.run("q-done", "tenant-a", "sess-a", "end_session", "x", now - 30, now, 1);
  outbox.run("q-retry", "tenant-a", "sess-a", "record_turn", "x", now - 25, now + 60, 3);
  outbox.run("q-exhausted", "tenant-a", "sess-a", "record_usage", "x", now - 24, now + 60, 12);
  outbox.run("q-other", "tenant-b", "sess-b", "end_session", "x", now - 23, now, 0);

  const action = sqlite.prepare("INSERT INTO owner_business_actions (id,tenant_slug,conversation_id,actor_channel,actor_sender,service,session_id,connection_revision,state,external_id,created_at,expires_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
  action.run("act-ok", "tenant-a", "conv-a", "voice", "SECRET SENDER", "crm", "sess-a", "rev-1", "confirmed", "RCPT-1", now - 14, now + 100, now - 14);
  action.run("act-mismatch", "tenant-a", "conv-a", "voice", "SECRET SENDER", "desk", "sess-a", "rev-1", "confirmed", "OTHER", now - 13, now + 100, now - 13);
  action.run("act-unconfirmed", "tenant-a", "conv-a", "voice", "SECRET SENDER", "crm", "sess-a", "rev-1", "unconfirmed", null, now - 12, now + 100, now - 12);
  action.run("act-expired", "tenant-a", "conv-a", "voice", "SECRET SENDER", "crm", "sess-a", "rev-1", "awaiting_confirmation", null, now - 11, now - 1, now - 11);
  action.run("act-other", "tenant-b", "conv-b", "voice", "SECRET SENDER B", "crm", "sess-b", "rev-1", "confirmed", "RCPT-B", now - 10, now + 100, now - 10);
}

async function main() {
  const mod = await loadModule("src/lib/glassbox-execution.ts", "glassbox-execution");
  const trace = await loadModule("src/lib/trace-attributes.ts", "trace-attributes");
  seed();

  console.log("== sanitizer: redaction and strict shape ==");
  const valid = {
    schema_version: mod.EXECUTION_SCHEMA_VERSION,
    event_id: "evt_" + "a".repeat(32), trace_id: "trc_" + "b".repeat(32), parent_event_id: null,
    execution_id: "task:abc", artifact_ids: ["art1_" + "c".repeat(64)],
    tenant_scope: "tenant-a", customer_scope: "sess-1", product: "voice", kind: "tool",
    operation: "tool.crm.sync", status: "succeeded", outcome_code: "receipt_confirmed",
    recovery: "not_applicable", occurred_at: "2026-12-11T10:00:00.000Z", evidence: "complete",
    attempt: null, provider: { provider: "ledger", receipt_id: "R-1", state: "confirmed" }, result_refs: ["R-1"],
  };
  const clean = mod.sanitizeExecutionEvent(valid);
  check("valid envelope accepted", clean && clean.schema_version === "glassbox.execution.v1" && clean.redactions.length === 0, JSON.stringify(clean));
  const dirty = mod.sanitizeExecutionEvent({ ...valid, reasoning: "SECRET_REASONING", system_prompt: "SECRET_PROMPT", arguments: { phone: "01012345678" }, phone: "01012345678", extra_field: "SECRET_EXTRA" });
  const dirtyJson = JSON.stringify(dirty);
  check("prohibited fields are labelled", dirty && ["private_reasoning", "system_prompt", "tool_arguments", "raw_pii", "unknown_fields"].every(x => dirty.redactions.includes(x)), JSON.stringify(dirty?.redactions));
  check("prohibited values never survive", dirty && !/SECRET_REASONING|SECRET_PROMPT|01012345678|SECRET_EXTRA/.test(dirtyJson), dirtyJson);
  check("invalid event id rejected", mod.sanitizeExecutionEvent({ ...valid, event_id: "not-an-id" }) === null);
  check("invalid tenant scope rejected", mod.sanitizeExecutionEvent({ ...valid, tenant_scope: "tenant b" }) === null);
  check("unknown status rejected", mod.sanitizeExecutionEvent({ ...valid, status: "done" }) === null);
  check("free-text operation rejected", mod.sanitizeExecutionEvent({ ...valid, operation: "call the customer now" }) === null);
  check("cross-contract links survive", clean && clean.execution_id === "task:abc" && clean.artifact_ids.length === 1, JSON.stringify(clean));
  check("malformed execution id rejected", mod.sanitizeExecutionEvent({ ...valid, execution_id: "not a workspace id" }) === null);
  check("malformed artifact id rejected", mod.sanitizeExecutionEvent({ ...valid, artifact_ids: ["art1_short"] }) === null);

  console.log("== tracing: third-party attribute boundary ==");
  const kept = trace.sanitizeTraceAttributes({
    "langfuse.session.id": "sess-1",
    "langfuse.trace.metadata.tenant_id": "tenant-a",
    "langfuse.trace.tags": ["voice"],
    "langfuse.observation.model.name": "@cf/google/gemma-4-26b-a4b-it",
    "langfuse.observation.prompt.version": 3,
    "langfuse.observation.usage_details": '{"input":10,"output":5,"total":15}',
    "langfuse.observation.input": '{"language":"ar"}',
    "langfuse.observation.output": '{"state":"GREETING","handoff":false}',
    "langfuse.observation.metadata.audio_bytes": 1234,
  });
  check("allowlisted trace metadata survives", Object.keys(kept).length === 9, JSON.stringify(kept));
  const dropped = trace.sanitizeTraceAttributes({
    "langfuse.observation.input": JSON.stringify({ prompt: "SECRET PROMPT" }),
    "langfuse.observation.metadata.tool_args": '{"phone":"01012345678"}',
    "langfuse.observation.metadata.note": "caller name is SECRET",
    "langfuse.observation.metadata.long": "x".repeat(200),
    "langfuse.custom.free": "SECRET",
    "langfuse.observation.usage_details": '{"input":"SECRET"}',
  });
  check("trace sanitizer drops prompts, args and free text", Object.keys(dropped).length === 0 && !JSON.stringify(dropped).includes("SECRET"), JSON.stringify(dropped));

  console.log("== authorization: session tenant only ==");
  const userA = { id: "ua", email: "a@example.test", role: "clinic_admin", tenantSlug: "tenant-a" };
  const userB = { id: "ub", email: "b@example.test", role: "clinic_admin", tenantSlug: "tenant-b" };
  const userC = { id: "uc", email: "c@example.test", role: "clinic_admin", tenantSlug: "tenant-c" };
  const evidenceA = await mod.executionEvidence({ DB }, userA, false, null, { limit: 100 });
  check("tenant A evidence is scoped to A", evidenceA && evidenceA.tenant_scope === "tenant-a" && evidenceA.events.every(e => e.tenant_scope === "tenant-a"));
  check("tenant A cannot select tenant B", await mod.executionEvidence({ DB }, userA, false, "tenant-b", { limit: 100 }) === null);
  check("employee role denied", await mod.executionEvidence({ DB }, { ...userA, role: "employee" }, false, null, {}) === null);
  const evidenceB = await mod.executionEvidence({ DB }, userB, false, null, { limit: 100 });
  check("tenant B sees no A events", evidenceB && evidenceB.events.every(e => e.tenant_scope === "tenant-b") && !evidenceB.events.some(e => e.trace_id === evidenceA.events[0]?.trace_id));
  check("suspended tenant denied", await mod.executionEvidence({ DB }, userC, false, null, {}) === null);
  check("admin role required for admin read", await mod.executionEvidence({ DB }, userA, true, "tenant-a", {}) === null);

  console.log("== status, receipt and recovery semantics ==");
  const events = evidenceA.events;
  const taskOk = events.find(e => e.operation === "task.execute.content" && e.status === "succeeded");
  check("published task with delivery is succeeded + accepted receipt", taskOk && taskOk.provider?.state === "accepted" && taskOk.result_refs.includes("POST-1") && taskOk.execution_id === "task:task-ok", JSON.stringify(taskOk));
  const unverified = events.find(e => e.operation === "task.execute.content" && e.outcome_code === "delivery_unverified");
  check("published task without delivery is unknown/manual review", unverified && unverified.status === "unknown" && unverified.recovery === "manual_review", JSON.stringify(unverified));
  const timeout = events.find(e => e.operation === "task.execute.build");
  check("timeout is failed and retryable", timeout && timeout.status === "failed" && timeout.recovery === "retryable", JSON.stringify(timeout));
  const blocked = events.find(e => e.operation === "task.execute.hiring-egypt");
  check("unconfigured executor is blocked/terminal", blocked && blocked.status === "blocked" && blocked.recovery === "terminal", JSON.stringify(blocked));
  const child = events.find(e => e.kind === "subagent" && e.operation.startsWith("subagent.execute."));
  check("child task is a subagent event with parent trace", child && child.operation === "subagent.execute.spec" && child.trace_id === taskOk?.trace_id && child.execution_id === "task:task-child", JSON.stringify(child));
  const queueDone = events.find(e => e.operation === "queue.background.end_session" && e.status === "succeeded");
  check("processed queue job is succeeded", !!queueDone);
  const queueRetry = events.find(e => e.operation === "queue.background.record_turn");
  check("queue retry is pending/retryable with attempt", queueRetry && queueRetry.status === "pending" && queueRetry.recovery === "retryable" && queueRetry.attempt === 3, JSON.stringify(queueRetry));
  const queueExhausted = events.find(e => e.operation === "queue.background.record_usage");
  check("exhausted queue job is failed/manual review", queueExhausted && queueExhausted.status === "failed" && queueExhausted.recovery === "manual_review", JSON.stringify(queueExhausted));
  const mismatch = events.find(e => e.operation === "tool.crm.sync" && e.execution_id === "owner_action:act-ok");
  check("confirmed action without a provider receipt is manual review", mismatch && mismatch.status === "uncertain" && mismatch.outcome_code === "receipt_mismatch" && mismatch.recovery === "manual_review" && mismatch.provider === null, JSON.stringify(mismatch));
  const expired = events.find(e => e.operation === "tool.crm.sync" && e.outcome_code === "approval_expired");
  check("expired approval is failed/retryable", expired && expired.status === "failed" && expired.recovery === "retryable", JSON.stringify(expired));

  console.log("== no secret material in the projection ==");
  const projected = JSON.stringify(evidenceA);
  check("briefs/results/actors are never projected", !/SECRET BRIEF|SECRET RESULT|SECRET SENDER/.test(projected), projected.slice(0, 400));
  check("raw payload columns are never projected", !/payload_enc|invoice_json|evaluation_json/.test(projected));

  console.log("== stable ids and source availability ==");
  const again = await mod.executionEvidence({ DB }, userA, false, null, { limit: 100 });
  check("event ids are stable across reads", JSON.stringify(again.events.map(e => e.event_id)) === JSON.stringify(evidenceA.events.map(e => e.event_id)));
  const flaky = { prepare(sql) { if (/voice_background_outbox/.test(sql)) throw new Error("no such table: voice_background_outbox"); return DB.prepare(sql); } };
  const partial = await mod.executionEvidence({ DB: flaky }, userA, false, null, { limit: 100 });
  check("unavailable queue source is reported, not zero", partial && partial.source_status.queue === "unavailable" && partial.source_status.task === "available");
  check("other sources still return when one is unavailable", partial && partial.events.some(e => e.kind === "task") && !partial.events.some(e => e.kind === "queue"));
  const filtered = await mod.executionEvidence({ DB }, userA, false, null, { kind: "queue", limit: 100 });
  check("kind filter returns queue only", filtered && filtered.events.length > 0 && filtered.events.every(e => e.kind === "queue"));
  const byTrace = await mod.executionEvidence({ DB }, userA, false, null, { id: taskOk.trace_id, limit: 100 });
  check("trace id filter returns the related events", byTrace && byTrace.events.length >= 2 && byTrace.events.every(e => e.trace_id === taskOk.trace_id));
  const byExecution = await mod.executionEvidence({ DB }, userA, false, null, { id: taskOk.execution_id, limit: 100 });
  check("execution id filter returns the workspace-linked events", byExecution && byExecution.events.length >= 1 && byExecution.events.every(e => e.execution_id === taskOk.execution_id));

  console.log("== Glass Box HTTP routing ==");
  const glass = await loadModule("src/lib/glassbox.ts", "glassbox");
  const http = await glass.glassboxApi(new Request("https://example.test/api/client/glassbox/executions"), { DB }, userA, false);
  const httpBody = await http.json();
  check("executions endpoint is tenant-scoped", http.status === 200 && httpBody.tenant_scope === "tenant-a");
  const override = await glass.glassboxApi(new Request("https://example.test/api/client/glassbox/executions?tenant=tenant-b"), { DB }, userA, false);
  check("HTTP tenant override rejected", override.status === 400);
  const adminDenied = await glass.glassboxApi(new Request("https://example.test/api/admin/glassbox/executions"), { DB }, userA, true);
  check("HTTP admin read requires super_admin", adminDenied.status === 403);
  const panel = await glass.glassboxApi(new Request("https://example.test/api/client/glassbox/executions/workspace"), { DB }, userA, false);
  const html = await panel.text();
  check("panel renders evidence without secret text", panel.status === 200 && html.includes("سجل التنفيذ") && !/SECRET BRIEF|SECRET SENDER|SECRET RESULT/.test(html));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
