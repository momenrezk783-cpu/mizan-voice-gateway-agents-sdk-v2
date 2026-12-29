// ============================================================================
// CRM Autopilot (crm-autopilot) — hygiene, activity timeline, next-step queue
// ============================================================================
// Destination: src/lib/skills/crm-autopilot.ts
//
// What it does, in one run:
//   (a) Hygiene pass over the native CRM of record (business_customers,
//       business_opportunities, business_tasks, business_documents): duplicate
//       pairs, deals gone quiet, open deals with no next step, follow-up tasks
//       pointing at a missing record. Every finding is a PROPOSAL with current
//       and proposed side by side; the sweep itself never merges, moves,
//       closes or deletes anything.
//   (b) Activity logging: a call/message/email/meeting/note summary becomes one
//       timeline row (crm_autopilot_activities), idempotent per key. The full
//       transcript is never stored.
//   (c) A next-step queue: one row per open opportunity with owner, next
//       action and date. Each absent field is "غير متاح", never invented.
//
// Hard rules, enforced here and not only in SKILL.md:
//   - Tenant isolation: tenant_slug comes from the signed session and every
//     SQL statement binds it. A request body can never override it, and a
//     malformed slug is refused before any query.
//   - No invented number: a missing owner, date, value or document count is
//     "غير متاح" (NOT_AVAILABLE), never 0 and never a guessed date.
//   - No CRM stage change and no merge without an approval task: the proposal
//     is a company_tasks row in state 'review'; the write applies only after
//     the owner approves it, and the affected row is re-read from D1 before
//     success is reported.
//   - EGP always carries its ISO code, and calendar work is Africa/Cairo.
//   - Speech is Egyptian dialect; documents are MSA.
//
// It has no runtime imports on purpose: it is pure logic over D1 rows, so it
// runs unchanged in the Worker, under `node --test`, and in the skill's test.

export const CRM_SKILL_ID = "crm-autopilot";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const QUIET_DAYS_DEFAULT = 14;
export const APPROVAL_ROLE = "crm-autopilot";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
export const RECORD_ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/u;
export const MAX_SUMMARY_CHARS = 500;
export const MAX_OPPORTUNITIES = 500;
export const MAX_TASKS = 1000;
export const MAX_CUSTOMERS = 1000;
export const MAX_DOCUMENTS = 1000;
export const MAX_QUEUE_ROWS_IN_DOCUMENT = 25;
export const MAX_PROPOSALS_IN_DOCUMENT = 20;

export const OPPORTUNITY_STAGES = ["new", "qualified", "quotation", "negotiation", "won", "lost", "on_hold"] as const;
export type OpportunityStage = (typeof OPPORTUNITY_STAGES)[number];
export const OPEN_OPPORTUNITY_STAGES: ReadonlySet<string> = new Set(["new", "qualified", "quotation", "negotiation", "on_hold"]);

export const ACTIVITY_KINDS = ["call", "message", "email", "meeting", "note"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const STAGE_LABELS: Record<string, string> = {
  new: "جديد",
  qualified: "مؤهل",
  quotation: "عرض سعر",
  negotiation: "تفاوض",
  won: "مكسوب",
  lost: "خسارة",
  on_hold: "معلّق",
};

export const ACTIVITY_KIND_LABELS: Record<string, string> = {
  call: "مكالمة",
  message: "رسالة",
  email: "بريد",
  meeting: "اجتماع",
  note: "ملاحظة",
};

export const HYGIENE_LABELS: Record<string, string> = {
  duplicate_opportunity: "فرص مكررة",
  duplicate_customer: "عميل مكرر",
  quiet_deal: "فرصة ساكتة",
  missing_next_step: "من غير خطوة تالية",
  orphan_task: "مهمة يتيمة",
};

// ---------------------------------------------------------------------------
// Schema this module reads and writes (migration-046.sql in the integration patch)
// ---------------------------------------------------------------------------
// The timeline is the one table this skill adds. It is anchored to
// business_opportunities by id and to business_customers by phone_key, and the
// unique (tenant_slug, idempotency_key) is what makes logging idempotent.
export const CRM_AUTOPILOT_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS crm_autopilot_activities (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
    opportunity_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('call','message','email','meeting','note')),
    summary TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    source_kind TEXT,
    source_id TEXT,
    idempotency_key TEXT NOT NULL,
    created_by TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE (tenant_slug, idempotency_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_crm_autopilot_activities_tenant
    ON crm_autopilot_activities(tenant_slug, opportunity_id, occurred_at DESC)`,
];

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface CrmStatement {
  bind(...values: unknown[]): {
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    run(): Promise<{ meta?: { changes?: number } }>;
  };
}
export interface CrmDb {
  prepare(sql: string): CrmStatement;
}
export interface CrmEnv {
  DB?: CrmDb;
}

// ---------------------------------------------------------------------------
// Rows read from the native ledger
// ---------------------------------------------------------------------------
export interface OpportunityRow {
  id: string;
  phone_key: string | null;
  title: string;
  stage: string;
  value_egp: number | null;
  status: string;
  created_at: number;
  updated_at: number;
}
export interface TaskRow {
  id: string;
  phone_key: string | null;
  title: string;
  status: string;
  due_at: number | null;
  assignee: string | null;
  source_kind: string;
  source_id: string | null;
  created_at: number;
  updated_at: number;
}
export interface CustomerRow {
  phone_key: string;
  organization: string | null;
  source: string;
  first_seen_at: number;
  last_seen_at: number;
  updated_at: number;
}
export interface DocumentRow {
  id: string;
  phone_key: string | null;
  kind: string;
  title: string;
  created_at: number;
}
interface ApprovalRow {
  id: string;
  tenant_slug: string;
  role: string;
  state: string;
  reviewed_by: string | null;
  result: string | null;
}
export interface ActivityEntry {
  id: string;
  tenant_slug: string;
  opportunity_id: string | null;
  kind: string;
  summary: string;
  occurred_at: number;
  created_at: number;
}

// ---------------------------------------------------------------------------
// Formatting: absence stays absent, money keeps its currency, time is Cairo
// ---------------------------------------------------------------------------
const EGP_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const CAIRO_DATE_PARTS = new Intl.DateTimeFormat("en", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  numberingSystem: "latn", calendar: "iso8601",
});
const CAIRO_STAMP = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE, dateStyle: "medium", timeStyle: "short",
});

export function normalizeDigits(value: string): string {
  return String(value ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

/** Fold Arabic orthography and spacing so "شركة النور" and "شركه  النور" match. */
export function normalizeText(value: string): string {
  return normalizeDigits(String(value ?? ""))
    .replace(/[\u0640\u064b-\u065f\u0670]/gu, "")
    .replace(/[أإآٱ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

/** Whole EGP from the ledger always carries its ISO code; null is "غير متاح". */
export function formatEgp(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return NOT_AVAILABLE;
  return EGP_FORMAT.format(Math.round(value)) + " جنيه مصري (EGP)";
}

export function stageLabel(stage: string): string {
  return STAGE_LABELS[stage] ?? (stage || NOT_AVAILABLE);
}

export function formatCount(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : NOT_AVAILABLE;
}

export function cairoIsoDate(epochSeconds: number): string {
  if (!Number.isFinite(epochSeconds)) return NOT_AVAILABLE;
  const parts = CAIRO_DATE_PARTS.formatToParts(new Date(epochSeconds * 1000));
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function cairoDateTime(epochSeconds: number): string {
  if (!Number.isFinite(epochSeconds)) return NOT_AVAILABLE;
  return CAIRO_STAMP.format(new Date(epochSeconds * 1000)) + " (" + TIME_ZONE + ")";
}

export function cairoDate(now: Date): string {
  return cairoIsoDate(Math.floor(now.getTime() / 1000));
}

function toEpochSeconds(value: number | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? Math.floor(value.getTime() / 1000) : null;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  return null;
}

function parseEpochValue(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  const text = normalizeDigits(String(value)).trim();
  if (/^\d{13}$/u.test(text)) return Math.floor(Number(text) / 1000);
  if (/^\d{9,11}$/u.test(text)) return Number(text);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

/**
 * Local subset of the gateway's redactPII for text stored in D1: emails,
 * Egyptian mobiles and national IDs are masked. No key is needed and no
 * digit is changed other than by masking.
 */
export function maskSensitive(text: string): string {
  return String(text ?? "")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]{2,}/gu, "[بريد إلكتروني]")
    .replace(/(?:\+?20|0020)[\s-]?0?1[0125](?:[\s-]?\d){8}\b|\b01[0125](?:[\s-]?\d){8}\b/gu, "[رقم موبايل]")
    .replace(/\b\d{14}\b/gu, "[رقم قومي]");
}

// ---------------------------------------------------------------------------
// Small deterministic identities
// ---------------------------------------------------------------------------
function contentId(parts: string[]): string {
  const text = parts.join("\u0000");
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 2246822519);
  }
  const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0");
  return hex(first) + hex(second);
}

function assertTenant(value: string): string {
  const slug = String(value ?? "");
  if (!TENANT_SLUG_PATTERN.test(slug)) throw new Error("invalid_tenant_slug");
  return slug;
}

function isMissingTable(error: unknown): boolean {
  return /no such (?:table|column|index)/iu.test(String(error)) || /has no column named/iu.test(String(error));
}

function dbRequired(env: CrmEnv): CrmDb | null {
  return env.DB ?? null;
}

// ---------------------------------------------------------------------------
// Reading the pipeline
// ---------------------------------------------------------------------------
interface PipelineSnapshot {
  available: boolean;
  opportunitiesTruncated: boolean;
  opportunities: OpportunityRow[];
  tasks: TaskRow[];
  customers: CustomerRow[];
  documents: DocumentRow[];
  documentsAvailable: boolean;
  activityLastAt: Map<string, number>;
  activityLogAvailable: boolean;
  notes_ar: string[];
}

async function readPipeline(db: CrmDb, tenantSlug: string): Promise<PipelineSnapshot> {
  const notes: string[] = [];
  const settled = await Promise.allSettled([
    db.prepare(`SELECT id,phone_key,title,stage,value_egp,status,created_at,updated_at
      FROM business_opportunities WHERE tenant_slug=? ORDER BY created_at ASC,id ASC LIMIT ${MAX_OPPORTUNITIES}`)
      .bind(tenantSlug).all<OpportunityRow>(),
    db.prepare(`SELECT id,phone_key,title,status,due_at,assignee,source_kind,source_id,created_at,updated_at
      FROM business_tasks WHERE tenant_slug=? ORDER BY created_at ASC,id ASC LIMIT ${MAX_TASKS}`)
      .bind(tenantSlug).all<TaskRow>(),
    db.prepare(`SELECT phone_key,organization,source,first_seen_at,last_seen_at,updated_at
      FROM business_customers WHERE tenant_slug=? ORDER BY last_seen_at DESC,phone_key ASC LIMIT ${MAX_CUSTOMERS}`)
      .bind(tenantSlug).all<CustomerRow>(),
    db.prepare(`SELECT id,phone_key,kind,title,created_at
      FROM business_documents WHERE tenant_slug=? ORDER BY created_at DESC,id ASC LIMIT ${MAX_DOCUMENTS}`)
      .bind(tenantSlug).all<DocumentRow>(),
  ]);
  const [opportunityResult, taskResult, customerResult, documentResult] = settled;
  if (opportunityResult.status !== "fulfilled" || taskResult.status !== "fulfilled"
    || customerResult.status !== "fulfilled" || documentResult.status !== "fulfilled") {
    const reason = [opportunityResult, taskResult, customerResult, documentResult]
      .find(result => result.status === "rejected")?.reason;
    if (!isMissingTable(reason)) throw reason;
    return {
      available: false, opportunitiesTruncated: false, opportunities: [], tasks: [], customers: [], documents: [],
      documentsAvailable: false, activityLastAt: new Map(), activityLogAvailable: false,
      notes_ar: ["سجل المنشأة غير متاح حتى تطبيق migration 025: الأرقام تظهر «غير متاح»، وليست صفرًا."],
    };
  }
  const opportunityRows = opportunityResult.value;
  const taskRows = taskResult.value;
  const customerRows = customerResult.value;
  const documentRows = documentResult.value;
  const opportunitiesTruncated = opportunityRows.results.length >= MAX_OPPORTUNITIES;
  if (opportunitiesTruncated) notes.push(`الفرص مقروءة بأول ${MAX_OPPORTUNITIES} سجل فقط.`);
  if (taskRows.results.length >= MAX_TASKS) notes.push(`المهام مقروءة بأول ${MAX_TASKS} سجل فقط.`);

  const activityLastAt = new Map<string, number>();
  let activityLogAvailable = true;
  try {
    const rows = await db.prepare(`SELECT opportunity_id, MAX(occurred_at) AS last_at
      FROM crm_autopilot_activities WHERE tenant_slug=? AND opportunity_id IS NOT NULL
      GROUP BY opportunity_id`).bind(tenantSlug).all<{ opportunity_id: string; last_at: number }>();
    for (const row of rows.results) activityLastAt.set(row.opportunity_id, Number(row.last_at));
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    activityLogAvailable = false;
    notes.push("سجل الأنشطة غير متاح حتى تطبيق migration-046.sql: آخر تواصل يُحسب من الفرصة والمهام فقط.");
  }
  return {
    available: true,
    opportunitiesTruncated,
    opportunities: opportunityRows.results,
    tasks: taskRows.results,
    customers: customerRows.results,
    documents: documentRows.results,
    documentsAvailable: true,
    activityLastAt, activityLogAvailable, notes_ar: notes,
  };
}

function linkedTasksFor(snapshot: PipelineSnapshot, opportunityId: string): TaskRow[] {
  return snapshot.tasks.filter(task => task.source_kind === "opportunity" && task.source_id === opportunityId);
}

function openTasksFor(snapshot: PipelineSnapshot, opportunityId: string): TaskRow[] {
  return linkedTasksFor(snapshot, opportunityId)
    .filter(task => task.status === "open" || task.status === "in_progress")
    .sort((a, b) =>
      (a.due_at === null ? 1 : 0) - (b.due_at === null ? 1 : 0)
      || (a.due_at ?? 0) - (b.due_at ?? 0)
      || a.created_at - b.created_at
      || a.id.localeCompare(b.id));
}

function lastTouchFor(snapshot: PipelineSnapshot, opportunity: OpportunityRow): number {
  let last = Number(opportunity.updated_at) || 0;
  for (const task of linkedTasksFor(snapshot, opportunity.id)) last = Math.max(last, Number(task.updated_at) || 0);
  last = Math.max(last, snapshot.activityLastAt.get(opportunity.id) ?? 0);
  return last;
}

// ---------------------------------------------------------------------------
// The next-step queue
// ---------------------------------------------------------------------------
export interface QueueRow {
  opportunity_id: string;
  title: string;
  stage: string;
  stage_label: string;
  status: string;
  value_egp: number | null;
  value_display: string;
  customer_organization: string;
  owner: string;
  next_step: string;
  due_at: number | null;
  due_display: string;
  overdue: boolean;
  open_tasks: number;
  documents_count: number | null;
  latest_document: string;
  last_touch_at: number;
  last_touch_display: string;
  quiet_days: number;
  quiet: boolean;
}

export interface QueueOptions {
  now?: number | Date | null;
  quietDays?: number | null;
}

export interface QueueResult {
  available: boolean;
  rows: QueueRow[];
  quiet_days: number;
  notes_ar: string[];
}

export async function buildNextStepQueue(env: CrmEnv, tenantSlug: string, options: QueueOptions = {}): Promise<QueueResult> {
  const tenant = assertTenant(tenantSlug);
  const now = toEpochSeconds(options.now) ?? Math.floor(Date.now() / 1000);
  const quietDays = typeof options.quietDays === "number" && Number.isFinite(options.quietDays) && options.quietDays >= 0
    ? Math.floor(options.quietDays) : QUIET_DAYS_DEFAULT;
  const db = dbRequired(env);
  if (!db) return { available: false, rows: [], quiet_days: quietDays, notes_ar: ["D1 غير متاح: الطابور غير متاح."] };
  const snapshot = await readPipeline(db, tenant);
  if (!snapshot.available) return { available: false, rows: [], quiet_days: quietDays, notes_ar: snapshot.notes_ar };

  const customersByPhone = new Map(snapshot.customers.map(customer => [customer.phone_key, customer] as const));
  const documentsByPhone = new Map<string, DocumentRow[]>();
  for (const document of snapshot.documents) {
    if (!document.phone_key) continue;
    const list = documentsByPhone.get(document.phone_key) ?? [];
    list.push(document);
    documentsByPhone.set(document.phone_key, list);
  }

  const rows: QueueRow[] = [];
  for (const opportunity of snapshot.opportunities) {
    if (opportunity.status !== "open") continue;
    const open = openTasksFor(snapshot, opportunity.id);
    const first = open[0] ?? null;
    const owner = open.find(task => task.assignee && task.assignee.trim())?.assignee?.trim() ?? null;
    const dueAt = open.reduce<number | null>((min, task) =>
      task.due_at !== null && (min === null || task.due_at < min) ? task.due_at : min, null);
    const lastTouch = lastTouchFor(snapshot, opportunity);
    const quietDaysForRow = Math.max(0, Math.floor((now - lastTouch) / 86_400));
    const documents = snapshot.documentsAvailable && opportunity.phone_key
      ? documentsByPhone.get(opportunity.phone_key) ?? [] : null;
    const latest = documents && documents.length ? documents[0] : null;
    rows.push({
      opportunity_id: opportunity.id,
      title: String(opportunity.title ?? "").slice(0, 200),
      stage: opportunity.stage,
      stage_label: stageLabel(opportunity.stage),
      status: opportunity.status,
      value_egp: typeof opportunity.value_egp === "number" ? opportunity.value_egp : null,
      value_display: formatEgp(opportunity.value_egp),
      customer_organization: customersByPhone.get(opportunity.phone_key ?? "")?.organization?.trim() || NOT_AVAILABLE,
      owner: owner ?? NOT_AVAILABLE,
      next_step: first ? String(first.title ?? "").slice(0, 200) : NOT_AVAILABLE,
      due_at: dueAt,
      due_display: dueAt === null ? NOT_AVAILABLE : cairoIsoDate(dueAt),
      overdue: dueAt !== null && dueAt < now,
      open_tasks: open.length,
      documents_count: documents === null ? null : documents.length,
      latest_document: latest ? `${String(latest.title ?? "").slice(0, 120)} · ${cairoIsoDate(latest.created_at)}` : NOT_AVAILABLE,
      last_touch_at: lastTouch,
      last_touch_display: cairoDateTime(lastTouch),
      quiet_days: quietDaysForRow,
      quiet: now - lastTouch > quietDays * 86_400,
    });
  }
  rows.sort((a, b) =>
    Number(b.quiet) - Number(a.quiet)
    || b.quiet_days - a.quiet_days
    || (b.value_egp ?? -1) - (a.value_egp ?? -1)
    || (a.due_at ?? Number.MAX_SAFE_INTEGER) - (b.due_at ?? Number.MAX_SAFE_INTEGER)
    || a.opportunity_id.localeCompare(b.opportunity_id));
  return { available: true, rows, quiet_days: quietDays, notes_ar: snapshot.notes_ar };
}

// ---------------------------------------------------------------------------
// Hygiene pass: findings only, each with its proposed fix
// ---------------------------------------------------------------------------
export type HygieneKind = "duplicate_opportunity" | "duplicate_customer" | "quiet_deal" | "missing_next_step" | "orphan_task";

export interface HygieneProposal {
  id: string;
  kind: HygieneKind;
  label: string;
  title: string;
  record_ids: string[];
  current: string;
  proposed: string;
  evidence: string;
  requires_approval: true;
}

export interface HygieneCounts {
  duplicate_groups: number | null;
  quiet_deals: number | null;
  missing_next_step: number | null;
  orphan_tasks: number | null;
}

export interface HygieneOptions {
  now?: number | Date | null;
  quietDays?: number | null;
  /** A queue already built for the same tenant and clock, to avoid a second read. */
  queue?: QueueResult | null;
}

export interface HygieneResult {
  available: boolean;
  proposals: HygieneProposal[];
  counts: HygieneCounts;
  notes_ar: string[];
}

const UNAVAILABLE_COUNTS: HygieneCounts = {
  duplicate_groups: null, quiet_deals: null, missing_next_step: null, orphan_tasks: null,
};

function proposalId(kind: string, recordIds: string[]): string {
  return "hyg-" + contentId([kind, ...recordIds]).slice(0, 24);
}

export async function runHygieneSweep(env: CrmEnv, tenantSlug: string, options: HygieneOptions = {}): Promise<HygieneResult> {
  const tenant = assertTenant(tenantSlug);
  const now = toEpochSeconds(options.now) ?? Math.floor(Date.now() / 1000);
  const quietDays = typeof options.quietDays === "number" && Number.isFinite(options.quietDays) && options.quietDays >= 0
    ? Math.floor(options.quietDays) : QUIET_DAYS_DEFAULT;
  const db = dbRequired(env);
  if (!db) return { available: false, proposals: [], counts: { ...UNAVAILABLE_COUNTS }, notes_ar: ["D1 غير متاح: فحص النظافة غير متاح."] };
  const snapshot = await readPipeline(db, tenant);
  if (!snapshot.available) return { available: false, proposals: [], counts: { ...UNAVAILABLE_COUNTS }, notes_ar: snapshot.notes_ar };
  const queue = options.queue ?? await buildNextStepQueue({ DB: db }, tenant, { now, quietDays });
  const notes = [...queue.notes_ar];
  const proposals: HygieneProposal[] = [];

  // 1) Duplicate opportunities: same customer (phone_key) and same folded title.
  const opportunityGroups = new Map<string, OpportunityRow[]>();
  for (const opportunity of snapshot.opportunities) {
    if (opportunity.status !== "open" || !opportunity.phone_key) continue;
    const key = opportunity.phone_key + "|" + normalizeText(opportunity.title);
    const list = opportunityGroups.get(key) ?? [];
    list.push(opportunity);
    opportunityGroups.set(key, list);
  }
  let duplicateGroups = 0;
  for (const group of opportunityGroups.values()) {
    if (group.length < 2) continue;
    duplicateGroups++;
    const ids = group.map(row => row.id);
    const summary = group.map(row =>
      `${row.id} (${stageLabel(row.stage)}، ${formatEgp(row.value_egp)}، آخر تحديث ${cairoIsoDate(row.updated_at)})`).join(" · ");
    const primary = ids[0];
    proposals.push({
      id: proposalId("duplicate_opportunity", ids),
      kind: "duplicate_opportunity", label: HYGIENE_LABELS.duplicate_opportunity,
      title: `«${String(group[0].title ?? "").slice(0, 80)}» مكررة ${group.length} مرات لنفس العميل`,
      record_ids: ids,
      current: summary,
      proposed: `بعد اعتماد المالك: دمج الفرص التانية في ${primary} — المكررة تتلغى (status=cancelled، بدون حذف) وتنتقل مهامها المفتوحة للأساسية. الأمر: {"action":"propose_merge","primary_id":"${primary}","duplicate_id":"${ids[1] ?? primary}"}`,
      evidence: "نفس phone_key ونفس العنوان بعد تطبيع الحروف والمسافات.",
      requires_approval: true,
    });
  }

  // 2) Duplicate customer profiles: the same organization under several phone keys.
  const customerGroups = new Map<string, CustomerRow[]>();
  for (const customer of snapshot.customers) {
    const organization = normalizeText(customer.organization ?? "");
    if (!organization) continue;
    const list = customerGroups.get(organization) ?? [];
    list.push(customer);
    customerGroups.set(organization, list);
  }
  for (const group of customerGroups.values()) {
    if (group.length < 2) continue;
    duplicateGroups++;
    const ids = group.map(row => row.phone_key);
    const primary = ids[0];
    proposals.push({
      id: proposalId("duplicate_customer", ids),
      kind: "duplicate_customer", label: HYGIENE_LABELS.duplicate_customer,
      title: `«${String(group[0].organization ?? "").slice(0, 80)}» مسجل ${group.length} ملفات عميل`,
      record_ids: ids,
      current: group.map(row => `${row.phone_key} (آخر ظهور ${cairoIsoDate(row.last_seen_at)})`).join(" · "),
      proposed: `راجع الملفات وقرر: إبقاء ${primary} ودمج الباقي يدويًا. ميزان لا يحذف عميلًا ولا يدمج جهات اتصال مشفرة من غير قرارك.`,
      evidence: "نفس اسم المؤسسة بعد تطبيع النص، ومعرّفات عميل مختلفة.",
      requires_approval: true,
    });
  }

  // 3) Quiet deals and 4) deals with no next step come from the queue rows.
  const queueRows = queue.available ? queue.rows : [];
  for (const row of queueRows) {
    if (!row.quiet) continue;
    const next = row.next_step !== NOT_AVAILABLE
      ? `الخطوة الحالية «${row.next_step}»${row.overdue ? ` متأخرة عن ${row.due_display}` : row.due_at === null ? " بدون تاريخ" : ` بتاريخ ${row.due_display}`}؛ راجعها أو أعد جدولتها.`
      : "مفيش خطوة تالية مسجلة.";
    proposals.push({
      id: proposalId("quiet_deal", [row.opportunity_id]),
      kind: "quiet_deal", label: HYGIENE_LABELS.quiet_deal,
      title: `«${row.title}» ساكتة من ${row.quiet_days} يوم`,
      record_ids: [row.opportunity_id],
      current: `المرحلة ${row.stage_label} · المسؤول ${row.owner} · آخر تواصل ${row.last_touch_display}`,
      proposed: `${next} افتح مهمة متابعة بمسؤول وتاريخ تحدده أنت — مفيش تاريخ مخترع من عندي.`,
      evidence: `آخر نشاط/تحديث أقدم من ${quietDays} يوم.`,
      requires_approval: true,
    });
  }
  for (const row of queueRows) {
    if (row.open_tasks > 0) continue;
    proposals.push({
      id: proposalId("missing_next_step", [row.opportunity_id]),
      kind: "missing_next_step", label: HYGIENE_LABELS.missing_next_step,
      title: `«${row.title}» من غير خطوة تالية`,
      record_ids: [row.opportunity_id],
      current: `المرحلة ${row.stage_label} · القيمة ${row.value_display} · المسؤول ${row.owner}`,
      proposed: "أضف مهمة متابعة بمسؤول وتاريخ (schedule_followup) وبعدها أعد التشغيل.",
      evidence: "مفيش مهمة مفتوحة مرتبطة بالفرصة.",
      requires_approval: true,
    });
  }

  // 5) Orphan tasks: an open task pointing at an opportunity that is not there.
  // With the opportunity read capped, an id outside the cap is not necessarily
  // missing, so the check is skipped instead of reporting false orphans.
  let orphanTasks: number | null = 0;
  if (snapshot.opportunitiesTruncated) {
    orphanTasks = null;
    notes.push(`فحص المهام اليتيمة تخطّي: قراءة الفرص وصلت للحد ${MAX_OPPORTUNITIES}، فمش ممكن نقرر إن source_id مش موجود.`);
  } else {
    const opportunityIds = new Set(snapshot.opportunities.map(row => row.id));
    for (const task of snapshot.tasks) {
      if (task.status !== "open" && task.status !== "in_progress") continue;
      if (task.source_kind !== "opportunity" || !task.source_id) continue;
      if (opportunityIds.has(task.source_id)) continue;
      proposals.push({
        id: proposalId("orphan_task", [task.id, task.source_id]),
        kind: "orphan_task", label: HYGIENE_LABELS.orphan_task,
        title: `مهمة «${String(task.title ?? "").slice(0, 80)}» مرتبطة بسجل مش موجود`,
        record_ids: [task.id, task.source_id],
        current: `المهمة ${task.id} · الحالة ${task.status} · المسؤول ${task.assignee?.trim() || NOT_AVAILABLE} · المصدر ${task.source_id}`,
        proposed: "اربطها بفرصة صحيحة أو ألغها (update_followup إلى cancelled) بعد قرارك.",
        evidence: "source_kind=opportunity وsource_id مش موجود في فرص المنشأة.",
        requires_approval: true,
      });
    }
  }

  const counts: HygieneCounts = {
    duplicate_groups: duplicateGroups,
    quiet_deals: queueRows.filter(row => row.quiet).length,
    missing_next_step: queueRows.filter(row => row.open_tasks === 0).length,
    orphan_tasks: orphanTasks,
  };
  if (proposals.length > MAX_PROPOSALS_IN_DOCUMENT) notes.push(`الفحص عرض أول ${MAX_PROPOSALS_IN_DOCUMENT} مقترح؛ العدد الكلي ${proposals.length}.`);
  return { available: true, proposals, counts, notes_ar: notes };
}

// ---------------------------------------------------------------------------
// Activity logging: one timeline row per event, idempotent
// ---------------------------------------------------------------------------
export interface LogActivityInput {
  kind: string;
  summary: string;
  occurredAt?: number | string | null;
  opportunityId?: string | null;
  idempotencyKey?: string | null;
  sourceKind?: string | null;
  sourceId?: string | null;
  createdBy?: string | null;
  approved: boolean;
}

export interface LogActivityResult {
  ok: boolean;
  available: boolean;
  replayed: boolean;
  code?: string;
  id?: string;
  entry?: ActivityEntry;
  detail: string;
}

export async function logActivity(env: CrmEnv, tenantSlug: string, input: LogActivityInput): Promise<LogActivityResult> {
  const tenant = assertTenant(tenantSlug);
  if (input.approved !== true) {
    return { ok: false, available: true, replayed: false, code: "approval_required",
      detail: "تسجيل النشاط محتاج طلبًا صريحًا من المالك؛ مفيش كتابة من غير موافقته." };
  }
  if (!ACTIVITY_KINDS.includes(input.kind as ActivityKind)) {
    return { ok: false, available: true, replayed: false, code: "invalid_kind",
      detail: `نوع النشاط لازم واحد من: ${ACTIVITY_KINDS.join("، ")}.` };
  }
  const summary = maskSensitive(String(input.summary ?? "").replace(/\s+/gu, " ").trim()).slice(0, MAX_SUMMARY_CHARS);
  if (summary.length < 3) return { ok: false, available: true, replayed: false, code: "invalid_summary", detail: "ملخص النشاط قصير جدًا." };
  const opportunityId = input.opportunityId ? String(input.opportunityId) : null;
  if (opportunityId && !RECORD_ID_PATTERN.test(opportunityId)) {
    return { ok: false, available: true, replayed: false, code: "invalid_opportunity_id", detail: "معرّف الفرصة غير صالح." };
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  let occurredAt = nowSeconds;
  if (input.occurredAt !== undefined && input.occurredAt !== null && input.occurredAt !== "") {
    const parsed = parseEpochValue(input.occurredAt);
    if (parsed === null) return { ok: false, available: true, replayed: false, code: "invalid_occurred_at", detail: "وقت النشاط غير مفهوم." };
    occurredAt = parsed;
  }
  if (occurredAt > nowSeconds + 3_600) {
    return { ok: false, available: true, replayed: false, code: "future_activity",
      detail: "وقت النشاط في المستقبل؛ سجّل النشاط بعد ما يحصل." };
  }
  const db = dbRequired(env);
  if (!db) return { ok: false, available: false, replayed: false, code: "unavailable", detail: "D1 غير متاح." };
  if (opportunityId) {
    try {
      const found = await db.prepare("SELECT 1 AS ok FROM business_opportunities WHERE id=? AND tenant_slug=?")
        .bind(opportunityId, tenant).first();
      if (!found) return { ok: false, available: true, replayed: false, code: "not_found", detail: "الفرصة غير موجودة لهذه المنشأة." };
    } catch (error) {
      if (!isMissingTable(error)) throw error;
      return { ok: false, available: false, replayed: false, code: "unavailable", detail: "سجل الفرص غير متاح حتى migration 025." };
    }
  }
  const key = input.idempotencyKey
    ? String(input.idempotencyKey).slice(0, 512)
    : [input.kind, opportunityId ?? "", String(occurredAt), summary].join("|");
  const id = "act-" + contentId([tenant, key]).slice(0, 40);
  const sourceKind = input.sourceKind ? String(input.sourceKind).slice(0, 32) : null;
  const sourceId = input.sourceId ? String(input.sourceId).slice(0, 128) : null;
  const createdBy = input.createdBy ? String(input.createdBy).slice(0, 120) : null;
  let changes = 0;
  try {
    changes = (await db.prepare(`INSERT OR IGNORE INTO crm_autopilot_activities
      (id,tenant_slug,opportunity_id,kind,summary,occurred_at,source_kind,source_id,idempotency_key,created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, tenant, opportunityId, input.kind, summary, occurredAt, sourceKind, sourceId, key, createdBy).run()).meta?.changes ?? 0;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { ok: false, available: false, replayed: false, code: "unavailable", detail: "سجل الأنشطة غير متاح حتى migration-046.sql." };
  }
  const saved = await db.prepare(`SELECT id,tenant_slug,opportunity_id,kind,summary,occurred_at,created_at
    FROM crm_autopilot_activities WHERE id=? AND tenant_slug=?`).bind(id, tenant).first<ActivityEntry>();
  if (!saved) return { ok: false, available: true, replayed: false, code: "not_saved", detail: "النشاط لم يُحفظ لهذه المنشأة." };
  if (saved.summary !== summary || saved.kind !== input.kind || (saved.opportunity_id ?? null) !== opportunityId) {
    return { ok: false, available: true, replayed: false, code: "conflict", id,
      detail: "نفس المفتاح مستخدم بمحتوى مختلف؛ لم يُكتب نشاط جديد." };
  }
  return {
    ok: true, available: true, replayed: changes === 0, id, entry: saved,
    detail: changes === 0 ? "النشاط مسجل بالفعل بنفس المفتاح." : "اتسجل النشاط في خط زمن العميل.",
  };
}

// ---------------------------------------------------------------------------
// Approval tasks: proposals live in company_tasks, the write waits for review
// ---------------------------------------------------------------------------
export interface StageChangeInput {
  opportunityId: string;
  toStage: string;
  evidence?: string | null;
  createdBy?: string | null;
}
export interface MergeInput {
  primaryId: string;
  duplicateId: string;
  evidence?: string | null;
  createdBy?: string | null;
}
export interface ApprovalResult {
  ok: boolean;
  available: boolean;
  created: boolean;
  taskId?: string;
  detail: string;
}
export interface ApplyResult {
  ok: boolean;
  available: boolean;
  verified: boolean;
  code?: string;
  stage?: string;
  status?: string;
  taskId?: string;
  detail: string;
}

interface StageChangeProposal {
  kind: "crm.stage_change";
  task_id: string;
  tenant: string;
  opportunity_id: string;
  title: string;
  from_stage: string;
  to_stage: string;
  value_egp: number | null;
  evidence: string;
  created_by: string | null;
  created_at: number;
}
interface MergeProposal {
  kind: "crm.merge";
  task_id: string;
  tenant: string;
  primary_id: string;
  duplicate_id: string;
  primary_title: string;
  duplicate_title: string;
  duplicate_stage: string;
  evidence: string;
  created_by: string | null;
  created_at: number;
}
type ApprovalProposal = StageChangeProposal | MergeProposal;

function parseProposal(text: string | null): ApprovalProposal | null {
  if (!text) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "crm.stage_change" && typeof record.task_id === "string" && typeof record.tenant === "string"
    && typeof record.opportunity_id === "string" && typeof record.from_stage === "string" && typeof record.to_stage === "string") {
    return {
      kind: "crm.stage_change", task_id: record.task_id, tenant: record.tenant,
      opportunity_id: record.opportunity_id,
      title: typeof record.title === "string" ? record.title : "",
      from_stage: record.from_stage, to_stage: record.to_stage,
      value_egp: typeof record.value_egp === "number" && Number.isFinite(record.value_egp) ? record.value_egp : null,
      evidence: typeof record.evidence === "string" ? record.evidence : "",
      created_by: typeof record.created_by === "string" ? record.created_by : null,
      created_at: typeof record.created_at === "number" ? record.created_at : 0,
    };
  }
  if (record.kind === "crm.merge" && typeof record.task_id === "string" && typeof record.tenant === "string"
    && typeof record.primary_id === "string" && typeof record.duplicate_id === "string") {
    return {
      kind: "crm.merge", task_id: record.task_id, tenant: record.tenant,
      primary_id: record.primary_id, duplicate_id: record.duplicate_id,
      primary_title: typeof record.primary_title === "string" ? record.primary_title : "",
      duplicate_title: typeof record.duplicate_title === "string" ? record.duplicate_title : "",
      duplicate_stage: typeof record.duplicate_stage === "string" ? record.duplicate_stage : "",
      evidence: typeof record.evidence === "string" ? record.evidence : "",
      created_by: typeof record.created_by === "string" ? record.created_by : null,
      created_at: typeof record.created_at === "number" ? record.created_at : 0,
    };
  }
  return null;
}

async function saveApprovalTask(
  db: CrmDb, tenantSlug: string, proposal: ApprovalProposal, brief: string,
): Promise<ApprovalResult> {
  let changes = 0;
  try {
    changes = (await db.prepare(`INSERT OR IGNORE INTO company_tasks(id,tenant_slug,role,brief,state,result)
      SELECT ?,?,?,?, 'review', ?
      WHERE EXISTS(SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`)
      .bind(proposal.task_id, tenantSlug, APPROVAL_ROLE, brief.slice(0, 200), JSON.stringify(proposal), tenantSlug)
      .run()).meta?.changes ?? 0;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { ok: false, available: false, created: false, taskId: proposal.task_id,
      detail: "جدول مهام الاعتماد غير متاح في قاعدة البيانات دي." };
  }
  const saved = await db.prepare(`SELECT id,tenant_slug,role,state,reviewed_by,result FROM company_tasks WHERE id=? AND tenant_slug=?`)
    .bind(proposal.task_id, tenantSlug).first<ApprovalRow>();
  if (!saved) return { ok: false, available: true, created: false, taskId: proposal.task_id,
    detail: "طلب الاعتماد لم يُحفظ لهذه المنشأة (المنشأة غير موجودة أو موقوفة؟)." };
  if (saved.role !== APPROVAL_ROLE) return { ok: false, available: true, created: false, taskId: proposal.task_id,
    detail: "معرّف الطلب مستخدم لمهمة تانية؛ لم يُعدّل شيء." };
  const savedProposal = parseProposal(saved.result);
  if (!savedProposal || savedProposal.kind !== proposal.kind || savedProposal.task_id !== proposal.task_id) {
    return { ok: false, available: true, created: false, taskId: proposal.task_id,
      detail: "محتوى الطلب المحفوظ لا يطابق المقترح؛ راجع المهمة يدويًا." };
  }
  if (changes === 1) return { ok: true, available: true, created: true, taskId: proposal.task_id,
    detail: "اتفتح طلب اعتماد للمالك؛ مفيش تغيير في السجل قبل اعتماده." };
  if (saved.state === "approved") return { ok: true, available: true, created: false, taskId: proposal.task_id,
    detail: "نفس الطلب موجود ومعتمد بالفعل." };
  if (saved.state === "rejected") return { ok: false, available: true, created: false, taskId: proposal.task_id,
    detail: "نفس الطلب موجود واترفض؛ غيّر المقترح أو راجع المالك." };
  return { ok: true, available: true, created: false, taskId: proposal.task_id,
    detail: "نفس الطلب موجود بالفعل وفي انتظار الاعتماد." };
}

async function readApproval(
  db: CrmDb, tenantSlug: string, taskId: string,
): Promise<{ task: ApprovalRow; proposal: ApprovalProposal } | { code: string; detail: string }> {
  if (!RECORD_ID_PATTERN.test(String(taskId ?? ""))) return { code: "invalid_id", detail: "معرّف طلب غير صالح." };
  let task: ApprovalRow | null;
  try {
    task = await db.prepare(`SELECT id,tenant_slug,role,state,reviewed_by,result FROM company_tasks WHERE id=? AND tenant_slug=?`)
      .bind(taskId, tenantSlug).first<ApprovalRow>();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { code: "unavailable", detail: "جدول مهام الاعتماد غير متاح." };
  }
  if (!task) return { code: "not_found", detail: "مفيش طلب اعتماد بالمعرّف ده لهذه المنشأة." };
  if (task.role !== APPROVAL_ROLE) return { code: "not_an_approval_task", detail: "المهمة دي مش طلب اعتماد من أوتوبايلوت الـCRM." };
  const proposal = parseProposal(task.result);
  if (!proposal || proposal.tenant !== tenantSlug || proposal.task_id !== task.id) {
    return { code: "invalid_proposal", detail: "محتوى طلب الاعتماد غير صالح لهذه المنشأة." };
  }
  if (task.state !== "approved" || !task.reviewed_by) {
    return { code: "approval_required", detail: "طلب الاعتماد لسه مااتعتمدش؛ مفيش تغيير في السجل." };
  }
  return { task, proposal };
}

export async function proposeStageChange(env: CrmEnv, tenantSlug: string, input: StageChangeInput): Promise<ApprovalResult> {
  const tenant = assertTenant(tenantSlug);
  const db = dbRequired(env);
  if (!db) return { ok: false, available: false, created: false, detail: "D1 غير متاح." };
  if (!RECORD_ID_PATTERN.test(String(input.opportunityId ?? ""))) {
    return { ok: false, available: true, created: false, detail: "معرّف الفرصة غير صالح." };
  }
  if (!OPPORTUNITY_STAGES.includes(input.toStage as OpportunityStage)) {
    return { ok: false, available: true, created: false, detail: "المرحلة المطلوبة غير معروفة." };
  }
  let current: OpportunityRow | null;
  try {
    current = await db.prepare(`SELECT id,phone_key,title,stage,value_egp,status,created_at,updated_at
      FROM business_opportunities WHERE id=? AND tenant_slug=?`).bind(input.opportunityId, tenant).first<OpportunityRow>();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { ok: false, available: false, created: false, detail: "سجل الفرص غير متاح حتى migration 025." };
  }
  if (!current) return { ok: false, available: true, created: false, detail: "الفرصة غير موجودة لهذه المنشأة." };
  if (current.status !== "open") return { ok: false, available: true, created: false, detail: "الفرصة مش مفتوحة؛ مفيش تغيير مرحلة عليها." };
  if (current.stage === input.toStage) return { ok: true, available: true, created: false, detail: "الفرصة بالفعل في المرحلة دي." };
  const nowSeconds = Math.floor(Date.now() / 1000);
  const taskId = "crm-" + contentId([tenant, "stage", current.id, current.stage, input.toStage]).slice(0, 40);
  const title = maskSensitive(String(current.title ?? "")).slice(0, 120);
  const proposal: StageChangeProposal = {
    kind: "crm.stage_change", task_id: taskId, tenant,
    opportunity_id: current.id, title,
    from_stage: current.stage, to_stage: input.toStage,
    value_egp: typeof current.value_egp === "number" ? current.value_egp : null,
    evidence: maskSensitive(String(input.evidence ?? "").replace(/\s+/gu, " ").trim()).slice(0, 300),
    created_by: input.createdBy ? String(input.createdBy).slice(0, 120) : null,
    created_at: nowSeconds,
  };
  const brief = `crm-autopilot: تغيير مرحلة «${title.slice(0, 60)}» من ${stageLabel(current.stage)} إلى ${stageLabel(input.toStage)}`;
  return saveApprovalTask(db, tenant, proposal, brief);
}

export async function applyApprovedStageChange(env: CrmEnv, tenantSlug: string, approvalTaskId: string): Promise<ApplyResult> {
  const tenant = assertTenant(tenantSlug);
  const db = dbRequired(env);
  if (!db) return { ok: false, available: false, verified: false, code: "unavailable", detail: "D1 غير متاح." };
  const approval = await readApproval(db, tenant, approvalTaskId);
  if ("code" in approval) {
    return { ok: false, available: approval.code !== "unavailable", verified: false, code: approval.code, detail: approval.detail };
  }
  const proposal = approval.proposal;
  if (proposal.kind !== "crm.stage_change") {
    return { ok: false, available: true, verified: false, code: "wrong_proposal", detail: "طلب الاعتماد ده مش لتغيير مرحلة." };
  }
  let current: { id: string; title: string; stage: string; status: string } | null;
  try {
    current = await db.prepare("SELECT id,title,stage,status FROM business_opportunities WHERE id=? AND tenant_slug=?")
      .bind(proposal.opportunity_id, tenant).first<{ id: string; title: string; stage: string; status: string }>();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { ok: false, available: false, verified: false, code: "unavailable", detail: "سجل الفرص غير متاح." };
  }
  if (!current) return { ok: false, available: true, verified: false, code: "not_found", taskId: proposal.task_id, detail: "الفرصة المقترحة مش موجودة لهذه المنشأة." };
  if (current.stage === proposal.to_stage) {
    return { ok: true, available: true, verified: true, code: "already_applied", stage: current.stage,
      status: current.status, taskId: proposal.task_id, detail: "المرحلة بالفعل هي المقترحة (تنفيذ سابق)." };
  }
  if (current.status !== "open") {
    return { ok: false, available: true, verified: true, code: "not_open", stage: current.stage,
      status: current.status, taskId: proposal.task_id, detail: "الفرصة مش مفتوحة؛ لم تتغير." };
  }
  if (current.stage !== proposal.from_stage) {
    return { ok: false, available: true, verified: true, code: "stage_changed", stage: current.stage,
      status: current.status, taskId: proposal.task_id, detail: "المرحلة اتغيرت من غير الطلب ده؛ راجعها قبل أي كتابة." };
  }
  const nextStatus = proposal.to_stage === "won" ? "closed_won" : proposal.to_stage === "lost" ? "closed_lost" : "open";
  const updated = await db.prepare(`UPDATE business_opportunities SET stage=?,status=?,updated_at=unixepoch()
    WHERE id=? AND tenant_slug=? AND stage=? AND status='open'`)
    .bind(proposal.to_stage, nextStatus, proposal.opportunity_id, tenant, proposal.from_stage).run();
  if ((updated.meta?.changes ?? 0) < 1) {
    return { ok: false, available: true, verified: false, code: "conflict", taskId: proposal.task_id,
      detail: "الفرصة اتغيرت أثناء التنفيذ؛ أعد القراءة والمحاولة." };
  }
  const saved = await db.prepare("SELECT stage,status FROM business_opportunities WHERE id=? AND tenant_slug=?")
    .bind(proposal.opportunity_id, tenant).first<{ stage: string; status: string }>();
  if (!saved || saved.stage !== proposal.to_stage || saved.status !== nextStatus) {
    return { ok: false, available: true, verified: false, code: "verification_failed", taskId: proposal.task_id,
      detail: "الكتابة لم تُتحقق بإعادة القراءة." };
  }
  const timeline = await logActivity(env, tenant, {
    kind: "note",
    summary: `اعتماد ${proposal.task_id}: مرحلة «${proposal.title || current.title}» من ${stageLabel(proposal.from_stage)} إلى ${stageLabel(proposal.to_stage)}`,
    opportunityId: proposal.opportunity_id,
    idempotencyKey: "approval:" + proposal.task_id,
    sourceKind: "manual",
    sourceId: proposal.task_id,
    createdBy: approval.task.reviewed_by,
    approved: true,
  });
  return { ok: true, available: true, verified: true, code: "applied", stage: saved.stage, status: saved.status,
    taskId: proposal.task_id,
    detail: `اتغيرت المرحلة إلى ${stageLabel(saved.stage)} بعد الاعتماد ${proposal.task_id}، واتأكدت بإعادة القراءة.${timeline.available ? "" : " سجل الأنشطة غير متاح فلم تُسجل ملاحظة زمنية."}` };
}

export async function proposeMerge(env: CrmEnv, tenantSlug: string, input: MergeInput): Promise<ApprovalResult> {
  const tenant = assertTenant(tenantSlug);
  const db = dbRequired(env);
  if (!db) return { ok: false, available: false, created: false, detail: "D1 غير متاح." };
  const primaryId = String(input.primaryId ?? "");
  const duplicateId = String(input.duplicateId ?? "");
  if (!RECORD_ID_PATTERN.test(primaryId) || !RECORD_ID_PATTERN.test(duplicateId) || primaryId === duplicateId) {
    return { ok: false, available: true, created: false, detail: "معرّفات الدمج غير صالحة." };
  }
  let rows: { results: OpportunityRow[] };
  try {
    rows = await db.prepare(`SELECT id,phone_key,title,stage,value_egp,status,created_at,updated_at
      FROM business_opportunities WHERE tenant_slug=? AND id IN (?,?)`).bind(tenant, primaryId, duplicateId).all<OpportunityRow>();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { ok: false, available: false, created: false, detail: "سجل الفرص غير متاح حتى migration 025." };
  }
  const primary = rows.results.find(row => row.id === primaryId);
  const duplicate = rows.results.find(row => row.id === duplicateId);
  if (!primary || !duplicate) return { ok: false, available: true, created: false, detail: "فرصة من الاتنين مش موجودة لهذه المنشأة." };
  if (primary.status !== "open" || duplicate.status !== "open") {
    return { ok: false, available: true, created: false, detail: "الدمج للفرص المفتوحة فقط." };
  }
  const sameCustomer = !!primary.phone_key && primary.phone_key === duplicate.phone_key;
  const sameTitle = normalizeText(primary.title) === normalizeText(duplicate.title) && normalizeText(primary.title) !== "";
  if (!sameCustomer && !sameTitle) {
    return { ok: false, available: true, created: false,
      detail: "الفرصتين مش متطابقتين في العميل ولا في العنوان؛ راجعهما قبل اقتراح الدمج." };
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const taskId = "crm-" + contentId([tenant, "merge", primaryId, duplicateId]).slice(0, 40);
  const proposal: MergeProposal = {
    kind: "crm.merge", task_id: taskId, tenant,
    primary_id: primaryId, duplicate_id: duplicateId,
    primary_title: maskSensitive(String(primary.title ?? "")).slice(0, 120),
    duplicate_title: maskSensitive(String(duplicate.title ?? "")).slice(0, 120),
    duplicate_stage: duplicate.stage,
    evidence: maskSensitive(String(input.evidence ?? "").replace(/\s+/gu, " ").trim()).slice(0, 300),
    created_by: input.createdBy ? String(input.createdBy).slice(0, 120) : null,
    created_at: nowSeconds,
  };
  const brief = `crm-autopilot: دمج «${proposal.duplicate_title.slice(0, 40)}» في «${proposal.primary_title.slice(0, 40)}»`;
  return saveApprovalTask(db, tenant, proposal, brief);
}

export async function applyApprovedMerge(env: CrmEnv, tenantSlug: string, approvalTaskId: string): Promise<ApplyResult> {
  const tenant = assertTenant(tenantSlug);
  const db = dbRequired(env);
  if (!db) return { ok: false, available: false, verified: false, code: "unavailable", detail: "D1 غير متاح." };
  const approval = await readApproval(db, tenant, approvalTaskId);
  if ("code" in approval) {
    return { ok: false, available: approval.code !== "unavailable", verified: false, code: approval.code, detail: approval.detail };
  }
  const proposal = approval.proposal;
  if (proposal.kind !== "crm.merge") {
    return { ok: false, available: true, verified: false, code: "wrong_proposal", detail: "طلب الاعتماد ده مش لدمج فرص." };
  }
  let rows: { results: OpportunityRow[] };
  try {
    rows = await db.prepare(`SELECT id,phone_key,title,stage,value_egp,status,created_at,updated_at
      FROM business_opportunities WHERE tenant_slug=? AND id IN (?,?)`)
      .bind(tenant, proposal.primary_id, proposal.duplicate_id).all<OpportunityRow>();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    return { ok: false, available: false, verified: false, code: "unavailable", detail: "سجل الفرص غير متاح." };
  }
  const primary = rows.results.find(row => row.id === proposal.primary_id);
  const duplicate = rows.results.find(row => row.id === proposal.duplicate_id);
  if (!primary || !duplicate) {
    return { ok: false, available: true, verified: false, code: "not_found", taskId: proposal.task_id,
      detail: "فرصة من الاتنين مش موجودة لهذه المنشأة." };
  }
  if (duplicate.status === "cancelled") {
    // A previous run cancelled it; finish any task repointing that did not land,
    // then verify instead of trusting the earlier attempt.
    await db.prepare(`UPDATE business_tasks SET source_id=?,updated_at=unixepoch()
      WHERE tenant_slug=? AND source_kind='opportunity' AND source_id=? AND status IN ('open','in_progress')`)
      .bind(proposal.primary_id, tenant, proposal.duplicate_id).run();
    const leftover = await db.prepare(`SELECT COUNT(*) AS n FROM business_tasks WHERE tenant_slug=? AND source_kind='opportunity'
      AND source_id=? AND status IN ('open','in_progress')`).bind(tenant, proposal.duplicate_id).first<{ n: number }>();
    if (Number(leftover?.n ?? -1) !== 0) {
      return { ok: false, available: true, verified: false, code: "verification_failed", taskId: proposal.task_id,
        detail: "المكررة ملغاة لكن فيه مهام مفتوحة لسه مرتبطة بيها؛ راجعها." };
    }
    return { ok: true, available: true, verified: true, code: "already_applied", stage: primary.stage,
      status: primary.status, taskId: proposal.task_id, detail: "الدمج اتفذ قبل كده: الفرصة المكررة ملغاة والأساسية زي ما هي." };
  }
  if (primary.status !== "open" || duplicate.status !== "open") {
    return { ok: false, available: true, verified: true, code: "not_open", taskId: proposal.task_id,
      detail: "الدمج للفرص المفتوحة فقط؛ الحالة الحالية لا تسمح." };
  }
  const cancelled = await db.prepare(`UPDATE business_opportunities SET status='cancelled',updated_at=unixepoch()
    WHERE id=? AND tenant_slug=? AND status='open'`).bind(proposal.duplicate_id, tenant).run();
  if ((cancelled.meta?.changes ?? 0) < 1) {
    return { ok: false, available: true, verified: false, code: "conflict", taskId: proposal.task_id,
      detail: "الفرصة المكررة اتغيرت أثناء التنفيذ؛ أعد القراءة." };
  }
  await db.prepare(`UPDATE business_tasks SET source_id=?,updated_at=unixepoch()
    WHERE tenant_slug=? AND source_kind='opportunity' AND source_id=? AND status IN ('open','in_progress')`)
    .bind(proposal.primary_id, tenant, proposal.duplicate_id).run();
  const [savedDuplicate, leftover] = await Promise.all([
    db.prepare("SELECT id,stage,status FROM business_opportunities WHERE id=? AND tenant_slug=?")
      .bind(proposal.duplicate_id, tenant).first<{ id: string; stage: string; status: string }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM business_tasks WHERE tenant_slug=? AND source_kind='opportunity'
      AND source_id=? AND status IN ('open','in_progress')`).bind(tenant, proposal.duplicate_id).first<{ n: number }>(),
  ]);
  if (!savedDuplicate || savedDuplicate.status !== "cancelled" || Number(leftover?.n ?? -1) !== 0) {
    return { ok: false, available: true, verified: false, code: "verification_failed", taskId: proposal.task_id,
      detail: "الدمج لم يُتحقق بإعادة القراءة؛ المهام أو الحالة لا تطابق المتوقع." };
  }
  await logActivity(env, tenant, {
    kind: "note",
    summary: `اعتماد ${proposal.task_id}: دمج «${proposal.duplicate_title}» في «${proposal.primary_title}» (إلغاء المكررة بدون حذف)`,
    opportunityId: proposal.primary_id,
    idempotencyKey: "approval:" + proposal.task_id,
    sourceKind: "manual",
    sourceId: proposal.task_id,
    createdBy: approval.task.reviewed_by,
    approved: true,
  });
  return { ok: true, available: true, verified: true, code: "applied", stage: primary.stage, status: primary.status,
    taskId: proposal.task_id,
    detail: "اتلغت الفرصة المكررة (بدون حذف) وانتقلت مهامها المفتوحة للأساسية، والنتيجة مؤكدة بإعادة القراءة." };
}

// ---------------------------------------------------------------------------
// Brief commands (writes only through the gates above)
// ---------------------------------------------------------------------------
function commandValue(body: Record<string, unknown>, ...names: string[]): string | null {
  for (const name of names) {
    const value = body[name];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

async function runBriefCommand(
  env: CrmEnv, tenantSlug: string, brief: string, nowSeconds: number,
): Promise<string | null> {
  const text = brief.trim();
  if (!text.startsWith("{")) return null;
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "أمر غير مفهوم: لازم كائن JSON.";
    body = parsed as Record<string, unknown>;
  } catch {
    return "أمر غير مفهوم: JSON غير صالح.";
  }
  const action = typeof body.action === "string" ? body.action.trim() : "";
  const createdBy = commandValue(body, "created_by", "createdBy");
  if (action === "log_activity") {
    const result = await logActivity(env, tenantSlug, {
      kind: commandValue(body, "kind") ?? "",
      summary: commandValue(body, "summary") ?? "",
      occurredAt: (body.occurred_at ?? body.occurredAt) as number | string | null | undefined,
      opportunityId: commandValue(body, "opportunity_id", "opportunityId"),
      idempotencyKey: commandValue(body, "idempotency_key", "idempotencyKey"),
      sourceKind: commandValue(body, "source_kind", "sourceKind"),
      sourceId: commandValue(body, "source_id", "sourceId"),
      createdBy,
      approved: body.approved === true,
    });
    return `- تسجيل النشاط: ${result.ok ? "تم" : "لم يتم"}${result.id ? " · " + result.id : ""}${result.replayed ? " (مسجل من قبل)" : ""} — ${result.detail}`;
  }
  if (action === "propose_stage") {
    const result = await proposeStageChange(env, tenantSlug, {
      opportunityId: commandValue(body, "opportunity_id", "opportunityId") ?? "",
      toStage: commandValue(body, "to_stage", "toStage") ?? "",
      evidence: commandValue(body, "evidence"),
      createdBy,
    });
    return `- اقتراح تغيير مرحلة: ${result.ok ? "تم" : "لم يتم"}${result.taskId ? " · طلب الاعتماد " + result.taskId : ""} — ${result.detail}`;
  }
  if (action === "apply_stage") {
    const result = await applyApprovedStageChange(env, tenantSlug, commandValue(body, "approval_task_id", "approvalTaskId", "task_id") ?? "");
    return `- تنفيذ تغيير مرحلة: ${result.ok ? "تم" : "لم يتم"}${result.stage ? " · المرحلة " + stageLabel(result.stage) : ""}${result.verified ? " (متحقق)" : ""} — ${result.detail}`;
  }
  if (action === "propose_merge") {
    const result = await proposeMerge(env, tenantSlug, {
      primaryId: commandValue(body, "primary_id", "primaryId") ?? "",
      duplicateId: commandValue(body, "duplicate_id", "duplicateId") ?? "",
      evidence: commandValue(body, "evidence"),
      createdBy,
    });
    return `- اقتراح دمج: ${result.ok ? "تم" : "لم يتم"}${result.taskId ? " · طلب الاعتماد " + result.taskId : ""} — ${result.detail}`;
  }
  if (action === "apply_merge") {
    const result = await applyApprovedMerge(env, tenantSlug, commandValue(body, "approval_task_id", "approvalTaskId", "task_id") ?? "");
    return `- تنفيذ الدمج: ${result.ok ? "تم" : "لم يتم"}${result.verified ? " (متحقق)" : ""} — ${result.detail}`;
  }
  return `أمر غير معروف: «${action || "بدون action"}». الأوامر: log_activity، propose_stage، apply_stage، propose_merge، apply_merge. الوقت الآن ${cairoDateTime(nowSeconds)}.`;
}

// ---------------------------------------------------------------------------
// The report: Egyptian speech, MSA document
// ---------------------------------------------------------------------------
export interface CrmAutopilotReport {
  tenant: string;
  generated_at_epoch: number;
  queue: QueueResult;
  hygiene: HygieneResult;
}

export function crmVoiceSummary(report: Pick<CrmAutopilotReport, "queue" | "hygiene">): string {
  const queue = report.queue;
  if (!queue.available) return "سجل الفرص مش متاح دلوقتي، فمفيش طابور خطوة تالية. راجع إن طبقة الأعمال متطبقة.";
  const pieces: string[] = [`${queue.rows.length} فرصة مفتوحة`];
  const hygiene = report.hygiene;
  if (hygiene.available) {
    const counts = hygiene.counts;
    if (counts.quiet_deals) pieces.push(`منهم ${counts.quiet_deals} ساكتة من أكتر من ${queue.quiet_days} يوم`);
    if (counts.missing_next_step) pieces.push(`${counts.missing_next_step} من غير خطوة تالية`);
    if (counts.duplicate_groups) pieces.push(`${counts.duplicate_groups} مجموعة مكررة للمراجعة`);
    if (counts.orphan_tasks) pieces.push(`${counts.orphan_tasks} مهمة يتيمة`);
    if (!counts.quiet_deals && !counts.missing_next_step && !counts.duplicate_groups && !counts.orphan_tasks) {
      pieces.push("ومفيش حاجة محتاجة قرارك في الفحص");
    }
  } else {
    pieces.push("وفحص النظافة غير متاح");
  }
  return `الـCRM: ${pieces.join("، ")}. مفيش تغيير في المراحل ولا دمج من غير اعتمادك.`;
}

export function renderCrmAutopilotDocument(report: CrmAutopilotReport): string {
  const lines: string[] = [];
  const queue = report.queue;
  const hygiene = report.hygiene;
  lines.push(`# أوتوبايلوت الـCRM — ${report.tenant}`);
  lines.push("");
  lines.push(`- المنشأة (tenant_slug): ${report.tenant}`);
  lines.push(`- التوقيت: ${TIME_ZONE} · وقت التوليد: ${cairoDateTime(report.generated_at_epoch)}`);
  lines.push(`- العملة: الجنيه المصري (${CURRENCY})`);
  lines.push(`- الحالة: ${queue.available ? "سجل الفرص متاح" : "سجل الفرص غير متاح — الأرقام «غير متاح»"}`);
  lines.push("");

  lines.push("## يحتاج قرارك");
  if (!hygiene.available) {
    lines.push(`- فحص النظافة ${NOT_AVAILABLE}.`);
  } else {
    const counts = hygiene.counts;
    const items: string[] = [];
    if (counts.quiet_deals) items.push(`- ${counts.quiet_deals} فرصة ساكتة من أكتر من ${queue.quiet_days} يوم.`);
    if (counts.missing_next_step) items.push(`- ${counts.missing_next_step} فرصة من غير خطوة تالية.`);
    if (counts.duplicate_groups) items.push(`- ${counts.duplicate_groups} مجموعة مكررة (اقتراح دمج فقط، مفيش دمج تلقائي).`);
    if (counts.orphan_tasks) items.push(`- ${counts.orphan_tasks} مهمة يتيمة مرتبطة بسجل مش موجود.`);
    lines.push(...(items.length ? items : ["- مفيش حاجة محتاجة قرارك دلوقتي."]));
  }
  lines.push("");

  lines.push(`## طابور الخطوة التالية${queue.available ? ` (${queue.rows.length})` : ""}`);
  if (!queue.available) {
    lines.push(`- ${NOT_AVAILABLE}: ${queue.notes_ar[0] ?? "سجل الفرص غير متاح."}`);
  } else if (!queue.rows.length) {
    lines.push("- مفيش فرص مفتوحة.");
  } else {
    lines.push("| الفرصة | المرحلة | القيمة | المسؤول | الخطوة التالية | التاريخ | آخر تواصل | سكون (يوم) |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const row of queue.rows.slice(0, MAX_QUEUE_ROWS_IN_DOCUMENT)) {
      lines.push(`| ${row.title.replace(/\|/gu, "/")} · ${row.opportunity_id} | ${row.stage_label} | ${row.value_display} | ${row.owner} | ${row.next_step} | ${row.due_display}${row.overdue ? " (متأخرة)" : ""} | ${row.last_touch_display} | ${row.quiet_days}${row.quiet ? " (ساكتة)" : ""} |`);
    }
    if (queue.rows.length > MAX_QUEUE_ROWS_IN_DOCUMENT) lines.push(`- ... وأول ${MAX_QUEUE_ROWS_IN_DOCUMENT} صفًا من ${queue.rows.length}.`);
  }
  lines.push("");

  lines.push("## فحص النظافة");
  if (!hygiene.available) {
    lines.push(`- ${NOT_AVAILABLE}: ${hygiene.notes_ar[0] ?? "فحص النظافة غير متاح."}`);
  } else if (!hygiene.proposals.length) {
    lines.push("- مفيش ملاحظات في الفحص الحالي.");
  } else {
    for (const [index, proposal] of hygiene.proposals.slice(0, MAX_PROPOSALS_IN_DOCUMENT).entries()) {
      lines.push(`${index + 1}. [${proposal.label}] ${proposal.title}`);
      lines.push(`   - الحالي: ${proposal.current}`);
      lines.push(`   - المقترح: ${proposal.proposed}`);
      lines.push(`   - الدليل: ${proposal.evidence}`);
      lines.push(`   - يحتاج اعتماد المالك: نعم · السجلات: ${proposal.record_ids.join("، ")}`);
    }
    if (hygiene.proposals.length > MAX_PROPOSALS_IN_DOCUMENT) {
      lines.push(`- ... وأول ${MAX_PROPOSALS_IN_DOCUMENT} من ${hygiene.proposals.length} مقترح.`);
    }
  }
  lines.push("");

  const notes = [...queue.notes_ar, ...hygiene.notes_ar];
  if (notes.length) {
    lines.push("## ملاحظات");
    for (const note of [...new Set(notes)]) lines.push(`- ${note}`);
    lines.push("");
  }
  lines.push("## الحدود");
  lines.push("- مفيش تغيير مرحلة ولا دمج ولا إغلاق ولا حذف من غير مهمة اعتماد يعتمدها المالك، وكل كتابة تُقرأ من D1 بعدها.");
  lines.push("- كل رقم غير مسجل في السجل يظهر «غير متاح» وليس صفرًا، وكل مبلغ بالجنيه المصري (EGP).");
  lines.push("- سجل المنشأة هو الـCRM الرسمي؛ أي مزامنة مع CRM خارجي تمر بمسارها المعتمد ومهامها، ولا تتم من هنا.");
  return lines.join("\n");
}

export async function runCrmAutopilot(env: CrmEnv, tenantSlug: string, brief = "", now = new Date()): Promise<string> {
  const tenant = assertTenant(tenantSlug);
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const action = await runBriefCommand(env, tenant, String(brief ?? ""), nowSeconds);
  const queue = await buildNextStepQueue(env, tenant, { now: nowSeconds });
  const hygiene = await runHygieneSweep(env, tenant, { now: nowSeconds, queue });
  const report: CrmAutopilotReport = { tenant, generated_at_epoch: nowSeconds, queue, hygiene };
  const head = [crmVoiceSummary(report), action ? "### نتيجة الطلب\n" + action : ""].filter(Boolean).join("\n\n");
  return head + "\n\n" + renderCrmAutopilotDocument(report);
}
