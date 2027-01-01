import { discoverCapabilities, type OwnerRole } from "./capabilities";
import { tenantSubscriptionAccess } from "./customer-messaging/access";
import { telegramOperator, tenantForChat } from "./telegram";

export interface ChatActor {
  channel: string;
  sender: string;
  role: OwnerRole;
  conversationId: string;
}

// Actor claims are derived from the authenticated route, then checked against
// the current tenant membership or Telegram operator grant before use.
export async function currentChatRole(db: D1Database, slug: string, actor: ChatActor): Promise<OwnerRole> {
  if (actor.role === "public_customer") return actor.role;
  try {
    if (actor.channel === "dashboard") {
      const member = await db.prepare(`SELECT u.role FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug
        WHERE u.id=? AND u.tenant_slug=? AND t.status<>'suspended'`).bind(actor.sender, slug).first<{ role: string }>();
      const role = member?.role === "super_admin" ? "platform_owner" : member?.role === "clinic_admin" || member?.role === "tenant_admin" ? "tenant_admin"
        : member?.role === "employee" ? "employee" : "public_customer";
      // The legacy scope is "owner:<user id>". A Workspace conversation is an
      // equally valid scope only when D1 proves this user owns it in this tenant.
      const legacyScope = actor.conversationId === (role === "employee" ? "employee:" : "owner:") + actor.sender;
      const workspaceScope = !legacyScope && /^conv_[0-9a-f-]{36}$/u.test(actor.conversationId) &&
        !!await db.prepare("SELECT 1 AS ok FROM workspace_conversations WHERE id=? AND tenant_slug=? AND owner_user_id=?")
          .bind(actor.conversationId, slug, actor.sender).first<{ ok: number }>();
      if (role === actor.role && (legacyScope || workspaceScope)) return role;
    } else if (actor.channel === "telegram" && actor.role === "tenant_admin") {
      const linkedTenant = await tenantForChat(db, actor.sender);
      const operator = linkedTenant === slug ? await telegramOperator(db, slug, actor.sender) : null;
      if (operator && actor.conversationId === "owner:" + operator.id) return "tenant_admin";
    }
  } catch { /* Unverified membership cannot authorize owner tools. */ }
  return "public_customer";
}

export async function buildRuntimeContext(
  env: Parameters<typeof discoverCapabilities>[0],
  slug: string,
  actor: ChatActor
) {
  const tenant = await env.DB.prepare("SELECT name, industry, status FROM tenants WHERE slug = ?")
    .bind(slug).first<{ name: string; industry: string | null; status: string }>();
  const role = tenant && tenant.status !== "suspended" ? await currentChatRole(env.DB, slug, actor) : "public_customer";
  const subscription = role === "public_customer" || role === "employee" ? undefined : await tenantSubscriptionAccess(env.DB, slug);
  return {
    ...actor,
    role,
    actorRelationship: role === "platform_owner" ? "verified_platform_owner" : role === "tenant_admin" ? "verified_business_administrator" : role === "employee" ? "verified_employee" : "public_customer",
    dashboardDailyChatLimit: actor.channel === "dashboard" ? (slug === "mizan-hq" && role === "platform_owner" ? null : 20) : undefined,
    slug,
    businessName: tenant?.name ?? "النشاط",
    industry: tenant?.industry ?? null,
    status: tenant?.status ?? "unavailable",
    nowIso: new Date().toISOString(),
    subscription,
    capabilities: await discoverCapabilities(env, slug, role, actor.channel, actor.sender,
      subscription ?? { paymentRequired: null, status: "unknown", customerMessagingAllowed: false }),
  };
}

export type RuntimeContext = Awaited<ReturnType<typeof buildRuntimeContext>>;
