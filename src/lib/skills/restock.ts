// ============================================================================
// Restock - approved buy list to supplier PO drafts and a coded AP memo
// ============================================================================
// Destination: src/lib/skills/restock.ts
//
// What it does, from the buy list the owner approved (inventory-planner's CSV
// path or a POS export) and nothing else:
//   1. reads the buy list into lines, mapping the columns it recognizes and
//      ignoring the ones it does not (no velocity is recomputed here);
//   2. holds a line it cannot order: no supplier, no item name and no SKU;
//   3. groups by supplier and drafts ONE purchase order per supplier: item,
//      quantity, expected unit cost. A value it does not have is "غير متاح",
//      never a guess, and a PO total exists only when every line is complete;
//   4. prepares the coded AP memo for the supplier's bill: vendor, PO number,
//      total, expected date and account code, each only when known;
//   5. stages three separate gates as `company_tasks` review rows - the buy
//      list, each PO, the AP memo - and indexes the documents in
//      `business_documents`.
//
// It NEVER sends a PO and NEVER writes to the ledger. There is no mail path
// and no ledger-write path here. Approving the buy list sends nothing and
// writes no ledger row; approving a PO marks the draft, it does not send it;
// approving the AP memo codes it, it does not post it. The owner emails the PO
// by the owner and pays from the bank or InstaPay.
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug from the caller's
//     session, never from the buy list or the model;
//   - no quantity, price, total or date is invented: a missing field is null
//     and renders "غير متاح";
//   - money is EGP with the ISO code, dates are Africa/Cairo, the documents
//     are MSA, the spoken summary is Egyptian Arabic;
//   - no runtime imports: it runs unchanged in the Worker, in `node --test`
//     and in the skill's own test.

export const RESTOCK_SKILL_ID = "restock";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;

// Three gates, three roles. One approval never stands for another.
export const GATE_ROLES = {
  "buy-list": "restock-buy-list",
  "po": "restock-po",
  "ap-memo": "restock-ap-memo",
} as const;
export type RestockGate = keyof typeof GATE_ROLES;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface RestockStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface RestockDb {
  prepare(sql: string): RestockStatement;
}
export interface RestockEnv {
  DB: RestockDb;
}

export class RestockInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestockInputError";
  }
}

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new RestockInputError("invalid_tenant_slug");
}

// ---------------------------------------------------------------------------
// Text, digits, money, quantities
// ---------------------------------------------------------------------------
const NON_ASCII_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/gu;

/** Arabic-Indic and extended Arabic-Indic digits to ASCII. */
export function normalizeDigitsText(value: string): string {
  return String(value ?? "").replace(NON_ASCII_DIGITS, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

const MONEY_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const QUANTITY_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });

/** An amount that does not exist is never printed as zero. */
export function formatEgp(amount: number | null | undefined): string {
  return typeof amount === "number" && Number.isFinite(amount)
    ? CURRENCY + " " + MONEY_FORMAT.format(amount)
    : NOT_AVAILABLE;
}

export function formatQuantity(quantity: number | null | undefined): string {
  return typeof quantity === "number" && Number.isFinite(quantity)
    ? QUANTITY_FORMAT.format(quantity)
    : NOT_AVAILABLE;
}

const toMinor = (egp: number): number => Math.round(egp * 100);
const fromMinor = (minor: number): number => minor / 100;
const sumMinor = (values: number[]): number => values.reduce((sum, value) => sum + value, 0);

/**
 * A number that could be a truncated or smudged read is never completed:
 * "1,84" is unreadable, not 184 and not 1.84. A comma is a thousands separator
 * or the number is malformed; it is never read as a decimal point.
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

/** A positive order quantity, or null. Zero and negatives are not an order. */
export function parseQuantity(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value * 1000) / 1000;
  }
  const parsed = parseMoneyText(String(value ?? ""));
  if (parsed === null || parsed <= 0) return null;
  return Math.round(parsed * 1000) / 1000;
}

/** Whole days of lead time, or null. A negative or malformed value is null. */
export function parseLeadTime(value: unknown): number | null {
  let text = normalizeDigitsText(String(value ?? "")).trim();
  if (!text) return null;
  text = text.replace(/\s*(?:days?|أيام|يوم)\s*$/iu, "").trim();
  if (!/^\d{1,4}$/u.test(text)) return null;
  const days = Number(text);
  return days >= 0 && days <= 3650 ? days : null;
}

// ---------------------------------------------------------------------------
// Dates (read on the Cairo wall clock, written YYYY-MM-DD)
// ---------------------------------------------------------------------------
export function cairoDate(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? "";
  return get("year") + "-" + get("month") + "-" + get("day");
}

function buildIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
}

/** YYYY-MM-DD, or the Egyptian ledger's DD/MM/YYYY (day first), or null. */
export function parseIsoDate(value: unknown): string | null {
  const text = normalizeDigitsText(String(value ?? "")).trim();
  if (!text) return null;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/u.exec(text);
  if (iso) return buildIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const egyptian = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(text);
  if (egyptian) return buildIsoDate(Number(egyptian[3]), Number(egyptian[2]), Number(egyptian[1]));
  return null;
}

export function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Buy list intake: JSON rows or a CSV export (inventory-planner / POS)
// ---------------------------------------------------------------------------
function normalizeHeader(value: string): string {
  return String(value ?? "").trim().toLowerCase().replace(/[\s_.\-:/\\()]+/gu, "");
}

const FIELD_ALIASES: Record<string, string[]> = {
  supplier: ["supplier", "vendor", "vendorname", "suppliername", "party", "partyname", "المورد", "اسمالمورد", "مورد", "الجهة", "جهةالتوريد"],
  item: ["item", "itemname", "name", "product", "productname", "description", "desc", "الصنف", "اسمالصنف", "البند", "المنتج", "الوصف", "البيان"],
  sku: ["sku", "code", "itemcode", "productcode", "skucode", "الكود", "كودالصنف", "كودالمنتج"],
  unit: ["unit", "uom", "measure", "الوحدة", "وحدةالقياس"],
  quantity: ["quantity", "qty", "orderqty", "reorderqty", "qtytoorder", "orderquantity", "الكمية", "كميةالطلب", "الكميةالمطلوبة"],
  unitCost: ["unitcost", "cost", "unitprice", "price", "purchaseprice", "lastprice", "سعرالوحدة", "التكلفة", "سعرالشراء", "آخرسعر", "السعر"],
  currency: ["currency", "curr", "العملة"],
  leadTimeDays: ["leadtime", "leadtimedays", "leadtimeday", "deliverydays", "مدةالتوريد", "مدةالتوريدبالأيام", "مدةالاستلام"],
  expectedDate: ["expecteddate", "expecteddelivery", "deliverydate", "eta", "تاريخالاستلام", "تاريخالتسليم", "تاريخالاستلامالمتوقع", "الاستلامالمتوقع"],
  accountCode: ["accountcode", "account", "glaccount", "ledgeraccount", "الكودالمحاسبي", "الحساب", "حساب"],
  stockoutDate: ["stockoutdate", "stockout", "runoutdate", "تاريخالنفاد", "تاريخالانتهاء", "نفادالمخزون"],
};

function pickField(row: Record<string, unknown>, field: string): unknown {
  const aliases = FIELD_ALIASES[field] ?? [];
  for (const key of Object.keys(row)) {
    if (aliases.includes(normalizeHeader(key))) return row[key];
  }
  return undefined;
}

function readText(row: Record<string, unknown>, field: string, cap = 200): string | null {
  const value = pickField(row, field);
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, cap) : null;
}

function readRaw(row: Record<string, unknown>, field: string): string | null {
  return readText(row, field, 80);
}

function detectDelimiter(line: string): string {
  const counts = [",", ";", "\t"].map(delimiter => [delimiter, line.split(delimiter).length - 1] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ",";
}

/** RFC 4180-ish CSV: quoted fields, doubled quotes, one row per line. */
export function parseCsv(text: string): string[][] {
  const clean = String(text ?? "").replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  if (!clean.trim()) return [];
  const delimiter = detectDelimiter(clean.split("\n")[0] ?? "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < clean.length; index++) {
    const character = clean[index];
    if (quoted) {
      if (character === '"') {
        if (clean[index + 1] === '"') { cell += '"'; index++; } else quoted = false;
      } else cell += character;
    } else if (character === '"') {
      quoted = true;
    } else if (character === delimiter) {
      row.push(cell); cell = "";
    } else if (character === "\n") {
      row.push(cell); rows.push(row); row = []; cell = "";
    } else {
      cell += character;
    }
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(cells => cells.some(cellValue => cellValue.trim() !== ""));
}

/** CSV rows as records keyed by their header, after the first recognizable header row. */
export function csvRecords(text: string): Array<Record<string, string>> {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const known = new Set(Object.values(FIELD_ALIASES).flat());
  const headerIndex = rows.findIndex(row => row.some(cell => known.has(normalizeHeader(cell))));
  if (headerIndex < 0) return [];
  const header = rows[headerIndex];
  return rows.slice(headerIndex + 1).map(row => {
    const record: Record<string, string> = {};
    header.forEach((cell, index) => {
      const name = cell.trim();
      if (name) record[name] = row[index] ?? "";
    });
    return record;
  });
}

export interface BuyListLine {
  seq: number;
  supplier: string | null;
  supplierKey: string | null;
  item: string | null;
  sku: string | null;
  unit: string | null;
  quantity: number | null;
  quantityRaw: string | null;
  unitCost: number | null;
  unitCostRaw: string | null;
  currency: string | null;
  priced: boolean;
  leadTimeDays: number | null;
  expectedDate: string | null;
  accountCode: string | null;
  stockoutDate: string | null;
  notes: string[];
}

/** The supplier identity used for grouping: case, spacing and tatweel folded. */
export function supplierKey(name: string | null | undefined): string {
  return String(name ?? "")
    .normalize("NFKC")
    .replace(/\u0640/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

export function readBuyListLine(row: Record<string, unknown>, seq: number): BuyListLine {
  const supplier = readText(row, "supplier");
  const sku = readText(row, "sku", 80);
  const item = readText(row, "item") ?? sku;
  const unit = readText(row, "unit", 40);
  const quantityRaw = readRaw(row, "quantity");
  const quantity = parseQuantity(quantityRaw);
  const unitCostRaw = readRaw(row, "unitCost");
  const unitCost = parseMoneyText(unitCostRaw ?? "");
  const currencyRaw = readText(row, "currency", 8);
  const currency = currencyRaw ? currencyRaw.toUpperCase() : null;
  // A zero (or negative) price is not a known price: it would turn a missing
  // figure into a total of zero. It stays unusable and is named.
  const priced = unitCost !== null && unitCost > 0 && (currency === null || currency === CURRENCY);
  const leadTimeRaw = readRaw(row, "leadTimeDays");
  const leadTimeDays = parseLeadTime(leadTimeRaw);
  const expectedDateRaw = readRaw(row, "expectedDate");
  const expectedDate = parseIsoDate(expectedDateRaw);
  const accountCode = readText(row, "accountCode", 40);
  const stockoutDate = parseIsoDate(pickField(row, "stockoutDate"));
  const notes: string[] = [];
  if (!supplier) notes.push("اسم المورد غير متاح");
  if (!item) notes.push("اسم الصنف أو الكود مطلوب");
  if (quantity === null) notes.push(quantityRaw ? "الكمية غير صالحة: " + quantityRaw : "الكمية غير متاحة");
  if (unitCost === null) notes.push(unitCostRaw ? "سعر الوحدة غير مقروء: " + unitCostRaw : "سعر الوحدة غير متاح");
  else if (unitCost <= 0) notes.push("سعر الوحدة غير صالح: " + (unitCostRaw ?? String(unitCost)));
  if (unitCost !== null && unitCost > 0 && currency !== null && currency !== CURRENCY) {
    notes.push("السعر " + currency + " " + MONEY_FORMAT.format(unitCost) + " محتاج سعر صرف معتمد من المحاسب");
  }
  if (leadTimeRaw && leadTimeDays === null) notes.push("مدة التوريد غير مقروءة: " + leadTimeRaw);
  if (expectedDateRaw && expectedDate === null) notes.push("تاريخ الاستلام غير مقروء: " + expectedDateRaw);
  return {
    seq, supplier, supplierKey: supplier ? supplierKey(supplier) : null,
    item, sku, unit, quantity, quantityRaw,
    unitCost, unitCostRaw, currency, priced,
    leadTimeDays, expectedDate, accountCode, stockoutDate, notes,
  };
}

// ---------------------------------------------------------------------------
// PO drafts: one per supplier, a total only when every line is complete
// ---------------------------------------------------------------------------
export interface PurchaseOrderLine {
  seq: number;
  item: string;
  sku: string | null;
  unit: string | null;
  quantity: number | null;
  quantityLabel: string;
  unitCost: number | null;
  unitCostLabel: string;
  amount: number | null;
  amountLabel: string;
  notes: string[];
}

export interface PurchaseOrderDraft {
  number: string;
  numberSource: "owner" | "draft";
  supplier: string;
  supplierKey: string;
  issuedOn: string;
  lines: PurchaseOrderLine[];
  itemCount: number;
  complete: boolean;
  total: number | null;
  totalLabel: string;
  knownTotal: number | null;
  knownTotalLabel: string;
  incompleteReasons: string[];
  expectedDate: string | null;
  expectedDateLabel: string;
}

export interface VendorAccount {
  code: string;
  label: string | null;
}
export type VendorAccountMap = Map<string, VendorAccount | "ambiguous">;

export function buildVendorAccountMap(input?: Record<string, string | { code?: string; label?: string }>): VendorAccountMap {
  const map: VendorAccountMap = new Map();
  for (const [rawName, rawEntry] of Object.entries(input ?? {})) {
    const key = supplierKey(rawName);
    if (!key) continue;
    const entry = typeof rawEntry === "string"
      ? { code: rawEntry.trim(), label: null }
      : { code: String(rawEntry?.code ?? "").trim(), label: rawEntry?.label ? String(rawEntry.label).trim().slice(0, 80) : null };
    if (!entry.code) continue;
    const existing = map.get(key);
    if (existing && (existing === "ambiguous" || existing.code !== entry.code)) { map.set(key, "ambiguous"); continue; }
    map.set(key, { code: entry.code.slice(0, 40), label: entry.label });
  }
  return map;
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** A clearly-labelled draft number; the owner's own series wins when supplied. */
export function draftPoNumber(tenantSlug: string, issuedOn: string, supplier: string): string {
  return "PO-" + issuedOn.replace(/-/gu, "") + "-" + fnv1aHex(tenantSlug + "|" + supplier).slice(0, 4).toUpperCase();
}

function buildOrder(input: {
  tenantSlug: string;
  supplier: string;
  lines: BuyListLine[];
  issuedOn: string;
  ownerNumbers: Map<string, string>;
  ownerExpectedDate: string | null;
}): PurchaseOrderDraft {
  const key = supplierKey(input.supplier);
  const ownerNumber = input.ownerNumbers.get(key) ?? null;
  const number = ownerNumber ?? draftPoNumber(input.tenantSlug, input.issuedOn, key);
  const lines: PurchaseOrderLine[] = input.lines.map(line => {
    const amount = line.quantity !== null && line.unitCost !== null && line.priced
      ? fromMinor(toMinor(line.quantity * line.unitCost)) : null;
    return {
      seq: line.seq,
      item: line.item ?? line.sku ?? NOT_AVAILABLE,
      sku: line.sku,
      unit: line.unit,
      quantity: line.quantity,
      quantityLabel: formatQuantity(line.quantity),
      unitCost: line.priced ? line.unitCost : null,
      unitCostLabel: line.priced ? formatEgp(line.unitCost) : NOT_AVAILABLE,
      amount,
      amountLabel: formatEgp(amount),
      notes: [...line.notes],
    };
  });
  const amounts = lines.map(line => line.amount);
  const complete = lines.length > 0 && amounts.every(amount => amount !== null);
  const total = complete ? fromMinor(sumMinor(amounts.map(amount => toMinor(amount as number)))) : null;
  const knownMinor = sumMinor(amounts.filter((amount): amount is number => amount !== null).map(toMinor));
  const knownTotal = amounts.some(amount => amount !== null) ? fromMinor(knownMinor) : null;
  const incompleteReasons: string[] = [];
  input.lines.forEach((line, index) => {
    const label = "بند " + line.seq + " · " + (line.item ?? line.sku ?? NOT_AVAILABLE);
    if (line.quantity === null) incompleteReasons.push(label + ": الكمية غير متاحة");
    if (lines[index].unitCost === null) incompleteReasons.push(label + ": سعر الوحدة غير متاح");
  });
  const lineDates = input.lines.map(line =>
    line.expectedDate ?? (line.leadTimeDays !== null ? addDays(input.issuedOn, line.leadTimeDays) : null));
  const sortedDates = lineDates.filter((date): date is string => date !== null).sort();
  const expectedDate = input.ownerExpectedDate
    ?? (lineDates.length > 0 && lineDates.every(date => date !== null) ? sortedDates[sortedDates.length - 1] : null);
  if (expectedDate === null) incompleteReasons.push("تاريخ الاستلام المتوقع غير متاح");
  return {
    number, numberSource: ownerNumber ? "owner" : "draft",
    supplier: input.supplier, supplierKey: key, issuedOn: input.issuedOn, lines,
    itemCount: lines.length, complete, total, totalLabel: formatEgp(total),
    knownTotal, knownTotalLabel: formatEgp(knownTotal),
    incompleteReasons,
    expectedDate, expectedDateLabel: expectedDate ?? NOT_AVAILABLE,
  };
}

// ---------------------------------------------------------------------------
// The plan: buy list summary, PO drafts, coded AP memo
// ---------------------------------------------------------------------------
export interface ApMemoEntry {
  vendor: string;
  poNumber: string;
  poNumberSource: "owner" | "draft";
  total: number | null;
  totalLabel: string;
  expectedDate: string | null;
  expectedDateLabel: string;
  accountCode: string | null;
  accountLabel: string;
  codingStatus: "unverified" | "needs_your_call";
}

export interface RestockPlan {
  preparedOn: string;
  lines: BuyListLine[];
  held: BuyListLine[];
  orders: PurchaseOrderDraft[];
  apMemo: ApMemoEntry[];
  buyList: {
    lineCount: number;
    orderLineCount: number;
    supplierCount: number;
    heldCount: number;
    complete: boolean;
    total: number | null;
    totalLabel: string;
    knownTotal: number | null;
    knownTotalLabel: string;
    incompleteOrders: number;
  };
  apMemoTotal: number | null;
  apMemoTotalLabel: string;
  apMemoComplete: boolean;
}

export interface RestockPlanInput {
  tenantSlug: string;
  buyList?: Array<Record<string, unknown>>;
  buyListCsv?: string;
  vendorAccounts?: Record<string, string | { code?: string; label?: string }>;
  poNumbers?: Record<string, string>;
  expectedDate?: string | null;
  now?: Date;
}

function ownerNumberMap(input?: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [name, number] of Object.entries(input ?? {})) {
    const key = supplierKey(name);
    const value = String(number ?? "").trim().slice(0, 40);
    if (key && value) map.set(key, value);
  }
  return map;
}

function codeForOrder(order: PurchaseOrderDraft, lines: BuyListLine[], accounts: VendorAccountMap):
  { code: string | null; label: string | null; status: "unverified" | "needs_your_call" } {
  const mapped = accounts.get(order.supplierKey);
  const fromLines = [...new Set(lines.map(line => line.accountCode).filter((code): code is string => !!code))];
  if (mapped === "ambiguous") {
    return { code: null, label: null, status: "needs_your_call" };
  }
  if (mapped) {
    // Two different codes for one vendor is a question, never a silent pick.
    if (fromLines.some(code => code !== mapped.code)) return { code: null, label: null, status: "needs_your_call" };
    return { code: mapped.code, label: mapped.label, status: "unverified" };
  }
  if (fromLines.length === 1) return { code: fromLines[0], label: null, status: "unverified" };
  return { code: null, label: null, status: "needs_your_call" };
}

export function assembleRestockPlan(input: RestockPlanInput): RestockPlan {
  if (!TENANT_SLUG_PATTERN.test(input.tenantSlug)) throw new RestockInputError("invalid_tenant_slug");
  const rows = [
    ...(Array.isArray(input.buyList) ? input.buyList : []),
    ...(input.buyListCsv ? csvRecords(input.buyListCsv) : []),
  ];
  if (!rows.length) throw new RestockInputError("no_buy_list");
  const now = input.now ?? new Date();
  const preparedOn = cairoDate(now);
  const lines = rows.map((row, index) => readBuyListLine(row, index + 1));
  const held = lines.filter(line => line.supplier === null || line.item === null);
  const orderable = lines.filter(line => line.supplier !== null && line.item !== null);
  const groups = new Map<string, { supplier: string; lines: BuyListLine[] }>();
  for (const line of orderable) {
    const key = line.supplierKey as string;
    const group = groups.get(key) ?? { supplier: line.supplier as string, lines: [] };
    group.lines.push(line);
    groups.set(key, group);
  }
  const ownerNumbers = ownerNumberMap(input.poNumbers);
  const ownerExpectedDate = input.expectedDate ? parseIsoDate(input.expectedDate) : null;
  const orders = [...groups.values()]
    .sort((a, b) => a.supplier.localeCompare(b.supplier, "ar") || a.supplier.localeCompare(b.supplier))
    .map(group => buildOrder({
      tenantSlug: input.tenantSlug, supplier: group.supplier, lines: group.lines,
      issuedOn: preparedOn, ownerNumbers, ownerExpectedDate,
    }));
  const accounts = buildVendorAccountMap(input.vendorAccounts);
  const apMemo: ApMemoEntry[] = orders.map(order => {
    const orderLines = order.lines.map(line => line.seq);
    const sourceLines = orderable.filter(line => orderLines.includes(line.seq));
    const code = codeForOrder(order, sourceLines, accounts);
    return {
      vendor: order.supplier,
      poNumber: order.number,
      poNumberSource: order.numberSource,
      total: order.total,
      totalLabel: order.totalLabel,
      expectedDate: order.expectedDate,
      expectedDateLabel: order.expectedDateLabel,
      accountCode: code.code,
      accountLabel: code.code ? (code.label ? code.code + " · " + code.label : code.code) : NOT_AVAILABLE,
      codingStatus: code.status,
    };
  });
  const completeOrders = orders.filter(order => order.complete);
  const buyListComplete = orders.length > 0 && completeOrders.length === orders.length;
  const buyListTotal = buyListComplete ? fromMinor(sumMinor(completeOrders.map(order => toMinor(order.total as number)))) : null;
  const knownTotalMinor = sumMinor(completeOrders.map(order => toMinor(order.total as number)));
  const knownTotal = completeOrders.length ? fromMinor(knownTotalMinor) : null;
  const memoComplete = apMemo.length > 0 && apMemo.every(entry => entry.total !== null);
  const apMemoTotal = memoComplete
    ? fromMinor(sumMinor(apMemo.map(entry => toMinor(entry.total as number)))) : null;
  return {
    preparedOn, lines, held, orders, apMemo,
    buyList: {
      lineCount: lines.length,
      orderLineCount: orderable.length,
      supplierCount: orders.length,
      heldCount: held.length,
      complete: buyListComplete,
      total: buyListTotal,
      totalLabel: formatEgp(buyListTotal),
      knownTotal,
      knownTotalLabel: formatEgp(knownTotal),
      incompleteOrders: orders.length - completeOrders.length,
    },
    apMemoTotal,
    apMemoTotalLabel: formatEgp(apMemoTotal),
    apMemoComplete: memoComplete,
  };
}

// ---------------------------------------------------------------------------
// Rendering (documents in MSA; the spoken summary in Egyptian Arabic)
// ---------------------------------------------------------------------------
function cell(value: string | number | null | undefined): string {
  return String(value ?? NOT_AVAILABLE).replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
}

export function renderBuyList(plan: RestockPlan): string {
  const out: string[] = [];
  out.push("# قائمة الشراء للمراجعة", "");
  out.push("تاريخ الإعداد: " + plan.preparedOn + " (" + TIME_ZONE + ")", "");
  out.push("| # | المورد | الصنف | الكود | الكمية | سعر الوحدة المتوقع | إجمالي البند | النفاد المتوقع | الحالة |");
  out.push("|---|---|---|---|---|---|---|---|---|");
  for (const line of plan.lines) {
    const amount = line.quantity !== null && line.unitCost !== null && line.priced
      ? formatEgp(fromMinor(toMinor(line.quantity * line.unitCost))) : NOT_AVAILABLE;
    out.push("| " + [
      line.seq, cell(line.supplier), cell(line.item), cell(line.sku),
      formatQuantity(line.quantity), line.priced ? formatEgp(line.unitCost) : NOT_AVAILABLE,
      amount, line.stockoutDate ?? NOT_AVAILABLE,
      line.supplier === null || line.item === null ? "موقوف" : line.notes.length ? "ناقص" : "جاهز",
    ].join(" | ") + " |");
  }
  out.push("");
  out.push("إجمالي قائمة الشراء: " + plan.buyList.totalLabel +
    (plan.buyList.total === null && plan.buyList.knownTotal !== null
      ? " (المعروف من أوامر الشراء المكتملة: " + plan.buyList.knownTotalLabel + ")" : ""));
  out.push("عدد البنود: " + plan.buyList.lineCount + " · الموردين: " + plan.buyList.supplierCount +
    " · أوامر شراء غير مكتملة: " + plan.buyList.incompleteOrders);
  if (plan.held.length) {
    out.push("", "## بنود موقوفة (لا تدخل أي أمر شراء)");
    for (const line of plan.held) {
      out.push("- بند " + line.seq + " · " + (line.item ?? line.sku ?? NOT_AVAILABLE) + ": " + line.notes.join("؛ "));
    }
  }
  out.push("", "هذه القائمة للمراجعة فقط. اعتمادها لا يرسل أمر شراء ولا يسجل أي قيد في الدفتر.");
  return out.join("\n");
}

export function renderPurchaseOrder(order: PurchaseOrderDraft): string {
  const out: string[] = [];
  out.push("# أمر شراء " + (order.numberSource === "draft" ? "(مسودة) " : "") + order.number, "");
  out.push("المورد: " + order.supplier);
  out.push("تاريخ الإصدار: " + order.issuedOn + " (" + TIME_ZONE + ")");
  out.push("تاريخ الاستلام المتوقع: " + order.expectedDateLabel, "");
  out.push("| # | الصنف | كود الصنف | الكمية | الوحدة | سعر الوحدة المتوقع (EGP) | الإجمالي (EGP) |");
  out.push("|---|---|---|---|---|---|---|");
  for (const line of order.lines) {
    out.push("| " + [
      line.seq, cell(line.item), cell(line.sku), line.quantityLabel, cell(line.unit),
      line.unitCost !== null ? formatEgp(line.unitCost).replace(/^EGP\s/u, "") : NOT_AVAILABLE,
      line.amount !== null ? formatEgp(line.amount).replace(/^EGP\s/u, "") : NOT_AVAILABLE,
    ].join(" | ") + " |");
  }
  out.push("");
  out.push("الإجمالي: " + order.totalLabel);
  if (order.total === null && order.knownTotal !== null) {
    out.push("المعروف من البنود المكتملة: " + order.knownTotalLabel + " (وليس إجمالي أمر الشراء)");
  }
  if (order.incompleteReasons.length) {
    out.push("", "## ما ينقص قبل اكتمال الإجمالي");
    for (const reason of order.incompleteReasons) out.push("- " + reason);
  }
  out.push("");
  out.push("سعر الوحدة المتوقع من آخر سعر معروف، وقد يسعّر المورد مختلفًا.");
  out.push("هذا أمر شراء مسودة للمراجعة؛ لم يُرسل إلى المورد ولم يُسجل في أي دفتر.");
  return out.join("\n");
}

export function renderApMemo(plan: RestockPlan): string {
  const out: string[] = [];
  out.push("# مذكرة قيد موردين للمراجعة", "");
  out.push("تاريخ الإعداد: " + plan.preparedOn + " (" + TIME_ZONE + ")");
  out.push("الغرض: مطابقة فاتورة المورد الواردة مع أمر الشراء المعتمد.");
  out.push("العملة: " + CURRENCY + " · المبالغ المفقودة «" + NOT_AVAILABLE + "» ولا تُقدَّر.", "");
  if (!plan.apMemo.length) {
    out.push("لا توجد أوامر شراء جاهزة لمذكرة القيد.");
  } else {
    out.push("| المورد | أمر الشراء | الإجمالي | تاريخ الاستلام المتوقع | الحساب |");
    out.push("|---|---|---|---|---|");
    for (const entry of plan.apMemo) {
      out.push("| " + [
        cell(entry.vendor), cell(entry.poNumber) + (entry.poNumberSource === "draft" ? " (مسودة)" : ""),
        entry.totalLabel, entry.expectedDateLabel, cell(entry.accountLabel),
      ].join(" | ") + " |");
    }
    out.push("");
    out.push("إجمالي المذكرة: " + plan.apMemoTotalLabel +
      (plan.apMemoTotal === null && plan.orders.some(order => order.total !== null)
        ? " (المعروف: " + formatEgp(fromMinor(sumMinor(plan.orders
          .filter(order => order.total !== null).map(order => toMinor(order.total as number))))) + ")" : ""));
    const needsCall = plan.apMemo.filter(entry => entry.codingStatus === "needs_your_call").length;
    const unverified = plan.apMemo.filter(entry => entry.codingStatus === "unverified").length;
    out.push("الحسابات: " + unverified + " من سجل الموردين (غير مؤكدة حتى تراجعها) · " + needsCall + " تحتاج اختيارك");
  }
  out.push("");
  out.push("هذه المذكرة للمراجعة فقط: لم يتم تسجيل أي قيد في الدفتر ولم يُدفع أي مبلغ.");
  out.push("الدفع من حساب المنشأة البنكي أو إنستاباي، والقيد في الدفتر بعد اعتمادك.");
  return out.join("\n");
}

export function restockSummaryEgyptianAr(plan: RestockPlan): string {
  const parts: string[] = [];
  if (plan.orders.length) {
    parts.push("جهزت " + plan.orders.length + " أمر شراء مسودة لـ " + plan.buyList.supplierCount + " مورد من قائمة الشراء.");
    if (plan.buyList.total !== null) {
      parts.push("الإجمالي " + formatEgp(plan.buyList.total) + ".");
    } else {
      parts.push("الإجمالي " + NOT_AVAILABLE + " لأن " + plan.buyList.incompleteOrders + " أمر شراء فيه سعر أو كمية ناقصة" +
        (plan.buyList.knownTotal !== null ? "؛ المعروف " + formatEgp(plan.buyList.knownTotal) : "") + ".");
    }
  } else {
    parts.push("مفيش بند قابل للشراء في القائمة دي.");
  }
  if (plan.held.length) {
    parts.push("فيه " + plan.held.length + " بند موقوف: " +
      plan.held.slice(0, 3).map(line => (line.item ?? line.sku ?? "بند") + " (" + (line.notes[0] ?? NOT_AVAILABLE) + ")").join("، ") + ".");
  }
  parts.push("مفيش أمر شراء اتبعت ومفيش قيد اتكتب في الدفتر: أمر الشراء لكل مورد ومذكرة القيد كل واحدة محتاجة اعتماد لوحده.");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Persistence: document index + one review task per gate. No send, no ledger.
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

export interface RestockDocumentRow {
  id: string;
  kind: string;
  title: string;
  reference: string | null;
  created_at: number;
}

/** Tenant-scoped read of this skill's index rows in `business_documents`. */
export async function readRestockDocuments(env: RestockEnv, tenantSlug: string, limit = 100): Promise<RestockDocumentRow[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return [];
  const capped = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  try {
    const rows = await env.DB.prepare(
      "SELECT id,kind,title,reference,created_at FROM business_documents WHERE tenant_slug=? AND reference LIKE 'restock:%' ORDER BY created_at DESC,id LIMIT ?",
    ).bind(tenantSlug, capped).all<RestockDocumentRow>();
    return rows.results;
  } catch {
    // Migration 025 may not be applied: the index is then simply unavailable.
    return [];
  }
}

export interface RestockTaskRow {
  id: string;
  role: string;
  state: string;
  result: string | null;
}

/** Tenant-scoped re-read of one gate task (the staged rows live in its result). */
export async function readRestockTask(env: RestockEnv, tenantSlug: string, taskId: string): Promise<RestockTaskRow | null> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug) || !/^[a-zA-Z0-9_-]{1,128}$/u.test(taskId)) return null;
  try {
    return await env.DB.prepare("SELECT id,role,state,result FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(taskId, tenantSlug).first<RestockTaskRow>();
  } catch {
    return null;
  }
}

async function insertReviewTask(env: RestockEnv, tenantSlug: string, id: string, role: string, brief: string, result: string): Promise<boolean> {
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(id, tenantSlug, role, brief, result, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(id, tenantSlug).first<{ state: string }>();
    return task?.state === "review";
  } catch {
    return false;
  }
}

export interface StageRestockInput {
  buyList?: Array<Record<string, unknown>>;
  buyListCsv?: string;
  vendorAccounts?: Record<string, string | { code?: string; label?: string }>;
  poNumbers?: Record<string, string>;
  expectedDate?: string | null;
  idempotencyKey?: string;
  now?: Date;
}

export interface StagedRestock {
  ok: boolean;
  detail: string;
  /** Always false: there is no PO-sending path in this skill. */
  sent: false;
  /** Always false: there is no ledger-write path in this skill. */
  ledgerWrite: false;
  /** Always false: there is no payment path in this skill. */
  payment: false;
  plan?: RestockPlan;
  buyListTaskId?: string | null;
  poTasks?: Array<{ supplier: string; poNumber: string; taskId: string }>;
  apMemoTaskId?: string | null;
  documentIds?: { po: Array<{ supplier: string; documentId: string }>; apMemo: string | null };
  verified?: boolean;
}

export async function stageRestock(env: RestockEnv, tenantSlug: string, input: StageRestockInput): Promise<StagedRestock> {
  const fail = (detail: string): StagedRestock =>
    ({ ok: false, detail, sent: false, ledgerWrite: false, payment: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  const now = input.now ?? new Date();
  let plan: RestockPlan;
  try {
    plan = assembleRestockPlan({
      tenantSlug, buyList: input.buyList, buyListCsv: input.buyListCsv,
      vendorAccounts: input.vendorAccounts, poNumbers: input.poNumbers,
      expectedDate: input.expectedDate, now,
    });
  } catch (error) {
    return fail(error instanceof RestockInputError ? error.message : "restock_plan_failed");
  }
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug, rows: input.buyList ?? [], csv: input.buyListCsv ?? null,
    vendors: input.vendorAccounts ?? {}, numbers: input.poNumbers ?? {}, expected: input.expectedDate ?? null,
  }));
  const idempotencyKey = input.idempotencyKey ?? "restock:" + fingerprint;

  // Gate 1: the buy list itself. It sends nothing and writes no ledger row.
  const buyListTaskId = "owner-" + await sha256Hex(JSON.stringify(["restock-buy-list-review-v1", tenantSlug, idempotencyKey]));
  const buyListBrief = ("مراجعة قائمة الشراء " + plan.preparedOn + ": " + plan.buyList.lineCount + " بند لـ " +
    plan.buyList.supplierCount + " مورد بإجمالي " + plan.buyList.totalLabel +
    ". الموافقة على القائمة ليست إرسالًا لأي أمر شراء وليست قيدًا في الدفتر.").slice(0, 1000);
  const queuedBuyList = await insertReviewTask(env, tenantSlug, buyListTaskId, GATE_ROLES["buy-list"], buyListBrief,
    renderBuyList(plan) + "\n\n---\nبوابة منفصلة: اعتماد قائمة الشراء لا يرسل أي أمر شراء ولا يسجل أي قيد في الدفتر.");

  // Gate 2: one PO review per supplier, each its own approval. Nothing is sent.
  const poTasks: Array<{ supplier: string; poNumber: string; taskId: string }> = [];
  const poDocumentIds: Array<{ supplier: string; documentId: string }> = [];
  for (const order of plan.orders) {
    const orderKey = idempotencyKey + "|po|" + order.supplierKey;
    const documentId = await derivedId("doc-", "restock-po-v1", tenantSlug, orderKey);
    const reference = ("restock:" + plan.preparedOn + ";po:" + documentId).slice(0, 256);
    const title = ("أمر شراء " + (order.numberSource === "draft" ? "مسودة " : "") + order.number + " — " + order.supplier).slice(0, 200);
    try {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)",
      ).bind(documentId, tenantSlug, "report", title, reference).run();
    } catch {
      return fail("document_store_unavailable");
    }
    const savedDocument = await env.DB.prepare(
      "SELECT id FROM business_documents WHERE id=? AND tenant_slug=?",
    ).bind(documentId, tenantSlug).first<{ id: string }>();
    if (!savedDocument) return fail("document_not_verified");
    const taskId = "owner-" + await sha256Hex(JSON.stringify(["restock-po-review-v1", tenantSlug, orderKey]));
    const brief = ("مراجعة أمر شراء مسودة " + order.number + " للمورد " + order.supplier + ": " + order.itemCount +
      " بند بإجمالي " + order.totalLabel + ". الموافقة ليست إرسالًا؛ الإرسال بعد اعتمادك.").slice(0, 1000);
    const queued = await insertReviewTask(env, tenantSlug, taskId, GATE_ROLES.po, brief,
      renderPurchaseOrder(order) + "\n\n---\nبوابة منفصلة: اعتماد أمر الشراء هذا لا يرسله إلى المورد. لا يوجد في ميزان مسار بريد يرسل أمر شراء.");
    if (queued) poTasks.push({ supplier: order.supplier, poNumber: order.number, taskId });
    poDocumentIds.push({ supplier: order.supplier, documentId });
  }

  // Gate 3: the coded AP memo. It is not a ledger entry and not a payment.
  let apMemoTaskId: string | null = null;
  let apMemoDocumentId: string | null = null;
  if (plan.orders.length) {
    apMemoDocumentId = await derivedId("doc-", "restock-ap-memo-v1", tenantSlug, idempotencyKey);
    const reference = ("restock:" + plan.preparedOn + ";ap:" + apMemoDocumentId).slice(0, 256);
    const title = ("مذكرة قيد موردين " + plan.preparedOn + " — " + plan.apMemo.length + " أمر شراء").slice(0, 200);
    try {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)",
      ).bind(apMemoDocumentId, tenantSlug, "report", title, reference).run();
    } catch {
      return fail("document_store_unavailable");
    }
    const savedMemo = await env.DB.prepare(
      "SELECT id FROM business_documents WHERE id=? AND tenant_slug=?",
    ).bind(apMemoDocumentId, tenantSlug).first<{ id: string }>();
    if (!savedMemo) return fail("document_not_verified");
    const taskId = "owner-" + await sha256Hex(JSON.stringify(["restock-ap-memo-review-v1", tenantSlug, idempotencyKey]));
    const brief = ("مراجعة مذكرة قيد موردين " + plan.preparedOn + ": " + plan.apMemo.length +
      " أمر شراء بإجمالي " + plan.apMemoTotalLabel + ". الموافقة ليست قيدًا في الدفتر وليست دفعًا.").slice(0, 1000);
    const queued = await insertReviewTask(env, tenantSlug, taskId, GATE_ROLES["ap-memo"], brief,
      renderApMemo(plan) + "\n\n---\nبوابة منفصلة: اعتماد المذكرة لا يسجل قيدًا في الدفتر ولا يدفع. الدفع من البنك أو إنستاباي.");
    if (queued) apMemoTaskId = taskId;
  }

  return {
    ok: true,
    detail: "تم تجهيز قائمة الشراء" +
      (queuedBuyList ? " ومهمة مراجعتها" : " (مهمة مراجعة القائمة لم تُدرج)") +
      " و" + poTasks.length + " أمر شراء مسودة" +
      (apMemoTaskId ? " ومذكرة قيد للمراجعة" : "") +
      ". لا يوجد إرسال ولا قيد في الدفتر.",
    sent: false,
    ledgerWrite: false,
    payment: false,
    plan,
    buyListTaskId: queuedBuyList ? buyListTaskId : null,
    poTasks,
    apMemoTaskId,
    documentIds: { po: poDocumentIds, apMemo: apMemoDocumentId },
    verified: true,
  };
}

// ---------------------------------------------------------------------------
// Gate decisions: one gate at a time, and never a send or a ledger write
// ---------------------------------------------------------------------------
export interface RestockDecisionInput {
  taskId: string;
  decision: "approve" | "reject";
}

export interface RestockDecisionReceipt {
  ok: boolean;
  gate: RestockGate | null;
  taskId: string;
  state: string | null;
  detail: string;
  /** Always false: no decision sends a PO. */
  sent: false;
  /** Always false: no decision writes a ledger row. */
  ledgerWrite: false;
  /** Always false: no decision pays. */
  payment: false;
  awaitingSeparateApproval: RestockGate[];
}

function gateForRole(role: string): RestockGate | null {
  for (const [gate, gateRole] of Object.entries(GATE_ROLES)) {
    if (gateRole === role) return gate as RestockGate;
  }
  return null;
}

/**
 * Records the owner's decision on ONE gate. It changes that task's state and
 * nothing else: no PO is sent, no document is created, no ledger row is
 * written, no payment is made. The portal's approve/reject action
 * (`companyApi`) is the same transition; this is the chat path for "اعتمد".
 */
export async function decideRestockGate(env: RestockEnv, tenantSlug: string, input: RestockDecisionInput): Promise<RestockDecisionReceipt> {
  const base: RestockDecisionReceipt = {
    ok: false, gate: null, taskId: String(input?.taskId ?? ""), state: null,
    detail: "", sent: false, ledgerWrite: false, payment: false,
    awaitingSeparateApproval: [],
  };
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return { ...base, detail: "invalid_tenant_slug" };
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(base.taskId)) return { ...base, detail: "invalid_task_id" };
  if (input?.decision !== "approve" && input?.decision !== "reject") return { ...base, detail: "invalid_decision" };
  let current: { id: string; role: string; state: string } | null;
  try {
    current = await env.DB.prepare("SELECT id,role,state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(base.taskId, tenantSlug).first<{ id: string; role: string; state: string }>();
  } catch {
    return { ...base, detail: "task_store_unavailable" };
  }
  if (!current) return { ...base, detail: "task_not_found_for_tenant" };
  const gate = gateForRole(current.role);
  if (!gate) return { ...base, gate: null, state: current.state, detail: "not_a_restock_gate" };
  if (current.state !== "review") return { ...base, gate, state: current.state, detail: "gate_is_not_open" };
  const nextState = input.decision === "approve" ? "approved" : "rejected";
  try {
    await env.DB.prepare("UPDATE company_tasks SET state=?,touched=unixepoch() WHERE id=? AND tenant_slug=? AND state='review'")
      .bind(nextState, base.taskId, tenantSlug).run();
  } catch {
    return { ...base, gate, detail: "task_store_unavailable" };
  }
  const saved = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
    .bind(base.taskId, tenantSlug).first<{ state: string }>();
  if (!saved || saved.state !== nextState) return { ...base, gate, state: saved?.state ?? null, detail: "decision_not_verified" };
  const otherGates: RestockGate[] = (Object.keys(GATE_ROLES) as RestockGate[]).filter(other => other !== gate);
  const awaitingSeparateApproval: RestockGate[] = [];
  for (const other of otherGates) {
    try {
      const row = await env.DB.prepare("SELECT 1 FROM company_tasks WHERE tenant_slug=? AND role=? AND state='review' LIMIT 1")
        .bind(tenantSlug, GATE_ROLES[other]).first();
      if (row) awaitingSeparateApproval.push(other);
    } catch {
      // A read that fails only hides the hint; the decision itself is verified.
    }
  }
  const detail = gate === "buy-list"
    ? "تم تسجيل قرارك على قائمة الشراء فقط. لم يُرسل أي أمر شراء ولم يُكتب أي قيد في الدفتر؛ أوامر الشراء ومذكرة القيد لكل واحدة اعتماد منفصل."
    : gate === "po"
      ? "تم تسجيل قرارك على أمر الشراء. لم يُرسل إلى المورد: الإرسال ينفذه المالك بعد هذا الاعتماد."
      : "تم تسجيل قرارك على مذكرة القيد. لم يُكتب أي قيد في الدفتر ولم يُدفع أي مبلغ.";
  return { ...base, ok: true, gate, state: nextState, detail, awaitingSeparateApproval };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const restockLabel: readonly [string, string] = [
  "إعادة التموين وأوامر الشراء",
  "تجمّع قائمة الشراء المعتمدة حسب المورد، تجهز أمر شراء مسودة لكل مورد ومذكرة قيد للمراجعة، وتوقف البند الناقص بدل ما تخترع سعر أو كمية. لا ترسل أي أمر شراء ولا تكتب في الدفتر.",
];

function briefInput(brief: string): Record<string, unknown> | null {
  const text = String(brief ?? "").trim();
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return { buyList: parsed as Array<Record<string, unknown>> };
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {
    // Not JSON: a buy-list CSV is the normal voice/WhatsApp input.
  }
  const first = text.split(/\r?\n/u)[0] ?? "";
  if (/[,;\t]/u.test(first) && /(?:supplier|vendor|item|qty|quantity|cost|price|مورد|صنف|كمية|سعر|تكلفة)/iu.test(first)) {
    return { buyListCsv: text };
  }
  return null;
}

/**
 * `brief` is the JSON the owner chat prepares:
 * `{ buyList?: [...], buyListCsv?, vendorAccounts?, poNumbers?, expectedDate?, idempotencyKey? }`.
 * A raw buy-list CSV is accepted too. Anything else is answered with what is
 * missing, never with invented figures.
 */
export async function runRestock(env: RestockEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  const input = briefInput(brief);
  if (!input) {
    return "محتاج قائمة الشراء: ابعت CSV من مخطط المخزون أو تصدير نقاط البيع، أو JSON فيه {\"buyList\":[...]}. كل بند لازم يكون فيه المورد والصنف والكمية، وأنا مش هخترع سعر ولا كمية.";
  }
  const saved = await stageRestock(env, tenantSlug, {
    buyList: Array.isArray(input.buyList) ? input.buyList as Array<Record<string, unknown>> : undefined,
    buyListCsv: typeof input.buyListCsv === "string" ? input.buyListCsv : undefined,
    vendorAccounts: input.vendorAccounts && typeof input.vendorAccounts === "object"
      ? input.vendorAccounts as Record<string, string | { code?: string; label?: string }> : undefined,
    poNumbers: input.poNumbers && typeof input.poNumbers === "object"
      ? input.poNumbers as Record<string, string> : undefined,
    expectedDate: typeof input.expectedDate === "string" ? input.expectedDate : undefined,
    idempotencyKey: typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined,
    now,
  });
  if (!saved.ok || !saved.plan) {
    return saved.detail === "no_buy_list"
      ? "مفيش بنود في قائمة الشراء اللي بعتها. ابعتها CSV أو JSON فيه مورد وصنف وكمية، والناقص يفضل «غير متاح»."
      : "مقدرتش أجهز أوامر الشراء: " + saved.detail;
  }
  return [
    restockSummaryEgyptianAr(saved.plan),
    "المستندات: " + (saved.documentIds?.po.length ?? 0) + " أمر شراء" +
      (saved.apMemoTaskId ? " · مذكرة القيد: " + saved.apMemoTaskId : "") +
      (saved.buyListTaskId ? " · قائمة الشراء: " + saved.buyListTaskId : ""),
    "راجع كل واحدة لوحدها في البوابة. ميزان ما بيبعتش أوامر شراء وما بيكتبش في الدفتر.",
  ].join("\n");
}
