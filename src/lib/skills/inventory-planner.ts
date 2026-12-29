// ============================================================================
// Inventory planner - sales history and a stock count to a buy list
// ============================================================================
// Destination: src/lib/skills/inventory-planner.ts
//
// What it does, from the sales CSV and the stock count the owner actually has
// (a Daftra / POS export, or JSON rows) and nothing else:
//   1. reads sales (sku, date, units) and stock (sku, name, on_hand, unit_cost,
//      vendor, lead_time_days, on_order, pack size, MOQ, as_of) rows, mapping
//      the columns it recognizes and reporting the ones it does not;
//   2. computes the 7-day and 28-day velocity per item, and refuses to: an
//      item with under 28 days of history is "بيانات غير كافية", not a
//      confident rate;
//   3. projects days of cover and a stockout date from the higher rate
//      (pessimistic), sizes the reorder from the 28-day rate (sober), and
//      subtracts what is already inbound;
//   4. classifies the line: past the point of no return / order now / order
//      soon / fine / overstock, plus the slow movers, which are never reorder
//      candidates;
//   5. groups the reorder lines into ONE draft purchase order per supplier.
//
// It NEVER sends a PO and NEVER writes to an external system. There is no mail
// path here: `restock` takes an approved buy list to the PO and AP gates, and
// the owner sends the PO from their own mail. The only rows this skill writes
// are a `business_documents` index row, one `company_tasks` review row, and
// the owner-supplied vendor terms it remembers (migration-048, tenant-scoped).
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug from the caller's
//     session, never from the CSV, the brief or the model;
//   - no velocity, lead time, stockout date, quantity or amount is invented:
//     a missing value is null and renders "غير متاح";
//   - a stockout period is not zero demand: stock after the count is netted
//     out of the count, and a zero shelf is flagged, never read as no demand;
//   - zero-velocity items are slow movers, never reorder candidates, and have
//     no days of cover;
//   - seasonality is applied only when the owner supplied it, and is labelled
//     as the owner's estimate; otherwise it is "غير متاح";
//   - money is EGP with the ISO code, dates are Africa/Cairo, the plan
//     document is MSA, the spoken summary is Egyptian Arabic.
//
// It has no runtime imports on purpose: it runs unchanged in the Worker, in
// `node --test`, and in the skill's own test.

export const INVENTORY_SKILL_ID = "inventory-planner";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const STAGING_STATUS = "staged_for_review";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;

// The planning constants are the source skill's, unchanged.
export const MIN_HISTORY_DAYS = 28;
export const SHORT_WINDOW_DAYS = 7;
export const BASELINE_WINDOW_DAYS = 28;
export const TARGET_COVER_DAYS = 60;
export const SAFETY_COVER_DAYS = 45;
export const OVERSTOCK_COVER_DAYS = 120;
export const DEAD_STOCK_DAYS = 90;
export const MIN_SAFETY_BUFFER_DAYS = 7;
export const MAX_SAFETY_BUFFER_DAYS = 30;
const LIST_CAP = 30;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface InventoryStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface InventoryDb {
  prepare(sql: string): InventoryStatement;
}
export interface InventoryEnv {
  DB: InventoryDb;
}

export class InventoryPlannerInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryPlannerInputError";
  }
}

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new InventoryPlannerInputError("invalid_tenant_slug");
}

// ---------------------------------------------------------------------------
// Text, digits, numbers
// ---------------------------------------------------------------------------
const NON_ASCII_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/gu;

/** Arabic-Indic and extended Arabic-Indic digits to ASCII. */
export function normalizeDigitsText(value: string): string {
  return String(value ?? "").replace(NON_ASCII_DIGITS, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

/**
 * A number that could be a truncated or smudged read is never completed.
 * A lone comma is a thousands separator or the number is malformed; it is
 * never read as a decimal point ("1,84" is unreadable, not 1.84 and not 184).
 */
export function parseNumberText(input: string): number | null {
  let text = normalizeDigitsText(String(input ?? "")).trim();
  if (!text) return null;
  text = text.replace(/(?:EGP|L\.E\.?|LE|ج\.م|جنيه(?:\s+مصري)?)/giu, " ");
  text = text.replace(/[\s\u00A0\u202F]/gu, "").replace(/\u066C/gu, ",").replace(/\u066B/gu, ".");
  let negative = false;
  if (/^\(.*\)$/u.test(text)) { negative = true; text = text.slice(1, -1); }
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
  } else {
    normalized = text;
  }
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return negative ? -parsed : parsed;
}

const toMinor = (egp: number): number => Math.round(egp * 100);
const fromMinor = (minor: number): number => minor / 100;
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

export function formatDays(days: number | null | undefined): string {
  if (typeof days !== "number" || !Number.isFinite(days)) return NOT_AVAILABLE;
  const whole = Math.max(0, Math.floor(days));
  if (whole === 0) return "أقل من يوم";
  if (whole === 1) return "يوم واحد";
  if (whole === 2) return "يومين";
  if (whole <= 10) return whole + " أيام";
  return whole + " يوم";
}

function sumMinor(values: number[]): number | null {
  return values.length ? fromMinor(values.reduce((sum, value) => sum + toMinor(value), 0)) : null;
}

// ---------------------------------------------------------------------------
// Dates (Cairo wall clock, YYYY-MM-DD)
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

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso + "T00:00:00Z") + Math.trunc(days) * 86400000).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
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
// Column mapping (English and Arabic headers)
// ---------------------------------------------------------------------------
const normalizeKey = (key: string): string => key.trim().toLowerCase().replace(/[\s_.-]+/gu, "");

const SALES_ALIASES: Record<string, string[]> = {
  sku: ["sku", "code", "item", "item_code", "product_code", "كود", "كودالصنف", "الصنف", "كودالمنتج"],
  name: ["name", "item_name", "product", "product_name", "اسم", "اسمالصنف", "المنتج"],
  date: ["date", "day", "sale_date", "invoice_date", "التاريخ", "تاريخالبيع", "تاريخالفاتورة"],
  units: ["units", "units_sold", "qty", "quantity", "sold", "quantity_sold", "الكمية", "كميةالمبيعات", "المبيعات", "عددالوحدات"],
};

const STOCK_ALIASES: Record<string, string[]> = {
  sku: ["sku", "code", "item", "item_code", "product_code", "كود", "كودالصنف", "الصنف", "كودالمنتج"],
  name: ["name", "item_name", "product", "product_name", "اسم", "اسمالصنف", "المنتج"],
  onHand: ["on_hand", "stock", "qty_on_hand", "quantity_on_hand", "available", "balance", "المخزون", "الرصيد", "الكميةالمتاحة", "الكميةالموجودة"],
  unitCost: ["unit_cost", "cost", "cost_price", "purchase_price", "average_cost", "التكلفة", "سعرالتكلفة", "متوسطالتكلفة"],
  unitPrice: ["unit_price", "price", "selling_price", "sale_price", "سعرالبيع", "السعر"],
  vendor: ["vendor", "supplier", "supplier_name", "المورد", "اسم المورد", "اسمالالمورد"],
  leadTime: ["lead_time_days", "lead_time", "lead", "delivery_days", "مدةالتوريد", "مهلةالتوريد", "مدةالتحضير"],
  onOrder: ["on_order", "inbound", "incoming", "units_on_order", "qty_on_order", "فيالطريق", "الكميةفيالطريق", "تحتالطلب"],
  packSize: ["pack_size", "pack", "case_size", "units_per_case", "حجمالعبوة", "التعبئة", "عددفيالكرتونة"],
  moqUnits: ["moq", "moq_units", "min_order_qty", "minimum_order", "الحدالأدنىللطلب", "أقلطلب"],
  moqAmount: ["moq_amount", "min_order_amount", "minimum_amount", "الحدالأدنىللقيمة", "أقلقيمةللطلب"],
  asOf: ["as_of", "count_date", "snapshot_date", "stock_date", "تاريخالجرد", "تاريخالرصيد"],
  category: ["category", "group", "family", "الفئة", "القسم", "المجموعة"],
};

function aliasIndex(aliases: Record<string, string[]>): Map<string, string> {
  return new Map(Object.entries(aliases).flatMap(([field, names]) => names.map(name => [normalizeKey(name), field] as [string, string])));
}
const SALES_INDEX = aliasIndex(SALES_ALIASES);
const STOCK_INDEX = aliasIndex(STOCK_ALIASES);

function collectValues(row: Record<string, unknown>, index: Map<string, string>, field: string): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    if (index.get(normalizeKey(key)) !== field) continue;
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) values.push(text);
  }
  return values;
}

/** Header names this module understood, and the ones it ignored, so the owner can catch a wrong guess. */
export function columnMapping(headers: string[], kind: "sales" | "stock"): { mapped: Record<string, string[]>; unmapped: string[] } {
  const index = kind === "sales" ? SALES_INDEX : STOCK_INDEX;
  const mapped: Record<string, string[]> = {};
  const unmapped: string[] = [];
  for (const header of headers) {
    if (!header.trim()) continue;
    const field = index.get(normalizeKey(header));
    if (!field) { unmapped.push(header); continue; }
    (mapped[field] ??= []).push(header);
  }
  return { mapped, unmapped };
}

function headerNames(csv: string | undefined, rows: Array<Record<string, unknown>> | undefined): string[] {
  const names = new Set<string>();
  for (const row of rows ?? []) for (const key of Object.keys(row ?? {})) names.add(key);
  const first = String(csv ?? "").replace(/^\uFEFF/u, "").split(/\r?\n/u).find(line => line.trim()) ?? "";
  if (first) {
    const delimiter = first.includes("\t") ? "\t" : first.includes(";") ? ";" : ",";
    for (const header of splitCsvLine(first, delimiter)) names.add(header.trim());
  }
  return [...names];
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------
export interface DataIssue { source: "sales" | "stock"; line: number; message: string; }

export interface SalesRow { sku: string; date: string; units: number; line: number; }

export interface StockRow {
  sku: string;
  name: string | null;
  category: string | null;
  onHand: number | null;
  unitCost: number | null;
  unitPrice: number | null;
  vendor: string | null;
  leadTimeDays: number | null;
  onOrder: number | null;
  packSize: number | null;
  moqUnits: number | null;
  moqAmountEgp: number | null;
  asOf: string | null;
  line: number;
  issues: string[];
}

function firstValue(row: Record<string, unknown>, index: Map<string, string>, field: string): string | null {
  return collectValues(row, index, field)[0] ?? null;
}

function positiveInteger(value: string | null): number | null {
  if (value === null) return null;
  const parsed = parseNumberText(value);
  return parsed !== null && parsed > 0 && Number.isInteger(parsed) ? parsed : null;
}

function nonNegative(value: string | null): number | null {
  if (value === null) return null;
  const parsed = parseNumberText(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function nonNegativeInteger(value: string | null): number | null {
  const parsed = nonNegative(value);
  return parsed !== null && Number.isInteger(parsed) ? parsed : null;
}

function readSalesRow(row: Record<string, unknown>, line: number): SalesRow | DataIssue {
  const sku = firstValue(row, SALES_INDEX, "sku");
  if (!sku) return { source: "sales", line, message: "سطر بدون كود صنف؛ اتجاهل." };
  const date = parseDateText(firstValue(row, SALES_INDEX, "date"));
  const unitsRaw = firstValue(row, SALES_INDEX, "units");
  const units = unitsRaw === null ? null : parseNumberText(unitsRaw);
  if (!date) return { source: "sales", line, message: "الصنف " + sku + ": التاريخ غير مقروء؛ اتجاهل السطر." };
  if (units === null) return { source: "sales", line, message: "الصنف " + sku + ": الكمية غير مقروءة؛ اتجاهل السطر." };
  return { sku, date, units, line };
}

function readStockRow(row: Record<string, unknown>, line: number): StockRow | DataIssue {
  const sku = firstValue(row, STOCK_INDEX, "sku");
  if (!sku) return { source: "stock", line, message: "سطر جرد بدون كود صنف؛ اتجاهل." };
  const issues: string[] = [];
  const onHandRaw = firstValue(row, STOCK_INDEX, "onHand");
  const onHand = onHandRaw === null ? null : parseNumberText(onHandRaw);
  if (onHandRaw !== null && onHand === null) issues.push("الرصيد غير مقروء");
  const unitCostRaw = firstValue(row, STOCK_INDEX, "unitCost");
  const unitCost = unitCostRaw === null ? null : parseNumberText(unitCostRaw);
  if (unitCostRaw !== null && unitCost === null) issues.push("سعر التكلفة غير مقروء");
  const onOrderRaw = firstValue(row, STOCK_INDEX, "onOrder");
  const onOrder = onOrderRaw === null ? null : nonNegative(onOrderRaw);
  if (onOrderRaw !== null && onOrder === null) issues.push("الكمية في الطريق غير مقروءة");
  const leadRaw = firstValue(row, STOCK_INDEX, "leadTime");
  const leadTimeDays = leadRaw === null ? null : nonNegativeInteger(leadRaw);
  if (leadRaw !== null && leadTimeDays === null) issues.push("مهلة التوريد غير مقروءة");
  return {
    sku,
    name: firstValue(row, STOCK_INDEX, "name"),
    category: firstValue(row, STOCK_INDEX, "category"),
    onHand,
    unitCost,
    unitPrice: (() => { const raw = firstValue(row, STOCK_INDEX, "unitPrice"); return raw === null ? null : parseNumberText(raw); })(),
    vendor: firstValue(row, STOCK_INDEX, "vendor"),
    leadTimeDays,
    onOrder,
    packSize: positiveInteger(firstValue(row, STOCK_INDEX, "packSize")),
    moqUnits: positiveInteger(firstValue(row, STOCK_INDEX, "moqUnits")),
    moqAmountEgp: (() => { const raw = firstValue(row, STOCK_INDEX, "moqAmount"); return raw === null ? null : nonNegative(raw); })(),
    asOf: parseDateText(firstValue(row, STOCK_INDEX, "asOf")),
    line,
    issues,
  };
}

function parseSales(input: { sales?: Array<Record<string, unknown>>; salesCsv?: string }): { rows: SalesRow[]; issues: DataIssue[] } {
  const raw: Array<[Record<string, unknown>, number]> = [];
  if (Array.isArray(input.sales)) input.sales.forEach((row, index) => raw.push([row ?? {}, index + 2]));
  if (typeof input.salesCsv === "string" && input.salesCsv.trim()) parseCsv(input.salesCsv).forEach((row, index) => raw.push([row, index + 2]));
  const rows: SalesRow[] = [];
  const issues: DataIssue[] = [];
  for (const [row, line] of raw) {
    const read = readSalesRow(row, line);
    if ("message" in read) issues.push(read);
    else rows.push(read);
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.sku.localeCompare(b.sku) || a.line - b.line);
  return { rows, issues };
}

function parseStock(input: { stock?: Array<Record<string, unknown>>; stockCsv?: string }): { rows: StockRow[]; issues: DataIssue[] } {
  const raw: Array<[Record<string, unknown>, number]> = [];
  if (Array.isArray(input.stock)) input.stock.forEach((row, index) => raw.push([row ?? {}, index + 2]));
  if (typeof input.stockCsv === "string" && input.stockCsv.trim()) parseCsv(input.stockCsv).forEach((row, index) => raw.push([row, index + 2]));
  const rows: StockRow[] = [];
  const issues: DataIssue[] = [];
  for (const [row, line] of raw) {
    const read = readStockRow(row, line);
    if ("message" in read) { issues.push(read); continue; }
    rows.push(read);
    for (const issue of read.issues) issues.push({ source: "stock", line, message: "الصنف " + read.sku + ": " + issue + "؛ «غير متاح»." });
  }
  return { rows, issues };
}

// ---------------------------------------------------------------------------
// Vendor identity (matching and remembering terms; a proposal, never a merge)
// ---------------------------------------------------------------------------
export function vendorKey(name: string | null | undefined): string {
  if (!name) return "";
  let text = String(name).normalize("NFKD").replace(/[\u0300-\u036f]/gu, "");
  text = text.replace(/[\u064B-\u065F\u0670\u0640]/gu, "").toLowerCase();
  text = text.replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/gu, " ").trim();
  text = text.replace(/\b(?:co|company|llc|ltd|limited|inc|incorporated|corp|sae)\b/gu, " ");
  text = text.replace(/\b(?:ش\s*م\s*م|ذ\s*م\s*م)\b/gu, " ");
  return text.replace(/\s+/gu, " ").trim();
}

// ---------------------------------------------------------------------------
// Remembered vendor terms (migration-048: tenant-scoped, never global)
// ---------------------------------------------------------------------------
export interface VendorTerm {
  vendor: string;
  leadTimeDays: number | null;
  packSize: number | null;
  moqUnits: number | null;
  moqAmountEgp: number | null;
}
export interface VendorTermRecord extends VendorTerm { updated_at: number; }

export async function readVendorTerms(env: InventoryEnv, tenantSlug: string): Promise<{ available: boolean; terms: VendorTermRecord[] }> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return { available: false, terms: [] };
  try {
    const rows = await env.DB.prepare(
      `SELECT vendor_name,lead_time_days,pack_size,moq_units,moq_amount_egp,updated_at
       FROM inventory_vendor_terms WHERE tenant_slug=? ORDER BY updated_at DESC,vendor_key LIMIT 200`,
    ).bind(tenantSlug).all<{ vendor_name: string; lead_time_days: number | null; pack_size: number | null; moq_units: number | null; moq_amount_egp: number | null; updated_at: number }>();
    return {
      available: true,
      terms: rows.results.map(row => ({
        vendor: row.vendor_name,
        leadTimeDays: row.lead_time_days,
        packSize: row.pack_size,
        moqUnits: row.moq_units,
        moqAmountEgp: row.moq_amount_egp,
        updated_at: row.updated_at,
      })),
    };
  } catch {
    // Migration 048 may not be applied: the planner then simply works from
    // the CSV and asks again, it never fails.
    return { available: false, terms: [] };
  }
}

export async function saveVendorTerms(env: InventoryEnv, tenantSlug: string, terms: VendorTerm[]): Promise<{ available: boolean; saved: number }> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug) || !Array.isArray(terms) || !terms.length) return { available: true, saved: 0 };
  let saved = 0;
  try {
    for (const term of terms) {
      const key = vendorKey(term.vendor);
      if (!key) continue;
      const lead = term.leadTimeDays !== null && Number.isInteger(term.leadTimeDays) && term.leadTimeDays >= 0 ? term.leadTimeDays : null;
      const pack = term.packSize !== null && Number.isInteger(term.packSize) && term.packSize > 0 ? term.packSize : null;
      const moqUnits = term.moqUnits !== null && Number.isInteger(term.moqUnits) && term.moqUnits > 0 ? term.moqUnits : null;
      const moqAmount = term.moqAmountEgp !== null && Number.isFinite(term.moqAmountEgp) && term.moqAmountEgp >= 0 ? term.moqAmountEgp : null;
      if (lead === null && pack === null && moqUnits === null && moqAmount === null) continue;
      await env.DB.prepare(
        `INSERT INTO inventory_vendor_terms (tenant_slug,vendor_key,vendor_name,lead_time_days,pack_size,moq_units,moq_amount_egp,updated_at)
         VALUES (?,?,?,?,?,?,?,unixepoch())
         ON CONFLICT(tenant_slug,vendor_key) DO UPDATE SET
           vendor_name=excluded.vendor_name,
           lead_time_days=COALESCE(excluded.lead_time_days,inventory_vendor_terms.lead_time_days),
           pack_size=COALESCE(excluded.pack_size,inventory_vendor_terms.pack_size),
           moq_units=COALESCE(excluded.moq_units,inventory_vendor_terms.moq_units),
           moq_amount_egp=COALESCE(excluded.moq_amount_egp,inventory_vendor_terms.moq_amount_egp),
           updated_at=unixepoch()`,
      ).bind(tenantSlug, key, term.vendor.slice(0, 120), lead, pack, moqUnits, moqAmount).run();
      // Verified by a tenant-scoped re-read, not by the statement's return.
      const savedRow = await env.DB.prepare("SELECT vendor_key FROM inventory_vendor_terms WHERE tenant_slug=? AND vendor_key=?")
        .bind(tenantSlug, key).first<{ vendor_key: string }>();
      if (savedRow) saved++;
    }
    return { available: true, saved };
  } catch {
    return { available: false, saved };
  }
}

/** Field-level merge: what the owner says now wins over what was remembered. */
function combineTerms(primary: VendorTerm[], remembered: VendorTerm[]): VendorTerm[] {
  const map = new Map<string, VendorTerm>();
  for (const term of [...remembered, ...primary]) {
    const key = vendorKey(term.vendor);
    if (!key) continue;
    const existing = map.get(key);
    map.set(key, existing ? {
      vendor: term.vendor || existing.vendor,
      leadTimeDays: term.leadTimeDays ?? existing.leadTimeDays,
      packSize: term.packSize ?? existing.packSize,
      moqUnits: term.moqUnits ?? existing.moqUnits,
      moqAmountEgp: term.moqAmountEgp ?? existing.moqAmountEgp,
    } : term);
  }
  return [...map.values()];
}

function mergeVendorTerms(rows: StockRow[], terms: VendorTerm[]): StockRow[] {
  if (!terms.length) return rows;
  const byKey = new Map<string, VendorTerm>();
  for (const term of terms) {
    const key = vendorKey(term.vendor);
    if (key && !byKey.has(key)) byKey.set(key, term);
  }
  return rows.map(row => {
    if (!row.vendor) return row;
    const term = byKey.get(vendorKey(row.vendor));
    if (!term) return row;
    return {
      ...row,
      leadTimeDays: row.leadTimeDays ?? term.leadTimeDays,
      packSize: row.packSize ?? term.packSize,
      moqUnits: row.moqUnits ?? term.moqUnits,
      moqAmountEgp: row.moqAmountEgp ?? term.moqAmountEgp,
    };
  });
}

// ---------------------------------------------------------------------------
// Seasonality: the owner's estimate only, never computed here
// ---------------------------------------------------------------------------
export interface SeasonEntry {
  sku?: string | null;
  category?: string | null;
  vendor?: string | null;
  factor: number;
  starts?: string | null;
  ends?: string | null;
}

function readSeasonality(input: unknown): { entries: SeasonEntry[]; issues: string[] } {
  if (input === null || input === undefined) return { entries: [], issues: [] };
  const list = Array.isArray(input) ? input : typeof input === "object" ? Object.entries(input as Record<string, unknown>).map(([key, value]) => ({ sku: key, factor: value })) : [];
  const entries: SeasonEntry[] = [];
  const issues: string[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") { issues.push("مدخل موسمية غير مقروء؛ تجاهلته."); continue; }
    const row = raw as Record<string, unknown>;
    const factor = typeof row.factor === "number" ? row.factor : parseNumberText(String(row.factor ?? ""));
    if (factor === null || !Number.isFinite(factor) || factor <= 0) {
      issues.push("موسمية " + String(row.sku ?? row.category ?? "") + ": النسبة غير مقروءة؛ تجاهلتها ولم أفترض 1.");
      continue;
    }
    entries.push({
      sku: row.sku === undefined || row.sku === null ? null : String(row.sku),
      category: row.category === undefined || row.category === null ? null : String(row.category),
      vendor: row.vendor === undefined || row.vendor === null ? null : String(row.vendor),
      factor,
      starts: parseDateText(row.starts ?? row.start ?? null),
      ends: parseDateText(row.ends ?? row.end ?? null),
    });
  }
  return { entries, issues };
}

function findSeason(entries: SeasonEntry[], line: { sku: string; category: string | null; vendor: string | null }): SeasonEntry | null {
  const sku = line.sku.toLowerCase();
  const category = line.category?.trim().toLowerCase() ?? null;
  const vendor = vendorKey(line.vendor);
  return entries.find(entry => entry.sku && entry.sku.toLowerCase() === sku)
    ?? entries.find(entry => entry.category && category && entry.category.trim().toLowerCase() === category)
    ?? entries.find(entry => entry.vendor && vendor && vendorKey(entry.vendor) === vendor)
    ?? null;
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------
export type Urgency = "past" | "now" | "soon" | "fine" | "overstock" | "slow" | "insufficient" | "unknown_lead" | "no_stock";

export const URGENCY_LABELS: Record<Urgency, string> = {
  past: "فات وقت الطلب",
  now: "اطلب دلوقتي",
  soon: "اطلب في الدورة الجاية",
  fine: "تمام",
  overstock: "مخزون زيادة",
  slow: "مش بيتحرك",
  insufficient: "بيانات غير كافية",
  unknown_lead: "مهلة التوريد غير متاحة",
  no_stock: "الرصيد غير متاح",
};

export interface PlanLine {
  sku: string;
  name: string | null;
  vendor: string | null;
  category: string | null;
  onHand: number | null;
  nettedUnits: number;
  effectiveOnHand: number | null;
  onOrder: number | null;
  unitCost: number | null;
  leadTimeDays: number | null;
  packSize: number | null;
  moqUnits: number | null;
  historyDays: number;
  insufficientHistory: boolean;
  velocity7: number | null;
  velocity28: number | null;
  stockoutVelocity: number | null;
  sizingVelocity: number | null;
  seasonalFactor: number | null;
  seasonalNote: string | null;
  daysOfCover: number | null;
  stockoutDate: string | null;
  urgency: Urgency;
  safetyBufferDays: number | null;
  reorderPointDays: number | null;
  targetUnits: number | null;
  targetDays: number | null;
  uncappedTargetUnits: number | null;
  seasonCapped: boolean;
  rawReorderQuantity: number | null;
  reorderQuantity: number | null;
  packRounded: "up" | "down" | null;
  roundingNote: string | null;
  reorderCostEgp: number | null;
  flags: string[];
}

export interface SlowMover {
  sku: string;
  name: string | null;
  onHand: number | null;
  unitCost: number | null;
  cashEgp: number | null;
  deadStock: boolean;
  lastSaleDate: string | null;
  note: string;
}

export interface WatchEntry {
  sku: string;
  name: string | null;
  seasonStart: string;
  decideBy: string;
  leadTimeDays: number | null;
  onHand: number | null;
}

export interface OverstockEntry {
  sku: string;
  name: string | null;
  daysOfCover: number;
  excessUnits: number;
  excessEgp: number | null;
}

export interface PurchaseOrderLine {
  sku: string;
  name: string | null;
  quantity: number;
  unitCost: number | null;
  extendedCostEgp: number | null;
  leadTimeDays: number | null;
  expectedDate: string | null;
  urgency: Urgency;
}

export interface PurchaseOrderDraft {
  vendor: string;
  draftNumber: string;
  expectedDate: string | null;
  lines: PurchaseOrderLine[];
  totalUnits: number;
  subtotalEgp: number | null;
  knownSubtotalEgp: number;
  missingCostLines: number;
  minimum: {
    units: number | null;
    amountEgp: number | null;
    belowUnits: boolean;
    belowAmount: boolean;
    shortfallUnits: number | null;
    shortfallEgp: number | null;
  };
  note: string;
}

export interface InventoryPlan {
  tenantSlug: string;
  preparedOn: string;
  planDate: string;
  planDateSource: "stock_count" | "sales_data" | "today";
  asOf: string | null;
  asOfAmbiguous: boolean;
  dataStart: string | null;
  dataEnd: string | null;
  historyDays: number;
  currency: typeof CURRENCY;
  timeZone: typeof TIME_ZONE;
  seasonality: { applied: boolean; entries: number; note: string };
  mapping: {
    sales: { mapped: Record<string, string[]>; unmapped: string[] };
    stock: { mapped: Record<string, string[]>; unmapped: string[] };
  };
  lines: PlanLine[];
  slowMovers: SlowMover[];
  watchList: WatchEntry[];
  overstock: OverstockEntry[];
  purchaseOrders: PurchaseOrderDraft[];
  unassignedOrders: Array<{ sku: string; name: string | null; quantity: number; urgency: Urgency }>;
  unmatchedSales: string[];
  issues: DataIssue[];
  questions: string[];
  totals: {
    orderNow: number;
    orderSoon: number;
    buyUnits: number;
    buyAmountEgp: number | null;
    knownBuyAmountEgp: number;
    slowCashEgp: number | null;
    slowCashComplete: boolean;
    overstockCashEgp: number | null;
    countPast: number;
    countNow: number;
    countSoon: number;
    countFine: number;
    countOverstock: number;
    countSlow: number;
    countInsufficient: number;
  };
}

export interface InventoryPlanInput {
  tenantSlug: string;
  sales?: Array<Record<string, unknown>>;
  salesCsv?: string;
  stock?: Array<Record<string, unknown>>;
  stockCsv?: string;
  asOf?: string | null;
  seasonality?: SeasonEntry[] | Record<string, unknown> | Array<Record<string, unknown>>;
  vendorTerms?: VendorTerm[];
  poNumbers?: Record<string, string>;
  now?: Date;
}

function unitsInWindow(rows: SalesRow[], end: string, days: number): number {
  const from = addDays(end, -days);
  let units = 0;
  for (const row of rows) if (row.date > from && row.date <= end) units += row.units;
  return units;
}

function safetyBuffer(leadTimeDays: number): number {
  return Math.min(MAX_SAFETY_BUFFER_DAYS, Math.max(MIN_SAFETY_BUFFER_DAYS, Math.ceil(leadTimeDays / 2)));
}

function planLine(context: {
  stock: StockRow | null;
  sales: SalesRow[];
  dataEnd: string | null;
  globalHistoryDays: number;
  referenceDate: string;
  asOf: string | null;
  season: SeasonEntry | null;
  seasonEntriesSupplied: boolean;
}): PlanLine {
  const { stock, sales, dataEnd, globalHistoryDays, referenceDate, asOf, season } = context;
  const sku = stock?.sku ?? sales[0]?.sku ?? "";
  const flags: string[] = [];

  const itemSpan = sales.length ? daysBetween(sales[0].date, sales[sales.length - 1].date) + 1 : globalHistoryDays;
  const historyDays = Math.max(0, itemSpan);
  const insufficientHistory = globalHistoryDays < MIN_HISTORY_DAYS || (sales.length > 0 && itemSpan < MIN_HISTORY_DAYS);

  let velocity7: number | null = null;
  let velocity28: number | null = null;
  if (!insufficientHistory && dataEnd) {
    velocity28 = unitsInWindow(sales, dataEnd, BASELINE_WINDOW_DAYS) / BASELINE_WINDOW_DAYS;
    velocity7 = unitsInWindow(sales, dataEnd, SHORT_WINDOW_DAYS) / SHORT_WINDOW_DAYS;
  }
  const stockoutVelocity = velocity28 === null ? null : Math.max(velocity28, velocity7 ?? 0);

  const seasonalFactor = season ? season.factor : null;
  const sizingVelocity = velocity28 === null ? null : seasonalFactor !== null ? velocity28 * seasonalFactor : velocity28;
  const seasonalNote = season
    ? "موسمية ×" + season.factor + " من تقديرك، مش من التاريخ" + (season.ends ? " (الموسم بيخلص " + season.ends + ")" : "")
    : context.seasonEntriesSupplied ? "مفيش موسمية مسجلة للصنف ده" : NOT_AVAILABLE;

  const nettedUnits = stock?.onHand !== null && stock?.onHand !== undefined && asOf && dataEnd && asOf < dataEnd
    ? unitsInWindow(sales, dataEnd, daysBetween(asOf, dataEnd))
    : 0;
  const effectiveOnHand = stock?.onHand === null || stock?.onHand === undefined ? null : stock.onHand - nettedUnits;
  if (stock?.onHand !== null && stock?.onHand !== undefined && nettedUnits !== 0) {
    flags.push("خدت مبيعات بعد تاريخ الجرد (" + nettedUnits + ") من الرصيد");
  }
  if (effectiveOnHand !== null && effectiveOnHand < 0) flags.push("الرصيد بعد الخصم سالب: الجرد على الأغلب قديم أو غلط؛ راجعه");
  if (stock && stock.onOrder === null) {
    // Unknown inbound is not zero, but the cover must be computable: say the assumption.
    flags.push("الكمية في الطريق غير متاحة؛ التغطية بافتراض مفيش بضاعة في الطريق");
  }
  if (stock && stock.onHand !== null && stock.onHand <= 0 && (velocity28 ?? 0) > 0) {
    flags.push("الرصيد صفر: المبيعات وقت النفاد مكبوتة، مش صفر طلب");
  }

  const availableUnits = effectiveOnHand === null ? null : effectiveOnHand + (stock?.onOrder ?? 0);
  const daysOfCover = availableUnits === null || stockoutVelocity === null || stockoutVelocity <= 0
    ? null : Math.max(0, availableUnits / stockoutVelocity);
  const stockoutDate = daysOfCover === null ? null : addDays(referenceDate, Math.floor(daysOfCover));

  const lead = stock?.leadTimeDays ?? null;
  const buffer = lead === null ? null : safetyBuffer(lead);
  const reorderPoint = lead === null || buffer === null ? null : lead + buffer;

  let urgency: Urgency;
  if (insufficientHistory) urgency = "insufficient";
  else if (!stock || stock.onHand === null) urgency = "no_stock";
  else if (stockoutVelocity === 0) urgency = "slow";
  else if (daysOfCover === null) urgency = "unknown_lead";
  else if (lead === null) urgency = "unknown_lead";
  else if (daysOfCover < lead) urgency = "past";
  else if (daysOfCover < lead + (buffer ?? 0)) urgency = "now";
  else if (daysOfCover < SAFETY_COVER_DAYS) urgency = "soon";
  else if (daysOfCover <= OVERSTOCK_COVER_DAYS) urgency = "fine";
  else urgency = "overstock";

  let targetUnits: number | null = null;
  let targetDays: number | null = null;
  let uncappedTargetUnits: number | null = null;
  let seasonCapped = false;
  let seasonDaysLeft: number | null = null;
  let rawReorderQuantity: number | null = null;
  let reorderQuantity: number | null = null;
  let packRounded: "up" | "down" | null = null;
  let roundingNote: string | null = null;
  let reorderCostEgp: number | null = null;

  // A negative count after netting is a wrong count, not a stock level: never
  // size an order on it. The line is flagged and the owner is asked to recount.
  const reorderEligible = ["past", "now", "soon"].includes(urgency) && sizingVelocity !== null && sizingVelocity > 0
    && effectiveOnHand !== null && effectiveOnHand >= 0 && lead !== null;
  if (reorderEligible) {
    targetDays = TARGET_COVER_DAYS + lead;
    uncappedTargetUnits = targetDays * sizingVelocity;
    targetUnits = uncappedTargetUnits;
    if (season?.ends) {
      const arrival = addDays(referenceDate, lead);
      const daysLeft = daysBetween(arrival, season.ends);
      if (daysLeft <= 0) {
        targetUnits = 0;
        seasonCapped = true;
        seasonDaysLeft = Math.max(0, daysLeft);
        roundingNote = "الموسم بيخلص قبل وصول الطلب (" + season.ends + ")؛ مفيش طلب دلوقتي";
      } else if (daysLeft < targetDays) {
        targetUnits = daysLeft * sizingVelocity;
        seasonCapped = true;
        seasonDaysLeft = daysLeft;
      }
    }
    const available = effectiveOnHand + (stock?.onOrder ?? 0);
    const raw = targetUnits - available;
    if (raw > 0) {
      rawReorderQuantity = Math.ceil(raw);
      let quantity = rawReorderQuantity;
      const pack = stock?.packSize ?? null;
      if (pack && pack > 1) {
        const up = Math.ceil(quantity / pack) * pack;
        const coverAfterUp = (available + up) / sizingVelocity;
        // The ceiling is 90 days, or the days left in the season when capped:
        // rounding up must never undo the season cap.
        const ceiling = Math.min(90, seasonDaysLeft ?? 90);
        if (coverAfterUp > ceiling) {
          const down = Math.floor(quantity / pack) * pack;
          if (down > 0) {
            quantity = down;
            packRounded = "down";
            roundingNote = seasonDaysLeft !== null
              ? "اتقربت لتحت (مضاعفات " + pack + ") عشان الطلب ما يعديش آخر الموسم"
              : "اتقربت لتحت (مضاعفات " + pack + ") عشان الطلب الكامل يعدي 90 يوم تغطية";
          } else {
            quantity = 0;
            packRounded = "down";
            roundingNote = "أقل من عبوة كاملة (" + pack + ") والعبوة الكاملة هتعدي 90 يوم تغطية؛ مفيش طلب دلوقتي";
          }
        } else {
          quantity = up;
          packRounded = "up";
          roundingNote = "اتقربت لفوق (مضاعفات " + pack + ")";
        }
      }
      reorderQuantity = quantity > 0 ? quantity : null;
      if (reorderQuantity !== null && stock?.unitCost !== null && stock?.unitCost !== undefined) {
        reorderCostEgp = fromMinor(toMinor(reorderQuantity * stock.unitCost));
      }
    }
  }

  return {
    sku,
    name: stock?.name ?? null,
    vendor: stock?.vendor ?? null,
    category: stock?.category ?? null,
    onHand: stock?.onHand ?? null,
    nettedUnits,
    effectiveOnHand,
    onOrder: stock?.onOrder ?? null,
    unitCost: stock?.unitCost ?? null,
    leadTimeDays: lead,
    packSize: stock?.packSize ?? null,
    moqUnits: stock?.moqUnits ?? null,
    historyDays,
    insufficientHistory,
    velocity7,
    velocity28,
    stockoutVelocity,
    sizingVelocity,
    seasonalFactor,
    seasonalNote,
    daysOfCover,
    stockoutDate,
    urgency,
    safetyBufferDays: buffer,
    reorderPointDays: reorderPoint,
    targetUnits,
    targetDays,
    uncappedTargetUnits,
    seasonCapped,
    rawReorderQuantity,
    reorderQuantity,
    packRounded,
    roundingNote,
    reorderCostEgp,
    flags,
  };
}

export function planInventory(input: InventoryPlanInput): InventoryPlan {
  assertTenant(input.tenantSlug);
  const now = input.now ?? new Date();
  const today = cairoDate(now);

  const salesParsed = parseSales(input);
  const stockParsed = parseStock(input);
  const issues: DataIssue[] = [...salesParsed.issues, ...stockParsed.issues];

  // A date in the future is a typo, not demand: the rows are named and left
  // out, never silently kept (they would move the whole planning window).
  const futureSales = salesParsed.rows.filter(row => row.date > today);
  if (futureSales.length) {
    issues.push({ source: "sales", line: futureSales[0].line, message: "فيه " + futureSales.length + " سطر بيع بتاريخ في المستقبل (" + futureSales[0].date + "…)؛ اتجاهلوا." });
  }
  const salesRows = salesParsed.rows.filter(row => row.date <= today);

  // Duplicate stock SKUs are ambiguous (two warehouses? two counts?); keep the
  // first and ask, never sum.
  const stockBySku = new Map<string, StockRow>();
  const duplicateSkus = new Set<string>();
  for (const row of stockParsed.rows) {
    if (stockBySku.has(row.sku)) { duplicateSkus.add(row.sku); continue; }
    stockBySku.set(row.sku, row);
  }

  const mergedStockRows = mergeVendorTerms([...stockBySku.values()], input.vendorTerms ?? []);
  const mergedBySku = new Map(mergedStockRows.map(row => [row.sku, row]));

  const salesDates = salesRows.map(row => row.date).sort();
  const dataStart = salesDates[0] ?? null;
  const dataEnd = salesDates[salesDates.length - 1] ?? null;
  const globalHistoryDays = dataStart && dataEnd ? daysBetween(dataStart, dataEnd) + 1 : 0;

  // The count's as-of date: brief override, else the stock rows. Several
  // different dates are ambiguous; the earliest is used (the conservative one).
  // A future count date is a typo and is reported, not used.
  const rowAsOfAll = [...new Set(mergedStockRows.map(row => row.asOf).filter((value): value is string => !!value))].sort();
  const futureAsOf = rowAsOfAll.filter(date => date > today);
  if (futureAsOf.length) issues.push({ source: "stock", line: 0, message: "تاريخ جرد في المستقبل (" + futureAsOf[0] + ")؛ اتجاهل." });
  const rowAsOfDates = rowAsOfAll.filter(date => date <= today);
  const briefAsOfRaw = parseDateText(input.asOf ?? null);
  const briefAsOf = briefAsOfRaw && briefAsOfRaw <= today ? briefAsOfRaw : null;
  if (briefAsOfRaw && !briefAsOf) issues.push({ source: "stock", line: 0, message: "تاريخ الجرد المطلوب في المستقبل (" + briefAsOfRaw + ")؛ اتجاهل." });
  const asOf = briefAsOf ?? rowAsOfDates[0] ?? null;
  const asOfAmbiguous = !briefAsOf && rowAsOfDates.length > 1;

  // Project from the last known state (the count, or the end of the sales data
  // the count is netted to), never from today when the data is older: being
  // early is cheap, being late loses the sale. A stale input shows a stale date.
  const referenceDate = [dataEnd, asOf].filter((value): value is string => !!value).sort().slice(-1)[0] ?? today;
  const planDateSource: InventoryPlan["planDateSource"] =
    !dataEnd && !asOf ? "today" : referenceDate === asOf ? "stock_count" : "sales_data";

  const seasonality = readSeasonality(input.seasonality);
  for (const message of seasonality.issues) issues.push({ source: "stock", line: 0, message });

  const salesBySku = new Map<string, SalesRow[]>();
  for (const row of salesRows) {
    const group = salesBySku.get(row.sku);
    if (group) group.push(row);
    else salesBySku.set(row.sku, [row]);
  }
  for (const rows of salesBySku.values()) rows.sort((a, b) => a.date.localeCompare(b.date) || a.line - b.line);

  const skus = [...new Set([...mergedStockRows.map(row => row.sku), ...salesBySku.keys()])].sort();
  const lines = skus.map(sku => {
    const stock = mergedBySku.get(sku) ?? null;
    const sales = salesBySku.get(sku) ?? [];
    const season = findSeason(seasonality.entries, { sku, category: stock?.category ?? null, vendor: stock?.vendor ?? null });
    return planLine({
      stock,
      sales,
      dataEnd,
      globalHistoryDays,
      referenceDate,
      asOf,
      season,
      seasonEntriesSupplied: seasonality.entries.length > 0,
    });
  });

  const unmatchedSales = [...salesBySku.keys()].filter(sku => !stockBySku.has(sku));

  const slowMovers: SlowMover[] = [];
  const watchList: WatchEntry[] = [];
  const overstock: OverstockEntry[] = [];
  const lastSaleBySku = new Map<string, string>();
  for (const [sku, rows] of salesBySku) lastSaleBySku.set(sku, rows[rows.length - 1].date);

  for (const line of lines) {
    if (line.urgency === "slow") {
      const season = findSeason(seasonality.entries, { sku: line.sku, category: line.category, vendor: line.vendor });
      const cash = line.onHand !== null && line.unitCost !== null ? fromMinor(toMinor(line.onHand * line.unitCost)) : null;
      if (season?.starts) {
        watchList.push({
          sku: line.sku,
          name: line.name,
          seasonStart: season.starts,
          decideBy: line.leadTimeDays !== null ? addDays(season.starts, -line.leadTimeDays) : season.starts,
          leadTimeDays: line.leadTimeDays,
          onHand: line.onHand,
        });
        continue;
      }
      const lastSale = lastSaleBySku.get(line.sku) ?? null;
      const deadStock = globalHistoryDays >= DEAD_STOCK_DAYS &&
        unitsInWindow(salesBySku.get(line.sku) ?? [], dataEnd ?? today, DEAD_STOCK_DAYS) === 0;
      slowMovers.push({
        sku: line.sku,
        name: line.name,
        onHand: line.onHand,
        unitCost: line.unitCost,
        cashEgp: cash,
        deadStock,
        lastSaleDate: lastSale,
        note: deadStock ? "مفيش حركة من " + DEAD_STOCK_DAYS + " يوم: اتصريف أو تخفيض" : "مش بيتحرك: مش مرشح لإعادة الطلب",
      });
    }
    if (line.urgency === "overstock" && line.daysOfCover !== null && line.stockoutVelocity !== null) {
      const available = (line.effectiveOnHand ?? 0) + (line.onOrder ?? 0);
      const excessUnits = Math.max(0, Math.round(available - OVERSTOCK_COVER_DAYS * line.stockoutVelocity));
      overstock.push({
        sku: line.sku,
        name: line.name,
        daysOfCover: line.daysOfCover,
        excessUnits,
        excessEgp: line.unitCost !== null ? fromMinor(toMinor(excessUnits * line.unitCost)) : null,
      });
    }
  }

  // Purchase orders: one per supplier, only what must be ordered now.
  const poGroups = new Map<string, PurchaseOrderLine[]>();
  const unassignedOrders: InventoryPlan["unassignedOrders"] = [];
  for (const line of lines) {
    if (!["past", "now"].includes(line.urgency) || !line.reorderQuantity || line.reorderQuantity <= 0) continue;
    if (!line.vendor) {
      unassignedOrders.push({ sku: line.sku, name: line.name, quantity: line.reorderQuantity, urgency: line.urgency });
      continue;
    }
    const expectedDate = line.leadTimeDays !== null ? addDays(referenceDate, line.leadTimeDays) : null;
    const key = vendorKey(line.vendor);
    const entry: PurchaseOrderLine = {
      sku: line.sku,
      name: line.name,
      quantity: line.reorderQuantity,
      unitCost: line.unitCost,
      extendedCostEgp: line.reorderCostEgp,
      leadTimeDays: line.leadTimeDays,
      expectedDate,
      urgency: line.urgency,
    };
    const group = poGroups.get(key);
    if (group) group.push(entry);
    else poGroups.set(key, [entry]);
  }
  const purchaseOrders: PurchaseOrderDraft[] = [...poGroups.entries()].map(([key, poLines], index) => {
    const vendor = lines.find(line => line.vendor && vendorKey(line.vendor) === key)?.vendor ?? key;
    const stock = mergedStockRows.find(row => row.vendor && vendorKey(row.vendor) === key);
    const subtotal = poLines.every(line => line.extendedCostEgp !== null)
      ? sumMinor(poLines.map(line => line.extendedCostEgp as number)) : null;
    const knownSubtotal = fromMinor(poLines.reduce((sum, line) => sum + toMinor(line.extendedCostEgp ?? 0), 0));
    const totalUnits = poLines.reduce((sum, line) => sum + line.quantity, 0);
    const expectedDates = poLines.map(line => line.expectedDate).filter((value): value is string => !!value);
    const expectedDate = poLines.every(line => line.expectedDate !== null) && expectedDates.length
      ? expectedDates.sort().slice(-1)[0] : null;
    const moqUnits = stock?.moqUnits ?? null;
    const moqAmount = stock?.moqAmountEgp ?? null;
    const belowUnits = moqUnits !== null && totalUnits < moqUnits;
    const belowAmount = moqAmount !== null && subtotal !== null && subtotal < moqAmount;
    // The owner's own PO series when supplied; otherwise a clearly labelled draft.
    const draftNumber = input.poNumbers?.[key] ?? input.poNumbers?.[vendor] ?? "PO-DRAFT-" + referenceDate.replace(/-/gu, "") + "-" + (index + 1);
    return {
      vendor,
      draftNumber,
      expectedDate,
      lines: poLines,
      totalUnits,
      subtotalEgp: subtotal,
      knownSubtotalEgp: knownSubtotal,
      missingCostLines: poLines.filter(line => line.unitCost === null).length,
      minimum: {
        units: moqUnits,
        amountEgp: moqAmount,
        belowUnits,
        belowAmount,
        shortfallUnits: belowUnits ? moqUnits! - totalUnits : null,
        shortfallEgp: belowAmount ? fromMinor(toMinor(moqAmount! - (subtotal ?? knownSubtotal))) : null,
      },
      note: "مسودة للمراجعة فقط: مفيش إرسال ومفيش كتابة في أي نظام خارجي.",
    };
  }).sort((a, b) => a.vendor.localeCompare(b.vendor));

  // Questions: only what the owner can answer, capped.
  const questions: string[] = [];
  if (!asOf) questions.push("تاريخ جرد المخزون غير متاح. إمتى اتعمل الجرد؟ الرصيد من غير تاريخ بيخلي حساب النفاد غلط.");
  if (asOfAmbiguous) questions.push("فيه تواريخ جرد مختلفة في الملف؛ حسبت على الأقدم. أي تاريخ هو الصح؟");
  if (globalHistoryDays > 0 && globalHistoryDays < MIN_HISTORY_DAYS) {
    questions.push("تاريخ المبيعات " + globalHistoryDays + " يوم بس. محتاج 28 يوم على الأقل عشان أحسب سرعة موثوقة.");
  }
  if (!salesRows.length) questions.push("مفيش مبيعات مقروءة. ارفع تصدير المبيعات (sku, date, units) عشان أقدر أحسب.");
  if (!mergedStockRows.length) questions.push("مفيش سطر جرد مقروء. ارفع جرد المخزون (sku, on_hand, ...).");
  for (const sku of unmatchedSales.slice(0, 5)) questions.push("الصنف " + sku + " عليه مبيعات ومفيش له سطر جرد؛ مش هقدر أقول هيخلص امتى من غير رصيد.");
  for (const sku of [...duplicateSkus].slice(0, 5)) questions.push("الصنف " + sku + " متكرر في الجرد؛ استخدمت أول سطر. لو دول مخازن مختلفة قولي.");
  for (const line of lines.filter(line => line.effectiveOnHand !== null && line.effectiveOnHand < 0).slice(0, 5)) {
    questions.push("الصنف " + line.sku + ": الرصيد بعد خصم المبيعات سالب (" + formatQuantity(line.effectiveOnHand) + "). الجرد قديم أو غلط؛ راجعه قبل أي طلب.");
  }
  const missingLeadVendors = [...new Set(lines.filter(line => line.leadTimeDays === null && line.velocity28 !== null).map(line => line.vendor ?? "بدون مورد"))];
  for (const vendor of missingLeadVendors.slice(0, 5)) questions.push("مهلة التوريد لمورد «" + vendor + "» غير متاحة؛ من غيرها مفيش قرار طلب. ابعتلي عدد الأيام.");
  const missingCost = lines.filter(line => ["past", "now"].includes(line.urgency) && line.reorderQuantity && line.unitCost === null);
  if (missingCost.length) questions.push("فيه " + missingCost.length + " صنف محتاج طلب من غير سعر تكلفة؛ التكلفة «غير متاح». ابعت الأسعار.");
  if (unassignedOrders.length) questions.push("فيه " + unassignedOrders.length + " صنف محتاج طلب من غير مورد مسجل؛ مفيش أمر شراء ليهم.");
  for (const po of purchaseOrders.filter(po => po.minimum.belowUnits || po.minimum.belowAmount).slice(0, 5)) {
    questions.push("طلب «" + po.vendor + "» أقل من الحد الأدنى للمورد" +
      (po.minimum.belowUnits ? " (" + po.minimum.shortfallUnits + " وحدة ناقصة)" : "") +
      (po.minimum.belowAmount ? " (" + formatEgp(po.minimum.shortfallEgp) + " ناقصة)" : "") +
      ". تزود الطلب، تأجله، أو تقسّمه على موردين؟");
  }
  for (const line of lines.filter(line => line.urgency === "slow").slice(0, 3)) {
    if (findSeason(seasonality.entries, { sku: line.sku, category: line.category, vendor: line.vendor })?.starts) continue;
    questions.push("الصنف " + line.sku + " مش بيتحرك من 28 يوم. تصرّفه أو تخفّضه بدل ما تطلب منه؟");
  }
  if (lines.some(line => line.insufficientHistory)) {
    questions.push("فيه أصناف تاريخها أقل من 28 يوم: «بيانات غير كافية». ابعت تاريخ أطول أو السرعة المتوقعة من عندك.");
  }
  if (!seasonality.entries.length) {
    questions.push("الموسمية غير متاحة من غير تقديرك؛ لو عندك موسم معروف ابعتلي النسبة والصنف.");
  }
  const cappedQuestions = questions.slice(0, 12);
  if (questions.length > 12) cappedQuestions.push("و" + (questions.length - 12) + " سؤال آخر في الخطة الكاملة.");

  const orderNowLines = lines.filter(line => ["past", "now"].includes(line.urgency) && line.reorderQuantity);
  const orderSoonLines = lines.filter(line => line.urgency === "soon" && line.reorderQuantity);
  const allOrderLines = purchaseOrders.flatMap(po => po.lines);
  const buyAmount = allOrderLines.length && allOrderLines.every(line => line.extendedCostEgp !== null)
    ? sumMinor(allOrderLines.map(line => line.extendedCostEgp as number)) : null;
  const knownBuyAmount = fromMinor(allOrderLines.reduce((sum, line) => sum + toMinor(line.extendedCostEgp ?? 0), 0));
  const slowCashKnown = fromMinor(slowMovers.reduce((sum, row) => sum + toMinor(row.cashEgp ?? 0), 0));
  const slowCashComplete = slowMovers.every(row => row.cashEgp !== null);
  const overstockCashKnown = fromMinor(overstock.reduce((sum, row) => sum + toMinor(row.excessEgp ?? 0), 0));

  return {
    tenantSlug: input.tenantSlug,
    preparedOn: today,
    planDate: referenceDate,
    planDateSource,
    asOf,
    asOfAmbiguous,
    dataStart,
    dataEnd,
    historyDays: globalHistoryDays,
    currency: CURRENCY,
    timeZone: TIME_ZONE,
    seasonality: {
      applied: seasonality.entries.length > 0,
      entries: seasonality.entries.length,
      note: seasonality.entries.length ? "من تقدير المالك، ومعلّمة على كل سطر" : NOT_AVAILABLE,
    },
    mapping: {
      sales: columnMapping(headerNames(input.salesCsv, input.sales), "sales"),
      stock: columnMapping(headerNames(input.stockCsv, input.stock), "stock"),
    },
    lines,
    slowMovers,
    watchList,
    overstock,
    purchaseOrders,
    unassignedOrders,
    unmatchedSales,
    issues,
    questions: cappedQuestions,
    totals: {
      orderNow: orderNowLines.length,
      orderSoon: orderSoonLines.length,
      buyUnits: allOrderLines.reduce((sum, line) => sum + line.quantity, 0),
      buyAmountEgp: buyAmount,
      knownBuyAmountEgp: knownBuyAmount,
      slowCashEgp: slowMovers.length ? slowCashKnown : null,
      slowCashComplete,
      overstockCashEgp: overstock.length ? overstockCashKnown : null,
      countPast: lines.filter(line => line.urgency === "past").length,
      countNow: lines.filter(line => line.urgency === "now").length,
      countSoon: lines.filter(line => line.urgency === "soon").length,
      countFine: lines.filter(line => line.urgency === "fine").length,
      countOverstock: overstock.length,
      countSlow: slowMovers.length + watchList.length,
      countInsufficient: lines.filter(line => line.urgency === "insufficient").length,
    },
  };
}

// ---------------------------------------------------------------------------
// Rendering: MSA document, Egyptian Arabic spoken summary
// ---------------------------------------------------------------------------
const cell = (value: string | number | null | undefined): string =>
  String(value ?? NOT_AVAILABLE).replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");

const rate = (value: number | null): string => value === null ? NOT_AVAILABLE : value.toFixed(2) + "/يوم";

function buyListCsv(plan: InventoryPlan): string {
  const header = "supplier,sku,name,quantity,unit_cost,currency,lead_time_days,expected_date,stockout_date,urgency";
  const rows: string[] = [];
  for (const po of plan.purchaseOrders) {
    for (const line of po.lines) {
      const stockout = plan.lines.find(row => row.sku === line.sku)?.stockoutDate ?? "";
      rows.push([po.vendor, line.sku, line.name ?? "", line.quantity,
        line.unitCost === null ? "" : String(line.unitCost), CURRENCY,
        line.leadTimeDays === null ? "" : String(line.leadTimeDays),
        line.expectedDate ?? "", stockout, URGENCY_LABELS[line.urgency],
      ].map(value => {
        const text = String(value ?? "");
        return /[",\n]/u.test(text) ? '"' + text.replace(/"/gu, '""') + '"' : text;
      }).join(","));
    }
  }
  return [header, ...rows].join("\n");
}

export function renderInventoryPlan(plan: InventoryPlan): string {
  const out: string[] = [];
  out.push("# خطة المخزون وإعادة الطلب", "");
  out.push("- المنشأة: " + plan.tenantSlug);
  out.push("- تاريخ الإعداد: " + plan.preparedOn + " (Africa/Cairo)");
  out.push("- تاريخ المرجع للحساب: " + plan.planDate + " (" + (plan.planDateSource === "stock_count" ? "تاريخ الجرد" : plan.planDateSource === "sales_data" ? "آخر تاريخ مبيعات" : "النهاردة") + ")");
  out.push("- تاريخ جرد المخزون: " + (plan.asOf ?? NOT_AVAILABLE));
  out.push("- العملة: EGP (الجنيه المصري)");
  out.push("- الحالة: مسودة للمراجعة. **لم يُرسل أي أمر شراء، ولم تُكتب أي بيانات في نظام خارجي.**", "");

  out.push("## الملخص", "");
  out.push("| البند | العدد | المبلغ (EGP) |", "|---|---|---|");
  out.push("| فات وقت الطلب | " + plan.totals.countPast + " | — |");
  out.push("| اطلب الآن | " + plan.totals.countNow + " | — |");
  out.push("| اطلب في الدورة القادمة | " + plan.totals.countSoon + " | — |");
  out.push("| أصناف لا تتحرك | " + plan.totals.countSlow + " | " + (plan.totals.slowCashEgp === null ? "—" : (plan.totals.slowCashComplete ? formatEgp(plan.totals.slowCashEgp) : "على الأقل " + formatEgp(plan.totals.slowCashEgp))) + " |");
  out.push("| مخزون زائد | " + plan.totals.countOverstock + " | " + (plan.totals.overstockCashEgp === null ? "—" : formatEgp(plan.totals.overstockCashEgp)) + " |");
  out.push("| بيانات غير كافية | " + plan.totals.countInsufficient + " | — |");
  out.push("| إجمالي أوامر الشراء (مسودة) | " + plan.totals.buyUnits + " وحدة | " + (plan.purchaseOrders.length === 0 ? "—" : plan.totals.buyAmountEgp === null ? "جزئي: " + formatEgp(plan.totals.knownBuyAmountEgp) + " (توجد سطور بلا تكلفة)" : formatEgp(plan.totals.buyAmountEgp)) + " |", "");

  out.push("## اطلب الآن وقارب على النفاد", "");
  const buyLines = plan.lines.filter(line => ["past", "now", "soon", "unknown_lead"].includes(line.urgency));
  if (!buyLines.length) {
    out.push("لا يوجد صنف يحتاج طلبًا في هذه الفترة.", "");
  } else {
    out.push("| الصنف | الكود | 28 يوم | 7 أيام | التغطية | النفاد | المهلة + الأمان | الطلب | التكلفة | الحالة |");
    out.push("|---|---|---|---|---|---|---|---|---|---|");
    for (const line of buyLines) {
      out.push("| " + [
        cell(line.name ?? "—"), cell(line.sku), rate(line.velocity28), rate(line.velocity7),
        formatDays(line.daysOfCover), cell(line.stockoutDate ?? "—"),
        line.reorderPointDays === null ? NOT_AVAILABLE : line.leadTimeDays + " + " + line.safetyBufferDays,
        formatQuantity(line.reorderQuantity), formatEgp(line.reorderCostEgp), URGENCY_LABELS[line.urgency],
      ].join(" | ") + " |");
    }
    out.push("");
  }

  if (plan.unmatchedSales.length) {
    out.push("### أصناف عليها مبيعات وليس لها سطر جرد", "");
    out.push(plan.unmatchedSales.slice(0, LIST_CAP).map(sku => "- " + sku).join("\n") + (plan.unmatchedSales.length > LIST_CAP ? "\n- و" + (plan.unmatchedSales.length - LIST_CAP) + " صنف آخر" : ""));
    out.push("");
    out.push("بلا رصيد: لا تغطية ولا تاريخ نفاد لهذه الأصناف.", "");
  }

  const detailLines = plan.lines.filter(line => ["past", "now"].includes(line.urgency));
  if (detailLines.length) {
    out.push("### تفاصيل الأصناف الحرجة", "");
    for (const line of detailLines) {
      out.push("**" + (line.name ?? line.sku) + "** · " + line.sku);
      out.push("- السرعة: " + rate(line.velocity28) + " (28 يوم) · " + rate(line.velocity7) + " (7 أيام)");
      out.push("- الرصيد: " + formatQuantity(line.effectiveOnHand) + " · في الطريق: " + (line.onOrder === null ? NOT_AVAILABLE + " (حُسبت بافتراض صفر)" : formatQuantity(line.onOrder)));
      out.push("- التغطية: " + formatDays(line.daysOfCover) + " · النفاد المتوقع: " + (line.stockoutDate ?? NOT_AVAILABLE));
      out.push("- المهلة: " + (line.leadTimeDays === null ? NOT_AVAILABLE : line.leadTimeDays + " يوم") + " + أمان " + formatDays(line.safetyBufferDays) + " → " + URGENCY_LABELS[line.urgency]);
      out.push("- الطلب: " + formatQuantity(line.reorderQuantity) + " وحدة" +
        (line.targetUnits === null ? "" : " = (" + TARGET_COVER_DAYS + " + " + line.leadTimeDays + ") × " + (line.sizingVelocity ?? 0).toFixed(2) + " − " + formatQuantity(line.effectiveOnHand) + " − " + formatQuantity(line.onOrder ?? 0)) +
        " · التكلفة: " + formatEgp(line.reorderCostEgp));
      if (line.seasonCapped && line.uncappedTargetUnits !== null) {
        out.push("- الموسم بيحد الطلب: " + formatQuantity(line.targetUnits) + " بدل " + formatQuantity(line.uncappedTargetUnits) + " (" + line.seasonalNote + ")");
      }
      if (line.roundingNote) out.push("- التقريب: " + line.roundingNote);
      if (line.flags.length) out.push("- ملاحظات: " + line.flags.join("؛ "));
      out.push("");
    }
  }

  out.push("## أوامر الشراء (مسودة)", "");
  if (!plan.purchaseOrders.length) {
    out.push("لا يوجد أمر شراء مسودة: لا يوجد صنف مستوفٍ شرط الطلب (سرعة موثوقة، مهلة توريد، ومورد).", "");
  } else {
    for (const po of plan.purchaseOrders) {
      out.push("### " + po.draftNumber + " · " + po.vendor);
      out.push("- التسليم المتوقع: " + (po.expectedDate ?? NOT_AVAILABLE));
      out.push("- الحد الأدنى للمورد: " + (po.minimum.units === null && po.minimum.amountEgp === null ? NOT_AVAILABLE : [
        po.minimum.units === null ? null : po.minimum.units + " وحدة",
        po.minimum.amountEgp === null ? null : formatEgp(po.minimum.amountEgp),
      ].filter(Boolean).join(" أو ")) + (po.minimum.belowUnits || po.minimum.belowAmount ? " — الطلب أقل من الحد الأدنى" : ""));
      out.push("| البند | الكود | الكمية | سعر الوحدة | الإجمالي | التسليم |");
      out.push("|---|---|---|---|---|---|");
      for (const line of po.lines) {
        out.push("| " + [cell(line.name ?? "—"), cell(line.sku), formatQuantity(line.quantity),
          formatEgp(line.unitCost), formatEgp(line.extendedCostEgp), cell(line.expectedDate ?? "—")].join(" | ") + " |");
      }
      out.push("");
      out.push("- إجمالي الوحدات: " + po.totalUnits + " · الإجمالي: " + (po.subtotalEgp === null ? "جزئي: " + formatEgp(po.knownSubtotalEgp) + " (منها " + po.missingCostLines + " سطر بلا تكلفة)" : formatEgp(po.subtotalEgp)));
      out.push("- " + po.note, "");
    }
  }

  if (plan.unassignedOrders.length) {
    out.push("### أصناف تحتاج طلبًا بلا مورد", "");
    out.push("| الكود | الكمية | الحالة |", "|---|---|---|");
    for (const row of plan.unassignedOrders) out.push("| " + [cell(row.sku), formatQuantity(row.quantity), URGENCY_LABELS[row.urgency]].join(" | ") + " |");
    out.push("");
  }

  out.push("## أصناف لا تتحرك", "");
  if (!plan.slowMovers.length) out.push("لا يوجد صنف ساكن في هذه الفترة.", "");
  else {
    out.push("| الصنف | الكود | الرصيد | التكلفة | الكاش المربوط | آخر بيع | ملاحظة |");
    out.push("|---|---|---|---|---|---|---|");
    for (const row of plan.slowMovers) {
      out.push("| " + [cell(row.name ?? "—"), cell(row.sku), formatQuantity(row.onHand), formatEgp(row.unitCost),
        formatEgp(row.cashEgp), cell(row.lastSaleDate ?? "—"), cell(row.note)].join(" | ") + " |");
    }
    out.push("");
    out.push("الكاش المربوط في الأصناف الساكنة: " + (plan.totals.slowCashEgp === null ? NOT_AVAILABLE :
      (plan.totals.slowCashComplete ? formatEgp(plan.totals.slowCashEgp) : "على الأقل " + formatEgp(plan.totals.slowCashEgp) + " (توجد أصناف بلا تكلفة)")) + ".", "");
  }

  if (plan.watchList.length) {
    out.push("## قائمة انتظار موسمية", "");
    out.push("| الصنف | الكود | الموسم يبدأ | القرار قبل | الرصيد |");
    out.push("|---|---|---|---|---|");
    for (const row of plan.watchList) {
      out.push("| " + [cell(row.name ?? "—"), cell(row.sku), row.seasonStart,
        row.decideBy + (row.leadTimeDays === null ? " (مهلة التوريد غير متاحة)" : ""), formatQuantity(row.onHand)].join(" | ") + " |");
    }
    out.push("");
  }

  if (plan.overstock.length) {
    out.push("## مخزون زائد (أكثر من " + OVERSTOCK_COVER_DAYS + " يوم تغطية)", "");
    out.push("| الصنف | الكود | التغطية | الزيادة | الكاش |");
    out.push("|---|---|---|---|---|");
    for (const row of plan.overstock) {
      out.push("| " + [cell(row.name ?? "—"), cell(row.sku), formatDays(row.daysOfCover), formatQuantity(row.excessUnits), formatEgp(row.excessEgp)].join(" | ") + " |");
    }
    out.push("");
  }

  const insufficient = plan.lines.filter(line => line.insufficientHistory);
  if (insufficient.length) {
    out.push("## بيانات غير كافية", "");
    for (const line of insufficient) {
      out.push("- " + line.sku + (line.name ? " (" + line.name + ")" : "") + ": عندي " + (line.historyDays ? formatDays(line.historyDays) + " تاريخ" : "لا يوجد تاريخ") + " — محتاج " + MIN_HISTORY_DAYS + " يوم على الأقل. لا توجد سرعة موثوقة ولا تاريخ نفاد.");
    }
    out.push("");
  }

  out.push("## أسئلة للمالك", "");
  if (!plan.questions.length) out.push("لا توجد أسئلة مفتوحة.", "");
  else {
    for (const question of plan.questions) out.push("- " + question);
    out.push("");
  }

  out.push("## البيانات المستخدمة", "");
  out.push("- المبيعات: " + (plan.dataStart ?? NOT_AVAILABLE) + " إلى " + (plan.dataEnd ?? NOT_AVAILABLE) + " (" + plan.historyDays + " يوم)");
  const mappingText = (mapping: { mapped: Record<string, string[]>; unmapped: string[] }): string => {
    const read = Object.entries(mapping.mapped).map(([field, names]) => field + " ← " + names.join(" / "));
    return (read.length ? read.join("، ") : "لا يوجد عمود معروف") +
      (mapping.unmapped.length ? "؛ أعمدة مُهمَلة: " + mapping.unmapped.slice(0, 8).join("، ") : "");
  };
  out.push("- أعمدة المبيعات: " + mappingText(plan.mapping.sales));
  out.push("- أعمدة الجرد: " + mappingText(plan.mapping.stock));
  out.push("- الموسمية: " + (plan.seasonality.applied ? plan.seasonality.entries + " تقدير من المالك" : NOT_AVAILABLE + " (لم تُحسب من التاريخ)"));
  if (plan.issues.length) {
    out.push("- ملاحظات على الملفات: " + plan.issues.slice(0, 8).map(issue => issue.message).join(" "));
  }
  out.push("");

  if (plan.purchaseOrders.length) {
    out.push("## نسخة للاستيراد (CSV)", "", "```csv", buyListCsv(plan), "```", "");
  }

  out.push("---", "مسودة فقط: لا أوامر شراء مرسلة، ولا كتابة في الدفتر أو أي نظام خارجي. تُنقل أوامر الشراء هذه إلى restock بعد اعتمادك، والإرسال من بريدك أنت.", "");
  return out.join("\n");
}

export function inventorySummaryEgyptianAr(plan: InventoryPlan): string {
  const parts: string[] = [];
  if (plan.totals.countPast || plan.totals.countNow) {
    parts.push("عندك " + (plan.totals.countPast + plan.totals.countNow) + " صنف محتاج طلب دلوقتي" +
      (plan.purchaseOrders.length === 0 ? "" : plan.totals.buyAmountEgp !== null
        ? " بإجمالي " + formatEgp(plan.totals.buyAmountEgp)
        : " (فيه سطور من غير سعر، فالإجمالي مش كامل)") + ".");
  } else {
    parts.push("مفيش صنف محتاج طلب دلوقتي.");
  }
  const mostUrgent = plan.lines.filter(line => line.urgency === "past" || line.urgency === "now").sort((a, b) => (a.daysOfCover ?? 0) - (b.daysOfCover ?? 0))[0];
  if (mostUrgent) parts.push("أسرع صنف هيخلص: " + mostUrgent.sku + " خلال " + formatDays(mostUrgent.daysOfCover) + "، والمهلة " + formatDays(mostUrgent.leadTimeDays) + ".");
  if (plan.slowMovers.length) parts.push("فيه " + plan.slowMovers.length + " صنف مش بيتحرك" + (plan.totals.slowCashEgp !== null ? " وراهم " + formatEgp(plan.totals.slowCashEgp) : "") + ".");
  if (plan.totals.countInsufficient) parts.push("و" + plan.totals.countInsufficient + " صنف بياناته مش كافية.");
  if (plan.purchaseOrders.length) parts.push("جهزت " + plan.purchaseOrders.length + " أمر شراء مسودة لحد ما تعتمدهم.");
  parts.push("مافيش حاجة اترسلت ولا اتكتبت في نظام خارجي.");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Persistence: document index + one review task. No external write.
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

export interface InventoryDocumentRow {
  id: string;
  kind: string;
  title: string;
  reference: string | null;
  created_at: number;
}

/** Tenant-scoped read of this skill's index rows in `business_documents`. */
export async function readInventoryDocuments(env: InventoryEnv, tenantSlug: string, limit = 100): Promise<InventoryDocumentRow[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return [];
  const capped = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  try {
    const rows = await env.DB.prepare(
      "SELECT id,kind,title,reference,created_at FROM business_documents WHERE tenant_slug=? AND reference LIKE 'inv:%' ORDER BY created_at DESC,id LIMIT ?",
    ).bind(tenantSlug, capped).all<InventoryDocumentRow>();
    return rows.results;
  } catch {
    // Migration 025 may not be applied: the index is then simply unavailable.
    return [];
  }
}

export interface InventoryTaskRow {
  id: string;
  role: string;
  state: string;
  result: string | null;
}

/** Tenant-scoped re-read of one review task (the plan lives in its result). */
export async function readInventoryTask(env: InventoryEnv, tenantSlug: string, taskId: string): Promise<InventoryTaskRow | null> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug) || !/^[a-zA-Z0-9_-]{1,128}$/u.test(taskId)) return null;
  try {
    return await env.DB.prepare("SELECT id,role,state,result FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(taskId, tenantSlug).first<InventoryTaskRow>();
  } catch {
    return null;
  }
}

async function insertReviewTask(env: InventoryEnv, tenantSlug: string, id: string, brief: string, result: string): Promise<boolean> {
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(id, tenantSlug, INVENTORY_SKILL_ID, brief, result, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(id, tenantSlug).first<{ state: string }>();
    return task?.state === "review";
  } catch {
    return false;
  }
}

export interface StageInventoryInput extends Omit<InventoryPlanInput, "tenantSlug"> {
  idempotencyKey?: string;
  rememberTerms?: boolean;
}

export interface StagedInventoryPlan {
  ok: boolean;
  detail: string;
  status: "staged_for_review" | "not_staged";
  /** Always false: there is no external write in this skill. */
  externalWrite: false;
  /** Always false: no purchase order is sent. */
  poSent: false;
  documentId?: string;
  reference?: string;
  taskId?: string | null;
  verified?: boolean;
  vendorTerms?: { read: boolean; saved: number; available: boolean };
  plan?: InventoryPlan;
}

export async function stageInventoryPlan(env: InventoryEnv, tenantSlug: string, input: StageInventoryInput): Promise<StagedInventoryPlan> {
  const fail = (detail: string): StagedInventoryPlan =>
    ({ ok: false, detail, status: "not_staged", externalWrite: false, poSent: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  const now = input.now ?? new Date();

  // Remembered vendor terms are read tenant-scoped, then merged under the
  // CSV's own values. Owner-supplied terms in this brief are saved first.
  const remembered = await readVendorTerms(env, tenantSlug);
  let savedTerms = 0;
  let termsAvailable = remembered.available;
  if (input.rememberTerms !== false && Array.isArray(input.vendorTerms) && input.vendorTerms.length) {
    const saved = await saveVendorTerms(env, tenantSlug, input.vendorTerms);
    savedTerms = saved.saved;
    termsAvailable = saved.available;
  }
  const termsToUse = combineTerms(input.vendorTerms ?? [], remembered.terms);

  let plan: InventoryPlan;
  try {
    plan = planInventory({ ...input, tenantSlug, now, vendorTerms: termsToUse });
  } catch (error) {
    return fail(error instanceof InventoryPlannerInputError ? error.message : "inventory_plan_failed");
  }
  const planText = renderInventoryPlan(plan);
  // The effective terms are part of the key: the same files with different
  // remembered lead times produce a different plan, never a stale record.
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug,
    sales: input.sales ?? null, salesCsv: input.salesCsv ?? null,
    stock: input.stock ?? null, stockCsv: input.stockCsv ?? null,
    asOf: input.asOf ?? null, seasonality: input.seasonality ?? null,
    terms: termsToUse, poNumbers: input.poNumbers ?? null,
  }));
  const idempotencyKey = input.idempotencyKey ?? "inv:" + fingerprint;
  const documentId = await derivedId("doc-", "inventory-planner-v1", tenantSlug, idempotencyKey);
  const reference = ("inv:" + plan.planDate + ";plan:" + documentId).slice(0, 256);
  const title = ("خطة المخزون " + plan.planDate + " — " + plan.totals.orderNow + " صنف محتاج طلب").slice(0, 200);
  try {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO business_documents (id,tenant_slug,kind,title,reference) VALUES (?,?,?,?,?)",
    ).bind(documentId, tenantSlug, "report", title, reference).run();
  } catch {
    return fail("document_store_unavailable");
  }
  const savedDocument = await env.DB.prepare(
    "SELECT id,kind,title FROM business_documents WHERE id=? AND tenant_slug=?",
  ).bind(documentId, tenantSlug).first<{ id: string; kind: string; title: string }>();
  if (!savedDocument) return fail("document_not_verified");

  const taskId = "owner-" + await sha256Hex(JSON.stringify(["inventory-plan-review-v1", tenantSlug, documentId]));
  const amountText = plan.totals.buyAmountEgp !== null
    ? formatEgp(plan.totals.buyAmountEgp)
    : plan.purchaseOrders.length ? "جزئي " + formatEgp(plan.totals.knownBuyAmountEgp) : NOT_AVAILABLE;
  const brief = ("مراجعة خطة المخزون " + plan.planDate + ": " + plan.totals.orderNow +
    " صنف محتاج طلب بإجمالي " + amountText +
    ". الموافقة على الخطة مش أمر شراء ولا إرسال؛ أوامر الشراء مسودات.").slice(0, 1000);
  const queued = await insertReviewTask(env, tenantSlug, taskId, brief, planText);

  return {
    ok: true,
    detail: "تم تسجيل خطة المخزون" + (queued ? " ومهمة المراجعة" : " (مهمة المراجعة لم تُدرج)") +
      ". لا يوجد أمر شراء مرسل ولا كتابة خارجية.",
    status: STAGING_STATUS,
    externalWrite: false,
    poSent: false,
    documentId,
    reference,
    taskId: queued ? taskId : null,
    verified: true,
    vendorTerms: { read: remembered.available, saved: savedTerms, available: termsAvailable },
    plan,
  };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const inventoryPlannerLabel: readonly [string, string] = [
  "المخزون وإعادة الطلب",
  "تحسب سرعة البيع من تصدير المبيعات مع حماية أقل من 28 يوم، وتغطية المخزون وتاريخ النفاد، وتقترح كمية إعادة الطلب بمهلة التوريد وهامش الأمان، وتفصل الأصناف الساكنة، وتجهز مسودة أمر شراء لكل مورد. لا ترسل أوامر شراء ولا تكتب في أي نظام خارجي.",
];

function briefInput(brief: string): Record<string, unknown> | null {
  const text = String(brief ?? "").trim();
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Not JSON: labeled CSV sections are the normal voice/WhatsApp input.
  }
  const lines = text.split(/\r?\n/u);
  const salesLabel = lines.findIndex(line => /^\s*(?:sales|مبيعات|المبيعات)\s*[:：]?\s*$/iu.test(line));
  const stockLabel = lines.findIndex(line => /^\s*(?:stock|مخزون|المخزون|جرد|الجرد)\s*[:：]?\s*$/iu.test(line));
  if (salesLabel >= 0 && stockLabel >= 0) {
    const first = Math.min(salesLabel, stockLabel);
    const second = Math.max(salesLabel, stockLabel);
    const firstCsv = lines.slice(first + 1, second).join("\n").trim();
    const secondCsv = lines.slice(second + 1).join("\n").trim();
    return salesLabel < stockLabel
      ? { salesCsv: firstCsv, stockCsv: secondCsv }
      : { stockCsv: firstCsv, salesCsv: secondCsv };
  }
  const first = lines[0] ?? "";
  if (/[,;\t]/u.test(first) && /(?:on_hand|stock|units|date|qty|مخزون|تاريخ|كمية)/iu.test(first)) {
    if (/(?:on_hand|stock|مخزون|رصيد)/iu.test(first)) return { stockCsv: text };
    return { salesCsv: text };
  }
  return null;
}

/**
 * `brief` is the JSON the owner chat prepares:
 * `{ salesCsv?, stockCsv?, sales?, stock?, asOf?, seasonality?, vendorTerms?, idempotencyKey? }`.
 * Two CSVs labeled `sales:` and `stock:` are accepted too. Anything else is
 * answered with what is missing, never with invented figures.
 */
export async function runInventoryPlanner(env: InventoryEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  const input = briefInput(brief);
  if (!input) {
    return "محتاج تصدير المبيعات (sku, date, units) وجرد المخزون (sku, on_hand, ...): ابعتهم JSON زي {\"salesCsv\":\"...\",\"stockCsv\":\"...\"} أو نص فيه قسمين sales: و stock:. أنا مش هخترع سرعة ولا كمية.";
  }
  const numberField = (row: Record<string, unknown>, snake: string, camel: string): number | null => {
    const value = row[snake] ?? row[camel];
    return value === undefined || value === null ? null : parseNumberText(String(value));
  };
  const vendorTerms = Array.isArray(input.vendorTerms)
    ? (input.vendorTerms as Array<Record<string, unknown>>).map(row => ({
        vendor: String(row.vendor ?? ""),
        leadTimeDays: numberField(row, "lead_time_days", "leadTimeDays"),
        packSize: numberField(row, "pack_size", "packSize"),
        moqUnits: numberField(row, "moq_units", "moqUnits"),
        moqAmountEgp: numberField(row, "moq_amount_egp", "moqAmountEgp"),
      })).filter(term => term.vendor && [term.leadTimeDays, term.packSize, term.moqUnits, term.moqAmountEgp].some(value => value !== null))
    : undefined;
  const hasStock = (typeof input.stockCsv === "string" && input.stockCsv.trim().length > 0)
    || (Array.isArray(input.stock) && input.stock.length > 0);
  if (!hasStock) {
    return "محتاج جرد المخزون كمان: ابعت stockCsv فيه sku و on_hand (ومعاه unit_cost و vendor و lead_time_days لو موجودين) وتاريخ الجرد as_of. من غير رصيد مفيش تغطية ولا تاريخ نفاد.";
  }
  const saved = await stageInventoryPlan(env, tenantSlug, {
    salesCsv: typeof input.salesCsv === "string" ? input.salesCsv : undefined,
    stockCsv: typeof input.stockCsv === "string" ? input.stockCsv : undefined,
    sales: Array.isArray(input.sales) ? input.sales as Array<Record<string, unknown>> : undefined,
    stock: Array.isArray(input.stock) ? input.stock as Array<Record<string, unknown>> : undefined,
    asOf: typeof input.asOf === "string" ? input.asOf : undefined,
    seasonality: Array.isArray(input.seasonality) || (input.seasonality && typeof input.seasonality === "object")
      ? input.seasonality as SeasonEntry[] | Record<string, unknown> : undefined,
    vendorTerms,
    idempotencyKey: typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined,
    now,
  });
  if (!saved.ok || !saved.plan) return "مقدرتش أجهز الخطة: " + saved.detail;
  return [
    inventorySummaryEgyptianAr(saved.plan),
    "المستند: " + saved.documentId + (saved.taskId ? " · مهمة المراجعة: " + saved.taskId : " · مهمة المراجعة محتاجة متابعة."),
    "راجع الخطة قبل أي طلب. أوامر الشراء مسودات، ومفيش إرسال من ميزان.",
  ].join("\n");
}
