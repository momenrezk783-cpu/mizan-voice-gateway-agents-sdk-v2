// ============================================================================
// Contract review - an owner-side risk read of a contract, in Egypt
// ============================================================================
// Destination: src/lib/skills/contract-review.ts
//
// What it does, from the contract text the owner supplies and nothing else:
//   1. splits the document into its clauses and reads the core fields -
//      parties, term, payment, renewal, termination, liability, indemnity,
//      governing law, penalties, warranties and confidentiality;
//   2. flags risks by severity, each with the exact clause quoted verbatim
//      from the source (never a paraphrase presented as a quote);
//   3. lists the protections the contract is silent on;
//   4. names every unreadable section: its fields are "غير متاح" and are
//      never guessed or filled in;
//   5. writes an owner summary in Egyptian Arabic, an MSA review document
//      and an MSA redline list, ending with an explicit
//      "not legal advice - consult a lawyer" line.
//
// It is NOT a lawyer: it never cites a law article, never says which law
// governs a contract that does not say so, and never sends or signs
// anything. Electronic signature is a handoff to a provider licensed by
// ITIDA (Law 15/2004 and the executive regulations amended by Decree
// 467/2024), never something this module does.
//
// Rules kept:
//   - every D1 statement is tenant-scoped with tenant_slug from the caller,
//     never from the contract or the model;
//   - a value that is not in the document is null and renders "غير متاح";
//     it is never assumed, and an absent clause is never read as Egyptian;
//   - quotes are verbatim slices of the source, and numbers come only from
//     the quoted text;
//   - money keeps its currency: EGP amounts carry the ISO code, other
//     currencies are named and never converted;
//   - dates are Africa/Cairo; the document is MSA, the spoken summary
//     Egyptian Arabic;
//   - no external write: the only writes are the tenant's own D1 index row
//     (business_documents, kind='report') and one company_tasks row in
//     state 'review'. Nothing is sent to the counterparty.
//
// It has no runtime imports on purpose: it runs unchanged in the Worker, in
// `node --test`, and in the skill's own test.

export const CONTRACT_REVIEW_SKILL_ID = "contract-review";
export const NOT_AVAILABLE = "غير متاح";
export const CURRENCY = "EGP";
export const TIME_ZONE = "Africa/Cairo";
export const REVIEW_STATUS = "prepared_for_review";
export const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;
export const LEGAL_DISCLAIMER =
  "ليست استشارة قانونية: دي قراءة أعمال للعقد، مش رأي قانوني. استشر محاميًا قبل التوقيع أو أي قرار ملزم.";

const DOCUMENT_MAX = 12000;
const QUOTE_MAX = 1200;
const RENDER_QUOTE_MAX = 600;
const MAX_CONTRACT_CHARS = 120000;
const MIN_CONTRACT_CHARS = 40;
const LIST_CAP = 30;

// ---------------------------------------------------------------------------
// Minimal structural D1 surface (a real D1Database is assignable to it)
// ---------------------------------------------------------------------------
export interface ContractStatement {
  bind(...values: unknown[]): {
    run(): Promise<{ meta?: { changes?: number } }>;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  };
}
export interface ContractDb {
  prepare(sql: string): ContractStatement;
}
export interface ContractEnv {
  DB: ContractDb;
}

export class ContractInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractInputError";
  }
}

function assertTenant(slug: string): void {
  if (typeof slug !== "string" || !TENANT_SLUG_PATTERN.test(slug)) throw new ContractInputError("invalid_tenant_slug");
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
  text = text.replace(/(?:EGP|L\.E\.|LE|ج\.م|جنيه(?:\s+مصري)?|USD|\$|دولار)/giu, "");
  text = text.replace(/\u066B/gu, ".");
  text = text.replace(/[\s,\u066C\u00A0]/gu, "");
  if (!/^-?\d+(?:\.\d+)?$/u.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? sign * parsed : null;
}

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

// ---------------------------------------------------------------------------
// Unreadable text
// ---------------------------------------------------------------------------
// A section is unreadable when the text itself says so, or when it carries the
// damage an incomplete extraction leaves behind. An unreadable section is
// never mined: no field, no number and no quote comes out of it.
const UNREADABLE_MARKERS: RegExp[] = [
  /\[\s*(?:صفحة|جزء|قسم|بند|نص|ملحق)?\s*(?:غير\s+مقروء|غير\s+واضح|غير\s+مكتمل|unreadable|illegible|not\s+readable|image[-\s]?only|ocr\s+failed|truncated)[^\]]*\]/iu,
  /\(\s*(?:صفحة|page)\s*(?:غير\s+مقروءة|unreadable|مفقودة|missing)\s*\)/iu,
  /(?:^|\n)\s*(?:\.{3}|…)\s*(?:غير\s+مقروء|unreadable)/iu,
  /(?:تعذر|لم\s+يتمكن|مش\s+قادر)\s+(?:على\s+)?(?:قراءة|استخراج)\s+(?:النص|الصفحة|المستند)/iu,
];

export function isUnreadableText(text: string): boolean {
  const value = String(text ?? "");
  if (!value) return false;
  const damaged = (value.match(/\uFFFD/gu) ?? []).length;
  if (damaged >= 3) return true;
  if (damaged > 0 && damaged / value.length >= 0.02) return true;
  return UNREADABLE_MARKERS.some(pattern => pattern.test(value));
}

function unreadableReason(text: string): string {
  if (/\uFFFD/u.test(text)) return "النص فيه حروف تالفة أو مفقودة (استخراج غير مكتمل)";
  for (const pattern of UNREADABLE_MARKERS) {
    const match = pattern.exec(text);
    if (match) return "النص نفسه فيه علامة: " + match[0].replace(/\s+/gu, " ").trim().slice(0, 120);
  }
  return "محتوى غير مقروء";
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------
export interface ContractSection {
  id: string;
  heading: string;
  /** Verbatim source text of the section, heading line included. */
  text: string;
  line: number;
  unreadable: boolean;
}

const NUMBERED_HEADING = /^(\d{1,2}(?:\.\d{1,3}){0,3})\s*[.)\-:]\s*(.*)$/u;
const ARTICLE_HEADING = /^(?:المادة|مادة)\s*(?:رقم\s*)?[([\s]*([0-9\u0660-\u0669]+)[)\]]?\s*(.*)$/u;
const WORD_HEADING = /^(?:البند|القسم|الملحق|الجدول|الفقرة|Article|Section|Clause|Schedule|Exhibit|Appendix|Annex)\s+([A-Za-z0-9\u0660-\u0669.\-]{1,20})\s*(.*)$/iu;
const CAPS_HEADING = /^[A-Z][A-Z0-9 ,.&'’/()\-]{6,80}$/u;

function headingOf(line: string): { id: string; heading: string } | null {
  const text = line.trim();
  if (!text) return null;
  const numbered = NUMBERED_HEADING.exec(text);
  if (numbered && (numbered[2].length > 0 || numbered[1].includes("."))) return { id: numbered[1], heading: text };
  const article = ARTICLE_HEADING.exec(text);
  if (article) return { id: "المادة " + normalizeDigitsText(article[1]), heading: text };
  const word = WORD_HEADING.exec(text);
  if (word) return { id: text.split(/\s+/u).slice(0, 2).join(" "), heading: text };
  if (CAPS_HEADING.test(text) && !/[.!?]$/u.test(text)) return { id: text.slice(0, 24), heading: text };
  return null;
}

export function splitSections(text: string): ContractSection[] {
  const lines = String(text ?? "").replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").split("\n");
  const sections: ContractSection[] = [];
  const used = new Map<string, number>();
  let current: { id: string; heading: string; lines: string[]; line: number } | null = null;
  const uniqueId = (base: string): string => {
    const seen = used.get(base) ?? 0;
    used.set(base, seen + 1);
    return seen === 0 ? base : base + "~" + (seen + 1);
  };
  const push = (): void => {
    if (!current) return;
    const body = current.lines.join("\n").trim();
    if (!body) { current = null; return; }
    sections.push({
      id: current.id, heading: current.heading, text: body, line: current.line,
      unreadable: isUnreadableText(body),
    });
    current = null;
  };
  lines.forEach((line, index) => {
    const heading = headingOf(line);
    if (heading) {
      push();
      current = { id: uniqueId(heading.id), heading: heading.heading, lines: [line], line: index + 1 };
    } else {
      if (!current) current = { id: uniqueId("p" + (index + 1)), heading: "", lines: [], line: index + 1 };
      current.lines.push(line);
    }
  });
  push();
  return sections;
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------
export const FIELD_KEYS = [
  "parties", "term", "payment", "renewal", "termination", "liability",
  "indemnity", "governing_law", "penalties", "warranty", "confidentiality",
] as const;
export type FieldKey = typeof FIELD_KEYS[number];

export type FieldStatus = "found" | "missing" | "unavailable";

export interface NumberRead {
  /** The matched text, verbatim from the quote. */
  raw: string;
  value: number | null;
  unit: string | null;
  /** ISO code of the currency written around the amount, or null. Never converted. */
  currency?: string | null;
}

export interface FieldRead {
  key: FieldKey;
  label_ar: string;
  status: FieldStatus;
  /** Verbatim clause text when found; null otherwise. Never a paraphrase. */
  quote: string | null;
  quoteTruncated?: boolean;
  clause: string | null;
  line: number | null;
  /** A short value read from the quote (days, jurisdiction ...), or null. */
  value: string | null;
  numbers: NumberRead[];
  note: string | null;
}

interface FieldSpec {
  key: FieldKey;
  label_ar: string;
  patterns: RegExp[];
  prefer?: RegExp;
}

const FIELD_SPECS: FieldSpec[] = [
  { key: "parties", label_ar: "الأطراف", patterns: [/الأطراف|الطرف\s+الأول|الطرف\s+الثاني|بين\s+كل\s+من/iu, /\bparties\b|\bbetween\b|\bparty\s+[ab]\b/iu],
    prefer: /الطرف\s+الأول[\s\S]{0,400}الطرف\s+الثاني|الطرف\s+الثاني[\s\S]{0,400}الطرف\s+الأول|بين\s+كل\s+من|\bbetween\b/iu },
  { key: "term", label_ar: "المدة", patterns: [/مدة\s+(?:العقد|الاتفاق|الاتفاقية|الخدمة|التعاقد)/u, /\bterm\b|\bduration\b|\beffective date\b/iu],
    prefer: /مدة\s+(?:العقد|الاتفاق|الاتفاقية|الخدمة)/u },
  { key: "payment", label_ar: "الدفع", patterns: [/الدفع|السداد|المقابل\s+المالي|قيمة\s+الخدمات|الفاتورة/u, /\bpayment\b|\binvoice\b|\bfees?\b/iu],
    prefer: /السداد|الدفع|payment/iu },
  { key: "renewal", label_ar: "التجديد", patterns: [/التجديد|يتجدد|تتجدد|تجديد\s+تلقائي/u, /\brenewal\b|\brenew\b|\bauto-?renew/iu] },
  { key: "termination", label_ar: "الإنهاء", patterns: [/الإنهاء|الفسخ|إلغاء\s+العقد|إنهاء\s+العقد/u, /\bterminat(?:ion|e)\b|\bcancel(?:lation)?\b/iu] },
  { key: "liability", label_ar: "المسؤولية", patterns: [/المسؤولية|مسؤول/u, /\bliabilit(?:y|ies)\b|\bliable\b/iu] },
  { key: "indemnity", label_ar: "التعويض", patterns: [/التعويض|يعوّ?ض|تعويض/u, /\bindemnif|\bindemnit/iu] },
  { key: "governing_law", label_ar: "القانون الحاكم", patterns: [/القانون\s+(?:الحاكم|الواجب|المطب[ّق]|المطبق)/u, /يخضع[\s\S]{0,60}قانون/u, /\bgoverning\s+law\b|\bgoverned\s+by\b|\bjurisdiction\b|\barbitration\b/iu],
    prefer: /القانون\s+(?:الحاكم|الواجب)|governing\s+law|governed\s+by/iu },
  { key: "penalties", label_ar: "الغرامات", patterns: [/غرامة|شرط\s+جزائي|تعويض\s+اتفاقي|فايدة\s+تأخير|فائدة\s+تأخير/u, /\bpenalt|\blate\s+fee|\bliquidated\s+damages/iu] },
  { key: "warranty", label_ar: "الضمانات", patterns: [/الضمان|ضمان|كما\s+هي/u, /\bwarrant|\bas\s+is\b|\bwarranty\b/iu] },
  { key: "confidentiality", label_ar: "السرية", patterns: [/السرية|سرية\s+(?:المعلومات|البيانات)|معلومات\s+سرية/u, /\bconfidential/iu] },
];

const FIELD_LABEL: Record<FieldKey, string> = Object.fromEntries(
  FIELD_SPECS.map(spec => [spec.key, spec.label_ar]),
) as Record<FieldKey, string>;

export function fieldLabel(key: FieldKey): string {
  return FIELD_LABEL[key] ?? key;
}

function matchesField(section: ContractSection, spec: FieldSpec): boolean {
  return spec.patterns.some(pattern => pattern.test(section.text));
}

function matchesHeading(section: ContractSection, spec: FieldSpec): boolean {
  return spec.patterns.some(pattern => pattern.test(section.heading));
}

/** A verbatim prefix of the clause; `truncated` says it is one. */
function quoteOf(text: string, max = QUOTE_MAX): { quote: string; truncated: boolean } {
  const clean = String(text ?? "").trim();
  return clean.length <= max
    ? { quote: clean, truncated: false }
    : { quote: clean.slice(0, max), truncated: true };
}

function allMatches(pattern: RegExp, text: string): RegExpExecArray[] {
  const flags = pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g";
  return [...text.matchAll(new RegExp(pattern.source, flags))];
}

const DURATION = /(\d{1,3})\s*(سنة|سنوات|عام|أعوام|شهر|أشهر|يوم|أيام|years?|months?|days?)/giu;
const PERCENT = /(\d{1,3}(?:[.,]\d{1,2})?)\s*%/gu;
const MONEY_AFTER = /(\d[\d,٬.]*)\s*(?:جنيه(?:\s+مصري)?|EGP|ج\.م|USD|دولار|\$)/giu;
const MONEY_BEFORE = /(?:EGP|USD|جنيه(?:\s+مصري)?|دولار|\$)\s*(\d[\d,٬.]*)/giu;

// Matching runs on the digit-normalized copy (Arabic-Indic digits are one
// character each, so indices line up) and every `raw` is sliced back out of
// the original quote - the quote is never rewritten.
function rawSlice(quote: string, match: RegExpExecArray): string {
  return quote.slice(match.index, match.index + match[0].length).trim();
}

/** Amounts exactly as written, with the currency named around them - never converted. */
function moneyFrom(quote: string): NumberRead[] {
  const normalized = normalizeDigitsText(quote);
  const out: NumberRead[] = [];
  const add = (match: RegExpExecArray): void => {
    const raw = rawSlice(quote, match);
    const around = normalized.slice(Math.max(0, match.index - 10), match.index + match[0].length + 10);
    const currency = /USD|دولار|\$/u.test(around) ? "USD" : /EGP|جنيه|ج\.م/u.test(around) ? "EGP" : null;
    const value = parseAmount(raw);
    if (value === null) return;
    if (out.some(entry => entry.raw === raw && entry.currency === currency && entry.value === value)) return;
    out.push({ raw, unit: null, value, currency });
  };
  for (const match of allMatches(MONEY_AFTER, normalized)) add(match);
  for (const match of allMatches(MONEY_BEFORE, normalized)) add(match);
  return out;
}

function numbersFrom(key: FieldKey, quote: string): NumberRead[] {
  const normalized = normalizeDigitsText(quote);
  const out: NumberRead[] = [];
  const push = (raw: string, unit: string | null, value: number | null): void => {
    if (out.some(entry => entry.raw === raw && entry.unit === unit)) return;
    out.push({ raw, unit, value });
  };
  const pushMoney = (): void => {
    for (const entry of moneyFrom(quote)) {
      if (out.some(existing => existing.raw === entry.raw && existing.value === entry.value)) continue;
      out.push(entry);
    }
  };
  if (key === "term" || key === "payment" || key === "renewal") {
    for (const match of allMatches(DURATION, normalized)) {
      const before = normalized.slice(Math.max(0, match.index - 60), match.index);
      if (key === "term" && /(?:إخطار|إشعار|يخطر|أخطر|notice)/iu.test(before)) continue;
      push(rawSlice(quote, match), match[2], Number(match[1]));
    }
  }
  if (key === "payment") pushMoney();
  if (key === "penalties") {
    for (const match of allMatches(PERCENT, normalized)) push(rawSlice(quote, match), "%", Number(match[1].replace(",", ".")));
    pushMoney();
  }
  if (key === "liability") pushMoney();
  return out.slice(0, 12);
}

const JURISDICTIONS: Array<[string, RegExp]> = [
  ["مصر", /(?:جمهورية\s+مصر|مصر|القاهرة|Egypt|Cairo|Egyptian)/iu],
  ["إنجلترا وويلز", /(?:إنجلترا|ويلز|England|Wales|English\s+law)/iu],
  ["الإمارات", /(?:الإمارات|دبي|أبوظبي|UAE|Dubai|Abu\s+Dhabi)/iu],
  ["السعودية", /(?:السعودية|الرياض|Saudi|Riyadh)/iu],
  ["قطر", /(?:قطر|الدوحة|Qatar|Doha)/iu],
  ["الكويت", /(?:الكويت|Kuwait)/iu],
  ["البحرين", /(?:البحرين|Bahrain)/iu],
  ["فرنسا", /(?:فرنسا|France|French\s+law)/iu],
  ["الولايات المتحدة - ديلاوير", /(?:ديلاوير|Delaware)/iu],
  ["الولايات المتحدة - كاليفورنيا", /(?:كاليفورنيا|California)/iu],
  ["الولايات المتحدة - نيويورك", /(?:نيويورك|New\s+York)/iu],
  ["المغرب", /(?:المغرب|Morocco)/iu],
  ["تونس", /(?:تونس|Tunisia)/iu],
];

function jurisdictionOf(quote: string): string | null {
  for (const [name, pattern] of JURISDICTIONS) if (pattern.test(quote)) return name;
  return null;
}

function valueFrom(key: FieldKey, quote: string, numbers: NumberRead[]): string | null {
  if (key === "governing_law") return jurisdictionOf(quote);
  if (key === "payment" || key === "renewal" || key === "term") {
    const first = numbers.find(entry => entry.unit !== "%");
    return first ? first.raw : null;
  }
  if (key === "penalties") {
    const first = numbers[0];
    return first ? first.raw : null;
  }
  return null;
}

function readField(spec: FieldSpec, sections: ContractSection[]): FieldRead {
  const readable = sections.filter(section => !section.unreadable && matchesField(section, spec));
  // A section whose own heading names the field beats any passing mention in
  // another clause's body; `prefer` only breaks ties among body matches.
  const byHeading = readable.find(section => section.heading && matchesHeading(section, spec));
  const ordered = byHeading
    ? [byHeading, ...readable.filter(section => section !== byHeading)]
    : spec.prefer
      ? [...readable].sort((a, b) => Number(spec.prefer!.test(b.text)) - Number(spec.prefer!.test(a.text)))
      : readable;
  if (ordered.length) {
    const section = ordered[0];
    const { quote, truncated } = quoteOf(section.text);
    const numbers = numbersFrom(spec.key, quote);
    return {
      key: spec.key, label_ar: spec.label_ar, status: "found", quote, quoteTruncated: truncated,
      clause: section.id, line: section.line, value: valueFrom(spec.key, quote, numbers), numbers, note: null,
    };
  }
  const blocked = sections.find(section => section.unreadable && matchesHeading(section, spec));
  if (blocked) {
    return {
      key: spec.key, label_ar: spec.label_ar, status: "unavailable", quote: null, clause: blocked.id,
      line: blocked.line, value: NOT_AVAILABLE, numbers: [],
      note: "القسم " + blocked.id + " غير مقروء، ولن أخمّن ما فيه",
    };
  }
  return {
    key: spec.key, label_ar: spec.label_ar, status: "missing", quote: null, clause: null, line: null,
    value: null, numbers: [],
    note: sections.some(section => section.unreadable) ? "لا يوجد بند مقروء، وفيه أقسام غير مقروءة" : "لا يوجد بند",
  };
}

// ---------------------------------------------------------------------------
// Contract type (a suggestion, never a fact)
// ---------------------------------------------------------------------------
const TYPE_HINTS: Array<[string, RegExp]> = [
  ["اتفاقية سرية (NDA)", /عدم\s+الإفصاح|اتفاقية\s+سرية|\bnda\b|non[-\s]?disclosure/iu],
  ["عقد إيجار", /إيجار|المستأجر|المؤجر|\blease\b|-tenan/iu],
  ["عقد عمل", /عقد\s+عمل|الموظف|صاحب\s+العمل|\bemployment\b/iu],
  ["عقد توريد", /توريد|المورد|أمر\s+شراء|\bpurchase\s+order\b/iu],
  ["اتفاقية خدمات (MSA)", /اتفاقية\s+(?:ال)?خدمات|اتفاقية\s+إطارية|master\s+(?:services|agreement)|\bmsa\b/iu],
  ["اشتراك SaaS", /\bsaas\b|اشتراك|subscription|حوسبة\s+سحابية/iu],
];

interface TypeRead {
  value: string;
  basis: "owner" | "inferred" | "unknown";
  quote: string | null;
}

function contractTypeOf(ownerType: string | null, sections: ContractSection[]): TypeRead {
  if (ownerType) return { value: ownerType, basis: "owner", quote: null };
  const readable = sections.filter(section => !section.unreadable);
  for (const [label, pattern] of TYPE_HINTS) {
    const section = readable.find(entry => pattern.test(entry.text));
    if (section) {
      const line = section.text.split("\n").find(textLine => pattern.test(textLine)) ?? section.text;
      return { value: label, basis: "inferred", quote: line.trim().slice(0, 160) };
    }
  }
  return { value: NOT_AVAILABLE, basis: "unknown", quote: null };
}

// ---------------------------------------------------------------------------
// Findings, missing protections, redline
// ---------------------------------------------------------------------------
export type Severity = "red" | "yellow" | "green";

export interface ContractFinding {
  id: string;
  severity: Severity;
  category: string;
  title: string;
  clause: string | null;
  /** Verbatim from the contract; empty only for an absence finding. */
  quote: string;
  quoteTruncated?: boolean;
  /** MSA: what the clause does and why it matters. */
  issue: string;
  /** MSA: what to ask for in negotiation. */
  ask: string | null;
  evidence: "quoted_clause" | "absence";
  /** True when the clause names only one party as the one carrying the burden. */
  oneSided: boolean;
}

export type ProtectionStatus = "missing" | "unavailable";

export interface MissingProtection {
  key: string;
  label: string;
  status: ProtectionStatus;
  severity: Severity;
  why: string;
  note: string;
}

export interface RedlineItem {
  n: number;
  clause: string | null;
  /** Exact current text, or empty when the clause is absent. */
  quote: string;
  ask: string;
  reason: string;
}

interface Counts {
  red: number;
  yellow: number;
  green: number;
  missing: number;
  unavailable: number;
  unreadableSections: number;
}

export interface ContractReview {
  tenantSlug: string;
  reviewedAt: string;
  reviewedOn: string;
  source: string;
  sourceName: string | null;
  contractType: TypeRead;
  ownerSide: "first" | "second" | null;
  sections: { total: number; readable: number; unreadable: number };
  unreadable: Array<{ id: string; heading: string; line: number; reason: string }>;
  fields: Record<FieldKey, FieldRead>;
  findings: ContractFinding[];
  missing: MissingProtection[];
  redlines: RedlineItem[];
  counts: Counts;
}

const ONE_SIDED = /(?:الطرف\s+(?:الأول|الثاني))|(?:\bparty\s+[ab]\b)/iu;
const BOTH_SIDES = /الطرفان|كلا\s+الطرفين|كل\s+(?:من\s+)?الطرفين|أي\s+(?:من\s+)?الطرفين|\bmutual(?:ly)?\b|\beach\s+party\b|\beither\s+party\b/iu;
const NEGATED_CAP = /(?:دون|بدون|بلا|no|without)\s+(?:أي\s+|any\s+|a\s+)?(?:حد|سقف|cap|limit)/iu;
const CAP_WORDS = /(?:لا\s+تتجاوز|حد\s+أقصى|سقف|cap(?:ped)?|maximum|exceed)/iu;
const NEGATED_CURE = /(?:دون|بدون|بلا|no|without)\s+(?:أي\s+|any\s+|a\s+)?(?:مهلة|فترة\s+تصحيح|cure)/iu;
const CURE_WORDS = /(?:مهلة|فترة\s+لتصحيح|إصلاح|cure|remedy\s+period)/iu;

/** A cap counts only when it is stated, not when the text says there is none. */
function hasCapText(text: string): boolean {
  return !NEGATED_CAP.test(text) && CAP_WORDS.test(text);
}

/** A cure period counts only when it is stated, not when the text denies one. */
function hasCureText(text: string): boolean {
  return !NEGATED_CURE.test(text) && CURE_WORDS.test(text);
}


function oneSidedQuote(quote: string): boolean {
  return ONE_SIDED.test(quote) && !BOTH_SIDES.test(quote);
}

function buildFindings(fields: Record<FieldKey, FieldRead>): ContractFinding[] {
  const drafts: Array<Omit<ContractFinding, "id">> = [];
  const push = (entry: Omit<ContractFinding, "id" | "oneSided"> & { oneSided?: boolean }): void => {
    drafts.push({
      ...entry,
      oneSided: entry.oneSided ?? (entry.quote ? oneSidedQuote(entry.quote) : false),
    });
  };

  const liability = fields.liability;
  if (liability.status === "found" && liability.quote) {
    const quote = liability.quote;
    const uncapped = /(?:دون|بدون|بلا)\s+(?:أي\s+)?(?:حد|سقف)|غير\s+محدود|unlimited|uncapped|without\s+(?:any\s+)?(?:limit|limitation)|no\s+cap|not\s+be\s+limited/iu.test(quote);
    const hasCap = hasCapText(quote);
    if (uncapped) {
      push({
        severity: "red", category: "liability", title: "مسؤولية غير محدودة",
        clause: liability.clause, quote, quoteTruncated: liability.quoteTruncated,
        issue: "البند مكتوب فيه إن المسؤولية مفتوحة من غير سقف. أي مطالبة ممكن تبقى أكبر بكتير من قيمة العقد نفسه.",
        ask: "اطلب سقف واضح للمسؤولية (مثلًا اللي دفعته خلال 12 شهرًا) واستثناءات مكتوبة للحوادث الجسيمة وخرق السرية وحماية البيانات.",
        evidence: "quoted_clause",
      });
    } else if (!hasCap) {
      push({
        severity: "red", category: "liability", title: "بند مسؤولية بدون سقف مكتوب",
        clause: liability.clause, quote, quoteTruncated: liability.quoteTruncated,
        issue: "البند بيتكلم عن المسؤولية بس مفيش فيه سقف مكتوب. لو مفيش سقف، التعرض ممكن يكون مفتوح.",
        ask: "اطلب سقف رقمي مكتوب للمسؤولية، ومين اللي بيحمله.",
        evidence: "quoted_clause",
      });
    } else {
      push({
        severity: "green", category: "liability", title: "فيه سقف للمسؤولية",
        clause: liability.clause, quote, quoteTruncated: liability.quoteTruncated,
        issue: "البند فيه سقف مكتوب. راجع إن السقف مناسب لحجم التعرض الحقيقي.",
        ask: null, evidence: "quoted_clause",
      });
    }
  }

  const indemnity = fields.indemnity;
  if (indemnity.status === "found" && indemnity.quote) {
    const broad = /(?:أي\s+وكل|أي|كل|جميع)\s+(?:المطالبات|الخسائر|الأضرار)|any\s+and\s+all|all\s+claims|any\s+claims/iu.test(indemnity.quote);
    const mutual = BOTH_SIDES.test(indemnity.quote);
    if (!mutual || broad) {
      push({
        severity: "yellow", category: "indemnity",
        title: mutual ? "نطاق التعويض واسع" : "تعويض من طرف واحد",
        clause: indemnity.clause, quote: indemnity.quote, quoteTruncated: indemnity.quoteTruncated,
        issue: (mutual ? "" : "البند بيلزم طرف واحد بس بالتعويض. ") +
          (broad ? "النطاق مكتوب عام («أي وكل المطالبات»)، وده أوسع من المعتاد." : "راجع مين اللي بيدفع التعويض ولمتى."),
        ask: "اطلب تعويض متبادل، ونطاق محدد (مثلًا خرق السرية والملكية الفكرية والإهمال الجسيم)، ومهلة إخطار قبل المطالبة.",
        evidence: "quoted_clause",
      });
    } else {
      push({
        severity: "green", category: "indemnity", title: "تعويض متبادل",
        clause: indemnity.clause, quote: indemnity.quote, quoteTruncated: indemnity.quoteTruncated,
        issue: "البند فيه تعويض على الطرفين. راجع استثناءات النطاق.",
        ask: null, evidence: "quoted_clause",
      });
    }
  }

  const renewal = fields.renewal;
  if (renewal.status === "found" && renewal.quote) {
    const auto = /(?:يتجدد|تتجدد|تجديد)\s*(?:تلقائي|تلقائيًا|اوتوماتيك)?|auto-?renew|automatically\s+renew/iu.test(renewal.quote);
    if (auto) {
      const notice = renewal.numbers.find(entry => entry.unit && entry.unit !== "%");
      push({
        severity: "yellow", category: "renewal", title: "تجديد تلقائي",
        clause: renewal.clause, quote: renewal.quote, quoteTruncated: renewal.quoteTruncated,
        issue: notice
          ? "البند بيتجدد تلقائيًا إلا لو أخطرت قبل " + notice.raw + ". لو فاتتك المدة دي بتلتزم بفترة جديدة."
          : "البند بيتجدد تلقائيًا ومفيش مدة إشعار واضحة، وده أخطر من مدة إشعار طويلة.",
        ask: "اطلب نافذة إلغاء أقصر (30 يومًا مثلًا)، أو تنبيه مكتوب قبل التجديد، أو تسجيل الموعد في التقويم فورًا.",
        evidence: "quoted_clause",
      });
    }
  }

  const termination = fields.termination;
  if (termination.status === "found" && termination.quote) {
    const oneSided = oneSidedQuote(termination.quote) && /(?:إنهاء|فسخ|إلغاء|terminate|cancel)/iu.test(termination.quote);
    const noCure = !hasCureText(termination.quote);
    if (oneSided || noCure) {
      push({
        severity: "yellow", category: "termination",
        title: oneSided ? "حق الإنهاء لطرف واحد" : "إنهاء بدون مهلة تصحيح",
        clause: termination.clause, quote: termination.quote, quoteTruncated: termination.quoteTruncated,
        issue: oneSided
          ? "البند بيدي حق الإنهاء لطرف واحد بس، ومفيش فيه إشارة لحق متبادل."
          : "البند بيتكلم عن الإنهاء من غير مهلة واضحة لتصحيح المخالفة قبل الإنهاء.",
        ask: "اطلب إنهاء متبادل، ومهلة تصحيح (15–30 يومًا)، وتحديد مصير اللي اتعمل والمدفوعات المستحقة وقت الإنهاء.",
        evidence: "quoted_clause",
      });
    }
  }

  const payment = fields.payment;
  if (payment.status === "found" && payment.quote) {
    const days = payment.numbers.filter(entry => entry.unit && /يوم|أيام|days?/iu.test(entry.unit)).map(entry => entry.value ?? 0);
    const maxDays = days.length ? Math.max(...days) : null;
    if (maxDays !== null && maxDays >= 90) {
      push({
        severity: "red", category: "payment", title: "أجل دفع طويل جدًا",
        clause: payment.clause, quote: payment.quote, quoteTruncated: payment.quoteTruncated,
        issue: "أجل السداد " + maxDays + " يومًا. ده بيحمّل الكاش عندك لفترة طويلة، وممكن يكون أطول من التزاماتك أنت.",
        ask: "اطلب 30–45 يومًا، أو دفعة مقدمة، أو تقسيم الدفعات.",
        evidence: "quoted_clause",
      });
    } else if (maxDays !== null && maxDays > 60) {
      push({
        severity: "yellow", category: "payment", title: "أجل دفع أطول من المعتاد",
        clause: payment.clause, quote: payment.quote, quoteTruncated: payment.quoteTruncated,
        issue: "أجل السداد " + maxDays + " يومًا؛ 30 يومًا هو المعتاد في الخدمات.",
        ask: "اطلب Net-30 أو Net-45، أو دفعة مقدمة.",
        evidence: "quoted_clause",
      });
    } else if (maxDays === null) {
      push({
        severity: "yellow", category: "payment", title: "مدة السداد مش واضحة",
        clause: payment.clause, quote: payment.quote, quoteTruncated: payment.quoteTruncated,
        issue: "البند بيتكلم عن الدفع بس مفيش فيه مدة سداد محددة بالأيام.",
        ask: "اطلب مدة سداد مكتوبة (مثلًا 30 يومًا من الفاتورة) وإيه اللي بيتحسب فاتورة صحيحة.",
        evidence: "quoted_clause",
      });
    }
  }

  const penalties = fields.penalties;
  if (penalties.status === "found" && penalties.quote) {
    const percentages = penalties.numbers.filter(entry => entry.unit === "%").map(entry => entry.value ?? 0);
    const maxPercent = percentages.length ? Math.max(...percentages) : null;
    const daily = /(?:يومي|يوميًا|لكل\s+يوم|daily)/iu.test(penalties.quote);
    const capped = hasCapText(penalties.quote);
    if ((maxPercent !== null && maxPercent > 10) || (daily && !capped) || oneSidedQuote(penalties.quote)) {
      push({
        severity: "yellow", category: "penalties", title: "غرامة أو فايدة تأخير تحتاج مراجعة",
        clause: penalties.clause, quote: penalties.quote, quoteTruncated: penalties.quoteTruncated,
        issue: (maxPercent !== null && maxPercent > 10 ? "النسبة " + maxPercent + "% عالية. " : "") +
          (daily && !capped ? "الغرامة يومية ومفيش سقف مكتوب. " : "") +
          (oneSidedQuote(penalties.quote) ? "الغرامة على طرف واحد بس." : ""),
        ask: "اطلب سقف للغرامة، وتطبيق متبادل، وربط الغرامة بالضرر الفعلي.",
        evidence: "quoted_clause",
      });
    }
  }

  const law = fields.governing_law;
  if (law.status === "found" && law.quote) {
    const jurisdiction = jurisdictionOf(law.quote);
    if (jurisdiction === "مصر") {
      push({
        severity: "green", category: "governing_law", title: "القانون الحاكم مصري حسب البند",
        clause: law.clause, quote: law.quote, quoteTruncated: law.quoteTruncated,
        issue: "البند بيسمي مصر صراحةً. ميزان مش محامي، فالمعنى القانوني التفصيلي للمحامي.",
        ask: null, evidence: "quoted_clause",
      });
    } else {
      push({
        severity: "yellow", category: "governing_law",
        title: jurisdiction ? "قانون أو محكمة أجنبية: " + jurisdiction : "القانون الحاكم مذكور لكن مش واضح",
        clause: law.clause, quote: law.quote, quoteTruncated: law.quoteTruncated,
        issue: jurisdiction
          ? "البند بيرجع لـ" + jurisdiction + "، مش لمصر. ده بيغيّر مكان النزاع واللغة والتكلفة."
          : "البند بيتكلم عن القانون الحاكم بس مفيش فيه دولة واضحة.",
        ask: "راجع مع محامي: هل القانون اللي اتسمّى مقبول لك؟ ولو لأ، اطلب القانون المصري أو تحكيم في القاهرة.",
        evidence: "quoted_clause",
      });
    }
    if (/(?:تحكيم|arbitration)/iu.test(law.quote)) {
      push({
        severity: "yellow", category: "dispute", title: "تحكيم إجباري",
        clause: law.clause, quote: law.quote, quoteTruncated: law.quoteTruncated,
        issue: "البند فيه تحكيم. التحكيم ممكن يكون أسرع أو أبطأ، وبيكلّف، ولازم تعرف مركز التحكيم وقواعده.",
        ask: "اطلب توضيح مركز التحكيم ومكانه ولغة الإجراءات وتوزيع التكاليف.",
        evidence: "quoted_clause",
      });
    }
  }

  const rank: Record<Severity, number> = { red: 0, yellow: 1, green: 2 };
  return drafts
    .sort((a, b) => rank[a.severity] - rank[b.severity])
    .map((draft, index) => ({ ...draft, id: "F" + (index + 1) }));
}

const PROTECTION_SCAN: Array<{ key: string; label: string; severity: Severity; pattern: RegExp; why: string }> = [
  { key: "force_majeure", label: "القوة القاهرة", severity: "yellow", pattern: /قوة\s+قاهرة|force\s+majeure|ظروف\s+خارجة/iu,
    why: "من غير بند قوة قاهرة، التأخير في ظروف مش تحت إيدك ممكن يتحسب عليك." },
  { key: "ip", label: "ملكية المخرجات والملكية الفكرية", severity: "yellow", pattern: /ملكية\s+فكرية|حقوق\s+الملكية|intellectual\s+property|\bip\b/iu,
    why: "من غير توزيع واضح للملكية الفكرية، مين بيملك اللي اتعمل ممكن يبقى محل نزاع." },
  { key: "data_protection", label: "حماية البيانات الشخصية", severity: "yellow", pattern: /حماية\s+البيانات|بيانات\s+شخصية|data\s+protection|personal\s+data/iu,
    why: "لو العقد بيتبادل بيانات عملاء، لازم جملة واضحة عن المسؤولية عن البيانات." },
];

function buildMissing(fields: Record<FieldKey, FieldRead>, sections: ContractSection[]): MissingProtection[] {
  const out: MissingProtection[] = [];
  const anyUnreadable = sections.some(section => section.unreadable);
  const readableText = sections.filter(section => !section.unreadable).map(section => section.text).join("\n");
  const add = (entry: MissingProtection): void => { out.push(entry); };

  const fromField = (key: FieldKey, label: string, severity: Severity, why: string): void => {
    const field = fields[key];
    if (field.status === "found") return;
    add({
      key, label, severity, why,
      status: field.status === "unavailable" ? "unavailable" : "missing",
      note: field.status === "unavailable" ? "القسم " + (field.clause ?? "?") + " غير مقروء" : "لا يوجد بند",
    });
  };

  const liability = fields.liability;
  const capped = liability.status === "found" && hasCapText(liability.quote ?? "");
  if (!capped && liability.status !== "unavailable") {
    add({ key: "liability_cap", label: "سقف للمسؤولية", status: "missing", severity: "red",
      why: "من غير سقف مكتوب، التعرض ممكن يكون أكبر من اللي بتقبضه.", note: liability.status === "found" ? "البند موجود بدون سقف" : "لا يوجد بند" });
  } else if (!capped) {
    add({ key: "liability_cap", label: "سقف للمسؤولية", status: "unavailable", severity: "red",
      why: "من غير سقف مكتوب، التعرض ممكن يكون أكبر من اللي بتقبضه.", note: "القسم " + (liability.clause ?? "?") + " غير مقروء" });
  }
  fromField("indemnity", "تعويض متبادل", "yellow", "لو التعويض على طرف واحد بس، إنت ممكن تتحمل خسائر الطرف الآخر.");
  fromField("governing_law", "القانون الحاكم ومكان الفصل", "red", "من غير بند قانون حاكم، محتاج تحدد إيه القانون اللي بيتطبق قبل التوقيع - مفيش افتراض.");
  fromField("termination", "بند للإنهاء والخروج", "red", "من غير حق إنهاء واضح، ممكن تفضل مربوط بالعقد لحد نهايته.");
  fromField("confidentiality", "السرية", "yellow", "من غير بند سرية، المعلومات اللي بتبادلها مش محمية تعاقديًا.");
  fromField("renewal", "التجديد والإشعار", "yellow", "من غير بند تجديد واضح، مش عارف بتتجدد امتى ولا إزاي تخرج.");

  const renewal = fields.renewal;
  if (renewal.status === "found" && /(?:يتجدد|تتجدد|auto-?renew)/iu.test(renewal.quote ?? "")
    && !renewal.numbers.some(entry => entry.unit && /يوم|أيام|days?/iu.test(entry.unit))) {
    add({ key: "renewal_notice", label: "مدة إشعار التجديد", status: "missing", severity: "yellow",
      why: "التجديد تلقائي ومفيش مدة إشعار مكتوبة.", note: "البند موجود بدون مدة إشعار" });
  }

  for (const scan of PROTECTION_SCAN) {
    if (scan.pattern.test(readableText)) continue;
    add({ key: scan.key, label: scan.label, status: anyUnreadable ? "unavailable" : "missing", severity: scan.severity,
      why: scan.why, note: anyUnreadable ? "فيه قسم غير مقروء، ممكن يكون جواه" : "لا يوجد بند" });
  }
  return out;
}

const PROTECTION_CATEGORY: Record<string, string> = {
  liability_cap: "liability", indemnity: "indemnity", governing_law: "governing_law",
  termination: "termination", confidentiality: "confidentiality", renewal: "renewal", renewal_notice: "renewal",
};

function buildRedlines(findings: ContractFinding[], missing: MissingProtection[]): RedlineItem[] {
  const items: RedlineItem[] = [];
  for (const finding of findings) {
    if (finding.severity === "green" || !finding.ask) continue;
    items.push({
      n: items.length + 1, clause: finding.clause, quote: finding.quote,
      ask: finding.ask,
      reason: finding.title,
    });
  }
  // A missing protection already covered by a finding is not repeated as a
  // second redline item; one already-quoted clause gets one ask.
  const covered = new Set(findings.filter(finding => finding.severity !== "green").map(finding => finding.category));
  for (const entry of missing) {
    if (entry.status !== "missing") continue;
    const category = PROTECTION_CATEGORY[entry.key];
    if (category && covered.has(category)) continue;
    items.push({
      n: items.length + 1, clause: null, quote: "",
      ask: "أضف بندًا: " + entry.label + ".",
      reason: entry.why,
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------
export const CONTRACT_SOURCES = ["paste", "upload_pdf", "upload_docx", "whatsapp", "email", "portal", "other"] as const;
export type ContractSource = typeof CONTRACT_SOURCES[number];

const SOURCE_LABELS: Record<ContractSource, string> = {
  paste: "نص ملصوق", upload_pdf: "ملف PDF مرفوع", upload_docx: "ملف DOCX مرفوع",
  whatsapp: "نص من واتساب", email: "نص من بريد", portal: "البوابة", other: "غير محدد",
};

export interface ContractReviewInput {
  text: string;
  contractType?: string | null;
  ownerSide?: "first" | "second" | null;
  source?: string | null;
  sourceName?: string | null;
  unreadableSections?: string[] | null;
  now?: Date;
  idempotencyKey?: string;
}

function textOrNull(value: unknown, max = 200): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
}

function sourceOf(value: unknown): ContractSource {
  return (CONTRACT_SOURCES as readonly string[]).includes(String(value)) ? String(value) as ContractSource : "other";
}

export function reviewContract(tenantSlug: string, input: ContractReviewInput): ContractReview {
  assertTenant(tenantSlug);
  const text = String(input.text ?? "");
  if (text.trim().length < MIN_CONTRACT_CHARS) throw new ContractInputError("contract_text_too_short");
  if (text.length > MAX_CONTRACT_CHARS) throw new ContractInputError("contract_text_too_long");
  const now = input.now ?? new Date();
  const sections = splitSections(text);
  const explicit = (input.unreadableSections ?? []).map(entry => String(entry).trim()).filter(Boolean);
  if (explicit.length) {
    for (const section of sections) {
      if (section.unreadable) continue;
      if (explicit.some(label => section.id === label || (section.heading && section.heading.includes(label)))) {
        section.unreadable = true;
      }
    }
  }
  const ownerSide = input.ownerSide === "first" || input.ownerSide === "second" ? input.ownerSide : null;
  const fields = Object.fromEntries(
    FIELD_SPECS.map(spec => [spec.key, readField(spec, sections)]),
  ) as Record<FieldKey, FieldRead>;
  const findings = buildFindings(fields);
  const missing = buildMissing(fields, sections);
  const redlines = buildRedlines(findings, missing);
  const unreadable = sections.filter(section => section.unreadable).map(section => {
    const raw = section.heading || section.text.split("\n")[0].slice(0, 80);
    const heading = raw.startsWith(section.id)
      ? raw.slice(section.id.length).replace(/^[\s.:\-)\]]+/u, "") || raw
      : raw;
    return { id: section.id, heading, line: section.line, reason: unreadableReason(section.text) };
  });
  const counts: Counts = {
    red: findings.filter(finding => finding.severity === "red").length,
    yellow: findings.filter(finding => finding.severity === "yellow").length,
    green: findings.filter(finding => finding.severity === "green").length,
    missing: missing.filter(entry => entry.status === "missing").length,
    unavailable: missing.filter(entry => entry.status === "unavailable").length,
    unreadableSections: unreadable.length,
  };
  return {
    tenantSlug,
    reviewedAt: now.toISOString(),
    reviewedOn: cairoDate(now),
    source: sourceOf(input.source),
    sourceName: textOrNull(input.sourceName, 120),
    contractType: contractTypeOf(textOrNull(input.contractType, 80), sections),
    ownerSide,
    sections: { total: sections.length, readable: sections.filter(section => !section.unreadable).length, unreadable: unreadable.length },
    unreadable,
    fields, findings, missing, redlines, counts,
  };
}

// ---------------------------------------------------------------------------
// Rendering - MSA document
// ---------------------------------------------------------------------------
function quoteLines(quote: string, truncated: boolean | undefined, max = RENDER_QUOTE_MAX): string[] {
  const shown = quote.length > max ? quote.slice(0, max) : quote;
  const out = shown.split("\n").map(line => "> " + line);
  if (truncated || shown.length < quote.length) out.push("**[مقتطف مقتطع — النص الكامل محفوظ في كائن المراجعة]**");
  return out;
}

const SEVERITY_LABEL: Record<Severity, string> = { red: "🟥 أحمر", yellow: "🟨 أصفر", green: "🟩 ملاحظة" };

function fieldLines(field: FieldRead): string[] {
  const head = "- **" + field.label_ar + "**: ";
  if (field.status === "found" && field.quote) {
    const out = [head + (field.clause ? "موجود · البند " + field.clause : "موجود") + (field.value ? " · " + field.value : "")];
    out.push(...quoteLines(field.quote, field.quoteTruncated));
    const money = field.numbers.filter(entry => entry.currency && entry.value !== null);
    if (money.length) {
      out.push("- مبالغ في البند: " + money.map(entry =>
        entry.currency === "EGP" ? formatEgp(entry.value) : entry.currency + " " + entry.value + " (بدون تحويل)").join(" · "));
    }
    return out;
  }
  if (field.status === "unavailable") {
    return [head + NOT_AVAILABLE + " (القسم " + (field.clause ?? "?") + " غير مقروء؛ لن أخمّن)"];
  }
  return [head + NOT_AVAILABLE + " (لا يوجد بند)"];
}

export function renderReviewDocumentMsa(review: ContractReview): string {
  const out: string[] = [];
  out.push("# مراجعة عقد — " + review.tenantSlug, "");
  out.push("- تاريخ المراجعة: " + review.reviewedOn + " (Africa/Cairo)");
  out.push("- المصدر: " + SOURCE_LABELS[review.source as ContractSource] + (review.sourceName ? " · " + review.sourceName : ""));
  out.push("- نوع العقد: " + review.contractType.value +
    (review.contractType.basis === "inferred" ? " (مقترح من صياغة العقد، مش مؤكد)" : review.contractType.basis === "owner" ? " (محدد من المالك)" : " (غير محدد)"));
  out.push("- الطرف اللي إنت فيه: " + (review.ownerSide === "first" ? "الطرف الأول (حسب ما حددت)" : review.ownerSide === "second" ? "الطرف الثاني (حسب ما حددت)" : NOT_AVAILABLE + " (حدده)"));
  out.push("- بنود: " + review.sections.total + " · مقروءة: " + review.sections.readable + " · غير مقروءة: " + review.sections.unreadable);
  out.push("- الحالة: مسودة مراجعة أعمال للمالك — **" + LEGAL_DISCLAIMER + "**", "");

  out.push("## الحصيلة", "");
  out.push("| المستوى | العدد |", "|---|---|");
  out.push("| مخاطر حمرا (قبل التوقيع) | " + review.counts.red + " |");
  out.push("| مخاطر صفرا (تفاوض) | " + review.counts.yellow + " |");
  out.push("| ملاحظات خضرا | " + review.counts.green + " |");
  out.push("| حمايات ناقصة | " + review.counts.missing + " |");
  out.push("| حمايات غير متاحة (قسم غير مقروء) | " + review.counts.unavailable + " |");
  out.push("| أقسام غير مقروءة | " + review.counts.unreadableSections + " |", "");

  const reds = review.findings.filter(finding => finding.severity === "red");
  const yellows = review.findings.filter(finding => finding.severity === "yellow");
  const greens = review.findings.filter(finding => finding.severity === "green");
  const renderFinding = (finding: ContractFinding): string[] => {
    const block: string[] = [];
    block.push("### " + finding.id + " · " + finding.title);
    block.push("- البند: " + (finding.clause ?? NOT_AVAILABLE) + (finding.oneSided ? " · بيلزم طرف واحد" : ""));
    if (finding.evidence === "quoted_clause" && finding.quote) {
      block.push("- النص حرفيًا:");
      block.push(...quoteLines(finding.quote, finding.quoteTruncated));
    }
    block.push("- المشكلة: " + finding.issue);
    if (finding.ask) block.push("- المطلوب في التفاوض: " + finding.ask);
    block.push("");
    return block;
  };

  out.push("## 1. المخاطر الحمرا — قبل التوقيع", "");
  if (!reds.length) out.push("لا توجد مخاطر حمرا في البنود المقروءة.", "");
  else for (const finding of reds.slice(0, LIST_CAP)) out.push(...renderFinding(finding));

  out.push("## 2. المخاطر الصفرا — تفاوض", "");
  if (!yellows.length) out.push("لا توجد مخاطر صفرا في البنود المقروءة.", "");
  else for (const finding of yellows.slice(0, LIST_CAP)) out.push(...renderFinding(finding));

  out.push("## 3. ملاحظات خضرا", "");
  if (!greens.length) out.push("لا توجد ملاحظات خضرا.", "");
  else for (const finding of greens.slice(0, LIST_CAP)) out.push("- **" + finding.title + "** · البند " + (finding.clause ?? NOT_AVAILABLE) + ": " + finding.issue);

  out.push("## 4. قراءة البنود الأساسية", "");
  for (const key of FIELD_KEYS) out.push(...fieldLines(review.fields[key]));
  out.push("");

  out.push("## 5. الحمايات الناقصة أو غير المتاحة", "");
  if (!review.missing.length) out.push("لا توجد حمايات ناقصة في البنود المقروءة.", "");
  else for (const entry of review.missing.slice(0, LIST_CAP)) {
    out.push("- **[" + (entry.status === "missing" ? "ناقص" : "غير متاح") + "]** " + entry.label + " (" + SEVERITY_LABEL[entry.severity] + "): " + entry.why +
      " — " + entry.note + ".");
  }
  out.push("");

  out.push("## 6. أقسام غير مقروءة", "");
  if (!review.unreadable.length) out.push("لا توجد أقسام غير مقروءة.");
  else {
    for (const section of review.unreadable) {
      out.push("- البند " + section.id + " · " + section.heading + " (سطر " + section.line + "): " + NOT_AVAILABLE + " — " + section.reason + ".");
    }
    out.push("", "أي شيء داخل هذه الأقسام «غير متاح»: لا اقتباس ولا رقم ولا حماية يمكن التحقق منها من خلالها. ارفع نسخة نصية أوضح وسأكمل.");
  }
  out.push("");

  out.push(renderRedlineMsa(review));

  out.push("## الخطوات التالية", "");
  out.push("- راجع البنود الحمرا مع محامي قبل التوقيع.");
  out.push("- التوقيع الإلكتروني يتم عبر مقدم خدمة توقيع إلكتروني مرخص من ITIDA، وليس من ميزان.");
  out.push("- لم يُرسل أي شيء إلى أي طرف من ميزان: الإرسال إلى الطرف الآخر أو إلى المحامي خطوة تتطلب اعتماد المالك.");
  out.push("");
  out.push("---");
  out.push("**" + LEGAL_DISCLAIMER + "**");
  return out.join("\n");
}

export function renderRedlineMsa(review: ContractReview): string {
  const out: string[] = ["## قائمة التعديلات المقترحة (Redline)", ""];
  if (!review.redlines.length) {
    out.push("لا توجد تعديلات مقترحة في البنود المقروءة.", "");
    return out.join("\n");
  }
  for (const item of review.redlines.slice(0, LIST_CAP)) {
    out.push(item.n + ". " + (item.clause ? "البند " + item.clause : "بند جديد") + " · " + item.reason);
    if (item.quote) {
      out.push("   - النص الحالي (اقتباس حرفي):");
      for (const line of quoteLines(item.quote, false, 400)) out.push("     " + line);
    } else {
      out.push("   - النص الحالي: لا يوجد بند (" + NOT_AVAILABLE + ").");
    }
    out.push("   - المطلوب: " + item.ask);
    out.push("   - الصياغة النهائية يكتبها محاميك؛ هذه نقاط تفاوض وليست صياغة قانونية معتمدة.");
    out.push("");
  }
  if (review.redlines.length > LIST_CAP) out.push("و" + (review.redlines.length - LIST_CAP) + " تعديلًا آخر في القائمة الكاملة.");
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Rendering - Egyptian Arabic owner summary
// ---------------------------------------------------------------------------
export function renderOwnerSummaryEgyptianAr(review: ContractReview): string {
  const redTitles = review.findings.filter(finding => finding.severity === "red").map(finding => finding.title + (finding.clause ? " (بند " + finding.clause + ")" : ""));
  const law = review.fields.governing_law;
  const lawPart = law.status === "found"
    ? "القانون الحاكم موجود في العقد (" + (law.value ?? "مذكور") + ")."
    : law.status === "unavailable"
      ? "القانون الحاكم " + NOT_AVAILABLE + " لأن قسمه غير مقروء."
      : "القانون الحاكم " + NOT_AVAILABLE + " (مفيش بند في العقد)، ومش هفترض إنه مصري.";
  const unreadablePart = review.unreadable.length
    ? " وفيه " + review.unreadable.length + " قسم غير مقروء (" + review.unreadable.map(section => section.id).join("، ") + "): أي حاجة جواه " + NOT_AVAILABLE + " ومش هخمّنها."
    : "";
  return "راجعت العقد (وأنا مش محامي): " +
    review.counts.red + " بند أحمر و" + review.counts.yellow + " أصفر، و" + review.counts.missing + " حماية ناقصة" +
    (review.counts.unavailable ? " و" + review.counts.unavailable + " غير متاحة" : "") + "." +
    (redTitles.length ? " أخطر حاجة: " + redTitles.slice(0, 3).join("، ") + "." : " مفيش بند أحمر في المقروء.") +
    " " + lawPart + unreadablePart +
    " قبل ما توقّع: خد البنود الحمرا للمحامي، وحدد نوع العقد وإنت طرف أول ولا تاني.";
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
export async function readBusinessDocuments(env: ContractEnv, tenantSlug: string, limit = 100): Promise<BusinessDocumentRow[]> {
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

export interface SavedContractReview {
  ok: boolean;
  detail: string;
  status: "prepared_for_review" | "not_saved";
  /** Always false. Nothing in this skill writes outside the tenant's D1. */
  externalWrite: false;
  documentId?: string;
  reference?: string;
  /** The review task for the owner; null when it was not queued. */
  reviewTaskId?: string | null;
  verified?: boolean;
  review?: ContractReview;
}

export async function saveContractReview(env: ContractEnv, tenantSlug: string, input: ContractReviewInput): Promise<SavedContractReview> {
  const fail = (detail: string): SavedContractReview => ({ ok: false, detail, status: "not_saved", externalWrite: false });
  if (!TENANT_SLUG_PATTERN.test(tenantSlug)) return fail("invalid_tenant_slug");
  const now = input.now ?? new Date();
  let review: ContractReview;
  try {
    review = reviewContract(tenantSlug, { ...input, now });
  } catch (error) {
    return fail(error instanceof ContractInputError ? error.message : "contract_review_failed");
  }
  const document = renderReviewDocumentMsa(review);
  const fingerprint = await sha256Hex(JSON.stringify({
    tenant: tenantSlug, text: input.text, type: review.contractType.value,
    ownerSide: review.ownerSide, unreadable: input.unreadableSections ?? [],
  }));
  const idempotencyKey = input.idempotencyKey ?? "contract-review:" + fingerprint;
  const documentId = await derivedId("doc-", "contract-review-v1", tenantSlug, idempotencyKey);
  const title = ("مراجعة عقد · " + review.contractType.value + " · " + review.reviewedOn).slice(0, 200);
  const reference = ("review:" + review.reviewedOn + ";red:" + review.counts.red + ";yellow:" + review.counts.yellow +
    ";missing:" + review.counts.missing + ";doc:" + documentId).slice(0, 256);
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

  // A review row for the owner. It is not an approval of the contract, and
  // this module has no path that sends it, signs it or moves it forward.
  const reviewTaskId = "owner-" + await sha256Hex(JSON.stringify(["contract-review-review-v1", tenantSlug, documentId]));
  const brief = ("مراجعة عقد " + review.contractType.value + " بتاريخ " + review.reviewedOn +
    ". مسودة مراجعة أعمال للمالك؛ ليست استشارة قانونية. مفيش إرسال ولا توقيع من ميزان.").slice(0, 1000);
  const result = document.length > DOCUMENT_MAX
    ? document.slice(0, DOCUMENT_MAX - 120) + "\n\n… (اقتطاع عند حد المهمة: راجع البنود الحمرا أولًا)"
    : document;
  let queued: string | null = null;
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO company_tasks (id,tenant_slug,role,brief,state,result)
       SELECT ?,?,?,?, 'review', ? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`,
    ).bind(reviewTaskId, tenantSlug, CONTRACT_REVIEW_SKILL_ID, brief, result, tenantSlug).run();
    const task = await env.DB.prepare("SELECT state FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(reviewTaskId, tenantSlug).first<{ state: string }>();
    if (task?.state === "review") queued = reviewTaskId;
  } catch {
    queued = null;
  }

  return {
    ok: true,
    detail: queued
      ? "Contract review recorded; review task queued for the owner. Nothing was sent or signed."
      : "Contract review recorded; the review task could not be queued. Nothing was sent or signed.",
    status: "prepared_for_review",
    externalWrite: false,
    documentId,
    reference,
    reviewTaskId: queued,
    verified: true,
    review,
  };
}

// ---------------------------------------------------------------------------
// Entry point used by business-skills.ts
// ---------------------------------------------------------------------------
export const contractReviewLabel: readonly [string, string] = [
  "مراجعة العقود",
  "اقرأ العقد وعلّم المخاطر بمستواها مع اقتباس البند حرفيًا، واذكر الحمايات الناقصة والأقسام غير المقروءة «غير متاح»، وطلع ملخص للمالك بالمصري وقائمة تعديلات بالفصحى. مش استشارة قانونية، ومفيش إرسال أو توقيع.",
];

function parseBrief(brief: string): { ok: true; input: ContractReviewInput } | { ok: false; message: string } {
  const trimmed = String(brief ?? "").trim();
  if (!trimmed) {
    return { ok: false, message: "ابعت نص العقد (لصق) أو ملفه النصي، وممكن تحدد نوعه وإنت طرف أول ولا تاني." };
  }
  let payload: Record<string, unknown> | null = null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      payload = null;
    }
  }
  if (payload) {
    const text = typeof payload.contract === "string" ? payload.contract
      : typeof payload.text === "string" ? payload.text : "";
    if (!text.trim()) {
      return { ok: false, message: "الشكل المطلوب: {\"contract\":\"نص العقد\",\"contractType\":\"MSA\",\"ownerSide\":\"first\",\"source\":\"paste\",\"unreadableSections\":[]} — النص ناقص." };
    }
    return {
      ok: true,
      input: {
        text,
        contractType: textOrNull(payload.contractType ?? payload.type, 80),
        ownerSide: payload.ownerSide === "first" || payload.ownerSide === "second" ? payload.ownerSide : null,
        source: typeof payload.source === "string" ? payload.source : "paste",
        sourceName: textOrNull(payload.sourceName, 120),
        unreadableSections: Array.isArray(payload.unreadableSections)
          ? payload.unreadableSections.filter(entry => typeof entry === "string").slice(0, 50) as string[]
          : [],
        idempotencyKey: textOrNull(payload.idempotencyKey, 200) ?? undefined,
      },
    };
  }
  return { ok: true, input: { text: brief, source: "paste" } };
}

/**
 * `brief` is either the pasted contract text, or the JSON the owner chat prepares:
 * `{ contract, contractType?, ownerSide?, source?, sourceName?, unreadableSections?, idempotencyKey? }`.
 * Anything else is answered with what is missing, never with an invented review.
 */
export async function runContractReview(env: ContractEnv, tenantSlug: string, brief: string, now: Date): Promise<string> {
  const parsed = parseBrief(brief);
  if (!parsed.ok) return parsed.message;
  const text = parsed.input.text.trim();
  if (text.length < MIN_CONTRACT_CHARS) {
    return "النص اللي وصلني قصير أوي — ابعت نص العقد كامل (أو الملف النصي) وأنا أراجعه.";
  }
  if (parsed.input.text.length > MAX_CONTRACT_CHARS) {
    return "النص أطول من " + MAX_CONTRACT_CHARS + " حرف. مش هقصه في صمت لأن أخطر البنود ممكن تكون في الآخر: ابعته على أجزاء مع أرقام البنود.";
  }
  const saved = await saveContractReview(env, tenantSlug, { ...parsed.input, now });
  if (!saved.ok || !saved.review) return "مقدرتش أراجع العقد: " + saved.detail;
  return [
    renderOwnerSummaryEgyptianAr(saved.review),
    "المستند: " + saved.documentId + " · " + (saved.reviewTaskId ? "مهمة مراجعة: " + saved.reviewTaskId : "مهمة المراجعة محتاجة متابعة."),
    "مفيش أي إرسال أو توقيع من ميزان: المراجعة مسودة للمالك، والإرسال أو التوقيع الإلكتروني خطوة باعتماد منفصل (التوقيع عبر مزود مرخص من ITIDA).",
  ].join("\n");
}
