// ============================================================================
// Month-end prep - close preparation for an Egyptian small business
// ============================================================================
// Destination: src/lib/skills/month-end-prep.ts
//
// What it does, from what the owner supplies and nothing else:
//   1. reads the month's ledger rows (a CSV export from Daftra or any ledger),
//      the bank/statement settlements
//      (CSV) and the receipts the owner uploaded;
//   2. reconciles each settlement against a ledger row - net to net - and
//      flags what does not match, with the delta in EGP;
//   3. flags possible duplicate documents (same party, same amount, within
//      5 calendar days) without ever grouping splits of one document;
//   4. flags expenses above the receipt threshold that have no receipt on
//      file, distinguishing "missing" from "not verified";
//   5. checks the bank statement's own opening + movement against its
//      closing balance when the owner states both;
//   6. writes a close-prep checklist with counts and named gaps.
//
// It FLAGS, it never fixes: there is no code path that voids, edits or
// re-codes a ledger row, and no external write. The only writes are the
// tenant's own D1 index row (`business_documents`, kind='report') and one
// `company_tasks` row in state `review` that holds the prep for the owner and
// the accountant. Approving that task is a review decision, not an
// adjustment.
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug, taken from the
//     caller's session, never from the payload or the model;
//   - a missing amount, balance or count is null and renders "غير متاح";
//     it is never 0 and never enters a total as if it were known;
//   - no balance is derived from transactions. A balance exists only when
//     the owner states it, and then it is only compared, not replaced;
//   - money is EGP with the ISO code; a row in another currency is excluded
//     and named, never converted at a made-up rate;
//   - dates are Africa/Cairo; the document is MSA, the spoken summary is
//     Egyptian Arabic;
//   - thresholds are policy defaults (the source close sequence's 0.50 /
//     0.01 / 25, in EGP), configurable per run, and never presented as facts
//     from the data.
//
// It has no runtime imports on purpose: it runs unchanged in the Worker, in
// `node --test`, and in the skill's own test.

export const MONTH_END_PREP_SKILL_ID = "month-end-prep";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const CLOSE_PREP_STATUS = "prepared_for_review";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const DOCUMENT_MAX = 8000;
const LIST_CAP = 25;
const MAX_ROWS = 5000;

/** Policy defaults, in EGP, from the close sequence this skill is mapped from. */
export const DEFAULT_THRESHOLDS = {
  /** A settlement and a ledger row within this amount are the same money. */
  settlementToleranceEgp: 0.5,
  /** A settlement matches a ledger row only within this many calendar days. */
  settlementDateWindowDays: 2,
  /** Two documents within this amount can be the same document keyed twice. */
  duplicateAmountToleranceEgp: 0.01,
  /** The duplicate window, in calendar days. A filter, not a guarantee. */
  duplicateWindowDays: 5,
  /** Expenses above this amount are expected to carry a receipt. */
  receiptRequiredAboveEgp: 25,
  /** A receipt matches an expense within this amount ... */
  receiptAmountToleranceEgp: 0.5,
  /** ... and this many calendar days. */
  receiptDateWindowDays: 3,
} as const;

export interface Thresholds {
  settlementToleranceEgp: number;
  settlementDateWindowDays: number;
  duplicateAmountToleranceEgp: number;
  duplicateWindowDays: number;
  receiptRequiredAboveEgp: number;
  receiptAmountToleranceEgp: number;
  receiptDateWindowDays: number;
}

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface MonthEndStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface MonthEndDb {
  prepare(sql: string): MonthEndStatement;
}
export interface MonthEndEnv {
  DB: MonthEndDb;
}

export class MonthEndInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MonthEndInputError";
  }
}

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new MonthEndInputError("invalid_tenant_slug");
}

// ---------------------------------------------------------------------------
// Text, digits, money
// ---------------------------------------------------------------------------
const NON_ASCII_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/gu;

/** Arabic-Indic and extended Arabic-Indic digits to ASCII. */
export function normalizeDigitsText(value: string): string {
  return String(value ?? "").replace(NON_ASCII_DIGITS, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

const toMinor = (egp: number): number => Math.round(egp * 100);
const fromMinor = (minor: number): number => minor / 100;
const MONEY_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** An amount that does not exist is never printed as zero. */
export function formatEgp(amount: number | null | undefined): string {
  return typeof amount === "number" && Number.isFinite(amount)
    ? CURRENCY + " " + MONEY_FORMAT.format(amount)
    : NOT_AVAILABLE;
}

/** "1,234.50", "١٢٣٤٫٥", "EGP 1234.5" or "(1,200.00)" to a number; else null. */
export function parseAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  let text = normalizeDigitsText(value).trim();
  if (!text) return null;
  let sign = 1;
  if (/^\(.*\)$/u.test(text)) { sign = -1; text = text.slice(1, -1); }
  text = text.replace(/(?:EGP|L\.E\.|LE|ج\.م|جنيه(?:\s+مصري)?)/giu, "");
  text = text.replace(/\u066B/gu, ".");
  text = text.replace(/[\s,\u066C\u00A0]/gu, "");
  if (!/^-?\d+(?:\.\d+)?$/u.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? sign * parsed : null;
}

const textOrNull = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, 200) : null;
};

// ---------------------------------------------------------------------------
// Dates (all calendar work on the Cairo wall clock)
// ---------------------------------------------------------------------------
const CAIRO_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
});

/** YYYY-MM-DD on the Cairo calendar (Africa/Cairo), whatever the host zone. */
export function cairoDate(now: Date): string {
  const parts = CAIRO_DATE.formatToParts(now);
  const part = (type: string): string => parts.find(entry => entry.type === type)?.value ?? "";
  return part("year") + "-" + part("month") + "-" + part("day");
}

function buildIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const at = new Date(Date.UTC(year, month - 1, day));
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return null;
  return String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
}

/** YYYY-MM-DD, or DD/MM/YYYY as Egyptians write it. Anything else is null. */
export function parseIsoDate(value: unknown): string | null {
  const text = normalizeDigitsText(String(value ?? "")).trim();
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/u.exec(text);
  if (match) return buildIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(text);
  if (match) return buildIsoDate(Number(match[3]), Number(match[2]), Number(match[1]));
  return null;
}

/** Absolute calendar-day distance between two YYYY-MM-DD dates. */
export function daysBetween(a: string, b: string): number {
  const at = (iso: string): number => {
    const [year, month, day] = iso.split("-").map(Number);
    return Date.UTC(year, month - 1, day) / 86_400_000;
  };
  return Math.abs(at(a) - at(b));
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------
function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; }
      else if (ch === '"') quoted = false;
      else current += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) { cells.push(current); current = ""; }
    else current += ch;
  }
  cells.push(current);
  return cells;
}

/** Header row plus data rows, comma / semicolon / tab. Empty text is no rows. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const lines = String(text ?? "").split(/\r?\n/u).filter(line => line.trim().length > 0);
  if (lines.length < 2) return [];
  const headerLine = lines[0];
  const delimiter = headerLine.includes("\t") ? "\t" : headerLine.includes(";") ? ";" : ",";
  const header = splitCsvLine(headerLine, delimiter).map(cell => cell.trim());
  return lines.slice(1).map(line => {
    const cells = splitCsvLine(line, delimiter);
    const row: Record<string, string> = {};
    header.forEach((name, index) => { if (name) row[name] = (cells[index] ?? "").trim(); });
    return row;
  });
}

// ---------------------------------------------------------------------------
// Field aliases (Arabic and English headers)
// ---------------------------------------------------------------------------
const FIELD_ALIASES: Record<string, string[]> = {
  date: ["date", "transaction_date", "invoice_date", "bill_date", "expense_date", "posted_at", "value_date", "التاريخ", "تاريخ الحركة", "تاريخ الفاتورة"],
  amount: ["amount", "total", "net", "value", "paid", "المبلغ", "الإجمالي", "الاجمالي", "الصافي", "القيمة"],
  party: ["vendor", "customer", "contact", "party", "supplier", "client", "name", "المورد", "العميل", "الجهة", "الاسم"],
  description: ["description", "memo", "notes", "details", "البيان", "الوصف", "ملاحظات", "التفاصيل"],
  reference: ["reference", "invoice_number", "bill_number", "doc_number", "number", "المرجع", "رقم الفاتورة", "رقم المستند"],
  documentId: ["transaction_id", "txn_id", "document_id", "entry_id", "invoice_id", "bill_id", "expense_id", "journal_id", "معرف الحركة", "معرف المستند"],
  direction: ["type", "direction", "transaction_type", "kind", "النوع", "الاتجاه", "نوع الحركة"],
  currency: ["currency", "currency_code", "العملة", "رمز العملة"],
  hasAttachment: ["has_attachment", "attachment_count", "attachments", "attachment", "has_attachments", "المرفقات", "مرفق", "عدد المرفقات"],
  status: ["status", "الحالة"],
  source: ["source", "bank", "account", "account_name", "المصدر", "البنك", "الحساب"],
  fee: ["fee", "fees", "processing_fee", "الرسوم", "عمولة"],
  netAmount: ["net_amount", "net_total", "payout", "settlement_amount", "صافي التحويل", "المبلغ الصافي"],
  credit: ["credit", "credit_amount", "deposit", "deposits", "paid_in", "دائن", "إيداع", "ايداع", "مودع"],
  debit: ["debit", "debit_amount", "withdrawal", "withdrawals", "paid_out", "مدين", "سحب", "مسحوب", "صرف"],
  file: ["file", "filename", "file_name", "path", "receipt", "الملف", "اسم الملف", "المسار", "الإيصال"],
};

const normalizeKey = (key: string): string => key.trim().toLowerCase().replace(/[\s_-]+/gu, "");
const ALIAS_INDEX: Map<string, string> = new Map(
  Object.entries(FIELD_ALIASES).flatMap(([field, aliases]) => aliases.map(alias => [normalizeKey(alias), field] as [string, string])),
);

function pickField(row: Record<string, unknown>, field: string): unknown {
  for (const [key, value] of Object.entries(row)) {
    if (ALIAS_INDEX.get(normalizeKey(key)) === field && value !== null && value !== undefined && String(value).trim() !== "") return value;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Direction
// ---------------------------------------------------------------------------
export type Direction = "in" | "out";

const IN_WORDS = [
  "in", "invoice", "invoices", "customer_payment", "payment_received", "deposit", "credit",
  "sale", "sales", "sales_invoice", "receipt", "قبض", "ايداع", "إيداع", "فاتورة بيع", "مبيعات", "تحصيل", "دائن",
];
const OUT_WORDS = [
  "out", "expense", "expenses", "bill", "bills", "purchase", "purchases", "vendor_payment",
  "payment", "withdrawal", "debit", "purchase_invoice", "مصروف", "مصروفات", "مشتريات", "فاتورة مشتريات",
  "صرف", "سداد", "سحب", "مدين", "دفع",
];
const compactWord = (value: string): string => value.replace(/[\s_-]+/gu, "");
const IN_KEYS = new Set(IN_WORDS.map(compactWord));
const OUT_KEYS = new Set(OUT_WORDS.map(compactWord));

function directionWord(value: unknown): Direction | null {
  const text = normalizeDigitsText(String(value ?? "")).trim().toLowerCase();
  if (!text) return null;
  const key = compactWord(text);
  if (IN_KEYS.has(key)) return "in";
  if (OUT_KEYS.has(key)) return "out";
  if (/(?:refund|استرداد|مرتجع)/u.test(text)) return "out";
  return null;
}

// ---------------------------------------------------------------------------
// Ledger rows
// ---------------------------------------------------------------------------
export interface LedgerRow {
  /** Source line (1-based; a CSV header is line 1, so data starts at 2). */
  line: number;
  /** Explicit transaction/document id, when the export carries one. */
  documentId: string | null;
  date: string | null;
  party: string | null;
  description: string | null;
  reference: string | null;
  direction: Direction | null;
  /** Absolute amount, EGP. null means the data did not give it; it is never 0. */
  amount: number | null;
  currency: string | null;
  /** true / false / null when the ledger does not say. */
  hasAttachment: boolean | null;
  status: string | null;
  /** Why the row stays out of the reconciliation, or null when it is in. */
  excluded: string | null;
}

export interface Period {
  from: string;
  to: string;
}

function parseAttachment(value: unknown): boolean | null {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  if (typeof value === "boolean") return value;
  const text = normalizeDigitsText(String(value)).trim().toLowerCase();
  if (["true", "yes", "y", "1", "نعم", "موجود"].includes(text)) return true;
  if (["false", "no", "n", "0", "لا", "مفيش", "غير موجود"].includes(text)) return false;
  const count = Number(text);
  return Number.isFinite(count) ? count > 0 : null;
}

const CURRENCY_WORDS: Array<[RegExp, string]> = [
  [/^(?:egp|le|l\.e\.?|جنيه(?:\s+مصري)?|ج\.م\.?|الجنيه(?:\s+المصري)?|egyptian pound)$/u, "EGP"],
  [/^(?:usd|us\$|\$|dollars?|دولار)$/u, "USD"],
  [/^(?:eur|€|euros?|يورو)$/u, "EUR"],
  [/^(?:gbp|£|pounds? sterling|جنيه إسترليني)$/u, "GBP"],
  [/^(?:sar|ريال سعودي)$/u, "SAR"],
  [/^(?:aed|درهم إماراتي)$/u, "AED"],
];

function normalizeCurrency(value: unknown): string | null {
  const text = textOrNull(value);
  if (!text) return null;
  const lower = text.toLowerCase().replace(/\s+/gu, " ").trim();
  for (const [pattern, code] of CURRENCY_WORDS) if (pattern.test(lower)) return code;
  // A bare three-letter code is a currency; anything else is kept as written so
  // the row is excluded and named rather than assumed to be EGP.
  return /^[A-Za-z]{3}$/u.test(text) ? text.toUpperCase() : text.toUpperCase().slice(0, 12);
}

export function normalizeLedgerRow(raw: Record<string, unknown>, line: number, period: Period): LedgerRow {
  const get = (field: string): unknown => pickField(raw, field);
  const signed = parseAmount(get("amount"));
  const typeText = get("direction");
  const direction = directionWord(typeText) ?? (signed !== null && signed < 0 ? "out" : null);
  const date = parseIsoDate(get("date"));
  const currency = normalizeCurrency(get("currency"));
  const status = textOrNull(get("status"));
  let excluded: string | null = null;
  if (date !== null && (date < period.from || date > period.to)) excluded = "خارج الفترة";
  else if (currency !== null && currency !== CURRENCY) excluded = "عملة غير " + CURRENCY;
  else if (status !== null && /^(?:draft|void|cancell?ed|مسودة|ملغاة|ملغي)$/iu.test(status)) excluded = "مسودة أو ملغاة";
  return {
    line,
    documentId: textOrNull(get("documentId")),
    date,
    party: textOrNull(get("party")),
    description: textOrNull(get("description")),
    reference: textOrNull(get("reference")),
    direction,
    amount: signed === null ? null : Math.abs(signed),
    currency,
    hasAttachment: parseAttachment(get("hasAttachment")),
    status,
    excluded,
  };
}

// ---------------------------------------------------------------------------
// Settlement rows (bank / statement)
// ---------------------------------------------------------------------------
export interface SettlementRow {
  line: number;
  date: string | null;
  /** Absolute amount as the statement shows it, EGP. */
  amount: number | null;
  direction: Direction | null;
  reference: string | null;
  party: string | null;
  description: string | null;
  currency: string | null;
  fee: number | null;
  /** amount minus fee (or the statement's own net column). null when unknown. */
  net: number | null;
  source: string | null;
  excluded: string | null;
}

export function normalizeSettlementRow(raw: Record<string, unknown>, line: number, period: Period): SettlementRow {
  const get = (field: string): unknown => pickField(raw, field);
  const explicit = parseAmount(get("amount"));
  const credit = parseAmount(get("credit"));
  const debit = parseAmount(get("debit"));
  // A statement with debit/credit columns: credit is money in, debit money out.
  const signed = explicit !== null ? explicit
    : credit !== null || debit !== null ? (credit ?? 0) - Math.abs(debit ?? 0)
      : null;
  const direction = directionWord(get("direction")) ?? (signed === null ? null : signed < 0 ? "out" : "in");
  const amount = signed === null ? null : Math.abs(signed);
  const fee = parseAmount(get("fee"));
  const statedNet = parseAmount(get("netAmount"));
  const net = statedNet !== null ? Math.abs(statedNet)
    : amount === null ? null
      : fee === null ? amount : fromMinor(toMinor(amount) - toMinor(Math.abs(fee)));
  const date = parseIsoDate(get("date"));
  const currency = normalizeCurrency(get("currency"));
  let excluded: string | null = null;
  if (date !== null && (date < period.from || date > period.to)) excluded = "خارج الفترة";
  else if (currency !== null && currency !== CURRENCY) excluded = "عملة غير " + CURRENCY;
  return {
    line,
    date,
    amount,
    direction,
    reference: textOrNull(get("reference")),
    party: textOrNull(get("party")),
    description: textOrNull(get("description")),
    currency,
    fee,
    net,
    source: textOrNull(get("source")),
    excluded,
  };
}

// ---------------------------------------------------------------------------
// Receipt rows (owner uploads)
// ---------------------------------------------------------------------------
export interface ReceiptRow {
  line: number;
  date: string | null;
  party: string | null;
  amount: number | null;
  currency: string | null;
  file: string | null;
}

export function normalizeReceiptRow(raw: Record<string, unknown>, line: number): ReceiptRow {
  const get = (field: string): unknown => pickField(raw, field);
  const amount = parseAmount(get("amount"));
  return {
    line,
    date: parseIsoDate(get("date")),
    party: textOrNull(get("party")),
    amount: amount === null ? null : Math.abs(amount),
    currency: normalizeCurrency(get("currency")),
    file: textOrNull(get("file")),
  };
}

// ---------------------------------------------------------------------------
// Duplicates: same party, same amount, within the window
// ---------------------------------------------------------------------------
export interface DuplicatePair {
  aLine: number;
  bLine: number;
  aId: string | null;
  bId: string | null;
  party: string;
  amount: number;
  daysApart: number;
  aDate: string;
  bDate: string;
}

/** Case, harakat, tatweel and alef/yaa/taa-marbuta variants folded for comparison. */
export function normalizeParty(value: string | null): string | null {
  if (!value) return null;
  const text = value.normalize("NFKC").toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا").replace(/ى/gu, "ي").replace(/ة/gu, "ه")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/gu, " ");
  return text || null;
}

export function findDuplicates(rows: LedgerRow[], thresholds: Thresholds): DuplicatePair[] {
  const usable = rows.filter(row => row.excluded === null && row.amount !== null && row.date !== null && normalizeParty(row.party));
  const byParty = new Map<string, LedgerRow[]>();
  for (const row of usable) {
    const key = normalizeParty(row.party)!;
    const list = byParty.get(key);
    if (list) list.push(row); else byParty.set(key, [row]);
  }
  const pairs: DuplicatePair[] = [];
  for (const group of byParty.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i], b = group[j];
        if (a.documentId && b.documentId && a.documentId === b.documentId) continue; // splits of one document
        if (Math.abs(a.amount! - b.amount!) > thresholds.duplicateAmountToleranceEgp) continue;
        const daysApart = daysBetween(a.date!, b.date!);
        if (daysApart > thresholds.duplicateWindowDays) continue;
        pairs.push({
          aLine: a.line, bLine: b.line, aId: a.documentId, bId: b.documentId,
          party: a.party!, amount: a.amount!, daysApart, aDate: a.date!, bDate: b.date!,
        });
      }
    }
  }
  return pairs.sort((a, b) => a.aDate.localeCompare(b.aDate) || a.aLine - b.aLine || b.bLine - a.bLine);
}

// ---------------------------------------------------------------------------
// Settlement reconciliation (net to net, one to one)
// ---------------------------------------------------------------------------
export type SettlementStatus =
  | "matched" | "matched_reference" | "rounding" | "amount_difference"
  | "date_mismatch" | "missing_in_ledger";

export interface SettlementMatch {
  status: SettlementStatus;
  settlement: SettlementRow;
  ledger: LedgerRow | null;
  /** settlement.net minus the ledger amount, EGP. null when either side is missing. */
  delta: number | null;
}

export interface Reconciliation {
  matches: SettlementMatch[];
  /** Ledger rows with an amount and a direction that no settlement matched. */
  unmatchedLedger: LedgerRow[];
  /** In-period ledger rows that cannot be matched because the data lacks a field. */
  unusableLedger: LedgerRow[];
}

const sameReference = (a: string | null, b: string | null): boolean =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

export function reconcileSettlements(
  ledger: LedgerRow[], settlements: SettlementRow[], thresholds: Thresholds,
): Reconciliation {
  const candidates = ledger.filter(row => row.excluded === null && row.amount !== null && row.direction !== null);
  const unusable = ledger.filter(row => row.excluded === null && (row.amount === null || row.direction === null));
  const used = new Set<number>();
  const open = settlements.filter(row => row.excluded === null && row.net !== null && row.direction !== null);
  const results = new Map<number, SettlementMatch>();

  const dateGap = (settlement: SettlementRow, row: LedgerRow): number =>
    settlement.date && row.date ? daysBetween(settlement.date, row.date) : Number.MAX_SAFE_INTEGER;

  // Best candidate for one settlement under a predicate: closest date, then
  // smallest delta, then lowest source line. Deterministic by construction.
  const pick = (settlement: SettlementRow, test: (row: LedgerRow, delta: number) => boolean): { row: LedgerRow; delta: number } | null => {
    let best: { row: LedgerRow; delta: number } | null = null;
    for (const row of candidates) {
      if (used.has(row.line) || row.direction !== settlement.direction) continue;
      const delta = fromMinor(toMinor(settlement.net!) - toMinor(row.amount!));
      if (!test(row, delta)) continue;
      if (!best) { best = { row, delta }; continue; }
      const gap = dateGap(settlement, row), bestGap = dateGap(settlement, best.row);
      if (gap < bestGap
        || (gap === bestGap && Math.abs(delta) < Math.abs(best.delta))
        || (gap === bestGap && Math.abs(delta) === Math.abs(best.delta) && row.line < best.row.line)) {
        best = { row, delta };
      }
    }
    return best;
  };

  const withinWindow = (settlement: SettlementRow, row: LedgerRow): boolean =>
    !!settlement.date && !!row.date && daysBetween(settlement.date, row.date) <= thresholds.settlementDateWindowDays;
  const sameMoney = (delta: number): boolean => Math.abs(delta) <= thresholds.settlementToleranceEgp;
  const sameParty = (settlement: SettlementRow, row: LedgerRow): boolean => {
    const a = normalizeParty(settlement.party), b = normalizeParty(row.party);
    return !!a && !!b && a === b;
  };

  // One pass at a time: a reference match always wins over a date guess.
  const passes: Array<{ status: SettlementStatus; test: (settlement: SettlementRow, row: LedgerRow, delta: number) => boolean }> = [
    // 1. Same reference and same amount: the document was paid, whatever the date.
    { status: "matched_reference", test: (settlement, row, delta) => sameReference(settlement.reference, row.reference) && sameMoney(delta) },
    // 2. Same amount inside the date window.
    { status: "matched", test: (settlement, row, delta) => sameMoney(delta) && withinWindow(settlement, row) },
    // 3. Same reference, amount differs: a named delta.
    { status: "amount_difference", test: (settlement, row, delta) => sameReference(settlement.reference, row.reference) && !sameMoney(delta) },
    // 4. Same party inside the window, amount differs: a named delta.
    { status: "amount_difference", test: (settlement, row, delta) => sameParty(settlement, row) && withinWindow(settlement, row) && !sameMoney(delta) },
    // 5. Same amount, date outside the window (or unavailable).
    { status: "date_mismatch", test: (_settlement, _row, delta) => sameMoney(delta) },
  ];
  for (const pass of passes) {
    for (const settlement of open) {
      if (results.has(settlement.line)) continue;
      const found = pick(settlement, (row, delta) => pass.test(settlement, row, delta));
      if (!found) continue;
      used.add(found.row.line);
      const status: SettlementStatus = pass.status === "matched" && Math.abs(found.delta) > 0 ? "rounding" : pass.status;
      results.set(settlement.line, { status, settlement, ledger: found.row, delta: found.delta });
    }
  }
  for (const settlement of open) {
    if (!results.has(settlement.line)) results.set(settlement.line, { status: "missing_in_ledger", settlement, ledger: null, delta: null });
  }
  return {
    matches: [...results.values()].sort((a, b) => a.settlement.line - b.settlement.line),
    unmatchedLedger: candidates.filter(row => !used.has(row.line)).sort((a, b) => a.line - b.line),
    unusableLedger: unusable.sort((a, b) => a.line - b.line),
  };
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------
export type ReceiptStatus = "on_file_ledger" | "on_file_upload" | "missing" | "unverified" | "unavailable";

export interface ReceiptCheck {
  ledgerLine: number;
  documentId: string | null;
  party: string | null;
  date: string | null;
  amount: number | null;
  status: ReceiptStatus;
  matchedReceipt: ReceiptRow | null;
  detail: string;
}

export function checkReceipts(
  ledger: LedgerRow[], receipts: ReceiptRow[], thresholds: Thresholds,
): ReceiptCheck[] {
  const expenses = ledger.filter(row =>
    row.excluded === null && row.direction === "out" && row.amount !== null && row.amount > thresholds.receiptRequiredAboveEgp);
  const usableReceipts = receipts.filter(receipt => receipt.amount !== null && (receipt.currency === null || receipt.currency === CURRENCY));
  const used = new Set<number>();
  return expenses.map(row => {
    const base = { ledgerLine: row.line, documentId: row.documentId, party: row.party, date: row.date, amount: row.amount };
    if (row.hasAttachment === true) {
      return { ...base, status: "on_file_ledger" as const, matchedReceipt: null, detail: "مرفق موجود على الحركة في الدفتر" };
    }
    if (row.date === null) {
      return { ...base, status: "unverified" as const, matchedReceipt: null, detail: "تاريخ المصروف غير متاح: مش هأكد الإيصال من غير تاريخ" };
    }
    let best: ReceiptRow | null = null;
    for (const receipt of usableReceipts) {
      if (used.has(receipt.line)) continue;
      if (Math.abs(receipt.amount! - row.amount!) > thresholds.receiptAmountToleranceEgp) continue;
      if (receipt.date && daysBetween(receipt.date, row.date) > thresholds.receiptDateWindowDays) continue;
      if (!best || Math.abs(receipt.amount! - row.amount!) < Math.abs(best.amount! - row.amount!)) best = receipt;
    }
    if (best) {
      used.add(best.line);
      return { ...base, status: "on_file_upload" as const, matchedReceipt: best, detail: "إيصال مرفوع مطابق بالمبلغ والتاريخ" };
    }
    if (!receipts.length) {
      return { ...base, status: "unverified" as const, matchedReceipt: null, detail: "مفيش إيصالات مرفوعة: الحالة غير مؤكدة، مش «ناقص»" };
    }
    return { ...base, status: "missing" as const, matchedReceipt: null, detail: "مفيش إيصال مطابق بين المرفوعات" };
  });
}

// ---------------------------------------------------------------------------
// Balances: only what the owner states, only compared
// ---------------------------------------------------------------------------
export type BalanceStatus = "matched" | "difference" | "unavailable";

export interface BalanceCheck {
  account: string | null;
  opening: number | null;
  closing: number | null;
  /** Net of the statement rows, EGP. null when a row's amount is unknown. */
  movement: number | null;
  expectedClosing: number | null;
  delta: number | null;
  status: BalanceStatus;
  detail: string;
}

function checkBalances(
  balances: { opening?: unknown; closing?: unknown; account?: unknown } | undefined,
  settlements: SettlementRow[], thresholds: Thresholds,
): BalanceCheck {
  const account = textOrNull(balances?.account);
  const opening = parseAmount(balances?.opening);
  const closing = parseAmount(balances?.closing);
  const stated = (value: unknown): boolean => value !== undefined && value !== null && String(value).trim() !== "";
  const included = settlements.filter(row => row.excluded === null);
  const complete = included.length > 0 && included.every(row => row.net !== null && row.direction !== null);
  const movement = complete
    ? fromMinor(included.reduce((sum, row) => sum + toMinor(row.direction === "in" ? row.net! : -row.net!), 0))
    : null;
  const expectedClosing = opening !== null && movement !== null ? fromMinor(toMinor(opening) + toMinor(movement)) : null;
  const delta = closing !== null && expectedClosing !== null ? fromMinor(toMinor(closing) - toMinor(expectedClosing)) : null;
  const status: BalanceStatus = opening === null || closing === null || expectedClosing === null
    ? "unavailable"
    : delta !== null && Math.abs(delta) > thresholds.settlementToleranceEgp ? "difference" : "matched";
  const detail = status === "unavailable"
    ? (opening === null && stated(balances?.opening) ? "الرصيد الافتتاحي المقدّم مش رقم مقروء"
      : closing === null && stated(balances?.closing) ? "الرصيد الختامي المقدّم مش رقم مقروء"
        : opening !== null && closing !== null ? "حركة الكشف ناقصة (فيه سطر من غير مبلغ)، فالمتوقع ختامي غير متاح"
          : "الرصيد غير متاح — مفيش رصيد مقدّم، ومش هفترضه صفر")
    : status === "difference"
      ? "فرق بين الرصيد الختامي المعلن والرصيد المحسوب من حركة الكشف"
      : "الرصيد الختامي المعلن يطابق الافتتاحي + حركة الكشف";
  return { account, opening, closing, movement, expectedClosing, delta, status, detail };
}

// ---------------------------------------------------------------------------
// Checklist
// ---------------------------------------------------------------------------
export type ChecklistStatus = "ok" | "needs_attention" | "unavailable" | "not_included";

export interface ChecklistItem {
  id: string;
  label: string;
  status: ChecklistStatus;
  count: number | null;
  detail: string;
  gaps: string[];
}

export interface AttentionCheck {
  uncategorized: number | null;
  unreconciled: number | null;
  accounts: string[];
  source: "owner" | "unavailable";
}

export interface ClosePrepCounts {
  ledgerRows: number;
  ledgerRowsIncluded: number;
  settlements: number;
  settlementsIncluded: number;
  matched: number;
  amountDifferences: number;
  dateMismatches: number;
  missingInLedger: number;
  missingInSettlement: number;
  duplicatePairs: number;
  receiptsMissing: number;
  receiptsUnverified: number;
  excludedRows: number;
  rowsWithoutAmount: number;
}

export interface ClosePrep {
  tenantSlug: string;
  period: Period;
  preparedOn: string;
  status: typeof CLOSE_PREP_STATUS;
  /** Always false: nothing in this skill writes to an external system. */
  externalWrite: false;
  currency: typeof CURRENCY;
  timeZone: typeof TIME_ZONE;
  thresholds: Thresholds;
  ledger: LedgerRow[];
  settlements: SettlementRow[];
  receipts: ReceiptRow[];
  reconciliation: Reconciliation;
  duplicates: DuplicatePair[];
  receiptChecks: ReceiptCheck[];
  balances: BalanceCheck;
  attention: AttentionCheck;
  checklist: ChecklistItem[];
  counts: ClosePrepCounts;
  /** Every named gap, with its exact count. */
  gaps: string[];
}

export interface ClosePrepInput {
  tenantSlug: string;
  period: { from: string; to: string };
  ledger?: Array<Record<string, unknown>> | string;
  settlements?: Array<Record<string, unknown>> | string;
  receipts?: Array<Record<string, unknown>> | string;
  balances?: { opening?: unknown; closing?: unknown; account?: unknown };
  attention?: { uncategorized?: unknown; unreconciled?: unknown; accounts?: unknown };
  thresholds?: Partial<Thresholds>;
  now: Date;
}

function resolveThresholds(input: Partial<Thresholds> | undefined): Thresholds {
  const resolved: Thresholds = { ...DEFAULT_THRESHOLDS };
  if (!input) return resolved;
  for (const key of Object.keys(DEFAULT_THRESHOLDS) as Array<keyof Thresholds>) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new MonthEndInputError("invalid_threshold:" + key);
    if (key.endsWith("Days") && !Number.isInteger(value)) throw new MonthEndInputError("invalid_threshold:" + key);
    resolved[key] = value;
  }
  return resolved;
}

function rowsFrom(value: unknown): { rows: Array<Record<string, unknown>>; csv: boolean } {
  if (typeof value === "string") return { rows: parseCsv(value), csv: true };
  if (Array.isArray(value)) {
    return { rows: value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row)), csv: false };
  }
  return { rows: [], csv: false };
}

function countOrNull(value: unknown): number | null {
  const parsed = parseAmount(value);
  return parsed !== null && parsed >= 0 && Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function cappedList(items: string[], cap = 3): string {
  if (!items.length) return "";
  return " (" + items.slice(0, cap).join("، ") + (items.length > cap ? " وغيرها" : "") + ")";
}

function daysLabel(days: number): string {
  if (days === 0) return "نفس اليوم";
  if (days === 1) return "يوم واحد";
  if (days === 2) return "يومين";
  if (days >= 3 && days <= 10) return days + " أيام";
  return days + " يوم";
}

function namedGap(label: string, count: number, examples: string[] = []): string {
  return label + ": " + count + cappedList(examples);
}

function attentionCheck(input: ClosePrepInput["attention"]): AttentionCheck {
  const accounts = Array.isArray(input?.accounts)
    ? input.accounts.filter((entry): entry is string => typeof entry === "string").map(entry => entry.slice(0, 80)).slice(0, 20)
    : [];
  const uncategorized = countOrNull(input?.uncategorized);
  const unreconciled = countOrNull(input?.unreconciled);
  return {
    uncategorized, unreconciled, accounts,
    source: uncategorized === null && unreconciled === null ? "unavailable" : "owner",
  };
}

export function assembleClosePrep(input: ClosePrepInput): ClosePrep {
  assertTenant(input.tenantSlug);
  const from = parseIsoDate(input.period?.from);
  const to = parseIsoDate(input.period?.to);
  if (!from || !to || from > to) throw new MonthEndInputError("invalid_period");
  const period = { from, to };
  const thresholds = resolveThresholds(input.thresholds);
  const now = input.now ?? new Date();
  const gaps: string[] = [];

  const ledgerSource = rowsFrom(input.ledger);
  const settlementSource = rowsFrom(input.settlements);
  const receiptSource = rowsFrom(input.receipts);
  if (ledgerSource.rows.length > MAX_ROWS) gaps.push(namedGap("سطور دفتر فوق الحد ولم تُقرأ", ledgerSource.rows.length - MAX_ROWS));
  if (settlementSource.rows.length > MAX_ROWS) gaps.push(namedGap("سطور تسويات فوق الحد ولم تُقرأ", settlementSource.rows.length - MAX_ROWS));

  const ledger = ledgerSource.rows.slice(0, MAX_ROWS)
    .map((row, index) => normalizeLedgerRow(row, index + (ledgerSource.csv ? 2 : 1), period));
  const settlements = settlementSource.rows.slice(0, MAX_ROWS)
    .map((row, index) => normalizeSettlementRow(row, index + (settlementSource.csv ? 2 : 1), period));
  const receipts = receiptSource.rows.map((row, index) => normalizeReceiptRow(row, index + (receiptSource.csv ? 2 : 1)));

  const reconciliation = reconcileSettlements(ledger, settlements, thresholds);
  const duplicates = findDuplicates(ledger, thresholds);
  const receiptChecks = checkReceipts(ledger, receipts, thresholds);
  const balances = checkBalances(input.balances, settlements, thresholds);
  const attention = attentionCheck(input.attention);

  const matches = reconciliation.matches;
  const amountDifferences = matches.filter(match => match.status === "amount_difference").length;
  const dateMismatches = matches.filter(match => match.status === "date_mismatch").length;
  const missingInLedger = matches.filter(match => match.status === "missing_in_ledger").length;
  const missingInSettlement = reconciliation.unmatchedLedger.length;
  const matchedCount = matches.filter(match => ["matched", "matched_reference", "rounding"].includes(match.status)).length;
  const receiptsMissing = receiptChecks.filter(check => check.status === "missing").length;
  const receiptsUnverified = receiptChecks.filter(check => check.status === "unverified").length;

  const ledgerIncluded = ledger.filter(row => row.excluded === null);
  const settlementsIncluded = settlements.filter(row => row.excluded === null);

  // -- named gaps -----------------------------------------------------------
  const excludedRows = [...ledger, ...settlements].filter(row => row.excluded !== null);
  if (excludedRows.length) {
    gaps.push(namedGap("سطور مستبعدة من المطابقة", excludedRows.length,
      excludedRows.slice(0, 3).map(row => "سطر " + row.line + ": " + row.excluded)));
  }
  const noAmount = ledgerIncluded.filter(row => row.amount === null);
  if (noAmount.length) gaps.push(namedGap("سطور دفتر من غير مبلغ", noAmount.length, noAmount.map(row => "سطر " + row.line)));
  const noDate = ledgerIncluded.filter(row => row.date === null);
  if (noDate.length) gaps.push(namedGap("سطور دفتر من غير تاريخ", noDate.length, noDate.map(row => "سطر " + row.line)));
  const noDirection = ledgerIncluded.filter(row => row.direction === null && row.amount !== null);
  if (noDirection.length) gaps.push(namedGap("سطور دفتر من غير نوع حركة (مدين/دائن)", noDirection.length, noDirection.map(row => "سطر " + row.line)));
  const noParty = ledgerIncluded.filter(row => normalizeParty(row.party) === null);
  if (noParty.length) gaps.push(namedGap("سطور دفتر من غير اسم جهة", noParty.length, noParty.map(row => "سطر " + row.line)));
  const settlementNoAmount = settlementsIncluded.filter(row => row.net === null);
  if (settlementNoAmount.length) gaps.push(namedGap("سطور كشف من غير مبلغ صافي", settlementNoAmount.length, settlementNoAmount.map(row => "سطر " + row.line)));
  if (missingInLedger) gaps.push(namedGap("تسويات في الكشف من غير مقابل في الدفتر", missingInLedger));
  if (missingInSettlement) gaps.push(namedGap("حركات في الدفتر من غير مقابل في الكشف", missingInSettlement, reconciliation.unmatchedLedger.map(row => "سطر " + row.line)));
  if (amountDifferences) gaps.push(namedGap("فروق مبلغ بين الكشف والدفتر", amountDifferences));
  if (dateMismatches) gaps.push(namedGap("مطابقات بتاريخ بعيد عن النافذة", dateMismatches));
  if (duplicates.length) gaps.push(namedGap("أزواج ممكن تكون مكررة", duplicates.length));
  if (receiptsMissing) gaps.push(namedGap("مصروفات من غير إيصال", receiptsMissing));
  if (receiptsUnverified) gaps.push(namedGap("مصروفات حالة إيصالها غير مؤكدة", receiptsUnverified));
  if (balances.status === "unavailable") gaps.push("الرصيد: " + NOT_AVAILABLE);
  if (balances.status === "difference") gaps.push("فرق رصيد الكشف: " + formatEgp(balances.delta));
  if (attention.source === "unavailable") gaps.push("عدد الحركات غير المصنفة أو غير المطابقة في الدفتر: " + NOT_AVAILABLE);
  if (ledger.length === 0) gaps.push("مفيش سطور دفتر مقدمة");
  if (settlements.length === 0) gaps.push("مفيش سطور كشف/تسويات مقدمة");
  if (receipts.length === 0 && receiptChecks.length > 0) gaps.push("مفيش إيصالات مرفوعة");
  const foreignReceipts = receipts.filter(row => row.currency !== null && row.currency !== CURRENCY);
  if (foreignReceipts.length) {
    gaps.push(namedGap("إيصالات بعملة غير " + CURRENCY + " لم تُستخدم", foreignReceipts.length,
      foreignReceipts.map(row => receiptLabel(row) + " (" + row.currency + ")")));
  }

  // -- checklist ------------------------------------------------------------
  const checklist: ChecklistItem[] = [
    {
      id: "period", label: "الفترة", status: "ok", count: null,
      detail: "من " + period.from + " إلى " + period.to + " (توقيت القاهرة)", gaps: [],
    },
    {
      id: "ledger_source", label: "الدفتر المحاسبي", status: ledger.length ? "ok" : "unavailable",
      count: ledger.length,
      detail: ledger.length
        ? ledger.length + " سطر (" + ledgerIncluded.length + " داخل المطابقة؛ تصدير CSV من الدفتر)"
        : "مفيش سطور دفتر: ارفع CSV من الدفتر أو دفترة",
      gaps: noAmount.length ? [noAmount.length + " سطر من غير مبلغ"] : [],
    },
    {
      id: "settlement_source", label: "كشف البنك / التسويات", status: settlements.length ? "ok" : "unavailable",
      count: settlements.length,
      detail: settlements.length
        ? settlements.length + " حركة (" + settlementsIncluded.length + " داخل المطابقة)"
        : "مفيش كشف: ارفع كشف حساب بنكي CSV (تاريخ، مدين/دائن أو مبلغ)",
      gaps: [],
    },
    {
      id: "attention", label: "حركات محتاجة تصنيف أو مطابقة في الدفتر",
      status: (attention.uncategorized ?? 0) > 0 || (attention.unreconciled ?? 0) > 0 ? "needs_attention"
        : attention.uncategorized === null || attention.unreconciled === null ? "unavailable" : "ok",
      // A lower bound: the two counts can overlap, so they are never summed.
      count: attention.uncategorized === null && attention.unreconciled === null ? null
        : Math.max(attention.uncategorized ?? 0, attention.unreconciled ?? 0),
      detail: "غير مصنفة: " + (attention.uncategorized === null ? NOT_AVAILABLE : attention.uncategorized) +
        " · غير مطابقة: " + (attention.unreconciled === null ? NOT_AVAILABLE : attention.unreconciled) +
        (attention.source === "unavailable" ? " — العدد من شاشة الدفتر أو CSV" : ""),
      gaps: [],
    },
    {
      id: "settlement_reconciliation", label: "مطابقة التسويات مع الدفتر",
      status: !settlementsIncluded.length || !ledgerIncluded.length ? "unavailable"
        : amountDifferences + dateMismatches + missingInLedger + missingInSettlement > 0 ? "needs_attention" : "ok",
      count: amountDifferences + dateMismatches + missingInLedger + missingInSettlement,
      detail: "مطابق " + matchedCount + " · فرق مبلغ " + amountDifferences + " · تاريخ بعيد " + dateMismatches +
        " · ناقص في الدفتر " + missingInLedger + " · ناقص في الكشف " + missingInSettlement,
      gaps: [],
    },
    {
      id: "duplicates", label: "اشتباه تكرار",
      status: duplicates.length ? "needs_attention" : "ok", count: duplicates.length,
      detail: duplicates.length
        ? duplicates.length + " زوج بنفس الجهة والمبلغ خلال " + daysLabel(thresholds.duplicateWindowDays)
        : "مفيش أزواج مطابقة في النافذة — النافذة فلتر مش ضمان",
      gaps: [],
    },
    {
      id: "receipts", label: "الإيصالات",
      status: !receiptChecks.length ? "ok" : receiptsMissing ? "needs_attention" : receiptsUnverified ? "unavailable" : "ok",
      count: receiptsMissing + receiptsUnverified,
      detail: "ناقص " + receiptsMissing + " · غير مؤكد " + receiptsUnverified + " · إيصالات مرفوعة " + receipts.length,
      gaps: [],
    },
    {
      id: "balances", label: "رصيد الكشف", status: balances.status === "difference" ? "needs_attention" : balances.status === "matched" ? "ok" : "unavailable",
      count: null, detail: balances.detail + (balances.status !== "unavailable" ? " · افتتاحي " + formatEgp(balances.opening) + " · ختامي " + formatEgp(balances.closing) : ""),
      gaps: balances.status === "unavailable" ? ["الرصيد " + NOT_AVAILABLE]
        : balances.status === "difference" ? ["فرق " + formatEgp(balances.delta)] : [],
    },
    {
      id: "excluded_rows", label: "سطور مستبعدة أو ناقصة البيانات",
      status: excludedRows.length || noAmount.length || noDate.length || noDirection.length ? "needs_attention" : "ok",
      count: excludedRows.length + noAmount.length + noDate.length + noDirection.length,
      detail: "مستبعدة " + excludedRows.length + " · بلا مبلغ " + noAmount.length + " · بلا تاريخ " + noDate.length + " · بلا نوع " + noDirection.length,
      gaps: [],
    },
    {
      id: "payroll", label: "المرتبات", status: "not_included", count: null,
      detail: "المرتبات ليها مهارتها (`payroll-eg`)؛ تحضير القفل ده مابيطابقش المرتبات", gaps: [],
    },
  ];

  return {
    tenantSlug: input.tenantSlug,
    period,
    preparedOn: cairoDate(now),
    status: CLOSE_PREP_STATUS,
    externalWrite: false,
    currency: CURRENCY,
    timeZone: TIME_ZONE,
    thresholds,
    ledger,
    settlements,
    receipts,
    reconciliation,
    duplicates,
    receiptChecks,
    balances,
    attention,
    checklist,
    counts: {
      ledgerRows: ledger.length,
      ledgerRowsIncluded: ledgerIncluded.length,
      settlements: settlements.length,
      settlementsIncluded: settlementsIncluded.length,
      matched: matchedCount,
      amountDifferences,
      dateMismatches,
      missingInLedger,
      missingInSettlement,
      duplicatePairs: duplicates.length,
      receiptsMissing,
      receiptsUnverified,
      excludedRows: excludedRows.length,
      rowsWithoutAmount: noAmount.length,
    },
    gaps,
  };
}

// ---------------------------------------------------------------------------
// Rendering (MSA for the document, Egyptian Arabic for speech)
// ---------------------------------------------------------------------------
const STATUS_LABELS: Record<SettlementStatus, string> = {
  matched: "مطابق", matched_reference: "مطابق بالمرجع", rounding: "مطابق مع فرق تقريب",
  amount_difference: "فرق مبلغ", date_mismatch: "تاريخ بعيد", missing_in_ledger: "ناقص في الدفتر",
};

function settlementLabel(row: SettlementRow): string {
  return (row.reference ?? row.description ?? row.party ?? "سطر " + row.line).slice(0, 60);
}

function ledgerLabel(row: LedgerRow): string {
  return (row.reference ?? row.description ?? row.party ?? "سطر " + row.line).slice(0, 60);
}

function receiptLabel(row: ReceiptRow): string {
  return (row.file ?? row.party ?? "سطر " + row.line).slice(0, 60);
}

export function renderClosePrep(prep: ClosePrep): string {
  const out: string[] = [];
  out.push("# تحضير قفل الشهر", "");
  out.push("- المنشأة: " + prep.tenantSlug);
  out.push("- الفترة: من " + prep.period.from + " إلى " + prep.period.to + " (توقيت القاهرة Africa/Cairo)");
  out.push("- تاريخ الإعداد: " + prep.preparedOn);
  out.push("- العملة: EGP (الجنيه المصري)");
  out.push("- الحالة: جاهز للمراجعة — **علامات فقط، بدون أي إصلاح وبدون أي كتابة خارجية**.", "");

  out.push("## الملخص", "");
  out.push("| البند | العدد |", "|---|---|");
  out.push("| سطور الدفتر | " + prep.counts.ledgerRows + " |");
  out.push("| تسويات/كشف | " + prep.counts.settlements + " |");
  out.push("| مطابقات | " + prep.counts.matched + " |");
  out.push("| فروق مبلغ | " + prep.counts.amountDifferences + " |");
  out.push("| تواريخ بعيدة | " + prep.counts.dateMismatches + " |");
  out.push("| ناقص في الدفتر | " + prep.counts.missingInLedger + " |");
  out.push("| ناقص في الكشف | " + prep.counts.missingInSettlement + " |");
  out.push("| أزواج ممكن تكون مكررة | " + prep.counts.duplicatePairs + " |");
  out.push("| إيصالات ناقصة | " + prep.counts.receiptsMissing + " |");
  out.push("| إيصالات غير مؤكدة | " + prep.counts.receiptsUnverified + " |");
  out.push("| سطور مستبعدة | " + prep.counts.excludedRows + " |");
  out.push("| سطور بلا مبلغ | " + prep.counts.rowsWithoutAmount + " |", "");

  out.push("## مطابقة التسويات مع الدفتر", "");
  const matches = prep.reconciliation.matches;
  if (!matches.length) out.push("لا توجد تسويات داخل الفترة للمطابقة.");
  else {
    out.push("| الحالة | الكشف | تاريخ | الصافي (EGP) | سطر الدفتر | الفرق |", "|---|---|---|---|---|---|");
    for (const match of matches.slice(0, LIST_CAP)) {
      out.push("| " + STATUS_LABELS[match.status] + " | " + settlementLabel(match.settlement) + " | " +
        (match.settlement.date ?? NOT_AVAILABLE) + " | " + formatEgp(match.settlement.net) + " | " +
        (match.ledger ? ledgerLabel(match.ledger) : "—") + " | " + (match.delta === null ? "—" : formatEgp(match.delta)) + " |");
    }
    if (matches.length > LIST_CAP) out.push("| … | و" + (matches.length - LIST_CAP) + " حركة أخرى | | | | |");
    out.push("");
    out.push("الفرق = صافي الكشف ناقص مبلغ الدفتر. الفرق الموجب معناه الكشف فيه أكتر.");
    out.push("المقارنة صافي مقابل صافي: لو الكشف فيه إجمالي بدون عمود رسوم، أي فرق بحجم الرسوم ممكن يكون رسوم تسوية مش خطأ.");
  }
  if (prep.reconciliation.unmatchedLedger.length) {
    out.push("", "**حركات في الدفتر من غير مقابل في الكشف:**");
    for (const row of prep.reconciliation.unmatchedLedger.slice(0, LIST_CAP)) {
      out.push("- سطر " + row.line + " · " + (row.date ?? NOT_AVAILABLE) + " · " + formatEgp(row.amount) + " · " + ledgerLabel(row));
    }
  }
  if (prep.reconciliation.unusableLedger.length) {
    out.push("", "**حركات داخل الفترة لم تُطابق لبيانات ناقصة (مبلغ أو نوع):**");
    for (const row of prep.reconciliation.unusableLedger.slice(0, LIST_CAP)) {
      out.push("- سطر " + row.line + " · " + formatEgp(row.amount) + " · " + (row.direction ?? "نوع غير متاح") + " · " + (row.party ?? NOT_AVAILABLE));
    }
  }
  out.push("");

  out.push("## اشتباه تكرار", "");
  if (!prep.duplicates.length) out.push("لا يوجد زوج بنفس الجهة والمبلغ داخل " + daysLabel(prep.thresholds.duplicateWindowDays) + ". النافذة فلتر مش ضمان: ممكن تكرار حقيقي أبعد من كده.");
  else {
    for (const pair of prep.duplicates.slice(0, LIST_CAP)) {
      out.push("- " + pair.party + " · " + formatEgp(pair.amount) + " · سطر " + pair.aLine + " (" + pair.aDate + (pair.aId ? " · " + pair.aId : "") + ") وسطر " + pair.bLine + " (" + pair.bDate + (pair.bId ? " · " + pair.bId : "") + ") · بفارق " + daysLabel(pair.daysApart));
    }
    if (prep.duplicates.length > LIST_CAP) out.push("- و" + (prep.duplicates.length - LIST_CAP) + " زوج آخر");
    out.push("", "ده اشتباه للمراجعة، مش حكم: الاشتراكات الأسبوعية المتكررة شكلها كده كمان. البتّ في الدفتر عند المالك أو المحاسب.");
  }
  out.push("");

  out.push("## الإيصالات", "");
  if (!prep.receiptChecks.length) out.push("لا توجد مصروفات فوق " + formatEgp(prep.thresholds.receiptRequiredAboveEgp) + " لفحصها.");
  else {
    const byStatus = (status: ReceiptStatus): ReceiptCheck[] => prep.receiptChecks.filter(check => check.status === status);
    const statusLabel: Record<ReceiptStatus, string> = {
      on_file_ledger: "مرفق في الدفتر", on_file_upload: "إيصال مرفوع مطابق",
      missing: "ناقص", unverified: "غير مؤكد", unavailable: "غير متاح",
    };
    for (const check of prep.receiptChecks.slice(0, LIST_CAP)) {
      out.push("- سطر " + check.ledgerLine + " · " + formatEgp(check.amount) + " · " + (check.party ?? NOT_AVAILABLE) + " · **" + statusLabel[check.status] + "** — " + check.detail +
        (check.matchedReceipt ? " (" + receiptLabel(check.matchedReceipt) + ")" : ""));
    }
    if (prep.receiptChecks.length > LIST_CAP) out.push("- و" + (prep.receiptChecks.length - LIST_CAP) + " حركة أخرى");
    if (byStatus("unverified").length) out.push("", "الإيصالات غير المؤكدة مش «ناقصة»: ارفع الإيصالات أو أكد إنها مش مطلوبة.");
  }
  out.push("");

  out.push("## رصيد الكشف", "");
  out.push("- الحساب: " + (prep.balances.account ?? NOT_AVAILABLE));
  out.push("- الرصيد الافتتاحي: " + formatEgp(prep.balances.opening));
  out.push("- حركة الكشف: " + formatEgp(prep.balances.movement));
  out.push("- المتوقع ختامي: " + formatEgp(prep.balances.expectedClosing));
  out.push("- الرصيد الختامي المعلن: " + formatEgp(prep.balances.closing));
  out.push("- الفرق: " + formatEgp(prep.balances.delta));
  out.push("- النتيجة: " + prep.balances.detail + ".");
  out.push("", "الرصيد لا يُستنتج من الحركات: لو مفيش رصيد مقدّم من المالك يفضل «غير متاح»، ومش بيتحسب صفر.");
  out.push("");

  out.push("## قائمة التحضير للقفل", "");
  const statusLabel: Record<ChecklistStatus, string> = {
    ok: "تم", needs_attention: "محتاج مراجعة", unavailable: "غير متاح", not_included: "خارج النطاق",
  };
  for (const item of prep.checklist) {
    out.push("- [" + statusLabel[item.status] + "] **" + item.label + "**" +
      (item.count === null ? "" : " (" + item.count + ")") + ": " + item.detail);
  }
  out.push("");

  out.push("## الفجوات المسمّاة", "");
  if (!prep.gaps.length) out.push("لا توجد فجوات مسماة.");
  else for (const gap of prep.gaps) out.push("- " + gap);
  out.push("");

  out.push("## حدود هذه الورقة", "");
  out.push("- علامات للمراجعة، وليست تعديلًا أو إقرارًا محاسبيًا أو ضريبيًا.");
  out.push("- لا تكتب في الدفتر ولا في أي نظام خارجي، ولا ترسل أي شيء.");
  out.push("- البيانات من ملفات المالك أو نظامه المحاسبي، ولم يتم التحقق منها من البنك.");
  out.push("- نافذة التكرار " + daysLabel(prep.thresholds.duplicateWindowDays) + " فلتر مش ضمان، ومطابقة التسويات واحد لواحد: دفعة جزئية أو تسوية واحدة لفاتورتين تظهر كغير مطابقة.");
  return out.join("\n");
}

export function closePrepSummaryEgyptianAr(prep: ClosePrep): string {
  const openSettlements = prep.counts.amountDifferences + prep.counts.dateMismatches +
    prep.counts.missingInLedger + prep.counts.missingInSettlement;
  const settlementPart = !prep.counts.settlements
    ? "مفيش كشف تسويات، فالمطابقة " + NOT_AVAILABLE + "."
    : openSettlements
      ? "مطابقات " + prep.counts.matched + "، وفيه " + openSettlements + " حركة محتاجة مراجعة في التسويات."
      : "كل التسويات اتمطابقت (" + prep.counts.matched + ").";
  const receiptPart = !prep.receiptChecks.length
    ? "مفيش مصروفات محتاجة إيصال في البيانات."
    : prep.counts.receiptsMissing + prep.counts.receiptsUnverified === 0
      ? "كل المصروفات اللي محتاجة إيصال إيصالها موجود."
      : "وفيه " + (prep.counts.receiptsMissing ? prep.counts.receiptsMissing + " مصروف من غير إيصال" : "") +
        (prep.counts.receiptsMissing && prep.counts.receiptsUnverified ? " و" : "") +
        (prep.counts.receiptsUnverified ? prep.counts.receiptsUnverified + " إيصال محتاج تأكيد" : "") + ".";
  const duplicatePart = prep.counts.duplicatePairs
    ? " وفيه " + prep.counts.duplicatePairs + " زوج ممكن يكون مكرر."
    : "";
  const balancePart = prep.balances.status === "unavailable"
    ? " الرصيد " + NOT_AVAILABLE + "، ومش هفترضه صفر."
    : prep.balances.status === "difference"
      ? " فيه فرق رصيد " + formatEgp(prep.balances.delta) + "."
      : " الرصيد مطابق.";
  return "تحضير قفل الشهر " + prep.period.from + " إلى " + prep.period.to + " جاهز للمراجعة: " +
    settlementPart + duplicatePart + " " + receiptPart + balancePart +
    " مافيش أي تعديل في الدفتر ولا أي كتابة خارجية، وكل حاجة ناقصة بتظهر «" + NOT_AVAILABLE + "» مش صفر.";
}

// ---------------------------------------------------------------------------
// Persistence: document index + a review task. No external write.
// ---------------------------------------------------------------------------
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Same derivation as business-core's internal derivedId: the tenant is in the hash. */
async function derivedId(prefix: string, domain: string, tenantSlug: string, key: string): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([domain, tenantSlug, key]));
  return prefix + digest.slice(0, 40);
}

export interface BusinessDocumentRow {
  id: string;
  kind: string;
  title: string;
  reference: string | null;
  created_at: number;
}

/** Tenant-scoped read of the document index (business-core `business_documents`). */
export async function readBusinessDocuments(env: MonthEndEnv, tenantSlug: string, limit = 100): Promise<BusinessDocumentRow[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return [];
  const capped = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  try {
    const rows = await env.DB.prepare(
      "SELECT id,kind,title,reference,created_at FROM business_documents WHERE tenant_slug=? ORDER BY created_at DESC,id LIMIT ?",
    ).bind(tenantSlug, capped).all<BusinessDocumentRow>();
    return rows.results;
  } catch {
    // Migration 025 may not be applied: the index is then simply unavailable.
    return [];
  }
}

export interface SaveCloseInput extends Omit<ClosePrepInput, "tenantSlug" | "now"> {
  now?: Date;
  idempotencyKey?: string;
}

export interface SavedClosePrep {
  ok: boolean;
  detail: string;
  status: "prepared_for_review" | "not_saved";
  /** Always false. Nothing in this skill writes outside the tenant's D1. */
  externalWrite: false;
  documentId?: string;
  reference?: string;
  /** The review task for the owner and accountant; null when it was not queued. */
  reviewTaskId?: string | null;
  verified?: boolean;
  prep?: ClosePrep;
}

export async function saveClosePrep(env: MonthEndEnv, tenantSlug: string, input: SaveCloseInput): Promise<SavedClosePrep> {
  const fail = (detail: string): SavedClosePrep => ({ ok: false, detail, status: "not_saved", externalWrite: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  const now = input.now ?? new Date();
  let prep: ClosePrep;
  try {
    prep = assembleClosePrep({ ...input, tenantSlug, now });
  } catch (error) {
    return fail(error instanceof MonthEndInputError ? error.message : "close_prep_failed");
  }
  const text = renderClosePrep(prep);
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug, period: prep.period,
    ledger: input.ledger ?? [], settlements: input.settlements ?? [], receipts: input.receipts ?? [],
    balances: input.balances ?? {}, attention: input.attention ?? {},
  }));
  const idempotencyKey = input.idempotencyKey ?? "month-end-prep:" + fingerprint;
  const documentId = await derivedId("doc-", "month-end-prep-v1", tenantSlug, idempotencyKey);
  const reference = ("close:" + prep.period.from + ".." + prep.period.to + ";prep:" + documentId).slice(0, 256);
  const title = ("تحضير قفل الشهر " + prep.period.from + " إلى " + prep.period.to).slice(0, 200);
  try {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)",
    ).bind(documentId, tenantSlug, "report", title, reference).run();
  } catch {
    return fail("document_store_unavailable");
  }
  // Success is proven by a tenant-scoped re-read, not by the insert's return.
  const saved = await env.DB.prepare(
    "SELECT id,kind,title FROM business_documents WHERE id=? AND tenant_slug=?",
  ).bind(documentId, tenantSlug).first<{ id: string; kind: string; title: string }>();
  if (!saved) return fail("document_not_verified");

  // A review row for the owner and the accountant. It is not an adjustment,
  // and this module has no path that approves it or writes to the ledger.
  const reviewTaskId = "owner-" + await sha256Hex(JSON.stringify(["month-end-prep-review-v1", tenantSlug, documentId]));
  const brief = ("مراجعة تحضير قفل الشهر " + prep.period.from + " إلى " + prep.period.to +
    " مع المحاسب. علامات فقط؛ لا تعديل في الدفتر ولا كتابة خارجية من ميزان.").slice(0, 1000);
  const result = text.length > DOCUMENT_MAX
    ? text.slice(0, DOCUMENT_MAX - 80) + "\n… (النص الكامل في المستند " + documentId + ")"
    : text;
  let queued: string | null = null;
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(reviewTaskId, tenantSlug, MONTH_END_PREP_SKILL_ID, brief, result, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(reviewTaskId, tenantSlug).first<{ state: string }>();
    if (task?.state === "review") queued = reviewTaskId;
  } catch {
    queued = null;
  }

  return {
    ok: true,
    detail: queued
      ? "Close prep recorded; review task queued for the owner and accountant. Nothing was adjusted or written outside Mizan."
      : "Close prep recorded; the review task could not be queued. Nothing was adjusted or written outside Mizan.",
    status: "prepared_for_review",
    externalWrite: false,
    documentId,
    reference,
    reviewTaskId: queued,
    verified: true,
    prep,
  };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const monthEndPrepLabel: readonly [string, string] = [
  "تحضير قفل الشهر",
  "تطابق الدفتر مع كشف البنك/التسويات وتعلّم الفروق والاشتباه في التكرار والإيصالات الناقصة، وتطلع قائمة تحضير للقفل بعدد وفجوات مسماة. بتعلّم ومابتصلحش، ومفيش كتابة خارجية.",
];

/**
 * `brief` is the JSON the owner chat prepares:
 * `{ period: {from, to}, ledger?: rows|CSV, settlements?: rows|CSV, receipts?: rows|CSV,
 *    balances?: {opening, closing, account}, attention?: {uncategorized, unreconciled, accounts},
 *    thresholds?: {...}, idempotencyKey? }`.
 * Anything else is answered with what is missing, never with invented figures.
 */
export async function runMonthEndPrep(env: MonthEndEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(brief);
    payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    payload = null;
  }
  if (!payload) {
    return "محتاج بيانات الشهر في صيغة منظمة: {\"period\":{\"from\":\"YYYY-MM-DD\",\"to\":\"YYYY-MM-DD\"},\"ledger\":[...],\"settlements\":[...],\"receipts\":[...]} — الصفوف ممكن تكون JSON أو CSV. ابعتها وأنا أجهز قائمة القفل للمراجعة.";
  }
  const period = payload.period as { from?: unknown; to?: unknown } | undefined;
  const saved = await saveClosePrep(env, tenantSlug, {
    period: { from: String(period?.from ?? ""), to: String(period?.to ?? "") },
    ledger: (payload.ledger ?? payload.ledgerCsv) as ClosePrepInput["ledger"],
    settlements: (payload.settlements ?? payload.settlementsCsv) as ClosePrepInput["settlements"],
    receipts: (payload.receipts ?? payload.receiptsCsv) as ClosePrepInput["receipts"],
    balances: payload.balances as ClosePrepInput["balances"],
    attention: payload.attention as ClosePrepInput["attention"],
    thresholds: payload.thresholds as Partial<Thresholds> | undefined,
    idempotencyKey: typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : undefined,
    now,
  });
  if (!saved.ok || !saved.prep) return "مقدرتش أجهز قفل الشهر: " + saved.detail;
  return [
    closePrepSummaryEgyptianAr(saved.prep),
    "المستند: " + saved.documentId + " · " + (saved.reviewTaskId ? "مهمة مراجعة: " + saved.reviewTaskId : "مهمة المراجعة محتاجة متابعة."),
    "راجع القائمة أنت والمحاسب. مفيش تعديل في الدفتر ولا كتابة خارجية — علامات بس.",
  ].join("\n");
}
