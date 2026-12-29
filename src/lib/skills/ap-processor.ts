// ============================================================================
// AP processor - supplier bills to a staged coded memo and a payment proposal
// ============================================================================
// Destination: src/lib/skills/ap-processor.ts
//
// What it does, from the bills the owner actually has (a photo's text, a PDF's
// text, a WhatsApp message, a CSV export from Daftra or any ledger) and
// nothing else:
//   1. parses each bill into vendor, invoice number, dates, net, VAT, total,
//      the seller/buyer tax registrations and an optional account code;
//   2. checks the arithmetic (net + VAT = total) and names the delta when it
//      does not foot - it never picks one of the three numbers;
//   3. dedupes by vendor + invoice number before anything else, keeping the
//      most complete copy and listing the others;
//   4. flags every field that is missing, unreadable or ambiguous - a field
//      that cannot be read is "غير متاح", never a plausible guess;
//   5. stages the readable bills as one coded memo (table + import CSV) and
//      one payment proposal, each behind its own `company_tasks` row in
//      state `review`.
//
// It NEVER writes to the ledger and NEVER pays. There is no bill-write code
// path and no payment code path: the saved record is a `business_documents`
// index row (`kind='report'`) plus `company_tasks` rows in state `review`. The
// payment proposal is a proposal; the owner pays from the bank or InstaPay.
// Approving either task does not write and does not pay - no code here acts on
// an approval.
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug, taken from the
//     caller's session, never from the payload or the model;
//   - no amount, vendor, VAT figure or account code is invented. A missing or
//     unreadable money field is null and renders "غير متاح", and it blocks
//     staging;
//   - a duplicate is never staged twice;
//   - money is EGP with the ISO code, dates are Africa/Cairo, the memo is MSA,
//     the spoken summary is Egyptian Arabic;
//   - a foreign currency is not converted at an invented rate; the bill waits
//     for the accountant's rate.
//
// It has no runtime imports on purpose: it runs unchanged in the Worker, in
// `node --test`, and in the skill's own test.

export const AP_SKILL_ID = "ap-processor";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const STAGING_STATUS = "staged_for_review";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const LIST_CAP = 30;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface ApStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface ApDb {
  prepare(sql: string): ApStatement;
}
export interface ApEnv {
  DB: ApDb;
}

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new ApProcessorInputError("invalid_tenant_slug");
}

export class ApProcessorInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApProcessorInputError";
  }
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

/**
 * A number that could be a truncated or smudged read is never completed:
 * "1,84?" and "1,84" are unreadable, not 184 and not 1847.
 */
export function parseMoneyText(input: string): number | null {
  let text = normalizeDigitsText(String(input ?? "")).trim();
  if (!text) return null;
  let negative = false;
  if (/^\(.*\)$/u.test(text)) { negative = true; text = text.slice(1, -1); }
  text = text.replace(/(?:EGP|L\.E\.?|LE|ج\.م|جنيه(?:\s+مصري)?)/giu, " ");
  text = text.replace(/[\s\u00A0\u202F]/gu, "");
  text = text.replace(/\u066C/gu, ",").replace(/\u066B/gu, ".");
  if (text.startsWith("+")) text = text.slice(1);
  if (text.startsWith("-")) { negative = true; text = text.slice(1); }
  if (text.endsWith("-")) { negative = true; text = text.slice(0, -1); }
  if (!/^\d[\d.,]*$/u.test(text)) return null;
  const lastComma = text.lastIndexOf(",");
  const lastDot = text.lastIndexOf(".");
  let normalized: string;
  if (lastComma >= 0 && lastDot >= 0) {
    const decimal = lastComma > lastDot ? "," : ".";
    const grouping = decimal === "," ? "." : ",";
    const [integerRaw, ...fractionParts] = text.split(decimal);
    const integerPart = integerRaw.split(grouping).join("");
    const fractionPart = fractionParts.join("");
    if (!/^\d+$/u.test(integerPart) || !/^\d+$/u.test(fractionPart)) return null;
    normalized = integerPart + "." + fractionPart;
  } else if (lastComma >= 0) {
    // A comma is a thousands separator, or the number is malformed. It is
    // never read as a decimal point: "1,84" must not become 1.84.
    const parts = text.split(",");
    if (parts.length < 2 || !parts.every(part => /^\d+$/u.test(part)) || parts.slice(1).some(part => part.length !== 3)) return null;
    normalized = parts.join("");
  } else if (lastDot >= 0) {
    const parts = text.split(".");
    if (parts.length > 2 || !parts.every(part => /^\d+$/u.test(part))) return null;
    // "1.140": thousands grouping or a decimal? Never guess.
    if (parts[1].length === 3 && parts[0].length <= 3) return null;
    normalized = text;
  } else {
    normalized = text;
  }
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return negative ? -parsed : parsed;
}

export type FieldState = "ok" | "missing" | "unreadable" | "ambiguous";

export interface MoneyRead {
  amount: number | null;
  state: FieldState;
  raw: string[];
}
export interface TextRead {
  value: string | null;
  state: FieldState;
  raw: string[];
}
export interface DateRead {
  iso: string | null;
  state: FieldState;
  raw: string[];
}

const UNREADABLE_MARK = /(?:\?|؟|▯|■|�|x{2,}|غير\s*مقروء|مش\s*واضح|مطموس|مشوش|unreadable|illegible|smudged|blurred|n\/a)/iu;
const EMPTY_MARK = /^[-—–.]+$/u;

function readMoneyValues(values: string[]): MoneyRead {
  if (!values.length) return { amount: null, state: "missing", raw: [] };
  const meaningful = values.filter(value => !EMPTY_MARK.test(value.trim()));
  if (!meaningful.length) return { amount: null, state: "missing", raw: values };
  let unreadable = false;
  const amounts: number[] = [];
  for (const value of meaningful) {
    if (UNREADABLE_MARK.test(value)) { unreadable = true; continue; }
    const amount = parseMoneyText(value);
    if (amount === null) { unreadable = true; continue; }
    amounts.push(amount);
  }
  if (unreadable) return { amount: null, state: "unreadable", raw: meaningful };
  const distinct = [...new Set(amounts.map(amount => amount.toFixed(2)))];
  if (distinct.length > 1) return { amount: null, state: "ambiguous", raw: meaningful };
  return { amount: amounts[0], state: "ok", raw: meaningful };
}

function readTextValues(values: string[], compare: (value: string) => string = value => value.trim().toLowerCase()): TextRead {
  if (!values.length) return { value: null, state: "missing", raw: [] };
  const cleaned = values.map(value => value.trim()).filter(Boolean).map(value => value.slice(0, 200));
  if (!cleaned.length) return { value: null, state: "missing", raw: [] };
  const distinct = [...new Set(cleaned.map(compare))];
  if (distinct.length > 1) return { value: null, state: "ambiguous", raw: cleaned };
  return { value: cleaned[0], state: "ok", raw: cleaned };
}

// ---------------------------------------------------------------------------
// Dates (read on the Cairo wall clock, written YYYY-MM-DD)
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

/** YYYY-MM-DD, or DD/MM/YYYY as Egyptians write it (and DD-MM-YYYY). */
export function parseDateText(value: unknown): string | null {
  const text = normalizeDigitsText(String(value ?? "")).trim();
  let match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/u.exec(text);
  if (match) return buildIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/u.exec(text);
  if (match) return buildIsoDate(Number(match[3]), Number(match[2]), Number(match[1]));
  return null;
}

function readDateValues(values: string[]): DateRead {
  if (!values.length) return { iso: null, state: "missing", raw: [] };
  const parsed = values.map(value => parseDateText(value));
  if (parsed.some(iso => iso === null)) return { iso: null, state: "unreadable", raw: values };
  const distinct = [...new Set(parsed as string[])];
  if (distinct.length > 1) return { iso: null, state: "ambiguous", raw: values };
  return { iso: distinct[0], state: "ok", raw: values };
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}

// ---------------------------------------------------------------------------
// CSV (comma, semicolon or tab; quoted cells; BOM tolerated)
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

export function parseCsv(text: string): Array<Record<string, string>> {
  const lines = String(text ?? "").replace(/^\uFEFF/u, "").split(/\r?\n/u).filter(line => line.trim().length > 0);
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
// Bills
// ---------------------------------------------------------------------------
export type BillSource = "text" | "csv" | "message" | "photo" | "pdf";

export const FIELD_LABELS: Record<string, string> = {
  vendor: "اسم المورد",
  invoiceNumber: "رقم الفاتورة",
  invoiceDate: "تاريخ الفاتورة",
  dueDate: "تاريخ الاستحقاق",
  terms: "شروط السداد",
  net: "الصافي",
  vat: "الضريبة",
  total: "الإجمالي",
  sellerRegistration: "رقم تسجيل البائع",
  buyerRegistration: "رقم تسجيل المشتري",
  accountCode: "الكود المحاسبي",
  currency: "العملة",
};

export interface Bill {
  /** 1-based position in the batch, after every source is combined. */
  seq: number;
  /** Source line (CSV line, text line). */
  line: number;
  source: BillSource;
  vendor: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  terms: string | null;
  net: number | null;
  vat: number | null;
  total: number | null;
  currency: string;
  currencyStated: boolean;
  sellerRegistration: string | null;
  buyerRegistration: string | null;
  accountCode: string | null;
  accountLabel: string | null;
  missing: string[];
  unreadable: string[];
  ambiguous: string[];
  notes: string[];
}

const FIELD_ALIASES: Record<string, string[]> = {
  vendor: ["vendor", "supplier", "seller", "merchant", "from", "اسم المورد", "المورد", "البائع", "المُورد"],
  invoiceNumber: ["invoice", "invoice_number", "invoice_no", "bill_number", "bill_no", "number", "document_number", "رقم الفاتورة", "الفاتورة", "رقم المستند", "رقم المذكرة"],
  invoiceDate: ["date", "invoice_date", "issue_date", "bill_date", "التاريخ", "تاريخ الفاتورة", "تاريخ الإصدار", "تاريخ الاصدار"],
  dueDate: ["due_date", "due", "payment_due", "due_on", "تاريخ الاستحقاق", "الاستحقاق", "تاريخ السداد"],
  terms: ["terms", "payment_terms", "شروط الدفع", "شروط السداد", "الشرط"],
  net: ["net", "subtotal", "net_amount", "before_tax", "excl_tax", "الصافي", "قبل الضريبة", "قيمة قبل الضريبة"],
  vat: ["vat", "tax", "vat_amount", "tax_amount", "vat_egp", "الضريبة", "قيمة الضريبة", "ضريبة القيمة المضافة"],
  total: ["total", "gross", "grand_total", "amount", "amount_due", "total_amount", "الإجمالي", "الاجمالي", "إجمالي الفاتورة", "المبلغ الإجمالي", "المبلغ"],
  currency: ["currency", "currency_code", "العملة"],
  sellerRegistration: ["seller_id", "seller_registration", "supplier_registration", "supplier_tax_id", "vendor_tax_id", "issuer_id", "الرقم الضريبي للبائع", "رقم تسجيل البائع", "الرقم الضريبي للمورد", "رقم تسجيل المورد"],
  buyerRegistration: ["buyer_id", "buyer_registration", "customer_registration", "receiver_id", "الرقم الضريبي للمشتري", "رقم تسجيل المشتري"],
  accountCode: ["account", "account_code", "gl_account", "expense_account", "الحساب", "الكود المحاسبي", "حساب المصروف"],
  accountLabel: ["account_name", "account_label", "اسم الحساب"],
  source: ["source", "channel", "المصدر", "القناة"],
};

const normalizeKey = (key: string): string => key.trim().toLowerCase().replace(/[\s_.-]+/gu, "");
const ALIAS_INDEX: Map<string, string> = new Map(
  Object.entries(FIELD_ALIASES).flatMap(([field, aliases]) => aliases.map(alias => [normalizeKey(alias), field] as [string, string])),
);

function collectValues(row: Record<string, unknown>, field: string): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    if (ALIAS_INDEX.get(normalizeKey(key)) !== field) continue;
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (item === null || item === undefined) continue;
      const text = String(item).trim();
      if (text) values.push(text);
    }
  }
  return values;
}

/** Vendor identity for matching and dedupe; a proposal, never a merge. */
export function vendorKey(name: string | null | undefined): string {
  if (!name) return "";
  let text = String(name).normalize("NFKD").replace(/[\u0300-\u036f]/gu, "");
  text = text.replace(/[\u064B-\u065F\u0670\u0640]/gu, "").toLowerCase();
  text = text.replace(/#\s*\d{1,6}\s*$/u, "");
  text = text.replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/gu, " ").trim();
  text = text.replace(/\b(?:co|company|llc|ltd|limited|inc|incorporated|corp|sae)\b/gu, " ");
  text = text.replace(/\b(?:ش\s*م\s*م|ذ\s*م\s*م)\b/gu, " ");
  return text.replace(/\s+/gu, " ").trim();
}

export function invoiceKey(invoice: string | null | undefined): string {
  return normalizeDigitsText(String(invoice ?? "")).toUpperCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function normalizeCurrency(value: string | undefined): string {
  if (!value) return CURRENCY;
  const text = normalizeDigitsText(value).trim().toUpperCase();
  if (!text) return CURRENCY;
  if (/(?:^|\b)(?:EGP|LE|L\.E\.?)/u.test(text) || /(?:جنيه|ج\.م)/u.test(text)) return CURRENCY;
  return /^[A-Z]{3}$/u.test(text) ? text : text.slice(0, 8);
}

/** One raw row (CSV row, JSON object or parsed text block) to a Bill. */
export function readBill(raw: Record<string, unknown>, line: number, defaultSource: BillSource, seq = 0): Bill {
  const text = (field: string, compare?: (value: string) => string): TextRead => readTextValues(collectValues(raw, field), compare);
  const money = (field: string): MoneyRead => readMoneyValues(collectValues(raw, field));
  const date = (field: string): DateRead => readDateValues(collectValues(raw, field));

  const vendor = text("vendor", vendorKey);
  const invoiceNumber = text("invoiceNumber", invoiceKey);
  const invoiceDate = date("invoiceDate");
  const dueDate = date("dueDate");
  const terms = text("terms");
  const net = money("net");
  const vat = money("vat");
  const total = money("total");
  const sellerRegistration = text("sellerRegistration");
  const buyerRegistration = text("buyerRegistration");
  const accountCode = text("accountCode");
  const accountLabel = text("accountLabel");
  const currencyValues = collectValues(raw, "currency");
  const sourceText = (collectValues(raw, "source")[0] ?? "").toLowerCase();
  const source: BillSource = /photo|صورة/u.test(sourceText) ? "photo"
    : /pdf|ملف/u.test(sourceText) ? "pdf"
      : /whats|واتس|message|رسالة/u.test(sourceText) ? "message"
        : /text|نص/u.test(sourceText) ? "text"
          : defaultSource;

  const outcomes: Array<[string, FieldState]> = [
    ["vendor", vendor.state], ["invoiceNumber", invoiceNumber.state], ["invoiceDate", invoiceDate.state],
    ["dueDate", dueDate.state], ["net", net.state], ["vat", vat.state], ["total", total.state],
    ["sellerRegistration", sellerRegistration.state], ["buyerRegistration", buyerRegistration.state],
  ];
  if (accountCode.state !== "missing") outcomes.push(["accountCode", accountCode.state]);
  const label = (field: string): string => FIELD_LABELS[field] ?? field;
  const bill: Bill = {
    seq, line, source,
    vendor: vendor.value,
    invoiceNumber: invoiceNumber.value ? normalizeDigitsText(invoiceNumber.value) : null,
    invoiceDate: invoiceDate.iso,
    dueDate: dueDate.iso,
    terms: terms.value,
    net: net.amount,
    vat: vat.amount,
    total: total.amount,
    currency: normalizeCurrency(currencyValues[0]),
    currencyStated: currencyValues.length > 0,
    sellerRegistration: sellerRegistration.value ? normalizeDigitsText(sellerRegistration.value) : null,
    buyerRegistration: buyerRegistration.value ? normalizeDigitsText(buyerRegistration.value) : null,
    accountCode: accountCode.value,
    accountLabel: accountLabel.value,
    missing: outcomes.filter(([, state]) => state === "missing").map(([field]) => label(field)),
    unreadable: outcomes.filter(([, state]) => state === "unreadable").map(([field]) => label(field)),
    ambiguous: outcomes.filter(([, state]) => state === "ambiguous").map(([field]) => label(field)),
    notes: [],
  };
  if (!bill.currencyStated) bill.notes.push("العملة غير مذكورة على الفاتورة؛ المذكرة بالجنيه المصري.");
  return bill;
}

function parseTextLine(line: string): { key: string; value: string } | null {
  const trimmed = line.trim().replace(/^[-•*]\s*/u, "");
  if (!trimmed || /^#/u.test(trimmed)) return null;
  const match = /^([^:=]{1,80})[:=]\s*(.+)$/u.exec(trimmed);
  if (match) {
    const key = match[1].trim();
    if (ALIAS_INDEX.has(normalizeKey(key))) return { key, value: match[2].trim() };
  }
  const spaced = /^(.+?)\s+((?:EGP|LE|L\.E\.?|ج\.م|[\d\u0660-\u0669(+-]).*)$/u.exec(trimmed);
  if (spaced && ALIAS_INDEX.has(normalizeKey(spaced[1]))) return { key: spaced[1], value: spaced[2].trim() };
  return null;
}

/** A WhatsApp message or pasted bill text. `---` starts the next bill. */
export function parseBillText(text: string): Bill[] {
  const blocks: Array<{ lines: string[]; start: number }> = [];
  let current: string[] = [];
  let start = 1;
  String(text ?? "").split(/\r?\n/u).forEach((line, index) => {
    if (/^\s*(?:-{3,}|={3,}|—{3,})\s*$/u.test(line)) {
      if (current.some(item => item.trim())) blocks.push({ lines: current, start });
      current = [];
      start = index + 2;
      return;
    }
    current.push(line);
  });
  if (current.some(item => item.trim())) blocks.push({ lines: current, start });
  return blocks.map(block => {
    const raw: Record<string, unknown> = {};
    for (const line of block.lines) {
      const parsed = parseTextLine(line);
      if (!parsed) continue;
      const previous = raw[parsed.key];
      if (previous === undefined) raw[parsed.key] = parsed.value;
      else if (Array.isArray(previous)) previous.push(parsed.value);
      else raw[parsed.key] = [previous, parsed.value];
    }
    return readBill(raw, block.start, "text");
  });
}

function parseAllBills(input: Pick<ApBatchInput, "bills" | "billsCsv" | "billsText">): Bill[] {
  const bills: Bill[] = [];
  if (Array.isArray(input.bills)) {
    input.bills.forEach((row, index) => bills.push(readBill(row ?? {}, index + 2, "csv")));
  }
  if (typeof input.billsCsv === "string" && input.billsCsv.trim()) {
    parseCsv(input.billsCsv).forEach((row, index) => bills.push(readBill(row, index + 2, "csv")));
  }
  const texts = Array.isArray(input.billsText) ? input.billsText : input.billsText ? [input.billsText] : [];
  for (const text of texts) {
    if (typeof text !== "string" || !text.trim()) continue;
    for (const bill of parseBillText(text)) bills.push(bill);
  }
  // A block with no recognizable bill field is not a bill: dropping it keeps a
  // stray message from becoming a phantom row. Anything with a vendor, an
  // invoice number, a readable money field or an unreadable one stays.
  const usable = bills.filter(bill =>
    !!bill.vendor || !!bill.invoiceNumber || bill.net !== null || bill.vat !== null ||
    bill.total !== null || bill.unreadable.length > 0);
  usable.forEach((bill, index) => { bill.seq = index + 1; });
  return usable;
}

// ---------------------------------------------------------------------------
// Arithmetic: net + VAT = total, and the delta when it does not
// ---------------------------------------------------------------------------
export interface ArithmeticCheck {
  state: "ok" | "mismatch" | "not_checkable";
  /** net + VAT, when both are readable; a check value, never a total. */
  expected: number | null;
  total: number | null;
  /** total - (net + VAT). Positive means the total is higher. */
  delta: number | null;
  missing: string[];
}

export function checkArithmetic(bill: Pick<Bill, "net" | "vat" | "total">): ArithmeticCheck {
  const missing: string[] = [];
  if (bill.net === null) missing.push(FIELD_LABELS.net);
  if (bill.vat === null) missing.push(FIELD_LABELS.vat);
  if (bill.total === null) missing.push(FIELD_LABELS.total);
  const expected = bill.net !== null && bill.vat !== null
    ? fromMinor(toMinor(bill.net) + toMinor(bill.vat)) : null;
  if (missing.length) return { state: "not_checkable", expected, total: bill.total, delta: null, missing };
  const delta = fromMinor(toMinor(bill.total!) - toMinor(expected!));
  return { state: Math.abs(toMinor(delta)) === 0 ? "ok" : "mismatch", expected, total: bill.total, delta, missing: [] };
}

/** Reasons this bill cannot be staged. Money fields first: they are the ones that pay. */
export function billBlockers(bill: Bill, arithmetic: ArithmeticCheck): string[] {
  const out: string[] = [];
  if (!bill.vendor) out.push("اسم المورد غير متاح");
  if (!bill.invoiceNumber) out.push("رقم الفاتورة غير متاح");
  if (bill.net === null) out.push("الصافي غير متاح" + (bill.unreadable.includes(FIELD_LABELS.net) ? " (غير مقروء)" : ""));
  if (bill.vat === null) out.push("الضريبة غير متاحة" + (bill.unreadable.includes(FIELD_LABELS.vat) ? " (غير مقروءة)" : ""));
  if (bill.total === null) {
    out.push("الإجمالي غير متاح" + (bill.unreadable.includes(FIELD_LABELS.total) ? " (غير مقروء)" : "") +
      (arithmetic.expected !== null ? "؛ الصافي + الضريبة = " + formatEgp(arithmetic.expected) : ""));
  }
  if (arithmetic.state === "mismatch" && arithmetic.delta !== null) {
    out.push("الإجمالي لا يساوي الصافي + الضريبة (" +
      (arithmetic.delta > 0 ? "زيادة " : "نقص ") + formatEgp(Math.abs(arithmetic.delta)) + ")");
  }
  if (bill.currency !== CURRENCY) out.push("الفاتورة بعملة " + bill.currency + ": التحويل بسعر معتمد من المحاسب");
  return out;
}

// ---------------------------------------------------------------------------
// Dedupe by vendor + invoice number (before coding; the expensive failure)
// ---------------------------------------------------------------------------
export interface KnownInvoice {
  vendor?: string | null;
  invoiceNumber?: string | null;
}

export interface DuplicateRecord {
  seq: number;
  line: number;
  vendor: string | null;
  invoiceNumber: string | null;
  /** 0 means it was already in the ledger. */
  keptSeq: number;
  reason: string;
}

function billScore(bill: Bill): number {
  let score = 0;
  if (billBlockers(bill, checkArithmetic(bill)).length === 0) score += 100;
  if (bill.total !== null) score += 20;
  if (bill.net !== null) score += 10;
  if (bill.vat !== null) score += 10;
  if (bill.invoiceDate) score += 5;
  if (bill.dueDate) score += 3;
  if (bill.sellerRegistration) score += 2;
  return score;
}

export function dedupeBills(bills: Bill[], known: KnownInvoice[] = []): { kept: Bill[]; duplicates: DuplicateRecord[] } {
  const knownKeys = new Set<string>();
  for (const item of known) {
    if (item && item.vendor && item.invoiceNumber) knownKeys.add(vendorKey(item.vendor) + "|" + invoiceKey(item.invoiceNumber));
  }
  const groups = new Map<string, Bill[]>();
  for (const bill of bills) {
    const key = bill.vendor && bill.invoiceNumber
      ? vendorKey(bill.vendor) + "|" + invoiceKey(bill.invoiceNumber)
      : "seq:" + bill.seq;
    const group = groups.get(key);
    if (group) group.push(bill);
    else groups.set(key, [bill]);
  }
  const kept: Bill[] = [];
  const duplicates: DuplicateRecord[] = [];
  for (const [key, group] of groups) {
    const ordered = [...group].sort((a, b) => billScore(b) - billScore(a) || a.seq - b.seq);
    if (knownKeys.has(key)) {
      for (const bill of ordered) {
        duplicates.push({
          seq: bill.seq, line: bill.line, vendor: bill.vendor, invoiceNumber: bill.invoiceNumber, keptSeq: 0,
          reason: "مسجلة قبل كده في الدفتر (نفس المورد ورقم الفاتورة)",
        });
      }
      continue;
    }
    const best = ordered[0];
    kept.push(best);
    for (const bill of ordered.slice(1)) {
      duplicates.push({
        seq: bill.seq, line: bill.line, vendor: bill.vendor, invoiceNumber: bill.invoiceNumber, keptSeq: best.seq,
        reason: "مكررة لبند " + best.seq + " (نفس المورد ورقم الفاتورة)",
      });
    }
  }
  kept.sort((a, b) => a.seq - b.seq);
  duplicates.sort((a, b) => a.seq - b.seq);
  return { kept, duplicates };
}

// ---------------------------------------------------------------------------
// Coding (vendor history or the bill itself; never a guessed account)
// ---------------------------------------------------------------------------
export interface VendorAccount { code: string; label: string | null; }
export type VendorAccountMap = Map<string, VendorAccount | "ambiguous">;

export function buildVendorAccountMap(
  input: Record<string, string | { code?: string; label?: string }> | undefined,
): VendorAccountMap {
  const map: VendorAccountMap = new Map();
  if (!input || typeof input !== "object") return map;
  for (const [name, value] of Object.entries(input)) {
    const key = vendorKey(name);
    if (!key) continue;
    const entry: VendorAccount = typeof value === "string"
      ? { code: value.trim(), label: null }
      : { code: String(value?.code ?? "").trim(), label: value?.label ? String(value.label).trim() : null };
    if (!entry.code) continue;
    const existing = map.get(key);
    if (existing && existing !== "ambiguous" && existing.code !== entry.code) { map.set(key, "ambiguous"); continue; }
    if (!existing) map.set(key, entry);
  }
  return map;
}

export interface CodingResult {
  accountCode: string | null;
  accountLabel: string;
  status: "unverified" | "needs_your_call";
  reason: string;
}

export function codeBill(bill: Bill, vendorAccounts: VendorAccountMap): CodingResult {
  const entry = bill.vendor ? vendorAccounts.get(vendorKey(bill.vendor)) : undefined;
  const fromBill = bill.accountCode;
  if (entry === "ambiguous") {
    return { accountCode: null, accountLabel: NOT_AVAILABLE, status: "needs_your_call", reason: "أكثر من كود محاسبي مسجل لنفس المورد؛ حدد الكود الصحيح." };
  }
  if (fromBill && entry && entry.code !== fromBill) {
    return { accountCode: null, accountLabel: NOT_AVAILABLE, status: "needs_your_call", reason: "الفاتورة تقول حساب " + fromBill + " وسجل المورد يقول " + entry.code + "." };
  }
  if (fromBill) {
    return { accountCode: fromBill, accountLabel: bill.accountLabel ?? NOT_AVAILABLE, status: "unverified", reason: "الكود مكتوب على الفاتورة؛ راجع إنه موجود في دفترك." };
  }
  if (entry) {
    return { accountCode: entry.code, accountLabel: entry.label ?? NOT_AVAILABLE, status: "unverified", reason: "من سجل تكويد المورد؛ يحتاج تأكيد إن الحساب موجود في الدفتر." };
  }
  return { accountCode: null, accountLabel: NOT_AVAILABLE, status: "needs_your_call", reason: "مورد جديد بدون سجل تكويد؛ اختار الحساب." };
}

// ---------------------------------------------------------------------------
// ETA-ready fields (the e-invoice the accountant can deduct VAT with)
// ---------------------------------------------------------------------------
export type EtaState = "ready" | "missing" | "unverified";
export interface EtaCheck {
  field: string;
  label: string;
  state: EtaState;
  detail: string;
}

const ETA_FIELDS: Array<[string, string]> = [
  ["sellerRegistration", "رقم تسجيل البائع"],
  ["invoiceNumber", "رقم الفاتورة"],
  ["invoiceDate", "تاريخ الفاتورة"],
  ["vat", "قيمة الضريبة"],
  ["total", "الإجمالي"],
  ["buyerRegistration", "رقم تسجيل المشتري (منشأتك)"],
];

export function etaChecks(bill: Bill, taxpayerRegistration: string | null): EtaCheck[] {
  const seller = bill.sellerRegistration;
  const buyer = bill.buyerRegistration ?? taxpayerRegistration;
  const registration = (value: string | null, label: string): EtaCheck => ({
    field: label,
    label,
    state: !value ? "missing" : /^\d{9}$/u.test(value) ? "ready" : "unverified",
    detail: value ?? NOT_AVAILABLE,
  });
  const byField: Record<string, EtaCheck> = {
    sellerRegistration: { ...registration(seller, ETA_FIELDS[0][1]), field: "sellerRegistration" },
    invoiceNumber: { field: "invoiceNumber", label: ETA_FIELDS[1][1], state: bill.invoiceNumber ? "ready" : "missing", detail: bill.invoiceNumber ?? NOT_AVAILABLE },
    invoiceDate: { field: "invoiceDate", label: ETA_FIELDS[2][1], state: bill.invoiceDate ? "ready" : "missing", detail: bill.invoiceDate ?? NOT_AVAILABLE },
    vat: { field: "vat", label: ETA_FIELDS[3][1], state: bill.vat === null ? "missing" : "ready", detail: formatEgp(bill.vat) },
    total: { field: "total", label: ETA_FIELDS[4][1], state: bill.total === null ? "missing" : "ready", detail: formatEgp(bill.total) },
    buyerRegistration: { ...registration(buyer, ETA_FIELDS[5][1]), field: "buyerRegistration" },
  };
  return ETA_FIELDS.map(([field]) => byField[field]);
}

// ---------------------------------------------------------------------------
// The memo
// ---------------------------------------------------------------------------
export interface StagedBill {
  memoId: string;
  seq: number;
  vendor: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  dueDate: string | null;
  net: number;
  vat: number;
  total: number;
  accountCode: string | null;
  accountLabel: string;
  codingStatus: CodingResult["status"];
  codingReason: string;
  etaMissing: string[];
  flags: string[];
}

export interface HeldBill {
  seq: number;
  line: number;
  source: BillSource;
  vendor: string | null;
  invoiceNumber: string | null;
  total: number | null;
  reasons: string[];
  unreadable: string[];
  ambiguous: string[];
}

export type DueState = "past_due" | "due_soon" | "later" | "no_due_date";

export interface PaymentBill {
  seq: number;
  invoiceNumber: string;
  total: number;
  dueDate: string | null;
  state: DueState;
  daysLate: number | null;
  flags: string[];
}

export interface PaymentGroup {
  vendor: string;
  amount: number;
  bills: PaymentBill[];
}

export interface PaymentProposal {
  proposedDate: string;
  today: string;
  groups: PaymentGroup[];
  amount: number | null;
  count: number;
  /** Bills due after the run window: named, not paid now. */
  deferred: Array<{ seq: number; vendor: string; invoiceNumber: string; total: number; dueDate: string | null }>;
  held: Array<{ seq: number; vendor: string | null; invoiceNumber: string | null; reason: string }>;
  credits: Array<{ seq: number; vendor: string; invoiceNumber: string; total: number }>;
  currency: typeof CURRENCY;
  executedBy: "owner";
  methods: string[];
  note: string;
}

export interface ApMemo {
  tenantSlug: string;
  preparedOn: string;
  status: typeof STAGING_STATUS;
  ledgerWrite: false;
  payment: false;
  currency: typeof CURRENCY;
  timeZone: typeof TIME_ZONE;
  period: { from: string | null; to: string | null };
  staged: StagedBill[];
  held: HeldBill[];
  duplicates: DuplicateRecord[];
  totals: {
    staged: number | null;
    payable: number | null;
    credits: number | null;
    vat: number | null;
    count: number;
    creditCount: number;
    held: number;
    duplicates: number;
  };
  paymentProposal: PaymentProposal;
  eta: { fields: Array<{ field: string; label: string; missing: number; bills: number[] }>; complete: number; total: number };
  questions: string[];
}

export interface ApBatchInput {
  tenantSlug: string;
  bills?: Array<Record<string, unknown>>;
  billsCsv?: string;
  billsText?: string | string[];
  vendorAccounts?: Record<string, string | { code?: string; label?: string }>;
  taxpayer?: { registrationNumber?: string | null };
  knownInvoices?: KnownInvoice[];
  paymentDate?: string | null;
  now: Date;
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function sumMinor(values: number[]): number | null {
  return values.length ? fromMinor(values.reduce((sum, value) => sum + toMinor(value), 0)) : null;
}

function stagedFlags(bill: Bill, coding: CodingResult, today: string): string[] {
  const flags: string[] = [];
  if (!bill.invoiceDate) flags.push("تاريخ الفاتورة غير متاح");
  if (!bill.dueDate) flags.push(bill.terms ? "تاريخ الاستحقاق غير متاح (الشروط: " + bill.terms + ")" : "تاريخ الاستحقاق غير متاح");
  if (!bill.sellerRegistration) flags.push("رقم تسجيل البائع غير متاح");
  if (!bill.buyerRegistration) flags.push("رقم تسجيل المشتري غير متاح (تحقق من بيانات الممول)");
  if (coding.status === "needs_your_call") flags.push("التكويد يحتاج قرارك: " + coding.reason);
  if (bill.invoiceDate && bill.invoiceDate > today) flags.push("تاريخ الفاتورة في المستقبل: راجع التاريخ");
  if (!bill.currencyStated) flags.push("العملة غير مذكورة؛ المذكرة بالجنيه المصري");
  if (bill.total !== null && bill.total <= 0) flags.push("إشعار دائن أو مبلغ صفر: لا يدخل اقتراح الدفع");
  return flags;
}

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
}

function buildPaymentProposal(
  staged: StagedBill[], held: HeldBill[], duplicates: DuplicateRecord[], today: string, paymentDate: string | null,
): PaymentProposal {
  const proposedDate = paymentDate && parseDateText(paymentDate) ? parseDateText(paymentDate)! : today;
  const windowEnd = addDays(proposedDate, 7);
  const groups = new Map<string, { vendor: string; bills: PaymentBill[] }>();
  const credits: PaymentProposal["credits"] = [];
  const deferred: PaymentProposal["deferred"] = [];
  const heldForPayment: PaymentProposal["held"] = held.map(row =>
    ({ seq: row.seq, vendor: row.vendor, invoiceNumber: row.invoiceNumber, reason: row.reasons.join("؛ ") }));
  for (const bill of staged) {
    if (bill.total <= 0) {
      credits.push({ seq: bill.seq, vendor: bill.vendor, invoiceNumber: bill.invoiceNumber, total: bill.total });
      continue;
    }
    if (!bill.dueDate) {
      heldForPayment.push({ seq: bill.seq, vendor: bill.vendor, invoiceNumber: bill.invoiceNumber,
        reason: "تاريخ الاستحقاق غير متاح: حدده قبل الدفع" });
      continue;
    }
    if (bill.dueDate > windowEnd) {
      deferred.push({ seq: bill.seq, vendor: bill.vendor, invoiceNumber: bill.invoiceNumber, total: bill.total, dueDate: bill.dueDate });
      continue;
    }
    const state: DueState = bill.dueDate < today ? "past_due" : "due_soon";
    const daysLate = bill.dueDate < today ? daysBetween(bill.dueDate, today) : null;
    const key = vendorKey(bill.vendor);
    const entry = groups.get(key) ?? { vendor: bill.vendor, bills: [] };
    entry.bills.push({
      seq: bill.seq, invoiceNumber: bill.invoiceNumber, total: bill.total,
      dueDate: bill.dueDate, state, daysLate, flags: bill.flags,
    });
    groups.set(key, entry);
  }
  const rank: Record<DueState, number> = { past_due: 0, due_soon: 1, later: 2, no_due_date: 3 };
  const groupRank = (bills: PaymentBill[]): number => Math.min(...bills.map(bill => rank[bill.state]));
  const maxLate = (bills: PaymentBill[]): number => Math.max(0, ...bills.map(bill => bill.daysLate ?? 0));
  const ordered = [...groups.values()]
    .sort((a, b) => groupRank(a.bills) - groupRank(b.bills) || maxLate(b.bills) - maxLate(a.bills) ||
      (a.bills[0]?.dueDate ?? "9999-12-31").localeCompare(b.bills[0]?.dueDate ?? "9999-12-31") ||
      a.vendor.localeCompare(b.vendor))
    .map(group => ({
      vendor: group.vendor,
      amount: fromMinor(group.bills.reduce((sum, bill) => sum + toMinor(bill.total), 0)),
      bills: group.bills.sort((a, b) => rank[a.state] - rank[b.state] || (b.daysLate ?? 0) - (a.daysLate ?? 0)),
    }));
  const count = ordered.reduce((sum, group) => sum + group.bills.length, 0);
  return {
    proposedDate,
    today,
    groups: ordered,
    amount: count ? fromMinor(ordered.reduce((sum, group) => sum + toMinor(group.amount), 0)) : null,
    count,
    deferred,
    held: heldForPayment,
    credits,
    currency: CURRENCY,
    executedBy: "owner",
    methods: ["تحويل بنكي من حساب المنشأة", "إنستاباي"],
    note: "الدفع ينفذه المالك من حساب المنشأة البنكي أو من إنستاباي؛ ميزان لا يدفع ولا يحتفظ ببيانات الحسابات البنكية. الموافقة على الاقتراح ليست دفعة" +
      (deferred.length ? "، و" + deferred.length + " فاتورة مؤجلة خارج نافذة الدفعة." : "، ولا فاتورة مؤجلة.") +
      (duplicates.length ? " و" + duplicates.length + " فاتورة مكررة اتشالت قبل التجهيز." : ""),
  };
}

export function assembleApMemo(input: ApBatchInput): ApMemo {
  assertTenant(input.tenantSlug);
  const now = input.now ?? new Date();
  const today = cairoDate(now);
  const bills = parseAllBills(input);
  if (!bills.length) throw new ApProcessorInputError("no_bills");
  const vendorAccounts = buildVendorAccountMap(input.vendorAccounts);
  const taxpayerRegistration = input.taxpayer?.registrationNumber ?? null;
  const { kept, duplicates } = dedupeBills(bills, input.knownInvoices ?? []);

  const rows = kept.map(bill => {
    const arithmetic = checkArithmetic(bill);
    return {
      bill, arithmetic,
      coding: codeBill(bill, vendorAccounts),
      eta: etaChecks(bill, taxpayerRegistration),
      blockers: billBlockers(bill, arithmetic),
    };
  });
  const stagedRows = rows.filter(row => row.blockers.length === 0);
  const heldRows = rows.filter(row => row.blockers.length > 0);

  const staged: StagedBill[] = stagedRows.map(row => ({
    memoId: "ap-" + String(row.bill.seq).padStart(3, "0") + "-" +
      fnv1aHex(row.bill.vendor + "|" + row.bill.invoiceNumber + "|" + String(row.bill.total)),
    seq: row.bill.seq,
    vendor: row.bill.vendor!,
    invoiceNumber: row.bill.invoiceNumber!,
    invoiceDate: row.bill.invoiceDate,
    dueDate: row.bill.dueDate,
    net: row.bill.net!,
    vat: row.bill.vat!,
    total: row.bill.total!,
    accountCode: row.coding.accountCode,
    accountLabel: row.coding.accountLabel,
    codingStatus: row.coding.status,
    codingReason: row.coding.reason,
    etaMissing: row.eta.filter(check => check.state !== "ready").map(check => check.label),
    flags: stagedFlags(row.bill, row.coding, today),
  }));

  const held: HeldBill[] = heldRows.map(row => ({
    seq: row.bill.seq,
    line: row.bill.line,
    source: row.bill.source,
    vendor: row.bill.vendor,
    invoiceNumber: row.bill.invoiceNumber,
    total: row.bill.total,
    reasons: row.blockers,
    unreadable: row.bill.unreadable,
    ambiguous: row.bill.ambiguous,
  }));

  const dates = kept.map(bill => bill.invoiceDate).filter((value): value is string => !!value).sort();
  const paymentProposal = buildPaymentProposal(staged, held, duplicates, today, input.paymentDate ?? null);

  const etaFields = ETA_FIELDS.map(([field, label]) => {
    const missingSeqs = rows
      .filter(row => row.eta.find(check => check.field === field)?.state !== "ready")
      .map(row => row.bill.seq);
    return { field, label, missing: missingSeqs.length, bills: missingSeqs.slice(0, LIST_CAP) };
  });

  const questions: string[] = [];
  const name = (row: { bill: Bill }): string =>
    "بند " + row.bill.seq + " (" + (row.bill.vendor ?? NOT_AVAILABLE) + "، فاتورة " + (row.bill.invoiceNumber ?? NOT_AVAILABLE) + ")";
  for (const row of rows.filter(row => row.bill.unreadable.length)) {
    questions.push(name(row) + ": الحقول غير المقروءة (" + row.bill.unreadable.join("، ") + "). ابعت صورة أوضح أو اكتب المبلغ.");
  }
  for (const row of rows.filter(row => row.arithmetic.state === "mismatch")) {
    questions.push(name(row) + ": الإجمالي " + formatEgp(row.arithmetic.total) + " والصافي + الضريبة " + formatEgp(row.arithmetic.expected) + ". أي رقم الصحيح؟");
  }
  for (const row of rows.filter(row => !row.bill.sellerRegistration)) {
    questions.push(name(row) + ": رقم تسجيل البائع غير موجود. الفاتورة الإلكترونية برقم التسجيل مطلوبة لخصم الضريبة؛ اطلبه من المورد.");
  }
  for (const row of rows.filter(row => !row.bill.dueDate)) {
    questions.push(name(row) + ": تاريخ الاستحقاق غير متاح" + (row.bill.terms ? " (الشروط: " + row.bill.terms + ")" : "") + ". إمتى الفاتورة مستحقة؟");
  }
  for (const row of rows.filter(row => row.coding.status === "needs_your_call")) {
    questions.push(name(row) + ": " + row.coding.reason);
  }
  for (const row of rows.filter(row => row.bill.currency !== CURRENCY)) {
    questions.push(name(row) + ": الفاتورة بعملة " + row.bill.currency + ". محتاج سعر التحويل المعتمد من المحاسب قبل أي قيد.");
  }
  for (const row of rows.filter(row => row.bill.total !== null && row.bill.total < 0)) {
    questions.push(name(row) + ": مبلغ سالب (إشعار دائن). هل مربوط بفاتورة أصلية؟");
  }
  if (!taxpayerRegistration) questions.push("بيانات الممول (رقم التسجيل) غير متاحة؛ رقم المشتري في الفاتورة الإلكترونية هيظهر غير متاح.");
  const capped = questions.slice(0, 12);
  if (questions.length > 12) capped.push("و" + (questions.length - 12) + " سؤال آخر في المذكرة الكاملة.");

  return {
    tenantSlug: input.tenantSlug,
    preparedOn: today,
    status: STAGING_STATUS,
    ledgerWrite: false,
    payment: false,
    currency: CURRENCY,
    timeZone: TIME_ZONE,
    period: { from: dates[0] ?? null, to: dates[dates.length - 1] ?? null },
    staged,
    held,
    duplicates,
    totals: {
      staged: sumMinor(staged.map(row => row.total)),
      payable: sumMinor(staged.filter(row => row.total > 0).map(row => row.total)),
      credits: sumMinor(staged.filter(row => row.total < 0).map(row => -row.total)),
      vat: sumMinor(staged.map(row => row.vat)),
      count: staged.length,
      creditCount: staged.filter(row => row.total < 0).length,
      held: held.length,
      duplicates: duplicates.length,
    },
    paymentProposal,
    eta: { fields: etaFields, complete: rows.filter(row => row.eta.every(check => check.state === "ready")).length, total: rows.length },
    questions: capped,
  };
}

// ---------------------------------------------------------------------------
// Rendering (MSA for the memo, Egyptian Arabic for the spoken summary)
// ---------------------------------------------------------------------------
const cell = (value: string | number | null | undefined): string =>
  String(value ?? NOT_AVAILABLE).replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");

const csvCell = (value: string): string =>
  /[",\n]/u.test(value) ? '"' + value.replace(/"/gu, '""') + '"' : value;

export function renderApMemo(memo: ApMemo): string {
  const out: string[] = [];
  out.push("# مذكرة فواتير الموردين للقيد", "");
  out.push("- المنشأة: " + memo.tenantSlug);
  out.push("- تاريخ الإعداد: " + memo.preparedOn + " (Africa/Cairo)");
  out.push("- فترة الفواتير: " + (memo.period.from ?? NOT_AVAILABLE) + " إلى " + (memo.period.to ?? NOT_AVAILABLE));
  out.push("- العملة: EGP (الجنيه المصري)");
  out.push("- الحالة: مذكرة قيد مجهزة للمراجعة. **لم يتم تسجيل أي قيد في الدفتر، ولم يتم أي دفع.**", "");

  out.push("## الملخص", "");
  out.push("| البند | العدد | المبلغ (EGP) |", "|---|---|---|");
  out.push("| فواتير جاهزة للقيد | " + memo.totals.count + " | " + formatEgp(memo.totals.staged) + " |");
  out.push("| اقتراح الدفعة (موجبة) | " + memo.paymentProposal.count + " | " + formatEgp(memo.paymentProposal.amount) + " |");
  out.push("| إشعارات دائنة أو مبالغ سالبة | " + memo.totals.creditCount + " | " + (memo.totals.creditCount ? formatEgp(memo.totals.credits) : "—") + " |");
  out.push("| فواتير موقوفة | " + memo.held.length + " | — |");
  out.push("| فواتير مكررة اتشالت | " + memo.duplicates.length + " | — |", "");
  out.push("الضريبة في القيود المجهزة: " + formatEgp(memo.totals.vat) + ". المبالغ الموقوفة لا تدخل أي إجمالي.", "");

  out.push("## القيود المجهزة", "");
  if (!memo.staged.length) {
    out.push("لا توجد فواتير جاهزة للقيد في هذه الدفعة.", "");
  } else {
    out.push("| # | المورد | رقم الفاتورة | تاريخ الفاتورة | الاستحقاق | الصافي | الضريبة | الإجمالي | الحساب | ملاحظات |");
    out.push("|---|---|---|---|---|---|---|---|---|---|");
    for (const row of memo.staged) {
      out.push("| " + [
        row.seq, cell(row.vendor), cell(row.invoiceNumber),
        row.invoiceDate ?? NOT_AVAILABLE, row.dueDate ?? NOT_AVAILABLE,
        formatEgp(row.net), formatEgp(row.vat), formatEgp(row.total),
        cell(row.accountCode ? row.accountCode + (row.accountLabel !== NOT_AVAILABLE ? " · " + row.accountLabel : "") + (row.codingStatus === "unverified" ? " (غير مؤكد)" : "") : NOT_AVAILABLE),
        cell(row.flags.length ? row.flags.join("؛ ") : "—"),
      ].join(" | ") + " |");
    }
    out.push("");
    out.push("## نسخة للاستيراد (CSV)", "", "```csv",
      "vendor,invoice_number,invoice_date,due_date,net,vat,total,account_code",
      ...memo.staged.map(row => [
        csvCell(row.vendor), csvCell(row.invoiceNumber), row.invoiceDate ?? "", row.dueDate ?? "",
        row.net.toFixed(2), row.vat.toFixed(2), row.total.toFixed(2), row.accountCode ?? "",
      ].join(",")),
      "```", "");
  }

  out.push("## فواتير موقوفة (محتاجة منك)", "");
  if (!memo.held.length) out.push("لا يوجد.", "");
  else {
    for (const row of memo.held.slice(0, LIST_CAP)) {
      out.push("- بند " + row.seq + " · " + (row.vendor ?? NOT_AVAILABLE) + " · فاتورة " + (row.invoiceNumber ?? NOT_AVAILABLE) + ": " + row.reasons.join("؛ "));
    }
    if (memo.held.length > LIST_CAP) out.push("- وغيرها " + (memo.held.length - LIST_CAP) + " فاتورة.");
    out.push("");
  }

  out.push("## فواتير مكررة", "");
  if (!memo.duplicates.length) out.push("لا يوجد.", "");
  else {
    for (const row of memo.duplicates.slice(0, LIST_CAP)) {
      out.push("- بند " + row.seq + " · " + (row.vendor ?? NOT_AVAILABLE) + " · فاتورة " + (row.invoiceNumber ?? NOT_AVAILABLE) + ": " + row.reason);
    }
    if (memo.duplicates.length > LIST_CAP) out.push("- وغيرها " + (memo.duplicates.length - LIST_CAP) + " فاتورة.");
    out.push("");
  }

  out.push("## حقول الفاتورة الإلكترونية (ETA)", "");
  out.push("الحقول المطلوبة لخصم ضريبة المدخلات من الفاتورة الإلكترونية (ETA Invoice v1.0). الناقص يحتاج منك أو من المورد.", "");
  out.push("| الحقل | ناقص أو غير مؤكد في |", "|---|---|");
  for (const field of memo.eta.fields) {
    out.push("| " + field.label + " | " + (field.missing ? field.missing + " من " + memo.eta.total + " (بند " + field.bills.join("، ") + ")" : "مكتمل") + " |");
  }
  out.push("", "فواتير مكتملة الحقول: " + memo.eta.complete + " من " + memo.eta.total + ".", "");

  out.push(renderPaymentProposal(memo), "");

  out.push("## أسئلة لك أو للمحاسب", "");
  if (!memo.questions.length) out.push("لا يوجد.");
  else memo.questions.forEach((question, index) => out.push((index + 1) + ". " + question));
  out.push("");

  out.push("## حدود هذه المذكرة", "");
  out.push("- هذه مذكرة عمل للمراجعة، وليست قيدًا في الدفتر ولا أمر دفع ولا استشارة ضريبية.");
  out.push("- البيانات من الفواتير التي أرسلتها، ولم يتم التحقق منها من بوابة مصلحة الضرائب.");
  out.push("- ميزان لا يكتب فواتير في الدفتر ولا يدفع، ولا يحتفظ ببيانات حسابات الموردين البنكية.");
  out.push("- الدفع ينفذه المالك من البنك أو إنستاباي، ثم يسجل السداد في دفتره أو عند محاسبه.");
  return out.join("\n");
}

export function renderPaymentProposal(memo: ApMemo): string {
  const proposal = memo.paymentProposal;
  const out: string[] = [];
  out.push("## اقتراح الدفعة (لا يُنفَّذ من ميزان)", "");
  out.push("- تاريخ الدفعة المقترح: " + proposal.proposedDate);
  out.push("- الإجمالي المقترح: " + formatEgp(proposal.amount) + " عبر " + proposal.count + " فاتورة");
  out.push("- طرق الدفع: " + proposal.methods.join(" أو ") + " — ينفذها المالك");
  out.push("- الموافقة على هذا الاقتراح ليست دفعة، والتنفيذ خارج ميزان.", "");
  if (!proposal.groups.length) {
    out.push("لا توجد فواتير مؤهلة لاقتراح دفعة.", "");
  } else {
    out.push("| المورد | الفواتير | الإجمالي (EGP) | أقرب استحقاق |");
    out.push("|---|---|---|---|");
    for (const group of proposal.groups) {
      const bills = group.bills.map(bill => bill.invoiceNumber + " (" + paymentStateLabel(bill) + ")").join("، ");
      const due = group.bills
        .map(bill => bill.dueDate)
        .filter((value): value is string => !!value)
        .sort()[0] ?? NOT_AVAILABLE;
      out.push("| " + cell(group.vendor) + " | " + cell(bills) + " | " + formatEgp(group.amount) + " | " + due + " |");
    }
    out.push("");
  }
  if (proposal.deferred.length) {
    out.push("### مؤجلة للدفعة الجاية (خارج نافذة الدفعة)", "");
    for (const row of proposal.deferred.slice(0, LIST_CAP)) {
      out.push("- " + row.vendor + " · فاتورة " + row.invoiceNumber + ": " + formatEgp(row.total) + " مستحقة " + (row.dueDate ?? NOT_AVAILABLE));
    }
    if (proposal.deferred.length > LIST_CAP) out.push("- وغيرها " + (proposal.deferred.length - LIST_CAP));
    out.push("");
  }
  if (proposal.credits.length) {
    out.push("### إشعارات دائنة (لا تُخصم تلقائيًا)", "");
    for (const credit of proposal.credits) {
      out.push("- " + credit.vendor + " · فاتورة " + credit.invoiceNumber + ": " + formatEgp(-credit.total) + " دائن. القرار لك: تخصمها أو تحتفظ بها.");
    }
    out.push("");
  }
  if (proposal.held.length) {
    out.push("### فواتير مش داخلة الاقتراح", "");
    for (const row of proposal.held.slice(0, LIST_CAP)) {
      out.push("- " + (row.vendor ?? NOT_AVAILABLE) + " · فاتورة " + (row.invoiceNumber ?? NOT_AVAILABLE) + ": " + row.reason);
    }
    if (proposal.held.length > LIST_CAP) out.push("- وغيرها " + (proposal.held.length - LIST_CAP));
    out.push("");
  }
  out.push("> " + proposal.note);
  return out.join("\n");
}

const DUE_LABELS: Record<DueState, string> = {
  past_due: "متأخرة",
  due_soon: "مستحقة قريبًا",
  later: "لاحقًا",
  no_due_date: "بدون تاريخ استحقاق",
};

function paymentStateLabel(bill: PaymentBill): string {
  if (bill.state === "past_due" && bill.daysLate !== null) return "متأخرة " + bill.daysLate + " يوم";
  return DUE_LABELS[bill.state];
}

export function apSummaryEgyptianAr(memo: ApMemo): string {
  const parts: string[] = [];
  if (memo.staged.length) {
    parts.push("عندك " + memo.staged.length + " فاتورة جاهزة للقيد بإجمالي " + formatEgp(memo.totals.staged) + " وضريبة " + formatEgp(memo.totals.vat) + ".");
    if (memo.paymentProposal.amount !== null) {
      parts.push("اقتراح الدفعة " + formatEgp(memo.paymentProposal.amount) + " يوم " + memo.paymentProposal.proposedDate + "، والدفع منك إنت من البنك أو إنستاباي.");
    } else {
      parts.push("مفيش اقتراح دفعة دلوقتي: مفيش فواتير جاهزة مستحقة خلال نافذة الدفعة.");
    }
  } else {
    parts.push("مفيش فواتير جاهزة للقيد في الدفعة دي.");
  }
  if (memo.held.length) {
    parts.push("فيه " + memo.held.length + " فاتورة موقوفة محتاجة منك: " +
      memo.held.slice(0, 3).map(row => (row.vendor ?? "مورد") + " " + (row.invoiceNumber ?? "")).join("، ") + ".");
  }
  if (memo.duplicates.length) parts.push("و" + memo.duplicates.length + " فاتورة مكررة اتشالت.");
  parts.push("مافيش أي قيد في الدفتر ولا دفع حصل من ميزان؛ كله مستني مراجعتك.");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Persistence: document index + review tasks. No ledger write, no payment.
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

export interface ApDocumentRow {
  id: string;
  kind: string;
  title: string;
  reference: string | null;
  created_at: number;
}

/** Tenant-scoped read of this skill's index rows in `business_documents`. */
export async function readApDocuments(env: ApEnv, tenantSlug: string, limit = 100): Promise<ApDocumentRow[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return [];
  const capped = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  try {
    const rows = await env.DB.prepare(
      "SELECT id,kind,title,reference,created_at FROM business_documents WHERE tenant_slug=? AND reference LIKE 'ap:%' ORDER BY created_at DESC,id LIMIT ?",
    ).bind(tenantSlug, capped).all<ApDocumentRow>();
    return rows.results;
  } catch {
    // Migration 025 may not be applied: the index is then simply unavailable.
    return [];
  }
}

export interface ApTaskRow {
  id: string;
  role: string;
  state: string;
  result: string | null;
}

/** Tenant-scoped re-read of one review task (the staged rows live in its result). */
export async function readApTask(env: ApEnv, tenantSlug: string, taskId: string): Promise<ApTaskRow | null> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug) || !/^[a-zA-Z0-9_-]{1,128}$/u.test(taskId)) return null;
  try {
    return await env.DB.prepare("SELECT id,role,state,result FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(taskId, tenantSlug).first<ApTaskRow>();
  } catch {
    return null;
  }
}

async function insertReviewTask(env: ApEnv, tenantSlug: string, id: string, brief: string, result: string): Promise<boolean> {
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(id, tenantSlug, AP_SKILL_ID, brief, result, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(id, tenantSlug).first<{ state: string }>();
    return task?.state === "review";
  } catch {
    return false;
  }
}

export interface StageApInput {
  bills?: Array<Record<string, unknown>>;
  billsCsv?: string;
  billsText?: string | string[];
  vendorAccounts?: Record<string, string | { code?: string; label?: string }>;
  taxpayer?: { registrationNumber?: string | null };
  knownInvoices?: KnownInvoice[];
  paymentDate?: string | null;
  now?: Date;
  idempotencyKey?: string;
}

export interface StagedApBatch {
  ok: boolean;
  detail: string;
  status: "staged_for_review" | "not_staged";
  /** Always false: there is no ledger write in this skill. */
  ledgerWrite: false;
  /** Always false: there is no payment in this skill. */
  payment: false;
  documentId?: string;
  reference?: string;
  memoTaskId?: string | null;
  paymentTaskId?: string | null;
  verified?: boolean;
  memo?: ApMemo;
}

export async function stageApBatch(env: ApEnv, tenantSlug: string, input: StageApInput): Promise<StagedApBatch> {
  const fail = (detail: string): StagedApBatch =>
    ({ ok: false, detail, status: "not_staged", ledgerWrite: false, payment: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  const now = input.now ?? new Date();
  let memo: ApMemo;
  try {
    memo = assembleApMemo({ ...input, tenantSlug, now });
  } catch (error) {
    return fail(error instanceof ApProcessorInputError ? error.message : "ap_memo_failed");
  }
  const memoText = renderApMemo(memo);
  const paymentText = renderPaymentProposal(memo);
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug,
    bills: input.bills ?? [], csv: input.billsCsv ?? null, text: input.billsText ?? null,
    vendors: input.vendorAccounts ?? {}, known: input.knownInvoices ?? [], pay: input.paymentDate ?? null,
  }));
  const idempotencyKey = input.idempotencyKey ?? "ap:" + fingerprint;
  const documentId = await derivedId("doc-", "ap-processor-memo-v1", tenantSlug, idempotencyKey);
  const reference = ("ap:" + memo.preparedOn + ";memo:" + documentId).slice(0, 256);
  const title = ("مذكرة فواتير الموردين " + memo.preparedOn + " — " + memo.staged.length + " قيد جاهز").slice(0, 200);
  try {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)",
    ).bind(documentId, tenantSlug, "report", title, reference).run();
  } catch {
    return fail("document_store_unavailable");
  }
  // Success is proven by a tenant-scoped re-read, not by the insert's return.
  const savedDocument = await env.DB.prepare(
    "SELECT id,kind,title FROM business_documents WHERE id=? AND tenant_slug=?",
  ).bind(documentId, tenantSlug).first<{ id: string; kind: string; title: string }>();
  if (!savedDocument) return fail("document_not_verified");

  // The coding gate: a review task holding the memo. It is not a ledger write.
  const memoTaskId = "owner-" + await sha256Hex(JSON.stringify(["ap-processor-memo-review-v1", tenantSlug, documentId]));
  const memoBrief = ("مراجعة مذكرة فواتير الموردين " + memo.preparedOn + ": " + memo.staged.length +
    " قيد جاهز بإجمالي " + formatEgp(memo.totals.staged) + ". الموافقة على المذكرة ليست قيدًا في الدفتر ولا دفعًا.").slice(0, 1000);
  // The task result is the only content store (the document row is an index),
  // so the memo is kept whole: a truncated memo would lose staged rows.
  const memoResult = memoText;
  const queuedMemo = await insertReviewTask(env, tenantSlug, memoTaskId, memoBrief, memoResult);

  // The payment gate is a second, separate review task. It never pays either.
  let paymentTaskId: string | null = null;
  let queuedPayment = false;
  if (memo.paymentProposal.count > 0) {
    paymentTaskId = "owner-" + await sha256Hex(JSON.stringify(["ap-processor-payment-review-v1", tenantSlug, documentId]));
    const paymentBrief = ("مراجعة اقتراح دفعة الموردين " + memo.preparedOn + ": " + formatEgp(memo.paymentProposal.amount) +
      " عبر " + memo.paymentProposal.count + " فاتورة. الدفع ينفذه المالك من البنك أو إنستاباي، وميزان لا يدفع.").slice(0, 1000);
    const paymentResult = paymentText;
    queuedPayment = await insertReviewTask(env, tenantSlug, paymentTaskId, paymentBrief, paymentResult);
  }

  return {
    ok: true,
    detail: "تم تسجيل مذكرة فواتير الموردين" +
      (queuedMemo ? " ومهمة مراجعة القيد" : " (مهمة مراجعة القيد لم تُدرج)") +
      (queuedPayment ? " ومهمة مراجعة الدفع" : "") +
      ". لا يوجد قيد في الدفتر ولا دفع.",
    status: memo.staged.length ? STAGING_STATUS : "not_staged",
    ledgerWrite: false,
    payment: false,
    documentId,
    reference,
    memoTaskId: queuedMemo ? memoTaskId : null,
    paymentTaskId: queuedPayment ? paymentTaskId : null,
    verified: true,
    memo,
  };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const apProcessorLabel: readonly [string, string] = [
  "فواتير الموردين والقيد والدفع",
  "تقرأ فواتير الموردين من نص أو CSV أو صورة مقروءة، تستخرج المورد ورقم الفاتورة والتاريخ والصافي والضريبة والإجمالي، تتأكد من الحساب وتكشف التكرار، وتجهز مذكرة قيد جاهزة للدفتر واقتراح دفعة. لا تكتب في الدفتر ولا تدفع أي مبلغ.",
];

function briefInput(brief: string): Record<string, unknown> | null {
  const text = String(brief ?? "").trim();
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Not JSON: a bill text or a CSV is the normal voice/WhatsApp input.
  }
  const first = text.split(/\r?\n/u)[0] ?? "";
  if (/[,;\t]/u.test(first) && /(?:invoice|vendor|supplier|total|net|vat|date|فاتورة|مورد|إجمالي|ضريبة|تاريخ)/iu.test(first)) {
    return { billsCsv: text };
  }
  return { billsText: text };
}

/**
 * `brief` is the JSON the owner chat prepares:
 * `{ bills?: [...], billsCsv?, billsText?, vendorAccounts?, taxpayer?, knownInvoices?, paymentDate?, idempotencyKey? }`.
 * A raw bill text or CSV is accepted too. Anything else is answered with what
 * is missing, never with invented figures.
 */
export async function runApProcessor(env: ApEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  const input = briefInput(brief);
  if (!input) {
    return "محتاج فواتير الموردين: ابعت نص الفاتورة أو CSV أو JSON فيه {\"bills\":[...]}، ولو عندك سجل تكويد الموردين ابعته معاهم. أنا مش هخترع مبلغ ولا مورد.";
  }
  const saved = await stageApBatch(env, tenantSlug, {
    bills: Array.isArray(input.bills) ? input.bills as Array<Record<string, unknown>> : undefined,
    billsCsv: typeof input.billsCsv === "string" ? input.billsCsv : undefined,
    billsText: typeof input.billsText === "string" || Array.isArray(input.billsText) ? input.billsText as string | string[] : undefined,
    vendorAccounts: input.vendorAccounts && typeof input.vendorAccounts === "object"
      ? input.vendorAccounts as Record<string, string | { code?: string; label?: string }> : undefined,
    taxpayer: input.taxpayer && typeof input.taxpayer === "object"
      ? input.taxpayer as { registrationNumber?: string | null } : undefined,
    knownInvoices: Array.isArray(input.knownInvoices) ? input.knownInvoices as KnownInvoice[] : undefined,
    paymentDate: typeof input.paymentDate === "string" ? input.paymentDate : undefined,
    idempotencyKey: typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined,
    now,
  });
  if (!saved.ok || !saved.memo) {
    return saved.detail === "no_bills"
      ? "مش لاقي فاتورة مقروءة في اللي بعته. ابعت نص الفاتورة أو CSV فيه على الأقل المورد أو رقم الفاتورة أو مبلغ، وأنا مش هخترع الناقص."
      : "مقدرتش أجهز المذكرة: " + saved.detail;
  }
  return [
    apSummaryEgyptianAr(saved.memo),
    "المستند: " + saved.documentId +
      (saved.memoTaskId ? " · مهمة مراجعة القيد: " + saved.memoTaskId : " · مهمة مراجعة القيد محتاجة متابعة.") +
      (saved.paymentTaskId ? " · مهمة مراجعة الدفع: " + saved.paymentTaskId : ""),
    "راجع المذكرة قبل أي قيد أو دفع. ميزان ما بيكتبش في الدفتر وما بيدفعش.",
  ].join("\n");
}
