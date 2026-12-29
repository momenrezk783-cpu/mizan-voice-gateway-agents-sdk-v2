/**
 * Mizan Lead Finder skill.
 *
 * Turns "عايز عملاء أكتر" into a ranked list of named companies with a reason
 * on every row. The ideal customer profile is derived from the tenant's own
 * records (`business_customers` + `business_opportunities`), never from an
 * abstract description the owner gives. Candidates come from a connected
 * source (an uploaded CSV, web research rows) or, with no
 * connector, from the tenant's own open pipeline.
 *
 * Rules this file keeps, as the rest of the business layer does:
 *   - every D1 statement is tenant-scoped (tenant_slug)
 *   - a missing number is null and renders "غير متاح", never 0
 *   - EGP amounts always carry the ISO code
 *   - timestamps render in Africa/Cairo
 *   - Egyptian mobiles normalize to 01[0125]xxxxxxxx
 *   - a contact route that is not verified is marked inferred
 *   - the CRM write only happens after an explicit approval task
 *
 * Placement: src/lib/skills/lead-finder.ts
 */
import type { BusinessEnv } from "../business-core";

export type LeadEnv = BusinessEnv;

const DAY_SECONDS = 86_400;
const TENURE_DAYS = 90;
const QUARTILE = 0.25;
const MIN_CUSTOMERS_FOR_ICP = 10;
const MAX_ICP_CRITERIA = 5;
export const LEAD_MIN_SCORE = 4;
const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 100;
const MAX_ROWS = 500;

const TENANT_RE = /^[a-z0-9][a-z0-9-]{1,62}$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.+Z-]+)?$/u;

// ---------------------------------------------------------------------------
// Formatting: numbers keep their absence, money keeps its currency, time is Cairo
// ---------------------------------------------------------------------------
const NUMBER_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const CAIRO_FORMAT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Cairo", dateStyle: "medium", timeStyle: "short",
});

/** A number that was never recorded is "غير متاح", not zero. */
export function formatEgp(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? NUMBER_FORMAT.format(value) + " EGP" : "غير متاح";
}

export function cairoTimestamp(epochSeconds: number): string {
  return CAIRO_FORMAT.format(new Date(epochSeconds * 1000)) + " (Africa/Cairo)";
}

const ARABIC_INDIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/gu;

/** Arabic-Indic and extended Arabic-Indic digits become ASCII, as manager.ts's normalizeDigits does. */
function normalizeDigits(value: string): string {
  return value.replace(ARABIC_INDIC_DIGITS, digit => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

/** Same normalization as the conversation manager's phone_eg validator. */
export function normalizeEgyptMobile(raw: unknown): string | null {
  let digits = normalizeDigits(String(raw ?? "")).replace(/[^\d+]/gu, "");
  digits = digits.replace(/^(?:\+20|0020|20)/u, "0");
  if (/^1[0125]\d{8}$/u.test(digits)) digits = "0" + digits;
  return /^01[0125]\d{8}$/u.test(digits) ? digits : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

// ---------------------------------------------------------------------------
// Reading the tenant's own records
// ---------------------------------------------------------------------------
export interface TenantCustomerRow {
  phone_key: string;
  organization: string | null;
  source: string;
  first_seen_at: number;
  last_seen_at: number;
}

export interface TenantOpportunityRow {
  phone_key: string | null;
  title: string;
  stage: string;
  value_egp: number | null;
  created_at: number;
  updated_at: number;
}

const WON_STAGE = "won";
const OPEN_STAGES: ReadonlySet<string> = new Set(["new", "qualified", "quotation", "negotiation", "on_hold"]);

// Migration 025 may be partially or wholly absent: a missing business table or
// column means "unavailable", never a crashed run (business-core.ts's rule).
function isMissingLedger(error: unknown): boolean {
  return /no such (?:table|column|index)/iu.test(String(error)) || /has no column named/iu.test(String(error));
}

export interface CustomerAggregate {
  phone_key: string;
  organization: string | null;
  source: string;
  first_seen_at: number;
  last_seen_at: number;
  /** Sum of won values, or null when no won deal exists or a value is missing. */
  won_egp: number | null;
  /** Sum of open-pipeline values, same absence rules. */
  open_egp: number | null;
  won_count: number;
  opportunity_count: number;
  last_activity_at: number;
  titles: string[];
  /** Ordering only. Never rendered: it treats an unknown value as nothing. */
  ranking_value: number;
}

/** A sum is only honest when every term is known. */
function sumKnown(values: Array<number | null>): number | null {
  if (!values.length) return null;
  let total = 0;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) return null;
    total += value;
  }
  return Math.round(total);
}

export function aggregateCustomers(
  customers: TenantCustomerRow[],
  opportunities: TenantOpportunityRow[],
): CustomerAggregate[] {
  const byKey = new Map<string, TenantOpportunityRow[]>();
  for (const opportunity of opportunities) {
    if (!opportunity.phone_key) continue;
    const list = byKey.get(opportunity.phone_key) ?? [];
    list.push(opportunity);
    byKey.set(opportunity.phone_key, list);
  }
  const aggregates = customers.map(customer => {
    const rows = byKey.get(customer.phone_key) ?? [];
    const won = rows.filter(row => row.stage === WON_STAGE);
    const open = rows.filter(row => OPEN_STAGES.has(row.stage));
    const wonEgp = sumKnown(won.map(row => row.value_egp));
    const openEgp = sumKnown(open.map(row => row.value_egp));
    const lastOpportunityAt = rows.reduce((max, row) => Math.max(max, row.updated_at ?? 0), 0);
    return {
      phone_key: customer.phone_key,
      organization: customer.organization ? customer.organization.trim().slice(0, 120) : null,
      source: (customer.source || "unknown").slice(0, 32),
      first_seen_at: customer.first_seen_at,
      last_seen_at: customer.last_seen_at,
      won_egp: wonEgp,
      open_egp: openEgp,
      won_count: won.length,
      opportunity_count: rows.length,
      last_activity_at: Math.max(customer.last_seen_at ?? 0, lastOpportunityAt),
      titles: rows.map(row => String(row.title ?? "").trim()).filter(Boolean),
      ranking_value: (wonEgp ?? 0) + Math.round(0.3 * (openEgp ?? 0)),
    };
  });
  return aggregates.sort((a, b) =>
    b.ranking_value - a.ranking_value ||
    b.last_activity_at - a.last_activity_at ||
    (a.phone_key < b.phone_key ? -1 : a.phone_key > b.phone_key ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Step 1: the ideal customer profile, from the top quartile
// ---------------------------------------------------------------------------
export type IcpDimension = "source" | "organization" | "tenure" | "repeat";

export interface IcpCriterion {
  dimension: IcpDimension;
  value: string;
  direction: "match" | "avoid";
  top_share: number;
  bottom_share: number;
  evidence_top: number;
  evidence_bottom: number;
}

export interface IcpProfile {
  /** Null when the business ledger (migration 025) is unavailable. */
  customer_count: number | null;
  top_quartile_size: number | null;
  sufficient_data: boolean;
  criteria: IcpCriterion[];
  sector_terms: string[];
  top_value_median_egp: number | null;
  summary_ar: string;
}

const DIMENSION_LABELS: Record<IcpDimension, string> = {
  source: "المصدر", organization: "تسجيل الشركة", tenure: "مدة العلاقة", repeat: "تكرار الفرص",
};
const VALUE_LABELS: Record<string, string> = {
  has_organization: "الشركة مسجلة", no_organization: "بدون شركة مسجلة",
  established: "علاقة قديمة (٩٠ يوم أو أكثر)", new: "علاقة جديدة",
  repeat: "أكثر من فرصة", single: "فرصة واحدة",
};

const SECTOR_STOPWORDS: ReadonlySet<string> = new Set([
  "شركة", "مؤسسة", "للتجارة", "للمقاولات", "والتوريدات", "ذات", "مسؤولية", "محدودة", "محدود",
  "المصرية", "مصر", "جروب", "group", "company", "trading", "import", "export", "services", "service",
  "contracting", "general", "international",
]);

function features(customer: CustomerAggregate, nowEpoch: number): Record<IcpDimension, string> {
  return {
    source: customer.source,
    organization: customer.organization ? "has_organization" : "no_organization",
    tenure: nowEpoch - customer.first_seen_at >= TENURE_DAYS * DAY_SECONDS ? "established" : "new",
    repeat: customer.opportunity_count >= 2 ? "repeat" : "single",
  };
}

/** Terms shared by at least two top customers' names or deal titles. */
export function sectorTerms(top: CustomerAggregate[]): string[] {
  const counts = new Map<string, number>();
  for (const customer of top) {
    const text = [customer.organization ?? "", ...customer.titles].join(" ");
    for (const raw of text.split(/[^\p{L}\p{N}]+/u)) {
      const token = raw.trim().toLowerCase();
      if (token.length < 4 || /^\d+$/u.test(token) || SECTOR_STOPWORDS.has(token)) continue;
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 6)
    .map(([term]) => term);
}

export function deriveIcp(customers: CustomerAggregate[], nowEpoch: number): IcpProfile {
  const count = customers.length;
  const sufficient = count >= MIN_CUSTOMERS_FOR_ICP;
  const quartile = Math.max(1, Math.round(count * QUARTILE));
  const top = customers.slice(0, quartile);
  const bottom = count > quartile ? customers.slice(-quartile) : customers.slice(0, quartile);
  const criteria: IcpCriterion[] = [];
  if (sufficient) {
    const topFeatures = top.map(customer => features(customer, nowEpoch));
    const bottomFeatures = bottom.map(customer => features(customer, nowEpoch));
    for (const dimension of Object.keys(DIMENSION_LABELS) as IcpDimension[]) {
      const values = new Set<string>([
        ...topFeatures.map(row => row[dimension]),
        ...bottomFeatures.map(row => row[dimension]),
      ]);
      let best: IcpCriterion | null = null;
      for (const value of values) {
        const topHits = topFeatures.filter(row => row[dimension] === value).length;
        const bottomHits = bottomFeatures.filter(row => row[dimension] === value).length;
        const topShare = round1(topHits / top.length);
        const bottomShare = round1(bottomHits / bottom.length);
        const gap = topShare - bottomShare;
        const direction = topShare >= 0.6 && gap >= 0.3 ? "match" as const
          : bottomShare >= 0.6 && -gap >= 0.3 ? "avoid" as const : null;
        if (!direction) continue;
        const candidate: IcpCriterion = {
          dimension, value, direction, top_share: topShare, bottom_share: bottomShare,
          evidence_top: topHits, evidence_bottom: bottomHits,
        };
        if (!best || Math.abs(gap) > Math.abs(best.top_share - best.bottom_share)) best = candidate;
      }
      if (best) criteria.push(best);
    }
  }
  criteria.sort((a, b) =>
    (a.direction === b.direction ? 0 : a.direction === "match" ? -1 : 1) ||
    Math.abs(b.top_share - b.bottom_share) - Math.abs(a.top_share - a.bottom_share) ||
    (a.dimension < b.dimension ? -1 : 1));
  const kept = criteria.slice(0, MAX_ICP_CRITERIA);
  const topValueMedian = median(top.map(customer => customer.won_egp).filter((value): value is number => value !== null));
  return {
    customer_count: count,
    top_quartile_size: quartile,
    sufficient_data: sufficient,
    criteria: kept,
    sector_terms: sufficient ? sectorTerms(top) : [],
    top_value_median_egp: topValueMedian,
    summary_ar: profileSummary({ customer_count: count, sufficient_data: sufficient, criteria: kept }),
  };
}

function profileSummary(profile: Pick<IcpProfile, "customer_count" | "sufficient_data" | "criteria">): string {
  if (profile.customer_count === null) {
    return "لا تتوافر بيانات عملاء بعد؛ سجل المنشأة غير متاح حتى تطبيق migration 025.";
  }
  if (!profile.sufficient_data) {
    return `بيانات العملاء قليلة (${profile.customer_count}) — الملف التقديري مبني على حكم المالك وليس تحليلًا إحصائيًا.`;
  }
  const describe = (criterion: IcpCriterion) =>
    VALUE_LABELS[criterion.value] ?? `${DIMENSION_LABELS[criterion.dimension]}: ${criterion.value}`;
  const matches = profile.criteria.filter(criterion => criterion.direction === "match").map(describe);
  const avoids = profile.criteria.filter(criterion => criterion.direction === "avoid").map(describe);
  return "أفضل عملائك: " + (matches.join("، ") || "لا يوجد نمط واضح") +
    (avoids.length ? ". نمط أقل جودة: " + avoids.join("، ") : "");
}

// ---------------------------------------------------------------------------
// Step 2: candidates
// ---------------------------------------------------------------------------
export interface LeadSignal {
  kind: string;
  label: string;
  /** ISO date. A signal without a date and a source is dropped, never invented. */
  date: string | null;
  source: string | null;
  source_url: string | null;
}

export interface LeadContact {
  name: string | null;
  title: string | null;
  email: string | null;
  phone: string | null;
  /** True only when the source confirmed the route. Anything else is inferred. */
  verified: boolean;
}

export interface LeadCandidate {
  company: string;
  organization?: string | null;
  industry?: string | null;
  city?: string | null;
  employees?: number | null;
  /** Where this row came from: csv, web_research, pipeline, manual. */
  source: string;
  contact?: LeadContact | null;
  signals?: LeadSignal[] | null;
  warm_path?: string | null;
  phone_key?: string | null;
  notes?: string | null;
}

/** An open opportunity whose customer profile does not exist yet is a real lead already in the ledger. */
export function pipelineCandidates(
  opportunities: TenantOpportunityRow[],
  customers: CustomerAggregate[],
): LeadCandidate[] {
  const known = new Set(customers.map(customer => customer.phone_key));
  const seen = new Set<string>();
  const candidates: LeadCandidate[] = [];
  for (const opportunity of opportunities) {
    if (!opportunity.phone_key || !OPEN_STAGES.has(opportunity.stage) || known.has(opportunity.phone_key) || seen.has(opportunity.phone_key)) continue;
    seen.add(opportunity.phone_key);
    candidates.push({
      company: String(opportunity.title ?? "").trim().slice(0, 200) || "فرصة بدون عنوان",
      source: "pipeline",
      phone_key: opportunity.phone_key,
      contact: null,
      signals: [{
        kind: "open_opportunity",
        label: `فرصة مفتوحة في مرحلة ${opportunity.stage}`,
        date: new Date((opportunity.updated_at ?? 0) * 1000).toISOString().slice(0, 10),
        source: "business_opportunities",
        source_url: null,
      }],
    });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Step 3: scoring
// ---------------------------------------------------------------------------
export const SIGNAL_WEIGHTS: Readonly<Record<string, number>> = {
  new_location: 10, expansion: 10, permit: 10,
  hiring: 9,
  leadership_change: 8, funding: 8, acquisition: 8, contract_won: 8, competitor_reviews: 8,
  // Native Mizan evidence from the tenant's own ledger.
  open_opportunity: 8, recent_request: 8, recent_call: 7,
  seasonal: 6, website_refresh: 5,
};
export const DEFAULT_SIGNAL_SCORE = 2;

export interface SignalResult {
  score: number;
  latest_at: number | null;
  why_now: string;
  valid: LeadSignal[];
  dropped: number;
}

export function signalScore(candidate: LeadCandidate): SignalResult {
  const valid: LeadSignal[] = [];
  let dropped = 0;
  for (const signal of candidate.signals ?? []) {
    const weight: number | undefined = SIGNAL_WEIGHTS[signal.kind];
    const dated = typeof signal.date === "string" && DATE_RE.test(signal.date);
    const sourced = Boolean(signal.source || signal.source_url);
    if (weight === undefined || !dated || !sourced) { dropped++; continue; }
    valid.push(signal);
  }
  let score = DEFAULT_SIGNAL_SCORE;
  let best: LeadSignal | null = null;
  for (const signal of valid) {
    const weight = SIGNAL_WEIGHTS[signal.kind] ?? 0;
    if (weight > score) { score = weight; best = signal; }
  }
  const latestAt = valid.reduce<number | null>((max, signal) => {
    const at = Date.parse(signal.date ?? "");
    return Number.isFinite(at) ? Math.max(max ?? 0, at) : max;
  }, null);
  const shown = best ?? [...valid].sort((a, b) => (Date.parse(b.date ?? "") || 0) - (Date.parse(a.date ?? "") || 0))[0] ?? null;
  return {
    score: clamp(score, 0, 10),
    latest_at: latestAt,
    why_now: shown ? `${shown.label} (${shown.date}${shown.source ? "، " + shown.source : ""})` : "لا توجد إشارة محددة بتاريخ ومصدر",
    valid, dropped,
  };
}

export type ContactConfidence = "verified" | "inferred" | "unknown";

export function contactRoute(contact: LeadContact | null | undefined): string | null {
  if (!contact) return null;
  const phone = normalizeEgyptMobile(contact.phone);
  if (phone) return phone;
  const email = contact.email ? contact.email.trim().toLowerCase() : "";
  return EMAIL_RE.test(email) ? email : null;
}

export function contactConfidence(contact: LeadContact | null | undefined): ContactConfidence {
  if (!contactRoute(contact)) return "unknown";
  return contact?.verified ? "verified" : "inferred";
}

export function reachabilityScore(candidate: LeadCandidate): number {
  const contact = candidate.contact ?? null;
  const confidence = contactConfidence(contact);
  if (candidate.warm_path) return 10;
  if (confidence === "verified") return 8;
  if (confidence === "inferred") return 6;
  if (contact?.name) return 4;
  if (contact) return 3;
  return 1;
}

export interface FitResult { score: number; evidence: string[] }

function matchesCriterion(candidate: LeadCandidate, criterion: IcpCriterion): boolean {
  if (criterion.dimension === "organization") {
    return criterion.value === "has_organization" ? Boolean(candidate.organization) : !candidate.organization;
  }
  if (criterion.dimension === "source") return candidate.source === criterion.value;
  // Tenure and repeat describe a relationship; a prospect has none yet.
  return false;
}

export function fitScore(candidate: LeadCandidate, profile: IcpProfile): FitResult {
  let score = 5;
  const evidence: string[] = [];
  let hitAvoid = false;
  for (const criterion of profile.criteria) {
    if (!matchesCriterion(candidate, criterion)) continue;
    const label = VALUE_LABELS[criterion.value] ?? `${DIMENSION_LABELS[criterion.dimension]}: ${criterion.value}`;
    if (criterion.direction === "match") { score += 1.5; evidence.push(label); }
    else { score -= 2; hitAvoid = true; evidence.push("يشبه النمط الأقل جودة: " + label); }
  }
  const haystack = [candidate.company, candidate.industry ?? "", candidate.organization ?? ""].join(" ").toLowerCase();
  const sectorHits = profile.sector_terms.filter(term => haystack.includes(term));
  if (sectorHits.length) {
    score += Math.min(2, sectorHits.length);
    evidence.push("مجال مشترك: " + sectorHits.join("، "));
  }
  if (hitAvoid) score = Math.min(score, 4);
  return { score: round1(clamp(score, 0, 10)), evidence };
}

export function totalScore(fit: number, signal: number, reachability: number): number {
  return round1(fit * 0.4 + signal * 0.4 + reachability * 0.2);
}

// ---------------------------------------------------------------------------
// Step 4: the ranked list
// ---------------------------------------------------------------------------
export interface RankedLead {
  rank: number;
  company: string;
  city: string | null;
  industry: string | null;
  employees: number | null;
  source: string;
  fit_score: number;
  signal_score: number;
  reachability_score: number;
  total_score: number;
  why_now: string;
  reason: string;
  contact: { name: string | null; title: string | null; route: string | null; confidence: ContactConfidence };
  /** Opaque tenant-scoped customer key, when this lead is already in the ledger. */
  phone_key: string | null;
  estimated_value_egp: number | null;
  estimated_value_display: string;
  warm_path: string | null;
}

export interface RankResult { leads: RankedLead[]; excluded: number; dropped_signals: number }

export function rankLeads(candidates: LeadCandidate[], profile: IcpProfile, options: { limit?: number } = {}): RankResult {
  const limit = clamp(Math.floor(options.limit ?? DEFAULT_LIMIT), 1, MAX_LIMIT);
  const scored = candidates.map(candidate => {
    const fit = fitScore(candidate, profile);
    const signal = signalScore(candidate);
    const reach = reachabilityScore(candidate);
    const confidence = contactConfidence(candidate.contact);
    const route = contactRoute(candidate.contact);
    const total = totalScore(fit.score, signal.score, reach);
    const reasonParts = [
      signal.valid.length ? "إشارة: " + signal.why_now : signal.why_now,
      `توافق ${fit.score}/10`,
      confidence === "verified" ? "بيانات تواصل متحققة"
        : confidence === "inferred" ? "بيانات تواصل مستنتجة — غير متحققة"
        : "لا توجد بيانات تواصل",
    ];
    const lead: RankedLead = {
      rank: 0,
      company: candidate.company.trim().slice(0, 200),
      city: candidate.city?.trim().slice(0, 80) ?? null,
      industry: candidate.industry?.trim().slice(0, 80) ?? null,
      employees: typeof candidate.employees === "number" && Number.isFinite(candidate.employees) ? Math.round(candidate.employees) : null,
      source: candidate.source,
      fit_score: fit.score,
      signal_score: signal.score,
      reachability_score: reach,
      total_score: total,
      why_now: signal.why_now,
      reason: reasonParts.join(" · "),
      contact: { name: candidate.contact?.name ?? null, title: candidate.contact?.title ?? null, route, confidence },
      phone_key: candidate.phone_key ?? null,
      estimated_value_egp: null,
      estimated_value_display: formatEgp(null),
      warm_path: candidate.warm_path?.trim().slice(0, 200) ?? null,
    };
    return { lead, latestAt: signal.latest_at, dropped: signal.dropped };
  });
  const droppedSignals = scored.reduce((sum, row) => sum + row.dropped, 0);
  const qualifying = scored
    .filter(row => row.lead.total_score >= LEAD_MIN_SCORE)
    .sort((a, b) =>
      b.lead.total_score - a.lead.total_score ||
      (b.latestAt ?? 0) - (a.latestAt ?? 0) ||
      (a.lead.company < b.lead.company ? -1 : a.lead.company > b.lead.company ? 1 : 0));
  const kept = qualifying.slice(0, limit);
  const leads = kept.map((row, index) => ({ ...row.lead, rank: index + 1 }));
  return { leads, excluded: scored.length - qualifying.length, dropped_signals: droppedSignals };
}

// ---------------------------------------------------------------------------
// Step 5: the approved CRM write (never without an explicit approval task)
// ---------------------------------------------------------------------------
export interface CrmWriteProposal {
  action: "create_opportunities";
  requires_approval: true;
  tenant: string;
  row_count: number;
  rows: Array<{ title: string; stage: "new"; value_egp: number | null; idempotency_key: string }>;
  approval_text_ar: string;
}

export function proposeCrmWrite(leads: RankedLead[], tenantSlug: string): CrmWriteProposal | null {
  if (!leads.length) return null;
  // Only the rows the chat summary shows, so what gets approved is what the owner saw.
  const rows = leads.slice(0, 10).map(lead => ({
    title: lead.company.slice(0, 200),
    stage: "new" as const,
    value_egp: lead.estimated_value_egp,
    idempotency_key: `${tenantSlug}:lead-finder:${lead.company}`.slice(0, 4096),
  }));
  return {
    action: "create_opportunities",
    requires_approval: true,
    tenant: tenantSlug,
    row_count: rows.length,
    rows,
    approval_text_ar: `الموافقة تُنشئ ${rows.length} فرصة (المرحلة: new) في سجل المنشأة من الصفوف المعتمدة في القائمة. لن يُعدَّل أي سجل قديم أو يُحذف، ولن تُرسل أي رسالة إلى أي شركة. اعتماد المهمة موافقة على الإنشاء؛ ولرفض الكتابة ارفض المهمة وتبقى القائمة محفوظة.`,
  };
}

export async function applyApprovedCrmWrite(
  env: LeadEnv,
  tenantSlug: string,
  approval: { approved: boolean; proposal: CrmWriteProposal | null },
): Promise<{ ok: boolean; written: number; detail: string }> {
  if (!approval.approved) return { ok: false, written: 0, detail: "الكتابة في سجل المنشأة محتاجة موافقة صريحة من المالك." };
  const proposal = approval.proposal;
  if (!proposal || proposal.tenant !== tenantSlug || proposal.action !== "create_opportunities") {
    return { ok: false, written: 0, detail: "مفيش مقترح كتابة صالح لنفس المنشأة." };
  }
  const { createOpportunity } = await import("../business-core");
  let written = 0;
  const failures: string[] = [];
  for (const row of proposal.rows) {
    const result = await createOpportunity(env, tenantSlug, {
      title: row.title, stage: row.stage, sourceKind: "manual", idempotencyKey: row.idempotency_key,
      ...(row.value_egp === null ? {} : { valueEgp: row.value_egp }),
    });
    if (result.ok) written++;
    else failures.push(`${row.title}: ${result.detail}`);
  }
  return written === proposal.rows.length
    ? { ok: true, written, detail: "اتكتبت كل الصفوف في سجل المنشأة." }
    : { ok: false, written, detail: `اتكتب ${written} من ${proposal.rows.length}. ` + failures.slice(0, 3).join(" | ") };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
export interface LeadFinderInput {
  candidates?: LeadCandidate[] | null;
  limit?: number | null;
  now?: Date | null;
}

export interface LeadFinderReport {
  tenant: string;
  generated_at_cairo: string;
  icp: IcpProfile;
  leads: RankedLead[];
  /** Null when the ledger was unavailable, so nothing was processed. */
  excluded_count: number | null;
  dropped_signals: number | null;
  notes_ar: string[];
  crm_write_proposal: CrmWriteProposal | null;
}

const LEDGER_UNAVAILABLE_NOTE = "سجل المنشأة غير متاح حتى تطبيق migration 025: الأرقام تظهر «غير متاح»، وليست صفرًا.";

function unavailableReport(tenantSlug: string, nowEpoch: number): LeadFinderReport {
  return {
    tenant: tenantSlug,
    generated_at_cairo: cairoTimestamp(nowEpoch),
    icp: {
      customer_count: null,
      top_quartile_size: null,
      sufficient_data: false,
      criteria: [],
      sector_terms: [],
      top_value_median_egp: null,
      summary_ar: profileSummary({ customer_count: null, sufficient_data: false, criteria: [] }),
    },
    leads: [],
    excluded_count: null,
    dropped_signals: null,
    notes_ar: [LEDGER_UNAVAILABLE_NOTE],
    crm_write_proposal: null,
  };
}

export async function findLeads(env: LeadEnv, tenantSlug: string, input: LeadFinderInput = {}): Promise<LeadFinderReport> {
  if (!TENANT_RE.test(tenantSlug)) throw new Error("invalid_tenant_slug");
  const now = input.now ?? new Date();
  const nowEpoch = Math.floor(now.getTime() / 1000);
  let customerResults: TenantCustomerRow[];
  let opportunityResults: TenantOpportunityRow[];
  try {
    const [customerRows, opportunityRows] = await Promise.all([
      env.DB.prepare(`SELECT phone_key, organization, source, first_seen_at, last_seen_at
        FROM business_customers WHERE tenant_slug=? ORDER BY last_seen_at DESC LIMIT ${MAX_ROWS}`)
        .bind(tenantSlug).all<TenantCustomerRow>(),
      env.DB.prepare(`SELECT phone_key, title, stage, value_egp, created_at, updated_at
        FROM business_opportunities WHERE tenant_slug=? ORDER BY created_at DESC LIMIT ${MAX_ROWS}`)
        .bind(tenantSlug).all<TenantOpportunityRow>(),
    ]);
    customerResults = customerRows.results ?? [];
    opportunityResults = opportunityRows.results ?? [];
  } catch (error) {
    if (!isMissingLedger(error)) throw error;
    return unavailableReport(tenantSlug, nowEpoch);
  }
  const aggregates = aggregateCustomers(customerResults, opportunityResults);
  const icp = deriveIcp(aggregates, nowEpoch);
  const candidates = input.candidates?.length
    ? input.candidates
    : pipelineCandidates(opportunityResults, aggregates);
  const ranked = rankLeads(candidates, icp, { limit: input.limit ?? DEFAULT_LIMIT });
  const valueByKey = new Map(aggregates.map(customer => [customer.phone_key, customer.won_egp] as const));
  const leads = ranked.leads.map(lead => {
    const value = lead.phone_key ? valueByKey.get(lead.phone_key) ?? null : null;
    return { ...lead, estimated_value_egp: value, estimated_value_display: formatEgp(value) };
  });
  const notes: string[] = [];
  if (!icp.sufficient_data) notes.push("أقل من ١٠ عملاء مسجلين: الملف التقديري مبني على حكم المالك ويحتاج تصحيحًا منه.");
  if (!candidates.length) notes.push("لا يوجد مرشحون: ارفع مصدر عملاء CSV أو سجّل فرصًا مفتوحة.");
  if (ranked.dropped_signals) notes.push(`تم تجاهل ${ranked.dropped_signals} إشارة بلا تاريخ ومصدر.`);
  notes.push("كل رقم غير مثبت في السجلات يظهر «غير متاح»، وكل تواصل غير متحقق يُعلَّم «مستنتج».");
  return {
    tenant: tenantSlug,
    generated_at_cairo: cairoTimestamp(nowEpoch),
    icp,
    leads,
    excluded_count: ranked.excluded,
    dropped_signals: ranked.dropped_signals,
    notes_ar: notes,
    crm_write_proposal: proposeCrmWrite(leads, tenantSlug),
  };
}

export function renderLeadFinderReport(report: LeadFinderReport): string {
  const lines: string[] = [
    `## قائمة عملاء محتملين — ${report.leads.length} شركة`,
    report.icp.summary_ar,
    "",
    "### ابدأ بهم",
  ];
  for (const lead of report.leads.slice(0, 10)) {
    lines.push(`${lead.rank}. ${lead.company}${lead.city ? " — " + lead.city : ""} · ${lead.why_now}`);
    const who = lead.contact.name ?? "جهة الاتصال غير معروفة";
    const route = lead.contact.route
      ? `${lead.contact.route} (${lead.contact.confidence === "verified" ? "متحقق" : "مستنتج"})`
      : "لا توجد وسيلة تواصل";
    lines.push(`   ${who}${lead.contact.title ? "، " + lead.contact.title : ""} · ${route}`);
  }
  lines.push("", "### عن القائمة");
  lines.push(report.icp.customer_count === null
    ? "لم تُبنَ القائمة على سجل عملاء: سجل المنشأة غير متاح حاليًا."
    : `مبنية على ${report.icp.customer_count} عميل مسجل. القيمة التقديرية غير متاحة إلا إذا كانت مربوطة بسجل عميل معروف.`);
  lines.push(`الوقت: ${report.generated_at_cairo}.`);
  return lines.join("\n");
}
