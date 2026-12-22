/**
 * Tenant-scoped read API for the mizan.workspace.v1 contract.
 *
 * Every query is scoped to the tenant in the signed session; no parameter can
 * override it. Nothing here writes, decrypts message bodies or returns contact
 * data. Content stays in the existing authorized endpoints (inbox, session
 * detail, Glass Box); this API returns identity, truthful status and verified
 * result references only.
 */
import type { SessionUser } from "./auth";
import { InputError } from "./request-validation";
import {
  WORKSPACE_CONTRACT,
  WORKSPACE_CONTRACT_DESCRIPTOR,
  WORKSPACE_KINDS,
  WORKSPACE_PAGE_LIMIT,
  mapBookingExecution,
  mapMessageExecution,
  mapOwnerActionExecution,
  mapRequestExecution,
  mapTaskAuditEvent,
  mapTaskExecution,
  parseWorkspaceId,
  type BookingExecutionRow,
  type MessageExecutionRow,
  type OwnerActionExecutionRow,
  type RequestExecutionRow,
  type TaskExecutionRow,
  type WorkspaceEvent,
  type WorkspaceExecution,
  type WorkspaceKind,
} from "./workspace-contract";

export interface WorkspaceEnv {
  DB: D1Database;
}

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
const DEFAULT_LIMIT = WORKSPACE_PAGE_LIMIT.default;
const MAX_LIMIT = WORKSPACE_PAGE_LIMIT.max;
const MAX_EVENTS = 200;

type SourceState = "available" | "unavailable";
interface Cursor { ts: number; id: string }

const isAdmin = (user: SessionUser) => user.role === "super_admin" || user.role === "clinic_admin";

/** Recheck the live membership, role and tenant state; the session alone is not enough. */
async function workspaceMember(db: D1Database, user: SessionUser): Promise<boolean> {
  if (!isAdmin(user)) return false;
  const row = await db.prepare(`SELECT 1 AS ok FROM portal_users u JOIN tenants t ON t.slug = u.tenant_slug
    WHERE u.id = ? AND u.tenant_slug = ? AND u.role = ? AND t.status <> 'suspended'`)
    .bind(user.id, user.tenantSlug, user.role).first<{ ok: number }>();
  return !!row;
}

function readCursor(raw: string | null): Cursor | null {
  if (raw === null) return null;
  const separator = raw.indexOf(".");
  if (separator < 1) throw new InputError("Invalid cursor", 400);
  const ts = Number(raw.slice(0, separator));
  const id = raw.slice(separator + 1);
  if (!Number.isSafeInteger(ts) || ts < 0 || !parseWorkspaceId(id)) throw new InputError("Invalid cursor", 400);
  return { ts, id };
}

const cursorOf = (item: WorkspaceExecution) => `${item.updated_at ?? 0}.${item.id}`;

/** Keyset pagination over the merged list: same total order as the union. */
function afterClause(column: string, idExpression: string, before: Cursor | null): { sql: string; args: (string | number)[] } {
  if (!before) return { sql: "", args: [] };
  return {
    sql: ` AND (${column} < ? OR (${column} = ? AND (${idExpression}) < ?))`,
    args: [before.ts, before.ts, before.id],
  };
}

const MESSAGE_BASE = `SELECT m.tenant_slug,m.id,m.state,m.receipt_id,m.received_at,m.updated_at,m.thread_id
  FROM customer_messages m
  JOIN customer_threads th ON th.id = m.thread_id AND th.tenant_slug = m.tenant_slug
  JOIN customer_channels ch ON ch.id = m.channel_id AND ch.tenant_slug = m.tenant_slug
  WHERE m.tenant_slug = ?`;
const TASK_BASE = `SELECT c.tenant_slug,c.id,c.state,c.delivery_id,c.created_at,c.touched,c.parent_id
  FROM company_tasks c WHERE c.tenant_slug = ?`;
const REQUEST_BASE = `SELECT q.tenant_id,q.id,q.status,unixepoch(q.created_at) AS created_at,
  COALESCE(unixepoch(q.updated_at),unixepoch(q.created_at),0) AS updated_at`;
const REQUEST_FROM = ` FROM client_queries q WHERE q.tenant_id = ?`;
const REQUEST_TS = "COALESCE(unixepoch(q.updated_at),unixepoch(q.created_at),0)";
const BOOKING_BASE = `SELECT b.tenant_slug,b.idempotency_key,b.session_id,b.status,b.external_id,b.created_at
  FROM booking_operations b JOIN call_sessions s ON s.id = b.session_id AND s.tenant_slug = b.tenant_slug
  WHERE b.tenant_slug = ?`;
const OWNER_BASE = `SELECT a.tenant_slug,a.id,a.service,a.session_id,a.state,a.external_id,a.expires_at,a.created_at,a.updated_at`;
const OWNER_FROM = ` FROM owner_business_actions a WHERE a.tenant_slug = ?`;
const VERIFIED_RECEIPT = `(SELECT z.external_id FROM zoho_exports z
  WHERE z.tenant_slug = a.tenant_slug AND z.service = a.service AND z.session_id = a.session_id
  AND z.connection_revision = a.connection_revision AND z.status = 'confirmed'
  AND z.external_id = a.external_id AND length(trim(z.external_id)) > 0 LIMIT 1) AS verified_receipt`;

async function readMessages(db: D1Database, tenant: string, before: Cursor | null, limit: number) {
  const c = afterClause("m.updated_at", "'message:' || m.id", before);
  const rows = await db.prepare(`${MESSAGE_BASE}${c.sql}
    ORDER BY m.updated_at DESC, 'message:' || m.id DESC LIMIT ?`)
    .bind(tenant, ...c.args, limit).all<MessageExecutionRow>();
  return rows.results.map(mapMessageExecution);
}

async function readTasks(db: D1Database, tenant: string, before: Cursor | null, limit: number) {
  const c = afterClause("c.touched", "'task:' || c.id", before);
  const rows = await db.prepare(`${TASK_BASE}${c.sql}
    ORDER BY c.touched DESC, 'task:' || c.id DESC LIMIT ?`)
    .bind(tenant, ...c.args, limit).all<TaskExecutionRow>();
  return rows.results.map(mapTaskExecution);
}

async function readRequestsQuery(db: D1Database, tenant: string, before: Cursor | null, limit: number, id: string | null) {
  const c = afterClause(REQUEST_TS, "'request:' || q.id", before);
  const run = (extra: string, filter: string, args: (string | number)[]) =>
    db.prepare(`${REQUEST_BASE},${extra}${REQUEST_FROM}${filter}${c.sql}
      ORDER BY ${REQUEST_TS} DESC, 'request:' || q.id DESC LIMIT ?`)
      .bind(tenant, ...args, ...c.args, limit).all<RequestExecutionRow>();
  const scoped: (string | number)[] = id === null ? [] : [id];
  const filter = id === null ? "" : " AND q.id = ?";
  try {
    return (await run("q.session_id,q.phone_key", filter, scoped)).results.map(mapRequestExecution);
  } catch (error) {
    // Migration 025 adds the linking columns; base client_queries must still read.
    if (!/no such column/iu.test(String(error))) throw error;
    return (await run("NULL AS session_id,NULL AS phone_key", filter, scoped)).results.map(mapRequestExecution);
  }
}

async function readBookings(db: D1Database, tenant: string, before: Cursor | null, limit: number) {
  const c = afterClause("b.created_at", "'booking:' || b.idempotency_key", before);
  const rows = await db.prepare(`${BOOKING_BASE}${c.sql}
    ORDER BY b.created_at DESC, 'booking:' || b.idempotency_key DESC LIMIT ?`)
    .bind(tenant, ...c.args, limit).all<BookingExecutionRow>();
  return rows.results.map(mapBookingExecution);
}

async function readOwnerActionsQuery(db: D1Database, tenant: string, before: Cursor | null, limit: number, id: string | null, now: number) {
  const c = afterClause("a.updated_at", "'owner_action:' || a.id", before);
  const filter = id === null ? "" : " AND a.id = ?";
  const args: (string | number)[] = id === null ? [] : [id];
  const run = (receipt: string) => db.prepare(`${OWNER_BASE},${receipt}${OWNER_FROM}${filter}${c.sql}
    ORDER BY a.updated_at DESC, 'owner_action:' || a.id DESC LIMIT ?`)
    .bind(tenant, ...args, ...c.args, limit).all<OwnerActionExecutionRow>();
  try {
    return (await run(VERIFIED_RECEIPT)).results.map(row => mapOwnerActionExecution(row, now));
  } catch (error) {
    // A missing export ledger must not hide the action; it removes the receipt.
    if (!/no such table/iu.test(String(error))) throw error;
    return (await run("NULL AS verified_receipt")).results.map(row => mapOwnerActionExecution(row, now));
  }
}

function readSource(db: D1Database, tenant: string, kind: WorkspaceKind, before: Cursor | null, limit: number, now: number) {
  switch (kind) {
    case "message": return readMessages(db, tenant, before, limit);
    case "task": return readTasks(db, tenant, before, limit);
    case "request": return readRequestsQuery(db, tenant, before, limit, null);
    case "booking": return readBookings(db, tenant, before, limit);
    case "owner_action": return readOwnerActionsQuery(db, tenant, before, limit, null, now);
  }
}

const countSql: Record<WorkspaceKind, string> = {
  message: `SELECT COUNT(*) AS n FROM customer_messages m
    JOIN customer_threads th ON th.id = m.thread_id AND th.tenant_slug = m.tenant_slug
    JOIN customer_channels ch ON ch.id = m.channel_id AND ch.tenant_slug = m.tenant_slug WHERE m.tenant_slug = ?`,
  task: "SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug = ?",
  request: "SELECT COUNT(*) AS n FROM client_queries WHERE tenant_id = ?",
  booking: `SELECT COUNT(*) AS n FROM booking_operations b
    JOIN call_sessions s ON s.id = b.session_id AND s.tenant_slug = b.tenant_slug WHERE b.tenant_slug = ?`,
  owner_action: "SELECT COUNT(*) AS n FROM owner_business_actions WHERE tenant_slug = ?",
};

async function workspaceSummary(env: WorkspaceEnv, user: SessionUser) {
  const sources: Record<string, { available: boolean; total: number | null }> = {};
  let complete = true;
  for (const kind of WORKSPACE_KINDS) {
    try {
      const row = await env.DB.prepare(countSql[kind]).bind(user.tenantSlug).first<{ n: number }>();
      sources[kind] = { available: true, total: row?.n ?? 0 };
    } catch {
      sources[kind] = { available: false, total: null };
      complete = false;
    }
  }
  const executions = Object.values(sources).reduce((sum, source) => sum + (source.total ?? 0), 0);
  return {
    contract: WORKSPACE_CONTRACT,
    tenant_scope: user.tenantSlug,
    generated_at: Math.floor(Date.now() / 1000),
    sources,
    totals: { executions, complete },
  };
}

async function workspaceExecutions(env: WorkspaceEnv, user: SessionUser, url: URL) {
  const params = url.searchParams;
  if ([...params.keys()].some(key => !["kind", "before", "limit"].includes(key)) ||
      [...params.keys()].some(key => params.getAll(key).length !== 1)) {
    throw new InputError("Unsupported query parameter", 400);
  }
  const requested = params.get("kind");
  if (requested !== null && !WORKSPACE_KINDS.includes(requested as WorkspaceKind)) throw new InputError("Unsupported kind", 400);
  const limit = params.get("limit") === null ? DEFAULT_LIMIT : Number(params.get("limit"));
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new InputError("Invalid limit", 400);
  const before = readCursor(params.get("before"));
  const kinds = requested === null ? WORKSPACE_KINDS : [requested as WorkspaceKind];
  const now = Math.floor(Date.now() / 1000);
  const sources: Record<string, SourceState> = {};
  const rows: WorkspaceExecution[] = [];
  for (const kind of kinds) {
    try {
      rows.push(...await readSource(env.DB, user.tenantSlug, kind, before, limit + 1, now));
      sources[kind] = "available";
    } catch {
      sources[kind] = "unavailable";
    }
  }
  if (kinds.every(kind => sources[kind] === "unavailable")) {
    return json({ contract: WORKSPACE_CONTRACT, tenant_scope: user.tenantSlug, source_status: "unavailable", sources, executions: null, next_before: null }, 503);
  }
  rows.sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const page = rows.slice(0, limit);
  return json({
    contract: WORKSPACE_CONTRACT,
    tenant_scope: user.tenantSlug,
    generated_at: now,
    source_status: kinds.some(kind => sources[kind] === "unavailable") ? "partial" : "available",
    sources,
    executions: page,
    next_before: rows.length > limit && page.length ? cursorOf(page[page.length - 1]) : null,
  });
}

type EventsStatus = "available" | "truncated" | "not_retained" | "unavailable";
interface DetailResult { execution: WorkspaceExecution | null; events: WorkspaceEvent[]; eventsStatus: EventsStatus }

async function readExecution(db: D1Database, tenant: string, kind: WorkspaceKind, sourceId: string, now: number): Promise<DetailResult> {
  switch (kind) {
    case "message": {
      const row = await db.prepare(`${MESSAGE_BASE} AND m.id = ? LIMIT 1`).bind(tenant, sourceId).first<MessageExecutionRow>();
      return { execution: row ? mapMessageExecution(row) : null, events: [], eventsStatus: "not_retained" };
    }
    case "task": {
      const row = await db.prepare(`${TASK_BASE} AND c.id = ? LIMIT 1`).bind(tenant, sourceId).first<TaskExecutionRow>();
      if (!row) return { execution: null, events: [], eventsStatus: "not_retained" };
      let events: WorkspaceEvent[] = [];
      let eventsStatus: EventsStatus = "not_retained";
      try {
        const audit = await db.prepare(`SELECT seq,state,actor,at FROM company_audit
          WHERE task_id = ? AND tenant_slug = ? ORDER BY seq LIMIT ?`)
          .bind(sourceId, tenant, MAX_EVENTS + 1)
          .all<{ seq: number; state: string; actor: string | null; at: number }>();
        events = audit.results.slice(0, MAX_EVENTS).map(event => mapTaskAuditEvent(sourceId, event));
        eventsStatus = audit.results.length > MAX_EVENTS ? "truncated" : "available";
      } catch {
        eventsStatus = "unavailable";
      }
      return { execution: mapTaskExecution(row), events, eventsStatus };
    }
    case "request": {
      const [execution] = await readRequestsQuery(db, tenant, null, 1, sourceId);
      return { execution: execution ?? null, events: [], eventsStatus: "not_retained" };
    }
    case "booking": {
      const row = await db.prepare(`${BOOKING_BASE} AND b.idempotency_key = ? LIMIT 1`).bind(tenant, sourceId).first<BookingExecutionRow>();
      return { execution: row ? mapBookingExecution(row) : null, events: [], eventsStatus: "not_retained" };
    }
    case "owner_action": {
      const [execution] = await readOwnerActionsQuery(db, tenant, null, 1, sourceId, now);
      return { execution: execution ?? null, events: [], eventsStatus: "not_retained" };
    }
  }
}

async function workspaceExecution(env: WorkspaceEnv, user: SessionUser, url: URL, id: string) {
  assertParams(url, []);
  let decoded: string;
  try {
    decoded = decodeURIComponent(id);
  } catch {
    throw new InputError("Invalid execution id", 400);
  }
  const parsed = parseWorkspaceId(decoded);
  if (!parsed) throw new InputError("Invalid execution id", 400);
  const now = Math.floor(Date.now() / 1000);
  let result: DetailResult;
  try {
    result = await readExecution(env.DB, user.tenantSlug, parsed.kind, parsed.sourceId, now);
  } catch {
    return json({ contract: WORKSPACE_CONTRACT, tenant_scope: user.tenantSlug, source_status: "unavailable", execution: null, events: null, events_status: "unavailable" }, 503);
  }
  if (!result.execution) return json({ contract: WORKSPACE_CONTRACT, tenant_scope: user.tenantSlug, error: "Not found" }, 404);
  return json({
    contract: WORKSPACE_CONTRACT,
    tenant_scope: user.tenantSlug,
    generated_at: now,
    execution: result.execution,
    events: result.events,
    events_status: result.eventsStatus,
  });
}

function assertParams(url: URL, allowed: string[]) {
  const keys = [...url.searchParams.keys()];
  if (keys.some(key => !allowed.includes(key)) || keys.some(key => url.searchParams.getAll(key).length !== 1)) {
    throw new InputError("Unsupported query parameter", 400);
  }
}

export async function workspaceApi(request: Request, env: WorkspaceEnv, user: SessionUser, url: URL): Promise<Response> {
  const path = url.pathname;
  try {
    if (request.method !== "GET") throw new InputError("Method not allowed", 405);
    if (!await workspaceMember(env.DB, user)) return json({ contract: WORKSPACE_CONTRACT, error: "Forbidden" }, 403);
    if (path === "/api/client/workspace") {
      assertParams(url, []);
      return json(await workspaceSummary(env, user));
    }
    if (path === "/api/client/workspace/contract") {
      assertParams(url, []);
      return json(WORKSPACE_CONTRACT_DESCRIPTOR);
    }
    if (path === "/api/client/workspace/executions") return await workspaceExecutions(env, user, url);
    const match = /^\/api\/client\/workspace\/executions\/([^/]+)$/u.exec(path);
    if (match) return await workspaceExecution(env, user, url, match[1]);
    return json({ contract: WORKSPACE_CONTRACT, error: "Not found" }, 404);
  } catch (error) {
    if (error instanceof InputError) return json({ contract: WORKSPACE_CONTRACT, error: error.message }, error.status);
    console.error("Workspace API error:", error);
    return json({ contract: WORKSPACE_CONTRACT, source_status: "unavailable" }, 503);
  }
}
