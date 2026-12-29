// ============================================================================
// Invoice chase - AR aging to Arabic reminder drafts (Mizan business skill)
// ============================================================================
// Intended path: src/lib/skills/invoice-chase.ts
//
// Flow:  AR aging (CSV) -> settlement cross-check
//        -> overdue classification + payer tone -> consolidated Arabic drafts
//        -> one approval task. Nothing is sent from here.
//
// Rules:
//   - Every D1 statement is scoped by tenant_slug.
//   - A missing balance is null and renders "غير متاح"; it is never zero and
//     no total is computed across it.
//   - A settlement never reduces a balance; it only flags "possibly paid".
//   - Reminder text is Modern Standard Arabic; the owner-facing summary is
//     Egyptian Arabic. Dates and "today" use Africa/Cairo.
//   - No import: this file is self-contained so it can be dropped into the
//     repo and tested directly with `node --test`.

export const MISSING_AR = "غير متاح";
export const CAIRO_TIME_ZONE = "Africa/Cairo";
export const POSSIBLY_PAID_DAYS = 14;
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;

// ---------------------------------------------------------------------------
// Minimal D1 surface (D1Database is structurally compatible)
// ---------------------------------------------------------------------------
interface D1ResultMeta { changes?: number }
interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: D1ResultMeta }>;
}
interface D1Like { prepare(sql: string): D1Prepared }
export interface ChaseEnv { DB: D1Like }

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new Error("invalid_tenant_slug");
}

function isMissingTable(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return /no such (?:table|column|index)/iu.test(message) || /has no column named/iu.test(message);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type ArSourceKind = "csv";

export interface ArInvoice {
  customer: string;
  customer_email: string | null;
  invoice_number: string;
  issued_date: string | null;
  due_date: string | null;
  /** null means the ledger did not say. It is never coerced to 0. */
  balance: number | null;
  /** ISO 4217 code. */
  currency: string;
  invoice_url: string | null;
  status: string | null;
}

export interface ArReadResult {
  invoices: ArInvoice[];
  source: ArSourceKind;
  notes: string[];
}

export interface PaymentHistory {
  customer: string;
  due_date: string;
  paid_date: string | null;
}

export type AgingBucket = "d1_30" | "d31_60" | "d61_90" | "d90_plus";
export type PayerScore = "good-payer" | "occasionally-late" | "repeat-late";
export type Tone = "gentle" | "neutral" | "firm";

export interface OverdueRow extends ArInvoice {
  due_date: string;
  days_late: number;
  bucket: AgingBucket;
  score: PayerScore;
  tone: Tone;
}

export interface SkippedInvoice {
  invoice_number: string;
  customer: string;
  reason: string;
}

export interface Settlement {
  customer?: string | null;
  email?: string | null;
  invoice_number?: string | null;
  amount?: number | null;
  currency?: string | null;
  settled_at: string;
  source: string;
  reference?: string | null;
}

export type SettlementMatch = "invoice_number" | "email" | "name_only";

export interface PossiblePaidFlag {
  invoice_number: string;
  customer: string;
  settlement: Settlement;
  match: SettlementMatch;
  days_ago: number;
}

export type ReminderChannel = "email" | "whatsapp";

export interface DraftInvoiceLine {
  invoice_number: string;
  amount: number | null;
  currency: string;
  due_date: string;
  days_late: number;
}

export interface ReminderDraft {
  id: string;
  customer: string;
  to: string | null;
  tone: Tone;
  score: PayerScore;
  channel: ReminderChannel;
  subject: string | null;
  body: string;
  invoices: DraftInvoiceLine[];
  total: number | null;
  currency: string | null;
  missing_balance: number;
  possibly_paid_name_only: string[];
  notes: string[];
}

export interface CurrencyTotal {
  currency: string;
  /** null when any invoice in this currency has a missing balance. */
  total: number | null;
  /** The sum of the balances that are known. Not the AR total when missing > 0. */
  known_total: number;
  missing: number;
  invoices: number;
}

export interface ChaseInput {
  ar: ArInput;
  settlements?: Settlement[];
  history?: PaymentHistory[];
  /** invoice number or customer name -> payment link the owner already has. */
  payment_links?: Record<string, string>;
  owner_name?: string | null;
  channel?: ReminderChannel;
  deadline?: string | null;
  window_days?: number;
}

export interface ChaseBatch {
  run_id: string;
  tenant: string;
  as_of: string;
  source: ArSourceKind;
  overdue: OverdueRow[];
  skipped: SkippedInvoice[];
  possibly_paid: PossiblePaidFlag[];
  drafts: ReminderDraft[];
  totals: CurrencyTotal[];
  approval_task_id: string | null;
  voice_summary: string;
  notes: string[];
}

export interface ChaseRunRow {
  id: string; tenant_slug: string; source_kind: string; as_of: string; totals_json: string;
  overdue_count: number; missing_balances: number; possibly_paid: number; draft_count: number;
  approval_task_id: string | null; created_at: number;
}

export interface ChaseDraftRow {
  id: string; tenant_slug: string; run_id: string; customer: string; tone: string; score: string;
  channel: string; recipient: string | null; subject: string | null; body: string;
  currency: string | null; total: number | null; missing_balance: number;
  invoice_numbers: string; possibly_paid: string; state: string;
  approved_by: string | null; approved_at: number | null;
  delivered_receipt: string | null; delivered_at: number | null; created_at: number;
}

export interface ApprovalResult { ok: boolean; approved: number; detail: string }

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const DAY_MS = 86_400_000;

function textValue(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

const ARABIC_INDIC = /[\u0660-\u0669]/gu;
const EXTENDED_ARABIC_INDIC = /[\u06F0-\u06F9]/gu;

function westernDigits(value: string): string {
  return value
    .replace(ARABIC_INDIC, digit => String(digit.charCodeAt(0) - 0x0660))
    .replace(EXTENDED_ARABIC_INDIC, digit => String(digit.charCodeAt(0) - 0x06f0));
}

/** "1,200.00 EGP" -> 1200. Blank, "-" and "غير متاح" -> null, never 0. */
export function parseAmount(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  let value = westernDigits(raw).trim();
  if (!value) return null;
  if (/^(?:-|–|—|n\/?a|none|null|غير متاح|لا يوجد)$/iu.test(value)) return null;
  const negative = /^\(.*\)$/u.test(value);
  value = value.replace(/[^\d.,-]/gu, "").replace(/,/gu, "");
  if (!/^-?\d+(?:\.\d+)?$/u.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return negative ? -Math.abs(parsed) : parsed;
}

export function formatMoney(amount: number | null, currency = "EGP"): string {
  if (amount === null || !Number.isFinite(amount)) return MISSING_AR;
  const value = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(amount);
  return value + " " + (currency || "EGP").toUpperCase();
}

/** Arabic counted noun: 1 singular, 2 dual, 3-10 plural, otherwise singular again. */
function countLabel(count: number, one: string, two: string, few: string, many: string): string {
  const n = Math.abs(Math.trunc(count));
  if (n === 1) return one;
  if (n === 2) return two;
  return `${n} ${n >= 3 && n <= 10 ? few : many}`;
}

const invoiceCount = (n: number) => countLabel(n, "فاتورة واحدة", "فاتورتان", "فواتير", "فاتورة");
const draftCount = (n: number) => countLabel(n, "مسودة تذكير واحدة", "مسودتا تذكير", "مسودات تذكير", "مسودة تذكير");
const customerCount = (n: number) => countLabel(n, "عميل واحد", "عميلين", "عملاء", "عميل");

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;

function buildIsoDay(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}

/** Accepts YYYY-MM-DD, YYYY/MM/DD, and D/M/YYYY (Egypt order when ambiguous). */
export function parseDateValue(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = westernDigits(raw).trim();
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
  return null;
}

function dayNumber(iso: string | null): number | null {
  if (!iso || !ISO_DAY.test(iso)) return null;
  const parsed = Date.parse(iso + "T00:00:00Z");
  return Number.isFinite(parsed) ? Math.round(parsed / DAY_MS) : null;
}

/** Whole days from `fromIso` to `toIso` (to - from). */
export function diffDays(fromIso: string, toIso: string): number | null {
  const from = dayNumber(fromIso);
  const to = dayNumber(toIso);
  return from === null || to === null ? null : to - from;
}

const cairoDayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: CAIRO_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
});

/** Today in Africa/Cairo as YYYY-MM-DD (built from parts, not a locale format). */
export function cairoToday(now: Date = new Date()): string {
  const parts = cairoDayFormat.formatToParts(now);
  const part = (type: string) => parts.find(entry => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function customerKey(name: string): string {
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

function normalizeInvoiceNumber(value: string): string {
  return String(value ?? "").trim().toUpperCase();
}

const CLOSED_STATUSES = new Set(["paid", "void", "draft", "written_off", "cancelled", "canceled", "مسددة", "مدفوعة", "ملغاة"]);

function isClosedStatus(status: string | null): boolean {
  if (!status) return false;
  const value = status.trim().toLowerCase().replace(/[\s-]+/gu, "_");
  if (CLOSED_STATUSES.has(value)) return true;
  return value.includes("paid") && !value.includes("unpaid") && !value.includes("partially");
}

// ---------------------------------------------------------------------------
// CSV reading (Daftra / generic ledger exports)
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

type CsvField = "customer" | "email" | "invoice_number" | "due_date" | "issued_date" | "balance" | "currency" | "url" | "status";

const CSV_FIELDS: CsvField[] = ["customer", "email", "invoice_number", "due_date", "issued_date", "balance", "currency", "url", "status"];

const HEADER_ALIASES: Record<CsvField, readonly string[]> = {
  customer: ["customer", "customer name", "client", "client name", "contact", "contact name", "account", "account name", "name", "العميل", "اسم العميل", "الجهة", "اسم الجهة", "المورد", "اسم المورد"],
  email: ["email", "e mail", "customer email", "contact email", "client email", "email address", "البريد الالكتروني", "البريد الإلكتروني", "الايميل", "ايميل", "بريد الكتروني", "بريد إلكتروني"],
  invoice_number: ["invoice number", "invoice no", "invoice", "invoice id", "number", "reference", "رقم الفاتورة", "رقم فاتورة", "الفاتورة", "رقم المستند", "مرجع"],
  due_date: ["due date", "due on", "due", "payment due", "تاريخ الاستحقاق", "الاستحقاق", "تاريخ الإستحقاق", "تاريخ السداد"],
  issued_date: ["invoice date", "issue date", "issued date", "date", "تاريخ الفاتورة", "تاريخ الاصدار", "تاريخ الإصدار"],
  balance: ["balance", "balance due", "amount due", "outstanding", "open balance", "amount outstanding", "remaining", "remaining amount", "المبلغ المتبقي", "الرصيد", "المستحق", "الرصيد المستحق", "المبلغ المستحق", "مبلغ مستحق"],
  currency: ["currency", "currency code", "العملة", "رمز العملة"],
  url: ["invoice url", "invoice link", "url", "link", "رابط الفاتورة", "رابط"],
  status: ["status", "invoice status", "الحالة", "حالة الفاتورة"],
};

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

function mapHeaders(header: string[]): Partial<Record<CsvField, number>> {
  const columns: Partial<Record<CsvField, number>> = {};
  header.forEach((value, index) => {
    const normalized = normalizeHeader(value);
    for (const field of CSV_FIELDS) {
      if (columns[field] === undefined && HEADER_ALIASES[field].includes(normalized)) columns[field] = index;
    }
  });
  return columns;
}

export function readArCsv(text: string): ArReadResult {
  const notes: string[] = [];
  const rows = parseCsvRows(text);
  if (rows.length < 2) return { invoices: [], source: "csv", notes: ["ملف CSV فارغ أو بلا صفوف بيانات."] };
  const columns = mapHeaders(rows[0]);
  if (columns.customer === undefined || columns.invoice_number === undefined) {
    return { invoices: [], source: "csv", notes: ["ملف CSV يجب أن يحتوي على عمودي العميل ورقم الفاتورة."] };
  }
  if (columns.balance === undefined) notes.push(`لا يوجد عمود للرصيد: كل الأرصدة «${MISSING_AR}» ولن يُحسب أي إجمالي.`);
  const invoices: ArInvoice[] = [];
  let missingCurrency = 0;
  for (let index = 1; index < rows.length; index++) {
    const row = rows[index];
    const cell = (field: CsvField) => columns[field] === undefined ? "" : String(row[columns[field] as number] ?? "").trim();
    const invoiceNumber = cell("invoice_number");
    const customer = cell("customer");
    if (!invoiceNumber) { notes.push(`الصف ${index + 1}: رقم الفاتورة غير متاح، تم تجاهله.`); continue; }
    if (!customer) { notes.push(`الفاتورة ${invoiceNumber}: اسم العميل غير متاح، تم تجاهلها.`); continue; }
    const currency = cell("currency").toUpperCase();
    if (!currency) missingCurrency++;
    invoices.push({
      customer,
      customer_email: cell("email") || null,
      invoice_number: invoiceNumber,
      issued_date: parseDateValue(cell("issued_date")),
      due_date: parseDateValue(cell("due_date")),
      balance: columns.balance === undefined ? null : parseAmount(cell("balance")),
      currency: currency || "EGP",
      invoice_url: cell("url") || null,
      status: cell("status") || null,
    });
  }
  if (missingCurrency) notes.push(`عمود العملة غير متاح في ${missingCurrency} صفوف: استُخدمت EGP كعملة المنشأة.`);
  if (!invoices.length && !notes.length) notes.push("لا توجد فواتير قابلة للقراءة في الملف.");
  return { invoices, source: "csv", notes: [...new Set(notes)] };
}

export type ArInput = { kind: "csv"; text: string };

export async function readArAging(input: ArInput): Promise<ArReadResult> {
  if (!input || input.kind !== "csv") throw new Error("invalid_ar_source");
  return readArCsv(String(input.text ?? ""));
}

// ---------------------------------------------------------------------------
// Classification and tone
// ---------------------------------------------------------------------------
const TONE_BY_SCORE: Record<PayerScore, Tone> = {
  "good-payer": "gentle",
  "occasionally-late": "neutral",
  "repeat-late": "firm",
};

export function scoreCustomer(customer: string, history: PaymentHistory[] = []): PayerScore {
  const key = customerKey(customer);
  const settled = history.filter(entry =>
    customerKey(entry.customer) === key && !!entry.paid_date && !!entry.due_date && !!parseDateValue(entry.due_date) && !!parseDateValue(entry.paid_date));
  if (settled.length < 3) return "occasionally-late";
  const onTime = settled.filter(entry => {
    const gap = diffDays(parseDateValue(entry.due_date) as string, parseDateValue(entry.paid_date as string) as string);
    return gap !== null && gap <= 0;
  }).length;
  const late = settled.length - onTime;
  if (onTime / settled.length >= 0.75) return "good-payer";
  return late / settled.length > 0.5 ? "repeat-late" : "occasionally-late";
}

function bucketFor(days: number): AgingBucket {
  if (days <= 30) return "d1_30";
  if (days <= 60) return "d31_60";
  if (days <= 90) return "d61_90";
  return "d90_plus";
}

export function classifyOverdue(
  invoices: ArInvoice[],
  options: { now?: Date; history?: PaymentHistory[] } = {},
): { overdue: OverdueRow[]; skipped: SkippedInvoice[] } {
  const today = cairoToday(options.now ?? new Date());
  const history = options.history ?? [];
  const scores = new Map<string, PayerScore>();
  const scoreFor = (customer: string): PayerScore => {
    const key = customerKey(customer);
    if (!scores.has(key)) scores.set(key, scoreCustomer(customer, history));
    return scores.get(key) as PayerScore;
  };
  const overdue: OverdueRow[] = [];
  const skipped: SkippedInvoice[] = [];
  for (const invoice of invoices) {
    const skip = (reason: string) => skipped.push({
      invoice_number: invoice.invoice_number || MISSING_AR,
      customer: invoice.customer || MISSING_AR,
      reason,
    });
    if (!invoice.invoice_number) { skip("رقم الفاتورة غير متاح"); continue; }
    if (!invoice.customer) { skip("اسم العميل غير متاح"); continue; }
    if (isClosedStatus(invoice.status)) {
      skip(invoice.balance !== null && invoice.balance > 0 ? "الحالة مغلقة والرصيد مفتوح: تعارض يحتاج مراجعة" : "الفاتورة مغلقة (مسددة أو ملغاة أو مسودة)");
      continue;
    }
    if (invoice.balance !== null && invoice.balance <= 0) {
      skip(invoice.balance === 0 ? "لا يوجد رصيد متبقٍ" : "رصيد دائن (إشعار دائن)");
      continue;
    }
    if (!invoice.due_date) { skip("تاريخ الاستحقاق غير متاح"); continue; }
    const days = diffDays(invoice.due_date, today);
    if (days === null) { skip("تاريخ الاستحقاق غير صالح"); continue; }
    if (days < 1) { skip("لم تتأخر بعد"); continue; }
    const score = scoreFor(invoice.customer);
    overdue.push({ ...invoice, due_date: invoice.due_date, days_late: days, bucket: bucketFor(days), score, tone: TONE_BY_SCORE[score] });
  }
  overdue.sort((a, b) => b.days_late - a.days_late || a.invoice_number.localeCompare(b.invoice_number));
  return { overdue, skipped };
}

// ---------------------------------------------------------------------------
// Possibly-paid cross-check
// ---------------------------------------------------------------------------
function matchSettlement(invoice: ArInvoice, settlement: Settlement): SettlementMatch | null {
  const invoiceNumber = normalizeInvoiceNumber(invoice.invoice_number);
  const settledNumber = normalizeInvoiceNumber(settlement.invoice_number ?? "");
  // A settlement that names an invoice matches that invoice only; it never
  // spills onto another invoice of the same customer through name/email.
  if (settledNumber) return invoiceNumber && invoiceNumber === settledNumber ? "invoice_number" : null;
  const invoiceEmail = invoice.customer_email?.trim().toLowerCase() ?? "";
  const settledEmail = String(settlement.email ?? "").trim().toLowerCase();
  if (invoiceEmail && settledEmail) return invoiceEmail === settledEmail ? "email" : null;
  if (settlement.customer && customerKey(settlement.customer) === customerKey(invoice.customer)) return "name_only";
  return null;
}

export function flagPossiblyPaid(
  invoices: ArInvoice[],
  settlements: Settlement[] = [],
  options: { now?: Date; windowDays?: number } = {},
): { flags: PossiblePaidFlag[]; excludes: string[] } {
  const today = cairoToday(options.now ?? new Date());
  const windowDays = Number.isInteger(options.windowDays) && (options.windowDays as number) > 0
    ? (options.windowDays as number) : POSSIBLY_PAID_DAYS;
  const rank: Record<SettlementMatch, number> = { invoice_number: 3, email: 2, name_only: 1 };
  const best = new Map<string, PossiblePaidFlag>();
  for (const settlement of settlements) {
    const settledDay = parseDateValue(settlement.settled_at);
    if (!settledDay) continue;
    const daysAgo = diffDays(settledDay, today);
    if (daysAgo === null || daysAgo < 0 || daysAgo > windowDays) continue;
    for (const invoice of invoices) {
      if (!invoice.invoice_number) continue;
      const match = matchSettlement(invoice, settlement);
      if (!match) continue;
      const candidate: PossiblePaidFlag = {
        invoice_number: invoice.invoice_number,
        customer: invoice.customer,
        settlement,
        match,
        days_ago: daysAgo,
      };
      const previous = best.get(invoice.invoice_number);
      if (!previous || rank[match] > rank[previous.match]
          || (rank[match] === rank[previous.match] && daysAgo < previous.days_ago)) {
        best.set(invoice.invoice_number, candidate);
      }
    }
  }
  const flags = [...best.values()].sort((a, b) => a.days_ago - b.days_ago || a.invoice_number.localeCompare(b.invoice_number));
  return { flags, excludes: flags.filter(flag => flag.match !== "name_only").map(flag => flag.invoice_number) };
}

// ---------------------------------------------------------------------------
// Drafting
// ---------------------------------------------------------------------------
const TONE_LABEL: Record<Tone, string> = { gentle: "ودّية", neutral: "محايدة", firm: "حازمة" };
const MATCH_LABEL: Record<SettlementMatch, string> = {
  invoice_number: "مطابقة برقم الفاتورة",
  email: "مطابقة بالبريد الإلكتروني",
  name_only: "مطابقة بالاسم فقط",
};

const TONE_OPENING: Record<Tone, string> = {
  gentle: "نأمل أن تكونوا بخير. نرسل إليكم تذكيرًا ودّيًا بخصوص الفواتير التالية، ونقدّر انشغالكم.",
  neutral: "نرسل إليكم متابعة بخصوص الفواتير التالية المستحقة السداد:",
  firm: "نودّ لفت انتباهكم إلى أن الفواتير التالية متأخرة عن تاريخ الاستحقاق:",
};

const HTTPS_LINK = /^https:\/\/\S+$/iu;

function groupTotals(rows: OverdueRow[]): { currency: string | null; total: number | null; missing: number; multi: boolean } {
  const currencies = new Set(rows.map(row => row.currency || "EGP"));
  const missing = rows.filter(row => row.balance === null).length;
  if (currencies.size > 1) return { currency: null, total: null, missing, multi: true };
  const currency = [...currencies][0] ?? "EGP";
  const total = missing ? null : rows.reduce((sum, row) => sum + (row.balance as number), 0);
  return { currency, total, missing, multi: false };
}

export interface DraftOptions {
  owner_name?: string | null;
  payment_links?: Record<string, string>;
  channel?: ReminderChannel;
  deadline?: string | null;
  possible_paid?: PossiblePaidFlag[];
}

export function draftReminders(rows: OverdueRow[], options: DraftOptions = {}): ReminderDraft[] {
  // One draft per customer. Rows of the same name merge even when only some
  // carry an email; a name that maps to several emails stays split by email.
  const emailsByName = new Map<string, Set<string>>();
  for (const row of rows) {
    const email = row.customer_email?.trim().toLowerCase();
    if (!email) continue;
    const nameKey = customerKey(row.customer);
    const known = emailsByName.get(nameKey) ?? new Set<string>();
    known.add(email);
    emailsByName.set(nameKey, known);
  }
  const groups = new Map<string, OverdueRow[]>();
  for (const row of rows) {
    const email = row.customer_email?.trim().toLowerCase();
    const nameKey = customerKey(row.customer);
    const known = emailsByName.get(nameKey);
    const key = email ? "e:" + email : known && known.size === 1 ? "e:" + [...known][0] : "n:" + nameKey;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const nameOnly = new Set((options.possible_paid ?? []).filter(flag => flag.match === "name_only").map(flag => flag.invoice_number));
  const drafts: ReminderDraft[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.days_late - a.days_late || a.invoice_number.localeCompare(b.invoice_number));
    const first = group[0];
    const { currency, total, missing, multi } = groupTotals(group);
    const numbers = group.map(row => row.invoice_number);
    const maxDays = Math.max(...group.map(row => row.days_late));
    const signature = options.owner_name?.trim() ? options.owner_name.trim() : "[اسم المرسل]";
    const notes: string[] = [];
    if (missing) notes.push(`بعض الفواتير بلا مبلغ مسجل (${missing}): الإجمالي «${MISSING_AR}».`);
    if (multi) notes.push("فواتير بعملات مختلفة: لا يوجد إجمالي واحد.");
    if (!options.owner_name?.trim()) notes.push("اسم المرسل غير متاح: أُضيف حقل بديل.");
    const nameOnlyNumbers = numbers.filter(number => nameOnly.has(number));
    if (nameOnlyNumbers.length) notes.push("دفعة حديثة مطابقة بالاسم فقط: تحقق قبل الإرسال.");

    const lines = group.map(row =>
      `- الفاتورة ${row.invoice_number}: ${row.balance === null ? "المبلغ: " + MISSING_AR : formatMoney(row.balance, row.currency)}، `
      + `تاريخ الاستحقاق ${row.due_date} (متأخرة ${row.days_late} يومًا).`);

    const totalLine = total !== null && currency
      ? `الإجمالي: ${formatMoney(total, currency)}`
      : `الإجمالي: ${MISSING_AR}${missing ? ` (${invoiceCount(missing)} بلا مبلغ مسجل)` : ""}${multi ? " (فواتير بعملات مختلفة)" : ""}`;

    const links = group.flatMap(row => {
      const candidate = row.invoice_url
        || options.payment_links?.[row.invoice_number]
        || options.payment_links?.[row.customer]
        || null;
      return candidate && HTTPS_LINK.test(candidate) ? [`- ${row.invoice_number}: ${candidate}`] : [];
    });
    const skippedLinks = group.some(row => {
      const candidate = row.invoice_url || options.payment_links?.[row.invoice_number] || options.payment_links?.[row.customer];
      return !!candidate && !HTTPS_LINK.test(candidate);
    });
    if (skippedLinks) notes.push("بعض روابط السداد ليست https وتم تجاهلها.");
    if (!links.length) notes.push("لا يوجد رابط سداد: اطلبه من المالك قبل الإرسال.");

    const paymentLine = links.length
      ? `روابط السداد:\n${links.join("\n")}`
      : `بيانات السداد: ${MISSING_AR}. يرجى الرد على هذه الرسالة للحصول عليها.`;
    const callToAction = links.length
      ? "يرجى السداد عبر الرابط أعلاه، أو الرد على هذه الرسالة إذا كان السداد قد تم بالفعل."
      : "يرجى الرد على هذه الرسالة لتأكيد موعد السداد أو للحصول على بيانات السداد.";
    const deadlineLine = first.tone === "firm"
      ? (options.deadline ? `نرجو السداد قبل ${options.deadline}.` : "نرجو السداد في أقرب وقت ممكن، أو الرد بموعد سداد محدد.")
      : null;

    const amountPhrase = total !== null && currency ? ` بمبلغ ${formatMoney(total, currency)}` : "";
    const invoicePhrase = numbers.length === 1 ? `الفاتورة ${numbers[0]}` : `الفواتير ${numbers.join("، ")}`;
    const subject = first.tone === "gentle"
      ? `تذكير ودّي: ${invoicePhrase}${amountPhrase}`
      : first.tone === "neutral"
        ? `متابعة: ${invoicePhrase} متأخرة${amountPhrase}`
        : `إشعار تأخر سداد: ${invoicePhrase}${amountPhrase} (${maxDays} يومًا من الاستحقاق)`;

    const channel = options.channel ?? "email";
    const emailBody = [
      `تحية طيبة ${first.customer}،`,
      "",
      TONE_OPENING[first.tone],
      "",
      "الفواتير المستحقة:",
      ...lines,
      "",
      totalLine,
      "",
      paymentLine,
      ...(deadlineLine ? ["", deadlineLine] : []),
      ...(nameOnlyNumbers.length ? ["", "ملاحظة: وُجدت دفعة حديثة مطابقة بالاسم فقط؛ يرجى التحقق قبل الإرسال."] : []),
      "",
      callToAction,
      "",
      "شكرًا لتعاونكم،",
      signature,
    ].join("\n");

    const whatsappBody = [
      `${first.customer}، تحية طيبة.`,
      `متابعة بخصوص ${numbers.length === 1 ? "الفاتورة" : "الفواتير"} المستحقة:`,
      ...lines.map(line => line.replace(/^- /u, "• ")),
      totalLine,
      links.length ? `السداد: ${links.map(line => line.replace(/^- /u, "")).join(" · ")}` : `بيانات السداد: ${MISSING_AR}.`,
      `شكرًا، ${signature}`,
    ].join("\n");

    drafts.push({
      id: crypto.randomUUID(),
      customer: first.customer,
      to: group.find(row => row.customer_email)?.customer_email ?? null,
      tone: first.tone,
      score: first.score,
      channel,
      subject: channel === "whatsapp" ? null : subject,
      body: channel === "whatsapp" ? whatsappBody : emailBody,
      invoices: group.map(row => ({
        invoice_number: row.invoice_number, amount: row.balance, currency: row.currency,
        due_date: row.due_date, days_late: row.days_late,
      })),
      total,
      currency,
      missing_balance: missing,
      possibly_paid_name_only: nameOnlyNumbers,
      notes,
    });
  }
  drafts.sort((a, b) => (b.invoices[0]?.days_late ?? 0) - (a.invoices[0]?.days_late ?? 0) || a.customer.localeCompare(b.customer));
  return drafts;
}

// ---------------------------------------------------------------------------
// Currency totals (never across a missing balance or across currencies)
// ---------------------------------------------------------------------------
export function sumByCurrency(rows: Array<{ balance: number | null; currency: string }>): CurrencyTotal[] {
  const map = new Map<string, { total: number; missing: number; invoices: number }>();
  for (const row of rows) {
    const currency = (row.currency || "EGP").toUpperCase();
    const entry = map.get(currency) ?? { total: 0, missing: 0, invoices: 0 };
    entry.invoices++;
    if (row.balance === null) entry.missing++;
    else entry.total += row.balance;
    map.set(currency, entry);
  }
  return [...map.entries()].map(([currency, entry]) => ({
    currency,
    total: entry.missing ? null : entry.total,
    known_total: entry.total,
    missing: entry.missing,
    invoices: entry.invoices,
  }));
}

// ---------------------------------------------------------------------------
// Owner-facing text
// ---------------------------------------------------------------------------
export function chaseVoiceSummary(batch: Pick<ChaseBatch, "overdue" | "drafts" | "possibly_paid" | "totals">): string {
  const customers = new Set(batch.overdue.map(row => row.customer_email ?? customerKey(row.customer))).size;
  const total = batch.totals.length === 1 && batch.totals[0].total !== null
    ? formatMoney(batch.totals[0].total, batch.totals[0].currency)
    : MISSING_AR;
  const parts = [
    `عندك ${invoiceCount(batch.overdue.length)} متأخرة لـ ${customerCount(customers)}.`,
    `الإجمالي: ${total}.`,
  ];
  if (batch.possibly_paid.length) {
    parts.push(`${invoiceCount(batch.possibly_paid.length)} ممكن تكون اتدفعت خلال آخر ${POSSIBLY_PAID_DAYS} يوم، مش هبعت لها تذكير لحد ما تتأكد.`);
  }
  parts.push(batch.drafts.length
    ? `جهزت ${draftCount(batch.drafts.length)}، ومحتاجة موافقتك قبل أي إرسال.`
    : "مفيش مسودات جديدة.");
  return parts.join(" ");
}

export function renderChaseReport(batch: ChaseBatch): string {
  const totals = batch.totals.map(entry => entry.total !== null
    ? formatMoney(entry.total, entry.currency)
    : `${entry.currency}: ${MISSING_AR} (${invoiceCount(entry.missing)} بلا مبلغ)`);
  const lines = [
    `متابعة الفواتير المتأخرة — ${batch.as_of}`,
    `الإجمالي المستحق: ${totals.length ? totals.join(" · ") : MISSING_AR}`,
    `فواتير متأخرة: ${batch.overdue.length} · مسودات: ${batch.drafts.length}`,
  ];
  if (batch.possibly_paid.length) {
    lines.push("ممكن تكون اتدفعت (آخر 14 يوم):");
    for (const flag of batch.possibly_paid) lines.push(`- ${flag.invoice_number} · ${flag.customer} · ${MATCH_LABEL[flag.match]}`);
  }
  if (batch.drafts.length) {
    lines.push("المسودات (تحتاج موافقة قبل الإرسال):");
    for (const draft of batch.drafts) {
      lines.push(`- ${draft.customer}: ${draft.invoices.map(line => line.invoice_number).join("، ")} · `
        + `${draft.total !== null && draft.currency ? formatMoney(draft.total, draft.currency) : MISSING_AR} · ${TONE_LABEL[draft.tone]}`);
    }
  }
  lines.push(batch.approval_task_id ? `طلب الموافقة: ${batch.approval_task_id}` : `طلب الموافقة: ${MISSING_AR}`);
  for (const note of batch.notes) lines.push(`ملاحظة: ${note}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// D1 persistence (lazy schema, every statement tenant-scoped)
// ---------------------------------------------------------------------------
const CHASE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS invoice_chase_runs (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    as_of TEXT NOT NULL,
    totals_json TEXT NOT NULL DEFAULT '[]',
    overdue_count INTEGER NOT NULL DEFAULT 0,
    missing_balances INTEGER NOT NULL DEFAULT 0,
    possibly_paid INTEGER NOT NULL DEFAULT 0,
    draft_count INTEGER NOT NULL DEFAULT 0,
    approval_task_id TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`,
  `CREATE INDEX IF NOT EXISTS invoice_chase_runs_tenant ON invoice_chase_runs(tenant_slug, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS invoice_chase_drafts (
    id TEXT PRIMARY KEY,
    tenant_slug TEXT NOT NULL,
    run_id TEXT NOT NULL,
    customer TEXT NOT NULL,
    tone TEXT NOT NULL,
    score TEXT NOT NULL,
    channel TEXT NOT NULL,
    recipient TEXT,
    subject TEXT,
    body TEXT NOT NULL,
    currency TEXT,
    total REAL,
    missing_balance INTEGER NOT NULL DEFAULT 0,
    invoice_numbers TEXT NOT NULL,
    possibly_paid TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'draft',
    approved_by TEXT,
    approved_at INTEGER,
    delivered_receipt TEXT,
    delivered_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`,
  `CREATE INDEX IF NOT EXISTS invoice_chase_drafts_tenant ON invoice_chase_drafts(tenant_slug, run_id, state)`,
];

async function ensureChaseSchema(db: D1Like): Promise<void> {
  for (const statement of CHASE_SCHEMA) await db.prepare(statement).run();
}

const RUN_COLUMNS = "id,tenant_slug,source_kind,as_of,totals_json,overdue_count,missing_balances,possibly_paid,draft_count,approval_task_id,created_at";
const DRAFT_COLUMNS = "id,tenant_slug,run_id,customer,tone,score,channel,recipient,subject,body,currency,total,missing_balance,invoice_numbers,possibly_paid,state,approved_by,approved_at,delivered_receipt,delivered_at,created_at";
const ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/u;

/**
 * Reads AR aging, flags possibly-paid invoices, drafts tone-matched Arabic
 * reminders and stores them with one approval task. It never sends anything:
 * delivery is a separate owner-approved step that must leave a provider
 * receipt (`recordDraftDelivery`).
 */
export async function runInvoiceChase(
  env: ChaseEnv, tenantSlug: string, input: ChaseInput, now: Date = new Date(),
): Promise<ChaseBatch> {
  assertTenant(tenantSlug);
  const asOf = cairoToday(now);
  const ar = await readArAging(input.ar);
  const notes = [...ar.notes];
  const { overdue, skipped } = classifyOverdue(ar.invoices, { now, history: input.history ?? [] });
  const paid = flagPossiblyPaid(ar.invoices, input.settlements ?? [], { now, windowDays: input.window_days });
  const excluded = new Set(paid.excludes);
  const chaseable = overdue.filter(row => !excluded.has(row.invoice_number));
  if (paid.excludes.length) notes.push(`${invoiceCount(paid.excludes.length)} مستبعدة من المسودات لأنها قد تكون مسددة — تحقق منها.`);
  if (!(input.history ?? []).length) notes.push("لا يوجد سجل سداد: النبرة محايدة افتراضيًا.");
  const drafts = draftReminders(chaseable, {
    owner_name: input.owner_name ?? null,
    payment_links: input.payment_links,
    channel: input.channel ?? "email",
    deadline: input.deadline ?? null,
    possible_paid: paid.flags,
  });
  const totals = sumByCurrency(overdue);
  const missingBalances = totals.reduce((sum, entry) => sum + entry.missing, 0);
  const runId = crypto.randomUUID();
  const createdAt = Math.floor(now.getTime() / 1000);

  await ensureChaseSchema(env.DB);
  await env.DB.prepare(`INSERT INTO invoice_chase_runs
    (id,tenant_slug,source_kind,as_of,totals_json,overdue_count,missing_balances,possibly_paid,draft_count,approval_task_id,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(runId, tenantSlug, ar.source, asOf, JSON.stringify(totals), overdue.length, missingBalances,
      paid.flags.length, drafts.length, null, createdAt).run();

  for (const draft of drafts) {
    await env.DB.prepare(`INSERT INTO invoice_chase_drafts
      (id,tenant_slug,run_id,customer,tone,score,channel,recipient,subject,body,currency,total,missing_balance,invoice_numbers,possibly_paid,state,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'draft', ?)`)
      .bind(draft.id, tenantSlug, runId, draft.customer, draft.tone, draft.score, draft.channel,
        draft.to, draft.subject, draft.body, draft.currency, draft.total, draft.missing_balance,
        JSON.stringify(draft.invoices.map(line => line.invoice_number)),
        JSON.stringify(draft.possibly_paid_name_only), createdAt).run();
  }

  let approvalTaskId: string | null = null;
  const batch: ChaseBatch = {
    run_id: runId, tenant: tenantSlug, as_of: asOf, source: ar.source, overdue, skipped,
    possibly_paid: paid.flags, drafts, totals, approval_task_id: null,
    voice_summary: "", notes,
  };
  batch.voice_summary = chaseVoiceSummary(batch);
  const report = renderChaseReport(batch);
  try {
    approvalTaskId = crypto.randomUUID();
    const brief = `invoice-chase ${runId}: ${draftCount(drafts.length)} بانتظار الموافقة · ${invoiceCount(overdue.length)} متأخرة · ${invoiceCount(paid.flags.length)} ممكن تكون اتدفعت`;
    await env.DB.prepare(`INSERT INTO company_tasks (id,tenant_slug,role,brief,state,result) VALUES (?,?,?,?, 'review', ?)`)
      .bind(approvalTaskId, tenantSlug, "invoice-chase", brief, report).run();
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    notes.push("جدول المهام غير متاح: لم يُنشأ طلب موافقة؛ المسودات محفوظة للمراجعة فقط.");
    approvalTaskId = null;
  }
  if (approvalTaskId) {
    await env.DB.prepare("UPDATE invoice_chase_runs SET approval_task_id=? WHERE tenant_slug=? AND id=?")
      .bind(approvalTaskId, tenantSlug, runId).run();
  }
  batch.approval_task_id = approvalTaskId;
  return batch;
}

export async function listChaseRuns(env: ChaseEnv, tenantSlug: string, limit = 10): Promise<ChaseRunRow[]> {
  assertTenant(tenantSlug);
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 10;
  try {
    const rows = await env.DB.prepare(`SELECT ${RUN_COLUMNS} FROM invoice_chase_runs
      WHERE tenant_slug=? ORDER BY created_at DESC,id DESC LIMIT ?`).bind(tenantSlug, size).all<ChaseRunRow>();
    return rows.results;
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

export async function readChaseRun(
  env: ChaseEnv, tenantSlug: string, runId: string,
): Promise<{ run: ChaseRunRow; drafts: ChaseDraftRow[]; totals: CurrencyTotal[] } | null> {
  assertTenant(tenantSlug);
  if (typeof runId !== "string" || !ID_PATTERN.test(runId)) return null;
  try {
    const run = await env.DB.prepare(`SELECT ${RUN_COLUMNS} FROM invoice_chase_runs WHERE tenant_slug=? AND id=?`)
      .bind(tenantSlug, runId).first<ChaseRunRow>();
    if (!run) return null;
    const drafts = await env.DB.prepare(`SELECT ${DRAFT_COLUMNS} FROM invoice_chase_drafts
      WHERE tenant_slug=? AND run_id=? ORDER BY created_at,id`).bind(tenantSlug, runId).all<ChaseDraftRow>();
    let totals: CurrencyTotal[] = [];
    try { totals = JSON.parse(run.totals_json) as CurrencyTotal[]; } catch { totals = []; }
    return { run, drafts: drafts.results, totals };
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/** Marks drafts approved. Approval is not sending; delivery needs its own receipt. */
export async function approveChaseDrafts(
  env: ChaseEnv, tenantSlug: string, runId: string, draftIds: string[], reviewer: string,
): Promise<ApprovalResult> {
  assertTenant(tenantSlug);
  if (typeof runId !== "string" || !ID_PATTERN.test(runId)) return { ok: false, approved: 0, detail: "معرف التشغيل غير صالح." };
  if (typeof reviewer !== "string" || !reviewer.trim()) return { ok: false, approved: 0, detail: "المراجع مطلوب." };
  const ids = [...new Set((Array.isArray(draftIds) ? draftIds : []).filter(
    (id): id is string => typeof id === "string" && ID_PATTERN.test(id)))];
  if (!ids.length) return { ok: false, approved: 0, detail: "لا توجد مسودات محددة." };
  const marks = ids.map(() => "?").join(",");
  try {
    await env.DB.prepare(`UPDATE invoice_chase_drafts SET state='approved',approved_by=?,approved_at=?
      WHERE tenant_slug=? AND run_id=? AND state='draft' AND id IN (${marks})`)
      .bind(reviewer.trim().slice(0, 120), Math.floor(Date.now() / 1000), tenantSlug, runId, ...ids).run();
    const saved = await env.DB.prepare(`SELECT COUNT(*) AS n FROM invoice_chase_drafts
      WHERE tenant_slug=? AND run_id=? AND state='approved' AND id IN (${marks})`)
      .bind(tenantSlug, runId, ...ids).first<{ n: number }>();
    const approved = saved?.n ?? 0;
    return {
      ok: approved === ids.length,
      approved,
      detail: approved === ids.length
        ? "تم اعتماد المسودات. الإرسال خطوة منفصلة تحتاج إيصال مزود."
        : `اعتُمد ${approved} من ${ids.length}؛ راجع الحالة.`,
    };
  } catch (error) {
    if (isMissingTable(error)) return { ok: false, approved: 0, detail: "جدول المسودات غير متاح." };
    throw error;
  }
}

/**
 * Records a send that already happened outside Mizan (the owner sent it from
 * their mailbox or WhatsApp). It never sends. Only an approved draft can take
 * a receipt, and the receipt is re-read before success.
 */
export async function recordDraftDelivery(
  env: ChaseEnv, tenantSlug: string, runId: string, draftId: string, providerReceipt: string,
): Promise<{ ok: boolean; detail: string }> {
  assertTenant(tenantSlug);
  if (typeof runId !== "string" || !ID_PATTERN.test(runId) || typeof draftId !== "string" || !ID_PATTERN.test(draftId)) {
    return { ok: false, detail: "معرف غير صالح." };
  }
  const receipt = typeof providerReceipt === "string" ? providerReceipt.trim().slice(0, 200) : "";
  if (receipt.length < 3) return { ok: false, detail: "إيصال المزود مطلوب." };
  try {
    await env.DB.prepare(`UPDATE invoice_chase_drafts SET delivered_receipt=?,delivered_at=?
      WHERE tenant_slug=? AND run_id=? AND id=? AND state='approved'`)
      .bind(receipt, Math.floor(Date.now() / 1000), tenantSlug, runId, draftId).run();
    const saved = await env.DB.prepare(`SELECT delivered_receipt AS receipt FROM invoice_chase_drafts
      WHERE tenant_slug=? AND run_id=? AND id=?`).bind(tenantSlug, runId, draftId).first<{ receipt: string | null }>();
    return saved?.receipt === receipt
      ? { ok: true, detail: "تم تسجيل الإيصال." }
      : { ok: false, detail: "لم يُعتمد الإيصال: المسودة غير معتمدة أو غير موجودة لهذه المنشأة." };
  } catch (error) {
    if (isMissingTable(error)) return { ok: false, detail: "جدول المسودات غير متاح." };
    throw error;
  }
}
