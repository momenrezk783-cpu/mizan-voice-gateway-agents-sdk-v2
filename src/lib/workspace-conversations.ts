/**
 * Persistent Workspace conversations and reconnect-safe agent runs.
 *
 * One submitted message creates at most one run (unique idempotency key). A run
 * is claimed exactly once (compare-and-swap on state), executes the real Mizan
 * agent turn, and appends every stream event to D1 before it is visible to an
 * SSE client. A reconnect replays stored events from Last-Event-ID; it never
 * re-runs the agent and never duplicates a message.
 *
 * Cancellation is cooperative: the request is stored durably and the in-isolate
 * abort controller stops the stream. A run in another isolate stops at its next
 * checkpoint and is finalized as cancelled, keeping any partial text with an
 * explicit cancelled state.
 */
import type { SessionUser } from "./auth";
import type { CapabilityEnv, OwnerRole } from "./capabilities";
import type { SupportMessage } from "./support";
import { conversationMemoryBlock } from "./workspace-memory";

export interface WorkspaceEnv extends CapabilityEnv {
  DB: D1Database;
  AI?: Ai;
  PRIMARY_LLM?: string;
  FALLBACK_LLM?: string;
  VOICE_LLM_PROVIDER?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_BASE_URL?: string;
  LANGFUSE_PUBLIC_KEY?: string;
  LANGFUSE_SECRET_KEY?: string;
  LANGFUSE_BASE_URL?: string;
  LANGFUSE_MANAGED_PROMPTS?: string;
  ENVIRONMENT?: string;
}

export const WORKSPACE_LIMITS = {
  message: 8000,
  title: 120,
  page: 20,
  pageMax: 50,
  history: 40,
  runTimeoutMs: 45_000,
  streamTimeoutMs: 120_000,
} as const;

export class WorkspaceError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const CLIENT_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;
const CONVERSATION_ID = /^conv_[0-9a-f-]{36}$/u;
const MESSAGE_ID = /^msg_[0-9a-f-]{36}$/u;
const RUN_ID = /^run_[0-9a-f-]{36}$/u;
const AGENT = /^[a-z][a-z0-9_-]{0,40}$/u;

export const newConversationId = () => "conv_" + crypto.randomUUID();
export const newMessageId = () => "msg_" + crypto.randomUUID();
export const newRunId = () => "run_" + crypto.randomUUID();
export const isConversationId = (value: string) => CONVERSATION_ID.test(value);
export const isRunId = (value: string) => RUN_ID.test(value);

export type RunState = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export const TERMINAL_RUN_STATES: ReadonlySet<RunState> = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

export interface ConversationRow {
  id: string;
  tenant_slug: string;
  owner_user_id: string;
  title: string;
  agent: string;
  state: "active" | "archived";
  created_at: number;
  updated_at: number;
  last_message_at: number | null;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  tenant_slug: string;
  role: "user" | "assistant" | "system";
  body: string;
  state: "streaming" | "complete" | "cancelled" | "failed";
  client_message_id: string | null;
  run_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface RunRow {
  id: string;
  conversation_id: string;
  tenant_slug: string;
  user_id: string;
  state: RunState;
  idempotency_key: string;
  cancel_requested: number;
  error_code: string | null;
  started_at: number | null;
  heartbeat_at: number | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RunEventRow {
  run_id: string;
  seq: number;
  type: string;
  payload: string;
  created_at: number;
}

export interface ConversationView {
  id: string;
  title: string;
  agent: string;
  state: string;
  created_at: number;
  updated_at: number;
  last_message_at: number | null;
}

export interface MessageView {
  id: string;
  role: string;
  body: string;
  state: string;
  run_id: string | null;
  client_message_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface RunView {
  id: string;
  conversation_id: string;
  state: RunState;
  cancel_requested: boolean;
  error_code: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

const conversationView = (row: ConversationRow): ConversationView => ({
  id: row.id, title: row.title, agent: row.agent, state: row.state,
  created_at: row.created_at, updated_at: row.updated_at, last_message_at: row.last_message_at,
});
const messageView = (row: MessageRow): MessageView => ({
  id: row.id, role: row.role, body: row.body, state: row.state, run_id: row.run_id,
  client_message_id: row.client_message_id, created_at: row.created_at, updated_at: row.updated_at,
});
const runView = (row: RunRow): RunView => ({
  id: row.id, conversation_id: row.conversation_id, state: row.state,
  cancel_requested: row.cancel_requested === 1, error_code: row.error_code,
  created_at: row.created_at, updated_at: row.updated_at, finished_at: row.finished_at,
});

export function validateTitle(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  const title = typeof raw === "string" ? raw.trim() : "";
  if (title.length > WORKSPACE_LIMITS.title) throw new WorkspaceError("Title is too long", 400);
  return title;
}

export function validateAgent(raw: unknown): string {
  if (raw === undefined || raw === null) return "mizan";
  const agent = typeof raw === "string" ? raw.trim() : "";
  if (!AGENT.test(agent)) throw new WorkspaceError("Invalid agent", 400);
  return agent;
}

export function validateClientMessageId(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!CLIENT_ID.test(value)) throw new WorkspaceError("A valid client_message_id is required", 400);
  return value;
}

export function validateMessageBody(raw: unknown): string {
  const body = typeof raw === "string" ? raw.trim() : "";
  if (!body) throw new WorkspaceError("Message is empty", 400);
  if (body.length > WORKSPACE_LIMITS.message) throw new WorkspaceError("Message is too long", 400);
  return body;
}

function readBefore(raw: string | null | undefined, idTest: (value: string) => boolean): { ts: number; id: string } | null {
  if (!raw) return null;
  const separator = raw.indexOf(".");
  const ts = Number(raw.slice(0, separator));
  const id = raw.slice(separator + 1);
  if (separator < 1 || !Number.isSafeInteger(ts) || ts < 0 || !idTest(id)) throw new WorkspaceError("Invalid cursor", 400);
  return { ts, id };
}

function readLimit(raw: number | undefined): number {
  if (raw === undefined) return WORKSPACE_LIMITS.page;
  if (!Number.isInteger(raw) || raw < 1 || raw > WORKSPACE_LIMITS.pageMax) throw new WorkspaceError("Invalid limit", 400);
  return raw;
}

async function ownedConversation(db: D1Database, user: SessionUser, id: string): Promise<ConversationRow> {
  if (!isConversationId(id)) throw new WorkspaceError("Invalid conversation id", 400);
  const row = await db.prepare(`SELECT id,tenant_slug,owner_user_id,title,agent,state,created_at,updated_at,last_message_at
    FROM workspace_conversations WHERE id = ? AND tenant_slug = ? AND owner_user_id = ?`)
    .bind(id, user.tenantSlug, user.id).first<ConversationRow>();
  if (!row) throw new WorkspaceError("Conversation not found", 404);
  return row;
}

export async function createConversation(db: D1Database, user: SessionUser, input: { title?: unknown; agent?: unknown }) {
  const id = newConversationId();
  const title = validateTitle(input.title);
  const agent = validateAgent(input.agent);
  await db.prepare(`INSERT INTO workspace_conversations (id,tenant_slug,owner_user_id,title,agent)
    VALUES (?,?,?,?,?)`).bind(id, user.tenantSlug, user.id, title, agent).run();
  return conversationView(await ownedConversation(db, user, id));
}

export async function listConversations(db: D1Database, user: SessionUser, query: { before?: string | null; limit?: number; q?: string | null }) {
  const limit = readLimit(query.limit);
  const before = readBefore(query.before, (id) => CONVERSATION_ID.test(id));
  const search = typeof query.q === "string" ? query.q.trim().slice(0, 80) : "";
  const clauses = ["c.tenant_slug = ?", "c.owner_user_id = ?"];
  const args: (string | number)[] = [user.tenantSlug, user.id];
  if (search) {
    const like = "%" + search.replace(/[\\%_]/gu, (character) => "\\" + character) + "%";
    clauses.push(`(c.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM workspace_messages m WHERE m.conversation_id = c.id AND m.tenant_slug = c.tenant_slug AND m.body LIKE ? ESCAPE '\\'))`);
    args.push(like, like);
  }
  if (before) {
    clauses.push("(c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))");
    args.push(before.ts, before.ts, before.id);
  }
  const rows = await db.prepare(`SELECT c.id,c.tenant_slug,c.owner_user_id,c.title,c.agent,c.state,c.created_at,c.updated_at,c.last_message_at
    FROM workspace_conversations c WHERE ${clauses.join(" AND ")}
    ORDER BY c.updated_at DESC, c.id DESC LIMIT ?`).bind(...args, limit + 1).all<ConversationRow>();
  const page = rows.results.slice(0, limit);
  const last = page.at(-1);
  return { conversations: page.map(conversationView), next_before: rows.results.length > limit && last ? `${last.updated_at}.${last.id}` : null };
}

export async function getConversation(db: D1Database, user: SessionUser, id: string) {
  return conversationView(await ownedConversation(db, user, id));
}

export async function updateConversation(db: D1Database, user: SessionUser, id: string, patch: { title?: unknown; state?: unknown }) {
  await ownedConversation(db, user, id);
  const fields: string[] = [];
  const args: (string | number)[] = [];
  if (patch.title !== undefined) { fields.push("title = ?"); args.push(validateTitle(patch.title)); }
  if (patch.state !== undefined) {
    if (patch.state !== "active" && patch.state !== "archived") throw new WorkspaceError("Invalid state", 400);
    fields.push("state = ?"); args.push(patch.state);
  }
  if (!fields.length) throw new WorkspaceError("Nothing to update", 400);
  await db.prepare(`UPDATE workspace_conversations SET ${fields.join(", ")}, updated_at = unixepoch()
    WHERE id = ? AND tenant_slug = ? AND owner_user_id = ?`).bind(...args, id, user.tenantSlug, user.id).run();
  return getConversation(db, user, id);
}

export async function listMessages(db: D1Database, user: SessionUser, conversationId: string, query: { before?: string | null; limit?: number }) {
  await ownedConversation(db, user, conversationId);
  const limit = readLimit(query.limit);
  const before = readBefore(query.before, (id) => MESSAGE_ID.test(id));
  const keyset = before ? " AND (created_at < ? OR (created_at = ? AND id < ?))" : "";
  const args: (string | number)[] = [conversationId, user.tenantSlug, ...(before ? [before.ts, before.ts, before.id] : [])];
  const rows = await db.prepare(`SELECT id,conversation_id,tenant_slug,role,body,state,client_message_id,run_id,created_at,updated_at
    FROM workspace_messages WHERE conversation_id = ? AND tenant_slug = ?${keyset}
    ORDER BY created_at DESC, id DESC LIMIT ?`).bind(...args, limit + 1).all<MessageRow>();
  const page = rows.results.slice(0, limit).reverse();
  const oldest = page[0];
  return { messages: page.map(messageView), next_before: rows.results.length > limit && oldest ? `${oldest.created_at}.${oldest.id}` : null };
}

export interface SubmitResult { message: MessageView; run: RunView; duplicate: boolean }

/**
 * Idempotent submission. The unique (conversation, client_message_id) index and
 * the unique run idempotency key make a retried POST return the first result.
 */
export async function submitMessage(db: D1Database, user: SessionUser, conversationId: string, input: { body?: unknown; clientMessageId?: unknown }): Promise<SubmitResult> {
  const conversation = await ownedConversation(db, user, conversationId);
  if (conversation.state === "archived") throw new WorkspaceError("Conversation is archived", 409);
  const body = validateMessageBody(input.body);
  const clientId = validateClientMessageId(input.clientMessageId);
  const messageId = newMessageId();
  const inserted = await db.prepare(`INSERT OR IGNORE INTO workspace_messages
    (id,conversation_id,tenant_slug,role,body,state,client_message_id) VALUES (?,?,?,'user',?,'complete',?)`)
    .bind(messageId, conversationId, user.tenantSlug, body, clientId).run();
  const message = await db.prepare(`SELECT id,conversation_id,tenant_slug,role,body,state,client_message_id,run_id,created_at,updated_at
    FROM workspace_messages WHERE conversation_id = ? AND client_message_id = ?`)
    .bind(conversationId, clientId).first<MessageRow>();
  if (!message) throw new WorkspaceError("Message was not stored", 503);
  const runId = newRunId();
  await db.prepare(`INSERT OR IGNORE INTO workspace_runs (id,conversation_id,tenant_slug,user_id,idempotency_key)
    VALUES (?,?,?,?,?)`).bind(runId, conversationId, user.tenantSlug, user.id, clientId).run();
  const run = await db.prepare(`SELECT id,conversation_id,tenant_slug,user_id,state,idempotency_key,cancel_requested,error_code,
    started_at,heartbeat_at,finished_at,created_at,updated_at FROM workspace_runs WHERE conversation_id = ? AND idempotency_key = ?`)
    .bind(conversationId, clientId).first<RunRow>();
  if (!run) throw new WorkspaceError("Run was not stored", 503);
  if (!message.run_id) {
    await db.prepare(`UPDATE workspace_messages SET run_id = ? WHERE id = ? AND run_id IS NULL`).bind(run.id, message.id).run();
    message.run_id = run.id;
  }
  await db.prepare(`UPDATE workspace_conversations SET updated_at = unixepoch(), last_message_at = unixepoch() WHERE id = ?`).bind(conversationId).run();
  return { message: messageView(message), run: runView(run), duplicate: inserted.meta.changes !== 1 };
}

async function ownedRun(db: D1Database, user: SessionUser, runId: string): Promise<RunRow> {
  if (!isRunId(runId)) throw new WorkspaceError("Invalid run id", 400);
  const row = await db.prepare(`SELECT id,conversation_id,tenant_slug,user_id,state,idempotency_key,cancel_requested,error_code,
    started_at,heartbeat_at,finished_at,created_at,updated_at FROM workspace_runs
    WHERE id = ? AND tenant_slug = ? AND user_id = ?`).bind(runId, user.tenantSlug, user.id).first<RunRow>();
  if (!row) throw new WorkspaceError("Run not found", 404);
  return row;
}

export async function getRun(db: D1Database, user: SessionUser, runId: string) {
  return runView(await ownedRun(db, user, runId));
}

const activeRuns = new Map<string, AbortController>();

export function abortActiveRun(runId: string): boolean {
  const controller = activeRuns.get(runId);
  if (!controller) return false;
  controller.abort("cancelled");
  return true;
}

export async function cancelRun(db: D1Database, user: SessionUser, runId: string) {
  const run = await ownedRun(db, user, runId);
  if (TERMINAL_RUN_STATES.has(run.state)) return runView(run);
  if (run.state === "queued") {
    await db.prepare(`UPDATE workspace_runs SET state = 'cancelled', cancel_requested = 1, finished_at = unixepoch(), updated_at = unixepoch()
      WHERE id = ? AND state = 'queued'`).bind(runId).run();
  } else {
    await db.prepare(`UPDATE workspace_runs SET cancel_requested = 1, updated_at = unixepoch() WHERE id = ?`).bind(runId).run();
    abortActiveRun(runId);
  }
  return getRun(db, user, runId);
}

export async function readRunEvents(db: D1Database, runId: string, afterSeq: number, limit = 200): Promise<RunEventRow[]> {
  const rows = await db.prepare(`SELECT run_id,seq,type,payload,created_at FROM workspace_run_events
    WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?`).bind(runId, afterSeq, limit).all<RunEventRow>();
  return rows.results;
}

export function formatSseEvent(event: { seq: number; type: string; payload: string }): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${event.payload || "{}"}\n\n`;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/**
 * Tail persisted run events. Nothing is generated here: the stream only reads
 * what the executor already stored, so a reconnect can never duplicate work.
 */
export function runEventStream(db: D1Database, runId: string, afterSeq: number, signal?: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const deadline = Date.now() + WORKSPACE_LIMITS.streamTimeoutMs;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => controller.enqueue(encoder.encode(text));
      let cursor = afterSeq;
      let ticks = 0;
      let lastType = "";
      try {
        send(": connected\n\n");
        for (;;) {
          if (signal?.aborted) break;
          const events = await readRunEvents(db, runId, cursor);
          for (const event of events) {
            send(formatSseEvent(event));
            cursor = event.seq;
            lastType = event.type;
          }
          const run = await db.prepare("SELECT state FROM workspace_runs WHERE id = ?").bind(runId).first<{ state: RunState }>();
          if (!run) break;
          if (TERMINAL_RUN_STATES.has(run.state)) {
            if (!["run.completed", "run.failed", "run.cancelled"].includes(lastType)) {
              send(formatSseEvent({ seq: cursor, type: "run.state", payload: JSON.stringify({ state: run.state }) }));
            }
            break;
          }
          if (Date.now() > deadline) {
            send(formatSseEvent({ seq: cursor, type: "stream.timeout", payload: JSON.stringify({ state: run.state }) }));
            break;
          }
          if (++ticks % 40 === 0) send(": keepalive\n\n");
          await sleep(300, signal);
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

export const sseHeaders = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-store",
  "Connection": "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

// --- Real agent executor ----------------------------------------------------

const SUMMARY_KEYS = new Set(["id", "state", "status", "service", "stage", "verified", "external_execution", "session_id", "success", "ok", "error", "external_id", "receipt_id", "delivery_id", "action_id", "task_id"]);
const SUMMARY_STRING = 80;

/** Evidence-safe tool output: whitelisted scalar fields only, never free text or inputs. */
export function safeToolEvidence(value: unknown, depth = 0): Record<string, string | number | boolean> {
  if (!value || typeof value !== "object" || depth > 2) return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(out).length >= 6) break;
    if (!SUMMARY_KEYS.has(key)) continue;
    if (typeof raw === "string") out[key] = raw.slice(0, SUMMARY_STRING);
    else if (typeof raw === "number" || typeof raw === "boolean") out[key] = raw;
  }
  for (const nested of ["receipt", "proposal", "task", "action"]) {
    const child = (value as Record<string, unknown>)[nested];
    if (child && typeof child === "object") Object.assign(out, safeToolEvidence(child, depth + 1));
  }
  return out;
}

export function ownerRole(role: string): OwnerRole {
  return role === "super_admin" ? "platform_owner" : role === "clinic_admin" || role === "tenant_admin" ? "tenant_admin" : role === "employee" ? "employee" : "public_customer";
}

async function nextSeq(db: D1Database, runId: string): Promise<number> {
  const row = await db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM workspace_run_events WHERE run_id = ?").bind(runId).first<{ seq: number }>();
  return row?.seq ?? 0;
}

async function finalizeRun(env: WorkspaceEnv, runId: string, state: RunState, errorCode: string | null = null) {
  await env.DB.prepare(`UPDATE workspace_runs SET state = ?, error_code = ?, finished_at = unixepoch(), updated_at = unixepoch()
    WHERE id = ?`).bind(state, errorCode, runId).run();
}

/**
 * A run whose executor died (isolate evicted, deploy, crash) never reaches
 * finalizeRun, so it stays 'running' and the owner can neither send nor act
 * again. Mark it interrupted once it stops heartbeating. The executor's
 * queued->running compare-and-swap keeps a late executor from reviving it.
 */
export async function reapStaleRuns(db: D1Database, staleAfterSeconds = Math.ceil(WORKSPACE_LIMITS.runTimeoutMs / 1000) + 120): Promise<number> {
  const cutoff = Math.floor(Date.now() / 1000) - staleAfterSeconds;
  const result = await db.prepare(`UPDATE workspace_runs
    SET state = 'interrupted', error_code = 'executor_lost', finished_at = unixepoch(), updated_at = unixepoch()
    WHERE state = 'running' AND COALESCE(heartbeat_at, started_at, updated_at) < ?`).bind(cutoff).run();
  return result.meta.changes ?? 0;
}

async function loadHistory(db: D1Database, conversationId: string): Promise<SupportMessage[]> {
  const rows = await db.prepare(`SELECT id,role,body,created_at FROM workspace_messages
    WHERE conversation_id = ? AND state IN ('complete','cancelled','failed') AND body <> ''
    ORDER BY created_at DESC, id DESC LIMIT ?`).bind(conversationId, WORKSPACE_LIMITS.history).all<{ id: string; role: string; body: string; created_at: number }>();
  return rows.results.reverse().map(row => ({
    id: row.id,
    role: row.role === "user" ? "tenant" as const : "mizan" as const,
    body: row.body,
    createdAt: row.created_at,
  }));
}

/**
 * Execute a run exactly once. Safe to call twice: the second call loses the
 * queued -> running claim and returns without side effects.
 */
export async function executeRun(env: WorkspaceEnv, runId: string, outerSignal?: AbortSignal): Promise<void> {
  const claimed = await env.DB.prepare(`UPDATE workspace_runs SET state = 'running', started_at = unixepoch(),
    heartbeat_at = unixepoch(), updated_at = unixepoch() WHERE id = ? AND state = 'queued'`).bind(runId).run();
  if (claimed.meta.changes !== 1) return;
  const run = await env.DB.prepare(`SELECT id,conversation_id,tenant_slug,user_id,state,idempotency_key,cancel_requested,error_code,
    started_at,heartbeat_at,finished_at,created_at,updated_at FROM workspace_runs WHERE id = ?`).bind(runId).first<RunRow>();
  if (!run) return;
  const conversation = await env.DB.prepare(`SELECT id,tenant_slug,owner_user_id,title,agent,state,created_at,updated_at,last_message_at
    FROM workspace_conversations WHERE id = ? AND tenant_slug = ?`).bind(run.conversation_id, run.tenant_slug).first<ConversationRow>();
  if (!conversation) {
    await finalizeRun(env, runId, "failed", "conversation_missing");
    return;
  }
  const controller = new AbortController();
  activeRuns.set(runId, controller);
  const onOuterAbort = () => controller.abort("client_aborted");
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  const timeout = setTimeout(() => controller.abort("run_timeout"), WORKSPACE_LIMITS.runTimeoutMs);
  let seq = await nextSeq(env.DB, runId);
  let assistantId: string | null = null;
  const emit = async (type: string, payload: Record<string, unknown>) => {
    seq += 1;
    await env.DB.prepare(`INSERT OR IGNORE INTO workspace_run_events (run_id,seq,tenant_slug,type,payload) VALUES (?,?,?,?,?)`)
      .bind(runId, seq, run.tenant_slug, type, JSON.stringify(payload)).run();
  };
  try {
    if (run.cancel_requested) {
      await emit("run.cancelled", { run_id: runId, reason: "requested_before_start" });
      await finalizeRun(env, runId, "cancelled");
      return;
    }
    await emit("run.started", { run_id: runId, conversation_id: conversation.id });
    const member = await env.DB.prepare(`SELECT u.id,u.email,u.role,u.tenant_slug FROM portal_users u
      JOIN tenants t ON t.slug = u.tenant_slug WHERE u.id = ? AND u.tenant_slug = ? AND t.status <> 'suspended'`)
      .bind(run.user_id, run.tenant_slug).first<{ id: string; email: string; role: string; tenant_slug: string }>();
    if (!member) {
      await emit("run.failed", { run_id: runId, code: "member_unavailable" });
      await finalizeRun(env, runId, "failed", "member_unavailable");
      return;
    }
    const sessionUser: SessionUser = { id: member.id, email: member.email, role: member.role as SessionUser["role"], tenantSlug: member.tenant_slug };
    const role = ownerRole(member.role);
    const actor = { channel: "dashboard", sender: member.id, role, conversationId: conversation.id };
    const memoryBlock = await conversationMemoryBlock(env.DB, sessionUser, role, conversation.id).catch(() => "");
    const history = await loadHistory(env.DB, conversation.id);
    if (!history.length) {
      await emit("run.failed", { run_id: runId, code: "empty_history" });
      await finalizeRun(env, runId, "failed", "empty_history");
      return;
    }
    // Loaded on demand: the workspace API and its tests stay light, while the
    // Worker bundle still contains the real agent runtime.
    const [{ streamText, stepCountIs }, { createLlmModel }, { prepareSupportTurn }, { workspaceAgentAvailability }] = await Promise.all([
      import("ai"), import("./llm-model"), import("./support"), import("./workspace-catalog"),
    ]);
    const availability = await workspaceAgentAvailability(env, sessionUser, role, conversation.agent);
    if (availability.status !== "available") {
      await emit("run.failed", { run_id: runId, code: "agent_unavailable", reason: availability.reason });
      await finalizeRun(env, runId, "failed", "agent_unavailable");
      return;
    }
    const turn = await prepareSupportTurn(env, run.tenant_slug, history, actor, { memoryBlock, agent: conversation.agent });
    if (turn.unavailable) {
      await emit("run.failed", { run_id: runId, code: "account_unavailable" });
      await finalizeRun(env, runId, "failed", "account_unavailable");
      return;
    }
    assistantId = newMessageId();
    await env.DB.prepare(`INSERT INTO workspace_messages (id,conversation_id,tenant_slug,role,body,state,run_id)
      VALUES (?,?,?,'assistant','','streaming',?)`).bind(assistantId, conversation.id, run.tenant_slug, runId).run();
    await emit("message.started", { message_id: assistantId });

    const result = streamText({
      model: createLlmModel(env),
      system: turn.system,
      messages: turn.messages,
      tools: turn.tools.tools,
      stopWhen: stepCountIs(4),
      maxRetries: 0,
      abortSignal: controller.signal,
    });

    let text = "";
    let parts = 0;
    let finishReason: string | null = null;
    for await (const part of result.fullStream) {
      if (controller.signal.aborted) break;
      if (part.type === "text-delta") {
        text += part.text;
        await env.DB.prepare(`UPDATE workspace_messages SET body = ?, updated_at = unixepoch() WHERE id = ?`).bind(text, assistantId).run();
        await emit("message.delta", { message_id: assistantId, text: part.text });
      } else if (part.type === "finish") {
        finishReason = part.finishReason ?? null;
      } else if (part.type === "tool-call") {
        await emit("tool.started", { tool: part.toolName, tool_call_id: part.toolCallId });
      } else if (part.type === "tool-result") {
        await emit("tool.completed", { tool: part.toolName, tool_call_id: part.toolCallId, evidence: safeToolEvidence(part.output) });
      } else if (part.type === "tool-error") {
        await emit("tool.failed", { tool: part.toolName, tool_call_id: part.toolCallId, reason: "tool_error" });
      } else if (part.type === "error") {
        throw part.error instanceof Error ? part.error : new Error("generation_failed");
      }
      if (++parts % 8 === 0) {
        const current = await env.DB.prepare("SELECT cancel_requested FROM workspace_runs WHERE id = ?").bind(runId).first<{ cancel_requested: number }>();
        if (current?.cancel_requested) controller.abort("cancelled");
        await env.DB.prepare("UPDATE workspace_runs SET heartbeat_at = unixepoch() WHERE id = ?").bind(runId).run();
      }
    }

    if (finishReason === "length") {
      await env.DB.prepare("UPDATE workspace_messages SET state = 'failed', updated_at = unixepoch() WHERE id = ?").bind(assistantId).run();
      await emit("run.failed", { run_id: runId, code: "output_truncated", message_id: assistantId });
      await finalizeRun(env, runId, "failed", "output_truncated");
      return;
    }
    const tools = turn.tools;
    if (tools.taskProposal) await emit("task.proposed", { ...tools.taskProposal });
    if (tools.outboundProposal) await emit("outbound.proposed", { id: tools.outboundProposal.id ?? null, channel: "outbound" });
    if (tools.messengerProposal) await emit("messenger.proposed", { id: tools.messengerProposal.id });
    for (const task of tools.taskObservations.values()) await emit("task.observed", { task_id: task.id, state: task.state });
    for (const skill of tools.reportObservations.keys()) await emit("report.ready", { skill });
    if (tools.approvalNotices.size) await emit("approval.requested", { count: tools.approvalNotices.size });

    const current = await env.DB.prepare("SELECT cancel_requested FROM workspace_runs WHERE id = ?").bind(runId).first<{ cancel_requested: number }>();
    if (controller.signal.aborted) {
      const reason = String(controller.signal.reason ?? "cancelled");
      const cancelledByUser = current?.cancel_requested === 1 || reason === "cancelled";
      await env.DB.prepare("UPDATE workspace_messages SET state = ?, updated_at = unixepoch() WHERE id = ?")
        .bind(cancelledByUser ? "cancelled" : "failed", assistantId).run();
      if (cancelledByUser) {
        await emit("run.cancelled", { run_id: runId, message_id: assistantId });
        await finalizeRun(env, runId, "cancelled");
      } else {
        await emit("run.failed", { run_id: runId, code: reason === "run_timeout" ? "run_timeout" : "interrupted", message_id: assistantId });
        await finalizeRun(env, runId, "failed", reason === "run_timeout" ? "run_timeout" : "interrupted");
      }
      return;
    }
    if (!text.trim() && !tools.taskProposal && !tools.outboundProposal && !tools.messengerProposal &&
        !tools.reportObservations.size && !tools.taskObservations.size) {
      await env.DB.prepare("UPDATE workspace_messages SET state = 'failed', updated_at = unixepoch() WHERE id = ?").bind(assistantId).run();
      await emit("run.failed", { run_id: runId, code: "empty_result" });
      await finalizeRun(env, runId, "failed", "empty_result");
      return;
    }
    await env.DB.prepare("UPDATE workspace_messages SET state = 'complete', updated_at = unixepoch() WHERE id = ?").bind(assistantId).run();
    await emit("run.completed", { run_id: runId, message_id: assistantId });
    await finalizeRun(env, runId, "succeeded");
  } catch (error) {
    let cancelledByUser = false;
    try {
      const row = await env.DB.prepare("SELECT cancel_requested FROM workspace_runs WHERE id = ?").bind(runId).first<{ cancel_requested: number }>();
      cancelledByUser = row?.cancel_requested === 1;
    } catch { /* Keep the conservative failed classification. */ }
    const code = cancelledByUser ? "cancelled"
      : error instanceof Error && /timeout|abort/iu.test(error.name + " " + error.message) ? "run_timeout" : "generation_failed";
    try {
      if (assistantId) await env.DB.prepare("UPDATE workspace_messages SET state = ?, updated_at = unixepoch() WHERE id = ?")
        .bind(cancelledByUser ? "cancelled" : "failed", assistantId).run();
      if (cancelledByUser) {
        await emit("run.cancelled", { run_id: runId, message_id: assistantId });
        await finalizeRun(env, runId, "cancelled");
      } else {
        await emit("run.failed", { run_id: runId, code });
        await finalizeRun(env, runId, "failed", code);
      }
    } catch { /* The run stays non-terminal and is recoverable by inspection. */ }
    if (!cancelledByUser) console.warn("workspace_run_failed", { runId, code });
  } finally {
    clearTimeout(timeout);
    outerSignal?.removeEventListener("abort", onOuterAbort);
    activeRuns.delete(runId);
  }
}
