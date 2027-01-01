// ============================================================================
// Central Mizan authentication through AI Hub
// ============================================================================
// AI Hub is the only identity authority: it runs Google sign-in and owns
// accounts, tenant memberships and product access. Voice never talks to
// Google and never creates a second identity system. It redeems a short-lived
// single-use authorization code server-to-server, then issues its ordinary
// signed session cookie.
//
// Hub contract (implemented in mizan-ai-hub/src/identity/routes.js):
//   GET  {hub}/auth/google/start?client_id&redirect_uri&code_challenge&state
//   POST {hub}/v1/auth/token  {client_id,client_secret,code,code_verifier,redirect_uri}
//        -> {token_type, account:{id,email,name}, tenant:{id,name,role},
//            memberships:[{tenant_id,name,role}], product:{id,access}, revision, authorized}
// The Google tokens and the client secret stay on the servers; the browser
// only carries the Hub code, which is single-use and expires in 60 seconds.

import { createSessionResponse, readCookie, type SessionUser } from "./auth";

export interface CentralAuthEnv {
  SESSION_SECRET: string;
  DB: D1Database;
  CENTRAL_AUTH_ENABLED?: string;
  MIZAN_HUB_ORIGIN?: string;
  MIZAN_HUB_CLIENT_ID?: string;
  MIZAN_HUB_CLIENT_SECRET?: string;
  /** JSON map { hubTenantId: voiceSlug }, used when no hub_tenant_links row exists. */
  MIZAN_HUB_TENANT_MAP?: string;
}

export interface CentralAuthConfig {
  hubOrigin: string;
  clientId: string;
  /** Only for a confidential Hub client; a PKCE-only client has no secret. */
  clientSecret?: string;
  redirectUri: string;
}

interface CentralIdentity {
  account?: { id?: unknown; email?: unknown; name?: unknown };
  tenant?: { id?: unknown; name?: unknown; role?: unknown };
  product?: { id?: unknown; access?: unknown };
  revision?: unknown;
  authorized?: unknown;
}

const STATE_COOKIE = "__Host-mizan_central_state";
const STATE_TTL_SECONDS = 600;
const HUB_TIMEOUT_MS = 10_000;
const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/u;

const encoder = new TextEncoder();

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

/** Only same-site paths are accepted after login; never an absolute URL. */
function safeNext(value: string | null): string {
  const next = (value || "").trim();
  return next.startsWith("/") && !next.startsWith("//") && !next.includes("\\") ? next.slice(0, 200) : "/client";
}

export function centralAuthConfig(env: CentralAuthEnv, requestUrl: URL): CentralAuthConfig | null {
  if (env.CENTRAL_AUTH_ENABLED?.trim().toLowerCase() !== "true") return null;
  const hubOrigin = (env.MIZAN_HUB_ORIGIN || "").trim().replace(/\/+$/u, "");
  const clientId = (env.MIZAN_HUB_CLIENT_ID || "").trim();
  const clientSecret = (env.MIZAN_HUB_CLIENT_SECRET || "").trim();
  if (!/^https:\/\/[^/]+/u.test(hubOrigin) || !clientId) return null;
  return { hubOrigin, clientId, ...(clientSecret ? { clientSecret } : {}), redirectUri: new URL("/auth/central/callback", requestUrl).toString() };
}

interface PendingLogin { verifier: string; state: string; next: string; exp: number; }

async function signState(secret: string, pending: PendingLogin): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify(pending)));
  return payload + "." + base64url(await hmac(secret, payload));
}

async function readState(secret: string, value: string | null): Promise<PendingLogin | null> {
  if (!value) return null;
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;
  if (!constantTimeEqual(base64url(await hmac(secret, payload)), signature)) return null;
  try {
    const pending = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload.replace(/-/gu, "+").replace(/_/gu, "/")), ch => ch.charCodeAt(0)))) as PendingLogin;
    return typeof pending.verifier === "string" && typeof pending.state === "string" && typeof pending.exp === "number" ? pending : null;
  } catch {
    return null;
  }
}

const stateCookie = (value: string, maxAge: number) =>
  `${STATE_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

/** GET /auth/central/start - redirect to AI Hub's Google sign-in. */
export async function centralAuthStart(env: CentralAuthEnv, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const config = centralAuthConfig(env, url);
  if (!config) return jsonResponse({ error: "Central authentication is not configured" }, 503);
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const pending: PendingLogin = { verifier, state, next: safeNext(url.searchParams.get("next")), exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS };
  const authorize = new URL(config.hubOrigin + "/auth/google/start");
  authorize.searchParams.set("client_id", config.clientId);
  authorize.searchParams.set("redirect_uri", config.redirectUri);
  authorize.searchParams.set("code_challenge", base64url(await sha256(verifier)));
  authorize.searchParams.set("state", state);
  return new Response(null, {
    status: 302,
    headers: {
      location: authorize.toString(),
      "set-cookie": stateCookie(await signState(env.SESSION_SECRET, pending), STATE_TTL_SECONDS),
      "cache-control": "no-store",
    },
  });
}

/** Hub tenant ids are commercial ids: the product slug is resolved server-side, never inferred. */
export async function resolveHubTenant(env: CentralAuthEnv, hubTenantId: unknown): Promise<string | null> {
  if (typeof hubTenantId !== "string" || !hubTenantId || hubTenantId.length > 128) return null;
  const row = await env.DB.prepare("SELECT tenant_slug FROM hub_tenant_links WHERE hub_tenant_id = ?")
    .bind(hubTenantId).first<{ tenant_slug: string }>();
  if (row && TENANT_SLUG.test(row.tenant_slug)) return row.tenant_slug;
  try {
    const map = JSON.parse(env.MIZAN_HUB_TENANT_MAP || "{}") as Record<string, unknown>;
    const slug = map[hubTenantId];
    if (typeof slug === "string" && TENANT_SLUG.test(slug)) return slug;
  } catch { /* an invalid map is ignored, never guessed */ }
  return null;
}

/** Hub membership role -> Voice role. Unknown roles get the least privilege. */
export function voiceRole(hubRole: unknown): SessionUser["role"] {
  // NOTE (legacy): returns the stored D1 role value 'clinic_admin' (rename needs a migration).
  if (hubRole === "owner" || hubRole === "billing_admin") return "clinic_admin";
  return "employee";
}

/**
 * Find the Voice user for a verified Hub account, or bootstrap the first one
 * of an empty tenant. An existing account is never merged by matching email:
 * only an explicit hub_account_links row links them.
 */
export async function resolveHubUser(
  env: CentralAuthEnv,
  identity: { hubAccountId: string; email: string; tenantSlug: string; hubRole: unknown }
): Promise<SessionUser | null> {
  const linked = await env.DB.prepare(
    `SELECT u.id,u.email,u.role,u.tenant_slug FROM hub_account_links l JOIN portal_users u ON u.id=l.user_id
     WHERE l.hub_account_id = ?`
  ).bind(identity.hubAccountId).first<{ id: string; email: string; role: SessionUser["role"]; tenant_slug: string }>();
  if (linked) {
    // A central account cannot silently move between tenants here.
    if (linked.tenant_slug !== identity.tenantSlug) return null;
    return { id: linked.id, email: linked.email, role: linked.role, tenantSlug: linked.tenant_slug };
  }
  const existing = await env.DB.prepare("SELECT COUNT(*) AS n FROM portal_users WHERE tenant_slug = ?")
    .bind(identity.tenantSlug).first<{ n: number }>();
  if (!existing || existing.n > 0) return null; // explicit linking required
  const id = crypto.randomUUID();
  const role = voiceRole(identity.hubRole);
  // A placeholder that no password can produce: this account signs in only through AI Hub.
  const passwordHash = "central:" + base64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES(?,?,?,?,?)")
    .bind(id, identity.tenantSlug, identity.email, passwordHash, role).run();
  await env.DB.prepare("INSERT INTO hub_account_links(hub_account_id,user_id) VALUES(?,?)")
    .bind(identity.hubAccountId, id).run();
  return { id, email: identity.email, role, tenantSlug: identity.tenantSlug };
}

/**
 * GET /auth/central/callback - redeem the Hub code and open a Voice session.
 * `fetcher` and `now` are injectable for tests.
 */
export async function centralAuthCallback(
  env: CentralAuthEnv,
  request: Request,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now
): Promise<Response> {
  const url = new URL(request.url);
  const config = centralAuthConfig(env, url);
  const clearState = { "set-cookie": stateCookie("", 0) };
  if (!config) return jsonResponse({ error: "Central authentication is not configured" }, 503, clearState);

  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  const pending = await readState(env.SESSION_SECRET, readCookie(request, STATE_COOKIE));
  if (!pending || !state || !constantTimeEqual(pending.state, state)) {
    return jsonResponse({ error: "Invalid or expired sign-in state" }, 401, clearState);
  }
  if (pending.exp < Math.floor(now() / 1000)) {
    return jsonResponse({ error: "Sign-in state expired" }, 401, clearState);
  }
  if (!code || url.searchParams.get("error")) {
    return jsonResponse({ error: "Google sign-in could not be completed" }, 401, clearState);
  }

  let identity: CentralIdentity;
  try {
    const response = await fetcher(config.hubOrigin + "/v1/auth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: config.clientId,
        ...(config.clientSecret ? { client_secret: config.clientSecret } : {}),
        code,
        code_verifier: pending.verifier,
        redirect_uri: config.redirectUri,
      }),
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    });
    if (!response.ok) return jsonResponse({ error: "Central sign-in was refused" }, 401, clearState);
    identity = await response.json() as CentralIdentity;
  } catch {
    // Never echo the Hub error body or the code into the response.
    return jsonResponse({ error: "Central identity service unavailable" }, 502, clearState);
  }

  const access = identity.product?.access;
  if (identity.authorized !== true || (access !== "active" && access !== "trial")) {
    return jsonResponse({ error: "This account has no Voice access", code: "voice_access_required" }, 403, clearState);
  }
  const accountId = identity.account?.id;
  const email = identity.account?.email;
  if (typeof accountId !== "string" || !accountId || typeof email !== "string" || !EMAIL.test(email)) {
    return jsonResponse({ error: "Invalid central identity" }, 401, clearState);
  }
  const tenantSlug = await resolveHubTenant(env, identity.tenant?.id);
  if (!tenantSlug) {
    return jsonResponse({ error: "This business is not linked to Voice yet", code: "tenant_not_linked" }, 403, clearState);
  }
  const tenant = await env.DB.prepare("SELECT status FROM tenants WHERE slug = ?").bind(tenantSlug).first<{ status: string }>();
  if (!tenant || tenant.status === "suspended") {
    return jsonResponse({ error: "This business is not active", code: "tenant_inactive" }, 403, clearState);
  }
  const user = await resolveHubUser(env, { hubAccountId: accountId, email, tenantSlug, hubRole: identity.tenant?.role });
  if (!user) {
    return jsonResponse({ error: "This account needs to be linked to Voice by its owner", code: "account_link_required" }, 403, clearState);
  }
  const revision = typeof identity.revision === "string" ? identity.revision : null;
  const session = await createSessionResponse(user, env, revision, "Lax");
  const headers = new Headers({ location: pending.next, "cache-control": "no-store" });
  headers.append("set-cookie", stateCookie("", 0));
  headers.append("set-cookie", session);
  return new Response(null, { status: 302, headers });
}
