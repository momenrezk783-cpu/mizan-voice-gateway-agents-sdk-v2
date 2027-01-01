// ============================================================================
// Mizan client-owned deployment — admin session verification (client schema)
// ============================================================================
// The production session verifier re-authorizes against the legacy multi-user
// tables, which do not exist in the client-owned schema. This wrapper performs
// the same live re-authorization against `admin_users`: a signed cookie alone
// is never sufficient — a deleted admin loses access on the next request.

import { getSessionUser, type SessionUser } from "../../src/lib/auth";
import type { DBLike } from "./db";

export async function getAdminSessionUser(
  request: Request,
  env: { SESSION_SECRET: string; DB: DBLike },
): Promise<SessionUser | null> {
  const claims = await getSessionUser(request, { SESSION_SECRET: env.SESSION_SECRET });
  if (!claims) return null;
  const current = await env.DB
    .prepare(`SELECT id, email FROM admin_users WHERE id = ?`)
    .bind(claims.id)
    .first<{ id: string; email: string }>();
  if (!current) return null;
  return { id: current.id, email: current.email, role: "super_admin", tenantSlug: "single-client" };
}
