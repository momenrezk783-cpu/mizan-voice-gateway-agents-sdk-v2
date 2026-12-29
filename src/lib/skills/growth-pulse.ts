// ============================================================================
// Growth pulse - five growth views from available sources, three ranked actions
// ============================================================================
// Intended path: src/lib/skills/growth-pulse.ts
//
// Flow:  revenue (a CSV export)
//        + ads CSV exports (Meta Ads, TikTok Ads - no live ad API in Mizan)
//        + reviews (Google Business Profile / Facebook export or pasted text)
//        + tenant records (opportunities, requests, customers, calls, messages)
//        -> five views: revenue, acquisition, conversion, retention, spend
//        -> exactly three ranked actions.
//
// Rules:
//   - Every D1 statement is scoped by tenant_slug. `client_queries` names the
//     same scope `tenant_id`; it is bound from the caller's tenant, never
//     taken from a row or a brief.
//   - A missing number is null and renders "غير متاح"; it is never zero, and
//     a partial subtotal is never presented as the total.
//   - Amounts are EGP with the ISO code. A non-EGP row is excluded and named,
//     never converted at an invented rate. Dates use Africa/Cairo.
//   - One ratio, one universe: ad return is never business revenue divided
//     by ad spend (shared/chain-seams.md, rule 1). Without attribution the
//     return is "غير متاح".
//   - No external write of any kind. This skill only reads and computes.
//   - Self-contained: no imports, so it can be dropped into the repo and
//     tested directly with `node --test`.

export const GROWTH_PULSE_SKILL_ID = "growth-pulse";
export const MISSING_AR = "غير متاح";
export const CAIRO_TIME_ZONE = "Africa/Cairo";
export const CURRENCY = "EGP";
export const DEFAULT_PERIOD_DAYS = 30;
export const STALLED_DEAL_DAYS = 14;
export const REVIEW_WINDOW_DAYS = 90;
export const MIN_REVIEWS_FOR_TREND = 5;
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;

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
interface D1Like { prepare(sql: string): D1Prepared }
export interface GrowthEnv { DB: D1Like }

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
// Formatting: absence stays absent, money keeps its currency, time is Cairo
// ---------------------------------------------------------------------------
const NUMBER_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const MONEY_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const DECIMAL_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

export function formatEgp(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? MONEY_FORMAT.format(value) + " " + CURRENCY : MISSING_AR;
}

export function formatCount(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? NUMBER_FORMAT.format(value) : MISSING_AR;
}

export function formatPercent(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? DECIMAL_FORMAT.format(value) + "%" : MISSING_AR;
}

export function formatRatio(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? DECIMAL_FORMAT.format(value) + "x" : MISSING_AR;
}

export function formatStars(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? DECIMAL_FORMAT.format(value) : MISSING_AR;
}

interface CountForms { one: string; two: string; few: string; many: string }

/** Arabic counted noun: 1 singular, 2 dual, 3-10 plural, 11+ singular again. */
function countLabel(count: number, forms: CountForms): string {
  const n = Math.abs(Math.trunc(count));
  if (n === 0) return "0 " + forms.many;
  if (n === 1) return forms.one;
  if (n === 2) return forms.two;
  return `${n} ${n >= 3 && n <= 10 ? forms.few : forms.many}`;
}

const OPP_FORMS: CountForms = { one: "فرصة واحدة", two: "فرصتين", few: "فرص", many: "فرصة" };
const REQUEST_FORMS: CountForms = { one: "طلب واحد", two: "طلبين", few: "طلبات", many: "طلب" };
const CUSTOMER_FORMS: CountForms = { one: "عميل واحد", two: "عميلين", few: "عملاء", many: "عميل" };
const REVIEW_FORMS: CountForms = { one: "تقييم واحد", two: "تقييمين", few: "تقييمات", many: "تقييم" };
const oppCount = (n: number) => countLabel(n, OPP_FORMS);
const requestCount = (n: number) => countLabel(n, REQUEST_FORMS);
const customerCount = (n: number) => countLabel(n, CUSTOMER_FORMS);
const reviewCount = (n: number) => countLabel(n, REVIEW_FORMS);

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
  // "1.200,50" (comma decimal) vs "1,200.50" and "1,200" (comma thousands).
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
function normalizeCurrency(value: string | null | undefined): string | null {
  const text = String(value ?? "").trim().toUpperCase();
  if (!text) return null;
  if (["EGP", "LE", "L.E", "E£", "ج.م", "جنيه", "جنيه مصري"].includes(text)) return "EGP";
  return text;
}

function countValue(raw: unknown): number | null {
  const parsed = parseAmount(raw);
  return parsed === null ? null : Math.max(0, Math.round(parsed));
}

// ---------------------------------------------------------------------------
// Cairo calendar days
// ---------------------------------------------------------------------------
function buildIsoDay(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}

/** Accepts YYYY-MM-DD, YYYY/MM/DD and D/M/YYYY (Egypt order when ambiguous). */
export function parseDateValue(raw: unknown): string | null {
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? cairoToday(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const value = normalizeDigits(raw).trim();
  if (!value) return null;
  let match = value.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/u);
  if (match) return buildIsoDay(Number(match[1]), Number(match[2]), Number(match[3]));
  match = value.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/u);
  if (match) {
    let day = Number(match[1]);
    let month = Number(match[2]);
    if (month > 12 && day <= 12) { const swap = day; day = month; month = swap; }
    return buildIsoDay(Number(match[3]), month, day);
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? cairoToday(new Date(parsed)) : null;
}

function dayNumber(iso: string | null): number | null {
  if (!iso || !ISO_DAY.test(iso)) return null;
  const parsed = Date.parse(iso + "T00:00:00Z");
  return Number.isFinite(parsed) ? Math.round(parsed / DAY_MS) : null;
}

function isoDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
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
  const instant = new Date(epochSeconds * 1000);
  const parts = cairoClock.formatToParts(instant);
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

function periodLabel(startDay: number, endDay: number, days: number): string {
  return `${isoDay(startDay)} → ${isoDay(endDay)} (${days} يومًا)`;
}

// ---------------------------------------------------------------------------
// CSV reading (Daftra / Meta / TikTok / review exports)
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

type ColumnMap = Record<string, number>;

function mapHeaders(header: string[], aliases: Record<string, readonly string[]>): ColumnMap {
  const columns: ColumnMap = {};
  header.forEach((value, index) => {
    const normalized = normalizeHeader(value);
    for (const [field, names] of Object.entries(aliases)) {
      if (columns[field] === undefined && names.includes(normalized)) columns[field] = index;
    }
  });
  return columns;
}

function cell(row: string[], columns: ColumnMap, field: string): string {
  const index = columns[field];
  return index === undefined ? "" : String(row[index] ?? "").trim();
}

function customerKey(name: string): string {
  return String(name ?? "")
    .normalize("NFKC")
    .replace(/[\u064B-\u0652\u0670\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------
export type ViewId = "revenue" | "acquisition" | "conversion" | "retention" | "spend";
export type ViewStatus = "good" | "warn" | "critical" | "unavailable";
export type MetricUnit = "egp" | "count" | "percent" | "ratio" | "stars" | "minutes" | "days";

export const VIEW_ORDER: readonly ViewId[] = ["revenue", "acquisition", "conversion", "retention", "spend"];

export const VIEW_LABELS: Record<ViewId, string> = {
  revenue: "الإيرادات",
  acquisition: "الاكتساب",
  conversion: "التحويل",
  retention: "الاحتفاظ",
  spend: "الإنفاق الإعلاني",
};

export const STATUS_LABELS: Record<ViewStatus, string> = {
  good: "جيد",
  warn: "تحت المراقبة",
  critical: "خطر",
  unavailable: MISSING_AR,
};

export interface Metric {
  key: string;
  label: string;
  /** null means the source did not say. It is never coerced to 0. */
  value: number | null;
  unit: MetricUnit;
  display: string;
  comparison: string | null;
  status: ViewStatus;
  source: string;
  period: string;
}

export interface UnavailableSource {
  source: string;
  reason: string;
  period: string;
}

export interface GrowthView {
  id: ViewId;
  label: string;
  status: ViewStatus;
  status_label: string;
  source: string;
  period: string;
  headline: string;
  metrics: Metric[];
  unavailable: UnavailableSource[];
  notes: string[];
}

export interface GrowthAction {
  rank: 1 | 2 | 3;
  key: string;
  title: string;
  why: string;
  worth: string;
  /** The same action, one line, in Egyptian Arabic for the voice reply. */
  say: string;
  source: string;
  period: string;
}

export interface SourceState {
  id: string;
  label: string;
  status: "used" | "unavailable" | "empty";
  detail: string;
}

export interface GrowthPulse {
  run_id: string;
  tenant: string;
  as_of: string;
  period: { start: string; end: string; days: number; label: string };
  prior: { start: string; end: string; label: string };
  /** Egyptian Arabic, for the spoken reply. */
  headline: string;
  /** Egyptian Arabic, one spoken paragraph. */
  voice_summary: string;
  views: GrowthView[];
  actions: GrowthAction[];
  sources: SourceState[];
  notes: string[];
}

export type RevenueInput =
  | { kind: "csv"; text: string };

export type AdPlatform = "meta" | "tiktok" | "ads";

export interface AdExport {
  /** "auto" reads the platform from the columns. */
  platform?: AdPlatform | "auto";
  text: string;
  /** Named by the owner; used when the export carries no dates. */
  label?: string;
  /** True when this export is the comparison period. */
  prior?: boolean;
}

export interface ReviewExport {
  platform?: "google" | "facebook" | "auto";
  text: string;
}

export interface MessagingReadout {
  provider: "whatsapp" | "instagram";
  sent: number | null;
  delivered: number | null;
  read: number | null;
  replies: number | null;
  median_response_minutes: number | null;
  period?: string;
}

export interface GrowthPulseInput {
  period_days?: number;
  revenue?: RevenueInput | null;
  ads?: AdExport[];
  reviews?: ReviewExport[];
  messaging?: MessagingReadout[];
  /** Owner's own target, e.g. win rate. Thresholds otherwise stay the SMB defaults. */
  targets?: { win_rate?: number };
}

// ---------------------------------------------------------------------------
// Revenue: one source per pulse, never summed across sources
// ---------------------------------------------------------------------------
interface RevenueRow {
  date: string | null;
  amount: number | null;
  currency: string | null;
  customer: string | null;
  channel: string | null;
  status: string | null;
}

interface RevenueAggregate {
  rows: number;
  total: number | null;
  known: number;
  missing: number;
  by_channel: Array<{ channel: string; total: number | null; known: number; missing: number }>;
  customers: number;
  repeat_customers: number;
}

interface RevenueFacts {
  available: boolean;
  source: string;
  period: string;
  current: RevenueAggregate;
  prior: RevenueAggregate;
  prior_available: boolean;
  excluded_currency: string[];
  excluded_currency_rows: number;
  excluded_status_rows: number;
  notes: string[];
}

const REVENUE_ALIASES: Record<string, readonly string[]> = {
  date: ["date", "invoice date", "issue date", "issued date", "created", "created at", "التاريخ", "تاريخ الفاتورة", "تاريخ الاصدار", "تاريخ الإصدار"],
  amount: ["amount", "total", "invoice total", "grand total", "net", "value", "المبلغ", "الإجمالي", "القيمة", "قيمة الفاتورة"],
  balance: ["balance", "balance due", "amount due", "outstanding", "الرصيد", "المستحق", "المبلغ المتبقي"],
  currency: ["currency", "currency code", "العملة", "رمز العملة"],
  customer: ["customer", "customer name", "client", "client name", "account", "account name", "العميل", "اسم العميل", "الجهة"],
  channel: ["channel", "source", "platform", "campaign source", "sales channel", "القناة", "المصدر", "المنصة"],
  status: ["status", "invoice status", "الحالة", "حالة الفاتورة"],
};

const CLOSED_STATUSES = new Set(["void", "draft", "cancelled", "canceled", "ملغاة", "مسودة"]);

function isClosedStatus(status: string | null): boolean {
  if (!status) return false;
  const value = status.trim().toLowerCase().replace(/[\s-]+/gu, "_");
  return CLOSED_STATUSES.has(value);
}

function aggregateRevenue(rows: RevenueRow[]): RevenueAggregate {
  const channels = new Map<string, { total: number; missing: number }>();
  const customers = new Set<string>();
  const customerInvoices = new Map<string, number>();
  let total = 0;
  let known = 0;
  let missing = 0;
  for (const row of rows) {
    if (row.amount === null) { missing++; }
    else { total += row.amount; known += row.amount; }
    if (row.channel) {
      const entry = channels.get(row.channel) ?? { total: 0, missing: 0 };
      if (row.amount === null) entry.missing++;
      else entry.total += row.amount;
      channels.set(row.channel, entry);
    }
    if (row.customer) {
      const key = customerKey(row.customer);
      customers.add(key);
      customerInvoices.set(key, (customerInvoices.get(key) ?? 0) + 1);
    }
  }
  return {
    rows: rows.length,
    total: missing ? null : total,
    known,
    missing,
    by_channel: [...channels.entries()].map(([channel, entry]) => ({
      channel, total: entry.missing ? null : entry.total, known: entry.total, missing: entry.missing,
    })),
    customers: customers.size,
    repeat_customers: [...customerInvoices.values()].filter(count => count >= 2).length,
  };
}

function emptyAggregate(): RevenueAggregate {
  return { rows: 0, total: null, known: 0, missing: 0, by_channel: [], customers: 0, repeat_customers: 0 };
}

function readRevenueCsv(text: string): { rows: RevenueRow[]; notes: string[]; excluded_status: number } {
  const notes: string[] = [];
  const csv = parseCsvRows(text);
  if (csv.length < 2) return { rows: [], notes: ["ملف CSV فارغ أو بلا صفوف بيانات."], excluded_status: 0 };
  const columns = mapHeaders(csv[0], REVENUE_ALIASES);
  if (columns.date === undefined) notes.push("لا يوجد عمود تاريخ: كل الصفوف بلا تاريخ ولا يمكن نسبتها لفترة.");
  if (columns.amount === undefined) {
    notes.push(columns.balance !== undefined
      ? "الملف فيه رصيد مستحق فقط: الرصيد مش إيراد، فالمبالغ «غير متاح»."
      : "لا يوجد عمود مبلغ: كل المبالغ «غير متاح».");
  }
  const rows: RevenueRow[] = [];
  let excludedStatus = 0;
  let noCurrency = 0;
  for (let index = 1; index < csv.length; index++) {
    const row = csv[index];
    const status = cell(row, columns, "status") || null;
    if (isClosedStatus(status)) { excludedStatus++; continue; }
    const date = columns.date === undefined ? null : parseDateValue(cell(row, columns, "date"));
    const currency = normalizeCurrency(cell(row, columns, "currency"));
    if (!currency) noCurrency++;
    rows.push({
      date,
      amount: columns.amount === undefined ? null : parseAmount(cell(row, columns, "amount")),
      currency,
      customer: cell(row, columns, "customer") || null,
      channel: cell(row, columns, "channel") || null,
      status,
    });
  }
  if (noCurrency) notes.push(`${noCurrency} صفوف بلا عملة: اُفترض EGP (عملة المنشأة).`);
  return { rows, notes, excluded_status: excludedStatus };
}

async function readRevenue(
  input: RevenueInput | null | undefined, startDay: number, endDay: number, priorStartDay: number, priorEndDay: number, period: string,
): Promise<RevenueFacts> {
  const notes: string[] = [];
  let read: { rows: RevenueRow[]; notes: string[]; excluded_status: number };
  let source = MISSING_AR;
  let available = false;
  if (input?.kind === "csv") {
    source = "ملف CSV";
    available = true;
    read = readRevenueCsv(String(input.text ?? ""));
  } else {
    return {
      available: false, source: MISSING_AR, period,
      current: emptyAggregate(), prior: emptyAggregate(), prior_available: false,
      excluded_currency: [], excluded_currency_rows: 0, excluded_status_rows: 0,
      notes: ["مفيش مصدر إيراد في الجلسة: ارفع كشف CSV."],
    };
  }
  notes.push(...read.notes);
  const inRange = (row: RevenueRow, from: number, to: number): boolean => {
    const day = dayNumber(row.date);
    return day !== null && day >= from && day <= to;
  };
  const currencies = new Set<string>();
  let excludedCurrencyRows = 0;
  const kept: RevenueRow[] = [];
  for (const row of read.rows) {
    const currency = row.currency ?? CURRENCY;
    if (currency !== CURRENCY) {
      currencies.add(currency);
      excludedCurrencyRows++;
      continue;
    }
    kept.push(row);
  }
  if (excludedCurrencyRows) notes.push(`${excludedCurrencyRows} صفوف بعملة غير EGP (${[...currencies].join("، ")}): مستبعدة ولم تُحوّل بسعر مخترع.`);
  const undated = kept.filter(row => row.date === null).length;
  if (undated) notes.push(`${undated} صفوف بلا تاريخ: مستبعدة من حساب الفترة.`);
  const currentRows = kept.filter(row => inRange(row, startDay, endDay));
  const priorRows = kept.filter(row => inRange(row, priorStartDay, priorEndDay));
  const current = aggregateRevenue(currentRows);
  const prior = aggregateRevenue(priorRows);
  if (!current.rows) notes.push("مفيش صفوف إيراد بتاريخ داخل الفترة في المصدر.");
  if (current.missing) notes.push(`${current.missing} فواتير بلا مبلغ: إجمالي الفترة «${MISSING_AR}» والمجموع المعروف منفصل.`);
  return {
    available, source, period, current, prior, prior_available: prior.rows > 0,
    excluded_currency: [...currencies], excluded_currency_rows: excludedCurrencyRows,
    excluded_status_rows: read.excluded_status, notes: [...new Set(notes)],
  };
}

// ---------------------------------------------------------------------------
// Ads: CSV exports only (Mizan has no live Meta or TikTok ad API)
// ---------------------------------------------------------------------------
const AD_ALIASES: Record<string, readonly string[]> = {
  campaign: ["campaign name", "campaign", "ad set name", "ad name", "الحملة", "اسم الحملة"],
  spend: ["amount spent", "spend", "cost", "total cost", "الإنفاق", "التكلفة", "المصروف"],
  impressions: ["impressions", "الظهور", "مرات الظهور"],
  clicks: ["clicks", "link clicks", "clicks all", "clicks destination", "النقرات", "نقرات الرابط"],
  results: ["results", "conversions", "purchases", "leads", "النتائج", "التحويلات", "النتائج المحققة"],
  result_type: ["result indicator", "result type", "results type", "نوع النتيجة"],
  currency: ["currency", "currency code", "العملة", "رمز العملة"],
  start: ["reporting starts", "date", "day", "start date", "تاريخ البداية", "التاريخ"],
  end: ["reporting ends", "end date", "تاريخ النهاية"],
  conversion_value: ["purchase conversion value", "purchases conversion value", "conversion value", "revenue", "قيمة التحويل", "قيمة المشتريات"],
};

interface AdRow {
  platform: AdPlatform;
  spend: number | null;
  currency: string;
  impressions: number | null;
  clicks: number | null;
  results: number | null;
  result_type: string | null;
  conversion_value: number | null;
  start: string | null;
  end: string | null;
}

interface AdPlatformSummary {
  platform: AdPlatform;
  label: string;
  rows: number;
  period: string;
  currencies: string[];
  excluded_rows: number;
  spend: number | null;
  spend_known: number;
  missing_spend: number;
  impressions: number | null;
  clicks: number | null;
  results: number | null;
  result_type: string | null;
  result_types: string[];
  cost_per_result: number | null;
  ctr: number | null;
  conversion_value: number | null;
  roas: number | null;
  notes: string[];
}

const PLATFORM_LABELS: Record<AdPlatform, string> = {
  meta: "Meta Ads",
  tiktok: "TikTok Ads",
  ads: "تصدير إعلانات",
};

const PROVIDER_LABELS: Record<string, string> = {
  whatsapp: "واتساب", instagram: "إنستجرام", messenger: "ماسنجر", telegram: "تيليجرام",
};

function headerCurrency(header: string): string | null {
  const match = /\(([A-Za-z]{3})\)/u.exec(header);
  return match ? match[1].toUpperCase() : null;
}

function sniffAdPlatform(header: string[]): AdPlatform {
  const normalized = header.map(normalizeHeader);
  if (normalized.some(name => name.startsWith("amount spent")) || normalized.includes("result indicator")) return "meta";
  if (normalized.some(name => name === "cost" || name.startsWith("cost ")) || normalized.some(name => name.includes("skan"))) return "tiktok";
  return "ads";
}

function readAdExport(entry: AdExport): { rows: AdRow[]; notes: string[] } {
  const notes: string[] = [];
  const csv = parseCsvRows(entry.text);
  if (csv.length < 2) return { rows: [], notes: ["ملف الإعلانات فارغ أو بلا صفوف."] };
  const header = csv[0];
  const columns = mapHeaders(header, AD_ALIASES);
  const platform: AdPlatform = entry.platform && entry.platform !== "auto" ? entry.platform : sniffAdPlatform(header);
  // "Amount spent (EGP)" normalizes to "amount spent egp"; map it by prefix.
  const spendIndex = columns.spend ?? header.findIndex(value => /^(?:amount spent|cost|spend)(?:\s*\([A-Za-z]{3}\))?$/iu.test(value.trim()));
  if (spendIndex >= 0) columns.spend = spendIndex;
  const spendHeader = spendIndex >= 0 ? header[spendIndex] : "";
  const spendCurrency = headerCurrency(spendHeader);
  if (columns.spend === undefined) notes.push("لا يوجد عمود إنفاق: الإنفاق «غير متاح».");
  const rows: AdRow[] = [];
  for (let index = 1; index < csv.length; index++) {
    const row = csv[index];
    rows.push({
      platform,
      spend: columns.spend === undefined ? null : parseAmount(cell(row, columns, "spend")),
      currency: normalizeCurrency(cell(row, columns, "currency") || spendCurrency) ?? "",
      impressions: columns.impressions === undefined ? null : countValue(cell(row, columns, "impressions")),
      clicks: columns.clicks === undefined ? null : countValue(cell(row, columns, "clicks")),
      results: columns.results === undefined ? null : countValue(cell(row, columns, "results")),
      result_type: cell(row, columns, "result_type") || null,
      conversion_value: columns.conversion_value === undefined ? null : parseAmount(cell(row, columns, "conversion_value")),
      start: columns.start === undefined ? null : parseDateValue(cell(row, columns, "start")),
      end: columns.end === undefined ? null : parseDateValue(cell(row, columns, "end")),
    });
  }
  if (!rows.some(row => row.currency)) notes.push("لا توجد عملة في التصدير: اُفترض EGP.");
  return { rows, notes };
}

function summarizeAds(platform: AdPlatform, rows: AdRow[], notes: string[]): AdPlatformSummary {
  const currencies = [...new Set(rows.map(row => row.currency || CURRENCY))];
  const egpRows = rows.filter(row => (row.currency || CURRENCY) === CURRENCY);
  const excluded = rows.length - egpRows.length;
  if (excluded) notes.push(`${excluded} صفوف بعملة غير EGP (${currencies.filter(c => c !== CURRENCY).join("، ")}): مستبعدة ولم تُحوّل.`);
  let spendKnown = 0;
  let missingSpend = 0;
  let impressions: number | null = 0;
  let clicks: number | null = 0;
  let conversionValue: number | null = 0;
  const resultTypes = new Set<string>();
  let results: number | null = 0;
  for (const row of egpRows) {
    if (row.spend === null) missingSpend++;
    else spendKnown += row.spend;
    if (row.impressions === null) impressions = null;
    else if (impressions !== null) impressions += row.impressions;
    if (row.clicks === null) clicks = null;
    else if (clicks !== null) clicks += row.clicks;
    if (row.conversion_value === null) conversionValue = null;
    else if (conversionValue !== null) conversionValue += row.conversion_value;
    if (row.results !== null) {
      resultTypes.add(row.result_type ?? "غير محدد");
      results = results === null ? null : results + row.results;
    }
  }
  const spend = egpRows.length && !missingSpend ? spendKnown : null;
  if (!egpRows.length) results = null;
  if (egpRows.length && missingSpend) notes.push(`${missingSpend} صفوف إعلانات بلا إنفاق: الإجمالي «${MISSING_AR}».`);
  const types = [...resultTypes];
  if (types.length > 1) {
    notes.push("أنواع نتائج مختلفة في نفس التصدير: لا تُجمع النتائج ولا تُحسب تكلفة النتيجة.");
    results = null;
  } else if (egpRows.some(row => row.results === null)) {
    results = null;
  }
  const dates = egpRows.flatMap(row => [row.start, row.end]).filter((value): value is string => !!value).sort();
  const period = dates.length ? `${dates[0]} → ${dates[dates.length - 1]}` : "الفترة كما في التصدير";
  return {
    platform,
    label: PLATFORM_LABELS[platform],
    rows: rows.length,
    period,
    currencies,
    excluded_rows: excluded,
    spend,
    spend_known: spendKnown,
    missing_spend: missingSpend,
    impressions: impressions === 0 && !egpRows.length ? null : impressions,
    clicks: clicks === 0 && !egpRows.length ? null : clicks,
    results,
    result_type: types.length === 1 ? types[0] : null,
    result_types: types,
    cost_per_result: spend !== null && results !== null && results > 0 ? spend / results : null,
    ctr: clicks !== null && impressions !== null && impressions > 0 ? (clicks / impressions) * 100 : null,
    conversion_value: conversionValue,
    // The platform's own attribution only. Never the business's revenue.
    roas: conversionValue !== null && spend !== null && spend > 0 ? conversionValue / spend : null,
    notes: [...new Set(notes)],
  };
}

// ---------------------------------------------------------------------------
// Reviews: Google Business Profile and Facebook, owner export or pasted text
// ---------------------------------------------------------------------------
const REVIEW_ALIASES: Record<string, readonly string[]> = {
  rating: ["rating", "stars", "score", "star rating", "التقييم", "النجوم"],
  date: ["date", "created", "created at", "created time", "time", "update time", "التاريخ", "وقت الإنشاء"],
  platform: ["platform", "source", "network", "المنصة", "المصدر"],
  text: ["text", "review", "comment", "review text", "review_text", "النص", "التعليق"],
};

interface ReviewRow { platform: string; rating: number | null; date: string | null }

interface ReviewSummary {
  platform: string;
  label: string;
  available: boolean;
  count: number;
  average: number | null;
  prior_average: number | null;
  trend: number | null;
  low: number;
  missing_ratings: number;
  period: string;
  notes: string[];
}

const REVIEW_LABELS: Record<string, string> = {
  google: "Google Business Profile",
  facebook: "Facebook",
  reviews: "تقييمات",
};

function reviewPlatform(declared: string | undefined, rowValue: string | null): string {
  const value = (declared && declared !== "auto" ? declared : rowValue ?? "reviews").toLowerCase();
  if (/google|جوجل/u.test(value)) return "google";
  if (/facebook|فيسبوك|meta/u.test(value)) return "facebook";
  return value.slice(0, 40) || "reviews";
}

function readReviewRows(text: string, declared: string | undefined): { rows: ReviewRow[]; notes: string[] } {
  const trimmed = String(text ?? "").trim();
  const notes: string[] = [];
  if (!trimmed) return { rows: [], notes: ["لا يوجد نص تقييمات."] };
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return { rows: [], notes: ["JSON غير صالح؛ حوّل التصدير إلى CSV فيه rating و date."] }; }
    const list = Array.isArray(parsed) ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { reviews?: unknown }).reviews)
        ? (parsed as { reviews: unknown[] }).reviews
        : null;
    if (!list) return { rows: [], notes: ["صيغة JSON غير معروفة؛ المطلوب مصفوفة تقييمات أو كائن فيه reviews."] };
    const rows: ReviewRow[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const rating = parseAmount(record.starRating ?? record.rating);
      const date = parseDateValue(record.createTime ?? record.updateTime ?? record.date);
      const platform = reviewPlatform(declared, typeof record.platform === "string" ? record.platform : typeof record.source === "string" ? record.source : null);
      rows.push({ platform, rating: rating !== null && rating >= 1 && rating <= 5 ? rating : null, date });
    }
    return { rows, notes };
  }
  const csv = parseCsvRows(trimmed);
  if (csv.length < 2) return { rows: [], notes: ["نص التقييمات غير مفهوم؛ المطلوب CSV أو JSON."] };
  const columns = mapHeaders(csv[0], REVIEW_ALIASES);
  if (columns.rating === undefined) notes.push("لا يوجد عمود تقييم: المتوسط «غير متاح».");
  if (columns.date === undefined) notes.push("لا يوجد عمود تاريخ: التقييمات بلا تاريخ لا تدخل نافذة 90 يومًا.");
  const rows: ReviewRow[] = [];
  for (let index = 1; index < csv.length; index++) {
    const row = csv[index];
    const rating = columns.rating === undefined ? null : parseAmount(cell(row, columns, "rating"));
    rows.push({
      platform: reviewPlatform(declared, cell(row, columns, "platform") || null),
      rating: rating !== null && rating >= 1 && rating <= 5 ? rating : null,
      date: columns.date === undefined ? null : parseDateValue(cell(row, columns, "date")),
    });
  }
  return { rows, notes };
}

function summarizeReviews(rows: ReviewRow[], today: number): ReviewSummary[] {
  const platforms = new Map<string, ReviewRow[]>();
  for (const row of rows) platforms.set(row.platform, [...(platforms.get(row.platform) ?? []), row]);
  return [...platforms.entries()].map(([platform, list]) => {
    const notes: string[] = [];
    const future = list.filter(row => {
      const day = dayNumber(row.date);
      return day !== null && day > today;
    }).length;
    const dated = list.filter(row => {
      const day = dayNumber(row.date);
      return day !== null && day <= today;
    });
    const undated = list.length - dated.length - future;
    if (undated) notes.push(`${undated} تقييمات بلا تاريخ صالح: مستبعدة من نافذة 90 يومًا.`);
    if (future) notes.push(`${future} تقييمات بتاريخ مستقبلي (بيانات تالفة): مستبعدة.`);
    const window = dated.filter(row => {
      const day = dayNumber(row.date) as number;
      return day > today - REVIEW_WINDOW_DAYS;
    });
    const priorWindow = dated.filter(row => {
      const day = dayNumber(row.date) as number;
      return day <= today - REVIEW_WINDOW_DAYS && day > today - 2 * REVIEW_WINDOW_DAYS;
    });
    const rated = window.filter(row => row.rating !== null);
    const priorRated = priorWindow.filter(row => row.rating !== null);
    const average = rated.length ? rated.reduce((sum, row) => sum + (row.rating as number), 0) / rated.length : null;
    const priorAverage = priorRated.length ? priorRated.reduce((sum, row) => sum + (row.rating as number), 0) / priorRated.length : null;
    const trend = average !== null && priorAverage !== null && rated.length >= MIN_REVIEWS_FOR_TREND && priorRated.length >= MIN_REVIEWS_FOR_TREND
      ? average - priorAverage : null;
    return {
      platform,
      label: REVIEW_LABELS[platform] ?? platform,
      available: true,
      count: window.length,
      average,
      prior_average: priorAverage,
      trend,
      low: window.filter(row => row.rating !== null && (row.rating as number) <= 2).length,
      missing_ratings: window.length - rated.length,
      period: `آخر ${REVIEW_WINDOW_DAYS} يومًا حتى ${isoDay(today)}`,
      notes,
    };
  });
}

// ---------------------------------------------------------------------------
// Tenant records: guarded, tenant-scoped reads
// ---------------------------------------------------------------------------
interface OpportunityFacts {
  available: boolean;
  created_current: number | null;
  created_prior: number | null;
  by_source: Array<{ source: string; count: number }>;
  won: number | null;
  lost: number | null;
  resolved_available: boolean;
  stages_available: boolean;
  stalled_available: boolean;
  won_value_known: number;
  won_missing_value: number;
  lost_value_known: number;
  prior_won: number | null;
  prior_lost: number | null;
  stages: Array<{ stage: string; count: number; value_known: number; missing: number }>;
  open_count: number | null;
  open_value_known: number;
  open_missing: number;
  stalled_count: number | null;
  stalled_value_known: number;
  stalled_missing: number;
  linked_requests: number | null;
}

interface RequestFacts { available: boolean; current: number | null; prior: number | null; open: number | null }
interface CustomerFacts { available: boolean; active: number | null; returning: number | null; prior_active: number | null; prior_returning: number | null }
interface CallFacts { available: boolean; calls: number | null; bookings: number | null; handoffs: number | null }
interface MessagingFacts { available: boolean; providers: Array<{ provider: string; messages: number; threads: number; accepted: number }> }
interface TaskFacts { available: boolean; open: number | null; overdue: number | null }

interface PulseFacts {
  tenant: string;
  today: string;
  todayDay: number;
  period: string;
  priorPeriod: string;
  snapshotPeriod: string;
  days: number;
  startSec: number;
  endSec: number;
  priorStartSec: number;
  priorEndSec: number;
  revenue: RevenueFacts;
  ads: AdPlatformSummary[];
  adsPrior: Map<AdPlatform, AdPlatformSummary>;
  reviews: ReviewSummary[];
  opp: OpportunityFacts | null;
  requests: RequestFacts | null;
  customers: CustomerFacts | null;
  calls: CallFacts | null;
  messaging: MessagingFacts | null;
  messaging_readouts: MessagingReadout[];
  tasks: TaskFacts | null;
  sources: SourceState[];
}

async function readOpportunities(db: D1Like, slug: string, from: number, to: number, priorFrom: number, priorTo: number, staleBefore: number): Promise<OpportunityFacts | null> {
  const createdRows = await readRows<{ source_kind: string; n: number }>(db,
    `SELECT source_kind, COUNT(*) AS n FROM business_opportunities
     WHERE tenant_slug=? AND created_at>=? AND created_at<? GROUP BY source_kind ORDER BY n DESC, source_kind`,
    slug, from, to);
  if (createdRows === null) return null;
  const priorRows = await readRows<{ n: number }>(db,
    "SELECT COUNT(*) AS n FROM business_opportunities WHERE tenant_slug=? AND created_at>=? AND created_at<?",
    slug, priorFrom, priorTo);
  const resolved = await readRows<{ status: string; n: number; valued: number; v: number }>(db,
    `SELECT status, COUNT(*) AS n, COUNT(value_egp) AS valued, COALESCE(SUM(value_egp),0) AS v
     FROM business_opportunities WHERE tenant_slug=? AND status IN ('closed_won','closed_lost')
     AND updated_at>=? AND updated_at<? GROUP BY status`, slug, from, to);
  const resolvedPrior = await readRows<{ status: string; n: number }>(db,
    `SELECT status, COUNT(*) AS n FROM business_opportunities WHERE tenant_slug=?
     AND status IN ('closed_won','closed_lost') AND updated_at>=? AND updated_at<? GROUP BY status`,
    slug, priorFrom, priorTo);
  const stages = await readRows<{ stage: string; n: number; valued: number; v: number }>(db,
    `SELECT stage, COUNT(*) AS n, COUNT(value_egp) AS valued, COALESCE(SUM(value_egp),0) AS v
     FROM business_opportunities WHERE tenant_slug=? AND status='open' GROUP BY stage`, slug);
  const stalled = await readRows<{ n: number; valued: number; v: number }>(db,
    `SELECT COUNT(*) AS n, COUNT(value_egp) AS valued, COALESCE(SUM(value_egp),0) AS v
     FROM business_opportunities WHERE tenant_slug=? AND status='open' AND updated_at<?`, slug, staleBefore);
  const linked = await readRows<{ n: number }>(db,
    `SELECT COUNT(*) AS n FROM business_opportunities WHERE tenant_slug=?
     AND source_kind='request' AND source_id IS NOT NULL AND created_at>=? AND created_at<?`, slug, from, to);
  if (resolved === null && stages === null && stalled === null) return null;
  const wonRow = resolved?.find(row => row.status === "closed_won");
  const lostRow = resolved?.find(row => row.status === "closed_lost");
  const priorWon = resolvedPrior?.find(row => row.status === "closed_won");
  const priorLost = resolvedPrior?.find(row => row.status === "closed_lost");
  const openValued = stages?.reduce((sum, row) => sum + row.valued, 0) ?? 0;
  const openCount = stages?.reduce((sum, row) => sum + row.n, 0) ?? null;
  return {
    available: true,
    created_current: createdRows.reduce((sum, row) => sum + row.n, 0),
    created_prior: priorRows ? priorRows[0]?.n ?? 0 : null,
    by_source: createdRows.map(row => ({ source: row.source_kind, count: row.n })),
    won: resolved ? (wonRow?.n ?? 0) : null,
    lost: resolved ? (lostRow?.n ?? 0) : null,
    resolved_available: resolved !== null,
    stages_available: stages !== null,
    stalled_available: stalled !== null,
    won_value_known: wonRow?.v ?? 0,
    won_missing_value: wonRow ? wonRow.n - wonRow.valued : 0,
    lost_value_known: lostRow?.v ?? 0,
    prior_won: resolvedPrior ? (priorWon?.n ?? 0) : null,
    prior_lost: resolvedPrior ? (priorLost?.n ?? 0) : null,
    stages: stages ? stages.map(row => ({ stage: row.stage, count: row.n, value_known: row.v, missing: row.n - row.valued })) : [],
    open_count: openCount,
    open_value_known: stages?.reduce((sum, row) => sum + row.v, 0) ?? 0,
    open_missing: openCount !== null ? openCount - openValued : 0,
    stalled_count: stalled ? stalled[0]?.n ?? 0 : null,
    stalled_value_known: stalled?.[0]?.v ?? 0,
    stalled_missing: stalled ? (stalled[0]?.n ?? 0) - (stalled[0]?.valued ?? 0) : 0,
    linked_requests: linked ? linked[0]?.n ?? 0 : null,
  };
}

// ---------------------------------------------------------------------------
// View builders
// ---------------------------------------------------------------------------
const STATUS_RANK: Record<ViewStatus, number> = { unavailable: 0, good: 0, warn: 1, critical: 2 };

function combineStatus(statuses: ViewStatus[]): ViewStatus {
  const real = statuses.filter(status => status !== "unavailable");
  if (!real.length) return "unavailable";
  return real.reduce((worst, status) => STATUS_RANK[status] > STATUS_RANK[worst] ? status : worst, "good");
}

function displayValue(value: number | null, unit: MetricUnit): string {
  if (value === null || !Number.isFinite(value)) return MISSING_AR;
  switch (unit) {
    case "egp": return formatEgp(value);
    case "percent": return formatPercent(value);
    case "ratio": return formatRatio(value);
    case "stars": return formatStars(value);
    case "minutes": return DECIMAL_FORMAT.format(value) + " دقيقة";
    case "days": return DECIMAL_FORMAT.format(value) + " يوم";
    default: return formatCount(value);
  }
}

function metric(input: {
  key: string; label: string; value: number | null; unit: MetricUnit;
  comparison?: string | null; status?: ViewStatus; source: string; period: string;
}): Metric {
  return {
    key: input.key,
    label: input.label,
    value: input.value,
    unit: input.unit,
    display: displayValue(input.value, input.unit),
    comparison: input.comparison ?? null,
    status: input.status ?? (input.value === null ? "unavailable" : "good"),
    source: input.source,
    period: input.period,
  };
}

function deltaPercent(current: number | null, prior: number | null): number | null {
  if (current === null || prior === null || prior === 0) return null;
  return ((current - prior) / Math.abs(prior)) * 100;
}

function deltaStatus(delta: number | null, warnAt = -10): ViewStatus {
  if (delta === null) return "warn";
  if (delta >= 0) return "good";
  return delta >= warnAt ? "warn" : "critical";
}

function winRateOf(opp: OpportunityFacts): number | null {
  if (opp.won === null || opp.lost === null || opp.won + opp.lost === 0) return null;
  return (opp.won / (opp.won + opp.lost)) * 100;
}

function priorWinRateOf(opp: OpportunityFacts): number | null {
  if (opp.prior_won === null || opp.prior_lost === null || opp.prior_won + opp.prior_lost === 0) return null;
  return (opp.prior_won / (opp.prior_won + opp.prior_lost)) * 100;
}

const STAGE_ORDER = ["new", "qualified", "quotation", "negotiation"] as const;
const STAGE_LABELS: Record<string, string> = {
  new: "جديد", qualified: "مؤهل", quotation: "عرض سعر", negotiation: "تفاوض",
  won: "مكسوب", lost: "خسارة", on_hold: "معلّق",
};
const SOURCE_LABELS: Record<string, string> = {
  request: "طلب", quote: "عرض سعر", manual: "يدوي", chat: "محادثة", call: "مكالمة",
};

interface StageDrop { from: string; to: string; entered: number; reached: number; pct: number }

function stageDrops(stages: OpportunityFacts["stages"]): StageDrop[] {
  const counts = new Map(stages.map(row => [row.stage, row.count]));
  const drops: StageDrop[] = [];
  for (let index = 0; index < STAGE_ORDER.length - 1; index++) {
    const from = STAGE_ORDER[index];
    const to = STAGE_ORDER[index + 1];
    const entered = counts.get(from) ?? 0;
    const reached = counts.get(to) ?? 0;
    if (entered <= 0) continue;
    drops.push({ from, to, entered, reached, pct: Math.round((1 - Math.min(reached, entered) / entered) * 1000) / 10 });
  }
  return drops;
}

function biggestDrop(stages: OpportunityFacts["stages"]): StageDrop | null {
  return stageDrops(stages).sort((a, b) => b.pct - a.pct)[0] ?? null;
}

function reviewAverage(reviews: ReviewSummary[]): number | null {
  const rated = reviews.filter(review => review.average !== null);
  if (!rated.length) return null;
  const count = rated.reduce((sum, review) => sum + review.count, 0);
  if (!count) return null;
  return rated.reduce((sum, review) => sum + (review.average as number) * review.count, 0) / count;
}

function reviewStatus(average: number | null, trend: number | null): ViewStatus {
  if (average === null) return "unavailable";
  if (average < 3.8 || (trend !== null && trend <= -0.3)) return "critical";
  if (average < 4.3 || (trend !== null && trend < 0)) return "warn";
  return "good";
}

function roasStatus(roas: number | null): ViewStatus {
  if (roas === null) return "unavailable";
  if (roas >= 3) return "good";
  return roas >= 1.5 ? "warn" : "critical";
}

function costTrendStatus(trend: number | null): ViewStatus {
  if (trend === null) return "unavailable";
  if (trend <= 0) return "good";
  return trend <= 25 ? "warn" : "critical";
}

function returningShare(customers: CustomerFacts | null, prior = false): number | null {
  if (!customers?.available) return null;
  const active = prior ? customers.prior_active : customers.active;
  const returning = prior ? customers.prior_returning : customers.returning;
  if (active === null || returning === null || active === 0) return null;
  return (returning / active) * 100;
}

// ---------------------------------------------------------------------------
// The five views
// ---------------------------------------------------------------------------
function revenueView(f: PulseFacts): GrowthView {
  const revenue = f.revenue;
  const source = revenue.available ? revenue.source : MISSING_AR;
  const metrics: Metric[] = [];
  const notes = [...revenue.notes];
  const unavailable: UnavailableSource[] = [];
  if (!revenue.available) {
    unavailable.push({ source: "كشف إيراد CSV", reason: "لا يوجد مصدر إيراد متصل ولا ملف مرفوع", period: f.period });
  }
  if (revenue.available && revenue.excluded_currency_rows) {
    notes.push(`عملات مستبعدة: ${revenue.excluded_currency.join("، ")} — لم تُحوّل.`);
  }
  if (revenue.available && revenue.excluded_status_rows) notes.push(`${revenue.excluded_status_rows} فواتير ملغاة أو مسودة: مستبعدة.`);

  const current = revenue.current;
  const prior = revenue.prior;
  const delta = deltaPercent(current.total, prior.total);
  metrics.push(metric({
    key: "revenue_total", label: "إيراد الفترة", value: current.total, unit: "egp",
    comparison: prior.total !== null
      ? `مقابل ${formatEgp(prior.total)} في الفترة السابقة${delta !== null ? ` (${formatPercent(delta)})` : ""}`
      : "مقارنة الفترة السابقة: " + MISSING_AR,
    status: revenue.available ? deltaStatus(delta, -10) : "unavailable",
    source, period: f.period,
  }));
  if (current.missing) {
    metrics.push(metric({
      key: "revenue_known_subtotal", label: "المجموع المعروف فقط (ليس الإجمالي)", value: current.known, unit: "egp",
      comparison: `${current.missing} فواتير بلا مبلغ`, source, period: f.period,
    }));
  }
  if (delta !== null) {
    metrics.push(metric({
      key: "revenue_delta_pct", label: "تغيّر الإيراد عن الفترة السابقة", value: delta, unit: "percent",
      status: deltaStatus(delta, -10), source, period: f.period,
    }));
  }

  const channels = current.by_channel.filter(channel => channel.total !== null || channel.missing > 0);
  let topChannel: { channel: string; share: number; total: number | null } | null = null;
  if (channels.length && current.known > 0) {
    const ranked = channels
      .map(channel => ({ ...channel, share: (channel.known / current.known) * 100 }))
      .sort((a, b) => b.share - a.share);
    topChannel = { channel: ranked[0].channel, share: ranked[0].share, total: ranked[0].total };
    notes.push("القنوات: " + ranked.map(channel => `${channel.channel} ${channel.total !== null ? formatEgp(channel.total) : MISSING_AR}`).join(" · "));
    metrics.push(metric({
      key: "channel_concentration", label: `حصّة أكبر قناة (${topChannel.channel})`, value: topChannel.share, unit: "percent",
      comparison: "من الإيراد المعروف في الفترة", status: topChannel.share > 80 ? "critical" : topChannel.share > 60 ? "warn" : "good",
      source, period: f.period,
    }));
  } else {
    unavailable.push({ source: "تصنيف القنوات", reason: "ملف الإيراد ليس فيه عمود قناة", period: f.period });
  }

  const opp = f.opp;
  metrics.push(metric({
    key: "won_pipeline_value", label: "قيمة الفرص المكتسبة (تقديري — ليست إيرادًا محققًا)",
    value: opp?.available ? (opp.won_missing_value ? null : opp.won_value_known) : null, unit: "egp",
    comparison: opp?.available
      ? (opp.won_missing_value ? `${oppCount(opp.won_missing_value)} مكسوبة بلا قيمة مسجلة` : `مكسوبة: ${formatCount(opp.won)}`)
      : "سجل الفرص غير متاح",
    status: opp?.available && !opp.won_missing_value ? "good" : "unavailable",
    source: "Mizan D1 · business_opportunities", period: f.period,
  }));
  if (opp?.available && opp.won_missing_value) {
    metrics.push(metric({
      key: "won_pipeline_known", label: "المعروف من قيمة الفرص المكتسبة", value: opp.won_value_known, unit: "egp",
      source: "Mizan D1 · business_opportunities", period: f.period,
    }));
  }

  const status = !revenue.available || !current.rows ? "unavailable" : combineStatus([
    deltaStatus(delta, -10),
    topChannel ? (topChannel.share > 80 ? "critical" : topChannel.share > 60 ? "warn" : "good") : "unavailable",
  ]);
  const headline = !revenue.available
    ? "الإيرادات غير متاحة: لا يوجد كشف CSV في هذه الجلسة."
    : !current.rows
      ? `مفيش فواتير إيراد بتاريخ داخل الفترة من ${source}.`
      : current.total === null
        ? `إيراد الفترة غير متاح كمبلغ واحد: ${current.missing} فواتير بلا مبلغ (المعروف ${formatEgp(current.known)}).`
        : prior.total === null
          ? `إيراد الفترة ${formatEgp(current.total)} من ${source}؛ لا توجد فترة سابقة للمقارنة.`
          : `إيراد الفترة ${formatEgp(current.total)} من ${source}، ${delta !== null ? formatPercent(delta) : MISSING_AR} عن الفترة السابقة (${formatEgp(prior.total)}).`;
  return {
    id: "revenue", label: VIEW_LABELS.revenue, status, status_label: STATUS_LABELS[status],
    source, period: f.period, headline, metrics, unavailable, notes: [...new Set(notes)],
  };
}

function acquisitionView(f: PulseFacts): GrowthView {
  const metrics: Metric[] = [];
  const notes: string[] = [];
  const unavailable: UnavailableSource[] = [];
  const opp = f.opp;
  const source = opp?.available ? "Mizan D1 · business_opportunities" : MISSING_AR;

  if (opp?.available) {
    const delta = deltaPercent(opp.created_current, opp.created_prior);
    metrics.push(metric({
      key: "new_opportunities", label: "فرص جديدة في الفترة", value: opp.created_current, unit: "count",
      comparison: opp.created_prior !== null
        ? `مقابل ${formatCount(opp.created_prior)} في الفترة السابقة${delta !== null ? ` (${formatPercent(delta)})` : ""}`
        : MISSING_AR,
      status: delta === null ? (opp.created_prior === 0 && (opp.created_current ?? 0) > 0 ? "good" : "warn") : deltaStatus(delta, -20),
      source, period: f.period,
    }));
    const top = opp.by_source[0];
    metrics.push(metric({
      key: "top_source", label: `أكبر مصدر فرص${top ? ` (${SOURCE_LABELS[top.source] ?? top.source})` : ""}`, value: top?.count ?? null, unit: "count",
      comparison: opp.by_source.length ? opp.by_source.map(row => `${SOURCE_LABELS[row.source] ?? row.source} ${row.count}`).join(" · ") : MISSING_AR,
      source, period: f.period,
    }));
  } else {
    unavailable.push({ source: "سجل الفرص (business_opportunities)", reason: "الجدول غير متاح: طبقة الأعمال تحتاج migration 025", period: f.period });
    metrics.push(metric({ key: "new_opportunities", label: "فرص جديدة في الفترة", value: null, unit: "count", source, period: f.period }));
  }

  const requests = f.requests;
  if (requests?.available) {
    const delta = deltaPercent(requests.current, requests.prior);
    metrics.push(metric({
      key: "inbound_requests", label: "طلبات عملاء واردة في الفترة", value: requests.current, unit: "count",
      comparison: requests.prior !== null ? `مقابل ${formatCount(requests.prior)} في الفترة السابقة${delta !== null ? ` (${formatPercent(delta)})` : ""}` : MISSING_AR,
      status: delta === null ? "warn" : deltaStatus(delta, -20),
      source: "Mizan D1 · client_queries", period: f.period,
    }));
  } else {
    unavailable.push({ source: "صندوق طلبات العملاء (client_queries)", reason: "الجدول غير متاح", period: f.period });
  }

  if (f.calls?.available) {
    metrics.push(metric({
      key: "calls", label: "مكالمات في الفترة", value: f.calls.calls, unit: "count",
      comparison: `${formatCount(f.calls.bookings)} حجز مؤكد · ${formatCount(f.calls.handoffs)} تحويل لبشري`,
      source: "Mizan D1 · call_sessions", period: f.period,
    }));
  } else {
    unavailable.push({ source: "سجل المكالمات (call_sessions)", reason: "الجدول غير متاح", period: f.period });
  }

  if (f.messaging?.available && f.messaging.providers.length) {
    for (const provider of f.messaging.providers) {
      metrics.push(metric({
        key: `inbound_${provider.provider}`, label: `رسائل واردة · ${PROVIDER_LABELS[provider.provider] ?? provider.provider}`, value: provider.messages, unit: "count",
        comparison: `${provider.threads} محادثة · ${provider.accepted} رد بإيصال`,
        source: `Mizan D1 · customer_messages (${provider.provider})`, period: f.period,
      }));
    }
  } else if (!f.messaging_readouts.length) {
    unavailable.push({ source: "رسائل واتساب / إنستجرام", reason: "لا توجد قناة رسائل متصلة في هذه الجلسة", period: f.period });
  }
  for (const readout of f.messaging_readouts) {
    metrics.push(metric({
      key: `outbound_${readout.provider}`, label: `رسائل مرسلة · ${PROVIDER_LABELS[readout.provider] ?? readout.provider}`, value: readout.sent, unit: "count",
      comparison: `${formatCount(readout.replies)} رد · ${formatCount(readout.read)} مقروءة`,
      source: "تقرير القناة (قدّمه المالك)", period: readout.period ?? f.period,
    }));
  }

  metrics.push(metric({
    key: "customer_acquisition_cost", label: "تكلفة اكتساب العميل", value: null, unit: "egp",
    comparison: "لا يوجد إسناد يربط إنفاق الإعلانات بالعملاء الجدد — المصدران مختلفان ولا يُخلطان.",
    source: "Meta Ads / TikTok Ads + Mizan D1", period: f.period,
  }));

  const readoutSent = f.messaging_readouts.length && f.messaging_readouts.every(readout => readout.sent !== null)
    ? f.messaging_readouts.reduce((sum, readout) => sum + (readout.sent as number), 0) : null;
  const availableBits = [
    f.calls?.available ? `${formatCount(f.calls.calls)} مكالمة` : null,
    f.messaging?.available && f.messaging.providers.length
      ? `${formatCount(f.messaging.providers.reduce((sum, provider) => sum + provider.messages, 0))} رسالة واردة` : null,
    readoutSent !== null ? `${formatCount(readoutSent)} رسالة مرسلة` : null,
  ].filter((bit): bit is string => bit !== null);
  const status = opp?.available
    ? combineStatus([deltaStatus(deltaPercent(opp.created_current, opp.created_prior), -20)])
    : requests?.available || availableBits.length ? "warn" : "unavailable";
  const headline = opp?.available
    ? `${oppCount(opp.created_current ?? 0)} جديدة في الفترة${opp.created_prior !== null ? ` مقابل ${formatCount(opp.created_prior)} قبلها` : ""}${opp.by_source.length ? `، أكبر مصدر ${SOURCE_LABELS[opp.by_source[0].source] ?? opp.by_source[0].source}` : ""}.`
    : requests?.available
      ? `${formatCount(requests.current)} طلب عميل وارد؛ سجل الفرص غير متاح فمصادر الفرص مش معروفة.`
      : availableBits.length
        ? `سجل الفرص والطلبات غير متاح؛ المتاح في الفترة: ${availableBits.join("، ")}.`
        : "الاكتساب غير متاح: لا سجل فرص ولا طلبات ولا مكالمات ولا رسائل في هذه الجلسة.";
  return {
    id: "acquisition", label: VIEW_LABELS.acquisition, status, status_label: STATUS_LABELS[status],
    source: opp?.available ? source
      : requests?.available ? "Mizan D1 · client_queries"
        : availableBits.length ? "Mizan D1 · مكالمات ورسائل" : MISSING_AR,
    period: f.period, headline, metrics, unavailable, notes,
  };
}

function conversionView(f: PulseFacts): GrowthView {
  const metrics: Metric[] = [];
  const notes: string[] = [];
  const unavailable: UnavailableSource[] = [];
  const opp = f.opp;
  const source = opp?.available ? "Mizan D1 · business_opportunities" : MISSING_AR;
  const rate = opp ? winRateOf(opp) : null;
  const priorRate = opp ? priorWinRateOf(opp) : null;
  const drop = opp ? biggestDrop(opp.stages) : null;

  if (opp?.available) {
    if (!opp.resolved_available) unavailable.push({ source: "الفرص المحسومة", reason: "قراءة الحالات المغلقة غير متاحة", period: f.period });
    if (!opp.stages_available) unavailable.push({ source: "مراحل الفرص", reason: "قراءة المراحل المفتوحة غير متاحة", period: f.snapshotPeriod });
    if (!opp.stalled_available) unavailable.push({ source: "الفرص الواقفة", reason: "قراءة آخر تحديث غير متاحة", period: f.snapshotPeriod });
    metrics.push(metric({
      key: "win_rate", label: "نسبة الفوز", value: rate, unit: "percent",
      comparison: priorRate !== null ? `مقابل ${formatPercent(priorRate)} في الفترة السابقة` : "نسبة 20% خط استرشادي — راجع المالك، تختلف بحسب النشاط",
      status: rate === null ? "unavailable" : rate >= 20 ? "good" : rate >= 10 ? "warn" : "critical",
      source, period: f.period,
    }));
    metrics.push(metric({
      key: "won_deals", label: "فرص مكسوبة في الفترة", value: opp.won, unit: "count",
      comparison: `${formatCount(opp.lost)} خسارة في نفس الفترة`, status: "good", source, period: f.period,
    }));
    metrics.push(metric({
      key: "won_value_egp", label: "قيمة الفرص المكسوبة", value: opp.resolved_available && !opp.won_missing_value ? opp.won_value_known : null, unit: "egp",
      comparison: opp.won_missing_value ? `${opp.won_missing_value} فرص بلا قيمة مسجلة` : null,
      source, period: f.period,
    }));
    metrics.push(metric({
      key: "lost_deals", label: "فرص خسرها في الفترة", value: opp.lost, unit: "count",
      comparison: opp.lost_value_known ? `${formatEgp(opp.lost_value_known)} قيمة مسجلة للخسائر` : null,
      status: "warn", source, period: f.period,
    }));
    metrics.push(metric({
      key: "biggest_stage_drop", label: drop ? `أكبر تسريب: من «${STAGE_LABELS[drop.from] ?? drop.from}» إلى «${STAGE_LABELS[drop.to] ?? drop.to}»` : "أكبر تسريب في المسار",
      value: drop?.pct ?? null, unit: "percent",
      comparison: drop ? `${drop.reached} وصلوا من ${drop.entered} دخلوا المرحلة السابقة` : "لا توجد مراحل مفتوحة كافية",
      status: drop === null ? "unavailable" : drop.pct > 70 ? "critical" : drop.pct >= 50 ? "warn" : "good",
      source, period: f.snapshotPeriod,
    }));
    if (opp.open_count !== null) {
      metrics.push(metric({
        key: "open_pipeline_value", label: "قيمة الفرص المفتوحة", value: opp.open_missing ? null : opp.open_value_known, unit: "egp",
        comparison: opp.open_missing ? `${oppCount(opp.open_missing)} بلا قيمة مسجلة` : `${oppCount(opp.open_count)} مفتوحة`,
        source, period: f.snapshotPeriod,
      }));
      if (opp.open_missing) {
        metrics.push(metric({
          key: "open_pipeline_known", label: "المعروف فقط من قيمة الفرص المفتوحة", value: opp.open_value_known, unit: "egp",
          source, period: f.snapshotPeriod,
        }));
      }
    }
    if (opp.stalled_count !== null) {
      metrics.push(metric({
        key: "stalled_deals", label: `فرص واقفة من غير تحديث ${STALLED_DEAL_DAYS} يوم`, value: opp.stalled_count, unit: "count",
        comparison: opp.stalled_missing ? `${oppCount(opp.stalled_missing)} بلا قيمة مسجلة` : `${formatEgp(opp.stalled_value_known)} قيمة مسجلة`,
        status: opp.stalled_count ? "warn" : "good", source, period: f.snapshotPeriod,
      }));
    }
    if (opp.linked_requests !== null) {
      metrics.push(metric({
        key: "linked_requests", label: "طلبات مرتبطة بفرصة", value: opp.linked_requests, unit: "count",
        comparison: opp.linked_requests ? "الربط موجود لهذه الفرص" : "مفيش ربط بين الطلبات والفرص: تحويل الطلب إلى صفقة «غير متاح»",
        status: opp.linked_requests ? "good" : "warn", source, period: f.period,
      }));
    }
    notes.push("نسبة الفوز من سجل الفرص فقط. التسريب محسوب من لقطة المراحل الحالية، وليس من نفس دفعة الفرص.");
  } else {
    unavailable.push({ source: "سجل الفرص (business_opportunities)", reason: "الجدول غير متاح: طبقة الأعمال تحتاج migration 025", period: f.period });
    metrics.push(metric({ key: "win_rate", label: "نسبة الفوز", value: null, unit: "percent", source, period: f.period }));
    metrics.push(metric({ key: "biggest_stage_drop", label: "أكبر تسريب في المسار", value: null, unit: "percent", source, period: f.period }));
  }

  let bookingStatus: ViewStatus = "unavailable";
  if (f.calls?.available && f.calls.calls) {
    const bookingRate = f.calls.bookings !== null ? (f.calls.bookings / f.calls.calls) * 100 : null;
    bookingStatus = bookingRate === null ? "unavailable" : bookingRate >= 20 ? "good" : bookingRate >= 10 ? "warn" : "critical";
    metrics.push(metric({
      key: "booking_rate", label: "حجوزات من المكالمات", value: bookingRate, unit: "percent",
      comparison: `${formatCount(f.calls.bookings)} حجز من ${formatCount(f.calls.calls)} مكالمة`,
      status: bookingStatus, source: "Mizan D1 · call_sessions", period: f.period,
    }));
    notes.push("الحجوزات من سجل المكالمات منفصلة عن نسبة فوز الفرص؛ لا تُدمج النسبتان.");
  }

  const status = combineStatus([
    rate === null ? "unavailable" : rate >= 20 ? "good" : rate >= 10 ? "warn" : "critical",
    drop === null ? "unavailable" : drop.pct > 70 ? "critical" : drop.pct >= 50 ? "warn" : "good",
    bookingStatus,
  ]);
  const headline = drop && drop.pct > 70
    ? `أكبر خسارة في المسار عند «${STAGE_LABELS[drop.to] ?? drop.to}»: ${formatPercent(drop.pct)} من ${drop.entered} فرصة ما وصلوش للي بعدها.`
    : rate !== null
      ? `نسبة الفوز ${formatPercent(rate)} (${formatCount(opp?.won ?? null)} كسب مقابل ${formatCount(opp?.lost ?? null)} خسارة)${drop ? `، وأكبر تسريب ${formatPercent(drop.pct)} عند «${STAGE_LABELS[drop.to] ?? drop.to}»` : ""}.`
      : f.calls?.available && f.calls.calls
        ? `مفيش سجل فرص؛ من المكالمات: ${formatCount(f.calls.bookings)} حجز من ${formatCount(f.calls.calls)} مكالمة.`
        : "التحويل غير متاح: لا توجد فرص محسومة ولا سجل مراحل ولا مكالمات في هذه الجلسة.";
  return {
    id: "conversion", label: VIEW_LABELS.conversion, status, status_label: STATUS_LABELS[status],
    source, period: f.period, headline, metrics, unavailable, notes,
  };
}

function retentionView(f: PulseFacts): GrowthView {
  const metrics: Metric[] = [];
  const notes: string[] = [];
  const unavailable: UnavailableSource[] = [];
  const customers = f.customers;
  const share = returningShare(customers);
  const priorShare = returningShare(customers, true);
  if (customers?.available) {
    metrics.push(metric({
      key: "active_customers", label: "عملاء نشطون في الفترة", value: customers.active, unit: "count",
      comparison: `عائدون: ${formatCount(customers.returning)}`, source: "Mizan D1 · business_customers", period: f.period,
    }));
    metrics.push(metric({
      key: "returning_share", label: "نسبة العملاء العائدين", value: share, unit: "percent",
      comparison: priorShare !== null ? `مقابل ${formatPercent(priorShare)} في الفترة السابقة` : "مقارنة الفترة السابقة: غير متاح",
      status: share === null ? "unavailable" : priorShare !== null && share < priorShare * 0.9 ? "critical" : priorShare !== null && share < priorShare ? "warn" : "good",
      source: "Mizan D1 · business_customers", period: f.period,
    }));
  } else {
    unavailable.push({ source: "سجل عملاء المنشأة (business_customers)", reason: "الجدول غير متاح: طبقة الأعمال تحتاج migration 025", period: f.period });
    metrics.push(metric({ key: "returning_share", label: "نسبة العملاء العائدين", value: null, unit: "percent", source: MISSING_AR, period: f.period }));
  }

  const revenue = f.revenue.current;
  if (f.revenue.available && revenue.customers > 0) {
    const repeatShare = (revenue.repeat_customers / revenue.customers) * 100;
    metrics.push(metric({
      key: "repeat_in_period", label: "عملاء أكتر من فاتورة واحدة في الفترة", value: repeatShare, unit: "percent",
      comparison: `${revenue.repeat_customers} من ${customerCount(revenue.customers)}`,
      status: repeatShare >= 30 ? "good" : repeatShare >= 10 ? "warn" : "critical",
      source: f.revenue.source, period: f.period,
    }));
    notes.push("تكرار خلال الفترة مش احتفاظ حقيقي: ده عملاء ظهروا في أكتر من فاتورة في نفس الفترة.");
  } else {
    unavailable.push({ source: "تكرار العملاء من الإيراد", reason: "لا يوجد عمود عميل أو لا يوجد مصدر إيراد", period: f.period });
  }

  if (f.reviews.length) {
    for (const review of f.reviews) {
      metrics.push(metric({
        key: `review_${review.platform}`, label: `متوسط التقييم · ${review.label}`, value: review.average, unit: "stars",
        comparison: review.trend !== null
          ? `مقابل ${formatStars(review.prior_average)} في الـ${REVIEW_WINDOW_DAYS} يومًا السابقة (${review.trend > 0 ? "+" : ""}${formatStars(review.trend)})`
          : `${reviewCount(review.count)} في النافذة${review.trend === null ? " — المقارنة تحتاج 5 تقييمات على الأقل في النافذتين" : ""}`,
        status: reviewStatus(review.average, review.trend),
        source: `${review.label} (تصدير المالك)`, period: review.period,
      }));
      if (review.trend !== null) {
        metrics.push(metric({
          key: `review_trend_${review.platform}`, label: `تغيّر التقييم · ${review.label}`, value: review.trend, unit: "stars",
          comparison: `${review.low} تقييمات بمجموع نجمتين أو أقل`, status: reviewStatus(review.average, review.trend),
          source: `${review.label} (تصدير المالك)`, period: review.period,
        }));
      }
    }
  }
  for (const [platform, label, reason] of [
    ["google", "Google Business Profile", "لا يوجد تصدير تقييمات في هذه الجلسة (يُصدّر من Takeout أو نص ملصوق)"],
    ["facebook", "Facebook", "لا يوجد تصدير تقييمات في هذه الجلسة (واجهة التوصيات مهجورة من v22.0)"],
  ] as const) {
    if (!f.reviews.some(review => review.platform === platform)) {
      unavailable.push({ source: label, reason, period: f.period });
    }
  }

  if (f.messaging?.available && f.messaging.providers.length) {
    const messages = f.messaging.providers.reduce((sum, provider) => sum + provider.messages, 0);
    const accepted = f.messaging.providers.reduce((sum, provider) => sum + provider.accepted, 0);
    metrics.push(metric({
      key: "accepted_replies", label: "ردود مقبولة بإيصال", value: accepted, unit: "count",
      comparison: `الواردة في الفترة: ${formatCount(messages)}`, source: "Mizan D1 · customer_messages", period: f.period,
    }));
  }
  if (!f.messaging_readouts.length) {
    metrics.push(metric({
      key: "response_time", label: "زمن أول رد على الرسائل", value: null, unit: "minutes",
      comparison: "وقت الاستجابة مش مسجّل في قاعدة البيانات",
      source: "Mizan D1 · customer_messages", period: f.period,
    }));
  } else {
    for (const readout of f.messaging_readouts) {
      const responseStatus: ViewStatus = readout.median_response_minutes === null ? "unavailable"
        : readout.median_response_minutes <= 60 ? "good"
          : readout.median_response_minutes <= 1440 ? "warn" : "critical";
      metrics.push(metric({
        key: `response_time_${readout.provider}`, label: `زمن أول رد · ${PROVIDER_LABELS[readout.provider] ?? readout.provider}`,
        value: readout.median_response_minutes, unit: "minutes",
        comparison: `${formatCount(readout.replies)} رد من ${formatCount(readout.sent)} رسالة مرسلة · ${formatCount(readout.read)} مقروءة`,
        status: responseStatus, source: "تقرير القناة (قدّمه المالك)", period: readout.period ?? f.period,
      }));
    }
  }

  const reviewAvg = reviewAverage(f.reviews);
  const reviewTrend = f.reviews.map(review => review.trend).find((trend): trend is number => trend !== null) ?? null;
  const status = combineStatus([
    customers?.available ? (share !== null ? (priorShare !== null && share < priorShare * 0.9 ? "critical" : share < (priorShare ?? share) ? "warn" : "good") : "warn") : "unavailable",
    reviewStatus(reviewAvg, reviewTrend),
  ]);
  const retentionBits = [
    f.reviews.length ? "تقييمات" : null,
    f.messaging?.available && f.messaging.providers.length ? "رسائل واردة" : null,
    f.messaging_readouts.length ? "تقرير القناة" : null,
  ].filter((bit): bit is string => bit !== null);
  const headline = customers?.available && share !== null
    ? `العائدون ${formatPercent(share)} من النشطين (${customerCount(customers.active ?? 0)})${priorShare !== null ? `، وكانوا ${formatPercent(priorShare)} قبلها` : ""}${reviewAvg !== null ? ` · متوسط التقييم ${formatStars(reviewAvg)}` : ""}.`
    : reviewAvg !== null
      ? `متوسط التقييم عبر المنصات ${formatStars(reviewAvg)}؛ سجل العملاء غير متاح فلا يمكن قياس العودة.`
      : retentionBits.length
        ? `سجل العملاء غير متاح؛ المتاح: ${retentionBits.join("، ")}.`
        : "الاحتفاظ غير متاح: لا سجل عملاء ولا تقييمات ولا رسائل في هذه الجلسة.";
  return {
    id: "retention", label: VIEW_LABELS.retention, status, status_label: STATUS_LABELS[status],
    source: customers?.available ? "Mizan D1 · business_customers" : f.reviews.length ? "تقييمات العملاء" : MISSING_AR,
    period: f.period, headline, metrics, unavailable, notes,
  };
}

function spendView(f: PulseFacts): GrowthView {
  const metrics: Metric[] = [];
  const notes: string[] = [];
  const unavailable: UnavailableSource[] = [];
  const present = new Set(f.ads.map(summary => summary.platform));

  for (const summary of f.ads) {
    const platform = summary.platform;
    const prior = f.adsPrior.get(platform);
    const costTrend = summary.cost_per_result !== null && prior?.cost_per_result != null
      ? ((summary.cost_per_result - prior.cost_per_result) / prior.cost_per_result) * 100 : null;
    metrics.push(metric({
      key: `${platform}_spend`, label: `إنفاق ${summary.label}`, value: summary.spend, unit: "egp",
      comparison: summary.missing_spend ? `${summary.missing_spend} صفوف بلا إنفاق` : `${formatCount(summary.rows)} صفوف · ${summary.currencies.join("، ")}`,
      status: summary.spend === null ? "unavailable" : "good",
      source: `${summary.label} (تصدير CSV)`, period: summary.period,
    }));
    metrics.push(metric({
      key: `${platform}_results`, label: `نتائج ${summary.label}`, value: summary.results, unit: "count",
      comparison: summary.result_types.length > 1
        ? `أنواع مختلفة: ${summary.result_types.join(" · ")} — لا تُجمع`
        : summary.result_type ? `نوع النتيجة: ${summary.result_type}` : null,
      source: `${summary.label} (تصدير CSV)`, period: summary.period,
    }));
    metrics.push(metric({
      key: `${platform}_cost_per_result`, label: `تكلفة النتيجة · ${summary.label}`, value: summary.cost_per_result, unit: "egp",
      comparison: costTrend !== null
        ? `مقابل ${formatEgp(prior?.cost_per_result ?? null)} (${formatPercent(costTrend)})`
        : "مقارنة الفترة السابقة: " + MISSING_AR,
      status: costTrend !== null ? costTrendStatus(costTrend) : summary.cost_per_result !== null ? "warn" : "unavailable",
      source: `${summary.label} (تصدير CSV)`, period: summary.period,
    }));
    metrics.push(metric({
      key: `${platform}_roas`, label: `عائد الإنفاق بإسناد المنصة · ${summary.label}`, value: summary.roas, unit: "ratio",
      comparison: summary.roas !== null ? "ادعاء المنصة عن قيمة التحويلات، وليس إيرادًا محققًا" : "لا توجد قيمة تحويلات في التصدير",
      status: roasStatus(summary.roas), source: `${summary.label} (تصدير CSV)`, period: summary.period,
    }));
    if (costTrend !== null && costTrend > 25) {
      notes.push(`${summary.label}: تكلفة النتيجة زادت ${formatPercent(costTrend)}. زيادة الميزانية هنا غالبًا بتشتري نتائج أغلى.`);
    }
    notes.push(...summary.notes);
  }

  for (const platform of ["meta", "tiktok"] as const) {
    if (present.has(platform)) continue;
    unavailable.push({ source: PLATFORM_LABELS[platform], reason: "لا يوجد تصدير CSV في هذه الجلسة (مفيش ربط API حي للإعلانات في ميزان)", period: f.period });
    metrics.push(metric({ key: `${platform}_spend`, label: `إنفاق ${PLATFORM_LABELS[platform]}`, value: null, unit: "egp", source: MISSING_AR, period: f.period }));
    metrics.push(metric({ key: `${platform}_cost_per_result`, label: `تكلفة النتيجة · ${PLATFORM_LABELS[platform]}`, value: null, unit: "egp", source: MISSING_AR, period: f.period }));
    metrics.push(metric({ key: `${platform}_roas`, label: `عائد الإنفاق بإسناد المنصة · ${PLATFORM_LABELS[platform]}`, value: null, unit: "ratio", source: MISSING_AR, period: f.period }));
  }

  const incomplete = f.ads.some(summary => summary.spend === null);
  const knownSpends = f.ads.filter(summary => summary.spend !== null);
  const totalSpend = knownSpends.length && !incomplete
    ? knownSpends.reduce((sum, summary) => sum + (summary.spend as number), 0) : null;
  if (incomplete) notes.push("إجمالي الإنفاق غير متاح: تصدير إعلانات فيه صفوف بلا إنفاق (مش صفر).");
  metrics.push(metric({
    key: "ads_total_spend", label: "إجمالي الإنفاق الإعلاني من المصادر المتاحة", value: totalSpend, unit: "egp",
    comparison: f.ads.length
      ? `المصادر: ${f.ads.map(summary => summary.label).join(" + ")}${f.ads.length < 2 ? " (الباقي غير متاح، وليس صفرًا)" : ""}`
      : "لا يوجد تصدير إعلانات في الجلسة",
    status: totalSpend === null ? "unavailable" : "good",
    source: f.ads.map(summary => summary.label).join(" + ") || MISSING_AR,
    period: f.ads.length ? f.ads.map(summary => summary.period).join(" · ") : f.period,
  }));
  // Chain seam guard: the business's revenue is a wider universe than what
  // these campaigns could reach, so it is never the denominator of ad return.
  metrics.push(metric({
    key: "roas_on_business_revenue", label: "عائد الإعلانات على إيراد المنشأة", value: null, unit: "ratio",
    comparison: "الإيراد الكلي وإسناد الإعلانات كونان مختلفان — القسمة بتضخّم العائد. عائد المنصة يظهر منفصلًا.",
    source: "كشف إيراد CSV + Meta Ads / TikTok Ads", period: f.period,
  }));

  const statuses = f.ads.map(summary => summary.roas !== null ? roasStatus(summary.roas)
    : summary.cost_per_result !== null ? "warn" : summary.spend !== null ? "warn" : "unavailable");
  const status: ViewStatus = f.ads.length ? combineStatus(statuses) : "unavailable";
  const headline = !f.ads.length
    ? "الإنفاق الإعلاني غير متاح: مفيش تصدير Meta Ads أو TikTok Ads في الجلسة دي."
    : `${formatEgp(totalSpend)} إنفاق من ${f.ads.map(summary => summary.label).join(" + ")}؛ عائد الإعلانات على إيراد المنشأة غير متاح لعدم وجود إسناد.`;
  return {
    id: "spend", label: VIEW_LABELS.spend, status, status_label: STATUS_LABELS[status],
    source: f.ads.map(summary => summary.label).join(" + ") || MISSING_AR,
    period: f.ads.length ? f.ads.map(summary => summary.period).join(" · ") : f.period,
    headline, metrics, unavailable, notes: [...new Set(notes)],
  };
}

// ---------------------------------------------------------------------------
// Three ranked actions
// ---------------------------------------------------------------------------
interface ActionCandidate {
  key: string;
  score: number;
  title: string;
  why: string;
  worth: string;
  say: string;
  source: string;
  period: string;
}

function actionCandidates(f: PulseFacts): ActionCandidate[] {
  const out: ActionCandidate[] = [];
  const opp = f.opp;
  const drop = opp ? biggestDrop(opp.stages) : null;
  const rate = opp ? winRateOf(opp) : null;
  const resolved = opp && opp.won !== null && opp.lost !== null ? opp.won + opp.lost : null;
  const revenueDelta = deltaPercent(f.revenue.current.total, f.revenue.prior.total);

  if (drop && drop.pct > 70) {
    const stage = opp?.stages.find(row => row.stage === drop.to);
    out.push({
      key: "funnel_drop", score: 90 + drop.pct,
      title: `راجع مرحلة «${STAGE_LABELS[drop.to] ?? drop.to}» في المسار`,
      why: `${drop.entered} فرصة في «${STAGE_LABELS[drop.from] ?? drop.from}» و${drop.reached} فقط وصلوا «${STAGE_LABELS[drop.to] ?? drop.to}» (تسريب ${formatPercent(drop.pct)}).`,
      worth: stage && stage.missing === 0 && stage.value_known > 0
        ? `${formatEgp(stage.value_known)} قيمة الفرص المفتوحة في المرحلة` : MISSING_AR,
      say: `أكبر تسريب عند مرحلة ${STAGE_LABELS[drop.to] ?? drop.to}: راجع الفرص اللي واقفة هناك.`,
      source: "Mizan D1 · business_opportunities", period: f.snapshotPeriod,
    });
  }
  if (opp?.stalled_count) {
    out.push({
      key: "stalled", score: 70 + Math.min(opp.stalled_count, 20),
      title: `حرّك ${oppCount(opp.stalled_count)} من غير تحديث ${STALLED_DEAL_DAYS} يوم`,
      why: `${oppCount(opp.stalled_count)} من غير تحديث منذ أكثر من ${STALLED_DEAL_DAYS} يوم${opp.stalled_missing ? `، و${oppCount(opp.stalled_missing)} بلا قيمة مسجلة` : ""}.`,
      worth: opp.stalled_missing ? MISSING_AR : `${formatEgp(opp.stalled_value_known)} قيمة مسجلة واقفة`,
      say: `في ${opp.stalled_count} فرصة واقفة من غير حركة، كلّم أصحابها النهارده.`,
      source: "Mizan D1 · business_opportunities", period: f.snapshotPeriod,
    });
  }
  if (rate !== null && resolved !== null && resolved >= 3 && rate < 10) {
    out.push({
      key: "win_rate", score: 80,
      title: "راجع سبب خسارة الفرص قبل أي حملة جديدة",
      why: `نسبة الفوز ${formatPercent(rate)}: ${formatCount(opp?.won ?? null)} كسب مقابل ${formatCount(opp?.lost ?? null)} خسارة في الفترة.`,
      worth: opp?.open_count ? `${formatEgp(opp.open_missing ? null : opp.open_value_known)} فرص مفتوحة معرّضة لنفس السبب` : MISSING_AR,
      say: "نسبة الفوز واطية؛ راجع أسباب الخسارة قبل ما تصرف على حملات جديدة.",
      source: "Mizan D1 · business_opportunities", period: f.period,
    });
  }
  if (revenueDelta !== null && revenueDelta <= -10 && f.revenue.current.total !== null && f.revenue.prior.total !== null) {
    out.push({
      key: "revenue_down", score: 75 + Math.min(20, Math.abs(revenueDelta) / 5),
      title: "راجع القناة اللي نزل إيرادها",
      why: `الإيراد ${formatEgp(f.revenue.current.total)} مقابل ${formatEgp(f.revenue.prior.total)} في الفترة السابقة (${formatPercent(revenueDelta)}).`,
      worth: `${formatEgp(f.revenue.prior.total - f.revenue.current.total)} فرق عن الفترة السابقة`,
      say: "الإيراد نزل عن الفترة اللي فاتت؛ بص على القناة اللي نزلت الأول.",
      source: f.revenue.source, period: f.period,
    });
  }
  const channels = f.revenue.current.by_channel.filter(channel => channel.known > 0);
  const channelKnown = channels.reduce((sum, channel) => sum + channel.known, 0);
  const top = channels.sort((a, b) => b.known - a.known)[0];
  if (top && channelKnown > 0 && (top.known / channelKnown) * 100 > 80) {
    const share = (top.known / channelKnown) * 100;
    out.push({
      key: "channel_concentration", score: 65,
      title: `قلّل الاعتماد على «${top.channel}»`,
      why: `${formatPercent(share)} من الإيراد المعروف جاي من قناة واحدة (${formatEgp(top.known)}).`,
      worth: `${formatEgp(top.known)} إيراد معرّض لتعطّل قناة واحدة`,
      say: `الاعتماد على ${top.channel} كبير؛ جرّب قناة تانية قبل ما تحصل مشكلة.`,
      source: f.revenue.source, period: f.period,
    });
  }
  const priorByPlatform = f.adsPrior;
  for (const summary of f.ads) {
    const prior = priorByPlatform.get(summary.platform);
    if (summary.cost_per_result === null || prior?.cost_per_result == null) continue;
    const trend = ((summary.cost_per_result - prior.cost_per_result) / prior.cost_per_result) * 100;
    if (trend <= 25) continue;
    out.push({
      key: `cpl_up_${summary.platform}`, score: 72,
      title: `ثبّت ميزانية ${summary.label} قبل زيادتها`,
      why: `تكلفة النتيجة ${formatEgp(summary.cost_per_result)} مقابل ${formatEgp(prior.cost_per_result)} (${formatPercent(trend)}) مع إنفاق ${formatEgp(summary.spend)}.`,
      worth: MISSING_AR,
      say: `تكلفة النتيجة في ${summary.label} زادت؛ متزودش الميزانية قبل ما تصلح الإعلان.`,
      source: `${summary.label} (تصدير CSV)`, period: summary.period,
    });
  }
  for (const review of f.reviews) {
    if (review.trend === null || review.trend > -0.3) continue;
    out.push({
      key: `review_down_${review.platform}`, score: 68,
      title: `راجع تقييمات ${review.label}`,
      why: `المتوسط نزل من ${formatStars(review.prior_average)} إلى ${formatStars(review.average)} في آخر ${REVIEW_WINDOW_DAYS} يوم${review.low ? `، وفيه ${review.low} تقييمات بمجموع نجمتين أو أقل` : ""}.`,
      worth: MISSING_AR,
      say: "تقييم العملاء نزل؛ راجع التقييمات الجديدة ورد عليها.",
      source: `${review.label} (تصدير المالك)`, period: review.period,
    });
  }
  const share = returningShare(f.customers);
  const priorShare = returningShare(f.customers, true);
  if (share !== null && priorShare !== null && share < priorShare * 0.9) {
    out.push({
      key: "retention_down", score: 60,
      title: "كلّم العملاء القدامى",
      why: `نسبة العائدين ${formatPercent(share)} مقابل ${formatPercent(priorShare)} في الفترة السابقة.`,
      worth: MISSING_AR,
      say: "العملاء العائدين قلّوا؛ كلّم القدامى قبل ما تجيب جداد.",
      source: "Mizan D1 · business_customers", period: f.period,
    });
  }
  if (f.tasks?.available && f.tasks.overdue) {
    out.push({
      key: "tasks_overdue", score: 62,
      title: `اقفل ${f.tasks.overdue} مهمة فات ميعادها`,
      why: `${f.tasks.overdue} مهمة مفتوحة فات ميعادها من ${formatCount(f.tasks.open)} مهمة مفتوحة.`,
      worth: MISSING_AR,
      say: "في مهام فات ميعادها؛ اقفلها أو حدّد ميعاد جديد.",
      source: "Mizan D1 · business_tasks", period: f.snapshotPeriod,
    });
  }
  if (f.requests?.available && (f.requests.open ?? 0) > 0) {
    out.push({
      key: "open_requests", score: 55,
      title: `رد على ${f.requests.open} طلب عميل مفتوح`,
      why: `${f.requests.open} طلب مفتوح أو قيد المتابعة، و${formatCount(f.requests.current)} طلب جديد في الفترة.`,
      worth: MISSING_AR,
      say: `في ${f.requests.open} طلب عميل مستني رد؛ ابدأ بيهم.`,
      source: "Mizan D1 · client_queries", period: f.snapshotPeriod,
    });
  }
  if (!f.revenue.available) {
    out.push({
      key: "revenue_source_missing", score: 50,
      title: "ارفع كشف إيراد CSV",
      why: `الإيرادات: ${MISSING_AR} في هذه الجلسة، فلا يمكن قياس نمو ولا عائد.`,
      worth: MISSING_AR,
      say: "مفيش بيانات إيراد؛ ارفع كشف CSV.",
      source: "كشف إيراد CSV", period: f.period,
    });
  }
  if (!f.ads.length) {
    out.push({
      key: "ads_missing", score: 45,
      title: "ارفع تصدير Meta Ads أو TikTok Ads",
      why: `الإنفاق الإعلاني: ${MISSING_AR}، وتكلفة العميل المحتمل لا يمكن حسابها.`,
      worth: MISSING_AR,
      say: "مفيش تصدير إعلانات؛ ارفعه لو عايز نحسب تكلفة العميل.",
      source: "Meta Ads / TikTok Ads", period: f.period,
    });
  }
  if (!opp?.available) {
    out.push({
      key: "pipeline_missing", score: 40,
      title: "راجع إعداد سجل الفرص",
      why: `سجل الفرص: ${MISSING_AR}، فنسبة الفوز والمسار لا يمكن قياسهما.`,
      worth: MISSING_AR,
      say: "سجل الفرص مش متاح؛ راجع إعداد طبقة الأعمال.",
      source: "Mizan D1 · business_opportunities", period: f.period,
    });
  }
  return out;
}

function fallbackActions(f: PulseFacts): ActionCandidate[] {
  const list: ActionCandidate[] = [];
  const opp = f.opp;
  if (opp?.available && opp.open_count !== null) {
    list.push({
      key: "review_open", score: 6,
      title: `راجع الفرص المفتوحة: ${oppCount(opp.open_count)}`,
      why: `${opp.open_count} فرصة مفتوحة${opp.open_missing ? `، منها ${opp.open_missing} بلا قيمة مسجلة` : ""}.`,
      worth: opp.open_missing ? MISSING_AR : `${formatEgp(opp.open_value_known)} قيمة مسجلة`,
      say: "راجع الفرص المفتوحة واحدة واحدة.",
      source: "Mizan D1 · business_opportunities", period: f.snapshotPeriod,
    });
  }
  list.push({
    key: "keep_watching", score: 4,
    title: "ثبّت الوضع وراقب",
    why: "لا يوجد تغيير جوهري في الأرقام المتاحة يستدعي تحريك ميزانية أو تغيير مرحلة.",
    worth: MISSING_AR,
    say: "ثبّت الوضع وراقب الأرقام الأسبوع الجاي.",
    source: "Mizan", period: f.period,
  });
  list.push({
    key: "ask_reviews", score: 3,
    title: "اجمع تقييمات العملاء",
    why: "تقييمات جوجل وفيسبوك غير متاحة، والسمعة مؤشر مبكر قبل الإيراد.",
    worth: MISSING_AR,
    say: "اجمع تقييمات العملاء عشان نقدر نقيس السمعة.",
    source: "Google Business Profile / Facebook", period: f.period,
  });
  return list;
}

function selectActions(f: PulseFacts): GrowthAction[] {
  const seen = new Set<string>();
  const ranked = actionCandidates(f)
    .filter(candidate => {
      if (seen.has(candidate.key)) return false;
      seen.add(candidate.key);
      return true;
    })
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  for (const fallback of fallbackActions(f)) {
    if (ranked.length >= 3) break;
    if (seen.has(fallback.key)) continue;
    seen.add(fallback.key);
    ranked.push(fallback);
  }
  while (ranked.length < 3) {
    const n = ranked.length + 1;
    ranked.push({
      key: `review_${n}`, score: 0,
      title: "راجع الأرقام المفتوحة", why: "بيانات إضافية توضح الصورة قبل أي قرار.",
      worth: MISSING_AR, say: "راجع الأرقام المفتوحة.",
      source: "Mizan", period: f.period,
    });
  }
  return ranked.slice(0, 3).map((candidate, index) => ({
    rank: (index + 1) as 1 | 2 | 3,
    key: candidate.key, title: candidate.title, why: candidate.why, worth: candidate.worth,
    say: candidate.say, source: candidate.source, period: candidate.period,
  }));
}

// ---------------------------------------------------------------------------
// Headline and voice
// ---------------------------------------------------------------------------
function headlineOf(f: PulseFacts): string {
  const opp = f.opp;
  const drop = opp ? biggestDrop(opp.stages) : null;
  const rate = opp ? winRateOf(opp) : null;
  const resolved = opp && opp.won !== null && opp.lost !== null ? opp.won + opp.lost : 0;
  const revenueDelta = deltaPercent(f.revenue.current.total, f.revenue.prior.total);
  const reviewTrend = f.reviews.map(review => review.trend).find((trend): trend is number => trend !== null) ?? null;
  if (drop && drop.pct > 70) {
    return `أكبر مشكلة في المسار عند «${STAGE_LABELS[drop.to] ?? drop.to}»: ${formatPercent(drop.pct)} من اللي دخلوا «${STAGE_LABELS[drop.from] ?? drop.from}» ما وصلوش للي بعدها.`;
  }
  if (!f.revenue.available && !opp?.available && !f.ads.length && !f.requests?.available && !f.calls?.available && !f.messaging?.available) {
    return "مفيش بيانات كفاية النهارده: الإيرادات والإعلانات والمسار معظمهم غير متاح.";
  }
  if (rate !== null && resolved >= 3 && rate < 10) {
    return `نسبة الفوز ${formatPercent(rate)} بس: ${formatCount(opp?.won ?? null)} كسب مقابل ${formatCount(opp?.lost ?? null)} خسارة.`;
  }
  if (revenueDelta !== null && revenueDelta <= -10) {
    return `الإيراد نزل ${formatPercent(Math.abs(revenueDelta))} عن الفترة اللي فاتت: ${formatEgp(f.revenue.current.total)} مقابل ${formatEgp(f.revenue.prior.total)}.`;
  }
  if (reviewTrend !== null && reviewTrend <= -0.3) {
    return `تقييم العملاء نزل ${formatStars(Math.abs(reviewTrend))} نجمة في آخر ${REVIEW_WINDOW_DAYS} يوم.`;
  }
  // Only a complete sum may be spoken: a missing platform spend is not zero.
  const spend = f.ads.length && f.ads.every(summary => summary.spend !== null)
    ? f.ads.reduce((sum, summary) => sum + (summary.spend as number), 0) : null;
  if (spend !== null && spend > 0) {
    return `في إنفاق إعلاني ${formatEgp(spend)} بس مفيش إسناد إيراد، فالعائد على الإعلانات مش معروف.`;
  }
  return `الأرقام المتاحة مستقرة خلال ${f.days} يوم: مفيش تغيير جوهري في الإيراد أو المسار.`;
}

export function growthVoiceSummary(pulse: GrowthPulse): string {
  const sourcesOff = pulse.sources.filter(source => source.status === "unavailable").length;
  return [
    `نبض النمو لآخر ${pulse.period.days} يوم.`,
    pulse.headline,
    `أهم إجراء: ${pulse.actions[0]?.say ?? MISSING_AR}`,
    sourcesOff ? `وفي ${sourcesOff} مصادر غير متاحة، مفيش أرقام صفرية مكانها.` : "",
  ].filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Document rendering (MSA)
// ---------------------------------------------------------------------------
export function renderGrowthPulse(pulse: GrowthPulse): string {
  const lines: string[] = [
    `# نبض النمو — ${pulse.tenant}`,
    `الفترة: ${pulse.period.label} · الفترة السابقة: ${pulse.prior.label} · تاريخ التشغيل: ${pulse.as_of}`,
    "",
    `**الملخص الصوتي (عامية):** ${pulse.headline}`,
    "",
  ];
  for (const view of pulse.views) {
    lines.push(`## ${view.label} · ${view.status_label}`);
    lines.push(`المصدر: ${view.source} · الفترة: ${view.period}`);
    lines.push(view.headline);
    for (const entry of view.metrics) {
      lines.push(`- ${entry.label}: ${entry.display}${entry.comparison ? ` (${entry.comparison})` : ""} · المصدر: ${entry.source} · ${entry.period}`);
    }
    for (const entry of view.unavailable) lines.push(`- ${entry.source}: ${MISSING_AR} — ${entry.reason} · ${entry.period}`);
    for (const note of view.notes) lines.push(`- ملاحظة: ${note}`);
    lines.push("");
  }
  lines.push("## افعل هذه الثلاثة");
  for (const action of pulse.actions) {
    lines.push(`${action.rank}. **${action.title}** — ${action.why} · العائد المتوقع: ${action.worth} · المصدر: ${action.source} · ${action.period}`);
  }
  const off = pulse.sources.filter(source => source.status === "unavailable");
  if (off.length) {
    lines.push("", "## مصادر غير متاحة في هذه الجلسة");
    for (const source of off) lines.push(`- ${source.label}: ${MISSING_AR} — ${source.detail}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
export async function runGrowthPulse(
  env: GrowthEnv, tenantSlug: string, input: GrowthPulseInput = {}, now: Date = new Date(),
): Promise<GrowthPulse> {
  assertTenant(tenantSlug);
  const days = Number.isInteger(input.period_days) && (input.period_days as number) >= 7 && (input.period_days as number) <= 365
    ? (input.period_days as number) : DEFAULT_PERIOD_DAYS;
  const today = cairoToday(now);
  const todayDay = dayNumber(today) as number;
  const startDay = todayDay - days + 1;
  const endDay = todayDay;
  const priorStartDay = todayDay - 2 * days + 1;
  const priorEndDay = todayDay - days;
  const startSec = cairoMidnight(startDay);
  const endSec = cairoMidnight(endDay + 1);
  const priorStartSec = cairoMidnight(priorStartDay);
  const priorEndSec = cairoMidnight(priorEndDay + 1);
  const period = periodLabel(startDay, endDay, days);
  const priorPeriod = periodLabel(priorStartDay, priorEndDay, days);
  const snapshotPeriod = `لقطة حتى ${today}`;
  const nowSec = Math.floor(now.getTime() / 1000);

  const sources: SourceState[] = [];
  const notes: string[] = [];

  const revenue = await readRevenue(input.revenue, startDay, endDay, priorStartDay, priorEndDay, period);
  sources.push(revenue.available
    ? { id: "revenue", label: revenue.source, status: revenue.current.rows ? "used" : "empty", detail: revenue.current.rows ? `${revenue.current.rows} صفوف في الفترة` : "لا صفوف في الفترة" }
    : { id: "revenue", label: "كشف إيراد CSV", status: "unavailable", detail: "لا يوجد مصدر إيراد في هذه الجلسة" });

  const adsExports = input.ads ?? [];
  const currentAdRows = new Map<AdPlatform, AdRow[]>();
  const currentAdNotes = new Map<AdPlatform, string[]>();
  const priorAdRows = new Map<AdPlatform, AdRow[]>();
  for (const entry of adsExports) {
    const read = readAdExport(entry);
    const platform = read.rows[0]?.platform ?? (entry.platform && entry.platform !== "auto" ? entry.platform : "ads");
    if (entry.prior) {
      priorAdRows.set(platform, [...(priorAdRows.get(platform) ?? []), ...read.rows]);
      continue;
    }
    currentAdRows.set(platform, [...(currentAdRows.get(platform) ?? []), ...read.rows]);
    currentAdNotes.set(platform, [...(currentAdNotes.get(platform) ?? []), ...read.notes]);
  }
  const ads: AdPlatformSummary[] = [...currentAdRows.entries()]
    .map(([platform, rows]) => summarizeAds(platform, rows, currentAdNotes.get(platform) ?? []));
  const adsPrior = new Map<AdPlatform, AdPlatformSummary>();
  for (const [platform, rows] of priorAdRows) adsPrior.set(platform, summarizeAds(platform, rows, []));
  for (const platform of ["meta", "tiktok"] as const) {
    const summary = ads.find(entry => entry.platform === platform);
    sources.push(summary
      ? { id: platform, label: PLATFORM_LABELS[platform], status: "used", detail: `${summary.rows} صفوف · ${summary.period}` }
      : { id: platform, label: PLATFORM_LABELS[platform], status: "unavailable", detail: "لا يوجد تصدير CSV في هذه الجلسة" });
  }

  const reviewRows: ReviewRow[] = [];
  const reviewNotes = new Map<string, string[]>();
  (input.reviews ?? []).forEach((entry, index) => {
    const read = readReviewRows(entry.text, entry.platform);
    for (const row of read.rows) {
      reviewRows.push(row);
      reviewNotes.set(row.platform, [...(reviewNotes.get(row.platform) ?? []), ...read.notes]);
    }
    if (!read.rows.length) sources.push({ id: `reviews_${index}`, label: "تقييمات", status: "empty", detail: read.notes.join(" ") || "لا صفوف" });
  });
  const reviews: ReviewSummary[] = summarizeReviews(reviewRows, todayDay)
    .map(summary => ({ ...summary, notes: [...new Set([...summary.notes, ...(reviewNotes.get(summary.platform) ?? [])])] }));
  for (const summary of reviews) {
    sources.push({ id: `reviews_${summary.platform}`, label: summary.label, status: summary.count ? "used" : "empty", detail: summary.period });
  }
  for (const [platform, label] of [["google", "Google Business Profile"], ["facebook", "Facebook"]] as const) {
    if (!reviews.some(review => review.platform === platform)) {
      sources.push({ id: `${platform}_reviews`, label, status: "unavailable", detail: "لا يوجد تصدير تقييمات في هذه الجلسة" });
    }
  }

  const opp = await readOpportunities(env.DB, tenantSlug, startSec, endSec, priorStartSec, priorEndSec, nowSec - STALLED_DEAL_DAYS * DAY_SECONDS);
  sources.push(opp
    ? { id: "opportunities", label: "Mizan D1 · business_opportunities", status: "used", detail: "قراءة ب tenant_slug" }
    : { id: "opportunities", label: "Mizan D1 · business_opportunities", status: "unavailable", detail: "الجدول غير متاح (migration 025)" });

  const requestRows = await readRows<{ n: number }>(env.DB,
    "SELECT COUNT(*) AS n FROM client_queries WHERE tenant_id=? AND unixepoch(created_at)>=? AND unixepoch(created_at)<?",
    tenantSlug, startSec, endSec);
  const requestPrior = await readRows<{ n: number }>(env.DB,
    "SELECT COUNT(*) AS n FROM client_queries WHERE tenant_id=? AND unixepoch(created_at)>=? AND unixepoch(created_at)<?",
    tenantSlug, priorStartSec, priorEndSec);
  const requestOpen = await readRows<{ n: number }>(env.DB,
    "SELECT COUNT(*) AS n FROM client_queries WHERE tenant_id=? AND status IN ('open','in_progress')", tenantSlug);
  const requests: RequestFacts | null = requestRows
    ? { available: true, current: requestRows[0]?.n ?? 0, prior: requestPrior?.[0]?.n ?? null, open: requestOpen?.[0]?.n ?? null }
    : null;
  sources.push(requests
    ? { id: "client_queries", label: "Mizan D1 · client_queries", status: "used", detail: "مقيد بـ tenant_id (نفس نطاق tenant_slug)" }
    : { id: "client_queries", label: "Mizan D1 · client_queries", status: "unavailable", detail: "الجدول غير متاح" });

  const customerRows = await readRows<{ active: number; returning_count: number }>(env.DB,
    `SELECT COUNT(*) AS active, COALESCE(SUM(CASE WHEN first_seen_at<? THEN 1 ELSE 0 END),0) AS returning_count
     FROM business_customers WHERE tenant_slug=? AND last_seen_at>=? AND last_seen_at<?`,
    startSec, tenantSlug, startSec, endSec);
  const customerPrior = await readRows<{ active: number; returning_count: number }>(env.DB,
    `SELECT COUNT(*) AS active, COALESCE(SUM(CASE WHEN first_seen_at<? THEN 1 ELSE 0 END),0) AS returning_count
     FROM business_customers WHERE tenant_slug=? AND last_seen_at>=? AND last_seen_at<?`,
    priorStartSec, tenantSlug, priorStartSec, priorEndSec);
  const customers: CustomerFacts | null = customerRows
    ? { available: true, active: customerRows[0]?.active ?? 0, returning: customerRows[0]?.returning_count ?? 0,
        prior_active: customerPrior?.[0]?.active ?? null, prior_returning: customerPrior?.[0]?.returning_count ?? null }
    : null;
  sources.push(customers
    ? { id: "business_customers", label: "Mizan D1 · business_customers", status: "used", detail: "قراءة ب tenant_slug" }
    : { id: "business_customers", label: "Mizan D1 · business_customers", status: "unavailable", detail: "الجدول غير متاح (migration 025)" });

  const callRows = await readRows<{ calls: number; bookings: number; handoffs: number }>(env.DB,
    `SELECT COUNT(*) AS calls, COALESCE(SUM(booking_confirmed),0) AS bookings, COALESCE(SUM(handed_off),0) AS handoffs
     FROM call_sessions WHERE tenant_slug=? AND started_at>=? AND started_at<?`,
    tenantSlug, startSec, endSec);
  const calls: CallFacts | null = callRows
    ? { available: true, calls: callRows[0]?.calls ?? 0, bookings: callRows[0]?.bookings ?? 0, handoffs: callRows[0]?.handoffs ?? 0 }
    : null;
  sources.push(calls
    ? { id: "call_sessions", label: "Mizan D1 · call_sessions", status: "used", detail: "قراءة ب tenant_slug" }
    : { id: "call_sessions", label: "Mizan D1 · call_sessions", status: "unavailable", detail: "الجدول غير متاح" });

  const channelRows = await readRows<{ provider: string; messages: number; threads: number; accepted: number }>(env.DB,
    `SELECT ch.provider AS provider, COUNT(m.id) AS messages, COUNT(DISTINCT m.thread_id) AS threads,
       COUNT(CASE WHEN m.receipt_id IS NOT NULL AND m.receipt_id<>'' THEN 1 END) AS accepted
     FROM customer_channels ch
     LEFT JOIN customer_messages m ON m.channel_id=ch.id AND m.tenant_slug=ch.tenant_slug AND m.received_at>=? AND m.received_at<?
     WHERE ch.tenant_slug=? GROUP BY ch.provider ORDER BY ch.provider`,
    startSec, endSec, tenantSlug);
  const messaging: MessagingFacts | null = channelRows
    ? { available: true, providers: channelRows.map(row => ({ provider: row.provider, messages: row.messages, threads: row.threads, accepted: row.accepted })) }
    : null;
  sources.push(messaging && messaging.providers.length
    ? { id: "customer_messages", label: "Mizan D1 · customer_messages", status: "used", detail: messaging.providers.map(row => row.provider).join(" · ") }
    : { id: "customer_messages", label: "Mizan D1 · customer_messages", status: "unavailable", detail: messaging ? "لا توجد قناة رسائل متصلة" : "الجدول غير متاح" });

  const taskRows = await readRows<{ open: number; overdue: number }>(env.DB,
    `SELECT COUNT(*) AS open, COALESCE(SUM(CASE WHEN due_at IS NOT NULL AND due_at<? THEN 1 ELSE 0 END),0) AS overdue
     FROM business_tasks WHERE tenant_slug=? AND status IN ('open','in_progress')`, nowSec, tenantSlug);
  const tasks: TaskFacts | null = taskRows
    ? { available: true, open: taskRows[0]?.open ?? 0, overdue: taskRows[0]?.overdue ?? 0 }
    : null;
  sources.push(tasks
    ? { id: "business_tasks", label: "Mizan D1 · business_tasks", status: "used", detail: "قراءة ب tenant_slug" }
    : { id: "business_tasks", label: "Mizan D1 · business_tasks", status: "unavailable", detail: "الجدول غير متاح (migration 025)" });

  if (!input.messaging?.length) {
    sources.push({ id: "instagram_messages", label: "إنستجرام (رسائل)", status: "unavailable", detail: "ميزان يقرأ حساب إنستجرام والمنشورات فقط؛ لا يوجد مسار رسائل" });
  }
  notes.push(...revenue.notes);
  if (input.targets?.win_rate !== undefined) notes.push(`هدف المالك لنسبة الفوز: ${formatPercent(input.targets.win_rate)}.`);

  const facts: PulseFacts = {
    tenant: tenantSlug, today, todayDay, period, priorPeriod, snapshotPeriod, days,
    startSec, endSec, priorStartSec, priorEndSec,
    revenue, ads, adsPrior, reviews, opp, requests, customers, calls, messaging,
    messaging_readouts: [...new Map((input.messaging ?? []).map(readout => [readout.provider, readout])).values()],
    tasks, sources,
  };
  const views = [revenueView(facts), acquisitionView(facts), conversionView(facts), retentionView(facts), spendView(facts)];
  const actions = selectActions(facts);
  const headline = headlineOf(facts);
  const pulse: GrowthPulse = {
    run_id: `gp-${tenantSlug}-${now.getTime().toString(36)}`,
    tenant: tenantSlug,
    as_of: today,
    period: { start: isoDay(startDay), end: isoDay(endDay), days, label: period },
    prior: { start: isoDay(priorStartDay), end: isoDay(priorEndDay), label: priorPeriod },
    headline,
    voice_summary: "",
    views,
    actions,
    sources,
    notes: [...new Set(notes)],
  };
  pulse.voice_summary = growthVoiceSummary(pulse);
  return pulse;
}
