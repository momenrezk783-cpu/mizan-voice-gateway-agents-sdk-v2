import type { BrowserNodeEnv } from "./browser-node";
import type { OutboundEnv } from "./owner-outbound";
import { businessSkillAvailable, businessSkillLabels } from "./business-skills";
import { customerChannelStatus, customerInboxEnabled, type CustomerChannelAccessEnv, type TenantSubscriptionAccess } from "./customer-messaging/access";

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
  ["google_drive", "Google Drive", "integration", "اربط حساب Google بصلاحية قراءة البيانات الوصفية فقط."],
  ["google_sheets", "Google Sheets", "integration", "اربط حساب Google بصلاحية قراءة الجداول فقط."],
  ["github", "GitHub", "integration", "أضف رمز وصول للقراءة فقط للمستودعات والمشكلات."],
  ["composio", "Composio", "integration", "اضبط مفتاح المنصة وقائمة الأدوات المسموحة وحساب الاتصال."],
  ["cash_flow", "توقع الكاش", "workflow", "ارفع CSV من بوابة المنشأة؛ الرصيد الافتتاحي يُطلب من المالك ولا يُفترض."],
  ["ad_manager", "إدارة الإعلانات", "workflow", "ارفع CSV من إدارة إعلانات Meta أو TikTok؛ ميزان لا يربط حساب إعلانات ولا يغيّر ميزانية بدون مهمة موافقة."],
  ["payroll", "المرتبات", "workflow", "ارفع كشف المرتبات والورديات أو استخدم بيانات HR في D1؛ النسب من نسخة جدول يعتمدها المحاسب، والدفع عبر بوابة R4 فقط."],
  ["call_list", "قائمة المكالمات", "crm", "رتّب الفرص والطلبات المفتوحة بالأولوية واعرض مين تتصل بيه؛ تصدير قائمة المكالمات إلى فريق المنشأة."],
];

export function canUseCapability(role: OwnerRole, permission: string): boolean {
  if (role === "platform_owner" || role === "tenant_admin") return true;
  return role === "employee" && ["voice", "knowledge"].includes(permission);
}

export async function discoverCapabilities(env: CapabilityEnv, slug: string, role: OwnerRole, channel: string, sender: string, subscription: TenantSubscriptionAccess) {
  const privileged = canUseCapability(role, "integration");
  const settings = privileged ? await Promise.allSettled([
    Promise.resolve().then(() => env.DB.prepare("SELECT enabled FROM calendar_integrations WHERE tenant_slug = ?").bind(slug).first<{ enabled: number }>()),
    Promise.resolve().then(() => env.DB.prepare("SELECT 1 FROM telegram_links WHERE tenant_slug = ? LIMIT 1").bind(slug).first()),
    Promise.resolve().then(() => env.DB.prepare("SELECT 1 FROM company_settings WHERE tenant_slug = ? AND page_id IS NOT NULL AND token_enc IS NOT NULL").bind(slug).first()),
    customerChannelStatus(env, slug),
    Promise.resolve().then(() => env.DB.prepare(`SELECT 1 FROM telegram_operator_grants g
      JOIN telegram_links l ON l.chat_id=g.chat_id AND l.tenant_slug=g.tenant_slug
      JOIN portal_users u ON u.id=g.portal_user_id AND u.tenant_slug=g.tenant_slug
      -- NOTE (legacy): 'clinic_admin' is the stored D1 role value — kept verbatim.
      WHERE g.tenant_slug=? AND u.role IN ('clinic_admin','tenant_admin','super_admin')
      AND (?='dashboard' AND u.id=? OR ?='telegram' AND g.chat_id=?) LIMIT 1`)
      .bind(slug, channel, sender, channel, sender).first()),
    Promise.resolve().then(() => env.DB.prepare(`SELECT provider,state,account_label,verified_at,
      secret_enc IS NOT NULL AND length(secret_enc)>0 AS has_credential
      FROM integration_connections WHERE tenant_slug=? AND state<>'disabled'`).bind(slug).all<{
        provider: string; state: string; account_label: string | null; verified_at: number | null; has_credential: number;
      }>()),
  ]) : [];
  const calendar = settings[0]?.status === "fulfilled" ? settings[0].value : undefined;
  const telegram = settings[1]?.status === "fulfilled" ? settings[1].value : undefined;
  const metaPage = settings[2]?.status === "fulfilled" ? settings[2].value : undefined;
  const customerChannels = settings[3]?.status === "fulfilled" ? settings[3].value : undefined;
  const telegramGrant = settings[4]?.status === "fulfilled" ? settings[4].value : undefined;
  const integrationConnections = settings[5]?.status === "fulfilled" ? settings[5].value.results : null;
  const newIntegrationIds = ["google_drive", "google_sheets", "github", "instagram", "composio"];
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
    else if (id === "messenger" && privileged) status = inboxLinked ? "configured" : !customerChannels ? "unverified" : "unavailable";
    else if (id === "facebook" && privileged)
      status = env.COMPANY_OPERATIONS !== "enabled" ? "unavailable" : metaPage === undefined ? "unverified" : metaPage ? "configured" : "unavailable";
    else if (id === "whatsapp" && privileged)
      status = inboxLinked || legacyWhatsAppConfigured ? "configured" : !customerChannels ? "unverified" : "unavailable";
    else if (newIntegrationIds.includes(id) && privileged)
      status = integrationConnections == null ? "unverified" : integrationRow(id) ? "configured" : "unavailable";
    else if (permission === "integration" || id === "voice_calls") status = "unverified";
    return { id, label, permission, setup, visibleToActor, status,
      ...(inbox && { customerInbox: inbox }),
      ...(privileged && id === "telegram" && { primaryBot: telegram === undefined ? "unknown" : primaryTelegramConfigured ? "configured" : "unavailable", primaryBotOwnerGrant: telegramGrant === undefined ? null : !!telegramGrant }),
      ...(privileged && id === "whatsapp" && { legacyWhatsApp: legacyWhatsAppConfigured ? "configured" : "unavailable" }),
      ...(privileged && id === "facebook" && { publishingConnection: metaPage === undefined ? "unknown" : metaPage ? "configured" : "unavailable", publishingEnabled: env.COMPANY_OPERATIONS === "enabled", supportPublish: false, voicePublish: false }),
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
    const inboxSkill = id.startsWith("inbox-");
    const setup = id === "proposal-builder" ? "جهّز قائمة أسعار معتمدة واربط الفرصة قبل بناء العرض؛ الإرسال يحتاج اعتماد المالك."
      : id === "lead-finder" ? "ارفع قائمة عملاء CSV، وسجّل العملاء والفرص في سجل المنشأة."
      : id === "content-strategy" ? "ارفع تصدير المبيعات CSV؛ الخطة مسودة والنشر بعد اعتماد المالك."
      : id === "report-builder" ? "ارفع CSV؛ التقرير بيقرأ بيانات منشأتك بس، وتعريفه بيتحفظ عندك وتقدر تشغله تاني."
      : id === "report-pack" ? "احفظ حزمة من تقاريرك المحفوظة؛ التشغيل فوري، والتذكير مهمة بتاريخ لأن مفيش تشغيل تلقائي مجدول، والتسليم للبوابة وبالاعتماد للبريد أو تيليجرام."
      : id === "review-reputation" ? "الصق نص التقييمات أو ملف التصدير؛ الردود مسودات تحتاج اعتمادك، ومفيش نشر تلقائي."
      : id === "reactivate" ? "الصق كشف فواتير العملاء (CSV)؛ رسائل الاسترجاع مسودات لكل عميل تحتاج اعتمادك، ومفيش إرسال تلقائي."
      : id === "vat-eta" ? "جهّز كشف المبيعات والمشتريات للفترة وبيانات الممول؛ الإقرار يقدمه المحاسب من بوابة المصلحة، وميزان لا يرسل شيئًا."
      : id === "call-list" ? "القائمة بتتقرأ من الفرص والطلبات والمهام المسجلة؛ حجز وقت المكالمة بيعتمد على المالك."
      : id === "month-end-prep" ? "ارفع كشف الدفتر وكشف البنك والإيصالات؛ ميزان بيعلّم الفروق والتكرار والناقص، ومابيصلحش ومابيكتبش في أي نظام خارجي."
      : id === "close-month" ? "جهّز فترة الإقفال والدفتر والكشف والكاش وطلب التقرير وكشف الضريبة؛ ميزان بيجمّع الباكيت وبيسجله بعد اعتمادك، ومابيعدلش في الدفتر ولا يرسل للمصلحة."
      : id === "ap-processor" ? "ابعت فواتير الموردين نصًا أو CSV أو صورة مقروءة، أو ارفع تصدير Daftra؛ القيد والدفع محتاجين موافقتك، وميزان ما بيدفعش."
      : id === "contract-review" ? "الصق نص العقد أو ارفعه نصًا؛ ميزان بيعلّم المخاطر بمستواها مع اقتباس البند حرفيًا والحمايات الناقصة، والمراجعة مسودة للمالك مش استشارة قانونية، والتوقيع عبر مزود مرخص من ITIDA."
      : id === "inventory-planner" ? "ارفع تصدير المبيعات (Daftra أو POS) وجرد المخزون بتاريخه؛ الأصناف اللي تاريخها أقل من 28 يوم تظهر «بيانات غير كافية»، وأوامر الشراء مسودات تحتاج اعتمادك، ومفيش إرسال."
      : id === "pay-the-bills" ? "هات الفواتير المعتمدة من مذكرة القيد أو CSV، ومعاها رصيد الحساب أو لمحة الكاش؛ اعتماد الدفعة واعتماد التنفيذ حاجتين منفصلتين، والتحويل منك من البنك أو إنستاباي، وميزان ما بيدفعش."
      : id === "restock" ? "ارفع قائمة الشراء (CSV من مخطط المخزون أو نقاط البيع)؛ أمر الشراء لكل مورد ومذكرة القيد بيتجهزوا للمراجعة، والإرسال والدفعة بعد المراجعة من البنك أو إنستاباي بعد اعتمادك."
      : id === "business-profile" ? "قول لميزان معلومات نشاطك مرة واحدة (القطاع، الفريق، المشاكل، الأدوات) أو الصقها من ملف؛ الملف يتكتب بعد اعتمادك، وكل مهارة تستخدمه بعد كده."
      : inboxSkill ? "افتح صندوق الرسائل أو الصق نص الإيميل؛ الردود مسودات تحتاج اعتمادك." : "";
    all.push({ id, label, permission: id === "proposal-builder" || id === "crm-autopilot" ? "crm" : "workflow", setup, visibleToActor: true,
      status: businessSkillAvailable(env, id) ? "implemented" : "unavailable" });
  }
  const speedToLead = all.find(row => row.id === "speed-to-lead");
  if (speedToLead && privileged) Object.assign(speedToLead, {
    paging: {
      telegram: primaryTelegramConfigured,
      whatsapp: !!customerChannels?.some(row => row.provider === "whatsapp" && row.state === "connected" && row.hasCredential)
        || legacyWhatsAppConfigured,
    },
  });
  return all;
}
