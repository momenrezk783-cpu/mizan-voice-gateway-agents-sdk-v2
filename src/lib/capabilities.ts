import type { BrowserNodeEnv } from "./browser-node";
import type { OutboundEnv } from "./owner-outbound";
import { businessSkillAvailable, businessSkillLabels } from "./business-skills";
import { customerChannelStatus, customerInboxEnabled, type CustomerChannelAccessEnv, type TenantSubscriptionAccess } from "./customer-messaging/access";
import { mailProviderConfigured } from "./integrations/status";

export type OwnerRole = "platform_owner" | "tenant_admin" | "employee" | "public_customer";
export type CapabilityStatus = "implemented" | "configured" | "authorized" | "operational" | "unavailable" | "unverified";

export interface CapabilityEnv extends CustomerChannelAccessEnv, OutboundEnv, BrowserNodeEnv {
  CONTACT_ENC_KEY?: string;
  AI?: Ai;
  PRIMARY_LLM?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_VERIFY_TOKEN?: string;
  COMPANY_OPERATIONS?: string;
  WHATSAPP_TENANT?: string;
  WHATSAPP_PHONE_ID?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  META_APP_SECRET?: string;
  ENVIRONMENT?: string;
  ZOHO_SMTP_HOST?: string;
  ZOHO_SMTP_PORT?: string;
  ZOHO_SMTP_USER?: string;
  ZOHO_SMTP_PASSWORD?: string;
  ZOHO_MAIL_FROM?: string;
  ZOHO_MAIL_TRANSPORT?: string;
  ZOHO_MAIL_API_REGION?: string;
  ZOHO_MAIL_API_CLIENT_ID?: string;
  ZOHO_MAIL_API_CLIENT_SECRET?: string;
  ZOHO_MAIL_API_REFRESH_TOKEN?: string;
  ZOHO_MAIL_API_TEST_RECIPIENT?: string;
  MIZAN_BUSINESS_MAIL_ENABLED?: string;
  COMPOSIO_API_KEY?: string;
}

const catalog: Array<[string, string, string, string]> = [
  ["voice_calls", "المكالمات", "voice", "راجع إعدادات الصوت واختبر مكالمة من صفحة الاتصال."],
  ["knowledge", "قاعدة المعرفة", "knowledge", "أضف معلومات النشاط من قاعدة المعرفة في البوابة."],
  ["crm_contacts", "سجل العملاء", "crm", "سجّل بيانات مؤكدة عبر نموذج التواصل الآمن."],
  ["followups", "المتابعة", "crm", "راجع الطلبات المفتوحة من صفحة العملاء."],
  ["bookings", "الحجوزات والتقويم", "crm", "مسؤول المنصة يهيئ مزود التقويم؛ حالة الحجز تعتمد على إيصال مؤكد."],
  ["dashboard", "لوحة التحكم", "voice", "سجل الدخول بحساب المنشأة."],
  ["telegram", "تيليجرام", "integration", "اربط المحادثة الخاصة بحساب بوابة معتمد بواسطة مسؤول المنصة."],
  ["whatsapp", "واتساب", "integration", "اضبط حساب Meta ورقم واتساب والـ webhook واختبر الاستقبال."],
  ["messenger", "ماسنجر", "integration", "راجع اتصال Messenger وصندوق الرسائل من إدارة قنوات المنشأة."],
  ["facebook", "فيسبوك", "integration", "جهّز مسودة وراجعها قبل النشر من حساب الصفحة."],
  ["instagram", "إنستجرام", "integration", "جهّز مسودة وراجعها قبل النشر من حساب النشاط."],
  ["zoho_crm", "Zoho CRM", "integration", "مسؤول المنصة يدير الاتصال؛ راجع حالة التنفيذ والإيصالات."],
  ["zoho_desk", "Zoho Desk", "integration", "مسؤول المنصة يهيئ منظمة وقسم الخدمة ويختبر الاتصال."],
  ["zoho_bookings", "Zoho Bookings", "integration", "مسؤول المنصة يهيئ الخدمة؛ التوفر والحجز يحتاجان تحققًا."],
  ["zoho_billing", "Zoho Billing", "integration", "مسؤول المنصة يدير الربط؛ أي إجراء مالي يحتاج تفويضًا وإيصالًا."],
  ["zoho_books", "Zoho Books", "integration", "مسؤول المنصة يحدد المنظمة والصلاحيات ويختبر الاتصال."],
  ["zoho_mail", "Zoho Mail", "integration", "مسؤول المنصة يهيئ البريد؛ الإرسال يحتاج تفويضًا."],
  ["google_drive", "Google Drive", "integration", "اربط حساب Google بصلاحية قراءة البيانات الوصفية فقط."],
  ["google_sheets", "Google Sheets", "integration", "اربط حساب Google بصلاحية قراءة الجداول فقط."],
  ["github", "GitHub", "integration", "أضف رمز وصول للقراءة فقط للمستودعات والمشكلات."],
  ["composio", "Composio", "integration", "اضبط مفتاح المنصة وقائمة الأدوات المسموحة وحساب الاتصال."],
];

export function canUseCapability(role: OwnerRole, permission: string): boolean {
  if (role === "platform_owner" || role === "tenant_admin") return true;
  return role === "employee" && ["voice", "knowledge"].includes(permission);
}

export async function discoverCapabilities(env: CapabilityEnv, slug: string, role: OwnerRole, channel: string, sender: string, subscription: TenantSubscriptionAccess) {
  const privileged = canUseCapability(role, "integration");
  const settings = privileged ? await Promise.allSettled([
    Promise.resolve().then(() => env.DB.prepare("SELECT service, enabled, secret_enc IS NOT NULL AS has_credential FROM zoho_integrations WHERE tenant_slug = ?").bind(slug).all<{ service: string; enabled: number; has_credential: number }>()),
    Promise.resolve().then(() => env.DB.prepare("SELECT enabled FROM calendar_integrations WHERE tenant_slug = ?").bind(slug).first<{ enabled: number }>()),
    Promise.resolve().then(() => env.DB.prepare("SELECT 1 FROM telegram_links WHERE tenant_slug = ? LIMIT 1").bind(slug).first()),
    Promise.resolve().then(() => env.DB.prepare("SELECT 1 FROM company_settings WHERE tenant_slug = ? AND page_id IS NOT NULL AND token_enc IS NOT NULL").bind(slug).first()),
    customerChannelStatus(env, slug),
    Promise.resolve().then(() => env.DB.prepare(`SELECT 1 FROM telegram_operator_grants g
      JOIN telegram_links l ON l.chat_id=g.chat_id AND l.tenant_slug=g.tenant_slug
      JOIN portal_users u ON u.id=g.portal_user_id AND u.tenant_slug=g.tenant_slug
      WHERE g.tenant_slug=? AND u.role IN ('clinic_admin','super_admin')
      AND (?='dashboard' AND u.id=? OR ?='telegram' AND g.chat_id=?) LIMIT 1`)
      .bind(slug, channel, sender, channel, sender).first()),
    Promise.resolve().then(() => env.DB.prepare(`SELECT provider,state,account_label,verified_at,
      secret_enc IS NOT NULL AND length(secret_enc)>0 AS has_credential
      FROM integration_connections WHERE tenant_slug=? AND state<>'disabled'`).bind(slug).all<{
        provider: string; state: string; account_label: string | null; verified_at: number | null; has_credential: number;
      }>()),
  ]) : [];
  const zoho = settings[0]?.status === "fulfilled" ? settings[0].value.results : null;
  const calendar = settings[1]?.status === "fulfilled" ? settings[1].value : undefined;
  const telegram = settings[2]?.status === "fulfilled" ? settings[2].value : undefined;
  const metaPage = settings[3]?.status === "fulfilled" ? settings[3].value : undefined;
  const customerChannels = settings[4]?.status === "fulfilled" ? settings[4].value : undefined;
  const telegramGrant = settings[5]?.status === "fulfilled" ? settings[5].value : undefined;
  const integrationConnections = settings[6]?.status === "fulfilled" ? settings[6].value.results : null;
  const newIntegrationIds = ["zoho_books", "google_drive", "google_sheets", "github", "instagram", "composio"];
  const integrationRow = (id: string) => integrationConnections?.find(row => row.provider === id
    && row.has_credential === 1 && (id !== "composio" || !!env.COMPOSIO_API_KEY));
  const inboxAvailable = privileged && customerInboxEnabled(env);
  const primaryTelegramConfigured = !!(telegram && env.TELEGRAM_BOT_TOKEN && (env.TELEGRAM_WEBHOOK_SECRET || env.TELEGRAM_VERIFY_TOKEN));
  const legacyWhatsAppConfigured = !!(env.COMPANY_OPERATIONS === "enabled" && env.WHATSAPP_TENANT === slug && env.WHATSAPP_PHONE_ID &&
    env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_VERIFY_TOKEN && env.META_APP_SECRET);
  const all = catalog.map(([id, label, permission, setup]) => {
    const visibleToActor = canUseCapability(role, permission);
    let status: CapabilityStatus = "implemented";
    const inboxProvider = ["telegram", "messenger", "whatsapp"].includes(id);
    const connection = privileged && inboxProvider ? customerChannels?.find(row => row.provider === id) : undefined;
    const inboxLinked = connection?.state === "connected" && connection.hasCredential;
    const inbox = privileged && inboxProvider ? {
      connection: connection?.state ?? "unknown",
      credentialStored: connection?.hasCredential ?? null,
      providerEnabled: connection?.enabled ?? null,
      dashboardInboxAvailable: inboxAvailable,
      dashboardReplyEligible: !!inboxLinked && !!connection?.enabled && inboxAvailable && !!env.CONTACT_ENC_KEY && subscription.customerMessagingAllowed,
      confirmedReplyForCurrentConnection: connection?.tested ?? null,
      // Reply eligibility still requires an existing review message, current connection revision
      // and the reply window at execution. There is no general messaging-send tool in support/voice.
      supportSend: false,
      voiceSend: false,
    } : undefined;
    if (channel === id && id === "dashboard") status = "operational";
    else if (id === "telegram" && privileged) status = inboxLinked || primaryTelegramConfigured ? "configured" : telegram === undefined || !customerChannels ? "unverified" : "unavailable";
    else if (id === "bookings" && privileged) status = calendar === undefined ? "unverified" : calendar?.enabled ? "configured" : "unavailable";
    else if (["zoho_crm", "zoho_desk", "zoho_bookings", "zoho_billing"].includes(id) && privileged)
      status = zoho == null ? "unverified" : zoho.some(row => row.service === id.slice(5) && row.enabled === 1 && row.has_credential === 1) ? "configured" : "unavailable";
    else if (id === "messenger" && privileged) status = inboxLinked ? "configured" : !customerChannels ? "unverified" : "unavailable";
    else if (id === "facebook" && privileged)
      status = env.COMPANY_OPERATIONS !== "enabled" ? "unavailable" : metaPage === undefined ? "unverified" : metaPage ? "configured" : "unavailable";
    else if (id === "whatsapp" && privileged)
      status = inboxLinked || legacyWhatsAppConfigured ? "configured" : !customerChannels ? "unverified" : "unavailable";
    else if (newIntegrationIds.includes(id) && privileged)
      status = integrationConnections == null ? "unverified" : integrationRow(id) ? "configured" : "unavailable";
    else if (id === "zoho_mail" && privileged)
      status = mailProviderConfigured(env) ? "configured" : "unavailable";
    else if (permission === "integration" || id === "voice_calls") status = "unverified";
    return { id, label, permission, setup, visibleToActor, status,
      ...(inbox && { customerInbox: inbox }),
      ...(privileged && id === "telegram" && { primaryBot: telegram === undefined ? "unknown" : primaryTelegramConfigured ? "configured" : "unavailable", primaryBotOwnerGrant: telegramGrant === undefined ? null : !!telegramGrant }),
      ...(privileged && id === "whatsapp" && { legacyWhatsApp: legacyWhatsAppConfigured ? "configured" : "unavailable" }),
      ...(privileged && id === "facebook" && { publishingConnection: metaPage === undefined ? "unknown" : metaPage ? "configured" : "unavailable", publishingEnabled: env.COMPANY_OPERATIONS === "enabled", supportPublish: false, voicePublish: false }),
      ...(privileged && id === "zoho_mail" && { tenantMailSend: false }),
      ...(privileged && newIntegrationIds.includes(id) && integrationRow(id) && {
        integrationConnection: {
          state: integrationRow(id)?.state ?? "configured",
          verified: integrationRow(id)?.state === "verified",
          accountLabel: integrationRow(id)?.account_label ?? null,
          verifiedAt: integrationRow(id)?.verified_at ?? null,
        },
      }),
      ...(privileged && id === "voice_calls" && { subscriptionPolicyAllowsUse: subscription.customerMessagingAllowed }),
    };
  });
  for (const [id, label] of Object.entries(businessSkillLabels)) {
    if (!privileged) break;
    all.push({ id, label, permission: "workflow", setup: "", visibleToActor: true,
      status: businessSkillAvailable(env, id) ? "implemented" : "unavailable" });
  }
  return all;
}
