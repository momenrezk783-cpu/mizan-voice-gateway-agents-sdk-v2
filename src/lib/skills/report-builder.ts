// ============================================================================
// Report builder - a plain-language request becomes a saved, repeatable report
// ============================================================================
// Intended path: src/lib/skills/report-builder.ts
//
// Flow:  request (Arabic or English)
//        -> a report definition (JSON: metrics, grouping, period, cadence)
//           assembled only from the SOURCE_WHITELIST below
//        -> compiled to tenant-scoped SQL for D1 sources, or aggregated in
//           JS for row sources (ledger invoice rows, an uploaded CSV/XLSX)
//        -> rendered deterministically (MSA document, Egyptian voice line)
//        -> saved into report_definitions, so the next run needs no interview.
//
// Rules:
//   - The model never writes SQL. Every identifier in a statement comes from
//     the whitelist constant; every value is a bound parameter.
//   - Every D1 statement is scoped by tenant_slug (client_queries names the
//     same scope tenant_id), bound from the caller's tenant, never from the
//     request text, a row, or the model.
//   - A missing source renders "غير متاح" and is named; it is never zero.
//   - Amounts are EGP with the ISO code, dates are Africa/Cairo.
//   - No external write. The only write is the definition itself, into the
//     tenant's own report_definitions row, verified by re-read.
//   - Self-contained: no imports, so it runs in the Worker, under
//     `node --test` (type stripping) and in the skill's own test unchanged.

export const REPORT_BUILDER_SKILL_ID = "report-builder";
export const MISSING_AR = "غير متاح";
export const CURRENCY = "EGP";
export const CAIRO_TIME_ZONE = "Africa/Cairo";
export const DEFINITION_VERSION = 1;
export const DEFINITIONS_TABLE = "report_definitions";
export const MAX_METRICS = 4;
export const MAX_FILTERS = 5;
export const MAX_GROUPS = 500;
export const MAX_UPLOAD_COLUMNS = 60;
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const DEFINITION_ID = /^rpt-[a-f0-9]{40}$/u;
const SAFE_COLUMN = /^[\p{L}\p{N} _.\-()%]{1,60}$/u;
const SAFE_NAME_MAX = 80;

const AR_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"] as const;

// ---------------------------------------------------------------------------
// Minimal D1 surface (a real D1Database is structurally compatible)
// ---------------------------------------------------------------------------
interface D1ResultMeta { changes?: number }
interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: D1ResultMeta }>;
}
export interface D1Like { prepare(sql: string): D1Prepared }
export interface ReportRunEnv { DB: D1Like }

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new Error("invalid_tenant_slug");
}

function isMissingTable(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return /no such (?:table|column|index)/iu.test(message) || /has no column named/iu.test(message);
}

/** One tenant-scoped read. null means the table/column is not deployed yet. */
async function readRows<T>(db: D1Like, sql: string, ...args: unknown[]): Promise<T[] | null> {
  try {
    return (await db.prepare(sql).bind(...args).all<T>()).results;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Cairo calendar days (DST-safe, integer day numbers)
// ---------------------------------------------------------------------------
function dayNumber(iso: string | null | undefined): number | null {
  if (!iso || !ISO_DAY.test(iso)) return null;
  const parsed = Date.parse(iso + "T00:00:00Z");
  return Number.isFinite(parsed) ? Math.round(parsed / DAY_MS) : null;
}

function isoDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function addDays(iso: string, delta: number): string {
  const day = dayNumber(iso);
  return day === null ? iso : isoDay(day + delta);
}

function daysInclusive(start: string, end: string): number {
  const a = dayNumber(start);
  const b = dayNumber(end);
  return a === null || b === null || b < a ? 0 : b - a + 1;
}

const cairoDayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: CAIRO_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  numberingSystem: "latn", calendar: "iso8601",
});

export function cairoToday(now: Date = new Date()): string {
  const parts = cairoDayFormat.formatToParts(now);
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

const cairoClock = new Intl.DateTimeFormat("en-CA", {
  timeZone: CAIRO_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  numberingSystem: "latn", calendar: "iso8601",
});

/** Seconds Cairo is ahead of UTC at that instant (2 in winter, 3 in summer). */
function cairoOffsetSeconds(epochSeconds: number): number {
  const parts = cairoClock.formatToParts(new Date(epochSeconds * 1000));
  const read = (type: string) => Number(parts.find(part => part.type === type)?.value ?? 0);
  const wallAsUtc = Date.UTC(read("year"), read("month") - 1, read("day"), read("hour"), read("minute"), read("second")) / 1000;
  return wallAsUtc - epochSeconds;
}

/** The instant (epoch seconds) at which the given Cairo day begins. */
export function cairoMidnight(day: number): number {
  const guess = day * DAY_SECONDS;
  const first = guess - cairoOffsetSeconds(guess);
  return guess - cairoOffsetSeconds(first);
}

function monthBounds(iso: string): { start: string; end: string } {
  const day = dayNumber(iso) as number;
  const date = new Date(day * DAY_MS);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  return {
    start: isoDay(Math.floor(Date.UTC(year, month, 1) / DAY_MS)),
    end: isoDay(Math.floor(Date.UTC(year, month + 1, 0) / DAY_MS)),
  };
}

function quarterBounds(iso: string): { start: string; end: string } {
  const day = dayNumber(iso) as number;
  const date = new Date(day * DAY_MS);
  const year = date.getUTCFullYear();
  const quarter = Math.floor(date.getUTCMonth() / 3);
  return {
    start: isoDay(Math.floor(Date.UTC(year, quarter * 3, 1) / DAY_MS)),
    end: isoDay(Math.floor(Date.UTC(year, quarter * 3 + 3, 0) / DAY_MS)),
  };
}

/** Egyptian work week: Sunday first. Recorded as an assumption, never hidden. */
function weekBounds(iso: string): { start: string; end: string } {
  const day = dayNumber(iso) as number;
  const weekday = new Date(day * DAY_MS).getUTCDay();
  const start = day - weekday;
  return { start: isoDay(start), end: isoDay(start + 6) };
}

// ---------------------------------------------------------------------------
// Periods: current window, like-for-like prior window
// ---------------------------------------------------------------------------
export type PeriodKind = "month" | "week" | "quarter" | "days";

export interface PeriodSpec { kind: PeriodKind; days?: number }

export interface PeriodRange {
  start: string;
  end: string;
  days: number;
  partial: boolean;
  label: string;
}

export interface ReportPeriods {
  kind: PeriodKind;
  current: PeriodRange;
  prior: PeriodRange;
  /** True when the prior window was cut to the same elapsed length. */
  like_for_like: boolean;
  timezone: typeof CAIRO_TIME_ZONE;
}

function clampDays(days: unknown): number {
  return Number.isInteger(days) && (days as number) >= 1 && (days as number) <= 365 ? (days as number) : 30;
}

export function periodsFor(period: PeriodSpec, todayIso: string = cairoToday()): ReportPeriods {
  const today = ISO_DAY.test(todayIso) ? todayIso : cairoToday();
  if (period.kind === "days") {
    const n = clampDays(period.days);
    const start = addDays(today, -(n - 1));
    const priorEnd = addDays(start, -1);
    const priorStart = addDays(priorEnd, -(n - 1));
    return {
      kind: "days",
      current: { start, end: today, days: n, partial: false, label: `آخر ${n} يومًا حتى ${today}` },
      prior: { start: priorStart, end: priorEnd, days: n, partial: false, label: `الفترة السابقة (${priorStart} → ${priorEnd})` },
      like_for_like: true,
      timezone: CAIRO_TIME_ZONE,
    };
  }
  const bounds = period.kind === "month" ? monthBounds(today)
    : period.kind === "week" ? weekBounds(today) : quarterBounds(today);
  const partial = today < bounds.end;
  const end = partial ? today : bounds.end;
  const days = daysInclusive(bounds.start, end);
  const noun = period.kind === "month" ? "شهر" : period.kind === "week" ? "أسبوع" : "ربع";
  const nounLabel = period.kind === "month" ? "الشهر" : period.kind === "week" ? "الأسبوع" : "الربع";
  let priorStart: string;
  let priorEnd: string;
  if (period.kind === "week") {
    priorStart = addDays(bounds.start, -7);
    priorEnd = addDays(end, -7);
  } else {
    const priorBounds = period.kind === "month" ? monthBounds(addDays(bounds.start, -1)) : quarterBounds(addDays(bounds.start, -1));
    priorStart = priorBounds.start;
    priorEnd = partial ? addDays(priorStart, days - 1) : priorBounds.end;
    if ((dayNumber(priorEnd) as number) > (dayNumber(priorBounds.end) as number)) priorEnd = priorBounds.end;
  }
  const priorDays = daysInclusive(priorStart, priorEnd);
  const sameLength = !partial || priorDays === days;
  return {
    kind: period.kind,
    current: {
      start: bounds.start, end, days, partial,
      label: `${bounds.start} → ${end} (${days} يومًا${partial ? ` · ${noun} جزئي حتى ${end}` : ""})`,
    },
    prior: {
      start: priorStart, end: priorEnd, days: priorDays, partial,
      label: !partial
        ? `${nounLabel} السابق (${priorStart} → ${priorEnd})`
        : sameLength
          ? `نفس المدة من ${nounLabel} السابق (${priorStart} → ${priorEnd})`
          : `أطول مدة متاحة من ${nounLabel} السابق (${priorStart} → ${priorEnd} · ${priorDays} يومًا مقابل ${days})`,
    },
    like_for_like: sameLength,
    timezone: CAIRO_TIME_ZONE,
  };
}

// ---------------------------------------------------------------------------
// Formatting: absence stays absent, money keeps its currency
// ---------------------------------------------------------------------------
const NUMBER_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const MONEY_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const DECIMAL_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

export type MetricUnit = "egp" | "count";

export function formatValue(value: number | null | undefined, unit: MetricUnit = "count"): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return MISSING_AR;
  return unit === "egp" ? MONEY_FORMAT.format(value) + " " + CURRENCY : NUMBER_FORMAT.format(value);
}

export function formatDelta(current: number | null, prior: number | null): string | null {
  if (current === null || prior === null || prior === 0) return null;
  const delta = ((current - prior) / Math.abs(prior)) * 100;
  return (delta > 0 ? "+" : "") + DECIMAL_FORMAT.format(delta) + "%";
}

const ARABIC_INDIC = /[\u0660-\u0669]/gu;
const EXTENDED_ARABIC_INDIC = /[\u06F0-\u06F9]/gu;

export function normalizeDigits(value: string): string {
  return String(value ?? "")
    .replace(ARABIC_INDIC, digit => String(digit.charCodeAt(0) - 0x0660))
    .replace(EXTENDED_ARABIC_INDIC, digit => String(digit.charCodeAt(0) - 0x06f0));
}

/** "1,200.00 EGP" -> 1200. Blank, "-" and "غير متاح" -> null, never 0. */
export function parseAmount(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  let value = normalizeDigits(raw).trim();
  if (!value) return null;
  if (/^(?:-|–|—|n\/?a|none|null|غير متاح|لا يوجد)$/iu.test(value)) return null;
  const negative = /^\(.*\)$/u.test(value) || /^\s*-/u.test(value);
  value = value.replace(/[^\d.,-]/gu, "");
  const lastComma = value.lastIndexOf(",");
  const lastDot = value.lastIndexOf(".");
  if (lastComma > lastDot && /\d,\d{1,2}$/u.test(value)) value = value.replace(/\./gu, "").replace(/,/gu, ".");
  else value = value.replace(/,/gu, "");
  if (!/^-?\d+(?:\.\d+)?$/u.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return negative ? -Math.abs(parsed) : parsed;
}

/** "LE" and the Arabic forms are the same Egyptian pound, not another currency. */
function normalizeCurrency(value: unknown): string | null {
  const text = String(value ?? "").trim().toUpperCase();
  if (!text) return null;
  if (["EGP", "LE", "L.E", "E£", "ج.م", "جنيه", "جنيه مصري"].includes(text)) return "EGP";
  return text;
}

/** Accepts YYYY-MM-DD, YYYY/MM/DD and D/M/YYYY (Egypt order when ambiguous). */
export function parseDateValue(raw: unknown): string | null {
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? cairoToday(raw) : null;
  if (typeof raw !== "string") return null;
  const value = normalizeDigits(raw).trim();
  if (!value) return null;
  const build = (year: number, month: number, day: number): string | null => {
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
      ? date.toISOString().slice(0, 10) : null;
  };
  let match = value.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/u);
  if (match) return build(Number(match[1]), Number(match[2]), Number(match[3]));
  match = value.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/u);
  if (match) {
    let day = Number(match[1]);
    let month = Number(match[2]);
    if (month > 12 && day <= 12) { const swap = day; day = month; month = swap; }
    return build(Number(match[3]), month, day);
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? cairoToday(new Date(parsed)) : null;
}

// ---------------------------------------------------------------------------
// CSV reading (uploaded exports)
// ---------------------------------------------------------------------------
function pickDelimiter(firstLine: string): string {
  let best = ",";
  let bestCount = 0;
  for (const candidate of [",", ";", "\t"]) {
    const count = firstLine.split(candidate).length - 1;
    if (count > bestCount) { best = candidate; bestCount = count; }
  }
  return best;
}

export function parseCsvRows(input: string): string[][] {
  const source = String(input ?? "").replace(/^\uFEFF/u, "");
  const delimiter = pickDelimiter(source.split(/\r?\n/u)[0] ?? "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') { field += '"'; index++; } else quoted = false;
      } else field += character;
    } else if (character === '"') quoted = true;
    else if (character === delimiter) { row.push(field); field = ""; }
    else if (character === "\n" || character === "\r") {
      if (character === "\r" && source[index + 1] === "\n") index++;
      row.push(field); field = "";
      if (row.some(cell => cell.trim() !== "")) rows.push(row);
      row = [];
    } else field += character;
  }
  row.push(field);
  if (row.some(cell => cell.trim() !== "")) rows.push(row);
  return rows;
}

function normalizeHeader(value: string): string {
  return String(value ?? "")
    .replace(/^\uFEFF/u, "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/gu, " ")
    .replace(/[.()#:]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export interface UploadInput { columns: string[]; rows: Record<string, unknown>[]; label?: string }

/**
 * A pasted CSV export arrives as text after the request. The first line with a
 * delimiter that at least one following line repeats starts the file; the text
 * before it is the request. Header cells keep their original spelling.
 */
export function splitUploadBrief(brief: string): { request: string; upload: UploadInput | null } {
  const lines = String(brief ?? "").split(/\r?\n/u);
  for (let index = 0; index < lines.length - 1; index++) {
    const delimiterCount = (line: string) => line.split(/[,\t;]/u).length - 1;
    if (delimiterCount(lines[index]) < 1) continue;
    if (delimiterCount(lines[index + 1]) !== delimiterCount(lines[index])) continue;
    const block = lines.slice(index).join("\n");
    const parsed = parseCsvRows(block);
    if (parsed.length < 2) return { request: brief.trim(), upload: null };
    const columns = [...new Set(parsed[0].map(cell => cell.trim()).filter(Boolean))];
    if (columns.length < 2) return { request: brief.trim(), upload: null };
    const rows = parsed.slice(1).map(cells => Object.fromEntries(columns.map((column, columnIndex) => [column, cells[columnIndex] ?? ""])));
    return { request: lines.slice(0, index).join("\n").trim(), upload: { columns, rows, label: "ملف مرفوع" } };
  }
  return { request: brief.trim(), upload: null };
}

// ---------------------------------------------------------------------------
// The source whitelist: the only tables and columns a report can name
// ---------------------------------------------------------------------------
export type D1SourceId = "opportunities" | "requests" | "tasks" | "calls" | "customers";
export type RowsSourceId = "invoices" | "upload";
export type ReportSourceId = D1SourceId | RowsSourceId;

export interface EnumValue { value: string; label: string }

export interface SourceColumnSpec {
  column: string;
  label: string;
  type: "text" | "money" | "count" | "date";
  groupable?: boolean;
  aggregatable?: boolean;
  filterable?: boolean;
  values?: readonly EnumValue[];
}

interface SourceBase {
  id: ReportSourceId;
  label: string;
  columns: Record<string, SourceColumnSpec>;
  dynamicColumns?: boolean;
}

export interface D1SourceSpec extends SourceBase {
  kind: "d1";
  table: string;
  tenantColumn: "tenant_slug" | "tenant_id";
  /** SQL expression used for the period window (some columns are TEXT ISO). */
  timeExpression: string;
}

export interface RowsSourceSpec extends SourceBase {
  kind: "rows";
  /** Row field carrying the date, or null when the definition decides. */
  timeColumn: string | null;
}

export type SourceSpec = D1SourceSpec | RowsSourceSpec;

const OPPORTUNITY_STAGES: readonly EnumValue[] = [
  { value: "new", label: "جديد" }, { value: "qualified", label: "مؤهل" },
  { value: "quotation", label: "عرض سعر" }, { value: "negotiation", label: "تفاوض" },
  { value: "won", label: "مكسوب" }, { value: "lost", label: "خسارة" }, { value: "on_hold", label: "معلّق" },
];
const OPPORTUNITY_STATUSES: readonly EnumValue[] = [
  { value: "open", label: "مفتوحة" }, { value: "closed_won", label: "مكسوبة" },
  { value: "closed_lost", label: "خسارة" }, { value: "cancelled", label: "ملغاة" },
];
const OPPORTUNITY_SOURCES: readonly EnumValue[] = [
  { value: "request", label: "طلب" }, { value: "quote", label: "عرض سعر" },
  { value: "manual", label: "يدوي" }, { value: "chat", label: "محادثة" },
];
const REQUEST_STATUSES: readonly EnumValue[] = [
  { value: "open", label: "مفتوح" }, { value: "in_progress", label: "قيد المتابعة" }, { value: "closed", label: "مغلق" },
];
const REQUEST_KINDS: readonly EnumValue[] = [
  { value: "request", label: "طلب" }, { value: "callback", label: "طلب اتصال" },
  { value: "ticket", label: "شكوى" }, { value: "business_request", label: "طلب خدمة" },
  { value: "quotation", label: "عرض سعر" }, { value: "appointment", label: "موعد" },
];
const TASK_STATUSES: readonly EnumValue[] = [
  { value: "open", label: "مفتوحة" }, { value: "in_progress", label: "قيد التنفيذ" },
  { value: "done", label: "منتهية" }, { value: "cancelled", label: "ملغاة" },
];
const CALL_STATUSES: readonly EnumValue[] = [
  { value: "active", label: "جارية" }, { value: "completed", label: "مكتملة" }, { value: "abandoned", label: "متروكة" },
];
const INVOICE_STATUSES: readonly EnumValue[] = [
  { value: "paid", label: "مدفوعة" }, { value: "sent", label: "مرسلة" }, { value: "overdue", label: "متأخرة" },
  { value: "draft", label: "مسودة" }, { value: "void", label: "ملغاة" }, { value: "partially_paid", label: "مدفوعة جزئيًا" },
];

export const SOURCE_WHITELIST: Readonly<Record<ReportSourceId, SourceSpec>> = Object.freeze({
  opportunities: Object.freeze({
    id: "opportunities", kind: "d1", label: "الفرص",
    table: "business_opportunities", tenantColumn: "tenant_slug", timeExpression: "created_at",
    columns: Object.freeze({
      stage: { column: "stage", label: "المرحلة", type: "text", groupable: true, filterable: true, values: OPPORTUNITY_STAGES },
      status: { column: "status", label: "الحالة", type: "text", groupable: true, filterable: true, values: OPPORTUNITY_STATUSES },
      source_kind: { column: "source_kind", label: "المصدر", type: "text", groupable: true, filterable: true, values: OPPORTUNITY_SOURCES },
      value_egp: { column: "value_egp", label: "قيمة الفرصة", type: "money", aggregatable: true, filterable: true },
    }),
  } as D1SourceSpec),
  requests: Object.freeze({
    id: "requests", kind: "d1", label: "طلبات العملاء",
    table: "client_queries", tenantColumn: "tenant_id", timeExpression: "unixepoch(created_at)",
    columns: Object.freeze({
      status: { column: "status", label: "الحالة", type: "text", groupable: true, filterable: true, values: REQUEST_STATUSES },
      kind: { column: "kind", label: "النوع", type: "text", groupable: true, filterable: true, values: REQUEST_KINDS },
    }),
  } as D1SourceSpec),
  tasks: Object.freeze({
    id: "tasks", kind: "d1", label: "المهام",
    table: "business_tasks", tenantColumn: "tenant_slug", timeExpression: "created_at",
    columns: Object.freeze({
      status: { column: "status", label: "الحالة", type: "text", groupable: true, filterable: true, values: TASK_STATUSES },
      assignee: { column: "assignee", label: "المسؤول", type: "text", groupable: true, filterable: true },
    }),
  } as D1SourceSpec),
  calls: Object.freeze({
    id: "calls", kind: "d1", label: "المكالمات",
    table: "call_sessions", tenantColumn: "tenant_slug", timeExpression: "started_at",
    columns: Object.freeze({
      intent_id: { column: "intent_id", label: "النية", type: "text", groupable: true, filterable: true },
      call_status: { column: "call_status", label: "حالة المكالمة", type: "text", groupable: true, filterable: true, values: CALL_STATUSES },
      booking_confirmed: { column: "booking_confirmed", label: "حجوزات مؤكدة", type: "count", aggregatable: true },
      handed_off: { column: "handed_off", label: "تحويلات لبشري", type: "count", aggregatable: true },
    }),
  } as D1SourceSpec),
  customers: Object.freeze({
    id: "customers", kind: "d1", label: "العملاء",
    table: "business_customers", tenantColumn: "tenant_slug", timeExpression: "first_seen_at",
    columns: Object.freeze({
      source: { column: "source", label: "مصدر العميل", type: "text", groupable: true, filterable: true },
      organization: { column: "organization", label: "الجهة", type: "text", groupable: true, filterable: true },
    }),
  } as D1SourceSpec),
  invoices: Object.freeze({
    id: "invoices", kind: "rows", label: "فواتير الكشف", timeColumn: "date",
    columns: Object.freeze({
      total: { column: "total", label: "إجمالي الفاتورة", type: "money", aggregatable: true },
      balance: { column: "balance", label: "المتبقي على الفاتورة", type: "money", aggregatable: true },
      status: { column: "status", label: "الحالة", type: "text", groupable: true, values: INVOICE_STATUSES },
      customer_name: { column: "customer_name", label: "العميل", type: "text", groupable: true },
      currency_code: { column: "currency_code", label: "العملة", type: "text", groupable: true },
    }),
  } as RowsSourceSpec),
  upload: Object.freeze({
    id: "upload", kind: "rows", label: "ملف مرفوع (CSV/XLSX)", timeColumn: null, dynamicColumns: true,
    columns: Object.freeze({}),
  } as RowsSourceSpec),
});

const D1_ORDER: readonly D1SourceId[] = ["opportunities", "requests", "tasks", "calls", "customers"];

function sourceSpec(id: ReportSourceId): SourceSpec {
  const spec = SOURCE_WHITELIST[id];
  if (!spec) throw new Error("unknown_report_source");
  return spec;
}

function columnSpec(source: ReportSourceId, column: string): SourceColumnSpec | null {
  return SOURCE_WHITELIST[source].columns[column] ?? null;
}

function enumLabel(spec: SourceColumnSpec | null, value: string | null): string {
  if (value === null || value === "") return "غير محدد";
  return spec?.values?.find(entry => entry.value === value)?.label ?? value;
}

// ---------------------------------------------------------------------------
// Definition shapes
// ---------------------------------------------------------------------------
export type Aggregation = "count" | "sum" | "avg" | "min" | "max";
export type FilterOp = "eq" | "neq" | "in" | "gte" | "lte";
export type Cadence = "one-off" | "weekly" | "monthly" | "quarterly";

export interface ReportFilter { column: string; op: FilterOp; value: string | number | string[] }

export interface ReportMetric {
  key: string;
  label: string;
  source: ReportSourceId;
  aggregation: Aggregation;
  /** null only for count(*). */
  column: string | null;
  filters: ReportFilter[];
}

export interface ReportGroup { source: ReportSourceId; column: string }

export interface ReportDefinition {
  version: typeof DEFINITION_VERSION;
  id: string;
  tenant: string;
  name: string;
  cadence: Cadence;
  period: PeriodSpec;
  group_by: ReportGroup | null;
  /** Rows sources: the field that carries the date, or null when there is none. */
  date_column: string | null;
  /** Uploaded files: the header the definition was built against. */
  upload_columns: string[];
  metrics: ReportMetric[];
  created_at: string;
  updated_at: string;
  assumptions: string[];
}

export interface ValidationResult { ok: boolean; errors: string[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const AGGREGATIONS: readonly Aggregation[] = ["count", "sum", "avg", "min", "max"];
const FILTER_OPS: readonly FilterOp[] = ["eq", "neq", "in", "gte", "lte"];
const CADENCES: readonly Cadence[] = ["one-off", "weekly", "monthly", "quarterly"];
const PERIOD_KINDS: readonly PeriodKind[] = ["month", "week", "quarter", "days"];

export function validateDefinition(definition: ReportDefinition): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(definition)) return { ok: false, errors: ["التعريف ليس كائنًا."] };
  if (definition.version !== DEFINITION_VERSION) errors.push("إصدار التعريف غير مدعوم.");
  if (!DEFINITION_ID.test(String(definition.id ?? ""))) errors.push("معرف التقرير غير صالح.");
  if (typeof definition.tenant !== "string" || !TENANT_SLUG_PATTERN.test(definition.tenant)) errors.push("منشأة التعريف غير صالحة.");
  const name = String(definition.name ?? "");
  if (name.trim().length < 2 || name.length > SAFE_NAME_MAX) errors.push("اسم التقرير مطلوب (٢-٨٠ حرفًا).");
  if (!CADENCES.includes(definition.cadence)) errors.push("الدورية غير معروفة.");
  if (!isRecord(definition.period) || !PERIOD_KINDS.includes(definition.period.kind)) errors.push("الفترة غير معروفة.");
  if (definition.period?.kind === "days" && (!Number.isInteger(definition.period.days) || (definition.period.days as number) < 1 || (definition.period.days as number) > 365)) errors.push("عدد الأيام يجب أن يكون بين ١ و٣٦٥.");
  const uploadColumns = Array.isArray(definition.upload_columns) ? definition.upload_columns : [];
  if (uploadColumns.length > MAX_UPLOAD_COLUMNS) errors.push("أعمدة الملف أكثر من الحد.");
  for (const column of uploadColumns) if (typeof column !== "string" || !SAFE_COLUMN.test(column)) errors.push(`اسم عمود غير صالح: ${String(column).slice(0, 20)}`);
  if (definition.date_column !== null && definition.date_column !== undefined
    && (typeof definition.date_column !== "string" || !SAFE_COLUMN.test(definition.date_column))) {
    errors.push("عمود التاريخ غير صالح.");
  }
  if (definition.group_by) {
    const spec = SOURCE_WHITELIST[definition.group_by.source];
    if (!spec) errors.push("مصدر التجميع غير معروف.");
    else if (spec.kind === "rows" && spec.id === "upload") {
      if (!uploadColumns.includes(definition.group_by.column)) errors.push("عمود التجميع غير موجود في الملف.");
    } else if (!columnSpec(definition.group_by.source, definition.group_by.column)?.groupable) {
      errors.push("عمود التجميع غير مسموح.");
    }
  }
  const metrics = Array.isArray(definition.metrics) ? definition.metrics : [];
  if (metrics.length < 1) errors.push("التقرير يحتاج مقياسًا واحدًا على الأقل.");
  if (metrics.length > MAX_METRICS) errors.push(`الحد الأقصى ${MAX_METRICS} مقاييس في التقرير.`);
  const keys = new Set<string>();
  for (const metric of metrics) {
    const key = String(metric?.key ?? "");
    if (!/^[a-z0-9_]{2,40}$/u.test(key)) errors.push("مفتاح مقياس غير صالح.");
    if (keys.has(key)) errors.push(`مفتاح مقياس مكرر: ${key}`);
    keys.add(key);
    const spec = SOURCE_WHITELIST[metric?.source];
    if (!spec) { errors.push("مصدر مقياس غير معروف."); continue; }
    if (!AGGREGATIONS.includes(metric.aggregation)) errors.push(`تجميع غير معروف: ${String(metric.aggregation)}`);
    if (metric.aggregation === "count" && metric.column !== null) errors.push("العد لا يأخذ عمودًا.");
    if (metric.aggregation !== "count") {
      const column = metric.column === null ? null : columnSpec(metric.source, metric.column);
      if (spec.id === "upload") {
        if (metric.column === null || !uploadColumns.includes(metric.column)) errors.push("عمود المقياس غير موجود في الملف.");
      } else if (!column?.aggregatable) {
        errors.push(`العمود ${String(metric.column)} لا يقبل التجميع.`);
      }
    }
    const filters = Array.isArray(metric.filters) ? metric.filters : [];
    if (filters.length > MAX_FILTERS) errors.push("عدد الفلاتر أكثر من الحد.");
    for (const filter of filters) {
      const column = columnSpec(metric.source, String(filter?.column ?? ""));
      if (spec.id !== "upload" && (!column || !column.filterable)) errors.push(`عمود فلتر غير مسموح: ${String(filter?.column)}`);
      if (spec.id === "upload" && (!isRecord(filter) || !uploadColumns.includes(String(filter.column)))) errors.push("عمود فلتر غير موجود في الملف.");
      if (!FILTER_OPS.includes(filter?.op)) errors.push("عملية فلتر غير معروفة.");
      const value = filter?.value;
      if (filter?.op === "in") {
        if (!Array.isArray(value) || value.length < 1 || value.length > 10) errors.push("فلتر in يحتاج ١-١٠ قيم.");
      } else if (typeof value !== "string" && typeof value !== "number") errors.push("قيمة فلتر غير صالحة.");
    }
  }
  if (!Array.isArray(definition.assumptions) || definition.assumptions.some(line => typeof line !== "string" || line.length > 300)) {
    errors.push("قائمة الافتراضات غير صالحة.");
  }
  return { ok: errors.length === 0, errors };
}

function canonicalDefinition(definition: ReportDefinition): string {
  return JSON.stringify({
    version: definition.version,
    id: definition.id,
    tenant: definition.tenant,
    name: definition.name,
    cadence: definition.cadence,
    period: { kind: definition.period?.kind ?? null, days: definition.period?.kind === "days" ? definition.period.days ?? null : null },
    group_by: definition.group_by ? { source: definition.group_by.source, column: definition.group_by.column } : null,
    date_column: definition.date_column ?? null,
    upload_columns: [...(definition.upload_columns ?? [])],
    metrics: definition.metrics.map(metric => ({
      key: metric.key, label: metric.label, source: metric.source, aggregation: metric.aggregation,
      column: metric.column,
      filters: (Array.isArray(metric.filters) ? metric.filters : [])
        .map(filter => ({ column: filter.column, op: filter.op, value: filter.value })),
    })),
    created_at: definition.created_at,
    updated_at: definition.updated_at,
    assumptions: [...definition.assumptions],
  });
}

// ---------------------------------------------------------------------------
// Drafting: request text -> definition (keyword tables, never free-form SQL)
// ---------------------------------------------------------------------------
function normalizeArabic(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .replace(/ؤ/gu, "و")
    .replace(/ئ/gu, "ي")
    .replace(/\s+/gu, " ")
    .trim();
}

function requestText(request: string): string {
  return normalizeArabic(normalizeDigits(request));
}

interface MetricPattern {
  key: string; label: string; match: RegExp;
  source: ReportSourceId; aggregation: Aggregation; column: string | null;
}

const METRIC_PATTERNS: readonly MetricPattern[] = [
  { key: "bookings", label: "الحجوزات المؤكدة", match: /حجوزات|حجز مؤكد|حجز|bookings?/u, source: "calls", aggregation: "sum", column: "booking_confirmed" },
  { key: "handoffs", label: "التحويلات لبشري", match: /تحويل|هاند ?اوف|handoffs?/u, source: "calls", aggregation: "sum", column: "handed_off" },
  { key: "calls", label: "عدد المكالمات", match: /مكالمات|مكالمه|اتصالات|calls?/u, source: "calls", aggregation: "count", column: null },
  { key: "requests", label: "عدد الطلبات", match: /طلبات|استفسارات|requests?/u, source: "requests", aggregation: "count", column: null },
  { key: "tasks", label: "عدد المهام", match: /مهام|مهمه|tasks?/u, source: "tasks", aggregation: "count", column: null },
  { key: "customers", label: "عدد العملاء", match: /عملاء|عميل|customers?/u, source: "customers", aggregation: "count", column: null },
  { key: "opportunity_value", label: "قيمة الفرص", match: /قيمه الفرص|قيمة الفرص|قيمه الصفقات|pipeline value/u, source: "opportunities", aggregation: "sum", column: "value_egp" },
  { key: "opportunities", label: "عدد الفرص", match: /فرص|صفقات|فرصه|opportunit|deals?/u, source: "opportunities", aggregation: "count", column: null },
  { key: "invoices", label: "عدد الفواتير", match: /فواتير|invoices?/u, source: "invoices", aggregation: "count", column: null },
  { key: "revenue", label: "الإيراد", match: /ايراد|ايرادات|مبيعات|تحصيل|revenue|sales/u, source: "invoices", aggregation: "sum", column: "total" },
];

const GROUP_PATTERNS: ReadonlyArray<{ match: RegExp; column: string }> = [
  { match: /حسب المرحله|بالمرحله|المراحل|by stage|per stage|stage breakdown/u, column: "stage" },
  { match: /حسب الحاله|بالحاله|by status|per status|status breakdown/u, column: "status" },
  { match: /حسب المصدر|بالمصدر|by source|per source/u, column: "source_kind" },
  { match: /حسب النيه|بالنيه|by intent|per intent/u, column: "intent_id" },
  { match: /حسب الموظف|بالموظف|حسب المندوب|by assignee|by rep|per employee/u, column: "assignee" },
  { match: /حسب العميل|بالعميل|by customer|per customer/u, column: "customer_name" },
  { match: /حسب الجهه|بالجهه|by organization/u, column: "organization" },
  { match: /حسب نوع الطلب|حسب النوع|by request kind|by kind/u, column: "kind" },
];

const GROUP_COLUMN_ALIASES: Partial<Record<ReportSourceId, Record<string, string>>> = {
  calls: { status: "call_status" },
};

function resolveGroup(column: string, preferred: ReportSourceId): ReportGroup | null {
  const order: ReportSourceId[] = [preferred, ...D1_ORDER, "invoices"];
  const seen = new Set<ReportSourceId>();
  for (const source of order) {
    if (seen.has(source)) continue;
    seen.add(source);
    const resolved = GROUP_COLUMN_ALIASES[source]?.[column] ?? column;
    if (columnSpec(source, resolved)?.groupable) return { source, column: resolved };
  }
  return null;
}

function cleanName(value: string): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f#`*_<>]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, SAFE_NAME_MAX);
}

export interface DraftOptions {
  tenant: string;
  now: Date;
  /** Header of an uploaded file already in the session, if any. */
  uploadColumns?: string[];
}

export type DraftResult = { ok: true; definition: ReportDefinition } | { ok: false; question: string };

function definitionId(tenant: string, name: string): Promise<string> {
  const encoder = new TextEncoder();
  return crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([tenant, name])))
    .then(digest => "rpt-" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 40));
}

function readCadence(text: string): { cadence: Cadence; period: PeriodSpec; assumption: string | null } {
  const lastDays = /اخر\s+(\d{1,3})\s*يوم|last\s+(\d{1,3})\s*days?/u.exec(text);
  if (/شهري|كل شهر|monthly/u.test(text)) return { cadence: "monthly", period: { kind: "month" }, assumption: null };
  if (/اسبوعي|كل اسبوع|weekly/u.test(text)) return { cadence: "weekly", period: { kind: "week" }, assumption: null };
  if (/ربع سنوي|كل ربع|quarterly/u.test(text)) return { cadence: "quarterly", period: { kind: "quarter" }, assumption: null };
  if (lastDays) {
    const days = Number(lastDays[1] ?? lastDays[2]);
    return { cadence: "one-off", period: { kind: "days", days }, assumption: null };
  }
  return { cadence: "monthly", period: { kind: "month" }, assumption: "الفترة الافتراضية: الشهر الحالي." };
}

function nameFromRequest(text: string): string | null {
  const match = /اسم(?:ه| التقرير)?\s*[:：]?\s*["«]([^"»]{2,80})["»]/u.exec(text);
  return match ? cleanName(match[1]) : null;
}

function metricUnit(metric: ReportMetric): MetricUnit {
  if (metric.aggregation === "count" && metric.column === null) return "count";
  const column = metric.column ? columnSpec(metric.source, metric.column) : null;
  if (column?.type === "money") return "egp";
  if (metric.source === "upload" && metric.column && /(?:مبلغ|قيم|إجمالي|اجمالي|سعر|تكلفة|total|amount|price|cost|revenue)/iu.test(metric.column)) return "egp";
  return "count";
}

export async function draftReportRequest(request: string, options: DraftOptions): Promise<DraftResult> {
  const { tenant, now } = options;
  assertTenant(tenant);
  const text = requestText(request);
  const uploadColumns = [...new Set((options.uploadColumns ?? []).filter(column => SAFE_COLUMN.test(column)))].slice(0, MAX_UPLOAD_COLUMNS);
  if (!text) return { ok: false, question: "إيه التقرير اللي تحبه؟ قول مثلًا: «تقرير شهري للإيراد حسب المرحلة»." };

  const { cadence, period, assumption: cadenceAssumption } = readCadence(text);
  const assumptions: string[] = [];
  if (cadenceAssumption) assumptions.push(cadenceAssumption);
  if (period.kind === "week") assumptions.push("بداية الأسبوع: الأحد (أسبوع العمل في مصر).");
  assumptions.push("المبالغ بالجنيه المصري (EGP)، والتواريخ بتوقيت القاهرة (Africa/Cairo).");

  // Metrics first (fixed table order), deduplicated by key.
  const metrics: ReportMetric[] = [];
  const seen = new Set<string>();
  for (const pattern of METRIC_PATTERNS) {
    if (!pattern.match.test(text) || seen.has(pattern.key)) continue;
    seen.add(pattern.key);
    metrics.push({
      key: pattern.key, label: pattern.label, source: pattern.source,
      aggregation: pattern.aggregation, column: pattern.column, filters: [],
    });
    if (metrics.length >= MAX_METRICS) break;
  }

  // Grouping is resolved against the first metric's source, then the rest.
  let group: ReportGroup | null = null;
  const groupPattern = GROUP_PATTERNS.find(pattern => pattern.match.test(text));
  if (groupPattern) group = resolveGroup(groupPattern.column, metrics[0]?.source ?? "opportunities");
  if (!group && uploadColumns.length) {
    const uploadGroup = uploadColumns.find(column => new RegExp("حسب\\s+" + normalizeArabic(column).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u").test(text));
    if (uploadGroup) group = { source: "upload", column: uploadGroup };
  }

  // "Revenue by stage": stage lives in the opportunity ledger, and the only
  // amount there is a forecast. Move the metric and record why.
  if (group && group.source === "opportunities") {
    const revenue = metrics.find(metric => metric.key === "revenue");
    if (revenue && revenue.source !== "opportunities" && columnSpec("opportunities", "value_egp")?.aggregatable) {
      revenue.key = "opportunity_value";
      revenue.label = "قيمة الفرص (تقديري)";
      revenue.source = "opportunities";
      revenue.aggregation = "sum";
      revenue.column = "value_egp";
      assumptions.push("قيمة الفرص تقديرية وليست إيرادًا محققًا؛ لا يوجد عمود إيراد محقق في سجل الفرص.");
    }
  }

  // Upload metrics: only an explicit column reference ("مجموع <column>").
  if (uploadColumns.length) {
    for (const column of uploadColumns) {
      if (metrics.length >= MAX_METRICS) break;
      if (seen.has("upload:" + column)) continue;
      const escaped = column.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const match = new RegExp("(مجموع|متوسط|عدد)\\s+" + escaped, "u").exec(text);
      if (!match) continue;
      const aggregation: Aggregation = match[1] === "متوسط" ? "avg" : match[1] === "عدد" ? "count" : "sum";
      seen.add("upload:" + column);
      metrics.push({
        key: "upload_" + String(metrics.length + 1), label: `${match[1]} ${column}`,
        source: "upload", aggregation, column: aggregation === "count" ? null : column, filters: [],
      });
    }
  }

  if (!metrics.length) {
    if (group) {
      metrics.push({ key: group.source === "upload" ? "upload_1" : group.source === "calls" ? "calls" : group.source === "requests" ? "requests" : group.source === "tasks" ? "tasks" : group.source === "customers" ? "customers" : "opportunities", label: group.source === "upload" ? `عدد صفوف ${group.column}` : `عدد ${SOURCE_WHITELIST[group.source].label}`, source: group.source, aggregation: "count", column: null, filters: [] });
      assumptions.push("مفيش مقياس محدد: اتحسب عدد الصفوف للمصدر المذكور.");
    } else {
      return { ok: false, question: "أي رقم تحبه في التقرير؟ مثلًا: الإيراد، المكالمات، المهام، أو الفرص." };
    }
  }

  // A group on another source than every metric is not a join we can do.
  const groupForMetrics = group;
  if (groupForMetrics && !metrics.some(metric => metric.source === groupForMetrics.source)) {
    assumptions.push(`التجميع حسب «${groupForMetrics.column}» غير متاح لمصادر المقاييس المطلوبة: عرض بدون تجميع.`);
    group = null;
  }

  // Date column for the uploaded file (rows sources).
  let dateColumn: string | null = null;
  if (uploadColumns.length) {
    const DATE_ALIASES = ["date", "تاريخ", "التاريخ", "invoice date", "تاريخ الفاتورة", "day", "يوم"];
    dateColumn = uploadColumns.find(column => DATE_ALIASES.includes(normalizeHeader(column))) ?? null;
    if (!dateColumn) assumptions.push("الملف بدون عمود تاريخ معروف: الفترة لا تُطبق على الملف.");
  }

  const metricLabels = metrics.map(metric => metric.label).join(" + ");
  const groupLabel = group ? ` حسب ${columnSpec(group.source, group.column)?.label ?? group.column}` : "";
  const name = nameFromRequest(request)
    ?? cleanName(`${cadence === "one-off" ? "تقرير" : cadence === "monthly" ? "تقرير شهري" : cadence === "weekly" ? "تقرير أسبوعي" : "تقرير ربع سنوي"} · ${metricLabels}${groupLabel}`);

  const id = await definitionId(tenant, name);
  const timestamp = now.toISOString();
  const definition: ReportDefinition = {
    version: DEFINITION_VERSION,
    id, tenant, name, cadence, period, group_by: group,
    date_column: dateColumn,
    upload_columns: uploadColumns,
    metrics,
    created_at: timestamp,
    updated_at: timestamp,
    assumptions: [...new Set(assumptions)],
  };
  const validation = validateDefinition(definition);
  if (!validation.ok) return { ok: false, question: "محتاج توضيح بسيط: " + validation.errors.join(" ") };
  return { ok: true, definition };
}

// ---------------------------------------------------------------------------
// Compilation: whitelisted identifiers only, every value bound
// ---------------------------------------------------------------------------
export interface SqlRange { startSec: number; endSec: number }

export interface CompiledMetricQuery {
  source: D1SourceId;
  metric_key: string;
  sql: string;
  args: unknown[];
}

export interface CompiledMetric {
  current: CompiledMetricQuery;
  grouped: CompiledMetricQuery | null;
  prior: CompiledMetricQuery;
  prior_grouped: CompiledMetricQuery | null;
}

export interface CompiledReport { metrics: CompiledMetric[] }

function assertColumnAllowed(source: ReportSourceId, column: string): SourceColumnSpec {
  const spec = columnSpec(source, column);
  if (!spec) throw new Error(`report_column_not_whitelisted: ${column}`);
  return spec;
}

function filterValue(column: SourceColumnSpec, raw: string | number): unknown {
  if (column.type === "date") {
    const iso = parseDateValue(String(raw));
    const day = dayNumber(iso);
    if (day === null) throw new Error("invalid_report_filter_date");
    return cairoMidnight(day);
  }
  if (column.type === "money" || column.type === "count") {
    const value = typeof raw === "number" ? raw : parseAmount(raw);
    if (value === null) throw new Error("invalid_report_filter_number");
    return value;
  }
  return String(raw).slice(0, 120);
}

function compileMetricQuery(
  metric: ReportMetric, tenant: string, range: SqlRange, groupColumn: string | null,
): CompiledMetricQuery {
  const spec = sourceSpec(metric.source);
  if (spec.kind !== "d1") throw new Error("report_metric_not_sql");
  if (!AGGREGATIONS.includes(metric.aggregation)) throw new Error("invalid_report_aggregation");
  const aggregate = metric.aggregation === "count" ? "COUNT(*)" : `${metric.aggregation.toUpperCase()}(${assertColumnAllowed(metric.source, metric.column as string).column})`;
  const select = [groupColumn ? `${groupColumn} AS bucket` : null, `${aggregate} AS value`, "COUNT(*) AS row_count"]
    .filter((part): part is string => part !== null).join(", ");
  const where = [`${spec.tenantColumn}=?`, `${spec.timeExpression}>=?`, `${spec.timeExpression}<?`];
  const args: unknown[] = [tenant, range.startSec, range.endSec];
  for (const filter of metric.filters) {
    const column = assertColumnAllowed(metric.source, filter.column);
    if (!column.filterable) throw new Error(`report_column_not_filterable: ${filter.column}`);
    if (filter.op === "in") {
      const values = Array.isArray(filter.value) ? filter.value : [filter.value];
      if (!values.length || values.length > 10) throw new Error("invalid_report_filter");
      where.push(`${column.column} IN (${values.map(() => "?").join(",")})`);
      args.push(...values.map(value => filterValue(column, value)));
    } else {
      const operator = filter.op === "eq" ? "=" : filter.op === "neq" ? "<>" : filter.op === "gte" ? ">=" : "<=";
      where.push(`${column.column}${operator}?`);
      args.push(filterValue(column, filter.value as string | number));
    }
  }
  const sql = `SELECT ${select} FROM ${spec.table} WHERE ${where.join(" AND ")}`
    + (groupColumn ? ` GROUP BY ${groupColumn} ORDER BY ${groupColumn}` : "")
    + ` LIMIT ${MAX_GROUPS}`;
  return { source: spec.id as D1SourceId, metric_key: metric.key, sql, args };
}

export function compileReport(definition: ReportDefinition, tenant: string, periods: ReportPeriods): CompiledReport {
  assertTenant(tenant);
  if (definition.tenant !== tenant) throw new Error("report_definition_tenant_mismatch");
  const currentStart = dayNumber(periods.current.start) as number;
  const currentEnd = dayNumber(periods.current.end) as number;
  const priorStart = dayNumber(periods.prior.start) as number;
  const priorEnd = dayNumber(periods.prior.end) as number;
  const currentRange: SqlRange = { startSec: cairoMidnight(currentStart), endSec: cairoMidnight(currentEnd + 1) };
  const priorRange: SqlRange = { startSec: cairoMidnight(priorStart), endSec: cairoMidnight(priorEnd + 1) };
  const metrics: CompiledMetric[] = [];
  for (const metric of definition.metrics) {
    if (sourceSpec(metric.source).kind !== "d1") continue;
    const groupColumn = definition.group_by && definition.group_by.source === metric.source ? definition.group_by.column : null;
    if (groupColumn) assertColumnAllowed(metric.source, groupColumn);
    const groupedQuery = (range: SqlRange): CompiledMetricQuery | null => groupColumn
      ? compileMetricQuery(metric, tenant, range, groupColumn) : null;
    metrics.push({
      current: compileMetricQuery(metric, tenant, currentRange, null),
      grouped: groupedQuery(currentRange),
      prior: compileMetricQuery(metric, tenant, priorRange, null),
      prior_grouped: groupedQuery(priorRange),
    });
  }
  return { metrics };
}

// ---------------------------------------------------------------------------
// Execution: one metric at a time, each with its own source and total
// ---------------------------------------------------------------------------
export interface SourceState {
  id: string;
  label: string;
  status: "used" | "unavailable" | "empty";
  detail: string;
}

export interface GroupResult {
  bucket: string;
  label: string;
  value: number | null;
  rows: number;
  /** True when the bucket was added by the enum so a zero is visible. */
  filled: boolean;
}

export interface MetricResult {
  key: string;
  label: string;
  source: ReportSourceId;
  source_label: string;
  unit: MetricUnit;
  available: boolean;
  reason: string | null;
  total: number | null;
  prior_total: number | null;
  groups: GroupResult[] | null;
  notes: string[];
}

export interface ReportExecution {
  tenant: string;
  as_of: string;
  periods: ReportPeriods;
  metrics: MetricResult[];
  sources: SourceState[];
  notes: string[];
}

export interface ReportInputs {
  /** Ledger invoice rows supplied by the caller, if present. */
  invoices?: { rows: Record<string, unknown>[]; label?: string };
  /** Rows of an uploaded CSV/XLSX already parsed by the caller. */
  upload?: UploadInput;
}

interface AggregateRow { bucket?: string | null; value?: number | null; row_count?: number }

function totalFrom(value: number | null | undefined, rows: number, aggregation: Aggregation): number | null {
  if (rows === 0) return aggregation === "count" || aggregation === "sum" ? 0 : null;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sourceState(sources: SourceState[], entry: SourceState): void {
  const existing = sources.find(item => item.id === entry.id);
  if (!existing) sources.push(entry);
  else if (existing.status !== "unavailable" && entry.status === "unavailable") Object.assign(existing, entry);
}

function fillGroupEntries(
  entries: Map<string, { value: number | null; rows: number }>,
  column: SourceColumnSpec | null, aggregation: Aggregation,
): GroupResult[] {
  const result: GroupResult[] = [];
  const rest = new Map(entries);
  for (const entry of column?.values ?? []) {
    const row = rest.get(entry.value);
    rest.delete(entry.value);
    result.push({
      bucket: entry.value, label: entry.label,
      value: row ? row.value : aggregation === "count" || aggregation === "sum" ? 0 : null,
      rows: row?.rows ?? 0, filled: !row,
    });
  }
  for (const [bucket, row] of [...rest.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    result.push({
      bucket: bucket || "غير محدد", label: bucket ? enumLabel(column, bucket) : "غير محدد",
      value: row.value, rows: row.rows, filled: false,
    });
  }
  return result;
}

async function executeD1Metric(
  db: D1Like, definition: ReportDefinition, metric: ReportMetric, compiled: CompiledMetric, periods: ReportPeriods,
  sources: SourceState[], notes: string[],
): Promise<MetricResult> {
  const spec = sourceSpec(metric.source) as D1SourceSpec;
  const unit = metricUnit(metric);
  const base = {
    key: metric.key, label: metric.label, source: metric.source,
    source_label: `${spec.label} (${spec.table})`, unit,
  };
  const run = async (query: CompiledMetricQuery): Promise<AggregateRow[] | null> => {
    try {
      return (await db.prepare(query.sql).bind(...query.args).all<AggregateRow>()).results;
    } catch (error) {
      if (isMissingTable(error)) return null;
      throw error;
    }
  };
  const totalRows = await run(compiled.current);
  if (totalRows === null) {
    sourceState(sources, { id: spec.id, label: spec.label, status: "unavailable", detail: `الجدول ${spec.table} أو أحد أعمدته غير منشور` });
    return {
      ...base, available: false, reason: `${spec.label} (${spec.table}): الجدول أو العمود غير متاح`,
      total: null, prior_total: null, groups: null, notes: [],
    };
  }
  sourceState(sources, {
    id: spec.id, label: spec.label,
    status: (totalRows[0]?.row_count ?? 0) > 0 ? "used" : "empty",
    detail: `${totalRows[0]?.row_count ?? 0} صفوف في ${periods.current.label}`,
  });
  const total = totalFrom(totalRows[0]?.value, totalRows[0]?.row_count ?? 0, metric.aggregation);
  if ((totalRows[0]?.row_count ?? 0) === 0) notes.push(`${metric.label}: لا توجد صفوف في الفترة (ليست صفرًا مخترعًا).`);

  const priorRows = await run(compiled.prior);
  const priorTotal = priorRows === null ? null : totalFrom(priorRows[0]?.value, priorRows[0]?.row_count ?? 0, metric.aggregation);
  if (priorRows === null) notes.push(`${metric.label}: مقارنة الفترة السابقة ${MISSING_AR}.`);

  let groups: GroupResult[] | null = null;
  if (compiled.grouped) {
    const groupedRows = await run(compiled.grouped);
    if (groupedRows === null) {
      groups = null;
      notes.push(`${metric.label}: تفصيل المجموعات ${MISSING_AR}.`);
    } else {
      const groupColumn = definition.group_by && definition.group_by.source === metric.source ? definition.group_by.column : null;
      const column = groupColumn ? columnSpec(metric.source, groupColumn) : null;
      const entries = new Map<string, { value: number | null; rows: number }>();
      for (const row of groupedRows) {
        entries.set(String(row.bucket ?? ""), { value: totalFrom(row.value, row.row_count ?? 0, metric.aggregation), rows: row.row_count ?? 0 });
      }
      const ordered = fillGroupEntries(entries, column, metric.aggregation);
      groups = ordered;
      const groupSum = ordered.every(group => group.value !== null)
        ? ordered.reduce((sum, group) => sum + (group.value as number), 0) : null;
      if ((metric.aggregation === "sum" || metric.aggregation === "count") && groupSum !== null && total !== null
        && Math.abs(groupSum - total) > 0.5) {
        notes.push(`${metric.label}: مجموع المجموعات ${formatValue(groupSum, unit)} لا يساوي الإجمالي ${formatValue(total, unit)} — الفرق صفوف بلا تصنيف.`);
      }
    }
  }
  return { ...base, available: true, reason: null, total, prior_total: priorTotal, groups, notes: [] };
}

function passesFilters(row: Record<string, unknown>, metric: ReportMetric, spec: SourceSpec): boolean {
  for (const filter of metric.filters) {
    if (spec.id !== "upload" && !columnSpec(metric.source, filter.column)?.filterable) return false;
    const raw = row[filter.column];
    if (filter.op === "in") {
      const values = (Array.isArray(filter.value) ? filter.value : [filter.value]).map(String);
      if (!values.includes(String(raw ?? ""))) return false;
    } else if (filter.op === "eq") {
      if (String(raw ?? "") !== String(filter.value)) return false;
    } else if (filter.op === "neq") {
      if (String(raw ?? "") === String(filter.value)) return false;
    } else {
      const value = parseAmount(raw);
      const target = typeof filter.value === "number" ? filter.value : parseAmount(filter.value);
      if (value === null || target === null) return false;
      if (filter.op === "gte" && value < target) return false;
      if (filter.op === "lte" && value > target) return false;
    }
  }
  return true;
}

interface RowBucket { value: number | null; rows: number; missing: number }

function aggregateRowValues(values: Array<number | null>, aggregation: Aggregation): RowBucket {
  const rows = values.length;
  const known = values.filter((value): value is number => value !== null);
  const missing = rows - known.length;
  if (aggregation === "count") return { value: rows, rows, missing: 0 };
  if (!known.length) return { value: null, rows, missing };
  if (aggregation === "sum") return { value: missing ? null : known.reduce((sum, value) => sum + value, 0), rows, missing };
  if (aggregation === "avg") return { value: missing ? null : known.reduce((sum, value) => sum + value, 0) / known.length, rows, missing };
  if (aggregation === "min") return { value: Math.min(...known), rows, missing };
  return { value: Math.max(...known), rows, missing };
}

function readRowValue(row: Record<string, unknown>, column: string | null): number | null {
  if (column === null) return null;
  return parseAmount(row[column]);
}

function executeRowsMetric(
  definition: ReportDefinition, metric: ReportMetric, inputs: ReportInputs, periods: ReportPeriods, notes: string[],
): MetricResult {
  const spec = sourceSpec(metric.source);
  const unit = metricUnit(metric);
  const base = { key: metric.key, label: metric.label, source: metric.source, source_label: spec.label, unit };
  const input = metric.source === "invoices" ? inputs.invoices : metric.source === "upload" ? inputs.upload : undefined;
  if (!input) {
    return {
      ...base, available: false,
      reason: metric.source === "invoices"
        ? "فواتير الكشف: لا يوجد ملف فواتير في هذه الجلسة"
        : "الملف المرفوع: لا يوجد ملف في هذه الجلسة",
      total: null, prior_total: null, groups: null, notes: [],
    };
  }
  const inputColumns = "columns" in input && Array.isArray(input.columns) ? input.columns : [];
  const inputRows = Array.isArray(input.rows) ? input.rows : [];
  if (metric.source === "upload") {
    const needed = [metric.column, ...metric.filters.map(filter => String(filter.column)), definition.group_by?.source === "upload" ? definition.group_by.column : null]
      .filter((column): column is string => typeof column === "string");
    const absent = needed.find(column => !inputColumns.includes(column));
    if (absent) {
      return {
        ...base, available: false, reason: `الملف المرفوع: العمود «${absent}» غير موجود`,
        total: null, prior_total: null, groups: null, notes: [],
      };
    }
  }
  const dateColumn = metric.source === "invoices" ? "date" : definition.date_column;
  const inRange = (row: Record<string, unknown>, range: PeriodRange): boolean => {
    if (!dateColumn) return true;
    const date = parseDateValue(row[dateColumn]);
    return date !== null && date >= range.start && date <= range.end;
  };
  const read = (range: PeriodRange): { bucket: RowBucket; groups: Map<string, Array<number | null>>; excludedCurrency: number } => {
    const values: Array<number | null> = [];
    const groups = new Map<string, Array<number | null>>();
    let excludedCurrency = 0;
    for (const row of inputRows) {
      if (!isRecord(row) || !inRange(row, range)) continue;
      if (metric.source === "invoices") {
        const currency = normalizeCurrency(row.currency_code);
        if (currency && currency !== CURRENCY) { excludedCurrency++; continue; }
        const status = String(row.status ?? "").toLowerCase();
        if (["void", "draft", "cancelled", "canceled"].includes(status)) continue;
      }
      if (!passesFilters(row, metric, spec)) continue;
      const value = readRowValue(row, metric.column);
      values.push(value);
      if (definition.group_by && definition.group_by.source === metric.source) {
        const key = String(row[definition.group_by.column] ?? "غير محدد");
        groups.set(key, [...(groups.get(key) ?? []), value]);
      }
    }
    return { bucket: aggregateRowValues(values, metric.aggregation), groups, excludedCurrency };
  };
  const current = read(periods.current);
  const prior = read(periods.prior);
  if (current.excludedCurrency) notes.push(`${metric.label}: ${rowCountLabel(current.excludedCurrency)} بعملة غير EGP مستبعدة ولم تُحوّل.`);
  if (current.bucket.missing) notes.push(`${metric.label}: ${rowCountLabel(current.bucket.missing)} بلا قيمة — ${MISSING_AR} بدل رقم مخترع.`);
  let groups: GroupResult[] | null = null;
  if (definition.group_by && definition.group_by.source === metric.source) {
    const column = columnSpec(metric.source, definition.group_by.column);
    const entries = new Map<string, { value: number | null; rows: number }>();
    for (const [bucket, values] of current.groups) {
      const aggregate = aggregateRowValues(values, metric.aggregation);
      entries.set(bucket, { value: aggregate.value, rows: aggregate.rows });
    }
    groups = fillGroupEntries(entries, column, metric.aggregation);
  }
  return {
    ...base, available: true, reason: null,
    total: current.bucket.value, prior_total: prior.bucket.value, groups, notes: [],
  };
}

export async function executeReport(
  env: ReportRunEnv, tenant: string, definition: ReportDefinition, inputs: ReportInputs = {}, now: Date = new Date(),
): Promise<ReportExecution> {
  assertTenant(tenant);
  if (definition.tenant !== tenant) throw new Error("report_definition_tenant_mismatch");
  const validation = validateDefinition(definition);
  if (!validation.ok) throw new Error("invalid_report_definition: " + validation.errors.join("; "));
  const today = cairoToday(now);
  const periods = periodsFor(definition.period, today);
  const compiled = compileReport(definition, tenant, periods);
  const sources: SourceState[] = [];
  const notes: string[] = [];
  const metrics: MetricResult[] = [];
  for (let index = 0; index < definition.metrics.length; index++) {
    const metric = definition.metrics[index];
    if (sourceSpec(metric.source).kind === "d1") {
      const result = await executeD1Metric(env.DB, definition, metric, compiled.metrics[index], periods, sources, notes);
      notes.push(...result.notes);
      metrics.push(result);
    } else {
      const result = executeRowsMetric(definition, metric, inputs, periods, notes);
      notes.push(...result.notes);
      sourceState(sources, {
        id: metric.source, label: sourceSpec(metric.source).label,
        status: result.available ? "used" : "unavailable",
        detail: result.available ? "قراءة من الجلسة" : result.reason ?? MISSING_AR,
      });
      metrics.push(result);
    }
  }
  return { tenant, as_of: today, periods, metrics, sources, notes: [...new Set(notes)] };
}

// ---------------------------------------------------------------------------
// Rendering: deterministic MSA document, short Egyptian voice line
// ---------------------------------------------------------------------------
function rowCountLabel(count: number): string {
  const n = Math.abs(Math.trunc(count));
  if (n === 0) return "بدون صفوف";
  if (n === 1) return "صف واحد";
  if (n === 2) return "صفين";
  return `${n} ${n >= 3 && n <= 10 ? "صفوف" : "صف"}`;
}

function renderMetricLine(metric: MetricResult): string {
  if (!metric.available) return `${MISSING_AR} — ${metric.reason ?? "المصدر غير متاح"}`;
  const total = formatValue(metric.total, metric.unit);
  const delta = formatDelta(metric.total, metric.prior_total);
  const comparison = metric.prior_total === null
    ? `المقارنة: ${MISSING_AR}`
    : `مقابل ${formatValue(metric.prior_total, metric.unit)}${delta ? ` (${delta})` : ""}`;
  return `الإجمالي: ${total} · ${comparison}`;
}

export function renderReportDocument(definition: ReportDefinition, execution: ReportExecution): string {
  const { periods } = execution;
  // Level-2 heading on purpose: artifacts/sources.ts discovers stored reports by
  // their leading "## ", so the same document works in chat and in the portal.
  const lines: string[] = [
    `## ${definition.name}`,
    "",
    `الفترة: ${periods.current.label} · توقيت القاهرة (${periods.timezone})`,
    `المقارنة: ${periods.prior.label}`,
    `المنشأة: ${definition.tenant} · الحفظ: ${definition.cadence === "one-off" ? "مرة واحدة" : definition.cadence === "monthly" ? "شهري" : definition.cadence === "weekly" ? "أسبوعي" : "ربع سنوي"}`,
  ];
  const d1Sources = [...new Set(definition.metrics.filter(metric => sourceSpec(metric.source).kind === "d1").map(metric => metric.source))];
  for (const source of d1Sources) {
    const spec = sourceSpec(source) as D1SourceSpec;
    lines.push(`المصدر: ${spec.label} · ${spec.table} · مقيّد بـ ${spec.tenantColumn}`);
  }
  if (definition.metrics.some(metric => metric.source === "invoices")) lines.push("المصدر: فواتير الكشف (قراءة فقط)");
  if (definition.metrics.some(metric => metric.source === "upload")) lines.push("المصدر: ملف مرفوع (CSV/XLSX)");
  lines.push("");

  for (const metric of execution.metrics) {
    lines.push(`### ${metric.label}`);
    lines.push(renderMetricLine(metric));
    if (metric.groups) {
      for (const group of metric.groups) {
        const value = formatValue(group.value, metric.unit);
        const suffix = group.filled ? " · لا توجد حركة في الفترة" : ` · ${rowCountLabel(group.rows)}`;
        lines.push(`- ${group.label}: ${value}${suffix}`);
      }
    }
    lines.push("");
  }

  if (execution.sources.some(source => source.status === "unavailable")) {
    lines.push("### مصادر غير متاحة");
    for (const source of execution.sources.filter(entry => entry.status === "unavailable")) {
      lines.push(`- ${source.label}: ${MISSING_AR} — ${source.detail}`);
    }
    lines.push("");
  }
  if (definition.assumptions.length) {
    lines.push("### افتراضات التعريف");
    for (const assumption of definition.assumptions) lines.push(`- ${assumption}`);
    lines.push("");
  }
  if (execution.notes.length) {
    lines.push("### ملاحظات");
    for (const note of execution.notes) lines.push(`- ${note}`);
  }
  lines.push("", `تاريخ التشغيل: ${execution.as_of} (Africa/Cairo). الأرقام من المصادر المذكورة فقط، والناقص «${MISSING_AR}».`);
  return lines.join("\n").replace(/\n{3,}/gu, "\n\n").trim();
}

function voicePeriod(periods: ReportPeriods): string {
  const startDay = dayNumber(periods.current.start) as number;
  const date = new Date(startDay * DAY_MS);
  const month = AR_MONTHS[date.getUTCMonth()];
  if (periods.kind === "month") return `لشهر ${month}${periods.current.partial ? " لحد النهارده" : ""}`;
  if (periods.kind === "week") return `للأسبوع ده${periods.current.partial ? " لحد النهارده" : ""}`;
  if (periods.kind === "quarter") return `للربع ده${periods.current.partial ? " لحد النهارده" : ""}`;
  return `لآخر ${periods.current.days} يوم`;
}

export function reportVoiceSummary(definition: ReportDefinition, execution: ReportExecution): string {
  const available = execution.metrics.filter(metric => metric.available);
  const missing = execution.metrics.filter(metric => !metric.available);
  const head = available.slice(0, 2)
    .map(metric => `${metric.label} ${formatValue(metric.total, metric.unit)}`)
    .join("، ");
  const title = definition.name.startsWith("تقرير") ? definition.name : "تقرير " + definition.name;
  const parts = [
    `${title} ${voicePeriod(execution.periods)}: ${head || "مفيش أرقام متاحة"}.`,
  ];
  if (missing.length) parts.push(`و${missing.length} مقياس غير متاح: ${missing.map(metric => metric.label).join("، ")}.`);
  parts.push("التقرير اتحفظ كتعريف تقدر تشغله تاني في أي وقت.");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Definitions store: one tenant's own rows, saved and verified by re-read
// ---------------------------------------------------------------------------
export interface DefinitionReceipt { ok: boolean; available: boolean; id?: string; detail: string }

export interface DefinitionSummary {
  id: string;
  name: string;
  cadence: Cadence;
  period: PeriodKind | null;
  updated_at: number;
}

export async function loadReportDefinition(env: ReportRunEnv, tenant: string, id: string): Promise<ReportDefinition | null> {
  assertTenant(tenant);
  if (!DEFINITION_ID.test(String(id ?? ""))) return null;
  try {
    const row = await env.DB.prepare(`SELECT definition FROM ${DEFINITIONS_TABLE} WHERE id=? AND tenant_slug=?`)
      .bind(id, tenant).first<{ definition: string }>();
    if (!row) return null;
    const parsed = JSON.parse(row.definition) as ReportDefinition;
    return parsed && parsed.tenant === tenant ? parsed : null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

export async function listReportDefinitions(
  env: ReportRunEnv, tenant: string,
): Promise<{ available: boolean; definitions: DefinitionSummary[] }> {
  assertTenant(tenant);
  try {
    const rows = await env.DB.prepare(`SELECT id,name,definition,updated_at FROM ${DEFINITIONS_TABLE}
      WHERE tenant_slug=? ORDER BY updated_at DESC,id LIMIT 50`).bind(tenant).all<{ id: string; name: string; definition: string; updated_at: number }>();
    const definitions: DefinitionSummary[] = [];
    for (const row of rows.results) {
      try {
        const parsed = JSON.parse(row.definition) as ReportDefinition;
        definitions.push({ id: row.id, name: row.name, cadence: parsed.cadence, period: parsed.period?.kind ?? null, updated_at: row.updated_at });
      } catch { /* a malformed row is not listed as a usable report */ }
    }
    return { available: true, definitions };
  } catch (error) {
    if (isMissingTable(error)) return { available: false, definitions: [] };
    throw error;
  }
}

export async function saveReportDefinition(
  env: ReportRunEnv, tenant: string, definition: ReportDefinition,
): Promise<DefinitionReceipt> {
  assertTenant(tenant);
  if (!definition || definition.tenant !== tenant) {
    return { ok: false, available: true, detail: "تعريف التقرير لمنشأة أخرى: مرفوض." };
  }
  const validation = validateDefinition(definition);
  if (!validation.ok) return { ok: false, available: true, detail: "تعريف غير صالح: " + validation.errors.join("؛ ") };
  const existing = await loadReportDefinition(env, tenant, definition.id);
  const toSave: ReportDefinition = {
    ...definition,
    created_at: existing?.created_at ?? definition.created_at,
    updated_at: new Date().toISOString(),
  };
  const json = canonicalDefinition(toSave);
  try {
    await env.DB.prepare(`INSERT INTO ${DEFINITIONS_TABLE} (id,tenant_slug,name,definition,created_at,updated_at)
      VALUES (?,?,?,?,unixepoch(),unixepoch())
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, definition=excluded.definition, updated_at=unixepoch()
      WHERE ${DEFINITIONS_TABLE}.tenant_slug=excluded.tenant_slug`)
      .bind(definition.id, tenant, definition.name, json).run();
  } catch (error) {
    if (isMissingTable(error)) {
      return { ok: false, available: false, detail: "حفظ التقارير غير متاح: جدول report_definitions غير منشور (migration-047)." };
    }
    throw error;
  }
  const saved = await loadReportDefinition(env, tenant, definition.id);
  if (!saved || canonicalDefinition(saved) !== canonicalDefinition(toSave)) {
    return { ok: false, available: true, id: definition.id, detail: "الحفظ لم يتأكد بإعادة القراءة." };
  }
  return { ok: true, available: true, id: definition.id, detail: existing ? "التقرير المحفوظ اتحدّث." : "التقرير اتحفظ." };
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------
export interface ReportOutput {
  definition: ReportDefinition;
  execution: ReportExecution;
  document: string;
  voice_summary: string;
}

export async function runReportDefinition(
  env: ReportRunEnv, tenant: string, definition: ReportDefinition, inputs: ReportInputs = {}, now: Date = new Date(),
): Promise<ReportOutput> {
  const execution = await executeReport(env, tenant, definition, inputs, now);
  return {
    definition, execution,
    document: renderReportDocument(definition, execution),
    voice_summary: reportVoiceSummary(definition, execution),
  };
}

export async function runSavedReport(
  env: ReportRunEnv, tenant: string, id: string, inputs: ReportInputs = {}, now: Date = new Date(),
): Promise<ReportOutput | null> {
  const definition = await loadReportDefinition(env, tenant, id);
  return definition ? runReportDefinition(env, tenant, definition, inputs, now) : null;
}

export interface ReportBuilderResult extends Partial<ReportOutput> {
  ok: boolean;
  question?: string;
  saved: DefinitionReceipt | null;
}

/**
 * The whole skill: draft, run, render, save. The request may carry a pasted CSV
 * export after the instruction; its header becomes the upload's columns.
 */
export async function runReportBuilder(
  env: ReportRunEnv, tenant: string, request: string, inputs: ReportInputs = {}, now: Date = new Date(),
): Promise<ReportBuilderResult> {
  assertTenant(tenant);
  const split = splitUploadBrief(request);
  const upload = inputs.upload ?? split.upload ?? undefined;
  const draft = await draftReportRequest(split.request || request, { tenant, now, uploadColumns: upload?.columns });
  if (!draft.ok) return { ok: false, question: draft.question, saved: null };
  const output = await runReportDefinition(env, tenant, draft.definition, { ...inputs, upload }, now);
  const saved = await saveReportDefinition(env, tenant, draft.definition);
  return { ok: true, ...output, saved };
}
