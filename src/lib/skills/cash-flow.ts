// ============================================================================
// Cash Flow Snapshot — deterministic 30/60/90-day forecast in EGP
// ============================================================================
// Destination: src/lib/skills/cash-flow.ts
//
// Read-only. Every D1 query is tenant-scoped with tenant_slug; the tenant is
// never taken from a request body. It never invents a figure: a balance or
// amount that was not supplied is "غير متاح" (NOT_AVAILABLE), never zero.
// Amounts are nominal Egyptian pounds carrying the ISO code (EGP), and all
// calendar work is in Africa/Cairo. There is no external write of any kind.
//
// It has no runtime imports on purpose: it is a pure computation over D1 rows
// and caller-supplied inputs, so it runs unchanged in the Worker, under
// `node --test`, and in the skill's own test.
//
// Inputs, all optional except the tenant and asOf:
//   - D1 `business_opportunities` (business-core): won deals with a value are
//     receivables whose due date is unknown, so collection terms are stated as
//     an assumption (never silently baked in).
//   - ledger invoice rows as supplied by the caller
//     (invoice_number, customer_name, status, date, due_date, total, balance,
//     currency_code). Only EGP rows are counted; anything else is excluded and
//     named, never converted at an invented rate.
//   - CSV cash rows (date, amount, type, description, optional customer).
//   - Known obligations (payroll, rent, supplier bills) and payment history
//     (invoice date -> paid date) per customer.

export const CASH_FLOW_SKILL_ID = "cash-flow-snapshot";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const WINDOWS = [30, 60, 90] as const;
export const THIN_DATA_PAYMENTS = 3;
export const THIN_DATA_BAND = 0.3;
export const NO_HISTORY_BAND = 0.5;
export const MAX_BAND = 0.5;
export const IMMEDIATE_SETTLEMENT_BAND = 0.05;
export const DEFAULT_COLLECTION_TERMS_DAYS = 30;
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface CashFlowStatement {
  bind(...values: unknown[]): {
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
  };
}
export interface CashFlowDb {
  prepare(sql: string): CashFlowStatement;
}
export interface CashFlowEnv {
  DB: CashFlowDb;
}

// ---------------------------------------------------------------------------
// Money and digits
// ---------------------------------------------------------------------------
export function normalizeDigits(value: string): string {
  return String(value ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, (digit) => {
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
  if (/(?:USD|EUR|GBP|SAR|AED|QAR|KWD|\$|\u20ac|\u00a3)/iu.test(text)) return null;
  const negative = /^\(.*\)$/u.test(text) || /^\s*-/u.test(text);
  text = text
    .replace(/[()]/gu, "")
    .replace(/(?:EGP|LE|ج\.?\s?م\.?|جنيه(?:\s+مصري)?)/giu, "")
    .replace(/[,\s_]/gu, "");
  if (!/^-?\d+(?:\.\d+)?$/u.test(text)) return null;
  const amount = Number(text);
  if (!Number.isFinite(amount)) return null;
  return Math.round((negative ? -Math.abs(amount) : amount) * 100);
}

/** "1,234.50 جنيه مصري (EGP)" — the ISO code is always part of the amount. */
export function formatEgp(piastres: number): string {
  if (!Number.isFinite(piastres)) return NOT_AVAILABLE;
  const sign = piastres < 0 ? "-" : "";
  const abs = Math.abs(Math.round(piastres));
  const pounds = Math.floor(abs / 100);
  const fils = abs % 100;
  const grouped = String(pounds).replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  return sign + grouped + (fils ? "." + String(fils).padStart(2, "0") : "") + " جنيه مصري (EGP)";
}

export function formatPct(band: number): string {
  return (band * 100).toFixed(1) + "%";
}

// ---------------------------------------------------------------------------
// Cairo calendar days (integer day numbers, DST-safe)
// ---------------------------------------------------------------------------
function dayFromYmd(year: number, month: number, day: number): number | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return Math.floor(ms / DAY_MS);
}

export function isoFromDay(dayNumber: number): string {
  return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
}

const cairoFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  numberingSystem: "latn", calendar: "iso8601",
});

export function cairoDayOfInstant(ms: number): number {
  const parts = cairoFormatter.formatToParts(new Date(ms));
  const read = (type: string) => Number(parts.find(part => part.type === type)?.value);
  return dayFromYmd(read("year"), read("month"), read("day")) ?? 0;
}

/**
 * A calendar day from a Date, epoch seconds/milliseconds, or a date string.
 * Plain dates are taken as written; an instant is converted to its Cairo date.
 * Numeric strings of 12 digits and under are read as epoch seconds only when
 * the caller passes a number, never from a CSV date cell.
 */
export function parseDay(value: Date | number | string | null | undefined): { day: number; ambiguous: boolean } | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? { day: cairoDayOfInstant(value.getTime()), ambiguous: false } : null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const ms = Math.abs(value) > 1e12 ? value : value * 1000;
    return { day: cairoDayOfInstant(ms), ambiguous: false };
  }
  const text = normalizeDigits(String(value)).trim();
  if (!text) return null;
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/u);
  if (iso) {
    const day = dayFromYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    return day === null ? null : { day, ambiguous: false };
  }
  const slash = text.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/u);
  if (slash) {
    const first = Number(slash[1]);
    const second = Number(slash[2]);
    const year = Number(slash[3]);
    if (first > 31 || second > 31) return null;
    // Egyptian business convention is day/month/year. A first part above 12
    // can only be a day, and a second part above 12 forces month/day order.
    const day = second > 12 ? second : first;
    const month = second > 12 ? first : second;
    const dayNumber = dayFromYmd(year, month, day);
    if (dayNumber === null) return null;
    return { day: dayNumber, ambiguous: first <= 12 && second <= 12 && first !== second };
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? { day: cairoDayOfInstant(parsed), ambiguous: false } : null;
}

// ---------------------------------------------------------------------------
// Public input and output types
// ---------------------------------------------------------------------------
export interface ConnectorInvoiceInput {
  invoice_number?: string | number | null;
  customer_name?: string | null;
  status?: string | null;
  date?: string | null;
  due_date?: string | null;
  total?: number | string | null;
  balance?: number | string | null;
  currency_code?: string | null;
}

export interface ReceivableInput {
  customer: string;
  amountEgp: number | string;
  dueDate: string | number;
  source?: string;
  reference?: string | null;
  settlementLagDays?: number;
}

export interface ObligationInput {
  name: string;
  amountEgp: number | string;
  dueDate: string | number;
  source?: string;
  kind?: "payroll" | "rent" | "supplier" | "tax" | "other";
  recurringMonthly?: boolean;
}

export interface PaymentRecordInput {
  customer: string;
  invoicedOn: string | number;
  paidOn: string | number;
}

export interface PayrollInput {
  amountEgp?: number | string | null;
  dueDate?: string | number | null;
  label?: string;
}

export interface CashFlowOptions {
  asOf: Date | number | string;
  openingBalanceEgp?: number | string | null;
  openingBalanceAsOf?: string | number | null;
  receivables?: ReceivableInput[];
  obligations?: ObligationInput[];
  payments?: PaymentRecordInput[];
  connectorInvoices?: ConnectorInvoiceInput[];
  csv?: string;
  payroll?: PayrollInput;
  collectionTermsDays?: number;
}

export type ConfidenceLevel = "good" | "moderate" | "thin" | "none";
export type SourceStatus = "used" | "unavailable" | "excluded";

export interface CashFlowWindow {
  days: (typeof WINDOWS)[number];
  from: string;
  to: string;
  inflowsEgp: number;
  outflowsEgp: number;
  netEgp: number;
  lowEgp: number;
  highEgp: number;
  bandPct: number;
  confidence: ConfidenceLevel;
  confidenceLabel: string;
  cashOnHandEgp: number | null;
  lowCashOnHandEgp: number | null;
  highCashOnHandEgp: number | null;
  cashOnHandDisplay: string;
  inflowsDisplay: string;
  outflowsDisplay: string;
  netDisplay: string;
  rangeDisplay: string;
}

export interface CustomerPaymentProfile {
  customer: string;
  payments: number;
  meanLagDays: number | null;
  stddevDays: number | null;
  bandPct: number;
  thin: boolean;
  basis: "history" | "thin" | "none";
  label: string;
}

export interface CashRisk {
  id: string;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  amountEgp: number | null;
}

export interface PayrollAnswer {
  known: boolean;
  qualified: boolean;
  decision: "covered" | "at_risk" | "shortfall" | "unknown";
  amountEgp: number | null;
  dueDate: string | null;
  speech: string;
  document: string;
}

export interface CashSource {
  id: string;
  label: string;
  status: SourceStatus;
  note: string;
}

export interface CashFlowSnapshot {
  tenantSlug: string;
  asOf: string;
  horizon: string;
  currency: typeof CURRENCY;
  timezone: typeof TIME_ZONE;
  nominal: true;
  openingBalance: { known: boolean; egp: number | null; asOf: string | null; display: string };
  windows: CashFlowWindow[];
  customers: CustomerPaymentProfile[];
  risks: CashRisk[];
  payrollAnswer: PayrollAnswer;
  sources: CashSource[];
  assumptions: string[];
  native: { available: boolean; opportunities: Array<{ id: string; title: string; amountEgp: number; expectedDate: string }> };
  receivables: Array<{ customer: string; amountEgp: number; dueDate: string; expectedDate: string; source: string; reference: string | null }>;
  obligations: Array<{ name: string; amountEgp: number; dueDate: string; kind: string; source: string }>;
  excluded: Array<{ label: string; reason: string }>;
  undated: Array<{ customer: string; amountEgp: number; reference: string | null }>;
  note: string;
}

export type CsvMapping = {
  date: string;
  amount: string;
  type: string | null;
  description: string | null;
  customer: string | null;
};

export interface CsvCashRow {
  date: string;
  amountEgp: number;
  direction: "in" | "out";
  description: string;
  customer: string | null;
}

export type CsvParseResult =
  | { ok: true; rows: CsvCashRow[]; mapping: CsvMapping; warnings: string[] }
  | { ok: false; reason: "empty" | "no_header" | "missing_columns" | "ambiguous_type"; header: string[]; detail: string };

// ---------------------------------------------------------------------------
// CSV cash rows
// ---------------------------------------------------------------------------
function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (quoted) {
      if (character === '"') {
        if (line[index + 1] === '"') { current += '"'; index++; } else quoted = false;
      } else current += character;
    } else if (character === '"') quoted = true;
    else if (character === delimiter) { cells.push(current); current = ""; }
    else current += character;
  }
  cells.push(current);
  return cells.map(cell => cell.trim());
}

const INCOME_WORDS = /^(?:income|in|credit|deposit|received|إيداع|داخل|وارد|دخل|تحصيل|ايراد|إيراد)$/iu;
const EXPENSE_WORDS = /^(?:expense|out|debit|withdrawal|paid|سحب|خارج|صادر|مصروف|دفع|منصرف)$/iu;

const COLUMN_ALIASES: Array<[keyof CsvMapping, RegExp]> = [
  ["date", /(?:date|التاريخ|تاريخ)/iu],
  ["amount", /(?:amount|value|المبلغ|القيمة|قيمة)/iu],
  ["type", /(?:type|direction|النوع|نوع)/iu],
  ["description", /(?:description|memo|details|narration|الوصف|التفاصيل|البيان)/iu],
  ["customer", /(?:customer|client|party|العميل|اسم العميل|الطرف)/iu],
];

/**
 * Parses owner-provided cash rows. Column names are fuzzy-matched (QuickBooks,
 * Wave and Excel exports differ), but the mapping is returned with the rows so
 * it can be shown back. An ambiguous type column is a refusal, not a guess.
 */
export function parseCashCsv(text: string): CsvParseResult {
  const lines = String(text ?? "").replace(/^\uFEFF/u, "").split(/\r?\n/u).filter(line => line.trim().length > 0);
  if (!lines.length) return { ok: false, reason: "empty", header: [], detail: "الملف فارغ." };
  const first = lines[0];
  const countOutsideQuotes = (line: string, character: string) => {
    let total = 0, quoted = false;
    for (const current of line) {
      if (current === '"') quoted = !quoted;
      else if (!quoted && current === character) total++;
    }
    return total;
  };
  const candidates = [",", ";", "\t"].map(character => [character, countOutsideQuotes(first, character)] as const)
    .sort((a, b) => b[1] - a[1]);
  const delimiter = candidates[0][1] > 0 ? candidates[0][0] : ",";
  const header = splitCsvLine(first, delimiter);
  if (header.length < 2) return { ok: false, reason: "no_header", header, detail: "لا يوجد صف عناوين بأعمدة مفهومة." };
  const used = new Set<number>();
  const mapping: CsvMapping = { date: "", amount: "", type: null, description: null, customer: null };
  for (const [field, pattern] of COLUMN_ALIASES) {
    const index = header.findIndex((cell, position) => !used.has(position) && pattern.test(cell));
    if (index < 0) continue;
    used.add(index);
    mapping[field] = header[index];
  }
  if (!mapping.date || !mapping.amount) {
    return { ok: false, reason: "missing_columns", header, detail: "يلزم عمود تاريخ وعمود مبلغ على الأقل." };
  }
  const columnIndex = (name: string | null) => name ? header.indexOf(name) : -1;
  const dateAt = columnIndex(mapping.date);
  const amountAt = columnIndex(mapping.amount);
  const typeAt = columnIndex(mapping.type);
  const descriptionAt = columnIndex(mapping.description);
  const customerAt = columnIndex(mapping.customer);
  const rows: CsvCashRow[] = [];
  const warnings: string[] = [];
  let ambiguousDates = 0;
  let sawPositive = false;
  let sawNegative = false;
  for (let line = 1; line < lines.length; line++) {
    const cells = splitCsvLine(lines[line], delimiter);
    const parsedDate = parseDay(cells[dateAt] ?? null);
    if (!parsedDate) { warnings.push(`صف ${line + 1}: تاريخ غير مفهوم، تم تجاهله.`); continue; }
    if (parsedDate.ambiguous) ambiguousDates++;
    const amount = toPiastres(cells[amountAt] ?? "");
    if (amount === null || amount === 0) { warnings.push(`صف ${line + 1}: مبلغ غير مفهوم أو صفر، تم تجاهله.`); continue; }
    if (amount > 0) sawPositive = true; else sawNegative = true;
    const typeCell = typeAt >= 0 ? String(cells[typeAt] ?? "").trim() : "";
    let direction: "in" | "out";
    if (typeCell) {
      if (INCOME_WORDS.test(typeCell)) direction = "in";
      else if (EXPENSE_WORDS.test(typeCell)) direction = "out";
      else {
        return {
          ok: false, reason: "ambiguous_type", header,
          detail: `قيمة نوع غير مفهومة: "${typeCell}". حدّد النوع (داخل أم خارج) قبل الحساب.`,
        };
      }
    } else direction = amount > 0 ? "in" : "out";
    rows.push({
      date: isoFromDay(parsedDate.day),
      amountEgp: Math.abs(amount) / 100,
      direction,
      description: descriptionAt >= 0 ? String(cells[descriptionAt] ?? "").slice(0, 200) : "",
      customer: customerAt >= 0 && cells[customerAt] ? String(cells[customerAt]).slice(0, 120) : null,
    });
  }
  if (typeAt < 0 && sawPositive && !sawNegative) {
    return {
      ok: false, reason: "ambiguous_type", header,
      detail: "لا يوجد عمود نوع وكل المبالغ موجبة: لا يمكن تحديد ما إذا كانت داخلًا أم خارجًا.",
    };
  }
  if (ambiguousDates) {
    warnings.push(`${ambiguousDates} تاريخ بصيغة يوم/شهر فُسرت على النمط المصري (يوم/شهر/سنة).`);
  }
  return { ok: true, rows, mapping, warnings };
}

// ---------------------------------------------------------------------------
// Internal normalized records
// ---------------------------------------------------------------------------
interface Receivable {
  customer: string;
  key: string;
  amount: number; // piastres
  dueDay: number;
  expectedDay: number;
  source: string;
  reference: string | null;
  band: number;
  basis: "history" | "thin" | "none";
}

interface Obligation {
  name: string;
  amount: number; // piastres
  dueDay: number;
  kind: string;
  source: string;
  payroll: boolean;
}

const customerKey = (name: string) => name.trim().replace(/\s+/gu, " ").toLocaleLowerCase("en");

function stddev(values: number[], mean: number): number {
  return Math.sqrt(values.reduce((total, value) => total + (value - mean) ** 2, 0) / values.length);
}

// ---------------------------------------------------------------------------
// Payment profiles: lag, variance, and an honest band
// ---------------------------------------------------------------------------
export function paymentProfiles(payments: PaymentRecordInput[]): CustomerPaymentProfile[] {
  const byCustomer = new Map<string, number[]>();
  for (const payment of payments ?? []) {
    const invoiced = parseDay(payment.invoicedOn);
    const paid = parseDay(payment.paidOn);
    if (!invoiced || !paid) continue;
    const lag = paid.day - invoiced.day;
    if (lag < 0) continue; // paid before the invoice date cannot be a lag
    const key = customerKey(String(payment.customer ?? "")) || "عميل غير مسمى";
    const list = byCustomer.get(key) ?? [];
    list.push(lag);
    byCustomer.set(key, list);
  }
  const profiles: CustomerPaymentProfile[] = [];
  for (const [key, lags] of [...byCustomer.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const mean = lags.reduce((total, lag) => total + lag, 0) / lags.length;
    const deviation = lags.length > 1 ? stddev(lags, mean) : null;
    let band: number;
    let basis: CustomerPaymentProfile["basis"];
    let label: string;
    if (lags.length < THIN_DATA_PAYMENTS) {
      band = THIN_DATA_BAND;
      basis = "thin";
      label = `بيانات قليلة (${lags.length} دفعة)`;
    } else if (mean <= 1) {
      band = IMMEDIATE_SETTLEMENT_BAND;
      basis = "history";
      label = `من سجل السداد (${lags.length} دفعة)`;
    } else {
      band = Math.min(MAX_BAND, (deviation ?? 0) / mean);
      basis = "history";
      label = `من سجل السداد (${lags.length} دفعة)`;
    }
    profiles.push({
      customer: key, payments: lags.length, meanLagDays: Math.round(mean * 10) / 10,
      stddevDays: deviation === null ? null : Math.round(deviation * 10) / 10,
      bandPct: band, thin: basis === "thin", basis, label,
    });
  }
  return profiles;
}

const profileFor = (profiles: CustomerPaymentProfile[], key: string) => profiles.find(profile => profile.customer === key) ?? null;
const profileBand = (profiles: CustomerPaymentProfile[], key: string) => profileFor(profiles, key)?.bandPct ?? NO_HISTORY_BAND;
const profileBasis = (profiles: CustomerPaymentProfile[], key: string): Receivable["basis"] => profileFor(profiles, key)?.basis ?? "none";

// ---------------------------------------------------------------------------
// D1: native receivables (business-core)
// ---------------------------------------------------------------------------
interface OpportunityRow { id: string; title: string; value_egp: number; updated_at: number }

export const NATIVE_OPPORTUNITY_LIMIT = 500;

export async function readNativeReceivables(env: CashFlowEnv, tenantSlug: string): Promise<{ available: boolean; opportunities: OpportunityRow[]; truncated: boolean }> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  try {
    const { results } = await env.DB.prepare(
      `SELECT id,title,value_egp,updated_at FROM business_opportunities
       WHERE tenant_slug=? AND stage='won' AND value_egp IS NOT NULL AND value_egp>0
       ORDER BY updated_at ASC,id ASC LIMIT ${NATIVE_OPPORTUNITY_LIMIT + 1}`,
    ).bind(tenantSlug).all<OpportunityRow>();
    return {
      available: true,
      opportunities: results.slice(0, NATIVE_OPPORTUNITY_LIMIT),
      truncated: results.length > NATIVE_OPPORTUNITY_LIMIT,
    };
  } catch (error) {
    // The native business layer is optional until its migration is applied.
    if (/no such (?:table|column|index)/iu.test(String(error)) || /has no column named/iu.test(String(error))) {
      return { available: false, opportunities: [], truncated: false };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------
const PAYROLL_NAME = /مرتب|رواتب|راتب|payroll|salary|salaries/iu;

export async function snapshotCashFlow(env: CashFlowEnv, tenantSlug: string, options: CashFlowOptions): Promise<CashFlowSnapshot> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const asOf = parseDay(options.asOf);
  if (!asOf) throw new Error("invalid_as_of");
  const asOfDay = asOf.day;
  const collectionTerms = Number.isInteger(options.collectionTermsDays) && (options.collectionTermsDays as number) >= 0
    ? Math.min(options.collectionTermsDays as number, 365)
    : DEFAULT_COLLECTION_TERMS_DAYS;
  const assumptions: string[] = [
    "كل الأرقام اسمية بالجنيه المصري (EGP) بدون تعديل للتضخم؛ النطاقات تعكس عدم اليقين في التحصيل فقط وليست ضمانًا.",
    `التواريخ بتوقيت القاهرة (${TIME_ZONE}).`,
    "مدة التسوية لأي بوابة دفع (Paymob/Kashier/Fawry/InstaPay) تُؤخذ من سجلها الفعلي فقط ولا تُفترض.",
  ];
  const excluded: Array<{ label: string; reason: string }> = [];
  const undated: Array<{ customer: string; amountEgp: number; reference: string | null }> = [];
  const risks: CashRisk[] = [];
  const sources: CashSource[] = [];

  // Opening balance: absent is unknown. An explicit zero is a real zero.
  let opening: number | null = null;
  if (options.openingBalanceEgp !== undefined && options.openingBalanceEgp !== null && options.openingBalanceEgp !== "") {
    opening = toPiastres(options.openingBalanceEgp);
    if (opening === null) {
      excluded.push({ label: "الرصيد الافتتاحي", reason: "قيمة رصيد غير مفهومة أو بعملة غير الجنيه المصري (EGP)؛ لم يُفترض أي رقم." });
    }
  }
  const openingAsOf = options.openingBalanceAsOf ? parseDay(options.openingBalanceAsOf) : null;
  if (opening !== null && openingAsOf && openingAsOf.day < asOfDay) {
    risks.push({
      id: "opening_balance_stale", severity: "low", title: "الرصيد الافتتاحي قديم",
      detail: `الرصيد بتاريخ ${isoFromDay(openingAsOf.day)} قبل تاريخ التوقع ${isoFromDay(asOfDay)}؛ الحركة بينهما غير معروفة.`,
      amountEgp: opening / 100,
    });
  }

  // Payment history
  const profiles = paymentProfiles(options.payments ?? []);
  if (profiles.length) sources.push({ id: "payments", label: "سجل السداد", status: "used", note: `${profiles.length} عميل بسجل دفعات.` });
  else sources.push({ id: "payments", label: "سجل السداد", status: "unavailable", note: "لا يوجد سجل دفعات؛ النطاقات على القيم الافتراضية." });

  const receivables: Receivable[] = [];
  const addReceivable = (input: { customer: string; amount: number; dueDay: number; source: string; reference: string | null; settlementLagDays?: number }) => {
    if (!(input.amount > 0)) return;
    const key = customerKey(input.customer) || "عميل غير مسمى";
    const profile = profileFor(profiles, key);
    const lag = profile?.meanLagDays ?? 0;
    let settlement = 0;
    if (input.settlementLagDays !== undefined) {
      if (Number.isFinite(input.settlementLagDays) && input.settlementLagDays >= 0 && input.settlementLagDays <= 90) {
        settlement = Math.round(input.settlementLagDays);
      } else {
        assumptions.push(`مدة تسوية غير صالحة (${String(input.settlementLagDays)}) تجاهلت للعميل ${input.customer}.`);
      }
    }
    // An overdue receivable is collectable from now on, not in the past.
    const expectedDay = Math.max(input.dueDay + Math.round(lag) + settlement, asOfDay);
    receivables.push({
      customer: input.customer.trim() || "عميل غير مسمى", key, amount: input.amount,
      dueDay: input.dueDay, expectedDay, source: input.source, reference: input.reference,
      band: profileBand(profiles, key), basis: profileBasis(profiles, key),
    });
  };

  // D1 native opportunities (won deals are receivables; pipeline stages are not cash)
  const native = await readNativeReceivables(env, tenantSlug);
  let nativeTermUsed = 0;
  for (const row of native.opportunities) {
    const amount = toPiastres(row.value_egp);
    if (amount === null || amount <= 0) continue;
    nativeTermUsed++;
    addReceivable({
      customer: row.title, amount, dueDay: parseDay(row.updated_at)!.day + collectionTerms,
      source: "business_opportunities", reference: `opp:${row.id}`,
    });
  }
  if (nativeTermUsed) {
    assumptions.push(`مدة التحصيل للفرص المكسوبة: ${collectionTerms} يوم من آخر تحديث (تاريخ استحقاق غير مسجل في business_opportunities).`);
  }
  sources.push(native.available
    ? {
        id: "business_opportunities", label: "ميزان (D1): الفرص المكسوبة", status: "used",
        note: `${native.opportunities.length} فرصة مكسوبة بقيمة${native.truncated ? ` (اقتصرت على أول ${NATIVE_OPPORTUNITY_LIMIT})` : ""}.`,
      }
    : { id: "business_opportunities", label: "ميزان (D1): الفرص المكسوبة", status: "unavailable", note: "طبقة الأعمال الأصلية غير مهيأة بعد (الترحيل 025 غير مطبق)." });
  if (native.truncated) {
    risks.push({
      id: "native_limit", severity: "low", title: "قائمة الفرص مقيدة",
      detail: `الفرص المكسوبة أكثر من ${NATIVE_OPPORTUNITY_LIMIT}؛ حُسبت الأولى فقط (الأقدم تحديثًا).`,
      amountEgp: null,
    });
  }

  // Ledger invoice rows
  const invoices = options.connectorInvoices ?? [];
  let invoiceUsed = 0;
  let invoiceTotalFallback = 0;
  for (const invoice of invoices) {
    const label = invoice.invoice_number ? `فاتورة ${invoice.invoice_number}` : "فاتورة الكشف";
    const status = String(invoice.status ?? "").toLowerCase();
    if (status === "paid" || status === "void" || status === "draft") continue;
    const currency = invoice.currency_code ? String(invoice.currency_code).toUpperCase() : null;
    if (currency !== CURRENCY) {
      excluded.push({
        label,
        reason: currency
          ? `عملة الفاتورة ${currency} وليست الجنيه المصري (EGP)؛ لا تحويل بدون سعر صرف مؤكد.`
          : "عملة الفاتورة غير معروفة؛ لا أفترض الجنيه المصري.",
      });
      continue;
    }
    const balance = toPiastres(invoice.balance);
    const total = toPiastres(invoice.total);
    let amount: number | null = null;
    if (balance !== null && balance > 0) amount = balance;
    else if (balance === null && total !== null && total > 0) { amount = total; invoiceTotalFallback++; }
    if (amount === null) continue;
    const customer = String(invoice.customer_name ?? "").trim() || "عميل غير مسمى";
    const due = parseDay(invoice.due_date ?? invoice.date ?? null);
    if (!due) {
      undated.push({ customer, amountEgp: amount / 100, reference: label });
      continue;
    }
    invoiceUsed++;
    addReceivable({ customer, amount, dueDay: due.day, source: "ledger_csv", reference: label });
  }
  if (invoiceTotalFallback) assumptions.push(`${invoiceTotalFallback} فاتورة بدون رصيد متبقٍ استُخدم إجماليها؛ لم يُخصم أي سداد معروف لعدم توفره.`);
  if (!invoices.length) {
    sources.push({ id: "ledger_csv", label: "كشف CSV (فواتير)", status: "unavailable", note: "لم تُمرَّر فواتير كشف CSV في هذا التشغيل." });
  } else if (!invoiceUsed) {
    sources.push({ id: "ledger_csv", label: "كشف CSV (فواتير)", status: "excluded", note: "لم تُحسب فاتورة: عملة غير الجنيه المصري (EGP) أو مبلغ/تاريخ غير مكتمل (انظر المستبعد)." });
  } else {
    sources.push({ id: "ledger_csv", label: "كشف CSV (فواتير)", status: "used", note: `${invoiceUsed} فاتورة غير مسددة بالجنيه المصري.` });
  }

  // Caller-supplied receivables
  for (const item of options.receivables ?? []) {
    const amount = toPiastres(item.amountEgp);
    const due = parseDay(item.dueDate);
    if (amount === null || amount <= 0) { excluded.push({ label: item.reference ?? item.customer, reason: "مبلغ مستحق غير مفهوم أو غير موجب." }); continue; }
    if (!due) { undated.push({ customer: item.customer, amountEgp: amount / 100, reference: item.reference ?? null }); continue; }
    addReceivable({ customer: item.customer, amount, dueDay: due.day, source: item.source ?? "input", reference: item.reference ?? null, settlementLagDays: item.settlementLagDays });
  }

  // Obligations
  const obligations: Obligation[] = [];
  const addObligation = (input: { name: string; amount: number; dueDay: number; kind: string; source: string }) => {
    obligations.push({ ...input, payroll: input.kind === "payroll" || PAYROLL_NAME.test(input.name) });
  };
  for (const item of options.obligations ?? []) {
    const amount = toPiastres(item.amountEgp);
    const due = parseDay(item.dueDate);
    if (amount === null || amount <= 0 || !due) {
      excluded.push({ label: item.name, reason: "التزام بمبلغ أو تاريخ غير مفهوم؛ لم يُدخل في التوقع." });
      continue;
    }
    addObligation({ name: item.name, amount, dueDay: due.day, kind: item.kind ?? "other", source: item.source ?? "input" });
  }
  if ((options.obligations ?? []).some(item => item.recurringMonthly)) {
    assumptions.push("الالتزام المتكرر يُحسب مرة واحدة لكل تاريخ مُمرَّر فقط؛ لا يُكرر تلقائيًا (مرّر كل شهر أو CSV كامل).");
  }
  let payrollHint: { amount: number | null; day: number | null; label: string } | null = null;
  if (options.payroll) {
    const amount = options.payroll.amountEgp === undefined || options.payroll.amountEgp === null ? null : toPiastres(options.payroll.amountEgp);
    const due = options.payroll.dueDate === undefined || options.payroll.dueDate === null ? null : parseDay(options.payroll.dueDate);
    payrollHint = { amount, day: due?.day ?? null, label: options.payroll.label ?? "رواتب الفريق" };
    if (amount !== null && amount > 0 && due) {
      addObligation({ name: payrollHint.label, amount, dueDay: due.day, kind: "payroll", source: "owner" });
    }
  }

  // CSV cash rows
  let csvHistory = 0;
  if (options.csv !== undefined && options.csv !== null && String(options.csv).trim()) {
    const parsed = parseCashCsv(String(options.csv));
    if (!parsed.ok) {
      sources.push({ id: "csv", label: "ملف CSV", status: "excluded", note: parsed.detail });
      risks.push({ id: "csv_unreadable", severity: "medium", title: "ملف CSV لم يُقرأ", detail: parsed.detail, amountEgp: null });
    } else {
      for (const row of parsed.rows) {
        const day = parseDay(row.date)!.day;
        if (day <= asOfDay) { csvHistory++; continue; }
        if (row.direction === "in") {
          addReceivable({ customer: (row.customer ?? row.description) || "حركة CSV", amount: Math.round(row.amountEgp * 100), dueDay: day, source: "csv", reference: null });
        } else {
          addObligation({ name: row.description || "مصروف CSV", amount: Math.round(row.amountEgp * 100), dueDay: day, kind: "other", source: "csv" });
        }
      }
      sources.push({
        id: "csv", label: "ملف CSV", status: "used",
        note: `${parsed.rows.length - csvHistory} حركة قادمة${csvHistory ? ` و${csvHistory} صف تاريخي قبل تاريخ التوقع لم يُستخدم` : ""}.`,
      });
      assumptions.push(...parsed.warnings);
    }
  } else {
    sources.push({ id: "csv", label: "ملف CSV", status: "unavailable", note: "لم يُرفع ملف CSV في هذا التشغيل." });
  }

  // Sanity flags that shape the forecast's honesty
  if (!obligations.length) {
    risks.push({
      id: "no_obligations", severity: "low", title: "لا توجد التزامات معروفة",
      detail: "لم يُمرَّر أي التزام (مرتبات، إيجار، موردين)؛ التوقع للداخل فقط وقد يبدو أفضل من الواقع.", amountEgp: null,
    });
  }
  if (!receivables.length) {
    risks.push({ id: "no_inflows", severity: "low", title: "لا يوجد تدفق داخل متوقع", detail: "لا توجد مستحقات معروفة في المدى.", amountEgp: null });
  }
  for (const item of undated) {
    risks.push({
      id: "undated_invoice", severity: "medium", title: "مستحق بدون تاريخ استحقاق",
      detail: `${item.reference ?? "مستحق"} للعميل ${item.customer} لم يُدرج في التوقع لعدم وجود تاريخ.`,
      amountEgp: item.amountEgp,
    });
  }
  for (const item of excluded) {
    risks.push({ id: "excluded_amount", severity: "low", title: "مبلغ مستبعد", detail: `${item.label}: ${item.reason}`, amountEgp: null });
  }

  const overdue = receivables.filter(item => item.dueDay < asOfDay);
  for (const item of overdue) {
    risks.push({
      id: `overdue:${item.reference ?? item.key}`, severity: "medium", title: "مستحق متأخر",
      detail: `${item.reference ?? "مستحق"} للعميل ${item.customer} متأخر ${asOfDay - item.dueDay} يوم عن تاريخ الاستحقاق.`,
      amountEgp: item.amount / 100,
    });
  }
  for (const profile of profiles) {
    const related = receivables.filter(item => item.key === profile.customer);
    const relatedTotal = related.reduce((total, item) => total + item.amount, 0);
    if (profile.basis === "thin") {
      risks.push({
        id: `thin_data:${profile.customer}`, severity: "medium", title: "بيانات قليلة",
        detail: `${profile.customer}: ${profile.payments} دفعة فقط مسجلة؛ النطاق الافتراضي ±${Math.round(THIN_DATA_BAND * 100)}%.`,
        amountEgp: relatedTotal / 100,
      });
    } else if (profile.basis === "history" && profile.meanLagDays !== null && profile.meanLagDays >= 7) {
      risks.push({
        id: `late_payer:${profile.customer}`, severity: "medium", title: "عميل بطيء في السداد",
        detail: `${profile.customer} يسدد بمتوسط تأخير ${profile.meanLagDays} يوم عن تاريخ الفاتورة.`,
        amountEgp: relatedTotal / 100,
      });
    }
  }
  for (const item of receivables) {
    if (item.basis !== "none") continue;
    if (risks.some(risk => risk.id === `no_history:${item.key}`)) continue;
    risks.push({
      id: `no_history:${item.key}`, severity: "medium", title: "لا يوجد سجل سداد",
      detail: `${item.customer}: لا توجد دفعات مسجلة؛ النطاق ±${Math.round(NO_HISTORY_BAND * 100)}%.`,
      amountEgp: receivables.filter(other => other.key === item.key).reduce((total, other) => total + other.amount, 0) / 100,
    });
  }

  // Windows
  const windows: CashFlowWindow[] = [];
  let cumulativeNet = 0;
  let cumulativeLow = 0;
  let cumulativeHigh = 0;
  let previousEnd = asOfDay;
  for (const days of WINDOWS) {
    const start = days === WINDOWS[0] ? asOfDay : previousEnd + 1;
    const end = asOfDay + days;
    previousEnd = end;
    const inWindow = (day: number) => day >= start && day <= end;
    const windowReceivables = receivables.filter(item => inWindow(item.expectedDay));
    const windowObligations = obligations.filter(item => inWindow(Math.max(item.dueDay, asOfDay)));
    const inflows = windowReceivables.reduce((total, item) => total + item.amount, 0);
    const outflows = windowObligations.reduce((total, item) => total + item.amount, 0);
    const band = inflows > 0
      ? windowReceivables.reduce((total, item) => total + item.amount * item.band, 0) / inflows
      : 0;
    const low = Math.round(inflows * (1 - band)) - outflows;
    const high = Math.round(inflows * (1 + band)) - outflows;
    const net = inflows - outflows;
    cumulativeNet += net;
    cumulativeLow += low;
    cumulativeHigh += high;
    const thin = windowReceivables.some(item => item.basis !== "history") || band >= THIN_DATA_BAND;
    const confidence: ConfidenceLevel = inflows === 0 ? "none" : thin ? "thin" : band >= 0.15 ? "moderate" : "good";
    const confidenceLabel = confidence === "none" ? "لا يوجد تدفق داخل متوقع"
      : confidence === "thin" ? "بيانات قليلة"
      : confidence === "moderate" ? "بيانات متوسطة" : "بيانات كافية";
    windows.push({
      days,
      from: isoFromDay(start),
      to: isoFromDay(end),
      inflowsEgp: inflows / 100,
      outflowsEgp: outflows / 100,
      netEgp: net / 100,
      lowEgp: low / 100,
      highEgp: high / 100,
      bandPct: Math.round(band * 1000) / 1000,
      confidence,
      confidenceLabel,
      cashOnHandEgp: opening === null ? null : (opening + cumulativeNet) / 100,
      lowCashOnHandEgp: opening === null ? null : (opening + cumulativeLow) / 100,
      highCashOnHandEgp: opening === null ? null : (opening + cumulativeHigh) / 100,
      cashOnHandDisplay: opening === null ? NOT_AVAILABLE : formatEgp(opening + cumulativeNet),
      inflowsDisplay: formatEgp(inflows),
      outflowsDisplay: formatEgp(outflows),
      netDisplay: formatEgp(net),
      rangeDisplay: `${formatEgp(low)} حتى ${formatEgp(high)}`,
    });
  }

  if (opening === null) {
    risks.push({
      id: "no_opening_balance", severity: "medium", title: "الرصيد الافتتاحي غير متاح",
      detail: "بدون رصيد الحساب الحالي يوضح التوقع التغير الصافي فقط، ولا يمكن الحكم على القدرة على السداد.",
      amountEgp: null,
    });
  }

  // Payroll answer
  const payrollEvents = obligations.filter(item => item.payroll);
  const payrollTargetDay = payrollHint?.day
    ?? payrollEvents.filter(item => item.dueDay >= asOfDay).sort((a, b) => a.dueDay - b.dueDay)[0]?.dueDay
    ?? payrollEvents.sort((a, b) => a.dueDay - b.dueDay)[0]?.dueDay
    ?? null;
  let payrollAmount: number | null = payrollHint !== null && payrollHint.amount !== null && payrollHint.amount > 0
    ? payrollHint.amount : null;
  if (payrollAmount === null && payrollTargetDay !== null) {
    const sameDay = payrollEvents.filter(item => item.dueDay === payrollTargetDay);
    payrollAmount = sameDay.length ? sameDay.reduce((total, item) => total + item.amount, 0) : null;
  }
  if (payrollAmount === null && payrollEvents.length) {
    payrollAmount = payrollEvents.reduce((total, item) => total + item.amount, 0);
  }
  const payrollAnswer = buildPayrollAnswer({
    amount: payrollAmount, day: payrollTargetDay, opening, asOfDay, receivables, obligations,
  });

  if (payrollAnswer.decision === "shortfall" || payrollAnswer.decision === "at_risk") {
    risks.push({
      id: "payroll_crunch", severity: payrollAnswer.decision === "shortfall" ? "high" : "medium",
      title: "خطر المرتبات", detail: payrollAnswer.document, amountEgp: payrollAnswer.amountEgp,
    });
  } else if (payrollAnswer.decision === "unknown" && payrollAnswer.known) {
    risks.push({
      id: "payroll_unverified", severity: "medium", title: "المرتبات غير محسومة",
      detail: payrollAnswer.document, amountEgp: payrollAnswer.amountEgp,
    });
  }

  const rank = { high: 0, medium: 1, low: 2 } as const;
  risks.sort((a, b) => rank[a.severity] - rank[b.severity]
    || (b.amountEgp ?? 0) - (a.amountEgp ?? 0)
    || a.id.localeCompare(b.id));

  const openingAsOfIso = openingAsOf ? isoFromDay(openingAsOf.day) : null;
  return {
    tenantSlug,
    asOf: isoFromDay(asOfDay),
    horizon: `${isoFromDay(asOfDay)} إلى ${isoFromDay(asOfDay + WINDOWS[WINDOWS.length - 1])}`,
    currency: CURRENCY,
    timezone: TIME_ZONE,
    nominal: true,
    openingBalance: {
      known: opening !== null,
      egp: opening === null ? null : opening / 100,
      asOf: openingAsOfIso,
      display: opening === null ? NOT_AVAILABLE : formatEgp(opening),
    },
    windows,
    customers: profiles,
    risks: risks.slice(0, 5),
    payrollAnswer,
    sources,
    assumptions,
    native: {
      available: native.available,
      opportunities: native.opportunities.map(row => ({
        id: row.id, title: row.title, amountEgp: Number(row.value_egp),
        expectedDate: isoFromDay(parseDay(row.updated_at)!.day + collectionTerms),
      })),
    },
    receivables: receivables.map(item => ({
      customer: item.customer, amountEgp: item.amount / 100,
      dueDate: isoFromDay(item.dueDay), expectedDate: isoFromDay(item.expectedDay),
      source: item.source, reference: item.reference,
    })),
    obligations: obligations.map(item => ({
      name: item.name, amountEgp: item.amount / 100, dueDate: isoFromDay(item.dueDay), kind: item.kind, source: item.source,
    })),
    excluded,
    undated,
    note: "توقع اسمي بالجنيه المصري (EGP) بدون تعديل للتضخم؛ ليس بديلًا عن رأي المحاسب.",
  };
}

// ---------------------------------------------------------------------------
// Payroll: a definite answer needs a sourced opening balance
// ---------------------------------------------------------------------------
function buildPayrollAnswer(input: {
  amount: number | null;
  day: number | null;
  opening: number | null;
  asOfDay: number;
  receivables: Receivable[];
  obligations: Obligation[];
}): PayrollAnswer {
  const { amount, day, opening, asOfDay } = input;
  if (amount === null || amount <= 0) {
    return {
      known: false, qualified: true, decision: "unknown", amountEgp: null, dueDate: day === null ? null : isoFromDay(day),
      speech: "مش هقدر أقولك إذا كنت هتقدر تدفع المرتبات: مبلغها مش متاح عندي. ابعت مبلغ المرتبات ومعاد الدفع.",
      document: "مبلغ المرتبات غير متاح؛ لا يمكن الحكم على القدرة على سدادها دون اختراع رقم.",
    };
  }
  const amountText = formatEgp(amount);
  if (day === null) {
    return {
      known: true, qualified: true, decision: "unknown", amountEgp: amount / 100, dueDate: null,
      speech: `مبلغ المرتبات ${amountText}، لكن معاد الدفع مش معروف، فمش هقدر أحسب الموقف قبله بدقة. ابعتلي تاريخ المرتبات.`,
      document: `مبلغ المرتبات ${amountText} بلا تاريخ استحقاق معروف؛ لا يمكن مقارنته بالتدفقات في نافذة محددة.`,
    };
  }
  const dueDate = isoFromDay(day);
  const before = input.receivables.filter(item => item.expectedDay < day);
  const paidBefore = input.obligations.filter(item => item.dueDay < day);
  const inflowExpected = before.reduce((total, item) => total + item.amount, 0);
  const inflowLow = before.reduce((total, item) => total + Math.round(item.amount * (1 - item.band)), 0);
  const inflowHigh = before.reduce((total, item) => total + Math.round(item.amount * (1 + item.band)), 0);
  const outflowBefore = paidBefore.reduce((total, item) => total + item.amount, 0);
  const delta = inflowExpected - outflowBefore;
  const deltaLow = inflowLow - outflowBefore;
  const deltaHigh = inflowHigh - outflowBefore;
  const beyondHorizon = day > asOfDay + WINDOWS[WINDOWS.length - 1];

  if (opening === null) {
    const need = amount - deltaLow;
    const speech = [
      `بخصوص المرتبات: ${amountText} مستحقة ${dueDate}.`,
      `مش هقدر أقولك آه أو لأ لأن رصيد الحساب غير متاح عندي، ومش هفترض إنه صفر.`,
      `من غير رصيد، الحركة المتوقعة قبل المرتبات ${formatEgp(delta)} (من ${formatEgp(deltaLow)} لـ ${formatEgp(deltaHigh)}).`,
      need > 0
        ? `لو رصيدك الحالي ${formatEgp(need)} أو أكتر، المرتبات متغطية حتى في أسوأ تقدير.`
        : `الداخل المتوقع قبل المرتبات يغطي مبلغها حتى في أسوأ تقدير، بغض النظر عن رصيدك الحالي.`,
      beyondHorizon ? "ملاحظة: تاريخ المرتبات بعد آخر نافذة (٩٠ يوم)، فالرقم أقل دقة." : "",
    ].filter(Boolean).join(" ");
    return {
      known: true, qualified: true, decision: "unknown", amountEgp: amount / 100, dueDate,
      speech,
      document: [`المرتبات ${amountText} مستحقة ${dueDate}.`, "الرصيد الافتتاحي غير متاح، فلا يمكن الحكم على التغطية الفعلية.",
        `الحركة المتوقعة قبلها ${formatEgp(delta)} (النطاق ${formatEgp(deltaLow)} حتى ${formatEgp(deltaHigh)}).`,
        need > 0 ? `المطلوب رصيد افتتاحي ${formatEgp(need)} على الأقل لتغطيتها في أسوأ تقدير.` : "التدفق الداخل المتوقع يغطيها حتى في أسوأ تقدير."].join(" "),
    };
  }

  const cashBefore = opening + delta;
  const cashLow = opening + deltaLow;
  const decision: PayrollAnswer["decision"] = cashLow >= amount ? "covered" : cashBefore >= amount ? "at_risk" : "shortfall";
  const verdict = decision === "covered"
    ? "متوقع تكفي حتى في أسوأ تقدير."
    : decision === "at_risk"
      ? "تكفي في التقدير المتوسط لكن ممكن تعجز في أسوأ حالة."
      : `في خطر عجز في التقدير المتوسط بمقدار ${formatEgp(amount - cashBefore)}.`;
  const verdictDocument = decision === "covered"
    ? "متوقع أن تكفي حتى في أسوأ تقدير."
    : decision === "at_risk"
      ? "تكفي في التقدير المتوسط لكن قد تعجز في أسوأ حالة."
      : `خطر عجز في التقدير المتوسط بمقدار ${formatEgp(amount - cashBefore)}.`;
  return {
    known: true,
    qualified: decision !== "covered" || beyondHorizon,
    decision,
    amountEgp: amount / 100,
    dueDate,
    speech: `المرتبات ${amountText} مستحقة ${dueDate}. الرصيد المتوقع قبلها ${formatEgp(cashBefore)} (أسوأ تقدير ${formatEgp(cashLow)}). ${verdict}${beyondHorizon ? " ملاحظة: التاريخ بعد آخر نافذة (٩٠ يوم)." : ""}`,
    document: `المرتبات ${amountText} مستحقة ${dueDate}. الرصيد المتوقع قبلها ${formatEgp(cashBefore)}، وأقل تقدير ${formatEgp(cashLow)}. ${verdictDocument}${beyondHorizon ? " التاريخ خارج أفق التسعين يومًا." : ""}`,
  };
}

// ---------------------------------------------------------------------------
// Document (MSA) and voice brief (Egyptian)
// ---------------------------------------------------------------------------
export function renderCashFlowDocument(snapshot: CashFlowSnapshot): string {
  const lines: string[] = [];
  lines.push(`# لمحة الكاش — ${snapshot.horizon}`);
  lines.push("");
  lines.push(`- المنشأة: ${snapshot.tenantSlug}`);
  lines.push(`- تاريخ التوقع: ${snapshot.asOf} (${snapshot.timezone})`);
  lines.push(`- الرصيد الافتتاحي: ${snapshot.openingBalance.display}${snapshot.openingBalance.asOf ? ` بتاريخ ${snapshot.openingBalance.asOf}` : ""}`);
  lines.push(`- المصادر: ${snapshot.sources.filter(source => source.status === "used").map(source => source.label).join("، ") || "لا يوجد"}`);
  const missing = snapshot.sources.filter(source => source.status !== "used");
  if (missing.length) lines.push(`- غير متاح في هذا التشغيل: ${missing.map(source => `${source.label} (${source.note})`).join("؛ ")}`);
  lines.push("");
  lines.push("| النافذة | الداخل المتوقع | الخارج المتوقع | الصافي | أقل تقدير | أعلى تقدير | الثقة |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const window of snapshot.windows) {
    lines.push(`| ${window.days} يوم (${window.from} → ${window.to}) | ${window.inflowsDisplay} | ${window.outflowsDisplay} | ${window.netDisplay} | ${formatEgp(window.lowEgp * 100)} | ${formatEgp(window.highEgp * 100)} | ${window.confidenceLabel} (${formatPct(window.bandPct)}) |`);
  }
  lines.push("");
  lines.push(`الرصيد المتوقع آخر كل نافذة: ${snapshot.windows.map(window => `${window.days} يوم: ${window.cashOnHandDisplay}`).join(" · ")}`);
  lines.push("");
  lines.push("## الأخطار المرصودة");
  if (!snapshot.risks.length) lines.push("- لا توجد أخطار مرصودة.");
  for (const risk of snapshot.risks) {
    lines.push(`- [${risk.severity === "high" ? "عالي" : risk.severity === "medium" ? "متوسط" : "منخفض"}] ${risk.title}: ${risk.detail}`);
  }
  lines.push("");
  lines.push("## المرتبات");
  lines.push(snapshot.payrollAnswer.document);
  lines.push("");
  lines.push("## افتراضات وحدود");
  for (const assumption of snapshot.assumptions) lines.push(`- ${assumption}`);
  lines.push(`- ${snapshot.note}`);
  return lines.join("\n");
}

export function renderCashFlowSpeech(snapshot: CashFlowSnapshot): string {
  const first = snapshot.windows[0];
  const opening = snapshot.openingBalance.known
    ? `رصيدك الافتتاحي ${snapshot.openingBalance.display}.`
    : `رصيد الحساب ${NOT_AVAILABLE} عندي، فمش هفترضه.`;
  const bar = first.confidence === "thin" || first.confidence === "none"
    ? "خد بالك النطاق واسع لأن البيانات قليلة."
    : "";
  return [
    `لمحة الكاش للـ٣٠ يوم الجاية: الصافي المتوقع ${first.netDisplay}، من ${formatEgp(first.lowEgp * 100)} لـ ${formatEgp(first.highEgp * 100)}.`,
    opening,
    bar,
    snapshot.payrollAnswer.speech,
  ].filter(Boolean).join(" ");
}

/** The report entry point business-skills.ts calls for the D1-only path. */
export async function runCashFlowReport(db: CashFlowDb, tenantSlug: string, now: Date): Promise<string> {
  const snapshot = await snapshotCashFlow({ DB: db }, tenantSlug, { asOf: now });
  return renderCashFlowDocument(snapshot);
}
