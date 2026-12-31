// ============================================================================
// Mizan client-owned deployment — Worker entrypoint (slice 1)
// ============================================================================
// One Worker inside the CLIENT's own Cloudflare account serving:
//   - /healthz                  non-sensitive health
//   - /setup/*                  claim flow + first admin
//   - /admin/*                  admin APIs (session-authenticated)
//   - /webhooks/:channel        channel webhook intake (queued)
//   - scheduled (cron)          health, retention and claim-expiry checks
//   - queue consumer            message/media processing off webhook path
//
// No vendor destinations: nothing here calls out to the vendor. No tenant
// registry: this installation IS the tenant. D1 is the durable source of
// truth; the Durable Object only coordinates.

import { ensureInstallation, issueClaimCode, claimInstallation, createFirstAdmin, adminLogin } from "./claim";
import { storeCredential, readCredential } from "./credentials";
import { getSessionUser } from "../../src/lib/auth";
import { runCron, processQueueMessage } from "./maintenance";
import { processClientQueueMessage } from "./client-queue";
import { recordWebhookSuccess } from "./ops";
import { handleAdminRoutes as handleSlice3AdminRoutes } from "./slice3-routes";
import { handleSetupRoutes, handleAdminRoutes, handleChannelWebhook, serveLanding } from "./slice2-routes";
import type { RouteEnv } from "./slice2-routes";

export interface ClientEnv {
  DB: D1Database;
  SESSION_SECRET: string;
  MASTER_KEY: string;
  MIZAN_CLAIM_CODE?: string;
  MIZAN_QUEUE: Queue;
  CONVERSATION_COORDINATOR: DurableObjectNamespace;
  RETENTION_DAYS?: string;
  VERSION?: string;
  // --- slice 3 (all optional, client-configured) ---
  MIZAN_LICENSE_ENDPOINT?: string;   // ONLY vendor outbound destination #1
  MIZAN_UPDATE_ENDPOINT?: string;    // ONLY vendor outbound destination #2
  MIZAN_RELEASE_PUBLIC_KEY?: string; // pinned vendor release verify key (base64 SPKI)
  BACKUPS?: {
    put(key: string, value: ArrayBuffer | string): Promise<unknown>;
    get(key: string): Promise<{ body: ReadableStream; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  };
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>; // test seam
}

const encoder = new TextEncoder();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

async function handleSetup(request: Request, env: ClientEnv, url: URL): Promise<Response> {
  const installation = await ensureInstallation(env);

  if (request.method === "GET" && url.pathname === "/setup/status") {
    return json({
      status: installation.status,
      claimCodeExpiresAt: installation.claim_expires_at,
      // The plaintext claim code is never returned again after issuance.
    });
  }

  if (request.method === "POST" && url.pathname === "/setup/claim-code") {
    const { code, expiresAt } = await issueClaimCode(env);
    return json({ claimCode: code, expiresAt });
  }

  if (request.method === "POST" && url.pathname === "/setup/claim") {
    const body = (await request.json().catch(() => ({}))) as { code?: string };
    const result = await claimInstallation(env, body.code ?? "");
    if (!result.ok) {
      return json({ error: result.error }, result.status,
        result.retryAfterSeconds ? { "Retry-After": String(result.retryAfterSeconds) } : {});
    }
    return json(
      { claimed: true, installationId: result.installationId, next: ["Set MASTER_KEY secret", "Create first admin", "Rotate or delete MIZAN_CLAIM_CODE"] },
      200,
      { "Set-Cookie": result.sessionCookie },
    );
  }

  if (request.method === "POST" && url.pathname === "/setup/admin") {
    const body = (await request.json().catch(() => ({}))) as { email?: string; password?: string };
    const result = await createFirstAdmin(env, body.email ?? "", body.password ?? "");
    if (!result.ok) return json({ error: result.error }, result.status);
    return json({ created: true }, 201);
  }

  return json({ error: "not found" }, 404);
}

async function handleAdmin(request: Request, env: ClientEnv, url: URL): Promise<Response> {
  if (request.method === "POST" && url.pathname === "/admin/login") {
    const body = (await request.json().catch(() => ({}))) as { email?: string; password?: string };
    const result = await adminLogin(env, body.email ?? "", body.password ?? "");
    if (!result.ok) return json({ error: result.error }, result.status);
    return json({ authenticated: true }, 200, { "Set-Cookie": result.cookie! });
  }

  const user = await getSessionUser(request, { SESSION_SECRET: env.SESSION_SECRET, DB: env.DB });
  if (!user) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET" && url.pathname === "/admin/me") {
    return json({ id: user.id, email: user.email });
  }

  if (request.method === "PUT" && url.pathname.startsWith("/admin/credentials/")) {
    const credentialType = url.pathname.split("/").pop()!;
    const body = (await request.json().catch(() => ({}))) as { value?: string };
    if (!body.value) return json({ error: "missing credential value" }, 400);
    const installation = await ensureInstallation(env);
    await storeCredential(env, installation.installation_id, credentialType, body.value);
    await env.DB.prepare(
      `INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, ?, 'credential_stored', ?, ?)`,
    ).bind(crypto.randomUUID(), user.id, credentialType, Math.floor(Date.now() / 1000)).run();
    return json({ stored: true, type: credentialType }, 201);
  }

  if (request.method === "HEAD" && url.pathname.startsWith("/admin/credentials/")) {
    // Existence check only — never returns the plaintext.
    const credentialType = url.pathname.split("/").pop()!;
    const installation = await ensureInstallation(env);
    const value = await readCredential(env, installation.installation_id, credentialType);
    return new Response(null, { status: value === null ? 404 : 200 });
  }

  return json({ error: "not found" }, 404);
}

async function handleWebhook(request: Request, env: ClientEnv, url: URL): Promise<Response> {
  const channel = url.pathname.split("/").pop()!;
  const payload = (await request.json().catch(() => null)) as
    | { conversationId?: string; externalId?: string | null; body?: string; occurredAt?: number }
    | null;
  if (!payload?.conversationId || typeof payload.body !== "string") {
    return json({ error: "invalid webhook payload" }, 400);
  }
  // Acknowledge immediately; processing happens on the queue so the webhook
  // response time never depends on storage work.
  await env.MIZAN_QUEUE.send({
    type: "process_message",
    channel,
    conversationId: payload.conversationId,
    externalId: payload.externalId ?? null,
    body: payload.body,
    occurredAt: payload.occurredAt ?? Math.floor(Date.now() / 1000),
  });
  return json({ queued: true }, 202);
}

/** Slice 2/3 route handlers expect the installation id; resolve it once here. */
async function withInstallationId(env: ClientEnv): Promise<ClientEnv & { INSTALLATION_ID: string }> {
  const installation = await ensureInstallation(env);
  return { ...env, INSTALLATION_ID: installation.installation_id };
}

async function verifySession(request: Request, env: ClientEnv): Promise<Response | null> {
  const user = await getSessionUser(request, { SESSION_SECRET: env.SESSION_SECRET, DB: env.DB });
  return user ? null : json({ error: "unauthorized" }, 401);
}

export default {
  async fetch(request: Request, env: ClientEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      // Non-sensitive: no client content, no identifiers beyond claim state.
      let dbReachable = false;
      try {
        await env.DB.prepare(`SELECT 1 AS ok`).first();
        dbReachable = true;
      } catch {
        dbReachable = false;
      }
      let status: string;
      try {
        status = (await ensureInstallation(env)).status;
      } catch {
        return json({ status: "degraded", database: false, version: env.VERSION ?? "client-owned-slice-1" }, 503);
      }
      return json(
        { status: dbReachable ? "ok" : "degraded", database: dbReachable, installation: status, version: env.VERSION ?? "client-owned-slice-1" },
        dbReachable ? 200 : 503,
      );
    }

    if (url.pathname === "/" || url.pathname === "/landing") {
      const landing = serveLanding(url);
      if (landing) return landing;
    }

    if (url.pathname.startsWith("/setup/wizard") || url.pathname.startsWith("/setup/checklist") || url.pathname.startsWith("/setup/business-profile")) {
      return handleSetupRoutes(request, await withInstallationId(env), url, async (req) => {
        const user = await getSessionUser(req, { SESSION_SECRET: env.SESSION_SECRET, DB: env.DB });
        return user !== null;
      });
    }
    if (url.pathname.startsWith("/setup/")) return handleSetup(request, env, url);
    if (url.pathname.startsWith("/admin/")) {
      const routeEnv = await withInstallationId(env);
      const verify = async (req: Request) => {
        const user = await getSessionUser(req, { SESSION_SECRET: env.SESSION_SECRET, DB: env.DB });
        return user !== null;
      };
      const slice2 = await handleAdminRoutes(request, routeEnv, url, verify);
      if (slice2.status !== 404) return slice2;
      const slice3 = await handleSlice3AdminRoutes(request, routeEnv, url, verify);
      if (slice3.status !== 404) return slice3;
      return handleAdmin(request, env, url);
    }
    if (url.pathname.startsWith("/webhooks/")) {
      const channel = url.pathname.split("/").pop()!;
      if (channel === "messenger" || channel === "whatsapp") {
        // Meta signature/challenge verification inside the handler.
        const result = await handleChannelWebhook(request, await withInstallationId(env), url, channel);
        if (result.status < 400) await recordWebhookSuccess(env.DB);
        return result;
      }
      const unauthorized = await verifyWebhook(request, env, url);
      if (unauthorized) return unauthorized;
      return handleWebhook(request, env, url);
    }

    return json({ error: "not found" }, 404);
  },

  async scheduled(_event: ScheduledController, env: ClientEnv): Promise<void> {
    await runCron(env);
  },

  async queue(batch: MessageBatch, env: ClientEnv): Promise<void> {
    for (const message of batch.messages) {
      const body = message.body as { type: string; [key: string]: unknown } | null | undefined;
      try {
        if (!body || typeof body.type !== "string") throw new Error("invalid queue message body");
        await processClientQueueMessage(env, body);
      } catch (error) {
        const now = Math.floor(Date.now() / 1000);
        await env.DB.prepare(
          `INSERT INTO failed_jobs (id, job_type, payload, error, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(
          crypto.randomUUID(),
          String(body?.type ?? "unknown"),
          JSON.stringify(body),
          error instanceof Error ? error.message : String(error),
          message.attempts,
          now,
        ).run();
        if (message.attempts >= 3) message.ack();
        else message.retry();
      }
    }
  },
} satisfies ExportedHandler<ClientEnv>;

/**
 * Webhook authenticity: the client stores a per-channel webhook token as an
 * encrypted credential; callers present it as a Bearer token. Wrong token
 * fails closed. (Channel-specific signature schemes arrive with slice 2.)
 */
async function verifyWebhook(request: Request, env: ClientEnv, url: URL): Promise<Response | null> {
  const channel = url.pathname.split("/").pop()!;
  const installation = await ensureInstallation(env);
  const expected = await readCredential(env, installation.installation_id, `webhook:${channel}`);
  // A channel with no configured token rejects everything (fail closed).
  if (!expected) return json({ error: "webhook channel not configured" }, 404);
  const presented = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/iu, "");
  const a = encoder.encode(presented);
  const b = encoder.encode(expected);
  if (a.length !== b.length) return json({ error: "unauthorized" }, 401);
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a[index]! ^ b[index]!;
  if (diff !== 0) return json({ error: "unauthorized" }, 401);
  return null;
}

void verifySession;
