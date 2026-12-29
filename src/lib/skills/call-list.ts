// ============================================================================
// Call list (call-list) — today's ranked call sheet from Mizan's own records
// ============================================================================
// Destination: src/lib/skills/call-list.ts
//
// What it does: reads the tenant's open opportunities, open service requests,
// open follow-up tasks, customer profiles, call sessions and secure-contact
// counters, groups them per customer, ranks each group on four 0–25 signals
// (urgency, value, staleness, reachability) and prints a top-N call sheet with
// one Arabic reason line, up to three talking points and a call goal per row.
//
// Hard rules, enforced here and not only documented:
//   - Tenant isolation: tenant_slug/tenant_id comes from the signed session and
//     every SQL statement binds it. A malformed slug is refused before any
//     query, and a row that claims another tenant makes the aggregation throw
//     instead of being silently printed.
//   - No invented data: a missing value is "غير متاح" (NOT_AVAILABLE), never
//     zero. No phone number, email or person name is derived from an opaque
//     phone_key; when no plaintext label exists the row says "عميل بدون اسم
//     مسجل". No time window for a call is invented: only owner-supplied
//     windows become proposals.
//   - Money is integer EGP with its ISO code (the value_egp column is an
//     integer), and every date is Africa/Cairo.
//   - Read-only in this module. Booking a call is an owner-approved external write and
//     happens only through the owner-confirmed path, never from here.
//
// It has no runtime imports on purpose: it is a pure computation over D1 rows,
// so it runs unchanged in the Worker, under `node --test`, and in the skill's
// own test.

export const CALL_LIST_SKILL_ID = "call-list";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
export const DEFAULT_N = 5;
export const MAX_N = 10;
export const MAX_CANDIDATES = 200;
export const MAX_ROWS_PER_SOURCE = 200;
export const CALL_BLOCK_MINUTES = 20;

// Unknown value is a neutral middle signal, never zero: a deal with no amount
// recorded is not a worthless deal.
export const UNKNOWN_VALUE_POINTS = 8;

export const OPEN_OPPORTUNITY_STAGES = ["new", "qualified", "quotation", "negotiation", "on_hold"] as const;
export const SOURCE_TABLES = [
  "business_opportunities", "client_queries", "business_tasks",
  "business_customers", "call_sessions", "crm_contacts_secure",
] as const;

export const STAGE_LABELS: Record<string, string> = {
  new: "جديد", qualified: "مؤهل", quotation: "عرض سعر", negotiation: "تفاوض",
  won: "مكسوب", lost: "خسارة", on_hold: "معلّق",
};

export const INTENT_LABELS: Record<string, string> = {
  book_appointment: "طلب موعد", callback_request: "طلب معاودة اتصال",
  complaint: "شكوى", business_request: "طلب خدمة", inquiry: "استفسار",
};

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface CallListStatement {
  bind(...values: unknown[]): {
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
  };
}
export interface CallListDb {
  prepare(sql: string): CallListStatement;
}
export interface CallListEnv {
  DB?: CallListDb;
}

// ---------------------------------------------------------------------------
// Input rows (mapped from D1; every row carries its tenant)
// ---------------------------------------------------------------------------
export interface OpportunityRow {
  id: string; tenantSlug: string; phoneKey: string | null; title: string;
  stage: string; valueEgp: number | null; status: string;
  sourceKind: string | null; sourceId: string | null; sessionId: string | null;
  createdAt: number | null; updatedAt: number | null;
}
export interface RequestRow {
  id: string; tenantSlug: string; phoneKey: string | null; sessionId: string | null;
  kind: string | null; subject: string; status: string;
  createdAt: number | null; updatedAt: number | null;
}
export interface TaskRow {
  id: string; tenantSlug: string; phoneKey: string | null; title: string;
  dueAt: number | null; status: string; sourceKind: string | null;
  sourceId: string | null; sessionId: string | null;
  createdAt: number | null; updatedAt: number | null;
}
export interface CustomerRow {
  tenantSlug: string; phoneKey: string; organization: string | null;
  source: string; lastSeenAt: number | null;
}
export interface CallRow {
  id: string; tenantSlug: string; intentId: string | null;
  bookingConfirmed: boolean; handedOff: boolean;
  startedAt: number | null; endedAt: number | null;
}
export interface ContactRow {
  tenantSlug: string; phoneKey: string; totalCalls: number;
  lastCallAt: number | null;
}
export interface CallListInputs {
  opportunities: OpportunityRow[];
  requests: RequestRow[];
  tasks: TaskRow[];
  customers: CustomerRow[];
  calls: CallRow[];
  contacts: ContactRow[];
}

export function emptyInputs(): CallListInputs {
  return { opportunities: [], requests: [], tasks: [], customers: [], calls: [], contacts: [] };
}

// ---------------------------------------------------------------------------
// Grouped candidate
// ---------------------------------------------------------------------------
export interface CallCandidate {
  key: string;
  tenantSlug: string;
  label: string | null;
  organization: string | null;
  opportunityIds: string[];
  requestIds: string[];
  taskIds: string[];
  sessionIds: string[];
  opportunityTitles: string[];
  requestSubjects: string[];
  taskTitles: string[];
  stages: string[];
  /** Sum of the known open values; null when no value is known. */
  valueEgp: number | null;
  /** True only when every open opportunity has a recorded value. */
  valueComplete: boolean;
  valueKnownCount: number;
  valueUnknownCount: number;
  lastTouchAt: number | null;
  unansweredInbound: boolean;
  callbackPending: boolean;
  complaintOpen: boolean;
  openRequestCount: number;
  overdueTaskCount: number;
  /** Days since the oldest open request; null when its date is unknown. */
  oldestOpenRequestDays: number | null;
  hasPhoneKey: boolean;
  contactTotalCalls: number;
  contactLastCallAt: number | null;
  lastCallIntent: string | null;
  lastCallAt: number | null;
  lastCallBooked: boolean;
  lastCallHandedOff: boolean;
  flags: string[];
}

export interface CallSignals {
  urgency: number;
  value: number;
  staleness: number;
  reachability: number;
  composite: number;
}

export interface CallSheetRow {
  rank: number;
  key: string;
  label: string;
  organization: string | null;
  valueEgp: number | null;
  valueDisplay: string;
  stages: string[];
  lastTouchAt: number | null;
  lastTouchDays: number | null;
  reachable: boolean;
  contactNote: string;
  signals: CallSignals;
  reasonAr: string;
  talkingPoints: string[];
  callGoal: string;
  flags: string[];
  sources: string[];
}

export type CallListRanking = "scored" | "facts_only" | "empty";

export interface CallList {
  tenantSlug: string;
  generatedAt: number;
  date: string;
  n: number;
  candidateCount: number;
  rows: CallSheetRow[];
  ranking: CallListRanking;
  notes: string[];
  unavailableSources: string[];
  currency: typeof CURRENCY;
  timezone: typeof TIME_ZONE;
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------
export function normalizeDigits(value: string): string {
  return String(value ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

export function epochSeconds(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.floor(value > 1e12 ? value / 1000 : value);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return null;
    if (/^\d{10,13}$/u.test(text)) return epochSeconds(Number(text));
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
  }
  return null;
}

function cairoIsoDate(epoch: number): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    numberingSystem: "latn", calendar: "iso8601",
  }).formatToParts(new Date(epoch * 1000));
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function cairoDate(now: Date): string {
  return cairoIsoDate(Math.floor(now.getTime() / 1000));
}

export function cairoDateTime(epoch: number | null): string {
  if (epoch === null || !Number.isFinite(epoch)) return NOT_AVAILABLE;
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    numberingSystem: "latn", calendar: "iso8601",
  }).formatToParts(new Date(epoch * 1000));
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}`;
}

function cairoDayNumber(epoch: number): number {
  const [year, month, day] = cairoIsoDate(epoch).split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

/** Whole Cairo calendar days since a timestamp; 0 inside the first 24 hours. */
export function daysSince(nowSeconds: number, thenSeconds: number | null): number | null {
  if (thenSeconds === null || !Number.isFinite(thenSeconds)) return null;
  if (nowSeconds - thenSeconds < 86_400) return 0;
  return Math.max(0, cairoDayNumber(nowSeconds) - cairoDayNumber(thenSeconds));
}

/** Integer EGP from D1; anything unreadable is null (never 0). */
export function parseEgpValue(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== "string") return null;
  const text = normalizeDigits(value)
    .replace(/(?:EGP|LE|ج\.?\s?م\.?|جنيه(?:\s+مصري)?)/giu, "")
    .replace(/[,\s_]/gu, "");
  if (!/^\d{1,13}$/u.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** "12,500 جنيه مصري (EGP)"; a missing or fractional amount is "غير متاح", never rounded. */
export function formatEgp(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isSafeInteger(value)) return NOT_AVAILABLE;
  const sign = value < 0 ? "-" : "";
  const grouped = String(Math.abs(value)).replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  return `${sign}${grouped} جنيه مصري (${CURRENCY})`;
}

function clampText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/gu, " ").trim();
  return text ? text.slice(0, max) : null;
}

function assertTenantSlug(tenantSlug: string): void {
  if (!TENANT_SLUG_PATTERN.test(String(tenantSlug ?? ""))) throw new Error("invalid_tenant_slug");
}

function assertRowTenant(tenantSlug: string, rowTenant: unknown): void {
  if (String(rowTenant ?? "") !== tenantSlug) throw new Error("tenant_mismatch");
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------
export interface CallListOptions { n: number; notes: string[] }

/**
 * `--n 5`, `-n 5`, `n=5` or `n:5`, Arabic digits accepted. Anything else keeps
 * the default; an out-of-range count is clamped to 1..MAX_N with a note.
 */
export function parseCallListOptions(brief: string): CallListOptions {
  const notes: string[] = [];
  const text = normalizeDigits(String(brief ?? ""));
  const match = /(?:^|\s)(?:--?n|n)\s*[=:]?\s*(\d{1,3})(?=\s|$)/u.exec(text);
  if (!match) return { n: DEFAULT_N, notes };
  const requested = Number(match[1]);
  if (!Number.isSafeInteger(requested) || requested < 1) {
    notes.push(`العدد المطلوب ${match[1]} غير صالح؛ استُخدم ${DEFAULT_N}.`);
    return { n: DEFAULT_N, notes };
  }
  if (requested > MAX_N) {
    notes.push(`العدد المطلوب ${requested} أكبر من الحد؛ استُخدم ${MAX_N}.`);
    return { n: MAX_N, notes };
  }
  return { n: requested, notes };
}

// ---------------------------------------------------------------------------
// Aggregation: Mizan rows -> one candidate per customer / record
// ---------------------------------------------------------------------------
function newCandidate(key: string, tenantSlug: string): CallCandidate {
  return {
    key, tenantSlug, label: null, organization: null,
    opportunityIds: [], requestIds: [], taskIds: [], sessionIds: [],
    opportunityTitles: [], requestSubjects: [], taskTitles: [], stages: [],
    valueEgp: null, valueComplete: false, valueKnownCount: 0, valueUnknownCount: 0,
    lastTouchAt: null, unansweredInbound: false, callbackPending: false,
    complaintOpen: false, openRequestCount: 0, overdueTaskCount: 0,
    oldestOpenRequestDays: null, hasPhoneKey: false, contactTotalCalls: 0,
    contactLastCallAt: null, lastCallIntent: null, lastCallAt: null,
    lastCallBooked: false, lastCallHandedOff: false, flags: [],
  };
}

interface ValueAccumulator { known: number; unknown: number; total: number }

/**
 * Groups the tenant's rows and refuses any row from another tenant. Grouping
 * is by phone_key when one exists (the same opaque key the CRM uses), else by
 * the record itself, so a task linked to an opportunity joins that opportunity.
 */
export function aggregateCandidates(tenantSlug: string, inputs: CallListInputs, now: Date): CallCandidate[] {
  assertTenantSlug(tenantSlug);
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const groups = new Map<string, CallCandidate>();
  const values = new Map<string, ValueAccumulator>();
  const oldestRequest = new Map<string, number | null>();
  const opportunityKey = new Map<string, string>();
  const requestKey = new Map<string, string>();
  const ensure = (key: string): CallCandidate => {
    let group = groups.get(key);
    if (!group) { group = newCandidate(key, tenantSlug); groups.set(key, group); }
    return group;
  };
  const touch = (group: CallCandidate, at: number | null) => {
    if (at !== null && (group.lastTouchAt === null || at > group.lastTouchAt)) group.lastTouchAt = at;
  };

  for (const customer of inputs.customers ?? []) {
    assertRowTenant(tenantSlug, customer.tenantSlug);
    const phone = clampText(customer.phoneKey, 128);
    if (!phone) continue;
    const group = ensure(`phone:${phone}`);
    group.hasPhoneKey = true;
    group.organization = group.organization ?? clampText(customer.organization, 120);
    touch(group, customer.lastSeenAt);
  }

  for (const opportunity of inputs.opportunities ?? []) {
    assertRowTenant(tenantSlug, opportunity.tenantSlug);
    const id = clampText(opportunity.id, 96);
    if (!id) continue;
    const phone = clampText(opportunity.phoneKey, 128);
    const key = phone ? `phone:${phone}` : `opp:${id}`;
    const group = ensure(key);
    opportunityKey.set(id, key);
    if (phone) group.hasPhoneKey = true;
    group.opportunityIds.push(id);
    const title = clampText(opportunity.title, 200);
    if (title) group.opportunityTitles.push(title);
    if (opportunity.stage) group.stages.push(opportunity.stage);
    if (opportunity.sessionId) group.sessionIds.push(String(opportunity.sessionId));
    touch(group, opportunity.updatedAt ?? opportunity.createdAt);
    const accumulator = values.get(key) ?? { known: 0, unknown: 0, total: 0 };
    if (opportunity.valueEgp === null) accumulator.unknown++;
    else { accumulator.known += opportunity.valueEgp; accumulator.total++; }
    values.set(key, accumulator);
  }

  for (const request of inputs.requests ?? []) {
    assertRowTenant(tenantSlug, request.tenantSlug);
    const id = clampText(request.id, 96);
    if (!id) continue;
    const phone = clampText(request.phoneKey, 128);
    const key = phone ? `phone:${phone}` : `req:${id}`;
    const group = ensure(key);
    requestKey.set(id, key);
    if (phone) group.hasPhoneKey = true;
    group.requestIds.push(id);
    const subject = clampText(request.subject, 200);
    if (subject) group.requestSubjects.push(subject);
    group.openRequestCount++;
    if (request.status === "open") group.unansweredInbound = true;
    if (request.kind === "ticket" || request.kind === "complaint") group.complaintOpen = true;
    if (request.sessionId) group.sessionIds.push(String(request.sessionId));
    touch(group, request.updatedAt ?? request.createdAt);
    // One undated request makes the age unknown for the whole group.
    const previous = oldestRequest.get(key);
    oldestRequest.set(key, previous === undefined ? request.createdAt
      : previous === null || request.createdAt === null ? null
      : Math.min(previous, request.createdAt));
  }

  for (const task of inputs.tasks ?? []) {
    assertRowTenant(tenantSlug, task.tenantSlug);
    const id = clampText(task.id, 96);
    if (!id) continue;
    const phone = clampText(task.phoneKey, 128);
    const sourceKind = task.sourceKind ?? "";
    const sourceId = clampText(task.sourceId, 128);
    const key = phone ? `phone:${phone}`
      : sourceKind === "opportunity" && sourceId && opportunityKey.has(sourceId) ? opportunityKey.get(sourceId)!
      : sourceKind === "request" && sourceId && requestKey.has(sourceId) ? requestKey.get(sourceId)!
      : `task:${id}`;
    const group = ensure(key);
    if (phone) group.hasPhoneKey = true;
    group.taskIds.push(id);
    const title = clampText(task.title, 200);
    if (title) group.taskTitles.push(title);
    if (task.dueAt !== null && task.dueAt < nowSeconds) group.overdueTaskCount++;
    touch(group, task.updatedAt ?? task.createdAt);
  }

  const latestCallSeen = new Set<string>();
  for (const call of inputs.calls ?? []) {
    assertRowTenant(tenantSlug, call.tenantSlug);
    const id = clampText(call.id, 128);
    if (!id) continue;
    for (const group of groups.values()) {
      if (!group.sessionIds.includes(id)) continue;
      const at = call.endedAt ?? call.startedAt;
      // Calls arrive newest first: only the latest call of a group decides
      // whether a callback is still pending, so a later resolved call clears it.
      if (!latestCallSeen.has(group.key)) {
        latestCallSeen.add(group.key);
        group.lastCallAt = at;
        group.lastCallIntent = call.intentId;
        group.lastCallBooked = call.bookingConfirmed;
        group.lastCallHandedOff = call.handedOff;
        group.callbackPending = (call.intentId === "callback_request" || call.intentId === "book_appointment")
          && !call.bookingConfirmed && !call.handedOff;
      }
      touch(group, at);
    }
  }

  for (const contact of inputs.contacts ?? []) {
    assertRowTenant(tenantSlug, contact.tenantSlug);
    const phone = clampText(contact.phoneKey, 128);
    if (!phone) continue;
    const group = groups.get(`phone:${phone}`);
    if (!group) continue;
    group.contactTotalCalls = Number.isSafeInteger(contact.totalCalls) ? Math.max(0, contact.totalCalls) : 0;
    group.contactLastCallAt = contact.lastCallAt;
    touch(group, contact.lastCallAt);
  }

  for (const group of groups.values()) {
    const accumulator = values.get(group.key);
    if (accumulator) {
      group.valueKnownCount = accumulator.total;
      group.valueUnknownCount = accumulator.unknown;
      group.valueEgp = accumulator.unknown === 0
        ? accumulator.known
        : accumulator.known > 0 ? accumulator.known : null;
      group.valueComplete = accumulator.unknown === 0 && accumulator.total > 0;
    }
    group.label = group.organization ?? group.opportunityTitles[0] ?? group.requestSubjects[0] ?? group.taskTitles[0] ?? null;
    group.oldestOpenRequestDays = group.requestIds.length
      ? daysSince(nowSeconds, oldestRequest.get(group.key) ?? null)
      : null;
    if (group.callbackPending) group.unansweredInbound = true;
    if (group.valueUnknownCount > 0) group.flags.push("قيمة الفرصة غير متاحة");
    if (!group.hasPhoneKey) group.flags.push("مفيش رقم مسجل");
    if (group.lastTouchAt === null) group.flags.push("آخر تواصل غير متاح");
  }

  return [...groups.values()];
}

// ---------------------------------------------------------------------------
// The four-dimension score (each 0–25)
// ---------------------------------------------------------------------------
export function scoreCandidate(candidate: CallCandidate, now: Date): CallSignals {
  const nowSeconds = Math.floor(now.getTime() / 1000);

  let urgency = 0;
  if (candidate.unansweredInbound) urgency += 10;
  if (candidate.callbackPending) urgency += 6;
  if (candidate.complaintOpen) urgency += 5;
  urgency += Math.min(4, candidate.overdueTaskCount * 2);
  const requestDays = candidate.oldestOpenRequestDays;
  if (requestDays !== null) urgency += requestDays >= 14 ? 4 : requestDays >= 3 ? 3 : requestDays >= 1 ? 2 : 1;
  urgency = Math.min(25, urgency);

  let value: number;
  if (candidate.valueEgp === null) value = UNKNOWN_VALUE_POINTS;
  else if (candidate.valueEgp <= 0) value = 0;
  else if (candidate.valueEgp < 5_000) value = 6;
  else if (candidate.valueEgp < 20_000) value = 10;
  else if (candidate.valueEgp < 50_000) value = 14;
  else if (candidate.valueEgp < 100_000) value = 18;
  else if (candidate.valueEgp < 250_000) value = 21;
  else if (candidate.valueEgp < 500_000) value = 23;
  else value = 25;

  let staleness: number;
  if (candidate.lastTouchAt === null) staleness = 12;
  else {
    const days = daysSince(nowSeconds, candidate.lastTouchAt) ?? 0;
    staleness = days <= 0 ? 0 : days <= 2 ? 6 : days <= 7 ? 14 : days <= 21 ? 25 : days <= 45 ? 18 : days <= 90 ? 12 : 6;
  }

  let reachability = candidate.hasPhoneKey ? 15 : 0;
  if (candidate.contactTotalCalls > 0) reachability += 5;
  const lastCallDays = daysSince(nowSeconds, candidate.contactLastCallAt);
  if (lastCallDays !== null && lastCallDays <= 30) reachability += 3;
  if (candidate.organization) reachability += 2;
  reachability = Math.min(25, reachability);

  return {
    urgency, value, staleness, reachability,
    composite: urgency + value + staleness + reachability,
  };
}

function compareScored(a: { candidate: CallCandidate; signals: CallSignals }, b: { candidate: CallCandidate; signals: CallSignals }): number {
  return b.signals.composite - a.signals.composite
    || b.signals.urgency - a.signals.urgency
    || Number(b.candidate.unansweredInbound) - Number(a.candidate.unansweredInbound)
    || b.candidate.overdueTaskCount - a.candidate.overdueTaskCount
    || ((a.candidate.lastTouchAt ?? Number.POSITIVE_INFINITY) - (b.candidate.lastTouchAt ?? Number.POSITIVE_INFINITY))
    || a.candidate.key.localeCompare(b.candidate.key);
}

// The flat-score ladder: when the signals do not separate, order by CRM facts
// the owner can check, and never call it a ranking.
function compareFacts(a: CallCandidate, b: CallCandidate): number {
  return Number(b.unansweredInbound) - Number(a.unansweredInbound)
    || b.overdueTaskCount - a.overdueTaskCount
    || Number(b.valueEgp !== null) - Number(a.valueEgp !== null)
    || (b.valueEgp ?? -1) - (a.valueEgp ?? -1)
    || ((a.lastTouchAt ?? 0) - (b.lastTouchAt ?? 0))
    || a.key.localeCompare(b.key);
}

// ---------------------------------------------------------------------------
// Rows: reason, talking points, goal
// ---------------------------------------------------------------------------
function valueDisplay(candidate: CallCandidate): string {
  if (candidate.valueEgp === null) return NOT_AVAILABLE;
  return formatEgp(candidate.valueEgp) + (candidate.valueComplete ? "" : " + قيمة غير متاحة");
}

function ageInDays(days: number): string {
  if (days <= 0) return "النهاردة";
  if (days === 1) return "من يوم";
  if (days === 2) return "من يومين";
  if (days <= 10) return `من ${days} أيام`;
  return `من ${days} يوم`;
}

function reasonFor(candidate: CallCandidate, now: Date, ranking: CallListRanking): string {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const parts: string[] = [];
  if (candidate.openRequestCount > 0) {
    const days = candidate.oldestOpenRequestDays;
    parts.push(`طلب مفتوح${days !== null ? ` ${ageInDays(days)}` : ""}${candidate.unansweredInbound ? " مستني رد" : ""}`);
  }
  if (candidate.callbackPending) parts.push("طلب معاودة اتصال لسه ما اتحوّلش");
  if (candidate.complaintOpen) parts.push("شكوى مفتوحة");
  if (candidate.overdueTaskCount > 0) parts.push(`${candidate.overdueTaskCount} مهمة متأخرة`);
  parts.push(candidate.valueEgp === null ? `القيمة ${NOT_AVAILABLE}` : `قيمة الفرصة ${formatEgp(candidate.valueEgp)}`);
  const touchDays = daysSince(nowSeconds, candidate.lastTouchAt);
  parts.push(touchDays === null ? "آخر تواصل غير متاح" : `آخر تواصل ${ageInDays(touchDays)}`);
  if (!candidate.hasPhoneKey) parts.push("مفيش رقم مسجل");
  const prefix = ranking === "facts_only" ? "الإشارات ضعيفة؛ الترتيب بالوقائع: " : "";
  return prefix + parts.join(" · ") + ".";
}

function talkingPointsFor(candidate: CallCandidate, now: Date): string[] {
  const points: string[] = [];
  if (candidate.requestSubjects.length) {
    const extra = candidate.requestSubjects.length - 1;
    points.push(`اسأل عن الطلب «${candidate.requestSubjects[0]}»${extra > 0 ? ` و${extra} طلب تاني` : ""}.`);
  }
  if (candidate.opportunityTitles.length) {
    const stage = candidate.stages[0] ? STAGE_LABELS[candidate.stages[0]] ?? candidate.stages[0] : NOT_AVAILABLE;
    const amount = candidate.valueEgp === null ? NOT_AVAILABLE : formatEgp(candidate.valueEgp);
    points.push(`الفرصة «${candidate.opportunityTitles[0]}» في مرحلة ${stage} بقيمة ${amount}.`);
  }
  if (candidate.overdueTaskCount > 0 && candidate.taskTitles.length) {
    points.push(`مهمة متأخرة: «${candidate.taskTitles[0]}» — راجعها أو اقفلها مع العميل.`);
  }
  if (candidate.lastCallIntent) {
    const intent = INTENT_LABELS[candidate.lastCallIntent] ?? candidate.lastCallIntent;
    const outcome = candidate.lastCallBooked ? "، واتحجز الموعد" : candidate.lastCallHandedOff ? "، واتحوّلت لبشري" : "، والنتيجة لسه محتاجة تأكيد";
    points.push(`آخر مكالمة ${cairoDateTime(candidate.lastCallAt)}: ${intent}${outcome}.`);
  }
  if (!candidate.hasPhoneKey) points.push("مفيش رقم مسجل؛ خُد بيانات التواصل من العميل على القناة الآمنة.");
  if (candidate.valueEgp === null) points.push(`القيمة مش مسجلة (${NOT_AVAILABLE})؛ اسأل عن الميزانية بدل ما تفترضها.`);
  if (!points.length) points.push("بيانات قليلة: عرّف نفسك واسأل العميل عن اللي محتاجه.");
  return points.slice(0, 3);
}

function goalFor(candidate: CallCandidate, now: Date): string {
  if (candidate.complaintOpen) return "حل الشكوى وطمّن العميل قبل أي عرض.";
  if (candidate.callbackPending) return "رد على طلب الاتصال واتفق على الخطوة الجاية.";
  const stage = candidate.stages[0];
  if (stage === "quotation") return "راجع العرض ورد على الاعتراضات.";
  if (stage === "negotiation") return "اقفل الاتفاق أو اتفق على خطوة محددة.";
  if (stage === "new" || stage === "qualified") return "أهّل الاحتياج والميزانية وصاحب القرار.";
  if (stage === "on_hold") return "اعرف سبب التعليق وإمتى العلاقة ترجع.";
  const touchDays = daysSince(Math.floor(now.getTime() / 1000), candidate.lastTouchAt);
  if (touchDays !== null && touchDays > 21) return "أعد تفعيل العلاقة بمكالمة قصيرة.";
  return "افتح المكالمة وحدد الخطوة الجاية مع العميل.";
}

function contactNoteFor(candidate: CallCandidate): string {
  if (!candidate.hasPhoneKey) return "مفيش رقم مسجل";
  const base = "الرقم محفوظ مشفّر في سجل العملاء؛ الاتصال من بوابة الاتصال";
  return candidate.contactTotalCalls > 0 ? `${base} · تواصل سابق: ${candidate.contactTotalCalls} مكالمة` : base;
}

// ---------------------------------------------------------------------------
// Build the list
// ---------------------------------------------------------------------------
export interface BuildCallListInput {
  tenantSlug: string;
  now: Date;
  n?: number;
  inputs: CallListInputs;
  unavailableSources?: string[];
  notes?: string[];
}

export function buildCallList(input: BuildCallListInput): CallList {
  assertTenantSlug(input.tenantSlug);
  const n = input.n ?? DEFAULT_N;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_N) throw new Error("invalid_n");
  const now = input.now;
  const candidates = aggregateCandidates(input.tenantSlug, input.inputs, now);
  if (candidates.length > MAX_CANDIDATES) throw new Error("too_many_candidates");

  const scored = candidates.map(candidate => ({ candidate, signals: scoreCandidate(candidate, now) }));
  let ranking: CallListRanking = "empty";
  let ordered = scored;
  const notes = [...(input.notes ?? [])];
  if (scored.length) {
    const composites = scored.map(entry => entry.signals.composite);
    const flat = scored.length >= 3 && Math.max(...composites) - Math.min(...composites) < 10;
    ranking = flat ? "facts_only" : "scored";
    if (flat) notes.push("الإشارات ضعيفة والدرجات متقاربة؛ الترتيب بالوقائع المسجلة وليس بدرجة، راجع كل سطر بنفسك.");
    ordered = flat
      ? [...scored].sort((a, b) => compareFacts(a.candidate, b.candidate))
      : [...scored].sort(compareScored);
  }

  const unavailableSources = [...new Set(input.unavailableSources ?? [])];
  if (unavailableSources.length) notes.push(`مصادر غير متاحة: ${unavailableSources.join("، ")}.`);

  const rows = ordered.slice(0, n).map((entry, index): CallSheetRow => ({
    rank: index + 1,
    key: entry.candidate.key,
    label: entry.candidate.label ?? "عميل بدون اسم مسجل",
    organization: entry.candidate.organization,
    valueEgp: entry.candidate.valueEgp,
    valueDisplay: valueDisplay(entry.candidate),
    stages: entry.candidate.stages,
    lastTouchAt: entry.candidate.lastTouchAt,
    lastTouchDays: daysSince(Math.floor(now.getTime() / 1000), entry.candidate.lastTouchAt),
    reachable: entry.candidate.hasPhoneKey,
    contactNote: contactNoteFor(entry.candidate),
    signals: entry.signals,
    reasonAr: reasonFor(entry.candidate, now, ranking),
    talkingPoints: talkingPointsFor(entry.candidate, now),
    callGoal: goalFor(entry.candidate, now),
    flags: entry.candidate.flags,
    sources: [
      ...entry.candidate.opportunityIds.map(id => `opportunity:${id}`),
      ...entry.candidate.requestIds.map(id => `request:${id}`),
      ...entry.candidate.taskIds.map(id => `task:${id}`),
      ...entry.candidate.sessionIds.map(id => `call:${id}`),
    ],
  }));

  return {
    tenantSlug: input.tenantSlug,
    generatedAt: Math.floor(now.getTime() / 1000),
    date: cairoDate(now),
    n,
    candidateCount: candidates.length,
    rows,
    ranking,
    notes,
    unavailableSources,
    currency: CURRENCY,
    timezone: TIME_ZONE,
  };
}

// ---------------------------------------------------------------------------
// Rendering: MSA document, Egyptian speech
// ---------------------------------------------------------------------------
export function renderCallSheet(list: CallList): string {
  const lines: string[] = [];
  lines.push(`# قائمة مكالمات اليوم — ${list.date}`);
  lines.push("");
  lines.push(`- المنشأة: ${list.tenantSlug}`);
  lines.push(`- التوقيت: ${list.timezone} · العملة: الجنيه المصري (${list.currency})`);
  lines.push(`- المرشحون: ${list.candidateCount} · المعروض: ${list.rows.length} من ${list.n}`);
  lines.push(`- الترتيب: ${list.ranking === "scored" ? "بدرجة الإشارات (استعجال · قيمة · قدم التواصل · إمكانية الوصول)" : list.ranking === "facts_only" ? "بالوقائع المسجلة (الإشارات ضعيفة)" : "لا يوجد مرشحون"}`);
  lines.push("");
  if (list.notes.length) {
    for (const note of list.notes) lines.push(`> ${note}`);
    lines.push("");
  }
  if (!list.rows.length) {
    lines.push("مفيش فرص أو طلبات أو مهام مفتوحة للاتصال في بيانات هذه المنشأة.");
    lines.push("");
  }
  for (const row of list.rows) {
    lines.push(`## ${row.rank}. ${row.label}${row.organization && row.organization !== row.label ? ` — ${row.organization}` : ""}`);
    lines.push(`- القيمة: ${row.valueDisplay}`);
    lines.push(`- المرحلة: ${row.stages.length ? row.stages.map(stage => STAGE_LABELS[stage] ?? stage).join("، ") : NOT_AVAILABLE}`);
    lines.push(`- آخر تواصل: ${row.lastTouchAt === null ? NOT_AVAILABLE : `${cairoDateTime(row.lastTouchAt)} (${ageInDays(row.lastTouchDays ?? 0)})`}`);
    lines.push(`- الوصول: ${row.contactNote}`);
    lines.push(`- السبب: ${row.reasonAr}`);
    lines.push("- نقاط الكلام:");
    for (const point of row.talkingPoints) lines.push(`  - ${point}`);
    lines.push(`- هدف المكالمة: ${row.callGoal}`);
    lines.push("- النتيجة: ______________________________________");
    lines.push("");
  }
  lines.push("## حدود");
  lines.push("- لا تُطبع أرقام هواتف أو بريد في هذه القائمة؛ الاتصال من بوابة الاتصال التي تملك بيانات التواصل المشفّرة.");
  lines.push("- «غير متاح» يعني أن الرقم أو التاريخ لم يُسجَّل، وليس صفرًا؛ ولا يُخترع أي رقم أو وقت.");
  lines.push("- حجز وقت مكالمة كتابة خارجية: يحتاج اعتماد المالك، ولا يتم من هذه القائمة.");
  return lines.join("\n");
}

export function renderCallListSpeech(list: CallList): string {
  if (!list.rows.length) {
    return `مفيش عملاء أو طلبات مفتوحة أقدر أرتّبها دلوقتي${list.unavailableSources.length ? "، وفي مصادر بيانات غير متاحة" : ""}.`;
  }
  const first = list.rows[0];
  const unknown = list.rows.filter(row => row.valueEgp === null).length;
  const flat = list.ranking === "facts_only" ? " والإشارات ضعيفة، فالترتيب بالوقائع" : "";
  return `عندك ${list.rows.length} من ${list.candidateCount} مرشح للمكالمة${flat}. `
    + `أول واحد ${first.label}${first.organization && first.organization !== first.label ? ` من ${first.organization}` : ""}: ${first.reasonAr} `
    + (unknown ? `${unknown} منهم القيمة عندهم غير متاحة، مش صفر. ` : "")
    + "تحب أحجز المكالمات في التقويم بعد ما تعتمدها؟";
}

// ---------------------------------------------------------------------------
// D1 loading (every statement tenant-scoped)
// ---------------------------------------------------------------------------
export interface LoadedCallListInputs {
  inputs: CallListInputs;
  unavailable: string[];
}

function isMissingSchema(error: unknown): boolean {
  return /no such (?:table|column|index)/iu.test(String(error)) || /has no column named/iu.test(String(error));
}

export async function loadCallListInputs(env: CallListEnv, tenantSlug: string, _now: Date): Promise<LoadedCallListInputs> {
  assertTenantSlug(tenantSlug);
  const inputs = emptyInputs();
  const unavailable: string[] = [];
  const db = env.DB;
  if (!db) return { inputs, unavailable: [...SOURCE_TABLES] };

  const read = async <T>(table: string, sql: string, values: unknown[]): Promise<T[]> => {
    try {
      return (await db.prepare(sql).bind(...values).all<T>()).results;
    } catch (error) {
      if (isMissingSchema(error)) { unavailable.push(table); return []; }
      throw error;
    }
  };

  const openStages = OPEN_OPPORTUNITY_STAGES.map(() => "?").join(",");
  const opportunities = await read<Record<string, unknown>>("business_opportunities", `SELECT id,tenant_slug,phone_key,title,stage,value_egp,status,source_kind,source_id,session_id,created_at,updated_at
    FROM business_opportunities WHERE tenant_slug=? AND status='open' AND stage IN (${openStages})
    ORDER BY updated_at DESC,id LIMIT ${MAX_ROWS_PER_SOURCE}`, [tenantSlug, ...OPEN_OPPORTUNITY_STAGES]);
  inputs.opportunities = opportunities.map(row => ({
    id: String(row.id), tenantSlug: String(row.tenant_slug),
    phoneKey: row.phone_key === null ? null : String(row.phone_key),
    title: String(row.title ?? ""), stage: String(row.stage ?? ""),
    valueEgp: parseEgpValue(row.value_egp), status: String(row.status ?? ""),
    sourceKind: row.source_kind === null ? null : String(row.source_kind),
    sourceId: row.source_id === null ? null : String(row.source_id),
    sessionId: row.session_id === null ? null : String(row.session_id),
    createdAt: epochSeconds(row.created_at), updatedAt: epochSeconds(row.updated_at),
  }));

  // client_queries predates migration 025; if phone_key/session_id/kind are not
  // there yet, fall back to the base shape instead of losing every request.
  let requestRows: Record<string, unknown>[] = [];
  try {
    requestRows = (await db.prepare(`SELECT id,tenant_id,phone_key,session_id,kind,subject,status,created_at,updated_at
      FROM client_queries WHERE tenant_id=? AND status IN ('open','in_progress')
      ORDER BY updated_at ASC,id LIMIT ${MAX_ROWS_PER_SOURCE}`).bind(tenantSlug).all<Record<string, unknown>>()).results;
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    try {
      requestRows = (await db.prepare(`SELECT id,tenant_id,subject,status,created_at,updated_at
        FROM client_queries WHERE tenant_id=? AND status IN ('open','in_progress')
        ORDER BY updated_at ASC,id LIMIT ${MAX_ROWS_PER_SOURCE}`).bind(tenantSlug).all<Record<string, unknown>>()).results;
    } catch (second) {
      if (!isMissingSchema(second)) throw second;
      unavailable.push("client_queries");
    }
  }
  inputs.requests = requestRows.map(row => ({
    id: String(row.id), tenantSlug: String(row.tenant_id),
    phoneKey: row.phone_key === undefined || row.phone_key === null ? null : String(row.phone_key),
    sessionId: row.session_id === undefined || row.session_id === null ? null : String(row.session_id),
    kind: row.kind === undefined || row.kind === null ? null : String(row.kind),
    subject: String(row.subject ?? ""), status: String(row.status ?? ""),
    createdAt: epochSeconds(row.created_at), updatedAt: epochSeconds(row.updated_at),
  }));

  const tasks = await read<Record<string, unknown>>("business_tasks", `SELECT id,tenant_slug,phone_key,title,due_at,status,source_kind,source_id,session_id,created_at,updated_at
    FROM business_tasks WHERE tenant_slug=? AND status IN ('open','in_progress')
    ORDER BY due_at IS NULL,due_at ASC,id LIMIT ${MAX_ROWS_PER_SOURCE}`, [tenantSlug]);
  inputs.tasks = tasks.map(row => ({
    id: String(row.id), tenantSlug: String(row.tenant_slug),
    phoneKey: row.phone_key === null ? null : String(row.phone_key),
    title: String(row.title ?? ""), dueAt: epochSeconds(row.due_at),
    status: String(row.status ?? ""),
    sourceKind: row.source_kind === null ? null : String(row.source_kind),
    sourceId: row.source_id === null ? null : String(row.source_id),
    sessionId: row.session_id === null ? null : String(row.session_id),
    createdAt: epochSeconds(row.created_at), updatedAt: epochSeconds(row.updated_at),
  }));

  const customers = await read<Record<string, unknown>>("business_customers", `SELECT tenant_slug,phone_key,organization,source,last_seen_at
    FROM business_customers WHERE tenant_slug=? ORDER BY last_seen_at DESC,phone_key LIMIT 500`, [tenantSlug]);
  inputs.customers = customers.map(row => ({
    tenantSlug: String(row.tenant_slug), phoneKey: String(row.phone_key),
    organization: row.organization === null ? null : String(row.organization),
    source: String(row.source ?? ""), lastSeenAt: epochSeconds(row.last_seen_at),
  }));

  const calls = await read<Record<string, unknown>>("call_sessions", `SELECT id,tenant_slug,intent_id,booking_confirmed,handed_off,started_at,ended_at
    FROM call_sessions WHERE tenant_slug=? ORDER BY started_at DESC,id DESC LIMIT ${MAX_ROWS_PER_SOURCE}`, [tenantSlug]);
  inputs.calls = calls.map(row => ({
    id: String(row.id), tenantSlug: String(row.tenant_slug),
    intentId: row.intent_id === null || row.intent_id === undefined ? null : String(row.intent_id),
    bookingConfirmed: Number(row.booking_confirmed ?? 0) === 1,
    handedOff: Number(row.handed_off ?? 0) === 1,
    startedAt: epochSeconds(row.started_at), endedAt: epochSeconds(row.ended_at),
  }));

  // Counters only: this table's contact content stays encrypted and unread.
  const contacts = await read<Record<string, unknown>>("crm_contacts_secure", `SELECT tenant_id,phone_key,total_calls,last_call_at
    FROM crm_contacts_secure WHERE tenant_id=? ORDER BY last_call_at DESC LIMIT 500`, [tenantSlug]);
  inputs.contacts = contacts.map(row => ({
    tenantSlug: String(row.tenant_id), phoneKey: String(row.phone_key),
    totalCalls: Number(row.total_calls ?? 0), lastCallAt: epochSeconds(row.last_call_at),
  }));

  return { inputs, unavailable };
}

/**
 * The deterministic report path `runBusinessSkill` calls. READ-ONLY: it ranks
 * and renders the call sheet, it never books a call, writes a task or touches
 * the tenant. `brief` may carry `--n 5`; everything else comes from D1 for the tenant.
 */
export async function runCallList(env: CallListEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  assertTenantSlug(tenantSlug);
  const options = parseCallListOptions(brief);
  const loaded = await loadCallListInputs(env, tenantSlug, now);
  const list = buildCallList({
    tenantSlug, now, n: options.n, inputs: loaded.inputs,
    unavailableSources: loaded.unavailable, notes: options.notes,
  });
  return renderCallSheet(list);
}

// ---------------------------------------------------------------------------
// Calendar blocks: proposals only, from owner-supplied windows
// ---------------------------------------------------------------------------
export interface CallBlockProposal {
  rank: number;
  key: string;
  label: string;
  date: string;
  window: string | null;
  durationMinutes: number;
  reason: string;
  externalWrite: false;
  requiresOwnerApproval: true;
}

export const BOOKING_WINDOW_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/u;

/**
 * Pairs the owner's own time windows with the ranked rows. It never invents a
 * slot: with no window the row says so, and an invalid window is dropped.
 * The proposals are approval-gated and are not executed here.
 */
export function proposeCallBlocks(list: CallList, windows: string[]): CallBlockProposal[] {
  // A window is the owner's own "HH:MM-HH:MM" in Cairo; end must be after start.
  const valid = (windows ?? [])
    .map(window => String(window).trim())
    .filter(window => BOOKING_WINDOW_PATTERN.test(window) && window.slice(0, 5) < window.slice(6, 11));
  return list.rows.map((row, index) => ({
    rank: row.rank, key: row.key, label: row.label, date: list.date,
    window: valid[index] ?? null,
    durationMinutes: CALL_BLOCK_MINUTES,
    reason: row.reasonAr,
    externalWrite: false,
    requiresOwnerApproval: true,
  }));
}

export function renderCallBlockApproval(list: CallList, proposals: CallBlockProposal[]): string {
  const lines = [
    `# اقتراح حجز مكالمات — ${list.date} (${list.timezone})`,
    "",
    "الحجز لا يتم إلا بعد اعتماد المالك للنافذة الزمنية بالضبط.",
    "",
  ];
  for (const proposal of proposals) {
    lines.push(`- ${proposal.rank}. ${proposal.label} — ${proposal.window ? `${proposal.date} ${proposal.window}` : "من غير نافذة وقت مقدمة"} (${proposal.durationMinutes} دقيقة)`);
  }
  lines.push("");
  lines.push("النوافذ المتاحة تأتي من المالك فقط؛ لم يتم اختراع أي وقت.");
  return lines.join("\n");
}
