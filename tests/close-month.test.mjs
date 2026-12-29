// Focused verification for the close-month chain (deliverable module.ts).
// One fixture, four properties the chain must never lose:
//   1. the four steps run in order for the session tenant, and the packet
//      carries each sub-skill's output object unchanged (no recomputation);
//   2. a packet is never ready without an explicit owner sign-off, and only a
//      ready packet can be recorded;
//   3. a failed prerequisite stops the chain at that step: later steps do not
//      run and their figures stay absent;
//   4. tenant isolation: another tenant's slug in the brief changes nothing,
//      another tenant cannot sign off or record, and cannot read the packet.
// Dummy data only. Run: node --test test.mjs   (Node 24 strips the TS types)
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  readCloseMonthDocuments, recordCloseMonthPacket, renderClosePacket, runCloseMonth, signOffCloseMonth,
} from "../src/lib/skills/close-month.ts";

// Minimal D1 adapter over node:sqlite, shaped like the Worker's D1Database.
function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      const statement = () => db.prepare(sql);
      return {
        bind(...values) { args = values; return this; },
        async all() { return { results: statement().all(...args) }; },
        async first() { return statement().get(...args) ?? null; },
        async run() { return { meta: { changes: statement().run(...args).changes } }; },
      };
    },
  };
}

const count = (raw, sql, ...args) => raw.prepare(sql).get(...args)?.n ?? 0;
const NOW = new Date("2026-12-02T09:00:00Z");

// ---- sub-skill outputs: shapes as the four skills return them ---------------
const closeFixture = {
  ok: true, detail: "Close prep recorded; review task queued.", status: "prepared_for_review",
  externalWrite: false, documentId: "doc-close-1", reference: "close:2026-11-01..2026-11-30;prep:doc-close-1",
  reviewTaskId: "owner-close-1", verified: true,
  prep: {
    tenantSlug: "tenant-a", period: { from: "2026-11-01", to: "2026-11-30" }, preparedOn: "2026-12-02",
    status: "prepared_for_review", externalWrite: false, currency: "EGP", timeZone: "Africa/Cairo",
    thresholds: { duplicateWindowDays: 5 }, ledger: [], settlements: [], receipts: [],
    reconciliation: { matches: [{ status: "amount_difference" }, { status: "matched" }], unmatchedLedger: [], unusableLedger: [] },
    duplicates: [], receiptChecks: [],
    balances: { status: "unavailable", delta: null, detail: "الرصيد غير متاح — مفيش رصيد مقدّم" },
    attention: { uncategorized: 2, unreconciled: 1, accounts: [], source: "owner" },
    checklist: [{ id: "receipts", label: "الإيصالات", status: "needs_attention", count: 2, detail: "ناقص 2 · غير مؤكد 1", gaps: [] }],
    counts: {
      ledgerRows: 10, ledgerRowsIncluded: 9, settlements: 5, settlementsIncluded: 5,
      matched: 3, amountDifferences: 1, dateMismatches: 0, missingInLedger: 1, missingInSettlement: 0,
      duplicatePairs: 0, receiptsMissing: 2, receiptsUnverified: 1, excludedRows: 1, rowsWithoutAmount: 0,
    },
    gaps: ["تسويات في الكشف من غير مقابل في الدفتر: 1", "مصروفات من غير إيصال: 2"],
  },
};

const cashFixture = {
  tenantSlug: "tenant-a", asOf: "2026-11-30", horizon: "2026-11-30 إلى 2027-02-28",
  currency: "EGP", timezone: "Africa/Cairo", nominal: true,
  openingBalance: { known: false, egp: null, asOf: null, display: "غير متاح" },
  windows: [30, 60, 90].map((days, index) => ({
    days, from: "2026-11-30", to: "2026-12-30", inflowsEgp: 5000, outflowsEgp: 2000,
    netEgp: 3000 - index * 500, lowEgp: 2000, highEgp: 4000, bandPct: 0.2,
    confidence: "thin", confidenceLabel: "بيانات قليلة",
    cashOnHandEgp: null, lowCashOnHandEgp: null, highCashOnHandEgp: null,
    cashOnHandDisplay: "غير متاح", inflowsDisplay: "5,000 جنيه مصري (EGP)",
    outflowsDisplay: "2,000 جنيه مصري (EGP)", netDisplay: `${3000 - index * 500} جنيه مصري (EGP)`,
    rangeDisplay: "2,000 جنيه مصري (EGP) حتى 4,000 جنيه مصري (EGP)",
  })),
  customers: [],
  risks: [{ id: "no_opening_balance", severity: "medium", title: "الرصيد الافتتاحي غير متاح", detail: "بدون رصيد الحساب يوضح التوقع التغير الصافي فقط.", amountEgp: null }],
  payrollAnswer: { known: false, qualified: true, decision: "unknown", amountEgp: null, dueDate: null, speech: "مش هقدر أقولك.", document: "مبلغ المرتبات غير متاح." },
  sources: [{ id: "ledger_csv", label: "كشف فواتير CSV", status: "unavailable", note: "لم تُمرَّر فواتير في هذا التشغيل." }],
  assumptions: [],
  native: { available: true, opportunities: [] },
  receivables: [], obligations: [],
  excluded: [{ label: "فاتورة دولارية", reason: "عملة غير الجنيه المصري (EGP)." }],
  undated: [], note: "توقع اسمي.",
};

const kpiFixture = {
  ok: true,
  definition: { id: "rpt-abc", tenant: "tenant-a", name: "تقرير شهري · عدد الطلبات" },
  execution: {
    tenant: "tenant-a", as_of: "2026-12-02", periods: { kind: "month" }, sources: [], notes: [],
    metrics: [{ key: "requests", label: "عدد الطلبات", source: "requests", source_label: "طلبات العملاء (client_queries)",
      unit: "count", available: true, reason: null, total: 12, prior_total: 9, groups: null, notes: [] }],
  },
  document: "# تقرير شهري\n\n- عدد الطلبات: 12",
  voice_summary: "التقرير الشهري فيه 12 طلب.",
  saved: { ok: true, available: true, id: "rpt-abc", detail: "التقرير اتحفظ." },
};

const vatFixture = {
  ok: true, detail: "Working paper recorded; review task queued.", status: "prepared_for_review",
  etaSubmission: false, documentId: "doc-vat-1", reference: "vat:2026-11-01..2026-11-30;paper:doc-vat-1",
  reviewTaskId: "owner-vat-1", verified: true,
  paper: {
    tenantSlug: "tenant-a", period: { from: "2026-11-01", to: "2026-11-30" }, preparedOn: "2026-12-02",
    status: "prepared_for_review", etaSubmission: false, currency: "EGP", timeZone: "Africa/Cairo",
    taxpayer: { registration: "غير متاح", branch: "غير متاح", activity: "غير متاح" },
    sales: { buckets: [], net: 1000, vat: 140, rows: 1, rowsWithoutRate: 0, rowsWithoutVat: 0 },
    purchases: { buckets: [], net: 500, vat: 70, rows: 1, rowsWithoutRate: 0, rowsWithoutVat: 0 },
    vat: { output: 140, input: 70, net: 70, outputPartial: false, inputPartial: false },
    missingDocuments: [], readiness: [{ id: "e_seal", label: "شهادة التوقيع/الختم الإلكتروني", state: "unverified", detail: "لم يتم التحقق" }],
    questions: [{ topic: "الإعفاءات", question: "هل فيه بنود معفاة في الفترة؟", basis: "قاعدة ثابتة" }],
    deadlines: [], exclusions: [], rowCounts: { sales: 1, purchases: 1 },
  },
};

// ---- the owner's brief: every step's slice in one JSON ---------------------
const briefObject = {
  tenantSlug: "tenant-b", // must be ignored: the tenant comes from the session argument
  period: { from: "2026-11-01", to: "2026-11-30" },
  fiscal_year_end: "06-30",
  ledger: [{ date: "2026-11-03", vendor: "مورد", amount: 1000, type: "invoice" }],
  settlements: [{ date: "2026-11-05", amount: 1000 }],
  receipts: [],
  balances: { opening: 1000, closing: 2000 },
  cash: { openingBalanceEgp: 5000 },
  kpi: { request: "تقرير شهري لعدد الطلبات والمهام" },
  vat: { sales: [{ date: "2026-11-04", net: 1000, vat: 140, rate: 14 }], purchases: [{ date: "2026-11-06", net: 500, vat: 70, rate: 14 }] },
};
const brief = JSON.stringify(briefObject);

function stepsWith(calls, overrides = {}) {
  return {
    async monthEndPrep(env, tenant, input) { calls.push(["month-end-prep", tenant]); return closeFixture; },
    async cashFlow(env, tenant, options) { calls.push(["cash-flow", tenant, options.asOf]); return cashFixture; },
    async kpiReport(env, tenant, request) { calls.push(["kpi-report", tenant, request]); return kpiFixture; },
    async vatQuestions(env, tenant, input) { calls.push(["vat-questions", tenant]); return vatFixture; },
    ...overrides,
  };
}

test("close-month: ordered chain, unchanged sub-skill figures, sign-off gate, stop on failure, tenant isolation", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE tenants (slug TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE business_documents (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, kind TEXT NOT NULL,
      title TEXT NOT NULL, reference TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE company_tasks (
      id TEXT PRIMARY KEY, tenant_slug TEXT NOT NULL, role TEXT NOT NULL, brief TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', result TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO tenants(slug,status) VALUES ('tenant-a','active'),('tenant-b','active');
  `);
  const env = { DB: d1(raw) };

  // ---- 1. The four steps, in order, for the session tenant ----------------
  const calls = [];
  const packet = await runCloseMonth(env, "tenant-a", brief, NOW, stepsWith(calls));
  assert.equal(packet.tenantSlug, "tenant-a");
  assert.deepEqual(calls.map(call => call[0]), ["month-end-prep", "cash-flow", "kpi-report", "vat-questions"], "the order is the product");
  assert.deepEqual(calls.map(call => call[1]), ["tenant-a", "tenant-a", "tenant-a", "tenant-a"], "the brief's tenant is never used");
  assert.equal(calls[1][2], "2026-11-30", "cash asOf defaults to the closed period end");
  assert.equal(packet.status, "awaiting_signoff");
  assert.deepEqual(packet.steps.map(step => step.status), ["done", "done", "done", "done"]);
  assert.equal(packet.fiscalYearEnd, "06-30");
  assert.equal(packet.closeKind, "monthly", "June year end is not December");

  // The packet carries the sub-skill outputs as the same objects: no restating.
  assert.equal(packet.close, closeFixture);
  assert.equal(packet.cash, cashFixture);
  assert.equal(packet.kpi, kpiFixture);
  assert.equal(packet.vat, vatFixture);
  const document = renderClosePacket(packet);
  assert.ok(document.includes(closeFixture.prep.gaps[0]), "the prep's own gap text is quoted");
  assert.ok(document.includes(cashFixture.windows[0].netDisplay), "the cash display string, not a reformatted number");
  assert.ok(document.includes(vatFixture.paper.questions[0].question), "the accountant's question verbatim");
  assert.ok(document.includes("06-30"), "the year end is cited");
  assert.equal(packet.openItems.length > 0, true);

  // No profile year end: it is "غير متاح", never the US calendar's 31 December.
  const noYearEnd = await runCloseMonth(env, "tenant-a", JSON.stringify({ ...briefObject, fiscal_year_end: undefined }), NOW, stepsWith([]));
  assert.equal(noYearEnd.fiscalYearEnd, null);
  assert.equal(noYearEnd.closeKind, "unknown");
  const noYearEndDocument = renderClosePacket(noYearEnd);
  assert.match(noYearEndDocument, /نهاية السنة المالية: غير متاح/u);
  assert.equal(noYearEndDocument.includes("12-31"), false, "the US calendar year end is never assumed");

  // A sign-off carried in the brief is applied only after the packet is finished,
  // so approval without acknowledged_open_items stays awaiting_signoff.
  const briefSignOff = { owner: "منى", decision: "approved" };
  const unackedBrief = await runCloseMonth(env, "tenant-a", JSON.stringify({ ...briefObject, signoff: briefSignOff }), NOW, stepsWith([]));
  assert.equal(unackedBrief.openItems.length > 0, true);
  assert.equal(unackedBrief.status, "awaiting_signoff", "a brief sign-off without acknowledgement is refused");
  assert.equal(unackedBrief.signOff, null);
  assert.match(unackedBrief.signOffDetail, /بند مفتوح/u);
  const ackedBrief = await runCloseMonth(env, "tenant-a", JSON.stringify({
    ...briefObject, signoff: { ...briefSignOff, acknowledged_open_items: true },
  }), NOW, stepsWith([]));
  assert.equal(ackedBrief.status, "ready", "an acknowledged brief sign-off still goes through");
  assert.equal(ackedBrief.signOff.owner, "منى");

  // CSV strings for the VAT rows reach the VAT step as parsed rows, never as [].
  let vatInput = null;
  await runCloseMonth(env, "tenant-a", JSON.stringify({
    ...briefObject,
    vat: { salesCsv: "date,net,vat\n2026-11-04,1000,140", purchasesCsv: "date,net,vat\n2026-11-06,500,70" },
  }), NOW, stepsWith([], {
    vatQuestions: async (_env, _tenant, input) => { vatInput = input; return vatFixture; },
  }));
  assert.deepEqual(vatInput.sales, [{ date: "2026-11-04", net: "1000", vat: "140" }], "sales CSV is parsed, not dropped");
  assert.deepEqual(vatInput.purchases, [{ date: "2026-11-06", net: "500", vat: "70" }], "purchases CSV is parsed, not dropped");

  // ---- 2. No sign-off, never ready ----------------------------------------
  const noOwner = signOffCloseMonth(packet, { tenantSlug: "tenant-a", owner: "  ", decision: "approved" });
  assert.equal(noOwner.ok, false);
  const noAck = signOffCloseMonth(packet, { tenantSlug: "tenant-a", owner: "منى", decision: "approved" });
  assert.equal(noAck.ok, false, "open items need an explicit acknowledgement");
  assert.match(noAck.detail, /بند مفتوح/u);
  assert.equal(noAck.packet.status, "awaiting_signoff");
  const unsignedRecord = await recordCloseMonthPacket(env, "tenant-a", packet);
  assert.equal(unsignedRecord.ok, false);
  assert.equal(unsignedRecord.status, "not_recorded");
  assert.equal((await readCloseMonthDocuments(env, "tenant-a")).length, 0, "an unsigned packet is never recorded");

  // ---- 4 (continued). Sign-off is tenant-scoped ---------------------------
  const foreignSignOff = signOffCloseMonth(packet, {
    tenantSlug: "tenant-b", owner: "منى", decision: "approved", acknowledgedOpenItems: true,
  });
  assert.equal(foreignSignOff.ok, false);
  assert.match(foreignSignOff.detail, /منشأة أخرى/u);
  const signed = signOffCloseMonth(packet, {
    tenantSlug: "tenant-a", owner: "منى", decision: "approved", acknowledgedOpenItems: true,
  });
  assert.equal(signed.ok, true);
  assert.equal(signed.packet.status, "ready");
  assert.equal(packet.status, "awaiting_signoff", "the unsigned packet is not mutated");

  const recorded = await recordCloseMonthPacket(env, "tenant-a", signed.packet);
  assert.equal(recorded.ok, true, recorded.detail);
  assert.equal(recorded.externalWrite, false);
  assert.equal(recorded.verified, true);
  assert.ok(recorded.reviewTaskId);
  const crossTenantRecord = await recordCloseMonthPacket(env, "tenant-b", signed.packet);
  assert.equal(crossTenantRecord.ok, false, "tenant B cannot record tenant A's packet");

  // ---- 4. Tenant isolation in D1 ------------------------------------------
  assert.deepEqual(await readCloseMonthDocuments(env, "tenant-b"), [], "tenant B reads none of tenant A's documents");
  const documentsA = await readCloseMonthDocuments(env, "tenant-a");
  assert.equal(documentsA.some(row => row.id === recorded.documentId), true);
  assert.equal(count(raw, "SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug='tenant-b'"), 0);
  assert.equal(raw.prepare("SELECT tenant_slug FROM business_documents WHERE id=?").get(recorded.documentId).tenant_slug, "tenant-a");
  assert.equal(raw.prepare("SELECT state,tenant_slug FROM company_tasks WHERE id=?").get(recorded.reviewTaskId).state, "review");
  assert.equal(raw.prepare("SELECT tenant_slug FROM company_tasks WHERE id=?").get(recorded.reviewTaskId).tenant_slug, "tenant-a");

  // ---- 3. A failed prerequisite stops the chain, named --------------------
  const stoppedCalls = [];
  const stopped = await runCloseMonth(env, "tenant-a", brief, NOW, stepsWith(stoppedCalls, {
    kpiReport: async () => ({ ok: false, question: "أي رقم تحبه في التقرير؟", saved: null }),
  }));
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.stoppedAt, "kpi-report");
  assert.match(stopped.stopDetail, /أي رقم/u);
  assert.deepEqual(stopped.steps.map(step => step.status), ["done", "done", "stopped", "not_run"]);
  assert.equal(stoppedCalls.some(call => call[0] === "vat-questions"), false, "no step runs after the failure");
  assert.equal(stopped.kpi, null);
  assert.equal(stopped.vat, null);
  assert.equal(stopped.close, closeFixture, "earlier outputs are kept");
  assert.equal(stopped.cash, cashFixture);
  const stoppedSignOff = signOffCloseMonth(stopped, {
    tenantSlug: "tenant-a", owner: "منى", decision: "approved", acknowledgedOpenItems: true,
  });
  assert.equal(stoppedSignOff.ok, false);
  assert.match(stoppedSignOff.detail, /تقرير المؤشرات/u);

  const thrown = await runCloseMonth(env, "tenant-a", brief, NOW, stepsWith([], {
    cashFlow: async () => { throw new Error("invalid_as_of"); },
  }));
  assert.equal(thrown.stoppedAt, "cash-flow", "a thrown step is a stop, not a crash");
  assert.equal(thrown.kpi, null);

  await assert.rejects(
    () => runCloseMonth(env, "Tenant A", brief, NOW, stepsWith([])),
    /invalid_tenant_slug/u,
  );
});
