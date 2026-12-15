/**
 * Mizan Workspace HTTP application (Hono).
 *
 * Mounted into the existing Worker for /api/client/workspace/*; the legacy
 * read-only contract endpoints (summary, executions, contract) are delegated
 * to workspaceApi, so existing clients keep working. Authentication happens in
 * the Worker before this app; every handler still rechecks membership and maps
 * the role from D1 on each request.
 */
import { Hono, type Context } from "hono";
import type { SessionUser } from "./auth";
import type { OwnerRole } from "./capabilities";
import {
  WORKSPACE_LIMITS, WorkspaceError, cancelRun, createConversation, executeRun, getConversation,
  getRun, listConversations, listMessages, ownerRole, runEventStream, sseHeaders, submitMessage,
  updateConversation, type WorkspaceEnv,
} from "./workspace-conversations";
import {
  MemoryError, createMemory, deleteMemory, listMemory, memoryTarget, shareMemoryToGlobal,
  type MemoryScope,
} from "./workspace-memory";
import { workspaceApi } from "./workspace";
import { generateProspectQuestions, ProspectInputError, QUESTION_PERSONAS } from "./prospect-questions";

export const WORKSPACE_APP_CONTRACT = "mizan.workspace.app.v1" as const;

type AppContext = { Bindings: WorkspaceEnv; Variables: { role: OwnerRole } };

export interface WorkspaceAppOptions {
  /** Injectable for focused tests; production uses the real streaming executor. */
  executor?: (env: WorkspaceEnv, runId: string, signal?: AbortSignal) => Promise<void>;
}

const json = (c: Context<AppContext>, data: unknown, status = 200) =>
  c.json(data, status as 200, { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });

async function readJson(c: Context<AppContext>): Promise<Record<string, unknown>> {
  let value: unknown;
  try { value = await c.req.json(); } catch { throw new WorkspaceError("Malformed JSON", 400); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WorkspaceError("Expected a JSON object", 400);
  return value as Record<string, unknown>;
}

function onlyQuery(c: Context<AppContext>, allowed: string[]): URLSearchParams {
  const params = new URL(c.req.url).searchParams;
  for (const key of params.keys()) if (!allowed.includes(key)) throw new WorkspaceError("Unsupported query parameter", 400);
  return params;
}

function limitOf(params: URLSearchParams): number | undefined {
  const raw = params.get("limit");
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new WorkspaceError("Invalid limit", 400);
  return value;
}

export function createWorkspaceApp(user: SessionUser, options: WorkspaceAppOptions = {}): Hono<AppContext> {
  const app = new Hono<AppContext>();

  app.onError((error, c) => {
    if (error instanceof WorkspaceError || error instanceof MemoryError) {
      return json(c, { error: error.message }, error.status);
    }
    if (error instanceof ProspectInputError) return json(c, { error: error.message }, 400);
    console.error("Workspace app error:", error instanceof Error ? error.name : "unknown");
    return json(c, { error: "Workspace unavailable" }, 503);
  });

  app.use("*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      const origin = c.req.header("Origin");
      if (origin && origin !== new URL(c.req.url).origin) return json(c, { error: "Forbidden" }, 403);
      const type = (c.req.header("Content-Type") ?? "").toLowerCase();
      if (c.req.method !== "DELETE" && !type.startsWith("application/json")) {
        return json(c, { error: "Expected application/json" }, 415);
      }
    }
    await next();
  });

  // Membership, role and tenant status are rechecked per request from D1.
  app.use("*", async (c, next) => {
    const member = await c.env.DB.prepare(`SELECT u.role FROM portal_users u JOIN tenants t ON t.slug = u.tenant_slug
      WHERE u.id = ? AND u.tenant_slug = ? AND t.status <> 'suspended'`)
      .bind(user.id, user.tenantSlug).first<{ role: string }>();
    if (!member) return json(c, { error: "Forbidden" }, 403);
    c.set("role", ownerRole(member.role));
    await next();
  });

  const scheduleRun = (c: Context<AppContext>, runId: string) => {
    const executor = options.executor ?? executeRun;
    const task = executor(c.env, runId).catch(error => {
      console.warn("workspace_run_schedule_failed", { runId, name: error instanceof Error ? error.name : "unknown" });
    });
    try { c.executionCtx.waitUntil(task); } catch { void task; }
  };

  app.get("/api/client/workspace/home", async c => {
    const [conversations, activeRuns] = await Promise.all([
      c.env.DB.prepare(`SELECT COUNT(*) AS n, SUM(state = 'active') AS active FROM workspace_conversations
        WHERE tenant_slug = ? AND owner_user_id = ?`).bind(user.tenantSlug, user.id).first<{ n: number; active: number | null }>(),
      c.env.DB.prepare(`SELECT COUNT(*) AS n FROM workspace_runs WHERE tenant_slug = ? AND user_id = ? AND state IN ('queued','running')`)
        .bind(user.tenantSlug, user.id).first<{ n: number }>(),
    ]);
    return json(c, {
      contract: WORKSPACE_APP_CONTRACT,
      tenant_scope: user.tenantSlug,
      generated_at: Math.floor(Date.now() / 1000),
      identity: { name: "Mizan", default_language: "ar-EG", languages: ["ar-EG", "en"], centrally_controlled: true },
      conversations: { total: conversations?.n ?? 0, active: conversations?.active ?? 0 },
      runs: { active: activeRuns?.n ?? 0 },
      endpoints: {
        conversations: "/api/client/workspace/conversations",
        executions: "/api/client/workspace/executions",
        glassbox: "/api/client/glassbox",
        artifacts: "/api/client/artifacts",
        catalog: "/api/client/workspace/catalog",
        memory: "/api/client/workspace/memory",
      },
    });
  });

  app.get("/api/client/workspace/catalog", async c => {
    onlyQuery(c, []);
    // Loaded on demand; the route still runs the real discovery in production.
    const { workspaceCatalog } = await import("./workspace-catalog");
    return json(c, await workspaceCatalog(c.env, user, c.get("role")));
  });

  app.post("/api/client/workspace/prospect-questions", async c => {
    const role = c.get("role");
    if (role !== "tenant_admin" && role !== "platform_owner") return json(c, { error: "Forbidden" }, 403);
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["personas", "languages", "limit"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    if (role !== "platform_owner" && Array.isArray(body.personas) && body.personas.includes("owner")) {
      return json(c, { error: "Forbidden" }, 403);
    }
    // The owner persona covers platform-wide questions; tenant admins get the
    // rest unless they name their own subset.
    const personas = body.personas ?? (role === "platform_owner" ? undefined : QUESTION_PERSONAS.filter(persona => persona !== "owner"));
    return json(c, await generateProspectQuestions(c.env.DB, user.tenantSlug, {
      personas, languages: body.languages, limit: body.limit,
    }));
  });

  // --- Conversations -------------------------------------------------------

  app.post("/api/client/workspace/conversations", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["title", "agent"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    return json(c, await createConversation(c.env.DB, user, { title: body.title, agent: body.agent }), 201);
  });

  app.get("/api/client/workspace/conversations", async c => {
    const params = onlyQuery(c, ["before", "limit", "q"]);
    return json(c, await listConversations(c.env.DB, user, {
      before: params.get("before"), limit: limitOf(params), q: params.get("q"),
    }));
  });

  app.get("/api/client/workspace/conversations/:id", async c => {
    onlyQuery(c, []);
    const conversation = await getConversation(c.env.DB, user, c.req.param("id"));
    const latest = await c.env.DB.prepare(`SELECT id,state,created_at,updated_at,error_code FROM workspace_runs
      WHERE conversation_id = ? AND tenant_slug = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
      .bind(conversation.id, user.tenantSlug, user.id).first<{ id: string; state: string; created_at: number; updated_at: number; error_code: string | null }>();
    return json(c, { conversation, latest_run: latest ?? null });
  });

  app.patch("/api/client/workspace/conversations/:id", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["title", "state"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    return json(c, await updateConversation(c.env.DB, user, c.req.param("id"), { title: body.title, state: body.state }));
  });

  app.get("/api/client/workspace/conversations/:id/messages", async c => {
    const params = onlyQuery(c, ["before", "limit"]);
    return json(c, await listMessages(c.env.DB, user, c.req.param("id"), {
      before: params.get("before"), limit: limitOf(params),
    }));
  });

  app.post("/api/client/workspace/conversations/:id/messages", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["body", "client_message_id"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    const budget = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM workspace_messages m
      JOIN workspace_conversations conv ON conv.id = m.conversation_id
      WHERE conv.tenant_slug = ? AND conv.owner_user_id = ? AND m.role = 'user' AND m.created_at >= unixepoch() - 86400`)
      .bind(user.tenantSlug, user.id).first<{ n: number }>();
    if ((budget?.n ?? 0) >= 200) throw new WorkspaceError("Daily message limit reached", 429);
    const result = await submitMessage(c.env.DB, user, c.req.param("id"), {
      body: body.body, clientMessageId: body.client_message_id,
    });
    if (!result.duplicate && result.run.state === "queued") scheduleRun(c, result.run.id);
    return json(c, result, result.duplicate ? 200 : 201);
  });

  // --- Runs and streaming --------------------------------------------------

  app.get("/api/client/workspace/runs/:runId", async c => {
    onlyQuery(c, []);
    return json(c, await getRun(c.env.DB, user, c.req.param("runId")));
  });

  app.post("/api/client/workspace/runs/:runId/cancel", async c => {
    return json(c, await cancelRun(c.env.DB, user, c.req.param("runId")));
  });

  app.get("/api/client/workspace/runs/:runId/events", async c => {
    onlyQuery(c, ["after"]);
    const run = await getRun(c.env.DB, user, c.req.param("runId"));
    const raw = c.req.header("Last-Event-Id") ?? c.req.query("after") ?? "0";
    const after = Number(raw);
    if (!Number.isSafeInteger(after) || after < 0) throw new WorkspaceError("Invalid Last-Event-ID", 400);
    // Recovery: a queued run whose original schedule was lost is claimed by
    // the executor's compare-and-swap, never duplicated.
    if (run.state === "queued") scheduleRun(c, run.id);
    return new Response(runEventStream(c.env.DB, run.id, after, c.req.raw.signal), { headers: sseHeaders });
  });

  // --- Memory --------------------------------------------------------------

  app.get("/api/client/workspace/memory", async c => {
    const params = onlyQuery(c, ["scope", "subject", "conversation", "before", "limit"]);
    const scope = params.get("scope");
    if (scope !== null && !["global", "owner", "tenant", "customer", "task"].includes(scope)) throw new WorkspaceError("Unsupported scope", 400);
    return json(c, await listMemory(c.env.DB, user, c.get("role"), {
      scope: scope as MemoryScope | null,
      subjectId: params.get("subject"),
      conversationId: params.get("conversation"),
      before: params.get("before"),
      limit: limitOf(params),
    }));
  });

  app.post("/api/client/workspace/memory", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["scope", "content", "kind", "subject_id", "conversation_id", "expires_at"].includes(key))) {
      throw new WorkspaceError("Unsupported field", 400);
    }
    const scope = body.scope;
    if (typeof scope !== "string" || !["global", "owner", "tenant", "customer", "task"].includes(scope)) throw new WorkspaceError("Unsupported scope", 400);
    let conversationOwner: string | null = null;
    if (scope === "task") {
      const conversation = typeof body.conversation_id === "string"
        ? await c.env.DB.prepare("SELECT owner_user_id FROM workspace_conversations WHERE id = ? AND tenant_slug = ?")
          .bind(body.conversation_id, user.tenantSlug).first<{ owner_user_id: string }>()
        : null;
      if (!conversation) throw new WorkspaceError("Conversation not found", 404);
      conversationOwner = conversation.owner_user_id;
    }
    const target = memoryTarget({
      scope: scope as MemoryScope, user, role: c.get("role"),
      conversationId: typeof body.conversation_id === "string" ? body.conversation_id : null,
      conversationOwner,
      subjectId: typeof body.subject_id === "string" ? body.subject_id : null,
    });
    return json(c, await createMemory(c.env.DB, target, {
      content: body.content, kind: body.kind, expiresAt: body.expires_at,
    }), 201);
  });

  app.post("/api/client/workspace/memory/share", async c => {
    const body = await readJson(c);
    if (Object.keys(body).some(key => !["content", "kind"].includes(key))) throw new WorkspaceError("Unsupported field", 400);
    return json(c, await shareMemoryToGlobal(c.env.DB, user, c.get("role"), body.content, body.kind), 201);
  });

  app.delete("/api/client/workspace/memory/:id", async c => {
    const deleted = await deleteMemory(c.env.DB, user, c.get("role"), c.req.param("id"));
    if (!deleted) return json(c, { error: "Memory not found" }, 404);
    return json(c, { ok: true });
  });

  // --- Existing contract endpoints stay on the same implementation ----------
  app.all("/api/client/workspace", c => workspaceApi(c.req.raw, c.env, user, new URL(c.req.url)));
  app.all("/api/client/workspace/*", c => workspaceApi(c.req.raw, c.env, user, new URL(c.req.url)));

  return app;
}
