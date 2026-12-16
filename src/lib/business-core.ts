/**
 * Native Mizan business management layer.
 *
 * One coherent ledger on top of the existing D1 records — not a second CRM:
 *   - `client_queries`        : service requests / callbacks / tickets (voice + chat)
 *   - `crm_contacts_secure`   : encrypted customer contact (name/phone/email)
 *   - `quote_requests`        : public website quotation intake
 *   - `call_sessions`/`call_turns`: communication history (kept separate)
 *   - `business_customers`    : organized customer profile index (migration 025)
 *   - `business_opportunities`: sales pipeline stages (migration 025)
 *   - `business_tasks`        : team follow-ups (migration 025)
 *   - `business_documents`    : document/report index (migration 025)
 *
 * Rules:
 *   - Tenant isolation is enforced in every query (tenant_slug / tenant_id).
 *   - No raw phone numbers are stored in the new tables; customers link via
 *     the same opaque `phone_key` used by `crm_contacts_secure`.
 *   - Pre-migration (025 not yet applied) every write is a verified no-op:
 *     callers learn `available:false` instead of a false success, and the
 *     authoritative request write (client_queries) is unaffected.
 *   - A mutation returns ok only after its row is re-read from D1.
 *   - Zoho stays a supporting sync: local records are authoritative and fully
 *     functional when Zoho is unavailable/pending.
 */
import { contactLookupKey, readSecureContact } from "./secure-crm";
import { redactPII } from "./crypto";

export const OPPORTUNITY_STAGES = ["new", "qualified", "quotation", "negotiation", "won", "lost", "on_hold"] as const;
export const TASK_STATUSES = ["open", "in_progress", "done", "cancelled"] as const;
export const REQUEST_KINDS = ["request", "callback", "ticket", "business_request", "quotation", "appointment"] as const;

export type BusinessEnv = { DB: D1Database; CONTACT_ENC_KEY?: string };

const ID_RE = /^[a-zA-Z0-9_-]{1,96}$/;
// Migration 025 may be partially or wholly absent; any missing business_
// table or column means "native layer unavailable", never a crashed request.
// Covers both D1 ("no such column: …") and SQLite ("has no column named …").
const noTable = (e: unknown) => /no such (?:table|column|index)/i.test(String(e)) || /has no column named/i.test(String(e));

async function phoneKey(env: BusinessEnv, tenantSlug: string, phone: string): Promise<string | null> {
  // Only a normalized Egyptian mobile may link records; an unnormalized number
  // would silently create a second identity for the same customer.
  if (!/^01[0125]\d{8}$/u.test(phone)) return null;
  if (!env.CONTACT_ENC_KEY) return null;
  try { return await contactLookupKey(env.CONTACT_ENC_KEY, tenantSlug, phone); } catch { return null; }
}

/** Ensure the native customer profile row exists for a known customer. */
export async function ensureBusinessCustomer(
  env: BusinessEnv, tenantSlug: string, phone: string, opts: { name?: string | null; organization?: string | null; source?: string } = {},
): Promise<{ available: boolean; phone_key: string | null }> {
  const key = await phoneKey(env, tenantSlug, phone);
  if (!key) return { available: false, phone_key: null };
  try {
    await env.DB.prepare(`INSERT INTO business_customers (tenant_slug,phone_key,organization,source)
      VALUES (?,?,?,?)
      ON CONFLICT(tenant_slug,phone_key) DO UPDATE SET
        last_seen_at=unixepoch(), updated_at=unixepoch(),
        organization=COALESCE(excluded.organization,business_customers.organization)`)
      .bind(tenantSlug, key, opts.organization ? opts.organization.slice(0, 120) : null, (opts.source ?? "voice").slice(0, 32))
      .run();
    return { available: true, phone_key: key };
  } catch (e) {
    if (noTable(e)) return { available: false, phone_key: key };
    throw e;
  }
}

/** Customer profile: secure CRM contact (decrypted server-side) + business timeline. */
export async function getCustomerProfile(env: BusinessEnv, tenantSlug: string, phone: string) {
  if (!env.CONTACT_ENC_KEY) throw new Error("contact_key_required");
  const key = await phoneKey(env, tenantSlug, phone);
  if (!key) throw new Error("invalid_phone");
  const contact = await readSecureContact(env.DB, tenantSlug, phone, env.CONTACT_ENC_KEY);
  const [requests, opportunities, tasks, documents, calls] = await Promise.allSettled([
    env.DB.prepare(`SELECT id,kind,subject,message,status,created_at,updated_at FROM client_queries
      WHERE tenant_id=? AND phone_key=? ORDER BY created_at DESC LIMIT 50`).bind(tenantSlug, key).all(),
    env.DB.prepare(`SELECT id,title,stage,value_egp,status,created_at,updated_at FROM business_opportunities
      WHERE tenant_slug=? AND phone_key=? ORDER BY created_at DESC LIMIT 50`).bind(tenantSlug, key).all(),
    env.DB.prepare(`SELECT id,title,status,due_at,assignee,created_at FROM business_tasks
      WHERE tenant_slug=? AND phone_key=? ORDER BY due_at IS NULL, due_at ASC LIMIT 50`).bind(tenantSlug, key).all(),
    env.DB.prepare(`SELECT id,kind,title,reference,created_at FROM business_documents
      WHERE tenant_slug=? AND phone_key=? ORDER BY created_at DESC LIMIT 50`).bind(tenantSlug, key).all(),
    env.DB.prepare(`SELECT id,call_status,intent_id,intent_resolved,booking_confirmed,started_at,ended_at
      FROM call_sessions WHERE tenant_slug=? AND id IN (
        SELECT DISTINCT session_id FROM client_queries WHERE tenant_id=? AND phone_key=? AND session_id IS NOT NULL)
      ORDER BY started_at DESC LIMIT 50`).bind(tenantSlug, tenantSlug, key).all(),
  ]);
  const rows = (r: PromiseSettledResult<{ results: unknown[] }>) => (r.status === "fulfilled" ? r.value.results : []);
  return {
    available: true,
    customer: contact ? {
      name: contact.name, total_calls: contact.total_calls, last_call_at: contact.last_call_at,
      last_summary: contact.last_call_summary ? redactPII(contact.last_call_summary) : null,
    } : null,
    requests: rows(requests), opportunities: rows(opportunities), tasks: rows(tasks),
    documents: rows(documents), related_calls: rows(calls),
  };
}

/** Register a native service request (same ledger the dashboard already reads). */
/**
 * Deterministic id for one logical record. A retried submission with the same
 * key returns the first record instead of creating a second one. The tenant is
 * part of the hash, so the same client key under another tenant is a different
 * record; every re-read is tenant-scoped as well.
 */
async function derivedId(prefix: string, domain: string, tenantSlug: string, idempotencyKey: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([domain, tenantSlug, idempotencyKey])));
  return prefix + Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 40);
}
export async function inquiryId(tenantSlug: string, idempotencyKey: string): Promise<string> {
  return derivedId("req-", "inquiry-v1", tenantSlug, idempotencyKey);
}
/** A supplied key must be a bounded non-empty string; absence means "no deduplication requested". */
function validIdempotencyKey(key: unknown): key is string {
  return typeof key === "string" && key.length >= 1 && key.length <= 4096;
}

export async function registerBusinessRequest(
  env: BusinessEnv, tenantSlug: string,
  input: { phone?: string; subject: string; message?: string; kind?: string; sessionId?: string; idempotencyKey?: string },
): Promise<{ ok: boolean; id?: string; detail: string; replayed?: boolean; conflict?: boolean }> {
  const subject = redactPII(String(input.subject ?? "").trim().slice(0, 200));
  if (subject.length < 2) return { ok: false, detail: "Request subject is required." };
  if (input.idempotencyKey !== undefined && !validIdempotencyKey(input.idempotencyKey)) return { ok: false, detail: "Invalid idempotency key." };
  const kind = REQUEST_KINDS.includes(input.kind as never) ? input.kind! : "request";
  const id = input.idempotencyKey ? await inquiryId(tenantSlug, input.idempotencyKey) : crypto.randomUUID();
  const now = new Date().toISOString();
  const key = input.phone ? await phoneKey(env, tenantSlug, input.phone) : null;
  let inserted = 0;
  try {
    // phone_key/session_id/kind columns arrive with migration 025; fall back to
    // the base client_queries shape so the request is never lost pre-migration.
    const withLink = env.DB.prepare(`INSERT OR IGNORE INTO client_queries
      (id,client_name,client_email,subject,message,status,created_at,updated_at,tenant_id,client_phone,phone_key,session_id,kind)
      VALUES (?,?,NULL,?,?, 'open', ?,?, ?,?, ?,?, ?)`).bind(id, "مسجل عبر Mizan Core", subject,
        redactPII(String(input.message ?? subject).slice(0, 2000)), now, now, tenantSlug, "[مشفر في سجل العميل]", key, input.sessionId ?? null, kind);
    inserted = (await withLink.run()).meta?.changes ?? 0;
  } catch (e) {
    if (!noTable(e)) throw e;
    inserted = (await env.DB.prepare(`INSERT OR IGNORE INTO client_queries
      (id,client_name,client_email,subject,message,status,created_at,updated_at,tenant_id,client_phone)
      VALUES (?,?,NULL,?,?, 'open', ?,?, ?,?)`).bind(id, "مسجل عبر Mizan Core", subject,
        redactPII(String(input.message ?? subject).slice(0, 2000)), now, now, tenantSlug, "[مشفر في سجل العميل]").run()).meta?.changes ?? 0;
  }
  const saved = await env.DB.prepare(`SELECT id,status,subject FROM client_queries WHERE id=? AND tenant_id=?`).bind(id, tenantSlug).first<{ id: string; status: string; subject: string }>();
  if (!saved) return { ok: false, detail: "Request could not be durably recorded." };
  // Same key, different request: never silently attach to the first record.
  if (input.idempotencyKey && saved.subject !== subject) return { ok: false, id, conflict: true, detail: "Idempotency key already used for a different request." };
  if (key && input.phone) await ensureBusinessCustomer(env, tenantSlug, input.phone, { source: "core" }).catch(() => undefined);
  const replayed = Boolean(input.idempotencyKey) && inserted === 0;
  return { ok: true, id, replayed, detail: replayed ? "Request already registered in Mizan." : "Request registered in Mizan." };
}

/** Create a sales opportunity with an explicit stage and source evidence. */
export async function createOpportunity(
  env: BusinessEnv, tenantSlug: string,
  input: { phone?: string; title: string; stage?: string; valueEgp?: number; sourceKind?: string; sourceId?: string; sessionId?: string; idempotencyKey?: string },
): Promise<{ ok: boolean; id?: string; detail: string; available: boolean; replayed?: boolean; conflict?: boolean }> {
  const title = redactPII(String(input.title ?? "").trim().slice(0, 200));
  if (title.length < 2) return { ok: false, detail: "Opportunity title is required.", available: true };
  if (input.idempotencyKey !== undefined && !validIdempotencyKey(input.idempotencyKey)) return { ok: false, detail: "Invalid idempotency key.", available: true };
  const stage = OPPORTUNITY_STAGES.includes(input.stage as never) ? input.stage! : "new";
  const sourceKind = ["request", "quote", "manual", "chat"].includes(input.sourceKind ?? "") ? input.sourceKind! : "manual";
  const id = input.idempotencyKey ? await derivedId("opp-", "opportunity-v1", tenantSlug, input.idempotencyKey) : crypto.randomUUID();
  const key = input.phone ? await phoneKey(env, tenantSlug, input.phone) : null;
  const value = typeof input.valueEgp === "number" && Number.isFinite(input.valueEgp) && input.valueEgp >= 0
    ? Math.round(input.valueEgp) : null;
  let inserted = 0;
  try {
    inserted = (await env.DB.prepare(`INSERT OR IGNORE INTO business_opportunities
      (id,tenant_slug,phone_key,title,stage,value_egp,source_kind,source_id,session_id)
      VALUES (?,?,?,?,?,?,?,?,?)`).bind(id, tenantSlug, key, title, stage, value, sourceKind,
        input.sourceId ? String(input.sourceId).slice(0, 128) : null, input.sessionId ?? null).run()).meta?.changes ?? 0;
  } catch (e) {
    if (noTable(e)) return { ok: false, detail: "Native business layer unavailable until migration 025 is applied.", available: false };
    throw e;
  }
  const saved = await env.DB.prepare(`SELECT id,title FROM business_opportunities WHERE id=? AND tenant_slug=?`).bind(id, tenantSlug).first<{ id: string; title: string }>();
  if (!saved) return { ok: false, detail: "Opportunity could not be durably recorded.", available: true };
  if (input.idempotencyKey && saved.title !== title) return { ok: false, id, conflict: true, detail: "Idempotency key already used for a different opportunity.", available: true };
  if (key && input.phone) await ensureBusinessCustomer(env, tenantSlug, input.phone, { source: "core" }).catch(() => undefined);
  const replayed = Boolean(input.idempotencyKey) && inserted === 0;
  return { ok: true, id, replayed, detail: replayed ? "Opportunity already present." : "Opportunity created.", available: true };
}

export interface OpportunityPatch { stage?: string; title?: string; valueEgp?: number }
export interface OpportunityRecord { id: string; title: string; stage: string; value_egp: number | null; status: string }

/** Patch stage/title/value for one tenant opportunity; success is proven by re-read. */
export async function updateOpportunity(
  env: BusinessEnv, tenantSlug: string, id: string, patch: OpportunityPatch,
): Promise<{ ok: boolean; detail: string; available: boolean; opportunity?: OpportunityRecord }> {
  if (!ID_RE.test(id)) return { ok: false, detail: "Invalid opportunity id.", available: true };
  const hasStage = patch.stage !== undefined, hasTitle = patch.title !== undefined, hasValue = patch.valueEgp !== undefined;
  if (!hasStage && !hasTitle && !hasValue) return { ok: false, detail: "Nothing to update.", available: true };
  if (hasStage && !OPPORTUNITY_STAGES.includes(patch.stage as never)) return { ok: false, detail: "Invalid stage.", available: true };
  const title = hasTitle ? redactPII(String(patch.title).trim().slice(0, 200)) : undefined;
  if (hasTitle && (title!.length < 2)) return { ok: false, detail: "Invalid title.", available: true };
  const value = hasValue && typeof patch.valueEgp === "number" && Number.isFinite(patch.valueEgp) && patch.valueEgp >= 0
    ? Math.round(patch.valueEgp) : undefined;
  if (hasValue && value === undefined) return { ok: false, detail: "Invalid value.", available: true };
  try {
    const sets: string[] = [], args: unknown[] = [];
    if (hasStage) {
      sets.push("stage=?", "status=?");
      args.push(patch.stage, patch.stage === "won" ? "closed_won" : patch.stage === "lost" ? "closed_lost" : "open");
    }
    if (hasTitle) { sets.push("title=?"); args.push(title); }
    if (hasValue) { sets.push("value_egp=?"); args.push(value); }
    const r = await env.DB.prepare(`UPDATE business_opportunities SET ${sets.join(",")},updated_at=unixepoch()
      WHERE id=? AND tenant_slug=?`).bind(...args, id, tenantSlug).run();
    if ((r.meta?.changes ?? 0) < 1) return { ok: false, detail: "Opportunity not found for this tenant.", available: true };
    const saved = await env.DB.prepare(`SELECT id,title,stage,value_egp,status FROM business_opportunities WHERE id=? AND tenant_slug=?`)
      .bind(id, tenantSlug).first<OpportunityRecord>();
    if (!saved || (hasStage && saved.stage !== patch.stage) || (hasTitle && saved.title !== title) || (hasValue && saved.value_egp !== value)) {
      return { ok: false, detail: "Opportunity update could not be verified.", available: true };
    }
    return { ok: true, detail: "Opportunity updated.", available: true, opportunity: saved };
  } catch (e) {
    if (noTable(e)) return { ok: false, detail: "Native business layer unavailable until migration 025 is applied.", available: false };
    throw e;
  }
}

export async function updateOpportunityStage(
  env: BusinessEnv, tenantSlug: string, id: string, stage: string,
): Promise<{ ok: boolean; detail: string; available: boolean }> {
  if (!ID_RE.test(id) || !OPPORTUNITY_STAGES.includes(stage as never)) return { ok: false, detail: "Invalid stage or id.", available: true };
  const r = await updateOpportunity(env, tenantSlug, id, { stage });
  return { ok: r.ok, detail: r.ok ? `Stage updated to ${stage}.` : r.detail, available: r.available };
}

/** Schedule a follow-up task for the tenant team. */
export async function scheduleTask(
  env: BusinessEnv, tenantSlug: string,
  input: { phone?: string; title: string; details?: string; dueAt?: number; assignee?: string; sourceKind?: string; sourceId?: string; sessionId?: string; idempotencyKey?: string },
): Promise<{ ok: boolean; id?: string; detail: string; available: boolean; replayed?: boolean; conflict?: boolean }> {
  const title = redactPII(String(input.title ?? "").trim().slice(0, 200));
  if (title.length < 2) return { ok: false, detail: "Task title is required.", available: true };
  if (input.idempotencyKey !== undefined && !validIdempotencyKey(input.idempotencyKey)) return { ok: false, detail: "Invalid idempotency key.", available: true };
  const id = input.idempotencyKey ? await derivedId("task-", "task-v1", tenantSlug, input.idempotencyKey) : crypto.randomUUID();
  const key = input.phone ? await phoneKey(env, tenantSlug, input.phone) : null;
  const due = typeof input.dueAt === "number" && Number.isFinite(input.dueAt) && input.dueAt > 0 ? Math.round(input.dueAt) : null;
  let inserted = 0;
  try {
    inserted = (await env.DB.prepare(`INSERT OR IGNORE INTO business_tasks
      (id,tenant_slug,phone_key,title,details,due_at,assignee,source_kind,source_id,session_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(id, tenantSlug, key, title,
        input.details ? redactPII(String(input.details).slice(0, 1000)) : title, due,
        input.assignee ? String(input.assignee).slice(0, 80) : null,
        ["request", "opportunity", "manual", "chat", "call"].includes(input.sourceKind ?? "") ? input.sourceKind : "manual",
        input.sourceId ? String(input.sourceId).slice(0, 128) : null, input.sessionId ?? null).run()).meta?.changes ?? 0;
  } catch (e) {
    if (noTable(e)) return { ok: false, detail: "Native business layer unavailable until migration 025 is applied.", available: false };
    throw e;
  }
  const saved = await env.DB.prepare(`SELECT id,title FROM business_tasks WHERE id=? AND tenant_slug=?`).bind(id, tenantSlug).first<{ id: string; title: string }>();
  if (!saved) return { ok: false, detail: "Task could not be durably recorded.", available: true };
  if (input.idempotencyKey && saved.title !== title) return { ok: false, id, conflict: true, detail: "Idempotency key already used for a different task.", available: true };
  const replayed = Boolean(input.idempotencyKey) && inserted === 0;
  return { ok: true, id, replayed, detail: replayed ? "Follow-up task already scheduled." : "Follow-up task scheduled.", available: true };
}

/**
 * Follow-up lifecycle: open → in_progress → done/cancelled. Repeating the
 * current status is a safe replay; done/cancelled are terminal. The update is
 * guarded by the status just read and verified by re-read before success.
 */
export async function updateTaskStatus(
  env: BusinessEnv, tenantSlug: string, id: string, status: string,
): Promise<{ ok: boolean; detail: string; available: boolean; id?: string; status?: string; replayed?: boolean }> {
  if (!ID_RE.test(id) || !TASK_STATUSES.includes(status as never)) return { ok: false, detail: "Invalid status or id.", available: true };
  try {
    const current = await env.DB.prepare(`SELECT id,status FROM business_tasks WHERE id=? AND tenant_slug=?`)
      .bind(id, tenantSlug).first<{ id: string; status: string }>();
    if (!current) return { ok: false, detail: "Task not found for this tenant.", available: true };
    if (current.status === status) return { ok: true, id, status, replayed: true, detail: `Task is already ${status}.`, available: true };
    if (current.status === "done" || current.status === "cancelled") {
      return { ok: false, detail: `Task is ${current.status} and cannot be reopened.`, available: true };
    }
    const r = await env.DB.prepare(`UPDATE business_tasks SET status=?,updated_at=unixepoch()
      WHERE id=? AND tenant_slug=? AND status=?`).bind(status, id, tenantSlug, current.status).run();
    if ((r.meta?.changes ?? 0) < 1) return { ok: false, detail: "Task changed concurrently; re-read and retry.", available: true };
    const saved = await env.DB.prepare(`SELECT status FROM business_tasks WHERE id=? AND tenant_slug=?`)
      .bind(id, tenantSlug).first<{ status: string }>();
    if (!saved || saved.status !== status) return { ok: false, detail: "Task update could not be verified.", available: true };
    return { ok: true, id, status, detail: `Task status updated to ${status}.`, available: true };
  } catch (e) {
    if (noTable(e)) return { ok: false, detail: "Native business layer unavailable until migration 025 is applied.", available: false };
    throw e;
  }
}

export async function listTasks(env: BusinessEnv, tenantSlug: string, status?: string) {
  const valid = status && TASK_STATUSES.includes(status as never) ? status : null;
  try {
    const rows = await (valid
      ? env.DB.prepare(`SELECT id,title,details,status,due_at,assignee,phone_key IS NOT NULL AS has_customer,created_at,updated_at
          FROM business_tasks WHERE tenant_slug=? AND status=? ORDER BY due_at IS NULL, due_at ASC LIMIT 100`).bind(tenantSlug, valid)
      : env.DB.prepare(`SELECT id,title,details,status,due_at,assignee,phone_key IS NOT NULL AS has_customer,created_at,updated_at
          FROM business_tasks WHERE tenant_slug=? ORDER BY status='open' DESC, due_at IS NULL, due_at ASC LIMIT 100`).bind(tenantSlug)).all();
    return { available: true, tasks: rows.results };
  } catch (e) {
    if (noTable(e)) return { available: false, tasks: [] };
    throw e;
  }
}

export async function listOpportunities(env: BusinessEnv, tenantSlug: string, stage?: string) {
  const valid = stage && OPPORTUNITY_STAGES.includes(stage as never) ? stage : null;
  try {
    const rows = await (valid
      ? env.DB.prepare(`SELECT id,title,stage,value_egp,status,phone_key IS NOT NULL AS has_customer,created_at,updated_at
          FROM business_opportunities WHERE tenant_slug=? AND stage=? ORDER BY created_at DESC LIMIT 100`).bind(tenantSlug, valid)
      : env.DB.prepare(`SELECT id,title,stage,value_egp,status,phone_key IS NOT NULL AS has_customer,created_at,updated_at
          FROM business_opportunities WHERE tenant_slug=? ORDER BY created_at DESC LIMIT 100`).bind(tenantSlug)).all();
    return { available: true, opportunities: rows.results };
  } catch (e) {
    if (noTable(e)) return { available: false, opportunities: [] };
    throw e;
  }
}

/** Index a produced document/report against a customer (content stays in its owner system). */
export async function recordDocument(
  env: BusinessEnv, tenantSlug: string,
  input: { phone?: string; kind: string; title: string; reference?: string; sessionId?: string; idempotencyKey?: string },
): Promise<{ ok: boolean; id?: string; available: boolean; replayed?: boolean; conflict?: boolean }> {
  if (!["report", "quotation", "invoice_ref", "attachment", "note"].includes(input.kind)) return { ok: false, available: true };
  const title = redactPII(String(input.title ?? "").trim().slice(0, 200));
  if (title.length < 2) return { ok: false, available: true };
  if (input.idempotencyKey !== undefined && !validIdempotencyKey(input.idempotencyKey)) return { ok: false, available: true };
  const id = input.idempotencyKey ? await derivedId("doc-", "document-v1", tenantSlug, input.idempotencyKey) : crypto.randomUUID();
  const key = input.phone ? await phoneKey(env, tenantSlug, input.phone) : null;
  let inserted = 0;
  try {
    inserted = (await env.DB.prepare(`INSERT OR IGNORE INTO business_documents (id,tenant_slug,phone_key,kind,title,reference,session_id)
      VALUES (?,?,?,?,?,?,?)`).bind(id, tenantSlug, key, input.kind, title,
        input.reference ? String(input.reference).slice(0, 256) : null, input.sessionId ?? null).run()).meta?.changes ?? 0;
  } catch (e) {
    if (noTable(e)) return { ok: false, available: false };
    throw e;
  }
  const saved = await env.DB.prepare(`SELECT id,kind,title FROM business_documents WHERE id=? AND tenant_slug=?`).bind(id, tenantSlug).first<{ id: string; kind: string; title: string }>();
  if (!saved) return { ok: false, available: true };
  if (input.idempotencyKey && (saved.title !== title || saved.kind !== input.kind)) return { ok: false, id, conflict: true, available: true };
  return { ok: true, id, replayed: Boolean(input.idempotencyKey) && inserted === 0, available: true };
}

export type BusinessReceiptKind = "request" | "opportunity" | "task" | "document";
export interface BusinessReceipt {
  found: boolean; available: boolean; kind: string; id: string;
  status: string | null; stage: string | null;
  verified: boolean; external_execution: false;
}

/**
 * Tenant-scoped receipt read for one native CRM record. `verified:true` means
 * the row was re-read from D1 for this tenant; it is never a provider claim.
 */
export async function getBusinessReceipt(
  env: BusinessEnv, tenantSlug: string, kind: string, id: string,
): Promise<BusinessReceipt> {
  const base: BusinessReceipt = { found: false, available: true, kind, id, status: null, stage: null, verified: false, external_execution: false };
  if (!ID_RE.test(id)) return base;
  const queries: Record<BusinessReceiptKind, { sql: string; map: (r: Record<string, unknown>) => Partial<BusinessReceipt> }> = {
    request: { sql: `SELECT id,status,created_at FROM client_queries WHERE id=? AND tenant_id=?`, map: r => ({ status: String(r.status) }) },
    opportunity: { sql: `SELECT id,status,stage,created_at FROM business_opportunities WHERE id=? AND tenant_slug=?`, map: r => ({ status: String(r.status), stage: String(r.stage) }) },
    task: { sql: `SELECT id,status,created_at FROM business_tasks WHERE id=? AND tenant_slug=?`, map: r => ({ status: String(r.status) }) },
    document: { sql: `SELECT id,kind,created_at FROM business_documents WHERE id=? AND tenant_slug=?`, map: r => ({ status: `recorded:${String(r.kind)}` }) },
  };
  const query = queries[kind as BusinessReceiptKind];
  if (!query) return base;
  try {
    const row = await env.DB.prepare(query.sql).bind(id, tenantSlug).first<Record<string, unknown>>();
    if (!row || row.id !== id) return base;
    return { ...base, found: true, verified: true, ...query.map(row) };
  } catch (e) {
    if (noTable(e)) return { ...base, available: false };
    throw e;
  }
}

/** Native business summary for the dashboard (counts only; no PII leaves D1). */
export async function businessSummary(env: BusinessEnv, tenantSlug: string) {
  const [requests, opportunities, tasks, customers] = await Promise.allSettled([
    env.DB.prepare(`SELECT status, COUNT(*) AS count FROM client_queries WHERE tenant_id=? GROUP BY status`).bind(tenantSlug).all(),
    env.DB.prepare(`SELECT stage, COUNT(*) AS count FROM business_opportunities WHERE tenant_slug=? GROUP BY stage`).bind(tenantSlug).all(),
    env.DB.prepare(`SELECT status, COUNT(*) AS count FROM business_tasks WHERE tenant_slug=? GROUP BY status`).bind(tenantSlug).all(),
    env.DB.prepare(`SELECT COUNT(*) AS count FROM crm_contacts_secure WHERE tenant_id=?`).bind(tenantSlug).first<{ count: number }>(),
  ]);
  const rows = (r: PromiseSettledResult<{ results: unknown[] }>) => (r.status === "fulfilled" ? r.value.results : []);
  return {
    requests_by_status: rows(requests),
    opportunities_by_stage: rows(opportunities),
    tasks_by_status: rows(tasks),
    customers_total: customers.status === "fulfilled" ? customers.value?.count ?? 0 : 0,
    native_layer_available: opportunities.status === "fulfilled" && tasks.status === "fulfilled",
  };
}
