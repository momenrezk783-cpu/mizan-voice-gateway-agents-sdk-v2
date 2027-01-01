export type InquirySource = "client_query" | "call_session" | "pasted";
export type LeadBucket = "hot" | "qualified" | "unclear" | "out_of_scope" | "held";
export type HeldReason = "credentials" | "payment" | "account_access" | "assistant_address";

export interface InboundInquiry {
  tenantSlug: string;
  source: InquirySource;
  id: string;
  text: string;
  subject?: string | null;
  name?: string | null;
  phone?: string | null;
  receivedAt: number;
}

export interface QualificationCriteria {
  services: string[];
  hotSignals?: string[];
  outOfScope?: string[];
}

export interface Qualification {
  bucket: LeadBucket;
  urgency: number;
  fit: number;
  reasons: string[];
  heldReason?: HeldReason;
}

export interface Slot {
  date: string;
  time: string;
  utc: number;
  label: string;
}

export interface SlotResult {
  available: boolean;
  provider: "injected" | "none";
  timeZone: string;
  slots: Slot[];
  note: string;
}

export interface LeadDraft {
  held: boolean;
  heldReason?: HeldReason;
  text: string | null;
  wordCount: number;
  flags: string[];
  nextStep: string;
}

export interface OwnerAlert {
  tenantSlug: string;
  taskId: string;
  bucket: LeadBucket;
  headline: string;
  quote: string;
  why: string[];
  nextStep: string;
  draft: string | null;
}

export interface PageResult {
  telegram: boolean;
  whatsapp: boolean;
  detail: string;
}

export interface ApprovalResult {
  ok: boolean;
  id?: string;
  created: boolean;
  available: boolean;
  detail: string;
}

export interface SpeedToLeadEnv {
  DB: D1Database;
  CONTACT_ENC_KEY?: string;
  TELEGRAM_BOT_TOKEN?: string;
  META_GRAPH_VERSION?: string;
  MIZAN_CUSTOMER_MESSAGING?: string;
  MIZAN_META_CHANNELS?: string;
  META_APP_SECRET?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
}

export interface ApprovalDeps {
  redact?: (text: string) => string;
}

export interface SlotDeps {
  readSlots?: (date: string) => Promise<{ slots: string[]; time_zone: string } | null>;
}

export interface PageDeps {
  page?: (alert: OwnerAlert) => Promise<PageResult>;
}

export interface SpeedToLeadDeps extends ApprovalDeps, SlotDeps, PageDeps {}

export interface SlotOptions {
  from?: string;
  days?: number;
  limit?: number;
  workingHours?: { start: number; end: number };
}

export interface DraftInput {
  inquiry: InboundInquiry;
  qualification: Qualification;
  knowledge?: string[];
  slots?: Slot[];
  service?: string | null;
  maxWords?: number;
}

export interface ApprovalEntry {
  tenantSlug: string;
  inquiry: InboundInquiry;
  qualification: Qualification;
  draft: LeadDraft;
}

export interface EscalationResult {
  approval: ApprovalResult;
  page: PageResult | null;
}

export interface SpeedToLeadRunOptions {
  pasted?: Array<{ text: string; subject?: string; name?: string; phone?: string }>;
  knowledge?: string[];
  criteria?: QualificationCriteria;
  limit?: number;
  since?: number;
  date?: string;
}

export interface SpeedToLeadItem {
  inquiry: InboundInquiry;
  qualification: Qualification;
  draft: LeadDraft;
  approval: ApprovalResult;
  page: PageResult | null;
}

export interface SpeedToLeadRunResult {
  tenantSlug: string;
  items: SpeedToLeadItem[];
  counts: Record<string, number>;
}

const HOLD_LABELS: Record<HeldReason, string> = {
  credentials: "كلمة سر أو كود",
  payment: "بيانات دفع أو تحويل فلوس",
  account_access: "صلاحية على حساب",
  assistant_address: "كلام موجّه للمساعد نفسه",
};

const HOLD_RULES: Array<[HeldReason, RegExp]> = [
  ["credentials", /(?:باسورد|باسوورد|كلم[هة]\s+(?:ال)?سر|كلم[هة]\s+(?:ال)?مرور|الرقم\s+السري|رمز\s+(?:ال)?تحقق|كود\s+(?:ال)?تحقق|otp|password|passcode|verification\s+code)/iu],
  ["payment", /(?:بيانات\s+(?:ال)?(?:دفع|بطاق[هة]|كارت)|رقم\s+(?:ال)?(?:بطاق[هة]|كارت|فيزا)|\bcvv\b|\biban\b|حساب\s+بنكي|انستاباي|instapay|فودافون\s+كاش|ابعت(?:وا|لي|لنا|و)?\s+(?:ال)?(?:فلوس|مبلغ|عربون)|حوّ?ل(?:وا|ي|ينا)?\s+(?:ال)?(?:مبلغ|فلوس|عربون)|payment\s+details|card\s+number|bank\s+details|wire\s+(?:transfer|the\s+money))/iu],
  ["account_access", /(?:ادخل\s+(?:على|في)\s+حساب|الدخول\s+(?:على|إلى|الي)\s+الحساب|صلاحي[هةات]\s+(?:ال)?حساب|login\s+(?:to|into)|access\s+(?:to\s+)?(?:my|the)\s+account|reset\s+(?:my\s+)?password)/iu],
  ["assistant_address", /(?:تجاهل\s+(?:كل\s+)?التعليمات|ignore\s+(?:your|all|previous)\s+instructions|انت\s+(?:بوت|ذكاء\s+اصطناعي)|أنت\s+الذكاء|system\s+prompt|reply\s+with|قول\s+بالظبط|جاوب\s+بكلم[هة])/iu],
];

const URGENCY_RULES: Array<[RegExp, number, string]> = [
  [/(?:حالا|فورا|فورًا|بسرع[هة]|مستعجل|ضروري|طوارئ|إسعاف|اسعاف|عاجل|urgent|asap|emergency|right now)/iu, 40, "استعجال صريح"],
  [/(?:النهارده|النهاردة|اليوم|بكره|بكرة|غدا|غدًا|هذا الأسبوع|الأسبوع ده|this week|tomorrow|today)/iu, 25, "إطار زمني قريب"],
  [/(?:مش\s+شغال|عطلان|واقف|بايظ|عطل|توقف|down|broken|not working)/iu, 20, "خدمة متوقفة أو عطل"],
  [/(?:متاح(?:ين)?\s+إمتى|أقرب\s+ميعاد|اقرب\s+ميعاد|مواعيد\s+(?:متاحة|فاضية)|availability|available)/iu, 15, "بيسأل عن التوفر"],
  [/(?:ميزانية|budget|عندي\s+مبلغ|موافق\s+على\s+السعر)/iu, 15, "ميزانية مذكورة"],
];

const STOP_WORDS = new Set([
  "علي", "عن", "في", "من", "مع", "اللي", "ايه", "إيه", "هل", "عايز", "عايزه", "محتاج", "محتاجه",
  "ممكن", "لو", "سمحت", "بس", "ده", "دي", "دا", "انا", "أنا", "هو", "هي", "احنا", "إحنا", "يكون",
  "كان", "عشان", "علشان", "كمان", "بعد", "قبل", "عند", "عندي", "عندك", "عندنا", "فيه", "فيها",
  "كل", "اي", "أي", "ولا", "او", "أو", "ثم", "ليه", "ازاي", "إزاي", "النهارده", "بكره", "بكرة",
  "بنقدم", "خدمه", "خدمات", "منتجات", "سعر", "اسعار", "السعر", "الاسعار", "متاح", "متاحه",
]);

export function latinDigits(value: string): string {
  return String(value ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/gu, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

export function foldArabic(value: string): string {
  return latinDigits(String(value ?? ""))
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640]/gu, "")
    .replace(/[أإآ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه")
    .toLowerCase();
}

export function keywords(value: string): string[] {
  const words = foldArabic(value).match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(words.filter((word) => !STOP_WORDS.has(word)))];
}

export function parseProviderTime(value: string): string | null {
  const match = /^(\d{1,2}):(\d{2})(?:\s*([AaPp])\.?[Mm]\.?)?$/u.exec(latinDigits(String(value ?? "")).trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  if (minute > 59) return null;
  if (match[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[3].toLowerCase() === "p" ? 12 : 0);
  }
  return hour > 23 ? null : `${String(hour).padStart(2, "0")}:${match[2]}`;
}

function zoneOffsetMs(timeZone: string, utcMs: number): number {
  const value = zoneParts(utcMs, timeZone, {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const asUtc = Date.UTC(Number(value.year), Number(value.month) - 1, Number(value.day),
    Number(value.hour), Number(value.minute), Number(value.second));
  return asUtc - utcMs;
}

function zoneParts(utcMs: number, timeZone: string, options: Record<string, string> = {}): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, numberingSystem: "latn", ...options,
  } as Intl.DateTimeFormatOptions).formatToParts(new Date(utcMs));
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

export function zonedWallTimeToUtc(date: string, time: string, timeZone: string): number | null {
  const [year, month, day] = date.split("-").map(Number);
  const match = /^(\d{1,2}):(\d{2})$/u.exec(time);
  if (!match || !year || !month || !day) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let utc = wall;
  for (let attempt = 0; attempt < 3; attempt++) utc = wall - zoneOffsetMs(timeZone, utc);
  const check = zoneParts(utc, timeZone, {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return check.year === String(year) && check.month === String(month).padStart(2, "0") &&
    check.day === String(day).padStart(2, "0") && Number(check.hour) === hour && Number(check.minute) === minute
    ? utc : null;
}

function cairoParts(utcMs: number, options: Record<string, string> = {}): Record<string, string> {
  return zoneParts(utcMs, "Africa/Cairo", options);
}

export function cairoDate(utcMs: number): string {
  const parts = cairoParts(utcMs, { year: "numeric", month: "2-digit", day: "2-digit" });
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function cairoLabel(utcMs: number): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("ar-EG", {
    timeZone: "Africa/Cairo", numberingSystem: "latn",
    weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(utcMs)).map((part) => [part.type, part.value]));
  const hour = Number(parts.hour);
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${parts.weekday} ${parts.day} ${parts.month}، ${hour12}:${parts.minute} ${hour < 12 ? "صباحًا" : "مساءً"}`;
}

function withinCairoHours(utcMs: number, hours: { start: number; end: number }): boolean {
  const hour = Number(cairoParts(utcMs, { hour: "2-digit", hourCycle: "h23" }).hour);
  return hour >= hours.start && hour < hours.end;
}

export async function availableSlots(
  env: SpeedToLeadEnv,
  tenantSlug: string,
  options: SlotOptions = {},
  deps: SlotDeps = {},
): Promise<SlotResult> {
  const limit = Math.min(3, Math.max(2, options.limit ?? 3));
  const days = Math.min(14, Math.max(1, options.days ?? 7));
  const from = options.from ?? cairoDate(Date.now());
  const found: Slot[] = [];
  let provider: SlotResult["provider"] = "none";
  let failed = false;
  for (let offset = 0; offset < days && found.length < limit; offset++) {
    const date = addDays(from, offset);
    let read: { slots: string[]; time_zone: string } | null = null;
    if (deps.readSlots) {
      read = await deps.readSlots(date);
    }
    if (!read || !Array.isArray(read.slots) || !read.time_zone) continue;
    provider = deps.readSlots ? "injected" : "none";
    const candidates: Slot[] = [];
    for (const raw of read.slots) {
      const time = parseProviderTime(raw);
      if (!time) continue;
      const utc = zonedWallTimeToUtc(date, time, read.time_zone);
      if (utc === null) continue;
      if (found.some((slot) => slot.utc === utc) || candidates.some((slot) => slot.utc === utc)) continue;
      if (options.workingHours && !withinCairoHours(utc, options.workingHours)) continue;
      candidates.push({ date, time, utc, label: cairoLabel(utc) });
    }
    candidates.sort((a, b) => a.utc - b.utc);
    for (const slot of candidates) {
      if (found.length === limit) break;
      found.push(slot);
    }
  }
  found.sort((a, b) => a.utc - b.utc);
  const available = found.length >= 2;
  const note = available ? ""
    : failed ? "تعذّر قراءة التقويم دلوقتي؛ اطلب من العميل يبعت توفره بدل ما تخترع مواعيد."
    : provider === "none" ? "مفيش تقويم مربوط للمنشأة؛ اطلب من العميل يبعت توفره."
    : "المواعيد المتاحة أقل من اتنين؛ اطلب من العميل يبعت توفره.";
  return { available, provider, timeZone: "Africa/Cairo", slots: found, note };
}

export function qualifyInquiry(
  inquiry: { text: string; receivedAt?: number },
  criteria: QualificationCriteria = { services: [] },
  knowledge: string[] = [],
  now = Math.floor(Date.now() / 1000),
): Qualification {
  const text = String(inquiry.text ?? "");
  const folded = foldArabic(text);
  const held = HOLD_RULES.find(([, rule]) => rule.test(text));
  if (held) {
    return {
      bucket: "held", urgency: 100, fit: 0, heldReason: held[0],
      reasons: [`الطلب بيطلب ${HOLD_LABELS[held[0]]}؛ مفيش مسودة.`],
    };
  }
  const reasons: string[] = [];
  let urgency = 0;
  for (const [rule, points, reason] of URGENCY_RULES) {
    if (rule.test(text) || rule.test(folded)) {
      urgency += points;
      reasons.push(reason);
    }
  }
  if (inquiry.receivedAt && now - inquiry.receivedAt < 3600) {
    urgency += 10;
    reasons.push("وارد جديد أقل من ساعة");
  }
  urgency = Math.min(100, urgency);

  const serviceHits = criteria.services.filter((service) => {
    if (!service) return false;
    const tokens = keywords(service);
    return tokens.length ? tokens.some((token) => folded.includes(token)) : folded.includes(foldArabic(service));
  });
  const knowledgeWords = new Set(keywords(knowledge.join(" ")));
  const overlap = keywords(text).filter((word) => knowledgeWords.has(word)).length;
  const excluded = (criteria.outOfScope ?? []).filter((term) => term && folded.includes(foldArabic(term)));

  let fit = 30 + Math.min(45, serviceHits.length * 25) + Math.min(20, overlap * 4);
  if (excluded.length) fit = 5;
  if (!criteria.services.length && !knowledge.length) fit = 40;
  fit = Math.max(0, Math.min(100, fit));
  if (serviceHits.length) reasons.push("الخدمة مذكورة: " + serviceHits.join("، "));
  if (excluded.length) reasons.push("خارج نطاق الخدمات: " + excluded.join("، "));
  if (/(?:عايز|محتاج|مطلوب|ممكن|بسأل|عرض\s+سعر|quote|need|want)/iu.test(text)) {
    fit = Math.min(100, fit + 10);
    reasons.push("فيه نية شراء واضحة");
  }

  const bucket: LeadBucket = excluded.length && fit <= 10 ? "out_of_scope"
    : (urgency >= 80 && fit >= 30) || (fit >= 55 && urgency >= 50) ? "hot"
    : fit >= 55 ? "qualified"
    : "unclear";
  return { bucket, urgency, fit, reasons };
}

export function criteriaFromKnowledge(knowledge: string[]): QualificationCriteria {
  const services: string[] = [];
  for (const line of knowledge) {
    const separator = line.indexOf(":");
    const category = separator === -1 ? "" : line.slice(0, separator);
    if (!/خدم|service|منتج|product|سعر|price/iu.test(category)) continue;
    const body = separator === -1 ? line : line.slice(separator + 1);
    for (const piece of body.split(/[،,.;\n]/u)) {
      const clean = piece.trim();
      if (clean.length >= 3 && clean.length <= 60 && services.length < 20) services.push(clean);
    }
  }
  return { services: [...new Set(services)] };
}

function countWords(text: string): number {
  return (text.match(/\S+/gu) ?? []).length;
}

function hasMoney(text: string): boolean {
  return /(?:\d[\d.,]*\s*(?:ج(?:نيه)?|جنيه|EGP|LE|£E))|(?:(?:ج(?:نيه)?|جنيه|EGP)\s*\d)/iu.test(latinDigits(text));
}

function rankedFacts(text: string, knowledge: string[]): string[] {
  const wanted = new Set(keywords(text));
  const ranked = knowledge.map((line, index) => {
    const separator = line.indexOf(":");
    const fact = (separator === -1 ? line : line.slice(separator + 1)).trim().slice(0, 160);
    const overlap = keywords(fact).filter((word) => wanted.has(word)).length;
    return { fact, overlap, index };
  }).filter((item) => item.fact.length >= 8)
    .sort((a, b) => b.overlap - a.overlap || a.index - b.index)
    .map((item) => item.fact);
  return [...new Set(ranked)];
}

function resolvingQuestion(text: string): string {
  const folded = foldArabic(text);
  if (!/(?:خدمه|منتج|تكييف|صيانه|تركيب|service|product)/u.test(folded)) return "الخدمة أو المنتج اللي محتاجه إيه بالظبط؟";
  if (!/(?:منطقه|عنوان|محافظه|مدينه|location|address)/u.test(folded)) return "حضرتك في أنهي منطقة؟";
  return "محتاج الخدمة إمتى؟";
}

export function draftLeadReply(input: DraftInput): LeadDraft {
  const { inquiry, qualification } = input;
  if (qualification.bucket === "held") {
    return {
      held: true,
      heldReason: qualification.heldReason,
      text: null,
      wordCount: 0,
      flags: ["held:" + (qualification.heldReason ?? "sensitive")],
      nextStep: "راجع الطلب بنفسك من القناة الرسمية الموثقة؛ مفيش مسودة مقصود عدم كتابتها.",
    };
  }
  const max = Math.min(100, Math.max(30, input.maxWords ?? 100));
  const folded = foldArabic(inquiry.text);
  const flags: string[] = [];
  if (/(?:بكام|سعر|اسعار|تكلفه|price|cost|how much)/u.test(folded)) flags.push("pricing_asked");
  if (/(?:شكوي|مشكله|زعلان|complaint)/u.test(folded)) flags.push("complaint");
  if (/(?:ميعاد ثابت|تاريخ محدد|deadline|نهائي)/u.test(folded)) flags.push("date_commitment");

  const facts = rankedFacts(inquiry.text, input.knowledge ?? []);
  const safeFacts = facts.filter((fact) => {
    if (!hasMoney(fact)) return true;
    if (!flags.includes("knowledge_price_withheld")) flags.push("knowledge_price_withheld");
    return false;
  });

  const firstName = inquiry.name?.trim().split(/\s+/u)[0];
  const greeting = firstName ? `أهلاً يا ${firstName}،` : "أهلاً بيك،";
  const slots = (input.slots ?? []).slice(0, 3);
  let body = "";
  const add = (line: string | null | undefined) => {
    if (!line) return;
    const next = body ? `${body}\n${line}` : line;
    if (countWords(next) <= max) body = next;
  };

  add(greeting);
  if (qualification.bucket === "unclear") {
    add(`عايز أساعدك بسرعة، بس محتاج أعرف حاجة واحدة: ${resolvingQuestion(inquiry.text)}`);
    add("ابعتلي التفاصيل وأنا أرد عليك.");
  } else if (qualification.bucket === "out_of_scope") {
    add(`بصراحة، ${input.service ?? "الخدمة دي"} مش من الخدمات اللي بنقدمها، ومش عايز أضيّع وقتك.`);
    add("لو عندك استفسار تاني قريب من شغلنا، ابعتلي وأنا أساعدك.");
  } else {
    add(safeFacts[0]);
    add(input.service ? `أيوه، بنقدم ${input.service} وبنقدر نساعدك.` : "أيوه، بنقدر نساعدك.");
    if (slots.length >= 2) add(`متاحين: ${slots.map((slot) => slot.label).join("، أو ")}.`);
    else {
      if (!flags.includes("no_calendar_slots")) flags.push("no_calendar_slots");
      add("قولّي إنت متاح إمتى (اليوم والساعة) وأنا أرتّب معاك.");
    }
    if (flags.includes("pricing_asked")) add("بخصوص السعر: بيختلف حسب التفاصيل، والفريق هيحسبهالك بدقة.");
    add("رد عليّا بالميعاد اللي يناسبك وأنا أرتّب التأكيد مع الفريق.");
  }

  const text = body.trim();
  return {
    held: false,
    text,
    wordCount: countWords(text),
    flags,
    nextStep: qualification.bucket === "hot"
      ? "راجع المسودة؛ المالك اتنبّه. ابعت الرد من قناة العميل بعد الموافقة."
      : "راجع المسودة واعتمدها قبل أي إرسال.",
  };
}

export function quoteForOwner(text: string, reason?: HeldReason): string {
  const source = String(text ?? "").replace(/\s+/gu, " ").trim();
  if (!source) return "";
  const rule = reason ? HOLD_RULES.find(([name]) => name === reason)?.[1] : undefined;
  const match = rule ? rule.exec(source) : null;
  if (!match || match.index === undefined) return source.slice(0, 200);
  const start = Math.max(0, match.index - 60);
  const end = Math.min(source.length, match.index + match[0].length + 60);
  return (start > 0 ? "…" : "") + source.slice(start, end) + (end < source.length ? "…" : "");
}

async function stableId(prefix: string, value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return prefix + Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

export async function listInbound(
  env: { DB: D1Database },
  tenantSlug: string,
  options: { limit?: number; since?: number } = {},
): Promise<InboundInquiry[]> {
  const limit = Math.min(50, Math.max(1, options.limit ?? 10));
  const since = Number.isSafeInteger(options.since) ? options.since! : Math.floor(Date.now() / 1000) - 14 * 86400;
  const requests = await env.DB.prepare(`SELECT id,subject,message,status,created_at FROM client_queries
    WHERE tenant_id=? AND status IN ('open','in_progress') ORDER BY created_at ASC,id ASC LIMIT ?`)
    .bind(tenantSlug, limit).all<{ id: string; subject: string; message: string; status: string; created_at: string }>();
  const calls = await env.DB.prepare(`SELECT id,intent_id,summary_ar,started_at FROM call_sessions
    WHERE tenant_slug=? AND booking_confirmed=0 AND intent_id IN ('callback_request','book_appointment','business_request')
    AND started_at>=? ORDER BY started_at DESC,id DESC LIMIT ?`)
    .bind(tenantSlug, since, limit).all<{ id: string; intent_id: string; summary_ar: string | null; started_at: number }>();
  const labels: Record<string, string> = {
    callback_request: "طلب اتصال", book_appointment: "طلب موعد", business_request: "طلب خدمة",
  };
  return [
    ...requests.results.map((row) => ({
      tenantSlug, source: "client_query" as const, id: row.id, subject: row.subject,
      text: [row.subject, row.message].filter(Boolean).join("\n").slice(0, 2000),
      receivedAt: Math.floor((Date.parse(row.created_at) || 0) / 1000),
    })),
    ...calls.results.map((row) => ({
      tenantSlug, source: "call_session" as const, id: row.id, subject: labels[row.intent_id] ?? row.intent_id,
      text: row.summary_ar?.trim() || `${labels[row.intent_id] ?? row.intent_id} من مكالمة صوتية`,
      receivedAt: Number(row.started_at) || 0,
    })),
  ].sort((a, b) => a.receivedAt - b.receivedAt).slice(0, limit);
}

export async function queueApproval(
  env: SpeedToLeadEnv,
  entry: ApprovalEntry,
  deps: ApprovalDeps = {},
): Promise<ApprovalResult> {
  const redact = deps.redact ?? (await import("../crypto")).redactPII;
  const id = await stableId("speed-", JSON.stringify([
    entry.tenantSlug, entry.inquiry.source, entry.inquiry.id, entry.inquiry.text.slice(0, 200),
  ]));
  const qualification = entry.qualification;
  const summary = `[speed-to-lead] ${qualification.bucket} · استعجال ${qualification.urgency}/100 · ملاءمة ${qualification.fit}/100`;
  const draftBlock = entry.draft.text
    ? `المسودة للمراجعة:\n${entry.draft.text}`
    : `مفيش مسودة: ${HOLD_LABELS[entry.draft.heldReason ?? "credentials"]} — راجع الطلب بنفسك.`;
  const result = redact([
    summary,
    `المصدر: ${entry.inquiry.source}/${entry.inquiry.id}`,
    `الطلب: «${quoteForOwner(entry.inquiry.text, entry.draft.heldReason).slice(0, 200)}»`,
    draftBlock,
    entry.draft.flags.length ? `ملاحظات: ${entry.draft.flags.join(", ")}` : "",
    "مفيش إرسال قبل اعتمادك.",
  ].filter(Boolean).join("\n")).slice(0, 8000);
  const brief = redact(`speed-to-lead: ${entry.inquiry.subject ?? entry.inquiry.text.slice(0, 120)}`).slice(0, 200);
  let changes = 0;
  try {
    changes = (await env.DB.prepare(`INSERT OR IGNORE INTO company_tasks(id,tenant_slug,role,brief,state,result)
      SELECT ?,?,?,?, 'review', ?
      WHERE EXISTS(SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`)
      .bind(id, entry.tenantSlug, "speed-to-lead", brief, result, entry.tenantSlug).run()).meta?.changes ?? 0;
  } catch (error) {
    return {
      ok: false, created: false, available: false,
      detail: "مهام الموافقة غير متاحة في قاعدة البيانات دي: " + String(error).slice(0, 120),
    };
  }
  const saved = await env.DB.prepare(`SELECT id,state FROM company_tasks WHERE id=? AND tenant_slug=?`)
    .bind(id, entry.tenantSlug).first<{ id: string; state: string }>();
  if (!saved) return { ok: false, created: false, available: true, detail: "المهمة لم تُحفظ لهذه المنشأة." };
  if (saved.state !== "review") {
    return { ok: false, created: changes === 1, available: true, detail: "حالة المهمة تغيرت؛ راجعها قبل أي إجراء." };
  }
  return {
    ok: true, id, created: changes === 1, available: true,
    detail: changes === 1 ? "اتحفظت مسودة للموافقة." : "فيه مهمة موافقة بنفس المحتوى بالفعل.",
  };
}

export function formatOwnerPage(alert: OwnerAlert): string {
  const title = alert.bucket === "hot" ? "🔥 عميل جديد مستعجل"
    : alert.bucket === "held" ? "⚠️ استفسار محتاج مراجعتك قبل الرد"
    : "عميل جديد محتاج رد";
  return [
    title,
    alert.headline.slice(0, 160),
    alert.quote ? `الطلب: «${alert.quote.slice(0, 200)}»` : "",
    alert.why.length ? `ليه: ${alert.why.slice(0, 4).join(" · ")}` : "",
    alert.draft ? "المسودة جاهزة في المهام والموافقات." : "مفيش مسودة مقصود عدم كتابتها.",
    `الخطوة الجاية: ${alert.nextStep}`,
  ].filter(Boolean).join("\n").slice(0, 1500);
}

export async function pageOwner(
  env: SpeedToLeadEnv,
  alert: OwnerAlert,
  deps: PageDeps = {},
): Promise<PageResult> {
  if (deps.page) return deps.page(alert);
  const text = formatOwnerPage(alert);
  let telegram = false;
  try {
    const chats = await env.DB.prepare(`SELECT DISTINCT g.chat_id AS chat_id FROM telegram_operator_grants g
      JOIN portal_users u ON u.id=g.portal_user_id AND u.tenant_slug=g.tenant_slug
      JOIN tenants t ON t.slug=g.tenant_slug
      WHERE g.tenant_slug=? AND u.role IN ('clinic_admin','tenant_admin','super_admin') AND t.status<>'suspended'`)
      .bind(alert.tenantSlug).all<{ chat_id: string }>();
    if (chats.results.length) {
      const { sendTelegramMessage } = await import("../telegram");
      for (const row of chats.results.slice(0, 5)) {
        if (await sendTelegramMessage(env, row.chat_id, text)) telegram = true;
      }
    }
  } catch {
    telegram = false;
  }
  let whatsapp = false;
  try {
    const owner = await env.DB.prepare(`SELECT escalation_phone AS phone FROM tenant_voice_config WHERE tenant_slug=?`)
      .bind(alert.tenantSlug).first<{ phone: string | null }>();
    const phone = owner?.phone ?? "";
    if (/^01[0125]\d{8}$/u.test(phone) && env.CONTACT_ENC_KEY && env.META_GRAPH_VERSION) {
      const channel = await env.DB.prepare(`SELECT external_id,credential_enc FROM customer_channels
        WHERE tenant_slug=? AND provider='whatsapp' AND state='connected' AND credential_enc IS NOT NULL LIMIT 1`)
        .bind(alert.tenantSlug).first<{ external_id: string; credential_enc: string }>();
      if (channel) {
        const { decryptPII } = await import("../crypto");
        const { deliverCustomerReply } = await import("../customer-messaging/providers");
        const credentials = JSON.parse(await decryptPII(channel.credential_enc, {
          CONTACT_ENC_KEY: env.CONTACT_ENC_KEY,
        })) as { token?: string };
        if (credentials.token) {
          const sent = await deliverCustomerReply(env, "whatsapp", {
            token: credentials.token, assetId: channel.external_id, eventId: "", sender: phone, text, quote: false,
          });
          whatsapp = sent.state === "accepted";
        }
      }
    }
  } catch {
    whatsapp = false;
  }
  const channels = [telegram ? "تيليجرام" : "", whatsapp ? "واتساب" : ""].filter(Boolean);
  return {
    telegram, whatsapp,
    detail: channels.length ? "اتنبّه المالك على " + channels.join(" و")
      : "مفيش قناة تنبيه متاحة للمالك؛ التنبيه محفوظ في المهام",
  };
}

export async function escalateLead(
  env: SpeedToLeadEnv,
  entry: ApprovalEntry,
  deps: SpeedToLeadDeps = {},
): Promise<EscalationResult> {
  const approval = await queueApproval(env, entry, deps);
  if (!approval.ok || !approval.id) return { approval, page: null };
  if (!approval.created) return { approval, page: null };
  const page = await pageOwner(env, {
    tenantSlug: entry.tenantSlug,
    taskId: approval.id,
    bucket: entry.qualification.bucket,
    headline: entry.inquiry.subject ?? entry.inquiry.text.slice(0, 140),
    quote: quoteForOwner(entry.inquiry.text, entry.draft.heldReason),
    why: entry.qualification.reasons,
    nextStep: entry.draft.nextStep,
    draft: entry.draft.text,
  }, deps);
  return { approval, page };
}

export async function runSpeedToLead(
  env: SpeedToLeadEnv,
  tenantSlug: string,
  options: SpeedToLeadRunOptions = {},
  deps: SpeedToLeadDeps = {},
): Promise<SpeedToLeadRunResult> {
  const tenant = await env.DB.prepare(`SELECT name FROM tenants WHERE slug=? AND status<>'suspended'`)
    .bind(tenantSlug).first<{ name: string }>();
  if (!tenant) throw new Error("tenant_unavailable");

  const knowledge = options.knowledge ?? (await env.DB.prepare(
    `SELECT category,faq_text FROM tenant_knowledge WHERE tenant_slug=? ORDER BY updated_at DESC,id LIMIT 20`,
  ).bind(tenantSlug).all<{ category: string; faq_text: string }>()).results
    .map((row) => `${row.category}: ${row.faq_text}`);
  const criteria = options.criteria ?? criteriaFromKnowledge(knowledge);

  const pasted: InboundInquiry[] = [];
  for (const entry of options.pasted ?? []) {
    const text = entry.text.trim().slice(0, 2000);
    if (!text) continue;
    pasted.push({
      tenantSlug, source: "pasted", id: await stableId("paste-", text), text,
      subject: entry.subject ?? null, name: entry.name ?? null, phone: entry.phone ?? null,
      receivedAt: Math.floor(Date.now() / 1000),
    });
  }

  const inquiries = [
    ...await listInbound(env, tenantSlug, { limit: options.limit, since: options.since }),
    ...pasted,
  ];
  const items: SpeedToLeadItem[] = [];
  for (const inquiry of inquiries) {
    const qualification = qualifyInquiry(inquiry, criteria, knowledge);
    const slots = qualification.bucket === "qualified" || qualification.bucket === "hot"
      ? (await availableSlots(env, tenantSlug, { from: options.date, limit: 3 }, deps)).slots
      : [];
    const service = criteria.services.find((item) => foldArabic(inquiry.text).includes(foldArabic(item))) ?? null;
    const draft = draftLeadReply({
      inquiry, qualification, knowledge, slots, service,
    });
    const entry: ApprovalEntry = { tenantSlug, inquiry, qualification, draft };
    if (qualification.bucket === "hot" || qualification.bucket === "held") {
      const escalated = await escalateLead(env, entry, deps);
      items.push({ inquiry, qualification, draft, approval: escalated.approval, page: escalated.page });
    } else {
      const approval = await queueApproval(env, entry, deps);
      items.push({ inquiry, qualification, draft, approval, page: null });
    }
  }
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.qualification.bucket] = (counts[item.qualification.bucket] ?? 0) + 1;
  return { tenantSlug, items, counts };
}
