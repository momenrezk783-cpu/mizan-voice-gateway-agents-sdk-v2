// ============================================================================
// Content Strategy - what sells -> a prioritized 30-day Arabic content brief
// ============================================================================
// Destination: src/lib/skills/content-strategy.ts
//
// What it does:
//   1. reads the tenant's sales ledger (per-customer invoice rows) or a CSV
//      export (Daftra, any ledger);
//   2. aggregates revenue and units per product/service (or per customer when
//      the ledger only has invoice totals) over the last 30 days, and compares
//      with the 30 days before when dated rows exist;
//   3. decides push / hold / pause per topic with a deterministic rule, never
//      from a benchmark or a guessed number;
//   4. returns the brief as structured JSON plus an MSA artifact summary and
//      an Egyptian Arabic one-line summary for speech;
//   5. records the brief as a `business_documents` index row and queues an
//      approval in `company_tasks` (state `review`). Nothing is published.
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug; the tenant comes
//     from the caller's session, never from the brief, the CSV or the model;
//   - no number is invented: a missing amount is null and renders
//     "غير متاح", never zero; no reach, followers, conversion, benchmark or
//     seasonality number is ever produced. Seasonality is only what the owner
//     said, verbatim; otherwise it is "غير متاح";
//   - only EGP amounts are counted. A row in another currency is excluded and
//     named, never converted at an invented rate;
//   - money is EGP with the ISO code, calendar work is Africa/Cairo;
//   - the brief document is MSA, the spoken summary is Egyptian Arabic;
//   - there is no external write and no publish path: the approval task is the
//     only bridge, and approving it authorizes the next step, it does not post.
//
// It has no runtime imports on purpose (like invoice-chase and cash-flow), so
// it runs unchanged in the Worker, under `node --test`, and in the skill test.
// The local D1 writes mirror business-core's tenant-scoped contracts: every
// write is re-read before it is reported as done.

export const CONTENT_STRATEGY_SKILL_ID = "content-strategy";
export const NOT_AVAILABLE = "غير متاح";
export const CONTENT_CURRENCY = "EGP";
export const EGYPT_TIMEZONE = "Africa/Cairo";
export const BRIEF_WINDOW_DAYS = 30;
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const RECORD_ID = /^[a-zA-Z0-9_-]{1,96}$/u;
const MAX_BRIEF_TEXT = 200_000;
const TASK_RESULT_MAX = 8000;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface ContentStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface ContentDb {
  prepare(sql: string): ContentStatement;
}
export interface ContentEnv {
  DB: ContentDb;
}

// ---------------------------------------------------------------------------
// Digits, money and the Cairo calendar
// ---------------------------------------------------------------------------
export function normalizeDigits(value: string): string {
  return String(value ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

/**
 * Exact piastres from a number or a human amount string. Returns null when the
 * value is not a finite amount or carries a non-EGP currency marker: a dollar
 * amount is never silently added to Egyptian pounds.
 */
export function toPiastres(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? Math.round(value * 100) : null;
  if (typeof value !== "string") return null;
  let text = normalizeDigits(value).replace(/\u066b/gu, ".").replace(/\u066c/gu, ",").trim();
  if (!text) return null;
  // Egyptian markers are removed first: "E£" is EGP, a bare "£" is not.
  text = text.replace(/(?:\bEGP\b|\bLE\b|E\u00a3|ج\.?\s?م\.?|جنيه(?:\s+مصري)?)/giu, "");
  if (/(?:USD|EUR|GBP|SAR|AED|QAR|KWD|\$|\u20ac|\u00a3)/iu.test(text)) return null;
  const negative = /^\(.*\)$/u.test(text) || /^\s*-/u.test(text);
  text = text.replace(/[()]/gu, "").replace(/[,\s_]/gu, "");
  if (!/^-?\d+(?:\.\d+)?$/u.test(text)) return null;
  const amount = Number(text);
  if (!Number.isFinite(amount)) return null;
  return Math.round((negative ? -Math.abs(amount) : amount) * 100);
}

const MONEY_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "20,000.00 جنيه مصري (EGP)" - an absent amount is "غير متاح", never 0.00. */
export function formatEgp(piastres: number | null | undefined): string {
  return typeof piastres === "number" && Number.isFinite(piastres)
    ? MONEY_FORMAT.format(Math.round(piastres) / 100) + " جنيه مصري (EGP)"
    : NOT_AVAILABLE;
}

export function formatPercent(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) + "%" : NOT_AVAILABLE;
}

const CAIRO_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: EGYPT_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit",
});
const CAIRO_CLOCK = new Intl.DateTimeFormat("en-GB", {
  timeZone: EGYPT_TIMEZONE, hour: "2-digit", minute: "2-digit", hour12: false,
});

/** YYYY-MM-DD on the Cairo calendar, whatever the host zone. */
export function cairoDate(now: Date): string {
  const parts = CAIRO_PARTS.formatToParts(now);
  const part = (type: string): string => parts.find(entry => entry.type === type)?.value ?? "";
  return part("year") + "-" + part("month") + "-" + part("day");
}

export function cairoDateTime(now: Date): string {
  return cairoDate(now) + " " + CAIRO_CLOCK.format(now) + " (Africa/Cairo)";
}

function buildIsoDay(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const at = Date.UTC(year, month - 1, day);
  const check = new Date(at);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return check.toISOString().slice(0, 10);
}

/**
 * YYYY-MM-DD from an export date. ISO prefixes win; otherwise dd/mm/yyyy, the
 * Egyptian convention, is read day first. Anything ambiguous or invalid is
 * null (no date), never today.
 */
export function parseDateValue(raw: unknown): string | null {
  const text = normalizeDigits(String(raw ?? "")).trim();
  if (!text) return null;
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/u.exec(text);
  if (iso) return buildIsoDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const local = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/u.exec(text);
  if (local) return buildIsoDay(Number(local[3]), Number(local[2]), Number(local[1]));
  return null;
}

function dayNumber(iso: string | null): number | null {
  if (!iso) return null;
  const [year, month, day] = iso.split("-").map(Number);
  return Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)
    ? Math.floor(Date.UTC(year, month - 1, day) / DAY_MS)
    : null;
}

// ---------------------------------------------------------------------------
// CSV parsing (Arabic or English headers, quoted cells, , ; or tab)
// ---------------------------------------------------------------------------
function pickDelimiter(firstLine: string): string {
  const counts: Array<[string, number]> = [[",", 0], [";", 0], ["\t", 0]];
  let quoted = false;
  for (const character of firstLine) {
    if (character === '"') quoted = !quoted;
    if (quoted) continue;
    for (const entry of counts) if (entry[0] === character) entry[1]++;
  }
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ",";
}

export function parseCsvRows(input: string): string[][] {
  const text = String(input ?? "").replace(/^\uFEFF/u, "");
  if (!text.trim()) return [];
  const delimiter = pickDelimiter(text.split(/\r?\n/u)[0] ?? "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') { field += '"'; index++; } else quoted = false;
      } else field += character;
    } else if (character === '"') quoted = true;
    else if (character === delimiter) { row.push(field); field = ""; }
    else if (character === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (character !== "\r") field += character;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(cells => cells.some(cell => String(cell).trim() !== ""));
}

function normalizeHeader(value: string): string {
  return normalizeDigits(String(value ?? ""))
    .toLowerCase()
    .replace(/\u0640/gu, "")
    .replace(/[إأآا]/gu, "ا")
    .replace(/[ىي]/gu, "ي")
    .replace(/ة/gu, "ه")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

type SalesField = "topic" | "revenue" | "units" | "date" | "currency";

const HEADER_ALIASES: Record<SalesField, readonly string[]> = {
  topic: ["product", "product name", "item", "item name", "service", "service name", "description",
    "category", "اسم المنتج", "المنتج", "اسم الخدمة", "الخدمة", "الصنف", "البند", "البيان", "الوصف"],
  revenue: ["revenue", "sales", "amount", "total", "net sales", "gross sales", "line total", "subtotal",
    "الإيراد", "الإيرادات", "المبيعات", "المبلغ", "الإجمالي", "القيمة", "صافي المبيعات"],
  units: ["quantity", "qty", "units", "unit sold", "sold", "الكمية", "عدد", "الوحدات"],
  date: ["date", "invoice date", "sale date", "issue date", "created at", "التاريخ", "تاريخ",
    "تاريخ الفاتورة", "تاريخ البيع"],
  currency: ["currency", "currency code", "العملة", "رمز العملة"],
};

function mapHeaders(header: string[]): Partial<Record<SalesField, number>> {
  const normalized = header.map(normalizeHeader);
  const map: Partial<Record<SalesField, number>> = {};
  for (const field of Object.keys(HEADER_ALIASES) as SalesField[]) {
    const aliases = HEADER_ALIASES[field].map(normalizeHeader);
    const index = normalized.findIndex(cell => aliases.includes(cell));
    if (index >= 0) map[field] = index;
  }
  return map;
}

function toCount(value: unknown): number | null {
  const text = normalizeDigits(String(value ?? "")).replace(/[,\s]/gu, "");
  if (!text) return null;
  const count = Number(text);
  return Number.isFinite(count) && count >= 0 ? count : null;
}

function currencyCode(value: unknown): string | null {
  const text = normalizeDigits(String(value ?? "")).trim().toUpperCase();
  if (!text) return null;
  if (/(?:EGP|LE|E\u00a3|ج\.?\s?م|جنيه)/u.test(text)) return CONTENT_CURRENCY;
  return /^[A-Z]{3}/u.exec(text)?.[0] ?? text.slice(0, 3);
}

// ---------------------------------------------------------------------------
// Step 1: the sales read (CSV export or ledger invoice rows)
// ---------------------------------------------------------------------------
export interface SalesRow {
  topic: string;
  /** null means the export did not say. It is never coerced to 0. */
  revenuePiastres: number | null;
  units: number | null;
  /** YYYY-MM-DD, or null when the row has no usable date. */
  date: string | null;
  currency: string | null;
}

export type SalesSource = "csv" | "ledger";
export type SalesGranularity = "item" | "customer";

export interface SalesRead {
  source: SalesSource;
  granularity: SalesGranularity;
  rows: SalesRow[];
  skippedRows: number;
  missingRevenueRows: number;
  excludedCurrencies: string[];
  warnings: string[];
}

const emptyRead = (source: SalesSource, granularity: SalesGranularity): SalesRead => ({
  source, granularity, rows: [], skippedRows: 0, missingRevenueRows: 0, excludedCurrencies: [], warnings: [],
});

/**
 * Sales CSV: one row per product/service line. The topic column is required;
 * amount, quantity and date are used when present. Rows with no topic are
 * skipped (counted); rows in a non-EGP currency are excluded and named.
 */
export function readSalesCsv(text: string): SalesRead {
  const base = emptyRead("csv", "item");
  const table = parseCsvRows(text);
  if (table.length < 2) return { ...base, warnings: ["الملف فاضي أو فيه عنوان واحد بس."] };
  const map = mapHeaders(table[0]);
  const topicIndex = map.topic;
  if (topicIndex === undefined) {
    return { ...base, warnings: ["مفيش عمود لاسم المنتج أو الخدمة؛ المطلوب عمود زي Product أو Item أو الصنف."] };
  }
  const revenueIndex = map.revenue;
  const unitsIndex = map.units;
  const dateIndex = map.date;
  const currencyIndex = map.currency;
  const warnings: string[] = [];
  if (revenueIndex === undefined && unitsIndex === undefined) warnings.push("مفيش عمود مبلغ أو كمية؛ الخطة هتكون عامة.");
  if (currencyIndex === undefined) warnings.push("مفيش عمود عملة؛ اعتبرت المبالغ بالجنيه المصري (EGP).");
  const rows: SalesRow[] = [];
  const excluded = new Set<string>();
  let skipped = 0;
  let missingRevenue = 0;
  for (const cells of table.slice(1)) {
    const topic = String(cells[topicIndex] ?? "").trim().slice(0, 160);
    if (!topic) { skipped++; continue; }
    const currency = currencyIndex === undefined ? null : currencyCode(cells[currencyIndex]);
    if (currency && currency !== CONTENT_CURRENCY) { excluded.add(currency); continue; }
    const revenue = revenueIndex === undefined ? null : toPiastres(cells[revenueIndex]);
    if (revenueIndex !== undefined && revenue === null) missingRevenue++;
    rows.push({
      topic,
      revenuePiastres: revenue,
      units: unitsIndex === undefined ? null : toCount(cells[unitsIndex]),
      date: dateIndex === undefined ? null : parseDateValue(cells[dateIndex]),
      currency,
    });
  }
  if (excluded.size) warnings.push("استبعدت صفوف بعملات غير الجنيه المصري: " + [...excluded].join("، "));
  return { source: "csv", granularity: "item", rows, skippedRows: skipped, missingRevenueRows: missingRevenue,
    excludedCurrencies: [...excluded], warnings };
}

/** Ledger invoice rows (generic per-customer totals, e.g. from a CSV export). */
export interface LedgerInvoiceRow { [field: string]: unknown }

/**
 * Ledger invoices give totals per customer, not per product. That is a real
 * but coarser signal: it is labelled customer-level, and the brief says
 * product-level detail needs a CSV export.
 */
export function readLedgerInvoices(invoices: LedgerInvoiceRow[]): SalesRead {
  const base = emptyRead("ledger", "customer");
  const rows: SalesRow[] = [];
  const excluded = new Set<string>();
  let skipped = 0;
  let missingRevenue = 0;
  for (const invoice of Array.isArray(invoices) ? invoices : []) {
    const topic = String(invoice?.customer_name ?? "").trim().slice(0, 160);
    if (!topic) { skipped++; continue; }
    const currency = currencyCode(invoice?.currency_code);
    if (currency && currency !== CONTENT_CURRENCY) { excluded.add(currency); continue; }
    const revenue = toPiastres(invoice?.total);
    if (revenue === null) missingRevenue++;
    rows.push({ topic, revenuePiastres: revenue, units: null, date: parseDateValue(invoice?.date), currency });
  }
  return { ...base, rows, skippedRows: skipped, missingRevenueRows: missingRevenue, excludedCurrencies: [...excluded],
    warnings: ["الكشف بيرجّع إجماليات الفواتير على مستوى العميل مش المنتج؛ لتحليل المنتجات ارفع تصدير Sales by Product/Service كـ CSV."] };
}

// ---------------------------------------------------------------------------
// Step 2: aggregate per topic over the last 30 days (and the 30 before)
// ---------------------------------------------------------------------------
export type Trend = "up" | "down" | "flat" | typeof NOT_AVAILABLE;

export interface TopicAggregate {
  topic: string;
  revenuePiastres: number | null;
  units: number | null;
  rows: number;
  lastSaleDate: string | null;
  recentPiastres: number | null;
  previousPiastres: number | null;
  trend: Trend;
}

export function trendOf(recent: number | null, previous: number | null): Trend {
  if (recent === null || previous === null) return NOT_AVAILABLE;
  if (previous === 0) return recent > 0 ? "up" : "flat";
  if (recent >= previous * 1.1) return "up";
  if (recent <= previous * 0.9) return "down";
  return "flat";
}

interface TopicAccumulator {
  topic: string;
  revenueSum: number;
  revenueMissing: number;
  unitsSum: number;
  unitsMissing: number;
  rows: number;
  lastSaleDate: string | null;
  datedRows: number;
  recentSum: number;
  recentMissing: number;
  recentRows: number;
  previousSum: number;
  previousMissing: number;
  previousRows: number;
}

/**
 * Revenue and units per topic. A topic with any row whose amount is missing has
 * an unknown revenue (null), never a partial sum presented as a total. The
 * recent/previous split only uses dated rows; with no dated rows the trend is
 * "غير متاح".
 */
export function aggregateTopics(read: SalesRead, now: Date, windowDays = BRIEF_WINDOW_DAYS): TopicAggregate[] {
  const today = dayNumber(cairoDate(now));
  const currentStart = today === null ? null : today - windowDays + 1;
  const previousStart = today === null ? null : today - 2 * windowDays + 1;
  const topics = new Map<string, TopicAccumulator>();
  for (const row of read.rows) {
    let accumulator = topics.get(row.topic);
    if (!accumulator) {
      accumulator = { topic: row.topic, revenueSum: 0, revenueMissing: 0, unitsSum: 0, unitsMissing: 0,
        rows: 0, lastSaleDate: null, datedRows: 0, recentSum: 0, recentMissing: 0, recentRows: 0,
        previousSum: 0, previousMissing: 0, previousRows: 0 };
      topics.set(row.topic, accumulator);
    }
    accumulator.rows++;
    if (row.revenuePiastres === null) accumulator.revenueMissing++;
    else accumulator.revenueSum += row.revenuePiastres;
    if (row.units === null) accumulator.unitsMissing++;
    else accumulator.unitsSum += row.units;
    if (!row.date) continue;
    accumulator.datedRows++;
    if (accumulator.lastSaleDate === null || row.date > accumulator.lastSaleDate) accumulator.lastSaleDate = row.date;
    const day = dayNumber(row.date);
    if (day === null || today === null || currentStart === null || previousStart === null) continue;
    const bucket = day >= currentStart && day <= today ? "recent" : day >= previousStart && day < currentStart ? "previous" : null;
    if (bucket === "recent") {
      accumulator.recentRows++;
      if (row.revenuePiastres === null) accumulator.recentMissing++;
      else accumulator.recentSum += row.revenuePiastres;
    } else if (bucket === "previous") {
      accumulator.previousRows++;
      if (row.revenuePiastres === null) accumulator.previousMissing++;
      else accumulator.previousSum += row.revenuePiastres;
    }
  }
  return [...topics.values()].map(accumulator => {
    const recent = accumulator.datedRows === 0 || accumulator.recentMissing > 0
      ? null : accumulator.recentRows > 0 ? accumulator.recentSum : 0;
    // No row in the previous window means the period is not covered, so the
    // comparison is unavailable - not "previous was zero".
    const previous = accumulator.datedRows === 0 || accumulator.previousRows === 0 || accumulator.previousMissing > 0
      ? null : accumulator.previousSum;
    return {
      topic: accumulator.topic,
      revenuePiastres: accumulator.revenueMissing > 0 ? null : accumulator.revenueSum,
      units: accumulator.unitsMissing > 0 ? null : accumulator.unitsSum,
      rows: accumulator.rows,
      lastSaleDate: accumulator.lastSaleDate,
      recentPiastres: recent,
      previousPiastres: previous,
      trend: trendOf(recent, previous),
    };
  });
}

// ---------------------------------------------------------------------------
// Step 3: the brief (pure; no D1, no clock beyond `now`)
// ---------------------------------------------------------------------------
export type Decision = "push" | "hold" | "pause";

export interface BriefTopic {
  topic: string;
  decision: Decision;
  rank: number;
  revenueEgp: number | null;
  revenueLabelAr: string;
  units: number | null;
  shareOfRevenuePct: number | null;
  trend: Trend;
  lastSaleDate: string | null;
  reasonAr: string;
  contentAngleAr: string;
  channels: string[];
}

export interface ContentBrief {
  skill: typeof CONTENT_STRATEGY_SKILL_ID;
  tenant: string;
  businessName: string | null;
  generatedAt: string;
  windowDays: number;
  metric: "revenue" | "units";
  source: {
    kind: SalesSource;
    granularity: SalesGranularity;
    rows: number;
    skippedRows: number;
    excludedCurrencies: string[];
  };
  revenueComplete: boolean;
  summaryAr: string;
  summaryEgyptianAr: string;
  topics: BriefTopic[];
  seasonalNotes: string[];
  seasonalityStatus: string;
  missing: string[];
  warnings: string[];
  approval: { requiredBeforePublish: true; taskId: string | null; state: "review" | "not_queued" };
  externalExecution: false;
  publishPerformed: false;
}

export interface BriefOptions {
  tenantSlug: string;
  businessName?: string;
  metric?: "revenue" | "units";
  seasonality?: string[];
  channels?: string[];
  now?: Date;
}

const DEFAULT_CHANNELS = ["whatsapp", "facebook_instagram", "tiktok", "website"] as const;

function channelPlan(decision: Decision, available: string[]): string[] {
  const pool = available.length ? available : [...DEFAULT_CHANNELS];
  const order = decision === "push" ? ["whatsapp", "facebook_instagram", "tiktok", "website"]
    : decision === "hold" ? ["facebook_instagram", "website"] : ["website"];
  return order.filter(channel => pool.includes(channel));
}

function angleFor(decision: Decision): string {
  if (decision === "push") return "مثال عملي أو نتيجة حقيقية، وسعر مؤكد من قاعدة المعرفة فقط، ودعوة واضحة للتواصل.";
  if (decision === "hold") return "منشور تذكيري واحد أسبوعيًا دون وعد جديد.";
  return "منشور تشخيصي: سؤال العملاء عن سبب التوقف، أو حزمة مع منتج نشط.";
}

function reasonFor(topic: TopicAggregate, decision: Decision, sharePct: number | null): string {
  const share = sharePct === null ? "" : " (" + formatPercent(sharePct) + " من الإيراد المعروف)";
  const trend = topic.trend === "up" ? " الاتجاه صاعد مقارنة بالفترة السابقة."
    : topic.trend === "down" ? " الاتجاه هابط مقارنة بالفترة السابقة."
    : topic.trend === "flat" ? " الاتجاه ثابت مقارنة بالفترة السابقة." : "";
  if (topic.revenuePiastres === null) return "الإيراد " + NOT_AVAILABLE + " لغياب المبلغ في البيانات، ولا يُحسب صفرًا." + trend;
  const revenue = formatEgp(topic.revenuePiastres) + share;
  if (decision === "push") return "الإيراد " + revenue + " وهو في الثلث الأعلى؛ يستحق محتوى أساسيًا." + trend;
  if (decision === "pause") return "الإيراد " + revenue + "، لكن لا مبيعات حديثة أو الاتجاه هابط؛ يُوقف حتى مراجعة السبب." + trend;
  return "الإيراد " + revenue + "؛ في الوسط أو يحتاج مراجعة قبل حملة جديدة." + trend;
}

/**
 * Deterministic decision, no benchmark in it:
 *   - push: top third by the chosen metric (and a positive revenue, not down);
 *   - pause: bottom third with no sale in the window or a falling trend;
 *   - hold: everything else, including a falling top seller.
 */
export function decideTopic(input: {
  rank: number; total: number; revenuePiastres: number | null; trend: Trend; lastSaleDate: string | null; today: string;
}): Decision {
  if (input.total <= 0) return "hold";
  const top = Math.max(1, Math.ceil(input.total / 3));
  const bottom = Math.max(1, Math.floor(input.total / 3));
  const inBottom = input.rank >= input.total - bottom;
  const lastDay = dayNumber(input.lastSaleDate);
  const todayDay = dayNumber(input.today);
  const stale = lastDay !== null && todayDay !== null && todayDay - lastDay >= BRIEF_WINDOW_DAYS;
  if (input.rank < top && (input.revenuePiastres ?? 0) > 0 && input.trend !== "down") return "push";
  if (inBottom && (stale || input.trend === "down")) return "pause";
  return "hold";
}

export function buildContentBrief(sales: SalesRead, options: BriefOptions): ContentBrief {
  const now = options.now ?? new Date();
  const today = cairoDate(now);
  const metric = options.metric === "units" ? "units" : "revenue";
  const aggregates = aggregateTopics(sales, now);
  const ranked = [...aggregates].sort((left, right) => {
    if (metric === "units") {
      if (left.units === null && right.units === null) return left.topic.localeCompare(right.topic, "ar");
      if (left.units === null) return 1;
      if (right.units === null) return -1;
      return right.units - left.units || left.topic.localeCompare(right.topic, "ar");
    }
    if (left.revenuePiastres === null && right.revenuePiastres === null) return left.topic.localeCompare(right.topic, "ar");
    if (left.revenuePiastres === null) return 1;
    if (right.revenuePiastres === null) return -1;
    return right.revenuePiastres - left.revenuePiastres || left.topic.localeCompare(right.topic, "ar");
  });
  const knownRevenue = ranked.reduce((sum, topic) => sum + (topic.revenuePiastres ?? 0), 0);
  const revenueComplete = ranked.every(topic => topic.revenuePiastres !== null);
  const channels = (options.channels ?? []).filter(channel => typeof channel === "string" && channel.trim()).map(channel => channel.trim());
  const topics: BriefTopic[] = ranked.map((aggregate, index) => {
    const decision = decideTopic({ rank: index, total: ranked.length, revenuePiastres: aggregate.revenuePiastres,
      trend: aggregate.trend, lastSaleDate: aggregate.lastSaleDate, today });
    const sharePct = aggregate.revenuePiastres !== null && knownRevenue > 0
      ? Math.round((aggregate.revenuePiastres / knownRevenue) * 1000) / 10 : null;
    return {
      topic: aggregate.topic,
      decision,
      rank: index + 1,
      revenueEgp: aggregate.revenuePiastres === null ? null : Math.round(aggregate.revenuePiastres) / 100,
      revenueLabelAr: formatEgp(aggregate.revenuePiastres),
      units: aggregate.units,
      shareOfRevenuePct: sharePct,
      trend: aggregate.trend,
      lastSaleDate: aggregate.lastSaleDate,
      reasonAr: reasonFor(aggregate, decision, sharePct),
      contentAngleAr: angleFor(decision),
      channels: channelPlan(decision, channels),
    };
  });
  const seasonalNotes = (options.seasonality ?? []).map(note => String(note).trim()).filter(Boolean).slice(0, 12);
  const missing: string[] = [];
  if (!sales.rows.length) missing.push("مفيش صفوف مبيعات؛ الخطة محتاجة تصدير مبيعات CSV.");
  if (!revenueComplete) missing.push("الإيراد غير متاح لبعض المنتجات لغياب المبلغ في الصفوف؛ مش بنحسبه صفر.");
  if (!aggregates.some(topic => topic.lastSaleDate)) missing.push("التواريخ ناقصة، فالاتجاه مقارنة بالفترة السابقة غير متاح.");
  if (!seasonalNotes.length) missing.push("الموسمية غير متاحة: محتاج المالك يقول مواسم البيع.");
  missing.push("أرقام الوصول والمتابعين والتحويل غير متاحة: مفيش تحليلات قنوات مربوطة.");
  const summaryAr = topics.length
    ? "أعلى إيراد" + (revenueComplete ? "" : " معروف") + ": " + topics[0].topic + " (" + topics[0].revenueLabelAr + "). الخطة: تركيز " +
      topics.filter(topic => topic.decision === "push").length + "، تثبيت " +
      topics.filter(topic => topic.decision === "hold").length + "، إيقاف " +
      topics.filter(topic => topic.decision === "pause").length + "."
    : "لا توجد بيانات كافية لبناء خطة محتوى.";
  const brief: ContentBrief = {
    skill: CONTENT_STRATEGY_SKILL_ID,
    tenant: options.tenantSlug,
    businessName: options.businessName?.trim() || null,
    generatedAt: cairoDateTime(now),
    windowDays: BRIEF_WINDOW_DAYS,
    metric,
    source: { kind: sales.source, granularity: sales.granularity, rows: sales.rows.length,
      skippedRows: sales.skippedRows, excludedCurrencies: sales.excludedCurrencies },
    revenueComplete,
    summaryAr,
    summaryEgyptianAr: "",
    topics,
    seasonalNotes,
    seasonalityStatus: seasonalNotes.length ? "من المالك" : NOT_AVAILABLE,
    missing,
    warnings: [...sales.warnings],
    approval: { requiredBeforePublish: true, taskId: null, state: "not_queued" },
    externalExecution: false,
    publishPerformed: false,
  };
  brief.summaryEgyptianAr = contentStrategySummaryEgyptianAr(brief);
  return brief;
}

/** One-line Egyptian summary for speech. */
export function contentStrategySummaryEgyptianAr(brief: ContentBrief): string {
  const top = brief.topics[0];
  if (!top) return "خطة المحتوى جاهزة بس البيانات مش كفاية: ارفع تصدير المبيعات الأول.";
  const push = brief.topics.filter(topic => topic.decision === "push").length;
  const hold = brief.topics.filter(topic => topic.decision === "hold").length;
  const pause = brief.topics.filter(topic => topic.decision === "pause").length;
  return "خطة المحتوى ٣٠ يوم جاهزة: أعلى إيراد" + (brief.revenueComplete ? "" : " معروف") + " " + top.topic + " بـ" + top.revenueLabelAr +
    ". هنركز على " + push + "، ونثبّت " + hold + "، ونوقف " + pause +
    ". أي رقم ناقص مكتوب «غير متاح»، مش صفر.";
}

// ---------------------------------------------------------------------------
// Step 4: the artifact summary (MSA document)
// ---------------------------------------------------------------------------
export function renderBriefDocumentMsa(brief: ContentBrief): string {
  const out: string[] = [];
  out.push("# خطة محتوى ٣٠ يوم");
  out.push("- المنشأة: " + (brief.businessName ?? brief.tenant));
  out.push("- التاريخ: " + brief.generatedAt);
  out.push("- المصدر: " + (brief.source.kind === "csv" ? "تصدير مبيعات CSV" : "كشف فواتير (مستوى العميل)") +
    " · مستوى التحليل: " + (brief.source.granularity === "item" ? "منتج/خدمة" : "عميل"));
  out.push("- المقياس: " + (brief.metric === "units" ? "الكمية" : "الإيراد") + " · العملة: EGP (الجنيه المصري)");
  out.push("");
  out.push("## الملخص");
  out.push(brief.summaryAr);
  const section = (title: string, decision: Decision): void => {
    const items = brief.topics.filter(topic => topic.decision === decision);
    out.push("", "## " + title);
    if (!items.length) { out.push("- لا يوجد."); return; }
    items.forEach((item, index) => {
      out.push((index + 1) + ". " + item.topic + " — " + item.revenueLabelAr + " · " + item.trend);
      out.push("   - السبب: " + item.reasonAr);
      out.push("   - زاوية المحتوى: " + item.contentAngleAr);
      out.push("   - القنوات المقترحة: " + (item.channels.length ? item.channels.join("، ") : NOT_AVAILABLE));
    });
  };
  section("التركيز (Push)", "push");
  section("التثبيت (Hold)", "hold");
  section("الإيقاف (Pause)", "pause");
  out.push("", "## الموسمية");
  if (brief.seasonalNotes.length) brief.seasonalNotes.forEach(note => out.push("- " + note));
  else out.push("- " + NOT_AVAILABLE + ": لا توجد بيانات مواسم من المالك. السؤال المطروح: ما الشهور التي تبيع فيها أكثر؟");
  out.push("", "## بيانات غير متاحة");
  brief.missing.forEach(item => out.push("- " + item));
  if (brief.warnings.length) {
    out.push("", "## ملاحظات على المصدر");
    brief.warnings.forEach(warning => out.push("- " + warning));
  }
  out.push("", "## الاعتماد");
  out.push("- الخطة مسودة. النشر أو مراسلة العملاء على القنوات يحتاج اعتماد المالك أولًا.");
  out.push("- مهمة الاعتماد: " + (brief.approval.taskId ?? NOT_AVAILABLE) + " · الحالة: " +
    (brief.approval.state === "review" ? "بانتظار المراجعة" : "غير مجدولة"));
  out.push("- لم يتم أي نشر أو إرسال من هذه الخطة.");
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Step 5: persist the brief and queue the approval (tenant-scoped D1)
// ---------------------------------------------------------------------------
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Minimal contact masking for text stored in company_tasks; removes only. */
export function maskContactDetails(text: string): string {
  return String(text ?? "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[بريد إلكتروني]")
    .replace(/(^|[^\d])((?:\+?20|0)?1[0125]\d{8})(?!\d)/gu, (_match, lead: string) => lead + "[رقم موبايل]")
    .replace(/(^|[^\d])(\d{13,19})(?!\d)/gu, (_match, lead: string) => lead + "[رقم طويل]");
}

export interface SaveBriefInput extends Omit<BriefOptions, "tenantSlug"> {
  sales: SalesRead;
  idempotencyKey?: string;
}

export interface SavedBrief {
  ok: boolean;
  detail: string;
  brief?: ContentBrief;
  documentId?: string;
  reference?: string;
  approvalTaskId?: string | null;
  approvalState?: "review" | "not_queued";
  /** True only when the document row was re-read from D1 for this tenant. */
  verified?: boolean;
  externalExecution: false;
  publishPerformed: false;
}

function renderBriefArtifact(brief: ContentBrief, documentId: string): string {
  const text = renderBriefDocumentMsa(brief) + "\n\n## البيانات المنظمة (JSON)\n" + JSON.stringify(brief);
  return text.length > TASK_RESULT_MAX
    ? text.slice(0, TASK_RESULT_MAX - 40) + "\n… تم اختصار النص (المستند " + documentId + ")."
    : text;
}

export async function saveContentBrief(env: ContentEnv, tenantSlug: string, input: SaveBriefInput): Promise<SavedBrief> {
  const fail = (detail: string): SavedBrief => ({ ok: false, detail, externalExecution: false, publishPerformed: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  if (!input?.sales || !Array.isArray(input.sales.rows)) return fail("sales_required");
  const now = input.now ?? new Date();
  const brief = buildContentBrief(input.sales, {
    tenantSlug, businessName: input.businessName, metric: input.metric,
    seasonality: input.seasonality, channels: input.channels, now,
  });
  const generatedOn = cairoDate(now);
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug,
    generatedOn,
    source: brief.source.kind,
    metric: brief.metric,
    topics: brief.topics.map(topic => [topic.topic, topic.decision, topic.revenueEgp, topic.units, topic.trend]),
  }));
  const documentId = "doc-" + (await sha256Hex(JSON.stringify([
    "content-brief-v1", tenantSlug, input.idempotencyKey ?? fingerprint,
  ]))).slice(0, 40);
  const approvalTaskId = "owner-" + (await sha256Hex(JSON.stringify([
    "content-strategy-approval-v1", tenantSlug, documentId,
  ]))).slice(0, 40);
  const reference = ("brief:" + documentId + ";approval:" + approvalTaskId).slice(0, 256);
  const title = maskContactDetails("خطة محتوى ٣٠ يوم — " + (input.businessName?.trim() || tenantSlug) + " — " + generatedOn).slice(0, 200);
  try {
    await env.DB.prepare("INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)")
      .bind(documentId, tenantSlug, "report", title, reference).run();
  } catch {
    return fail("document_store_unavailable");
  }
  const savedDocument = await env.DB.prepare(
    "SELECT id,kind,title,reference FROM business_documents WHERE id=? AND tenant_slug=?",
  ).bind(documentId, tenantSlug).first<{ id: string; kind: string; title: string; reference: string }>();
  if (!savedDocument) return fail("document_not_verified");

  let approvalState: "review" | "not_queued" = "not_queued";
  // The artifact is rendered with the approval it is about to request, so the
  // stored text never claims less than the row it accompanies; the returned
  // brief is corrected below from the tenant-scoped re-read.
  const artifact = renderBriefArtifact({ ...brief, approval: { requiredBeforePublish: true, taskId: approvalTaskId, state: "review" } }, documentId);
  try {
    // A local review row, never a publish. The owner approves or rejects it in
    // the portal; this module has no path that marks it approved.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(approvalTaskId, tenantSlug, CONTENT_STRATEGY_SKILL_ID,
      maskContactDetails("اعتماد خطة محتوى ٣٠ يوم لمنشأة " + tenantSlug + " قبل أي نشر").slice(0, 1000),
      artifact, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(approvalTaskId, tenantSlug).first<{ state: string }>();
    if (task?.state === "review") approvalState = "review";
  } catch {
    approvalState = "not_queued";
  }
  brief.approval = { requiredBeforePublish: true, taskId: approvalState === "review" ? approvalTaskId : null, state: approvalState };
  return {
    ok: true,
    detail: approvalState === "review"
      ? "Brief recorded; approval queued before any publish."
      : "Brief recorded; the approval task could not be queued.",
    brief,
    documentId,
    reference,
    approvalTaskId: brief.approval.taskId,
    approvalState,
    verified: true,
    externalExecution: false,
    publishPerformed: false,
  };
}

export interface BriefReceipt {
  id: string;
  kind: string;
  title: string;
  reference: string | null;
}

/** Tenant-scoped read of one brief index row; another tenant's id is not found. */
export async function readContentBriefReceipt(env: ContentEnv, tenantSlug: string, documentId: string): Promise<BriefReceipt | null> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug) || !RECORD_ID.test(documentId)) return null;
  return await env.DB.prepare(
    "SELECT id,kind,title,reference FROM business_documents WHERE id=? AND tenant_slug=?",
  ).bind(documentId, tenantSlug).first<BriefReceipt>() ?? null;
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const contentStrategyLabel: readonly [string, string] = [
  "خطة محتوى ٣٠ يوم",
  "يقرأ اللي بيبيع من فواتير الكشف أو تصدير CSV، ويخرج خطة محتوى عربية ٣٠ يوم لكل منتج: تركيز أو تثبيت أو إيقاف، مع سبب مبني على البيانات، ويحفظها مستندًا بانتظار اعتماد المالك قبل النشر.",
];

export interface ContentStrategyOptions {
  /** Ledger invoice rows supplied by the caller. */
  invoices?: LedgerInvoiceRow[];
}

interface BriefRequest {
  sales: SalesRead;
  metric?: "revenue" | "units";
  businessName?: string;
  seasonality?: string[];
  channels?: string[];
  idempotencyKey?: string;
}

function looksLikeCsv(text: string): boolean {
  return text.includes("\n") && /[,\t;]/u.test(text);
}

/**
 * The brief is either a CSV export (raw text or `{"sales":{"kind":"csv","text"}}`),
 * ledger invoice rows (`{"sales":{"kind":"ledger","invoices":[...]}}` or a
 * `rows` array), or a JSON object with the optional metric/seasonality/
 * channels. Anything else is null, and the caller asks for the data.
 */
function parseBriefRequest(text: string, options: ContentStrategyOptions): BriefRequest | null {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) {
    return options.invoices?.length ? { sales: readLedgerInvoices(options.invoices) } : null;
  }
  if (trimmed.length > MAX_BRIEF_TEXT) return null;
  if (trimmed.startsWith("{")) {
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      payload = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    const meta: Omit<BriefRequest, "sales"> = {
      metric: payload.metric === "units" ? "units" : payload.metric === "revenue" ? "revenue" : undefined,
      businessName: typeof payload.businessName === "string" ? payload.businessName : undefined,
      seasonality: Array.isArray(payload.seasonality) ? payload.seasonality.map(String).slice(0, 12) : undefined,
      channels: Array.isArray(payload.channels) ? payload.channels.map(String).slice(0, 8) : undefined,
      idempotencyKey: typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : undefined,
    };
    const sales = payload.sales && typeof payload.sales === "object" && !Array.isArray(payload.sales)
      ? payload.sales as Record<string, unknown> : undefined;
    const kind = typeof sales?.kind === "string" ? sales.kind : typeof payload.source === "string" ? payload.source : "csv";
    if (kind === "csv" || kind === "daftra") {
      const csv = typeof sales?.text === "string" ? sales.text : typeof payload.csv === "string" ? payload.csv : null;
      return csv ? { ...meta, sales: readSalesCsv(csv) } : null;
    }
    if (kind === "ledger") {
      const invoices = Array.isArray(sales?.invoices) ? sales.invoices as LedgerInvoiceRow[]
        : Array.isArray(payload.invoices) ? payload.invoices as LedgerInvoiceRow[]
        : options.invoices;
      return invoices?.length ? { ...meta, sales: readLedgerInvoices(invoices) } : null;
    }
    if (Array.isArray(payload.rows)) return { ...meta, sales: readLedgerInvoices(payload.rows as LedgerInvoiceRow[]) };
    return null;
  }
  if (looksLikeCsv(trimmed)) return { sales: readSalesCsv(trimmed) };
  return null;
}

export async function runContentStrategy(
  env: ContentEnv, tenantSlug: string, brief: string, now: Date, options: ContentStrategyOptions = {},
): Promise<string> {
  const request = parseBriefRequest(brief, options);
  if (!request) {
    return "محتاج بيانات المبيعات: ارفع تصدير CSV فيه اسم المنتج أو الخدمة والمبلغ (والتاريخ والكمية لو موجودين) من دفترة أو أي نظام آخر، وأنا أقرأ الفواتير.";
  }
  if (!request.sales.rows.length) {
    const reasons = request.sales.warnings.length ? request.sales.warnings.join(" ") : "الملف مفيهوش صفوف مبيعات.";
    return "مقدرتش أبني الخطة: " + reasons + " ابعته في صيغة CSV فيها Product/Item وRevenue.";
  }
  const saved = await saveContentBrief(env, tenantSlug, { ...request, now });
  if (!saved.ok || !saved.brief) return "مقدرتش أجهز خطة المحتوى: " + saved.detail;
  return [
    contentStrategySummaryEgyptianAr(saved.brief),
    "المستند: " + (saved.documentId ?? NOT_AVAILABLE) + " · مهمة الاعتماد: " + (saved.approvalTaskId ?? NOT_AVAILABLE),
    saved.approvalState === "review" ? "الخطة محفوظة وبانتظار اعتمادك قبل أي نشر." : "مهمة الاعتماد محتاجة متابعة من المالك.",
    "مفيش نشر حصل. اعتمد الخطة من البوابة الأول.",
  ].join("\n");
}
