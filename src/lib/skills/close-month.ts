// ============================================================================
// Close month - the four-step close chain as one signed packet
// ============================================================================
// Destination: src/lib/skills/close-month.ts
//
// The chain, in this order and no other:
//   1. month-end-prep  reconciles the ledger against the settlements and flags
//                      duplicates, missing receipts and unmatched rows;
//   2. cash-flow       projects 30/60/90 days off the month just prepared;
//   3. report-builder  turns the owner's KPI request into the month's report;
//   4. vat-eta         writes the VAT working paper and the accountant's
//                      questions (a working paper, never a tax return).
//
// Rules kept:
//   - the tenant comes from the signed session (`tenantSlug` argument), never
//     from the brief, a row or the model, and every D1 statement is scoped by
//     `tenant_slug`;
//   - a step that cannot produce its output STOPS the chain: the packet names
//     the step and the reason, later steps are marked not_run, and no number is
//     invented for them;
//   - the packet carries each sub-skill's own output object unchanged. This
//     module never re-totals, re-classifies or restates a figure;
//   - the financial year end comes from the business profile as supplied in
//     the brief. When it is absent it is "غير متاح"; the US calendar is never
//     assumed;
//   - the packet is only `ready` after an explicit owner sign-off, and only a
//     ready packet is recorded. There is no automatic approval;
//   - money is EGP with the ISO code, dates are Africa/Cairo, the document is
//     MSA and the spoken summary is Egyptian Arabic;
//   - no external write: the only write is the tenant's own D1 index row
//     (`business_documents`, kind='report') and one `company_tasks` row in
//     state `review` for distribution to the accountant.
//
// It has no runtime imports on purpose (the four steps are injected, typed by
// the existing skills), so it runs unchanged in the Worker, in `node --test`
// and in the skill's own test.

import type { SavedClosePrep, SaveCloseInput } from "./month-end-prep";
import type { CashFlowOptions, CashFlowSnapshot } from "./cash-flow";
import type { ReportBuilderResult } from "./report-builder";
import type { SavedVatPaper, SaveVatInput } from "./vat-eta";

export const CLOSE_MONTH_SKILL_ID = "close-month";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const DOCUMENT_MAX = 8000;
const LIST_CAP = 25;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface CloseMonthStatement {
  bind(...values: unknown[]): CloseMonthStatement;
  run(): Promise<{ meta?: { changes?: number } }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}
export interface CloseMonthDb {
  prepare(sql: string): CloseMonthStatement;
}
export interface CloseMonthEnv {
  DB: CloseMonthDb;
}

export class CloseMonthInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloseMonthInputError";
  }
}

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new CloseMonthInputError("invalid_tenant_slug");
}

// ---------------------------------------------------------------------------
// The four steps, as the existing skills already return them
// ---------------------------------------------------------------------------
export const CLOSE_MONTH_STEPS = ["month-end-prep", "cash-flow", "kpi-report", "vat-questions"] as const;
export type CloseMonthStepId = (typeof CLOSE_MONTH_STEPS)[number];

export const STEP_LABELS: Readonly<Record<CloseMonthStepId, string>> = Object.freeze({
  "month-end-prep": "تحضير القفل والمطابقة",
  "cash-flow": "لمحة الكاش ٣٠/٦٠/٩٠",
  "kpi-report": "تقرير المؤشرات",
  "vat-questions": "ورقة الضريبة وأسئلة المحاسب",
});

/** The four sub-skills, injected so this module stays independent of their envs. */
export interface CloseMonthSteps {
  monthEndPrep(env: CloseMonthEnv, tenantSlug: string, input: SaveCloseInput): Promise<SavedClosePrep>;
  cashFlow(env: CloseMonthEnv, tenantSlug: string, options: CashFlowOptions): Promise<CashFlowSnapshot>;
  kpiReport(env: CloseMonthEnv, tenantSlug: string, request: string, now: Date): Promise<ReportBuilderResult>;
  vatQuestions(env: CloseMonthEnv, tenantSlug: string, input: SaveVatInput): Promise<SavedVatPaper>;
}

// ---------------------------------------------------------------------------
// Packet shapes
// ---------------------------------------------------------------------------
export const PACKET_STATUSES = ["stopped", "awaiting_signoff", "ready"] as const;
export type ClosePacketStatus = (typeof PACKET_STATUSES)[number];

export type CloseKind = "monthly" | "fiscal_year" | "unknown";

export interface Period {
  from: string;
  to: string;
}

export interface CloseMonthStepRecord {
  id: CloseMonthStepId;
  label: string;
  status: "done" | "stopped" | "not_run";
  detail: string;
}

export interface CloseMonthSignOffInput {
  tenantSlug: string;
  owner: string;
  decision: "approved" | "rejected";
  note?: string;
  acknowledgedOpenItems?: boolean;
  decidedAt?: string;
}

export interface CloseMonthSignOff {
  tenantSlug: string;
  owner: string;
  decision: "approved";
  note: string | null;
  acknowledgedOpenItems: boolean;
  /** A Cairo calendar day (YYYY-MM-DD); the sign-off is a day-level decision. */
  decidedAt: string;
}

export interface CloseMonthPacket {
  tenantSlug: string;
  period: Period;
  /** MM-DD from the business profile, or null ("غير متاح"). Never assumed. */
  fiscalYearEnd: string | null;
  closeKind: CloseKind;
  preparedOn: string;
  currency: typeof CURRENCY;
  timeZone: typeof TIME_ZONE;
  status: ClosePacketStatus;
  steps: CloseMonthStepRecord[];
  stoppedAt: CloseMonthStepId | null;
  stopDetail: string | null;
  /** The four sub-skill results, exactly as they returned them. */
  close: SavedClosePrep | null;
  cash: CashFlowSnapshot | null;
  kpi: ReportBuilderResult | null;
  vat: SavedVatPaper | null;
  openItems: string[];
  signOff: CloseMonthSignOff | null;
  /** What happened to a sign-off supplied in the brief, or null. */
  signOffDetail: string | null;
  assumptions: string[];
}

export interface SignOffResult {
  ok: boolean;
  detail: string;
  packet: CloseMonthPacket;
}

// ---------------------------------------------------------------------------
// Cairo calendar (dates only; no amount is computed here)
// ---------------------------------------------------------------------------
const CAIRO_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  numberingSystem: "latn", calendar: "iso8601",
});

export function cairoToday(now: Date): string {
  const parts = CAIRO_DATE.formatToParts(now);
  const read = (type: string): string => parts.find(entry => entry.type === type)?.value ?? "";
  return read("year") + "-" + read("month") + "-" + read("day");
}

const pad = (value: number): string => String(value).padStart(2, "0");
const isoDay = (year: number, month: number, day: number): string => String(year).padStart(4, "0") + "-" + pad(month) + "-" + pad(day);

function validIsoDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const at = new Date(Date.UTC(year, month - 1, day));
  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day ? value.trim() : null;
}

/** The previous Cairo calendar month, offered for confirmation, never assumed. */
export function previousCairoMonth(now: Date): Period {
  const today = cairoToday(now);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const fromYear = month === 1 ? year - 1 : year;
  const fromMonth = month === 1 ? 12 : month - 1;
  const lastDay = new Date(Date.UTC(fromYear, fromMonth, 0)).getUTCDate();
  return { from: isoDay(fromYear, fromMonth, 1), to: isoDay(fromYear, fromMonth, lastDay) };
}

/** MM-DD from "MM-DD" or "YYYY-MM-DD"; anything else is unavailable. */
export function normalizeFiscalYearEnd(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(?:\d{4}-)?(\d{1,2})-(\d{1,2})$/u.exec(value.trim());
  if (!match) return null;
  const month = Number(match[1]), day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const at = new Date(Date.UTC(2000, month - 1, day));
  if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return null;
  return pad(month) + "-" + pad(day);
}

// ---------------------------------------------------------------------------
// Formatting: a missing value stays "غير متاح", never zero
// ---------------------------------------------------------------------------
const MONEY = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const COUNT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** The EGP prefix style the ledger skills use: "EGP 1,234.50". */
export function egpAmount(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? CURRENCY + " " + MONEY.format(value) : NOT_AVAILABLE;
}

/** The report-builder style: "1,234.50 EGP", or a plain count. */
export function metricValue(value: number | null | undefined, unit: "egp" | "count"): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return NOT_AVAILABLE;
  return unit === "egp" ? MONEY.format(value) + " " + CURRENCY : COUNT.format(value);
}

function textOrNull(value: unknown, max = 200): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text.slice(0, max) : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function hasRows(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === "string" && value.trim().length > 0;
}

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

/** The same CSV reading as vat-eta's: header row plus data rows, comma / semicolon / tab. */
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

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error ?? "خطأ غير معروف")).slice(0, 300);
}

// ---------------------------------------------------------------------------
// Brief: one JSON object carrying each step's own slice
// ---------------------------------------------------------------------------
type CloseMonthBrief = Record<string, unknown>;

function parseBrief(brief: string): CloseMonthBrief | null {
  try {
    const parsed: unknown = JSON.parse(brief);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function readPeriod(value: unknown): Period | null {
  const record = asRecord(value);
  if (!record) return null;
  const from = validIsoDay(record.from);
  const to = validIsoDay(record.to);
  return from && to && from <= to ? { from, to } : null;
}

function readSignOffInput(value: unknown, tenantSlug: string): CloseMonthSignOffInput | null {
  const record = asRecord(value);
  if (!record) return null;
  const owner = textOrNull(record.owner, 120);
  const decision = record.decision === "approved" || record.decision === "rejected" ? record.decision : null;
  if (!owner || !decision) return null;
  return {
    tenantSlug,
    owner,
    decision,
    note: textOrNull(record.note, 500) ?? undefined,
    acknowledgedOpenItems: record.acknowledged_open_items === true || record.acknowledgedOpenItems === true,
    decidedAt: validIsoDay(record.decided_at) ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Open items: everything a sub-skill flagged, quoted from its own output
// ---------------------------------------------------------------------------
function buildOpenItems(packet: CloseMonthPacket): string[] {
  const items: string[] = [];
  const prep = packet.close?.prep;
  if (prep) {
    for (const gap of prep.gaps) items.push("قفل: " + gap);
    for (const item of prep.checklist) {
      if (item.status === "needs_attention" || item.status === "unavailable") {
        items.push("قفل · " + item.label + ": " + item.detail);
      }
    }
  }
  const cash = packet.cash;
  if (cash) {
    if (!cash.openingBalance.known) items.push("كاش: الرصيد الافتتاحي " + NOT_AVAILABLE + " — التوقع بيوضح التغير الصافي بس.");
    for (const risk of cash.risks) items.push("كاش · " + risk.title + ": " + risk.detail);
    for (const row of cash.excluded) items.push("كاش · مستبعد " + row.label + ": " + row.reason);
    for (const row of cash.undated) {
      items.push("كاش · مستحق بدون تاريخ " + row.customer + " (" + (row.reference ?? NOT_AVAILABLE) + "): " + egpAmount(row.amountEgp));
    }
  }
  const kpi = packet.kpi;
  if (kpi) {
    for (const metric of kpi.execution?.metrics ?? []) {
      if (metric.available === false) items.push("تقرير · " + metric.label + ": " + (metric.reason ?? NOT_AVAILABLE));
    }
    if (kpi.saved && !kpi.saved.ok) items.push("تقرير · الحفظ: " + kpi.saved.detail);
  }
  const paper = packet.vat?.paper;
  if (paper) {
    if (paper.missingDocuments.length) {
      items.push("ضريبة: " + paper.missingDocuments.length + " مستند ناقص حقول الفاتورة الإلكترونية.");
    }
    for (const item of paper.readiness) {
      if (item.state !== "ready") items.push("ضريبة · " + item.label + ": " + item.detail);
    }
    if (paper.vat.net === null) items.push("ضريبة: صافي الضريبة " + NOT_AVAILABLE + " (طرف ناقص في الكشف).");
  }
  return [...new Set(items)];
}

function buildAssumptions(packet: CloseMonthPacket): string[] {
  const assumptions = [
    "المبالغ اسمية بالجنيه المصري (EGP)، والتواريخ بتوقيت القاهرة (Africa/Cairo).",
    packet.fiscalYearEnd === null
      ? "نهاية السنة المالية " + NOT_AVAILABLE + " (ملف المنشأة مابيحددهاش) — مفيش افتراض لتقويم ٣١ ديسمبر."
      : "نهاية السنة المالية من ملف المنشأة: " + packet.fiscalYearEnd + ".",
    packet.closeKind === "fiscal_year"
      ? "الفترة بتنتهي في نهاية السنة المالية المسجلة."
      : packet.closeKind === "monthly"
        ? "الفترة مش نهاية السنة المالية المسجلة: دي إقفال شهري."
        : "نوع الإقفال (شهري ولا سنوي) " + NOT_AVAILABLE + " لحد ما نهاية السنة المالية تتحدد.",
    "الباكيت بيجمّع مخرجات المهارات الفرعية زي ما هي: مفيش إعادة حساب ولا إعادة تصنيف ولا تعديل في الدفتر.",
    "علامات وأوراق عمل للمالك والمحاسب؛ مش مراجعة حسابات ولا استشارة ضريبية.",
    "مفيش إرسال لمصلحة الضرائب ولا لبوابة الفاتورة الإلكترونية؛ ورقة الضريبة للمراجعة بس.",
  ];
  return assumptions;
}

// ---------------------------------------------------------------------------
// The chain
// ---------------------------------------------------------------------------
function finish(packet: CloseMonthPacket): CloseMonthPacket {
  packet.openItems = buildOpenItems(packet);
  packet.assumptions = buildAssumptions(packet);
  return packet;
}

function stepIndex(id: CloseMonthStepId): number {
  return CLOSE_MONTH_STEPS.indexOf(id);
}

/**
 * Runs the four steps in order for one tenant. `brief` is the JSON the owner
 * chat prepares (see SKILL.md). A step whose output is unavailable stops the
 * chain: the packet keeps what was produced, names the step and never fills in
 * the rest.
 */
export async function runCloseMonth(
  env: CloseMonthEnv, tenantSlug: string, brief: string, now: Date, steps: CloseMonthSteps,
): Promise<CloseMonthPacket> {
  assertTenant(tenantSlug);
  const payload = parseBrief(brief);
  const period = payload ? readPeriod(payload.period) : null;
  const fiscalYearEnd = payload ? normalizeFiscalYearEnd(payload.fiscalYearEnd ?? payload.fiscal_year_end) : null;
  const packet: CloseMonthPacket = {
    tenantSlug,
    period: period ?? { from: "", to: "" },
    fiscalYearEnd,
    closeKind: fiscalYearEnd === null ? "unknown"
      : period && period.to.slice(5) === fiscalYearEnd ? "fiscal_year" : "monthly",
    preparedOn: cairoToday(now),
    currency: CURRENCY,
    timeZone: TIME_ZONE,
    status: "stopped",
    steps: [],
    stoppedAt: null,
    stopDetail: null,
    close: null,
    cash: null,
    kpi: null,
    vat: null,
    openItems: [],
    signOff: null,
    signOffDetail: null,
    assumptions: [],
  };

  const markDone = (id: CloseMonthStepId, detail: string): void => {
    packet.steps.push({ id, label: STEP_LABELS[id], status: "done", detail });
  };
  const stopAt = (id: CloseMonthStepId, detail: string): CloseMonthPacket => {
    packet.steps.push({ id, label: STEP_LABELS[id], status: "stopped", detail });
    for (const later of CLOSE_MONTH_STEPS.slice(stepIndex(id) + 1)) {
      packet.steps.push({ id: later, label: STEP_LABELS[later], status: "not_run", detail: "لم تُشغّل: السلسلة وقفت عند " + STEP_LABELS[id] });
    }
    packet.status = "stopped";
    packet.stoppedAt = id;
    packet.stopDetail = detail;
    return finish(packet);
  };

  if (!payload) {
    return stopAt("month-end-prep",
      "الطلب لازم يكون JSON منظم: {\"period\":{\"from\":\"YYYY-MM-DD\",\"to\":\"YYYY-MM-DD\"},\"ledger\":…,\"settlements\":…}. الشهر السابق المقترح: " +
      previousCairoMonth(now).from + " إلى " + previousCairoMonth(now).to + " — أكده وأعيد الطلب.");
  }
  if (!period) {
    const suggested = previousCairoMonth(now);
    return stopAt("month-end-prep",
      "الفترة مطلوبة بصيغة YYYY-MM-DD (من/إلى). الشهر الميلادي السابق المقترح: " + suggested.from + " إلى " + suggested.to + " — أكده قبل التشغيل.");
  }
  const ledger = payload.ledger ?? payload.ledgerCsv;
  if (!hasRows(ledger)) {
    return stopAt("month-end-prep",
      "الدفتر مطلوب: ارفع تصدير CSV من دفترة أو أي نظام محاسبة. من غير دفتر مفيش إقفال.");
  }

  // 1. Close and reconcile. This step owns the numbers.
  let close: SavedClosePrep;
  try {
    close = await steps.monthEndPrep(env, tenantSlug, {
      period,
      ledger: ledger as SaveCloseInput["ledger"],
      settlements: (payload.settlements ?? payload.settlementsCsv) as SaveCloseInput["settlements"],
      receipts: (payload.receipts ?? payload.receiptsCsv) as SaveCloseInput["receipts"],
      balances: payload.balances as SaveCloseInput["balances"],
      attention: payload.attention as SaveCloseInput["attention"],
      thresholds: payload.thresholds as SaveCloseInput["thresholds"],
      idempotencyKey: textOrNull(payload.idempotencyKey, 512) ?? undefined,
      now,
    });
  } catch (error) {
    return stopAt("month-end-prep", "تحضير القفل فشل: " + messageOf(error));
  }
  if (!close.ok || !close.prep) {
    return stopAt("month-end-prep", "تحضير القفل " + NOT_AVAILABLE + ": " + close.detail);
  }
  packet.close = close;
  markDone("month-end-prep", close.detail);

  // 2. Forecast off the prepared month. Read-only: no gate of its own.
  const cashBrief = asRecord(payload.cash) ?? {};
  try {
    packet.cash = await steps.cashFlow(env, tenantSlug, {
      ...(cashBrief as Omit<CashFlowOptions, "asOf"> & { asOf?: CashFlowOptions["asOf"] }),
      asOf: (cashBrief.asOf as CashFlowOptions["asOf"] | undefined) ?? period.to,
    });
  } catch (error) {
    return stopAt("cash-flow", "لمحة الكاش فشلت: " + messageOf(error));
  }
  markDone("cash-flow", "التوقع من " + packet.cash.asOf + " للأفق " + packet.cash.horizon + ".");

  // 3. The KPI report: the owner's request, drafted deterministically.
  const kpiBrief = typeof payload.kpi === "string" ? { request: payload.kpi } : asRecord(payload.kpi) ?? {};
  const kpiRequest = textOrNull(kpiBrief.request, 1500);
  if (!kpiRequest) {
    return stopAt("kpi-report",
      "طلب التقرير مطلوب في kpi.request — مثال: «تقرير شهري لعدد الطلبات والمكالمات والمهام».");
  }
  let kpi: ReportBuilderResult;
  try {
    kpi = await steps.kpiReport(env, tenantSlug, kpiRequest, now);
  } catch (error) {
    return stopAt("kpi-report", "تقرير المؤشرات فشل: " + messageOf(error));
  }
  if (!kpi.ok || !kpi.document || !kpi.execution) {
    return stopAt("kpi-report", "تقرير المؤشرات " + NOT_AVAILABLE + ": " + (kpi.question ?? "التقرير ما اتولدش."));
  }
  packet.kpi = kpi;
  markDone("kpi-report", kpi.definition ? "التقرير " + kpi.definition.name + " (" + kpi.definition.id + ")." : "التقرير اتولد.");

  // 4. VAT working paper and the accountant's questions. Never a return.
  const vatBrief = asRecord(payload.vat) ?? {};
  const sales = vatBrief.sales ?? vatBrief.salesCsv;
  const purchases = vatBrief.purchases ?? vatBrief.purchasesCsv;
  if (!hasRows(sales) && !hasRows(purchases)) {
    return stopAt("vat-questions",
      "كشف المبيعات والمشتريات مطلوب لورقة الضريبة (vat.sales / vat.purchases) — الورقة مابتخترعش أرقام.");
  }
  const salesRows = (typeof sales === "string" ? parseCsv(sales) : sales ?? []) as SaveVatInput["sales"];
  const purchasesRows = (typeof purchases === "string" ? parseCsv(purchases) : purchases ?? []) as SaveVatInput["purchases"];
  let vat: SavedVatPaper;
  try {
    vat = await steps.vatQuestions(env, tenantSlug, {
      period,
      taxpayer: vatBrief.taxpayer as SaveVatInput["taxpayer"],
      sales: salesRows,
      purchases: purchasesRows,
      idempotencyKey: textOrNull(payload.idempotencyKey, 512) ?? undefined,
      now,
    });
  } catch (error) {
    return stopAt("vat-questions", "ورقة الضريبة فشلت: " + messageOf(error));
  }
  if (!vat.ok || !vat.paper) {
    return stopAt("vat-questions", "ورقة الضريبة " + NOT_AVAILABLE + ": " + vat.detail);
  }
  packet.vat = vat;
  markDone("vat-questions", vat.detail);

  packet.status = "awaiting_signoff";
  finish(packet);

  // An explicit sign-off carried in the brief is applied, never assumed.
  if (payload.signoff !== undefined && payload.signoff !== null) {
    const signOff = readSignOffInput(payload.signoff, tenantSlug);
    if (!signOff) {
      packet.signOffDetail = "صيغة الاعتماد غير مفهومة: {owner, decision:\"approved\", acknowledged_open_items?: true}.";
    } else {
      const result = signOffCloseMonth(packet, signOff);
      packet.signOffDetail = result.detail;
      if (result.ok) {
        packet.status = result.packet.status;
        packet.signOff = result.packet.signOff;
      }
    }
  }
  return packet;
}

// ---------------------------------------------------------------------------
// Sign-off: explicit, tenant-scoped, and the only path to `ready`
// ---------------------------------------------------------------------------
export function signOffCloseMonth(packet: CloseMonthPacket, input: CloseMonthSignOffInput): SignOffResult {
  const same = (detail: string): SignOffResult => ({ ok: false, detail, packet });
  if (!TENANT_SLUG_PATTERN.test(String(input.tenantSlug ?? ""))) return same("invalid_tenant_slug");
  if (input.tenantSlug !== packet.tenantSlug) return same("منشأة أخرى: مرفوض. الاعتماد لمنشأة الباكيت بس (" + packet.tenantSlug + ").");
  if (packet.status === "ready") return { ok: true, detail: "الباكيت معتمد بالفعل.", packet };
  if (packet.status === "stopped") {
    return same("السلسلة واقفة عند " + (packet.stoppedAt ? STEP_LABELS[packet.stoppedAt] : NOT_AVAILABLE) + ": " + (packet.stopDetail ?? NOT_AVAILABLE) + ". مفيش اعتماد لباكيت ناقص.");
  }
  const owner = textOrNull(input.owner, 120);
  if (!owner) return same("اسم المعتمد مطلوب.");
  if (input.decision !== "approved") {
    return same("الباكيت مرفوض. البنود المفتوحة تفضل للمراجعة ومفيش اعتماد مسجل.");
  }
  if (packet.openItems.length && input.acknowledgedOpenItems !== true) {
    return same("فيه " + packet.openItems.length + " بند مفتوح. راجعها؛ لو موافق على تخطيها قولها صريح (acknowledged_open_items) قبل الاعتماد.");
  }
  const signOff: CloseMonthSignOff = {
    tenantSlug: packet.tenantSlug,
    owner,
    decision: "approved",
    note: textOrNull(input.note, 500),
    acknowledgedOpenItems: input.acknowledgedOpenItems === true,
    decidedAt: input.decidedAt ?? packet.preparedOn,
  };
  return {
    ok: true,
    detail: "تم اعتماد الباكيت من " + owner + ". الاعتماد مش تعديل في الدفتر ولا إذن بإرسال حاجة للمصلحة.",
    packet: { ...packet, status: "ready", signOff },
  };
}

// ---------------------------------------------------------------------------
// Rendering (MSA for the document, Egyptian Arabic for speech)
// ---------------------------------------------------------------------------
const STATUS_LABELS: Readonly<Record<ClosePacketStatus, string>> = Object.freeze({
  stopped: "متوقف",
  awaiting_signoff: "بانتظار اعتماد المالك",
  ready: "جاهز (معتمد)",
});

const CLOSE_KIND_LABELS: Readonly<Record<CloseKind, string>> = Object.freeze({
  monthly: "إقفال شهري",
  fiscal_year: "إقفال السنة المالية",
  unknown: "إقفال الفترة (نهاية السنة المالية " + NOT_AVAILABLE + ")",
});

const STEP_STATUS_LABELS: Readonly<Record<CloseMonthStepRecord["status"], string>> = Object.freeze({
  done: "تم",
  stopped: "متوقف",
  not_run: "لم تُشغّل",
});

function cappedLines(lines: string[], cap = LIST_CAP): string[] {
  if (lines.length <= cap) return lines;
  return [...lines.slice(0, cap), "وغيرها " + (lines.length - cap) + " بنود."];
}

export function renderClosePacket(packet: CloseMonthPacket): string {
  const out: string[] = [];
  out.push("# باكيت إقفال الشهر " + (packet.period.from || NOT_AVAILABLE) + " إلى " + (packet.period.to || NOT_AVAILABLE), "");
  out.push("- المنشأة: " + packet.tenantSlug);
  out.push("- الفترة: " + (packet.period.from || NOT_AVAILABLE) + " إلى " + (packet.period.to || NOT_AVAILABLE) + " (توقيت القاهرة Africa/Cairo)");
  out.push("- نهاية السنة المالية: " + (packet.fiscalYearEnd ?? NOT_AVAILABLE + " (من ملف المنشأة؛ مفيش افتراض لتقويم أمريكي)") + " · " + CLOSE_KIND_LABELS[packet.closeKind]);
  out.push("- تاريخ الإعداد: " + packet.preparedOn);
  out.push("- العملة: EGP (الجنيه المصري)");
  out.push("- الحالة: " + STATUS_LABELS[packet.status] +
    (packet.status === "stopped" && packet.stoppedAt ? " عند " + STEP_LABELS[packet.stoppedAt] : "") +
    (packet.status === "ready" && packet.signOff ? " من " + packet.signOff.owner : ""), "");

  out.push("## خطوات السلسلة", "");
  out.push("| # | الخطوة | الحالة | التفاصيل |", "|---|---|---|---|");
  packet.steps.forEach((step, index) => {
    out.push("| " + (index + 1) + " | " + step.label + " (`" + step.id + "`) | " + STEP_STATUS_LABELS[step.status] + " | " + step.detail.replace(/\|/gu, "/") + " |");
  });
  out.push("");
  if (packet.stopDetail) out.push("**سبب التوقف:** " + packet.stopDetail, "");

  const prep = packet.close?.prep;
  if (prep) {
    out.push("## ١) تحضير القفل والمطابقة (month-end-prep)", "");
    out.push("- المستند: " + (packet.close?.documentId ?? NOT_AVAILABLE) + " · مهمة المراجعة: " + (packet.close?.reviewTaskId ?? NOT_AVAILABLE));
    out.push("", "| البند | العدد |", "|---|---|");
    const counts = prep.counts;
    for (const [label, value] of [
      ["سطور الدفتر", counts.ledgerRows],
      ["تسويات/كشف", counts.settlements],
      ["مطابقات", counts.matched],
      ["فروق مبلغ", counts.amountDifferences],
      ["تواريخ بعيدة", counts.dateMismatches],
      ["ناقص في الدفتر", counts.missingInLedger],
      ["ناقص في الكشف", counts.missingInSettlement],
      ["أزواج ممكن تكون مكررة", counts.duplicatePairs],
      ["إيصالات ناقصة", counts.receiptsMissing],
      ["إيصالات غير مؤكدة", counts.receiptsUnverified],
      ["سطور مستبعدة", counts.excludedRows],
      ["سطور بلا مبلغ", counts.rowsWithoutAmount],
    ] as Array<[string, number]>) {
      out.push("| " + label + " | " + COUNT.format(value) + " |");
    }
    out.push("", "- رصيد الكشف: " + prep.balances.detail +
      (prep.balances.delta === null ? "" : " · الفرق " + egpAmount(prep.balances.delta)) + ".");
    out.push("", "### الفجوات المسمّاة", "");
    if (!prep.gaps.length) out.push("لا توجد فجوات مسمّاة.");
    else for (const gap of cappedLines(prep.gaps)) out.push("- " + gap);
    out.push("");
  }

  if (packet.cash) {
    const cash = packet.cash;
    out.push("## ٢) لمحة الكاش ٣٠/٦٠/٩٠ (cash-flow)", "");
    out.push("- تاريخ التوقع: " + cash.asOf + " · الأفق: " + cash.horizon);
    out.push("- الرصيد الافتتاحي: " + cash.openingBalance.display);
    out.push("", "| النافذة | الصافي | النطاق | الرصيد المتوقع | الثقة |", "|---|---|---|---|---|");
    for (const window of cash.windows) {
      out.push("| " + window.days + " يوم (" + window.from + " → " + window.to + ") | " + window.netDisplay + " | " + window.rangeDisplay + " | " + window.cashOnHandDisplay + " | " + window.confidenceLabel + " |");
    }
    out.push("", "### أخطار مرصودة", "");
    if (!cash.risks.length) out.push("لا توجد أخطار مرصودة.");
    else for (const risk of cappedLines(cash.risks.map(risk => "[" + (risk.severity === "high" ? "عالي" : risk.severity === "medium" ? "متوسط" : "منخفض") + "] " + risk.title + ": " + risk.detail))) out.push("- " + risk);
    out.push("", "### المرتبات", "", cash.payrollAnswer.document, "");
  }

  if (packet.kpi) {
    const kpi = packet.kpi;
    out.push("## ٣) تقرير المؤشرات (report-builder)", "");
    out.push("- التقرير: " + (kpi.definition?.name ?? NOT_AVAILABLE) + " · التعريف: " + (kpi.definition?.id ?? NOT_AVAILABLE));
    out.push("- الحفظ: " + (kpi.saved ? kpi.saved.detail : NOT_AVAILABLE));
    out.push("", "| المقياس | الإجمالي | الفترة السابقة | المصدر |", "|---|---|---|---|");
    for (const metric of kpi.execution?.metrics ?? []) {
      out.push("| " + metric.label + " | " + metricValue(metric.total, metric.unit) + " | " +
        metricValue(metric.prior_total, metric.unit) + " | " + metric.source_label + " |");
    }
    out.push("", "النص الكامل للتقرير محفوظ في تعريف التقرير، وكل رقم فيه من المصدر المذكور.", "");
  }

  if (packet.vat?.paper) {
    const paper = packet.vat.paper;
    out.push("## ٤) ورقة الضريبة وأسئلة المحاسب (vat-eta)", "");
    out.push("- المستند: " + (packet.vat.documentId ?? NOT_AVAILABLE) + " · مهمة المراجعة: " + (packet.vat.reviewTaskId ?? NOT_AVAILABLE));
    out.push("- ضريبة المخرجات: " + egpAmount(paper.vat.output) + (paper.vat.outputPartial ? " (ناقصة: سطور بلا ضريبة)" : "") +
      " · المدخلات: " + egpAmount(paper.vat.input) + (paper.vat.inputPartial ? " (ناقصة: سطور بلا ضريبة)" : "") +
      " · الصافي: " + egpAmount(paper.vat.net));
    out.push("- مستندات ناقصة حقول المصلحة: " + COUNT.format(paper.missingDocuments.length));
    out.push("", "### أسئلة للمحاسب", "");
    const questions = paper.questions.map((question, index) => (index + 1) + ". (" + question.topic + ") " + question.question);
    for (const question of cappedLines(questions)) out.push(question);
    out.push("", "الورقة ورقة عمل للمراجعة؛ الإقرار يقدمه المحاسب من بوابة المصلحة، وميزان مابيرسلش حاجة.", "");
  }

  out.push("## البنود المفتوحة", "");
  if (!packet.openItems.length) out.push("لا توجد بنود مفتوحة.");
  else for (const item of cappedLines(packet.openItems)) out.push("- " + item);
  out.push("");

  out.push("## الاعتماد", "");
  if (packet.signOff) {
    out.push("- اعتمد: " + packet.signOff.owner + " في " + packet.signOff.decidedAt);
    if (packet.signOff.note) out.push("- ملاحظة: " + packet.signOff.note);
    out.push("- البنود المفتوحة: " + (packet.openItems.length
      ? "اللي اعتمدها المالك: " + (packet.signOff.acknowledgedOpenItems ? packet.openItems.length : 0) + " من " + packet.openItems.length
      : "مفيش"));
  } else {
    out.push("- الحالة: بانتظار اعتماد المالك الصريح. مفيش اعتماد تلقائي.");
    out.push("- لو موافق قول «اعتمد الباكيت» بعد ما تراجع البنود المفتوحة.");
  }
  out.push("- الاعتماد مش تعديل في الدفتر، ولا إذن بإرسال أي حاجة لمصلحة الضرائب.", "");

  out.push("## حدود الباكيت", "");
  for (const line of packet.assumptions) out.push("- " + line);
  return out.join("\n");
}

export function closePacketSummaryEgyptianAr(packet: CloseMonthPacket): string {
  const period = packet.period.from && packet.period.to ? packet.period.from + " إلى " + packet.period.to : NOT_AVAILABLE;
  if (packet.status === "stopped") {
    return "إقفال " + period + " مكملش: وقف عند " + (packet.stoppedAt ? STEP_LABELS[packet.stoppedAt] : NOT_AVAILABLE) +
      " — " + (packet.stopDetail ?? NOT_AVAILABLE) + ". اللي خلص قبلها موجود في الباكيت، ومفيش خطوة بعدها اتنفذت.";
  }
  const prep = packet.close?.prep;
  const closePart = prep
    ? "قفل: " + prep.counts.amountDifferences + " فرق مبلغ، " + prep.counts.missingInLedger + " ناقص في الدفتر، " + prep.counts.receiptsMissing + " إيصال ناقص."
    : "قفل: " + NOT_AVAILABLE + ".";
  const firstWindow = packet.cash?.windows[0];
  const cashPart = firstWindow
    ? "كاش ٣٠ يوم: الصافي " + firstWindow.netDisplay + "."
    : "كاش: " + NOT_AVAILABLE + ".";
  const vatPart = packet.vat?.paper
    ? "ضريبة: " + packet.vat.paper.questions.length + " سؤال للمحاسب."
    : "ضريبة: " + NOT_AVAILABLE + ".";
  if (packet.status === "ready") {
    return "باكيت إقفال " + period + " معتمد من " + (packet.signOff?.owner ?? NOT_AVAILABLE) + " وجاهز. " +
      closePart + " " + cashPart + " " + vatPart + " الاعتماد مش تعديل في الدفتر.";
  }
  return "باكيت إقفال " + period + " جاهز للمراجعة. " + closePart + " " + cashPart + " " + vatPart +
    " فيه " + packet.openItems.length + " بند مفتوح. راجعه، ولو موافق قول «اعتمد الباكيت».";
}

// ---------------------------------------------------------------------------
// Persistence: document index + a distribution-review task. No external write.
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

export interface CloseMonthDocumentRow {
  id: string;
  kind: string;
  title: string;
  reference: string | null;
  created_at: number;
}

/** Tenant-scoped read of the document index (business-core `business_documents`). */
export async function readCloseMonthDocuments(env: CloseMonthEnv, tenantSlug: string, limit = 100): Promise<CloseMonthDocumentRow[]> {
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return [];
  const capped = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  try {
    const rows = await env.DB.prepare(
      "SELECT id,kind,title,reference,created_at FROM business_documents WHERE tenant_slug=? ORDER BY created_at DESC,id LIMIT ?",
    ).bind(tenantSlug, capped).all<CloseMonthDocumentRow>();
    return rows.results;
  } catch {
    // Migration 025 may not be applied: the index is then simply unavailable.
    return [];
  }
}

export interface CloseMonthReceipt {
  ok: boolean;
  detail: string;
  status: "recorded" | "not_recorded";
  /** Always false. Nothing in this skill writes outside the tenant's D1. */
  externalWrite: false;
  documentId?: string;
  reference?: string;
  /** The distribution-review task; null when it was not queued. */
  reviewTaskId?: string | null;
  verified?: boolean;
}

/**
 * Records a signed packet: one document index row and one review task for the
 * owner and accountant. The task is a request to review distribution; this
 * module never approves it, and nothing is sent.
 */
export async function recordCloseMonthPacket(env: CloseMonthEnv, tenantSlug: string, packet: CloseMonthPacket): Promise<CloseMonthReceipt> {
  const fail = (detail: string): CloseMonthReceipt => ({ ok: false, detail, status: "not_recorded", externalWrite: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  if (packet.tenantSlug !== tenantSlug) return fail("الباكيت لمنشأة تانية: مرفوض.");
  if (packet.status !== "ready" || !packet.signOff) return fail("الاعتماد مطلوب قبل تسجيل الباكيت: مفيش باكيت غير معتمد بيتسجل.");
  if (packet.signOff.tenantSlug !== tenantSlug) return fail("اعتماد الباكيت لمنشأة تانية: مرفوض.");

  const text = renderClosePacket(packet);
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug, period: packet.period,
    steps: packet.steps.map(step => [step.id, step.status]),
    signOff: { owner: packet.signOff.owner, decidedAt: packet.signOff.decidedAt },
  }));
  const documentId = await derivedId("doc-", "close-month-packet-v1", tenantSlug, fingerprint);
  const reference = ("close:" + packet.period.from + ".." + packet.period.to + ";packet:" + documentId).slice(0, 256);
  const title = ("باكيت إقفال الشهر " + packet.period.from + " إلى " + packet.period.to).slice(0, 200);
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

  const reviewTaskId = "owner-" + await sha256Hex(JSON.stringify(["close-month-review-v1", tenantSlug, documentId]));
  const brief = ("مراجعة باكيت إقفال الشهر " + packet.period.from + " إلى " + packet.period.to +
    " وتوزيعه على المحاسب بعد اعتماد المالك. الباكيت معتمد من " + packet.signOff.owner +
    "؛ اعتماد المهمة معناه السماح بالتوزيع، مش تعديل في الدفتر ولا إرسال للمصلحة.").slice(0, 1000);
  const result = text.length > DOCUMENT_MAX
    ? text.slice(0, DOCUMENT_MAX - 80) + "\n… (النص الكامل في المستند " + documentId + ")"
    : text;
  let queued: string | null = null;
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(reviewTaskId, tenantSlug, CLOSE_MONTH_SKILL_ID, brief, result, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(reviewTaskId, tenantSlug).first<{ state: string }>();
    if (task?.state === "review") queued = reviewTaskId;
  } catch {
    queued = null;
  }

  return {
    ok: true,
    detail: queued
      ? "الباكيت المعتمد اتسجل؛ مهمة مراجعة التوزيع على المحاسب في الانتظار. مفيش أي تعديل في الدفتر ولا كتابة خارج ميزان."
      : "الباكيت المعتمد اتسجل؛ مهمة المراجعة ماتسجلتش. مفيش أي تعديل في الدفتر ولا كتابة خارج ميزان.",
    status: "recorded",
    externalWrite: false,
    documentId,
    reference,
    reviewTaskId: queued,
    verified: true,
  };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const closeMonthLabel: readonly [string, string] = [
  "باكيت إقفال الشهر",
  "سلسلة الإقفال بالترتيب: تحضير القفل والمطابقة، ثم لمحة الكاش ٣٠/٦٠/٩٠، ثم تقرير المؤشرات، ثم أسئلة ورقة الضريبة؛ باكيت واحد باعتماد المالك، بدون تعديل في الدفتر ولا إرسال للمصلحة.",
];

/** The text entry: runs the chain, and records the packet only when it is signed off. */
export async function runCloseMonthSkill(
  env: CloseMonthEnv, tenantSlug: string, brief: string, now: Date, steps: CloseMonthSteps,
): Promise<string> {
  const packet = await runCloseMonth(env, tenantSlug, brief, now, steps);
  const summary = closePacketSummaryEgyptianAr(packet);
  if (packet.status === "ready") {
    const receipt = await recordCloseMonthPacket(env, tenantSlug, packet);
    return [summary, "", "- " + receipt.detail].join("\n");
  }
  const document = renderClosePacket(packet);
  const body = document.length > DOCUMENT_MAX
    ? document.slice(0, DOCUMENT_MAX - 60) + "\n… (الباكيت اتقطع عند الحد؛ التفاصيل في مهام المهارات الفرعية)"
    : document;
  return [summary, "", body].join("\n");
}
