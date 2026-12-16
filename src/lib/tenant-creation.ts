/**
 * The tenant creation path shared by the admin tenant API and the profile
 * provisioning CLI.
 *
 * A tenant created from a profile has exactly the rows, columns and relations
 * of one created from the dashboard. There is no parallel tenant model: the
 * same `tenants`, `tenant_voice_config` and `tenant_knowledge` tables are used.
 */
import { DEFAULT_MIZAN_VOICE_ID } from './tenant';

export interface SqlStatement { sql: string; args: (string | number | null)[] }

export interface TenantCreationInput {
  slug: string;
  name: string;
  industry?: string;
  domain?: string | null;
  status?: 'active' | 'trial' | 'suspended';
  plan_tier?: string;
  max_concurrent_sessions?: number;
  theme_color?: string;
  logo_url?: string | null;
  system_prompt: string;
  voice_id?: string;
}

export interface StatementOptions {
  /** Keep an existing tenant instead of failing or overwriting owner data. */
  idempotent?: boolean;
}

export const tenantRowId = (slug: string) => `c_${slug}`;

/**
 * The exact statements POST /api/admin/tenants performs. `idempotent` is only
 * used by profile provisioning: it adds ON CONFLICT DO NOTHING so a rerun
 * preserves the tenant and its voice configuration.
 */
export function tenantCreationStatements(input: TenantCreationInput, options: StatementOptions = {}): SqlStatement[] {
  const tenantConflict = options.idempotent ? ' ON CONFLICT(slug) DO NOTHING' : '';
  const voiceConflict = options.idempotent ? ' ON CONFLICT(tenant_slug) DO NOTHING' : '';
  return [
    {
      sql: `INSERT INTO tenants (id, slug, name, industry, domain, status, plan_tier, max_concurrent_sessions, theme_color, logo_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${tenantConflict}`,
      args: [tenantRowId(input.slug), input.slug, input.name, input.industry ?? 'general', input.domain ?? null,
        input.status ?? 'active', input.plan_tier ?? 'pilot_14d', input.max_concurrent_sessions ?? 1,
        input.theme_color ?? '#1BA6B8', input.logo_url ?? null],
    },
    {
      sql: `INSERT INTO tenant_voice_config (tenant_slug, system_prompt, tenant_customization, voice_id)
        VALUES (?, ?, ?, ?)${voiceConflict}`,
      args: [input.slug, input.system_prompt, input.system_prompt, input.voice_id ?? DEFAULT_MIZAN_VOICE_ID],
    },
  ];
}

/** Create a tenant through the approved rows. Returns the tenant id. */
export async function createTenant(
  db: D1Database, input: TenantCreationInput, options: StatementOptions = {},
): Promise<string> {
  const statements = tenantCreationStatements(input, options);
  await db.batch(statements.map(statement => db.prepare(statement.sql).bind(...statement.args)));
  return tenantRowId(input.slug);
}

/**
 * The exact statement POST /api/client/knowledge performs. Provisioning passes
 * a stable id and `idempotent` so a rerun never duplicates an entry.
 */
export function knowledgeStatement(
  id: string, tenantSlug: string, category: string, faqText: string, options: StatementOptions = {},
): SqlStatement {
  return {
    sql: `INSERT ${options.idempotent ? 'OR IGNORE ' : ''}INTO tenant_knowledge (id, tenant_slug, category, faq_text, updated_at)
      VALUES (?, ?, ?, ?, unixepoch())`,
    args: [id, tenantSlug, category, faqText],
  };
}
