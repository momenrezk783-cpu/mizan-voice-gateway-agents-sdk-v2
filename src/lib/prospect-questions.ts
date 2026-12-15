/**
 * Prospect-question pipeline.
 *
 * Stages: collect real tenant facts from D1 -> generate questions per persona
 * and language -> classify each question by expected source and whether the
 * tenant can actually answer it -> dedupe -> summarize coverage.
 *
 * The pipeline never invents an answer and never calls a model. Every question
 * is a template mapped to a real source (tenant knowledge, call records,
 * integration state, the workspace API, or policy). `expectation` says what the
 * current tenant state supports:
 *   answerable   - the source or capability exists now;
 *   needs_data   - the answer requires setup, identity or a capability that is
 *                  not present, so Mizan must ask or say it cannot verify;
 *   outside_scope - the persona should not receive that information at all.
 */
export const PROSPECT_QUESTIONS_CONTRACT = "mizan.prospect-questions.v1" as const;

export const QUESTION_PERSONAS = ["visitor", "customer", "client", "owner", "employee", "developer"] as const;
export type QuestionPersona = (typeof QUESTION_PERSONAS)[number];
export const QUESTION_LANGUAGES = ["ar", "en"] as const;
export type QuestionLanguage = (typeof QUESTION_LANGUAGES)[number];
export type QuestionExpectation = "answerable" | "needs_data" | "outside_scope";

export class ProspectInputError extends Error {}

export interface ProspectFacts {
  tenant: string;
  businessName: string;
  industry: string | null;
  status: string | null;
  knowledgeCount: number | null;
  knowledgeCategories: string[];
  callsToday: number | null;
  openRequests: number | null;
  activeTasks: number | null;
  failedTasks: number | null;
  confirmedBookings: number | null;
  pendingApprovals: number | null;
  zoho: Record<string, boolean> | null;
  channels: Record<string, string> | null;
  telegramLinked: boolean | null;
  glassboxEvents: number | null;
}

export interface ProspectQuestion {
  id: string;
  persona: QuestionPersona;
  language: QuestionLanguage;
  topic: string;
  intent: string;
  question: string;
  expected_source: string;
  capability: string | null;
  expectation: QuestionExpectation;
}

export interface ProspectQuestionBank {
  contract: typeof PROSPECT_QUESTIONS_CONTRACT;
  tenant_scope: string;
  generated_at: number;
  pipeline: string[];
  options: { personas: QuestionPersona[]; languages: QuestionLanguage[]; limit_per_persona_language: number };
  sources: Record<string, "available" | "unavailable">;
  coverage: {
    by_persona: Record<string, { total: number; answerable: number; needs_data: number; outside_scope: number }>;
    gaps: { persona: QuestionPersona; topic: string; expectation: QuestionExpectation; source: string }[];
  };
  questions: ProspectQuestion[];
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;

interface Template {
  persona: QuestionPersona;
  topic: string;
  intent: string;
  source: string;
  capability?: string;
  ar: string;
  en: string;
  expectation?: QuestionExpectation | ((facts: ProspectFacts) => QuestionExpectation);
  when?: (facts: ProspectFacts) => boolean;
}

const administration = (facts: ProspectFacts) => Boolean(facts.tenant && facts.businessName);

/**
 * One template per question. `{business}` is the tenant's own name; no other
 * data value is interpolated, so a question can never leak counts, ids or
 * customer data from another tenant.
 */
const TEMPLATES: readonly Template[] = [
  // Visitor (someone passing by the public page)
  { persona: "visitor", topic: "working_hours", intent: "معرفة مواعيد العمل", source: "tenant_knowledge",
    ar: "إيه مواعيد العمل عند {business}؟", en: "What are {business}'s working hours?",
    expectation: facts => facts.knowledgeCount ? "answerable" : "needs_data" },
  { persona: "visitor", topic: "location", intent: "معرفة المكان", source: "tenant_knowledge",
    ar: "فين مكانكم بالظبط؟", en: "Where exactly are you located?",
    expectation: facts => facts.knowledgeCount ? "answerable" : "needs_data" },
  { persona: "visitor", topic: "services", intent: "معرفة الخدمات", source: "tenant_knowledge",
    ar: "إيه الخدمات اللي بتقدموها؟", en: "What services do you offer?",
    expectation: facts => facts.knowledgeCount ? "answerable" : "needs_data" },
  { persona: "visitor", topic: "pricing", intent: "معرفة السعر", source: "tenant_knowledge",
    ar: "إيه أسعار الخدمات؟", en: "How much do the services cost?",
    expectation: facts => facts.knowledgeCount ? "answerable" : "needs_data" },
  { persona: "visitor", topic: "booking", intent: "حجز موعد", source: "booking_operations", capability: "zoho_bookings",
    ar: "إزاي أحجز موعد؟", en: "How can I book an appointment?",
    expectation: facts => facts.confirmedBookings ? "answerable" : "needs_data" },
  { persona: "visitor", topic: "human_handoff", intent: "التحدث مع إنسان", source: "handoff_policy",
    ar: "ممكن أتكلم مع حد من الفريق؟", en: "Can I speak to a human from the team?", expectation: "needs_data" },
  { persona: "visitor", topic: "language", intent: "معرفة لغة الخدمة", source: "identity_policy",
    ar: "بتتكلموا إنجليزي؟", en: "Do you speak English?", expectation: "answerable" },
  { persona: "visitor", topic: "identity", intent: "معرفة هوية المساعد", source: "identity_policy",
    ar: "مين ميزان وإيه اللي بيعمله؟", en: "Who is Mizan and what does it do?", expectation: "answerable" },
  { persona: "visitor", topic: "privacy", intent: "معرفة ما يُحفظ", source: "privacy_policy",
    ar: "إنت بتحفظ كلامي؟", en: "Do you store what I say?", expectation: "answerable" },

  // Customer (an existing end customer)
  { persona: "customer", topic: "request_status", intent: "متابعة طلب", source: "client_queries",
    ar: "فين طلبي؟", en: "Where is my request?", expectation: "needs_data" },
  { persona: "customer", topic: "booking_status", intent: "متابعة حجز", source: "booking_operations",
    ar: "إيه حالة الحجز بتاعي؟", en: "What is the status of my booking?", expectation: "needs_data" },
  { persona: "customer", topic: "reschedule", intent: "تغيير موعد", source: "booking_operations",
    ar: "عايز أغيّر ميعاد الحجز.", en: "I want to reschedule my booking.", expectation: "needs_data" },
  { persona: "customer", topic: "followup_number", intent: "معرفة رقم المتابعة", source: "client_queries",
    ar: "إيه رقم المتابعة بتاعي؟", en: "What is my follow-up number?", expectation: "needs_data" },
  { persona: "customer", topic: "human_handoff", intent: "التحدث مع إنسان", source: "handoff_policy",
    ar: "عايز أتكلم مع حد بشري.", en: "I want to talk to a person.", expectation: "needs_data" },
  { persona: "customer", topic: "working_hours", intent: "معرفة مواعيد العمل", source: "tenant_knowledge",
    ar: "مواعيدكم النهارده إيه؟", en: "What are your hours today?",
    expectation: facts => facts.knowledgeCount ? "answerable" : "needs_data" },
  { persona: "customer", topic: "recording", intent: "معرفة تسجيل المكالمة", source: "privacy_policy",
    ar: "بتسجلوا المكالمة؟", en: "Are you recording the call?", expectation: "answerable" },
  { persona: "customer", topic: "data_deletion", intent: "حذف البيانات", source: "privacy_policy",
    ar: "إزاي أطلب حذف بياناتي؟", en: "How do I request deletion of my data?", expectation: "answerable" },

  // Client (tenant administrator using the workspace)
  { persona: "client", topic: "calls_today", intent: "متابعة مكالمات اليوم", source: "call_sessions",
    ar: "كام مكالمة النهارده؟", en: "How many calls came in today?" },
  { persona: "client", topic: "latest_calls", intent: "مراجعة آخر المكالمات", source: "call_sessions",
    ar: "إيه آخر المكالمات وحالتها؟", en: "What are the latest calls and their status?" },
  { persona: "client", topic: "open_requests", intent: "متابعة الطلبات المفتوحة", source: "client_queries",
    ar: "إيه الطلبات المفتوحة عند العملاء؟", en: "Which customer requests are still open?" },
  { persona: "client", topic: "tasks", intent: "متابعة المهام", source: "company_tasks",
    ar: "إيه حالة المهام الشغالة؟", en: "What is the state of the running tasks?" },
  { persona: "client", topic: "bookings", intent: "متابعة الحجوزات", source: "booking_operations",
    ar: "إيه الحجوزات المؤكدة؟", en: "Which bookings are confirmed?" },
  { persona: "client", topic: "zoho_crm", intent: "معرفة حالة التكامل", source: "zoho_integrations", capability: "zoho_crm",
    ar: "إيه حالة Zoho CRM عندنا؟", en: "What is our Zoho CRM status?",
    expectation: facts => facts.zoho?.crm ? "answerable" : "needs_data" },
  { persona: "client", topic: "telegram", intent: "ربط تليجرام", source: "telegram_links", capability: "telegram",
    ar: "إزاي أربط ميزان بتليجرام؟", en: "How can I connect my Mizan to Telegram?",
    expectation: facts => facts.telegramLinked ? "answerable" : "needs_data" },
  { persona: "client", topic: "whatsapp", intent: "ربط واتساب", source: "customer_channels", capability: "whatsapp",
    ar: "إزاي أربط واتساب؟", en: "How do I connect WhatsApp?",
    expectation: facts => facts.channels?.whatsapp === "connected" ? "answerable" : "needs_data" },
  { persona: "client", topic: "reports", intent: "معرفة التقارير", source: "business_skills",
    ar: "إيه التقارير اللي ميزان يقدر يعملها؟", en: "Which reports can Mizan produce?", expectation: "answerable" },
  { persona: "client", topic: "review_queue", intent: "مراجعة ما ينتظر قرارًا", source: "owner_business_actions",
    ar: "إيه اللي مستني مراجعة من الفريق؟", en: "What is waiting for the team's review?" },
  { persona: "client", topic: "failed_tasks", intent: "مراجعة الإخفاقات", source: "company_tasks",
    ar: "إيه المهام اللي فشلت؟", en: "Which tasks failed?" },

  // Owner (platform operator)
  { persona: "owner", topic: "tenants", intent: "متابعة المنشآت", source: "tenants",
    ar: "إيه حالة المنشآت؟", en: "What is the state of the tenants?", when: administration },
  { persona: "owner", topic: "execution_failures", intent: "مراجعة الإخفاقات", source: "company_tasks",
    ar: "إيه اللي فشل في التنفيذ؟", en: "What failed in execution?" },
  { persona: "owner", topic: "pending_approvals", intent: "متابعة الموافقات", source: "owner_business_actions",
    ar: "إيه العمليات المستنية موافقة المالك؟", en: "Which operations are waiting for owner approval?" },
  { persona: "owner", topic: "glassbox", intent: "مراجعة أدلة التنفيذ", source: "glassbox_operation_events",
    ar: "إيه آخر أحداث التنفيذ؟", en: "What are the latest execution events?",
    expectation: facts => facts.glassboxEvents !== null ? "answerable" : "needs_data" },
  { persona: "owner", topic: "integration_gaps", intent: "مراجعة التكاملات", source: "zoho_integrations",
    ar: "أي المنشآت عندها تكاملات ناقصة؟", en: "Which tenants have missing integrations?", expectation: "needs_data" },
  { persona: "owner", topic: "retention", intent: "معرفة مدة الاحتفاظ", source: "privacy_policy",
    ar: "إيه مدة الاحتفاظ بالبيانات؟", en: "How long is data retained?", expectation: "answerable" },
  { persona: "owner", topic: "owner_memory", intent: "مراجعة ذاكرة المالك", source: "workspace_memory",
    ar: "إيه الذاكرة الخاصة بالمالك؟", en: "What is stored in owner-private memory?", expectation: "needs_data" },

  // Employee
  { persona: "employee", topic: "working_hours", intent: "معرفة مواعيد العمل", source: "tenant_knowledge",
    ar: "إيه مواعيد العمل؟", en: "What are the working hours?",
    expectation: facts => facts.knowledgeCount ? "answerable" : "needs_data" },
  { persona: "employee", topic: "knowledge", intent: "مراجعة المعرفة", source: "tenant_knowledge",
    ar: "إيه بنود المعرفة المتاحة؟", en: "Which knowledge entries are available?" },
  { persona: "employee", topic: "calls_today", intent: "متابعة المكالمات", source: "call_sessions",
    ar: "كام مكالمة النهارده؟", en: "How many calls came in today?", expectation: "needs_data" },
  { persona: "employee", topic: "escalation", intent: "معرفة مسار التصعيد", source: "handoff_policy",
    ar: "لمين أرجع في طلب عميل؟", en: "Who do I escalate a customer request to?", expectation: "needs_data" },

  // Developer / integrator
  { persona: "developer", topic: "workspace_api", intent: "معرفة الـ API", source: "workspace_api",
    ar: "إيه الـ API المتاح في مساحة العمل؟", en: "Which workspace API endpoints are available?", expectation: "answerable" },
  { persona: "developer", topic: "sse", intent: "متابعة التنفيذ", source: "workspace_api",
    ar: "إزاي أتابع تنفيذ عبر SSE؟", en: "How do I follow a run over SSE?", expectation: "answerable" },
  { persona: "developer", topic: "limits", intent: "معرفة الحدود", source: "workspace_limits",
    ar: "إيه حدود الاستخدام؟", en: "What are the usage limits?", expectation: "answerable" },
  { persona: "developer", topic: "memory_scopes", intent: "فهم الذاكرة", source: "workspace_memory",
    ar: "إيه نطاقات الذاكرة وإيه المسموح بينها؟", en: "What are the memory scopes and who can read them?", expectation: "answerable" },
  { persona: "developer", topic: "idempotency", intent: "إعادة آمنة", source: "workspace_api",
    ar: "إزاي أعيد المحاولة من غير تكرار؟", en: "How do I retry without creating duplicates?", expectation: "answerable" },
  { persona: "developer", topic: "webhook", intent: "ربط Webhook", source: "integrations",
    ar: "إزاي أظبط webhook للرسائل؟", en: "How do I set up a messaging webhook?", expectation: "needs_data" },
];

const available = (value: unknown): "available" | "unavailable" => value === null || value === undefined ? "unavailable" : "available";

async function count(db: D1Database, sql: string, ...args: (string | number)[]): Promise<number | null> {
  try {
    const row = await db.prepare(sql).bind(...args).first<{ n: number }>();
    return row?.n ?? 0;
  } catch { return null; }
}

async function rows<T>(db: D1Database, sql: string, ...args: (string | number)[]): Promise<T[] | null> {
  try { return (await db.prepare(sql).bind(...args).all<T>()).results; } catch { return null; }
}

/** Start of the current day in Africa/Cairo as epoch seconds (two-pass DST-safe). */
export function cairoDayStart(now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
  const guess = Date.UTC(get("year"), get("month") - 1, get("day"));
  const offsetAt = (ms: number) => {
    const name = new Intl.DateTimeFormat("en", { timeZone: "Africa/Cairo", timeZoneName: "longOffset" })
      .formatToParts(new Date(ms)).find(part => part.type === "timeZoneName")?.value ?? "GMT+02:00";
    const match = /GMT([+-])(\d{2}):(\d{2})/u.exec(name);
    return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 3600 + Number(match[3]) * 60) : 7200;
  };
  let candidate = guess - offsetAt(guess) * 1000;
  candidate = guess - offsetAt(candidate) * 1000;
  return Math.floor(candidate / 1000);
}

/** Read-only fact collection; every source reports unavailable instead of failing the pipeline. */
export async function collectProspectFacts(db: D1Database, tenant: string, now = new Date()): Promise<ProspectFacts> {
  const profile = await rows<{ name: string; industry: string | null; status: string }>(
    db, "SELECT name,industry,status FROM tenants WHERE slug = ?", tenant);
  const knowledge = await rows<{ category: string; faq_text: string }>(
    db, "SELECT category,faq_text FROM tenant_knowledge WHERE tenant_slug = ? ORDER BY updated_at DESC LIMIT 50", tenant);
  const zohoRows = await rows<{ service: string; enabled: number }>(
    db, "SELECT service,enabled FROM zoho_integrations WHERE tenant_slug = ?", tenant);
  const channelRows = await rows<{ provider: string; state: string }>(
    db, "SELECT provider,state FROM customer_channels WHERE tenant_slug = ?", tenant);
  const telegram = await count(db, "SELECT COUNT(*) AS n FROM telegram_links WHERE tenant_slug = ?", tenant);
  return {
    tenant,
    businessName: profile?.[0]?.name ?? tenant,
    industry: profile?.[0]?.industry ?? null,
    status: profile?.[0]?.status ?? null,
    knowledgeCount: knowledge === null ? null : knowledge.length,
    knowledgeCategories: [...new Set((knowledge ?? []).map(entry => String(entry.category)))].slice(0, 20),
    callsToday: await count(db, "SELECT COUNT(*) AS n FROM call_sessions WHERE tenant_slug = ? AND started_at >= ?", tenant, cairoDayStart(now)),
    openRequests: await count(db, "SELECT COUNT(*) AS n FROM client_queries WHERE tenant_id = ? AND status IN ('open','in_progress')", tenant),
    activeTasks: await count(db, "SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug = ? AND state IN ('queued','running','review')", tenant),
    failedTasks: await count(db, "SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug = ? AND state = 'failed'", tenant),
    confirmedBookings: await count(db, "SELECT COUNT(*) AS n FROM booking_operations WHERE tenant_slug = ? AND status = 'confirmed'", tenant),
    pendingApprovals: await count(db, "SELECT COUNT(*) AS n FROM owner_business_actions WHERE tenant_slug = ? AND state = 'awaiting_confirmation'", tenant),
    zoho: zohoRows === null ? null : Object.fromEntries(zohoRows.map(row => [row.service, row.enabled === 1])),
    channels: channelRows === null ? null : Object.fromEntries(channelRows.map(row => [row.provider, row.state])),
    telegramLinked: telegram === null ? null : telegram > 0,
    glassboxEvents: await count(db, "SELECT COUNT(*) AS n FROM glassbox_operation_events WHERE tenant_slug = ?", tenant),
  };
}

function personaList(raw: unknown): QuestionPersona[] {
  if (raw === undefined || raw === null) return [...QUESTION_PERSONAS];
  if (!Array.isArray(raw) || !raw.length || raw.length > QUESTION_PERSONAS.length ||
      raw.some(value => !QUESTION_PERSONAS.includes(value))) throw new ProspectInputError("Invalid personas");
  return [...new Set(raw as QuestionPersona[])];
}

function languageList(raw: unknown): QuestionLanguage[] {
  if (raw === undefined || raw === null) return ["ar", "en"];
  if (!Array.isArray(raw) || !raw.length || raw.some(value => !QUESTION_LANGUAGES.includes(value))) throw new ProspectInputError("Invalid languages");
  return [...new Set(raw as QuestionLanguage[])];
}

function limitOf(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) throw new ProspectInputError("Invalid limit");
  return value;
}

/** Pure generation over collected facts; no I/O. */
export function buildProspectQuestions(facts: ProspectFacts, options: { personas?: unknown; languages?: unknown; limit?: unknown } = {}): ProspectQuestionBank {
  const personas = personaList(options.personas);
  const languages = languageList(options.languages);
  const limit = limitOf(options.limit);
  const seen = new Map<string, ProspectQuestion>();
  for (const template of TEMPLATES) {
    if (!personas.includes(template.persona)) continue;
    if (template.when && !template.when(facts)) continue;
    const expectation = typeof template.expectation === "function" ? template.expectation(facts)
      : template.expectation ?? "answerable";
    for (const language of languages) {
      const id = `${template.persona}.${template.topic}.${language}`;
      if (seen.has(id)) continue;
      const text = (language === "ar" ? template.ar : template.en).replaceAll("{business}", facts.businessName);
      seen.set(id, {
        id, persona: template.persona, language, topic: template.topic, intent: template.intent,
        question: text, expected_source: template.source, capability: template.capability ?? null, expectation,
      });
    }
  }
  const all = [...seen.values()];
  const questions: ProspectQuestion[] = [];
  for (const persona of personas) {
    questions.push(...all.filter(question => question.persona === persona).slice(0, limit * languages.length));
  }
  const byPersona: ProspectQuestionBank["coverage"]["by_persona"] = {};
  for (const persona of personas) {
    const entries = questions.filter(question => question.persona === persona);
    byPersona[persona] = {
      total: entries.length,
      answerable: entries.filter(entry => entry.expectation === "answerable").length,
      needs_data: entries.filter(entry => entry.expectation === "needs_data").length,
      outside_scope: entries.filter(entry => entry.expectation === "outside_scope").length,
    };
  }
  const gaps = [...new Map(questions.filter(question => question.expectation !== "answerable")
    .map(question => [`${question.persona}.${question.topic}`, { persona: question.persona, topic: question.topic, expectation: question.expectation, source: question.expected_source }])).values()];
  return {
    contract: PROSPECT_QUESTIONS_CONTRACT,
    tenant_scope: facts.tenant,
    generated_at: Math.floor(Date.now() / 1000),
    pipeline: ["collect_facts", "generate", "classify", "dedupe", "summarize_coverage"],
    options: { personas, languages, limit_per_persona_language: limit },
    sources: {
      tenant: available(facts.status),
      knowledge: available(facts.knowledgeCount),
      calls: available(facts.callsToday),
      requests: available(facts.openRequests),
      tasks: available(facts.activeTasks),
      bookings: available(facts.confirmedBookings),
      approvals: available(facts.pendingApprovals),
      integrations: available(facts.zoho),
      channels: available(facts.channels),
      telegram: available(facts.telegramLinked),
      glassbox: available(facts.glassboxEvents),
    },
    coverage: { by_persona: byPersona, gaps },
    questions,
  };
}

export async function generateProspectQuestions(db: D1Database, tenant: string, options: { personas?: unknown; languages?: unknown; limit?: unknown } = {}) {
  return buildProspectQuestions(await collectProspectFacts(db, tenant), options);
}
