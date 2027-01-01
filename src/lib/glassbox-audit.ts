// Sanitized audit projection over the existing append-only company_audit ledger.
//
// Raw actor identifiers (portal user IDs / emails), task briefs, results and
// token/credential fields are never projected. An actor is reduced to a fixed
// role label (or system when the trigger wrote the row) and a per-tenant
// pseudonymous audit id is derived from the immutable sequence number.

import type { SessionUser } from './auth';
import { glassboxTenantScope } from './glassbox-execution';

export const AUDIT_SCHEMA_VERSION = 'glassbox.audit.v1' as const;
const ROLES = new Set(['super_admin', 'clinic_admin', 'tenant_admin', 'employee']);
const STATE = /^[a-z][a-z0-9_.-]{0,40}$/;
const TASK_ID = /^[A-Za-z0-9_.:-]{1,160}$/;

export interface SanitizedAuditRecord {
  audit_id: string;
  tenant_scope: string;
  execution_id: string | null;
  state: string;
  actor_role: 'system' | 'super_admin' | 'clinic_admin' | 'employee' | 'unknown';
  occurred_at: string;
  source: 'company_audit';
}

export interface AuditEvidence {
  schema_version: typeof AUDIT_SCHEMA_VERSION;
  tenant_scope: string;
  generated_at: string;
  source_status: 'available' | 'unavailable';
  records: SanitizedAuditRecord[] | null;
  truncated: boolean;
}

async function auditId(tenant: string, seq: number): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([AUDIT_SCHEMA_VERSION, tenant, String(seq)].join('\u001f')));
  return 'aud_' + Array.from(new Uint8Array(bytes).slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

export async function auditEvidence(
  env: { DB: D1Database },
  user: SessionUser,
  admin: boolean,
  requestedTenant: string | null,
  options: { limit?: number; before?: number | null } = {},
): Promise<AuditEvidence | null> {
  const tenant = await glassboxTenantScope(env.DB, user, admin, requestedTenant);
  if (!tenant) return null;
  const limit = Number.isSafeInteger(options.limit) && options.limit! > 0 && options.limit! <= 200 ? options.limit! : 50;
  const before = Number.isSafeInteger(options.before) && options.before! > 0 ? options.before! : Math.floor(Date.now() / 1000);
  try {
    const rows = (await env.DB.prepare(`SELECT seq,task_id,state,actor,at FROM company_audit
      WHERE tenant_slug=? AND at<=? ORDER BY at DESC,seq DESC LIMIT ?`).bind(tenant, before, limit + 1)
      .all<{ seq: number; task_id: string; state: string; actor: string | null; at: number }>()).results;
    const page = rows.slice(0, limit);
    const actorIds = [...new Set(page.map(row => row.actor).filter((id): id is string => typeof id === 'string' && id.length > 0))];
    const roles = new Map<string, string>();
    if (actorIds.length) {
      try {
        const placeholders = actorIds.map(() => '?').join(',');
        const users = (await env.DB.prepare(`SELECT id,role FROM portal_users WHERE tenant_slug=? AND id IN (${placeholders})`)
          .bind(tenant, ...actorIds).all<{ id: string; role: string }>()).results;
        for (const item of users) if (ROLES.has(item.role)) roles.set(item.id, item.role);
      } catch { /* actor role stays unknown, never raw */ }
    }
    const records: SanitizedAuditRecord[] = [];
    for (const row of page) {
      const occurred = new Date(row.at * 1000).toISOString();
      const actorRole: SanitizedAuditRecord['actor_role'] = row.actor === null || row.actor === ''
        ? 'system'
        : (roles.get(row.actor) as SanitizedAuditRecord['actor_role'] | undefined) ?? 'unknown';
      records.push({
        audit_id: await auditId(tenant, row.seq),
        tenant_scope: tenant,
        execution_id: TASK_ID.test(row.task_id) ? 'task:' + row.task_id : null,
        state: typeof row.state === 'string' && STATE.test(row.state) ? row.state : 'unknown',
        actor_role: actorRole,
        occurred_at: occurred,
        source: 'company_audit',
      });
    }
    return {
      schema_version: AUDIT_SCHEMA_VERSION,
      tenant_scope: tenant,
      generated_at: new Date().toISOString(),
      source_status: 'available',
      records,
      truncated: rows.length > limit,
    };
  } catch {
    return {
      schema_version: AUDIT_SCHEMA_VERSION,
      tenant_scope: tenant,
      generated_at: new Date().toISOString(),
      source_status: 'unavailable',
      records: null,
      truncated: false,
    };
  }
}
