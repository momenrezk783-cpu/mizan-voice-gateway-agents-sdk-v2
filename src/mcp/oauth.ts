// OAuth 2.1 resource-server hardening for the private MCP surface (S3).
//
// This module only VALIDATES access tokens — it never issues them and never
// calls the authorization server beyond reading its JWKS. Everything fails
// closed: a JWT is rejected unless an issuer is configured, a signature or
// claim mismatch is a 401, and a missing scope is a 403. The tenant for JWT
// auth comes exclusively from the token's `tenantSlug` claim — never from
// request params or headers. The legacy opaque bearer path (MIZAN_MCP_TOKEN)
// keeps full access until real token issuance exists.

import { timingSafeEqual } from "../lib/secure-compare";

export interface MizanMcpEnv {
  MIZAN_MCP_TOKEN?: string;
  MIZAN_MCP_TENANT?: string;
  MIZAN_MCP_OAUTH_ISSUER?: string;
  MIZAN_MCP_OAUTH_AUDIENCE?: string;
  MIZAN_MCP_DISABLED?: string;
  /** Test/alternate-runtime injection point for the JWKS fetcher (defaults to global fetch). */
  MIZAN_MCP_OAUTH_JWKS_FETCH?: (url: string) => Promise<Response>;
  DB?: unknown;
}

export type OAuthDecision =
  | { ok: true; tenant: string; via: "bearer" | "jwt"; fullAccess: boolean }
  | { ok: false; response: Response };

const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const REQUIRED_SCOPE = "mizan:read";
const SCOPES_SUPPORTED = [REQUIRED_SCOPE] as const;
const JWKS_TTL_MS = 600_000;
const JWKS_CACHE_MAX = 4;
const JWKS_KEYS_MAX = 16;
const ACCEPTED_ALGS = new Set(["ES256", "RS256"]);

interface CachedJwks {
  keys: JsonWebKey[];
  fetchedAt: number;
}

const jwksCache = new Map<string, CachedJwks>();

export function isD1Usable(db: unknown): boolean {
  return typeof db === "object" && db !== null && typeof (db as { prepare?: unknown }).prepare === "function";
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function revoked(db: unknown, token: string): Promise<boolean> {
  // Fail closed: if a usable D1 binding is present but the check throws, the
  // token must be denied. A binding that is not a D1 instance at all (no
  // prepare) means the revocation store was never wired in this deployment,
  // so there is nothing to consult — production always binds DB.
  if (!isD1Usable(db)) return false;
  const hash = await sha256Hex(token);
  const row = await (db as { prepare: (sql: string) => { bind: (...args: unknown[]) => { first: () => Promise<unknown> } } })
    .prepare("SELECT token_hash FROM mcp_token_revocations WHERE token_hash = ?")
    .bind(hash)
    .first();
  return row != null;
}

function b64urlJson(segment: string): Record<string, unknown> | null {
  try {
    const padded = segment.replace(/-/gu, "+").replace(/_/gu, "/");
    const bytes = Uint8Array.from(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)), ch => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sigBytes(segment: string): Uint8Array | null {
  try {
    const padded = segment.replace(/-/gu, "+").replace(/_/gu, "/");
    return Uint8Array.from(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)), ch => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function audMatches(claim: unknown, audience: string): boolean {
  if (typeof claim === "string") return claim === audience;
  if (Array.isArray(claim)) return claim.some(item => item === audience);
  return false;
}

async function importVerificationKey(jwk: JsonWebKey, alg: string): Promise<CryptoKey> {
  if (alg === "ES256") {
    return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  }
  return crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}

async function fetchJwks(issuer: string, env: MizanMcpEnv): Promise<CachedJwks | null> {
  const cached = jwksCache.get(issuer);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < JWKS_TTL_MS) return cached;

  const url = `${issuer.replace(/\/+$/u, "")}/.well-known/jwks.json`;
  const doFetch = env.MIZAN_MCP_OAUTH_JWKS_FETCH ?? fetch;
  const res = await doFetch(url);
  if (!res.ok) throw new Error("jwks_fetch_failed");
  const body = (await res.json()) as { keys?: unknown };
  const keys = Array.isArray(body.keys)
    ? body.keys.filter((key): key is JsonWebKey =>
        typeof key === "object" && key !== null && typeof (key as { kty?: unknown }).kty === "string",
      ).slice(0, JWKS_KEYS_MAX)
    : [];
  if (keys.length === 0) throw new Error("jwks_empty");
  const entry: CachedJwks = { keys, fetchedAt: now };
  // Bounded cache: drop the oldest entry when at capacity.
  if (jwksCache.size >= JWKS_CACHE_MAX) {
    const oldest = [...jwksCache.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)[0]?.[0];
    if (oldest !== undefined) jwksCache.delete(oldest);
  }
  jwksCache.set(issuer, entry);
  return entry;
}

async function validateJwt(token: string, env: MizanMcpEnv): Promise<OAuthDecision> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, response: unauthorized() };
  const header = b64urlJson(parts[0]);
  const claims = b64urlJson(parts[1]);
  const signature = sigBytes(parts[2]);
  if (!header || !claims || !signature) return { ok: false, response: unauthorized() };

  const issuer = (env.MIZAN_MCP_OAUTH_ISSUER ?? "").trim();
  const audience = (env.MIZAN_MCP_OAUTH_AUDIENCE ?? "").trim();
  // No issuer configured → JWTs are rejected; the opaque path stays authoritative.
  if (!issuer || !audience) return { ok: false, response: unauthorized() };
  if (header.alg !== undefined && !ACCEPTED_ALGS.has(String(header.alg))) {
    return { ok: false, response: unauthorized() };
  }

  let jwks: CachedJwks;
  try {
    const fetched = await fetchJwks(issuer, env);
    if (!fetched) return { ok: false, response: unauthorized() };
    jwks = fetched;
  } catch {
    return { ok: false, response: unauthorized() };
  }

  const kid = typeof (header as { kid?: unknown }).kid === "string" ? (header as { kid: string }).kid : null;
  const candidates = jwks.keys.filter(jwk =>
    kid === null ? jwks.keys.length === 1 : (jwk as JsonWebKey & { kid?: string }).kid === kid,
  );
  if (candidates.length === 0) return { ok: false, response: unauthorized() };

  const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const alg = String(header.alg ?? "ES256");
  let verified = false;
  for (const jwk of candidates) {
    try {
      const key = await importVerificationKey(jwk, alg);
      verified = await crypto.subtle.verify(
        alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5",
        key,
        signature as unknown as ArrayBuffer,
        data,
      );
      if (verified) break;
    } catch {
      verified = false;
    }
  }
  if (!verified) return { ok: false, response: unauthorized() };

  // Standard claims: issuer, audience, expiry (fail closed on any mismatch).
  if (claims.iss !== issuer) return { ok: false, response: unauthorized() };
  if (!audMatches(claims.aud, audience)) return { ok: false, response: unauthorized() };
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = typeof claims.exp === "number" ? claims.exp : Number.NaN;
  if (!Number.isFinite(exp) || nowSec >= exp) return { ok: false, response: unauthorized() };

  // Tenant comes ONLY from the token claim — never from request params/headers.
  const tenant = typeof claims.tenantSlug === "string" ? claims.tenantSlug.trim() : "";
  if (!TENANT_SLUG.test(tenant)) return { ok: false, response: unauthorized() };

  // Scope enforcement: space-separated (or array) scope claim must include mizan:read.
  const rawScopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/u) : claims.scope;
  const scopes = Array.isArray(rawScopes) ? rawScopes.filter((s): s is string => typeof s === "string") : [];
  if (!scopes.includes(REQUIRED_SCOPE)) {
    return { ok: false, response: jsonError(403, "Forbidden") };
  }
  return { ok: true, tenant, via: "jwt", fullAccess: false };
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

function unauthorized(): Response {
  return jsonError(401, "Unauthorized");
}

function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every(part => /^[A-Za-z0-9_-]+$/u.test(part));
}

export function resourceMetadata(request: Request, env: MizanMcpEnv): Response {
  const origin = new URL(request.url).origin;
  const issuer = (env.MIZAN_MCP_OAUTH_ISSUER ?? "").trim();
  const body = {
    resource: `${origin}/mcp`,
    resource_metadata: `${origin}/.well-known/oauth-protected-resource`,
    ...(issuer ? { authorization_servers: [issuer] } : {}),
    scopes_supported: [...SCOPES_SUPPORTED],
    bearer_methods: ["header"],
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function wwwAuthenticateValue(request: Request, env: MizanMcpEnv): string {
  const origin = new URL(request.url).origin;
  const meta = `${origin}/.well-known/oauth-protected-resource`;
  const issuer = (env.MIZAN_MCP_OAUTH_ISSUER ?? "").trim();
  const params = [`realm="mizan"`, `resource_metadata="${meta}"`];
  if (issuer) params.push(`authorization_servers="${issuer}"`);
  return `Bearer ${params.join(", ")}`;
}

export async function authenticateMcp(request: Request, env: MizanMcpEnv): Promise<OAuthDecision> {
  // Global kill switch: the whole private surface returns 503.
  if ((env.MIZAN_MCP_DISABLED ?? "").trim() === "1") {
    return { ok: false, response: jsonError(503, "MCP is temporarily disabled") };
  }

  const match = /^Bearer\s+(\S+)$/iu.exec((request.headers.get("Authorization") ?? "").trim());
  const token = match?.[1] ?? null;
  if (!token) {
    return { ok: false, response: jsonError(401, "Unauthorized", { "WWW-Authenticate": wwwAuthenticateValue(request, env) }) };
  }

  // Revocation kill list: deny any token whose SHA-256 hash is listed; a
  // database failure with a usable D1 binding fails closed (401).
  try {
    if (await revoked(env.DB, token)) {
      return { ok: false, response: jsonError(401, "Unauthorized", { "WWW-Authenticate": wwwAuthenticateValue(request, env) }) };
    }
  } catch {
    return { ok: false, response: jsonError(401, "Unauthorized", { "WWW-Authenticate": wwwAuthenticateValue(request, env) }) };
  }

  if (looksLikeJwt(token)) {
    const decision = await validateJwt(token, env);
    if (decision.ok) return decision;
    // A JWT-shaped token without a configured issuer is rejected too.
    return { ok: false, response: decision.response };
  }

  // Legacy opaque bearer path: unchanged fail-closed gate, full access.
  const expected = (env.MIZAN_MCP_TOKEN ?? "").trim();
  if (expected.length < 32 || !timingSafeEqual(token, expected)) {
    return { ok: false, response: jsonError(401, "Unauthorized", { "WWW-Authenticate": wwwAuthenticateValue(request, env) }) };
  }
  const tenant = (env.MIZAN_MCP_TENANT || "mizan-hq").trim();
  if (!TENANT_SLUG.test(tenant)) return { ok: false, response: jsonError(503, "MCP tenant is not configured") };
  return { ok: true, tenant, via: "bearer", fullAccess: true };
}
