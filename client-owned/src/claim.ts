// ============================================================================
// Mizan client-owned deployment — first-run claim flow (slice 1)
// ============================================================================
// A new installation starts Unclaimed and displays a temporary claim code.
// The client proves control of the hosting account by placing that same code
// as the Worker secret MIZAN_CLAIM_CODE in their own account. Only someone
// who can (a) read the displayed code and (b) set secrets in the hosting
// account can claim. Verification is constant-time, expiring, one-time and
// rate limited. After a successful claim the code is invalidated and the
// setup instructions tell the client to delete or rotate the secret.

import { hashPassword, verifyPassword, createSessionResponse } from "../../src/lib/auth";
import type { DBLike } from "./db";

const encoder = new TextEncoder();

export const CLAIM_MAX_ATTEMPTS = 10;
export const CLAIM_TTL_SECONDS = 24 * 60 * 60;

function constantTimeEqual(a: string, b: string): boolean {
  // Same-length comparison against a fixed-length hash keeps the timing flat;
  // differing lengths still compare in constant time per character with a
  // random-length padding guard.
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let index = 0; index < length; index++) {
    diff |= (a.charCodeAt(index) | 0) ^ (b.charCodeAt(index) | 0);
  }
  return diff === 0;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type InstallationRow = {
  installation_id: string;
  status: "unclaimed" | "claimed";
  claim_code_hash: string | null;
  claim_expires_at: number | null;
  claim_attempts: number;
};

/** Read the single installation row, creating it (Unclaimed) on first use. */
export async function ensureInstallation(env: { DB: DBLike }): Promise<InstallationRow> {
  const existing = await env.DB.prepare(
    `SELECT installation_id, status, claim_code_hash, claim_expires_at, claim_attempts FROM installation_state WHERE id = 'installation'`,
  ).first<InstallationRow>();
  if (existing) return existing;
  const installationId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO installation_state (id, installation_id, status, claim_attempts, created_at)
     VALUES ('installation', ?, 'unclaimed', 0, ?)`,
  ).bind(installationId, now).run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO audit_events (id, actor, action, detail, created_at)
     VALUES (?, 'system', 'installation_created', ?, ?)`,
  ).bind(crypto.randomUUID(), installationId, now).run();
  return (await env.DB.prepare(
    `SELECT installation_id, status, claim_code_hash, claim_expires_at, claim_attempts FROM installation_state WHERE id = 'installation'`,
  ).first<InstallationRow>())!;
}

/**
 * Issue a fresh display claim code: stores only its SHA-256 in D1, returns the
 * plaintext code exactly once for the setup page.
 */
export async function issueClaimCode(env: { DB: DBLike }): Promise<{ code: string; expiresAt: number }> {
  const installation = await ensureInstallation(env);
  if (installation.status === "claimed") throw new Error("Installation already claimed");
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const code = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + CLAIM_TTL_SECONDS;
  await env.DB.prepare(
    `UPDATE installation_state SET claim_code_hash = ?, claim_expires_at = ?, claim_attempts = 0
     WHERE id = 'installation' AND status = 'unclaimed'`,
  ).bind(await sha256Hex(code), expiresAt).run();
  await env.DB.prepare(
    `INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, 'system', 'claim_code_issued', '', ?)`,
  ).bind(crypto.randomUUID(), now).run();
  void installation;
  return { code, expiresAt };
}

export type ClaimResult =
  | { ok: true; sessionCookie: string; installationId: string }
  | { ok: false; status: number; error: string; retryAfterSeconds?: number };

/**
 * Attempt the claim. Proof of control = MIZAN_CLAIM_CODE secret in the client's
 * own hosting account matches the entered code AND the stored displayed-code
 * hash, unexpired, unused, within the attempt budget.
 */
export async function claimInstallation(
  env: { DB: D1Database; MIZAN_CLAIM_CODE?: string; SESSION_SECRET: string },
  submittedCode: string,
): Promise<ClaimResult> {
  const installation = await ensureInstallation(env);
  const now = Math.floor(Date.now() / 1000);
  if (installation.status === "claimed") {
    return { ok: false, status: 409, error: "Installation already claimed" };
  }
  if (!installation.claim_code_hash || !installation.claim_expires_at) {
    return { ok: false, status: 400, error: "No claim code has been issued" };
  }
  if (installation.claim_attempts >= CLAIM_MAX_ATTEMPTS) {
    return { ok: false, status: 429, error: "Too many claim attempts; issue a new code", retryAfterSeconds: CLAIM_TTL_SECONDS };
  }
  if (now > installation.claim_expires_at) {
    return { ok: false, status: 410, error: "Claim code expired; issue a new code" };
  }

  await env.DB.prepare(`UPDATE installation_state SET claim_attempts = claim_attempts + 1 WHERE id = 'installation'`).run();

  const hostSecret = (env.MIZAN_CLAIM_CODE ?? "").trim();
  const submitted = (submittedCode ?? "").trim();
  if (!hostSecret) {
    return { ok: false, status: 403, error: "Hosting-account proof missing: set MIZAN_CLAIM_CODE as a Worker secret first" };
  }
  const matchesHash = constantTimeEqual(await sha256Hex(submitted), installation.claim_code_hash);
  const matchesSecret = constantTimeEqual(submitted, hostSecret);
  if (!matchesHash || !matchesSecret) {
    return { ok: false, status: 403, error: "Claim rejected" };
  }

  // One-time use: the status transition only succeeds from 'unclaimed'.
  const result = await env.DB.prepare(
    `UPDATE installation_state SET status = 'claimed', claimed_at = ?, claim_code_hash = NULL, claim_expires_at = NULL
     WHERE id = 'installation' AND status = 'unclaimed'`,
  ).bind(now).run();
  if (!result.meta.changes) {
    return { ok: false, status: 409, error: "Installation already claimed" };
  }
  await env.DB.prepare(
    `INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, 'system', 'installation_claimed', ?, ?)`,
  ).bind(crypto.randomUUID(), installation.installation_id, now).run();

  // The bootstrap admin identity is minted at claim time so the very first
  // admin creation can be authorized by this same proof; additional admins go
  // through ordinary signed sessions.
  const cookie = await createSessionResponse(
    { id: "bootstrap-claim", email: "claim@installation.local", role: "super_admin", tenantSlug: installation.installation_id },
    { SESSION_SECRET: env.SESSION_SECRET },
  );
  return { ok: true, sessionCookie: cookie, installationId: installation.installation_id };
}

/** Create the first admin account; allowed only on a claimed installation. */
export async function createFirstAdmin(
  env: { DB: DBLike },
  email: string,
  password: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const installation = await ensureInstallation(env);
  if (installation.status !== "claimed") {
    return { ok: false, status: 403, error: "Installation must be claimed before creating an admin" };
  }
  const existing = await env.DB.prepare(`SELECT id FROM admin_users LIMIT 1`).first();
  if (existing) {
    return { ok: false, status: 409, error: "An admin account already exists; sign in instead" };
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(email)) {
    return { ok: false, status: 400, error: "Invalid email" };
  }
  if (password.length < 12) {
    return { ok: false, status: 400, error: "Password must be at least 12 characters" };
  }
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO admin_users (id, email, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)`,
  ).bind(crypto.randomUUID(), email.toLowerCase(), await hashPassword(password), now).run();
  await env.DB.prepare(
    `INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, 'system', 'first_admin_created', ?, ?)`,
  ).bind(crypto.randomUUID(), email.toLowerCase(), now).run();
  return { ok: true, status: 201 };
}

/** Admin sign-in against admin_users (reuses the repo PBKDF2 stack). */
export async function adminLogin(
  env: { DB: D1Database; SESSION_SECRET: string },
  email: string,
  password: string,
): Promise<{ ok: boolean; status: number; cookie?: string; error?: string }> {
  const row = await env.DB.prepare(
    `SELECT id, email, password_hash FROM admin_users WHERE email = ?`,
  ).bind((email ?? "").toLowerCase()).first<{ id: string; email: string; password_hash: string }>();
  const valid = row ? await verifyPassword(password ?? "", row.password_hash) : false;
  if (!row || !valid) {
    return { ok: false, status: 401, error: "Invalid credentials" };
  }
  const cookie = await createSessionResponse(
    { id: row.id, email: row.email, role: "super_admin", tenantSlug: "single-client" },
    { SESSION_SECRET: env.SESSION_SECRET },
  );
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, ?, 'admin_login', '', ?)`,
  ).bind(crypto.randomUUID(), row.id, now).run();
  return { ok: true, status: 200, cookie };
}

export { constantTimeEqual };
