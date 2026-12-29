// ============================================================================
// Reactivate - quiet customers, read against their own rhythm
// ============================================================================
// Intended path: src/lib/skills/reactivate.ts
//
// Flow:  customer history (a pasted CSV
//        export, or native business_customers rows the caller supplies)
//        -> each customer's own buying rhythm (median gap between purchases)
//        -> how far past it they are, ranked
//        -> an open complaint stops the sequence
//        -> one personalized Arabic message per customer, approval-gated
//        -> an owner follow-up task for every stopped customer.
//
// Invariants
//   - tenant_slug is on every customer, draft, stop and receipt. A customer
//     from another tenant is rejected and counted, never ranked or drafted.
//   - A rhythm is the customer's own median gap (three purchases or more).
//     Below that the business median is used and labelled an estimate. There
//     is no industry average anywhere.
//   - A missing amount is "غير متاح", never zero, and a partial lifetime is
//     labelled as the known part only.
//   - No number is invented: a draft may carry a figure only when its source
//     text carries it. A draft that would introduce one is dropped.
//   - No discount, credit or free service is invented. An offer appears only
//     when the owner authorized it, quoted in the owner's own words.
//   - One draft per customer, one approval each. Nothing is sent here: there
//     is no send tool, and the approval surface is the existing company_tasks
//     review state. The only write planned is an internal business_tasks
//     follow-up through business-core's scheduleTask.
//   - Money is EGP with the ISO code; every date is Africa/Cairo.
//
// No imports on purpose: a pure pass over caller-supplied history, runnable in
// the Worker, under `node --test`, and in this skill's test unchanged.

export const REACTIVATE_SKILL_ID = "reactivate";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
/** The one word for a value the source did not give. */
export const UNAVAILABLE = "غير متاح";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
/** A customer is quiet once the gap is past this multiple of their rhythm. */
export const QUIET_RATIO = 1.5;
/** ... and gone once it is past this one. */
export const GONE_RATIO = 3;
/** Own median needs three purchases, i.e. two gaps, like the sibling skill. */
export const MIN_PURCHASES_FOR_OWN_RHYTHM = 3;

const DAY_SECONDS = 86_400;

export type QuietRead = "on-rhythm" | "quiet" | "gone" | "unknown";

export const READ_LABELS: Record<QuietRead, string> = {
  "on-rhythm": "منتظم",
  quiet: "ساكت",
  gone: "بعيد عن إيقاعه",
  unknown: UNAVAILABLE,
};

// ---------------------------------------------------------------------------
// Input and output types
// ---------------------------------------------------------------------------
export interface Purchase {
  /** Epoch seconds, or a date string (ISO, D/M/Y, or day + Arabic month). */
  at: number | string | Date;
  /** Only when the record states it; never estimated. */
  amount_egp?: number | string | null;
  /** ISO 4217 code. Absent means EGP in an Egyptian business's export. */
  currency?: string | null;
  item?: string | null;
  reference?: string | null;
}

export interface CustomerRecord {
  tenant_slug: string;
  customer_ref: string;
  name?: string | null;
  purchases: readonly Purchase[];
  /** true, or the complaint text, when a complaint is open. */
  complaint?: boolean | string | null;
}

export interface OwnerProfile {
  name?: string | null;
}

export interface AuthorizedOffer {
  kind: "none" | "discount" | "free_service" | "call";
  /** The offer in the owner's own words. Required for discount/free_service. */
  text?: string | null;
}

export interface ReactivateBatch {
  tenant_slug: string;
  customers: readonly CustomerRecord[];
  now?: Date | string | number;
  owner?: OwnerProfile;
  /** Absent/null means the owner has not said what a win-back may offer. */
  authorized_offer?: AuthorizedOffer | null;
}

export interface CustomerRow {
  tenant_slug: string;
  customer_ref: string;
  name: string | null;
  purchases: number;
  /** Median gap in days, rounded, or null when no rhythm is known. */
  normal_interval_days: number | null;
  basis: "own-median" | "business-median-estimate" | "none";
  current_gap_days: number | null;
  /** Gap over rhythm, one decimal; null without a rhythm. */
  overdue_ratio: number | null;
  read: QuietRead;
  lifetime_egp: number | null;
  lifetime_label: string;
  last_purchase_at: number | null;
  last_purchase_on_cairo: string | null;
  last_item: string | null;
  has_complaint: boolean;
  complaint_text: string | null;
  /** 1-based position after ranking. */
  rank: number;
  rank_reason: string;
}

export interface ReactivateDraft {
  tenant_slug: string;
  customer_ref: string;
  text: string;
  language: "ar-EG";
  offer_kind: AuthorizedOffer["kind"];
  /** What in the real history the message leans on. */
  references: string[];
  requires_approval: true;
  approval: { surface: "company_task_review"; state: "review"; send_tool: "owner_confirms_in_dashboard" };
  numbers_checked: string[];
}

export interface StoppedCustomer {
  tenant_slug: string;
  customer_ref: string;
  name: string | null;
  reason: "complaint";
  detail: string;
  complaint_text: string | null;
  /** True when a draft would have been written without the complaint. */
  suppressed_message: boolean;
}

export interface OwnerFollowup {
  tenant_slug: string;
  customer_ref: string;
  name: string | null;
  priority: "high";
  reason: string;
  task: {
    kind: "task";
    title: string;
    details: string;
    assignee: "owner";
    due_at: number | null;
  };
}

export interface ReactivateReport {
  tenant_slug: string;
  generated_at: string;
  today_cairo: string;
  currency: typeof CURRENCY;
  time_zone: typeof TIME_ZONE;
  /** Every accepted customer, ranked. */
  ranked: CustomerRow[];
  /** The subset past their own rhythm (complaints included, drafts not). */
  quiet_customers: CustomerRow[];
  drafts: ReactivateDraft[];
  stopped: StoppedCustomer[];
  owner_followups: OwnerFollowup[];
  /** Asked when no offer was authorized (or its text is missing). */
  offer_question: string | null;
  /** What the owner authorized, stated as such. */
  offer_note: string | null;
  rejected_foreign: number;
  rejected_invalid: number;
  /** Invoices in a currency other than EGP: excluded from value, not converted. */
  excluded_non_egp: number;
  /** MSA document for the portal/artifact. */
  digest: string;
  /** Egyptian-Arabic summary for voice. */
  speech: string;
}

// ---------------------------------------------------------------------------
// Digits, money, Cairo calendar days
// ---------------------------------------------------------------------------
export function toWesternDigits(text: string): string {
  // Same length in and out, so a match index is also an index into the original.
  return String(text ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

const cairoDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  numberingSystem: "latn", calendar: "iso8601",
});
const cairoPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", numberingSystem: "latn",
});

export function asDate(value: Date | string | number): Date {
  // Repository convention: 12 digits and under are epoch seconds, more is ms.
  const input = typeof value === "number" ? new Date(Math.abs(value) > 1e12 ? value : value * 1000) : value;
  const date = input instanceof Date ? input : new Date(input);
  if (!Number.isFinite(date.getTime())) throw new Error("invalid_date");
  return date;
}

export function cairoToday(now: Date | string | number = new Date()): string {
  return cairoDateFormatter.format(asDate(now));
}

export function addDays(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function cairoOffsetSeconds(at: Date): number {
  const parts = Object.fromEntries(cairoPartsFormatter.formatToParts(at)
    .filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - at.getTime()) / 1000);
}

/** Epoch seconds of 00:00 Cairo on a calendar date (two passes, DST-safe). */
export function cairoMidnightEpoch(iso: string): number {
  const [year, month, day] = iso.split("-").map(Number);
  const guess = Date.UTC(year, month - 1, day) / 1000;
  const first = cairoOffsetSeconds(new Date(guess * 1000));
  const second = cairoOffsetSeconds(new Date((guess - first) * 1000));
  return guess - second;
}

const moneyFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export function formatEgp(amount: number): string {
  return moneyFormatter.format(amount) + " " + CURRENCY;
}

const ARABIC_MONTHS = [
  "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
  "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر",
];
const ARABIC_MONTH_NUMBERS: Record<string, number> = {
  يناير: 1, فبراير: 2, مارس: 3, أبريل: 4, ابريل: 4, مايو: 5, يونيو: 6,
  يوليو: 7, أغسطس: 8, اغسطس: 8, سبتمبر: 9, أكتوبر: 10, اكتوبر: 10, نوفمبر: 11, ديسمبر: 12,
};

function validIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

/** A calendar date written as ISO, D/M/Y (day first) or day + Arabic month. */
export function parseBusinessDate(value: string): string | null {
  const text = toWesternDigits(String(value ?? "")).trim();
  if (!text) return null;
  let match = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/u.exec(text);
  if (match) return validIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /(?:^|\D)(\d{1,2})[\/.-](\d{1,2})[\/.-](20\d{2}|\d{2})(?!\d)/u.exec(text);
  if (match) {
    const year = match[3].length === 2 ? Number("20" + match[3]) : Number(match[3]);
    return validIsoDate(year, Number(match[2]), Number(match[1]));
  }
  const months = Object.keys(ARABIC_MONTH_NUMBERS).join("|");
  match = new RegExp(`(\\d{1,2})\\s+(?:من\\s+)?(${months})\\s+(20\\d{2})`, "u").exec(text);
  if (match) return validIsoDate(Number(match[3]), ARABIC_MONTH_NUMBERS[match[2]], Number(match[1]));
  return null;
}

/** "مايو 2026" for an epoch, in the Cairo calendar. */
export function cairoMonthLabel(epochSeconds: number): string {
  const [year, month] = cairoDateFormatter.format(new Date(epochSeconds * 1000)).split("-").map(Number);
  return `${ARABIC_MONTHS[month - 1]} ${year}`;
}

function purchaseEpoch(value: Purchase["at"]): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.floor(Math.abs(value) > 1e12 ? value / 1000 : value);
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  if (typeof value === "string") {
    const iso = parseBusinessDate(value);
    return iso ? cairoMidnightEpoch(iso) : null;
  }
  return null;
}

export function parseAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  let text = toWesternDigits(value).replace(/[٬\s]/gu, "");
  // "1,200.50" and "1,200" are thousands; "1200,50" is a decimal comma.
  if (text.includes(".") || /,\d{3}(?:\D|$)/u.test(text)) text = text.replace(/,/gu, "");
  const match = /-?\d+(?:[.,]\d+)?/u.exec(text);
  if (!match) return null;
  const number = Number(match[0].replace(",", "."));
  return Number.isFinite(number) ? number : null;
}

function roundOne(value: number): number {
  return Math.round(value * 10) / 10;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// ---------------------------------------------------------------------------
// One purchase, normalized: the date is real, the amount only when stated
// ---------------------------------------------------------------------------
interface NormalizedPurchase {
  at: number;
  /** EGP amount, or null when the record did not give one. */
  amount_egp: number | null;
  /** The stated code, or EGP when the record gave none. */
  currency: string;
  /** True when the record's currency is not EGP: no value, no conversion. */
  excluded_currency: boolean;
  item: string | null;
  reference: string | null;
}

function normalizePurchase(raw: Purchase): NormalizedPurchase | null {
  if (!raw || typeof raw !== "object") return null;
  const at = purchaseEpoch(raw.at);
  if (at === null) return null;
  const stated = typeof raw.currency === "string" && raw.currency.trim() ? raw.currency.trim().toUpperCase() : null;
  // No currency column in an Egyptian export means EGP; a stated other code is
  // never converted at an invented rate.
  const currency = stated ?? CURRENCY;
  const excluded = currency !== CURRENCY;
  const amount = excluded ? null : parseAmount(raw.amount_egp);
  return {
    at,
    amount_egp: amount,
    currency,
    excluded_currency: excluded,
    item: typeof raw.item === "string" && raw.item.trim() ? raw.item.trim().slice(0, 80) : null,
    reference: typeof raw.reference === "string" && raw.reference.trim() ? raw.reference.trim().slice(0, 120) : null,
  };
}

// ---------------------------------------------------------------------------
// Parsing a pasted customer history (CSV/TSV export)
// ---------------------------------------------------------------------------
export interface ParsedCustomerHistory {
  customers: CustomerRecord[];
  skipped: number;
}

function splitDelimited(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') { cell += '"'; index++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === delimiter) { cells.push(cell); cell = ""; }
    else cell += char;
  }
  cells.push(cell);
  return cells;
}

const FALSEY_COMPLAINT = /^(?:0|false|no|la|لا|مفيش|none|-)$/iu;

/**
 * Reads a customer history export: one row per purchase, grouped by customer.
 * Columns, Arabic or English: customer, date, amount, currency, item,
 * reference, complaint. A row without a customer or a readable date is
 * skipped and counted, never guessed.
 */
export function parseCustomerHistory(input: string, tenantSlug: string): ParsedCustomerHistory {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const text = String(input ?? "").replace(/\r\n?/gu, "\n").trim();
  if (!text) return { customers: [], skipped: 0 };
  const lines = text.split("\n").filter(line => line.trim());
  if (lines.length < 2) return { customers: [], skipped: 0 };
  const delimiter = lines[0].includes("\t") ? "\t" : lines[0].includes(",") ? "," : null;
  if (!delimiter) return { customers: [], skipped: 0 };
  const header = splitDelimited(lines[0], delimiter).map(cell => cell.trim().toLowerCase());
  // Exact header names first, so "customer name" never reads as a date column.
  const column = (...names: string[]) => {
    const exact = header.findIndex(cell => names.includes(cell));
    return exact >= 0 ? exact : header.findIndex(cell => names.some(name => cell.includes(name)));
  };
  const customerCol = column("customer", "client", "name", "العميل", "اسم العميل", "عميل");
  const dateCol = column("date", "invoice date", "created", "التاريخ", "تاريخ", "تاريخ الفاتورة");
  if (customerCol < 0 || dateCol < 0) return { customers: [], skipped: lines.length - 1 };
  const amountCol = column("amount", "total", "value", "المبلغ", "الإجمالي", "اجمالي", "القيمة");
  const currencyCol = column("currency", "العملة");
  const itemCol = column("item", "description", "product", "الصنف", "البيان", "المنتج");
  const refCol = column("reference", "invoice", "ref", "المرجع", "الفاتورة");
  const complaintCol = column("complaint", "شكوى", "ملاحظة", "note");

  const grouped = new Map<string, { name: string; purchases: Purchase[]; complaint: string | null }>();
  let skipped = 0;
  for (const line of lines.slice(1)) {
    const cells = splitDelimited(line, delimiter);
    const name = (cells[customerCol] ?? "").trim().slice(0, 80);
    const iso = parseBusinessDate(cells[dateCol] ?? "");
    if (!name || !iso) { skipped++; continue; }
    const entry = grouped.get(name) ?? { name, purchases: [], complaint: null };
    entry.purchases.push({
      at: iso,
      amount_egp: amountCol >= 0 ? parseAmount(cells[amountCol] ?? "") : null,
      currency: currencyCol >= 0 ? ((cells[currencyCol] ?? "").trim().toUpperCase() || null) : CURRENCY,
      item: itemCol >= 0 ? ((cells[itemCol] ?? "").trim() || null) : null,
      reference: refCol >= 0 ? ((cells[refCol] ?? "").trim() || null) : null,
    });
    if (complaintCol >= 0 && !entry.complaint) {
      const cell = (cells[complaintCol] ?? "").trim();
      // The column is the complaint: any text but an explicit no is one.
      if (cell && !FALSEY_COMPLAINT.test(cell)) entry.complaint = cell;
    }
    grouped.set(name, entry);
  }
  return {
    customers: [...grouped.values()].map(entry => ({
      tenant_slug: tenantSlug,
      customer_ref: entry.name,
      name: entry.name,
      purchases: entry.purchases,
      complaint: entry.complaint,
    })),
    skipped,
  };
}

// ---------------------------------------------------------------------------
// Drafts: Arabic, one per customer, grounded, approval-gated
// ---------------------------------------------------------------------------
export function numericTokens(text: string): string[] {
  return (toWesternDigits(text).match(/\d[\d.,]*/gu) ?? []).map(token => token.replace(/[.,]+$/u, ""));
}

/** Figures in a draft that the sources do not contain. Must always be empty. */
export function unsupportedNumbers(draft: string, sources: readonly string[]): string[] {
  const allowed = new Set(sources.flatMap(source => numericTokens(source)));
  return numericTokens(draft).filter(token => !allowed.has(token));
}

function clampText(text: string, max: number): string {
  const value = text.replace(/\s+/gu, " ").trim();
  return value.length > max ? value.slice(0, max - 1).trimEnd() + "…" : value;
}

function draftFor(row: CustomerRow, offer: AuthorizedOffer | null | undefined, owner: OwnerProfile): ReactivateDraft | null {
  if (row.has_complaint) return null;
  const name = row.name?.trim();
  const hello = name ? `أهلًا يا ${name}` : "أهلًا";
  const dateLabel = row.last_purchase_at === null ? null : cairoMonthLabel(row.last_purchase_at);
  const referenceLine = row.last_item
    ? `آخر طلب ليك كان «${clampText(row.last_item, 60)}»`
    : dateLabel ? `آخر طلب ليك كان في ${dateLabel}` : null;
  if (!referenceLine) return null;

  const offerText = offer && (offer.kind === "discount" || offer.kind === "free_service") && offer.text?.trim()
    ? offer.text.trim() : null;
  let body: string;
  if (offer?.kind === "call") {
    body = `${hello}، ${referenceLine}. حبيت أطمن عليك، وهنكلمك قريب بنفسنا.`;
  } else if (offerText) {
    body = `${hello}، ${referenceLine}. وحشتنا، و${offerText}`;
  } else {
    body = `${hello}، ${referenceLine}. حبيت أطمن عليك: فيه حاجة وقفتك عندنا؟ لو محتاج أي حاجة إحنا موجودين.`;
  }
  const text = [body, owner.name?.trim()].filter(Boolean).join("\n");

  const sources = [row.name ?? "", row.last_item ?? dateLabel ?? "", offerText ?? "", owner.name ?? ""];
  if (unsupportedNumbers(text, sources).length) return null;
  return {
    tenant_slug: row.tenant_slug,
    customer_ref: row.customer_ref,
    text,
    language: "ar-EG",
    offer_kind: offer?.kind ?? "none",
    references: [row.last_item ? `آخر طلب: ${row.last_item}` : `آخر طلب: ${dateLabel}`],
    requires_approval: true,
    approval: { surface: "company_task_review", state: "review", send_tool: "owner_confirms_in_dashboard" },
    numbers_checked: numericTokens(text),
  };
}

// ---------------------------------------------------------------------------
// Stopped sequences and their owner follow-up
// ---------------------------------------------------------------------------
function stoppedFor(row: CustomerRow): StoppedCustomer {
  const who = row.name ?? row.customer_ref;
  return {
    tenant_slug: row.tenant_slug,
    customer_ref: row.customer_ref,
    name: row.name,
    reason: "complaint",
    detail: `شكوى مفتوحة${row.complaint_text ? `: «${clampText(row.complaint_text, 140)}»` : ""}. لا تُرسل أي رسالة تسويقية إلى ${who} قبل حل الشكوى؛ راجعها أو حوّلها إلى صندوق الطلبات.`,
    complaint_text: row.complaint_text,
    suppressed_message: row.read === "quiet" || row.read === "gone",
  };
}

function followupFor(row: CustomerRow, now: Date): OwnerFollowup {
  const due = cairoMidnightEpoch(addDays(cairoToday(now), 1));
  const title = `متابعة شكوى عميل · ${row.name ?? row.customer_ref}${row.complaint_text ? " · " + clampText(row.complaint_text, 70) : ""}`.slice(0, 200);
  return {
    tenant_slug: row.tenant_slug,
    customer_ref: row.customer_ref,
    name: row.name,
    priority: "high",
    reason: "شكوى مفتوحة توقف رسائل الاسترجاع.",
    task: {
      kind: "task",
      title,
      details: [
        `العميل: ${row.name ?? row.customer_ref} · آخر طلب: ${row.last_purchase_on_cairo ?? UNAVAILABLE} · القيمة: ${row.lifetime_label}`,
        row.complaint_text ? `الشكوى: «${row.complaint_text}»` : "فيه شكوى مسجلة من غير نص.",
        "حل الشكوى الأول، ومفيش رسالة استرجاع للعميل ده قبل كده.",
        "ممنوع إرسال أي رسالة من غير اعتماد المالك من البوابة.",
      ].join("\n"),
      assignee: "owner",
      due_at: due,
    },
  };
}

export interface ReactivateTaskInput {
  title: string;
  details?: string;
  dueAt?: number;
  assignee?: string;
  sourceKind?: string;
  sourceId?: string;
}
export interface ReactivateActionDeps {
  /**
   * Bound by the caller to one tenant and one env, e.g.
   * `input => scheduleTask(env, tenantSlug, input)`. Every follow-up is
   * checked against the tenant passed to applyReactivateActions again.
   */
  scheduleTask(input: ReactivateTaskInput): Promise<{ ok: boolean; id?: string; detail: string; available: boolean }>;
}
export interface ReactivateActionReceipt {
  tenant_slug: string;
  kind: "followup";
  customer_ref: string;
  ok: boolean;
  id: string | null;
  detail: string;
  external_execution: false;
}

/**
 * Writes the owner follow-ups for stopped customers through business-core's
 * scheduleTask. It never messages a customer and never approves a draft.
 */
export async function applyReactivateActions(
  deps: ReactivateActionDeps, tenantSlug: string, followups: readonly OwnerFollowup[],
): Promise<ReactivateActionReceipt[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const receipts: ReactivateActionReceipt[] = [];
  for (const followup of followups) {
    const base = { tenant_slug: tenantSlug, kind: "followup" as const, customer_ref: followup.customer_ref, external_execution: false as const };
    if (followup.tenant_slug !== tenantSlug) {
      receipts.push({ ...base, ok: false, id: null, detail: "مرفوض: العميل تابع لمنشأة أخرى." });
      continue;
    }
    try {
      const result = await deps.scheduleTask({
        title: followup.task.title,
        details: followup.task.details,
        ...(followup.task.due_at ? { dueAt: followup.task.due_at } : {}),
        assignee: followup.task.assignee,
        sourceKind: "manual",
        sourceId: followup.customer_ref,
      });
      receipts.push({ ...base, ok: result.ok, id: result.id ?? null, detail: result.detail });
    } catch (error) {
      receipts.push({ ...base, ok: false, id: null, detail: error instanceof Error ? error.message : "followup_failed" });
    }
  }
  return receipts;
}

// ---------------------------------------------------------------------------
// The digest (MSA) and the spoken summary (Egyptian)
// ---------------------------------------------------------------------------
const READ_ORDER: Record<QuietRead, number> = { "on-rhythm": 1, quiet: 2, gone: 3, unknown: 0 };

function severity(row: CustomerRow): number {
  return row.has_complaint ? 4 : READ_ORDER[row.read];
}

/** Arabic counted noun for days: يوم، يومان، أيام (3-10)، يومًا (11-99). */
function dayWord(days: number): string {
  const n = Math.abs(days);
  if (n === 1) return "يوم";
  if (n === 2) return "يومان";
  const remainder = n % 100;
  if (remainder >= 3 && remainder <= 10) return "أيام";
  if (remainder >= 11 && remainder <= 99) return "يومًا";
  return "يوم";
}

/** "N <day word>" or «غير متاح»: never a day word after the missing marker. */
function dayLabel(days: number | null): string {
  return days === null ? UNAVAILABLE : `${days} ${dayWord(days)}`;
}

function rankReason(row: CustomerRow): string {
  if (row.has_complaint) return "عنده شكوى مفتوحة: التسلسل متوقف ومحتاج المالك";
  if (row.read === "gone") return "فات إيقاعه بكتير";
  if (row.read === "quiet") return "سكت أكتر من إيقاعه";
  if (row.read === "on-rhythm") return "لسه في إيقاعه";
  return "مفيش تاريخ كفاية لحساب إيقاعه";
}

export function renderReactivationDocument(report: ReactivateReport): string {
  const lines: string[] = [];
  lines.push(`استرجاع العملاء · ${report.tenant_slug} · ${report.today_cairo}`);
  lines.push("الإيقاع لكل عميل من تاريخه هو: وسيط الفواصل بين مشترياته. لا يوجد متوسط قطاع ولا متوسط صناعة.");
  lines.push(`عملاء مقروءون: ${report.ranked.length} · مرفوض من منشأة أخرى: ${report.rejected_foreign} · مرفوض لنقص البيانات: ${report.rejected_invalid} · فواتير بعملة غير EGP مستبعدة: ${report.excluded_non_egp}`);
  if (report.ranked.length) {
    lines.push("", "الترتيب: الشكوى المفتوحة أولًا (السبب معروف)، ثم الخارج عن إيقاعه، ثم القيمة، ثم نسبة الغياب:");
    report.ranked.slice(0, 15).forEach((row, index) => {
      const ratio = row.overdue_ratio === null ? "" : ` (${row.overdue_ratio.toFixed(1)}×)`;
      lines.push(`${index + 1}. ${row.name ?? row.customer_ref} · منذ ${dayLabel(row.current_gap_days)} · إيقاعه ${dayLabel(row.normal_interval_days)}${ratio} · ${READ_LABELS[row.read]} · القيمة: ${row.lifetime_label}${row.basis === "business-median-estimate" ? " · الإيقاع تقديري" : ""}`);
    });
  } else {
    lines.push("", "لا توجد بيانات متاحة: لم يُقرأ أي عميل.");
  }
  if (report.stopped.length) {
    lines.push("", `توقفت الرسائل (${report.stopped.length}) — شكوى مفتوحة:`);
    for (const stop of report.stopped) lines.push(`- ${stop.name ?? stop.customer_ref}: ${stop.detail}`);
  }
  if (report.drafts.length) {
    lines.push("", `مسودات للاعتماد (${report.drafts.length}) — رسالة واحدة لكل عميل، ولا إرسال قبل موافقتك:`);
    for (const draft of report.drafts) lines.push(`- ${draft.customer_ref}: ${draft.text.replace(/\n/gu, " / ")}`);
  } else {
    lines.push("", "لا توجد مسودات: لا يوجد عميل ساكت يحتاج رسالة، أو أن الجميع موقوف بسبب شكوى.");
  }
  if (report.offer_question) lines.push("", report.offer_question);
  if (report.offer_note) lines.push("", report.offer_note);
  lines.push("", "لا تُرسل أي رسالة من هنا: كل مسودة تحتاج اعتمادك، والإرسال منك.");
  return lines.join("\n");
}

export function renderReactivationSpeech(report: ReactivateReport): string {
  const parts: string[] = [];
  parts.push(report.quiet_customers.length
    ? `لقيت ${report.quiet_customers.length} عميل ساكت يستاهل متابعة.`
    : "مفيش عميل ساكت واضح دلوقتي.");
  const top = report.quiet_customers.find(row => !row.has_complaint) ?? report.quiet_customers[0];
  if (top) parts.push(`أهمهم ${top.name ?? top.customer_ref}: آخر طلب منذ ${top.current_gap_days} يوم، والقيمة ${top.lifetime_label}.`);
  parts.push(report.drafts.length
    ? `جهزت ${report.drafts.length} مسودة للاعتماد، ومفيش رسالة بتتبعت من غير موافقتك.`
    : "مفيش مسودات جاهزة.");
  if (report.stopped.length) parts.push(`وفيه ${report.stopped.length} من العملاء عندهم شكاوى، فوقفت رسائلهم لحد ما تتحل.`);
  if (report.offer_question) parts.push("محتاج منك العرض المتاح قبل أي كلام عن خصم.");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// One reactivation pass
// ---------------------------------------------------------------------------
export function analyzeReactivation(batch: ReactivateBatch): ReactivateReport {
  if (!batch || typeof batch !== "object" || !TENANT_SLUG_PATTERN.test(batch.tenant_slug)) throw new Error("invalid_tenant_slug");
  const now = asDate(batch.now ?? new Date());
  const nowSeconds = Math.floor(now.getTime() / 1000);
  let rejectedForeign = 0;
  let rejectedInvalid = 0;
  let excludedNonEgp = 0;

  interface Seed {
    tenant_slug: string;
    customer_ref: string;
    name: string | null;
    purchases: NormalizedPurchase[];
    gaps: number[];
    complaintText: string | null;
    hasComplaint: boolean;
  }
  const seeds: Seed[] = [];
  for (const raw of batch.customers ?? []) {
    if (!raw || typeof raw !== "object") { rejectedInvalid++; continue; }
    if (raw.tenant_slug !== batch.tenant_slug) { rejectedForeign++; continue; }
    const ref = typeof raw.customer_ref === "string" ? raw.customer_ref.trim().slice(0, 128) : "";
    if (!ref || !Array.isArray(raw.purchases)) { rejectedInvalid++; continue; }
    const purchases: NormalizedPurchase[] = [];
    for (const purchase of raw.purchases) {
      const normalized = normalizePurchase(purchase as Purchase);
      if (normalized) purchases.push(normalized);
    }
    if (!purchases.length) { rejectedInvalid++; continue; }
    purchases.sort((a, b) => a.at - b.at);
    excludedNonEgp += purchases.filter(purchase => purchase.excluded_currency).length;
    const gaps = purchases.slice(1)
      .map((purchase, index) => (purchase.at - purchases[index].at) / DAY_SECONDS)
      .filter(gap => gap > 0);
    const complaintText = raw.complaint === true ? null
      : typeof raw.complaint === "string" && raw.complaint.trim() ? raw.complaint.trim().slice(0, 500) : null;
    seeds.push({
      tenant_slug: batch.tenant_slug,
      customer_ref: ref,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 80) : null,
      purchases,
      gaps,
      complaintText,
      hasComplaint: raw.complaint === true || !!complaintText,
    });
  }
  const businessMedian = median(seeds.flatMap(seed => seed.gaps));

  const rows: CustomerRow[] = [];
  for (const seed of seeds) {
    const ownMedian = seed.purchases.length >= MIN_PURCHASES_FOR_OWN_RHYTHM ? median(seed.gaps) : null;
    const normal = ownMedian ?? businessMedian;
    const basis: CustomerRow["basis"] = ownMedian !== null ? "own-median" : normal !== null ? "business-median-estimate" : "none";
    const last = seed.purchases[seed.purchases.length - 1];
    const gap = Math.max(0, Math.round((nowSeconds - last.at) / DAY_SECONDS));
    const ratio = normal !== null && normal > 0 ? roundOne(gap / normal) : null;
    const read: QuietRead = normal === null || normal <= 0 ? "unknown"
      : gap > normal * GONE_RATIO ? "gone"
      : gap > normal * QUIET_RATIO ? "quiet"
      : "on-rhythm";

    const known = seed.purchases.map(purchase => purchase.amount_egp).filter((amount): amount is number => amount !== null);
    const missing = seed.purchases.filter(purchase => !purchase.excluded_currency && purchase.amount_egp === null).length;
    const foreign = seed.purchases.filter(purchase => purchase.excluded_currency).length;
    const lifetime = known.length ? known.reduce((sum, amount) => sum + amount, 0) : null;
    const notes = [
      missing ? `المعروف فقط؛ ${missing} طلب بمبلغ غير متاح` : "",
      foreign ? `${foreign} فاتورة بعملة غير EGP مستبعدة` : "",
    ].filter(Boolean);
    const lifetimeLabel = lifetime === null ? UNAVAILABLE
      : formatEgp(lifetime) + (notes.length ? ` (${notes.join(" · ")})` : "");

    rows.push({
      tenant_slug: seed.tenant_slug,
      customer_ref: seed.customer_ref,
      name: seed.name,
      purchases: seed.purchases.length,
      normal_interval_days: normal === null ? null : Math.round(normal),
      basis,
      current_gap_days: gap,
      overdue_ratio: ratio,
      read,
      lifetime_egp: lifetime,
      lifetime_label: lifetimeLabel,
      last_purchase_at: last.at,
      last_purchase_on_cairo: cairoToday(last.at),
      last_item: last.item,
      has_complaint: seed.hasComplaint,
      complaint_text: seed.complaintText,
      rank: 0,
      rank_reason: "",
    });
  }

  rows.sort((a, b) =>
    severity(b) - severity(a)
    || (b.lifetime_egp ?? -1) - (a.lifetime_egp ?? -1)
    || (b.overdue_ratio ?? -1) - (a.overdue_ratio ?? -1)
    || (b.current_gap_days ?? -1) - (a.current_gap_days ?? -1));
  rows.forEach((row, index) => { row.rank = index + 1; row.rank_reason = rankReason(row); });

  const quiet = rows.filter(row => row.read === "quiet" || row.read === "gone");
  const stopped = rows.filter(row => row.has_complaint).map(stoppedFor);
  const followups = rows.filter(row => row.has_complaint).map(row => followupFor(row, now));
  const owner: OwnerProfile = batch.owner ?? {};
  const offer = batch.authorized_offer ?? null;
  const drafts = quiet.map(row => draftFor(row, offer, owner))
    .filter((draft): draft is ReactivateDraft => draft !== null);

  let offerQuestion: string | null = null;
  let offerNote: string | null = null;
  if (quiet.length && !offer) {
    offerQuestion = "قبل كتابة رسائل الاسترجاع: ما المتاح؟ خصم، خدمة مجانية، مكالمة منك، أو رسالة شخصية بلا عرض؟ لن أكتب عرضًا من عندي.";
  } else if (offer && (offer.kind === "discount" || offer.kind === "free_service") && !offer.text?.trim()) {
    offerQuestion = "العرض يحتاج نصه: اكتب لي بالضبط ما هو العرض المتاح (الخصم أو الخدمة) لأضمّنه في الرسالة.";
  } else if (offer) {
    offerNote = offer.kind === "none"
      ? "لا يوجد عرض معتمد: الرسائل اطمئنان شخصي بلا أي عرض."
      : offer.kind === "call"
        ? "المعتمد أن المالك سيتصل، والرسالة تقول ذلك فقط."
        : `العرض المكتوب هو نص المالك حرفيًا: «${offer.text?.trim()}». لا يوجد عرض من عندي، ولا رقم غير موجود في النص.`;
  }

  const report: ReactivateReport = {
    tenant_slug: batch.tenant_slug,
    generated_at: now.toISOString(),
    today_cairo: cairoToday(now),
    currency: CURRENCY,
    time_zone: TIME_ZONE,
    ranked: rows,
    quiet_customers: quiet,
    drafts,
    stopped,
    owner_followups: followups,
    offer_question: offerQuestion,
    offer_note: offerNote,
    rejected_foreign: rejectedForeign,
    rejected_invalid: rejectedInvalid,
    excluded_non_egp: excludedNonEgp,
    digest: "",
    speech: "",
  };
  report.digest = renderReactivationDocument(report);
  report.speech = renderReactivationSpeech(report);
  return report;
}
