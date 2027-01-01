// ============================================================================
// Mizan Voice Gateway — Session Authentication
// ============================================================================
// Cookie-based session using HMAC-SHA256 signed tokens.
// Session cookie: __Host-mizan_session (Secure, HttpOnly, SameSite=Strict, Path=/)

export interface SessionUser {
  id: string;
  email: string;
  // NOTE (legacy): 'clinic_admin' is the stored D1 role value (rename needs a migration).
  role: "super_admin" | "clinic_admin" | "tenant_admin" | "employee";
  tenantSlug: string;
}

const COOKIE_NAME = "__Host-mizan_session";
export function sessionToken(request: Request): string | null {
  return readCookie(request, COOKIE_NAME);
}

const SESSION_TTL = 7 * 24 * 60 * 60; // 7 days in seconds

/**
 * Extract and verify the session cookie from the request.
 * Returns the decoded SessionUser, or null if not authenticated.
 */
export async function getSessionUser(
  request: Request,
  env: { SESSION_SECRET: string; DB?: D1Database; MIZAN_ACCOUNT_ORIGIN?: string }
): Promise<SessionUser | null> {
  const cookie = sessionToken(request);
  if (!cookie) return null;

  try {
    const { revision, ...claims } = await verifyToken(cookie, env.SESSION_SECRET);
    if (!env.DB) return claims;
    // Signed claims are only a snapshot from login time. Current database
    // authorization decides: a deleted user, a suspended tenant or a changed
    // role/tenant must not keep working with stale privileges.
    const current = await env.DB.prepare(`SELECT u.id,u.email,u.role,u.tenant_slug,t.status AS tenant_status
      FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug WHERE u.id=?`)
      .bind(claims.id).first<{id:string;email:string;role:SessionUser['role'];tenant_slug:string;tenant_status:string}>();
    if (!current || current.tenant_status === 'suspended') return null;
    if (env.MIZAN_ACCOUNT_ORIGIN) {
      const revisionRow = await env.DB.prepare('SELECT revision FROM account_session_revisions WHERE user_id=?')
        .bind(claims.id).first<{ revision: string }>();
      if ((revisionRow?.revision ?? null) !== (revision ?? null)) return null;
    }
    return { id: current.id, email: current.email, role: current.role, tenantSlug: current.tenant_slug };
  } catch {
    return null;
  }
}

/**
 * Create a signed session token and set it as a cookie header.
 * `sameSite` defaults to "Strict" (password logins, same-site form post). The
 * central-auth callback MUST use "Lax": the session cookie is written in the
 * response to a cross-site redirect chain (AI Hub -> callback), and SameSite=Strict
 * cookies are not sent on the navigation that immediately follows, so the user
 * lands on the app unauthenticated and is bounced straight back to /login.
 */
export async function createSessionResponse(
  user: SessionUser,
  env: { SESSION_SECRET: string },
  revision?: string | null,
  sameSite: "Strict" | "Lax" = "Strict",
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const token = await signToken({ ...user, jti: crypto.randomUUID(), iat: now, exp: now + SESSION_TTL, ...(revision ? { revision } : {}) }, env.SESSION_SECRET);
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${SESSION_TTL}`;
}

/**
 * Generate a cookie header that clears the session.
 */
export function clearSessionCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

/**
 * Verify that the authenticated user has access to the given tenant.
 * Super admins can access any tenant. Tenant admins are scoped to their own.
 */
export function canAccessTenant(
  user: SessionUser,
  tenantSlug: string
): boolean {
  if (user.role === "super_admin") return true;
  return user.tenantSlug === tenantSlug;
}

// ---------------------------------------------------------------------------
// HMAC-SHA256 Token Implementation (Web Crypto API)
// ---------------------------------------------------------------------------

async function signToken(
  payload: SessionUser & { iat: number; exp: number; jti: string; revision?: string },
  secret: string
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const data = enc.encode(JSON.stringify(payload));
  const signature = await crypto.subtle.sign("HMAC", key, data);

  // Base64url encode
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const payloadB64 = btoa(String.fromCharCode(...enc.encode(JSON.stringify(payload))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  return `${payloadB64}.${sigB64}`;
}

async function verifyToken(
  token: string,
  secret: string
): Promise<SessionUser & { revision?: string }> {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error("Invalid token format");
  const [payloadB64, sigB64] = parts;

  // Decode only after checking token shape. Claims are trusted only after verifying the HMAC.
  const payloadBytes = Uint8Array.from(atob(payloadB64.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const payloadJson = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payloadBytes);

  // Verify signature
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  const sigBytes = Uint8Array.from(
    atob(sigB64.replace(/-/g, "+").replace(/_/g, "/")),
    (c) => c.charCodeAt(0)
  );

  const data = enc.encode(payloadJson);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, data);
  if (!valid) throw new Error("Invalid signature");

  const payload: unknown = JSON.parse(payloadJson);
  if (!payload || typeof payload !== "object") throw new Error("Invalid claims");
  const claims = payload as Partial<SessionUser> & { iat?: number; exp?: number; revision?: string };
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(claims.iat) || !Number.isInteger(claims.exp) ||
      claims.exp! <= now || claims.iat! > now + 60 ||
      claims.exp! <= claims.iat! || claims.exp! - claims.iat! > SESSION_TTL ||
      typeof claims.id !== "string" || !claims.id ||
      typeof claims.email !== "string" || !claims.email ||
      typeof claims.tenantSlug !== "string" || (claims.revision !== undefined && typeof claims.revision !== 'string') ||
      (claims.role !== "super_admin" && claims.role !== "clinic_admin" && claims.role !== "tenant_admin" && claims.role !== "employee")) {
    throw new Error("Expired or invalid session claims");
  }
  return { id: claims.id, email: claims.email, role: claims.role, tenantSlug: claims.tenantSlug, revision: claims.revision };
}

export function readCookie(request: Request, name: string): string | null {
  const cookies = request.headers.get("Cookie");
  if (!cookies) return null;

  for (const part of cookies.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/**
 * Hash a password using PBKDF2 (Web Crypto API).
 * Returns "salt:hash" in base64.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const enc = new TextEncoder();

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const hash = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: 100_000,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );

  const saltB64 = btoa(String.fromCharCode(...salt));
  const hashB64 = btoa(String.fromCharCode(...new Uint8Array(hash)));
  return `${saltB64}:${hashB64}`;
}

/**
 * Verify a password against a stored "salt:hash" string.
 */
export async function verifyPassword(
  password: string,
  stored: string
): Promise<boolean> {
  const [saltB64, hashB64] = stored.split(":");
  if (!saltB64 || !hashB64) return false;

  const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
  const enc = new TextEncoder();

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const hash = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: 100_000,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );

  const computedB64 = btoa(String.fromCharCode(...new Uint8Array(hash)));
  return computedB64 === hashB64;
}
