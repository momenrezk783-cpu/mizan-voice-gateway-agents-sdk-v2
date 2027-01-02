import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { businessSummary, listTasks } from "../lib/business-core";
import { listTenantRequests } from "../lib/crm";
import { redactPII } from "../lib/crypto";
import { TenantRateLimiter } from "../lib/rate-limit";
import { searchClientData } from "../lib/search";
import { timingSafeEqual } from "../lib/secure-compare";
import { createPublicServer, registerPublicTools } from "./public";

export interface MizanMcpEnv {
  DB: D1Database;
  CONTACT_ENC_KEY?: string;
  AI?: Ai;
  PRIMARY_LLM?: string;
  MIZAN_MCP_TOKEN?: string;
  MIZAN_MCP_TENANT?: string;
  INTEGRATION_ALLOWED_HOSTS?: string;
}

const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const READ_REPORTS = [
  "business-pulse",
  "monday-brief",
  "request-followup",
  "inbox-manager",
  "ticket-deflector",
  "booking-status",
  "sales-followup",
  "cash-flow-snapshot",
] as const;

const memoryRate = new Map<string, number[]>();

function memoryAllowed(tenant: string, limit = 120): boolean {
  const now = Math.floor(Date.now() / 1000);
  const recent = (memoryRate.get(tenant) ?? []).filter(at => at > now - 3600);
  if (recent.length >= limit) {
    memoryRate.set(tenant, recent);
    return false;
  }
  recent.push(now);
  memoryRate.set(tenant, recent);
  return true;
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function success(value: unknown): CallToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 1);
  return { content: [{ type: "text", text: redactPII(text) }] };
}

async function limited(env: MizanMcpEnv, tenant: string, tool: string, run: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const limiter = new TenantRateLimiter({ DB: env.DB, INTEGRATION_ALLOWED_HOSTS: env.INTEGRATION_ALLOWED_HOSTS });
    const rate = await limiter.checkToolRate(tenant);
    if (!rate.allowed) return failure("Mizan tool rate limit reached. Try again later.");
    await limiter.recordToolCall(tenant);
  } catch {
    if (!memoryAllowed(tenant)) return failure("Mizan tool rate limit reached. Try again later.");
  }
  try {
    return success(await run());
  } catch (error) {
    console.error("mizan_mcp_tool_failed", {
      tool,
      name: error instanceof Error ? error.name : "unknown",
      message: error instanceof Error ? redactPII(error.message).slice(0, 200) : "unknown",
    });
    return failure("The Mizan tool could not complete the request.");
  }
}

async function runReadReport(env: MizanMcpEnv, tenant: string, report: (typeof READ_REPORTS)[number], brief = "") {
  const { runBusinessSkill } = await import("../lib/business-skills");
  const output = await runBusinessSkill({
    DB: env.DB,
    CONTACT_ENC_KEY: env.CONTACT_ENC_KEY,
    ...(env.AI ? { AI: env.AI } : {}),
    ...(env.PRIMARY_LLM ? { PRIMARY_LLM: env.PRIMARY_LLM } : {}),
  }, tenant, report, brief, new Date());
  return { report, output: redactPII(output) };
}

function createServer(env: MizanMcpEnv, tenant: string): McpServer {
  const server = new McpServer({ name: "mizan-voice", version: "0.1.0" });
  registerPublicTools(server);

  server.registerTool("mizan_business_summary", {
    title: "Mizan business summary",
    description: "Read tenant-scoped counts for requests, opportunities, tasks and customers. Returns no contact PII.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => limited(env, tenant, "mizan_business_summary",
    () => businessSummary({ DB: env.DB, CONTACT_ENC_KEY: env.CONTACT_ENC_KEY }, tenant)));

  server.registerTool("mizan_search_knowledge", {
    title: "Search Mizan knowledge",
    description: "Search this tenant's approved knowledge entries and call metadata. Results are tenant-scoped and redacted.",
    inputSchema: z.object({
      query: z.string().trim().min(2).max(120),
      scope: z.enum(["all", "knowledge", "calls"]).default("all"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ query, scope }) => limited(env, tenant, "mizan_search_knowledge", async () => {
    const hits = await searchClientData(env.DB, tenant, query, scope);
    return hits.map(hit => ({ ...hit, title: redactPII(hit.title), detail: redactPII(hit.detail) }));
  }));

  server.registerTool("mizan_list_requests", {
    title: "List Mizan requests",
    description: "List recent customer service requests for this tenant, optionally filtered by status. Message text is redacted.",
    inputSchema: z.object({
      status: z.enum(["open", "in_progress", "closed", "cancelled"]).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ status }) => limited(env, tenant, "mizan_list_requests", async () => {
    const rows = await listTenantRequests(env.DB, tenant, status);
    return rows.map(row => {
      const item = row as Record<string, unknown>;
      return {
        ...item,
        subject: typeof item.subject === "string" ? redactPII(item.subject) : item.subject,
        message: typeof item.message === "string" ? redactPII(item.message) : item.message,
      };
    });
  }));

  server.registerTool("mizan_list_tasks", {
    title: "List Mizan tasks",
    description: "List this tenant's follow-up tasks, optionally filtered by status. Task text is redacted.",
    inputSchema: z.object({
      status: z.enum(["open", "in_progress", "done", "cancelled"]).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ status }) => limited(env, tenant, "mizan_list_tasks", async () => {
    const result = await listTasks({ DB: env.DB, CONTACT_ENC_KEY: env.CONTACT_ENC_KEY }, tenant, status);
    return {
      available: result.available,
      tasks: result.tasks.map(row => {
        const item = row as Record<string, unknown>;
        return {
          ...item,
          title: typeof item.title === "string" ? redactPII(item.title) : item.title,
          details: typeof item.details === "string" ? redactPII(item.details) : item.details,
        };
      }),
    };
  }));

  server.registerTool("mizan_run_report", {
    title: "Run a Mizan report",
    description: "Run one approved read-only business report for this tenant. This tool cannot create or update records.",
    inputSchema: z.object({
      report: z.enum(READ_REPORTS),
      brief: z.string().max(2000).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ report, brief }) => limited(env, tenant, "mizan_run_report",
    () => runReadReport(env, tenant, report, brief ?? "")));

  server.registerTool("mizan_booking_status", {
    title: "Mizan booking status",
    description: "Read this tenant's recent booking operations and confirmation status. Read-only and tenant-scoped.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => limited(env, tenant, "mizan_booking_status",
    () => runReadReport(env, tenant, "booking-status")));

  server.registerTool("mizan_cash_flow", {
    title: "Mizan cash flow",
    description: "Read a tenant-scoped cash-flow snapshot. Read-only; it cannot move money or create records.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => limited(env, tenant, "mizan_cash_flow",
    () => runReadReport(env, tenant, "cash-flow-snapshot")));

  server.registerTool("mizan_knowledge_gaps", {
    title: "Mizan knowledge gaps",
    description: "List the tenant's repeated unanswered questions that need an approved knowledge answer. Read-only.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => limited(env, tenant, "mizan_knowledge_gaps",
    () => runReadReport(env, tenant, "ticket-deflector")));

  return server;
}

function bearer(request: Request): string | null {
  const match = /^Bearer\s+(\S+)$/iu.exec((request.headers.get("Authorization") ?? "").trim());
  return match?.[1] ?? null;
}

function jsonError(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

export async function mcpApi(request: Request, env: MizanMcpEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp") return null;

  const expected = env.MIZAN_MCP_TOKEN ?? "";
  const supplied = bearer(request);
  // Fail-closed: the private surface requires a bearer token on every request.
  // Without one the request must be rejected (401), never downgraded to the
  // public toolset — missing auth is never accepted, and a missing/mis-sized
  // MIZAN_MCP_TOKEN denies access even when a token is supplied.
  if (!supplied) return jsonError(401, "Unauthorized", { "WWW-Authenticate": 'Bearer realm="mizan"' });
  if (expected.length < 32 || !timingSafeEqual(supplied, expected)) {
    return jsonError(401, "Unauthorized", { "WWW-Authenticate": 'Bearer realm="mizan"' });
  }
  const authorized = true;
  const tenant = (env.MIZAN_MCP_TENANT || "mizan-hq").trim();
  if (authorized && !TENANT_SLUG.test(tenant)) return jsonError(503, "MCP tenant is not configured");

  const handler = createMcpHandler(() => authorized ? createServer(env, tenant) : createPublicServer(), {
    route: "/mcp",
    legacy: "stateless",
    responseMode: "auto",
    maxRequestBodySize: 64 * 1024,
    allowedHostnames: ["mizanconsult.com", "www.mizanconsult.com", "localhost", "127.0.0.1"],
    allowedOriginHostnames: ["mizanconsult.com", "www.mizanconsult.com", "localhost", "127.0.0.1"],
    corsOptions: {
      origin: "https://mizanconsult.com",
      methods: "GET, POST, DELETE, OPTIONS",
      headers: "Content-Type, Authorization, mcp-session-id, mcp-protocol-version",
      exposeHeaders: "mcp-session-id",
    },
    ...(authorized ? { authContext: { props: { tenantSlug: tenant } } } : {}),
    onerror: error => console.error("mizan_mcp_error", {
      name: error.name,
      message: redactPII(error.message).slice(0, 200),
    }),
  });
  return handler.fetch(request);
}
