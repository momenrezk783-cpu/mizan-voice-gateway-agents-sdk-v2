import { resolvePrompt } from "./managed-prompts";
import { promptCatalog } from "./prompt-catalog";
import { VoiceTrace, generationUsage, type TracingEnv } from "./tracing";
import { workersAiBinding } from "./workers-ai";
import { generateText } from 'ai';
import { createAI, type CloudflareLanguageModelId } from 'agents/models/ai-sdk';
import { redactPII } from './crypto';
import { previousWeek } from './operations';
import { applyHandoffs, readRequestInbox, triageInbox } from './skills/inbox-manager';
import { createOpportunity, scheduleTask } from './business-core';
import { proposalBuilderLabel, runProposalBuilder } from './skills/proposal-builder';
import { businessProfileLabel, runBusinessProfile } from './skills/business-profile';
import { applyApprovedCrmWrite, findLeads, renderLeadFinderReport } from './skills/lead-finder';
import { renderChaseReport, runInvoiceChase } from './skills/invoice-chase';
import { runCashFlowReport, snapshotCashFlow } from './skills/cash-flow';
import { contentStrategyLabel, runContentStrategy } from './skills/content-strategy';
import { renderGrowthPulse, runGrowthPulse } from './skills/growth-pulse';
import { runAdsManagerReport } from './skills/ad-manager';
import { MISSING_AR, draftReportRequest, runReportBuilder, runSavedReport, splitUploadBrief, type ReportInputs } from './skills/report-builder';
import { vatEtaLabel, runVatEta, saveVatWorkingPaper } from './skills/vat-eta';
import { monthEndPrepLabel, runMonthEndPrep, saveClosePrep } from './skills/month-end-prep';
import { runPayrollEg } from './skills/payroll-eg';
import { runCallList } from './skills/call-list';
import { runCrmAutopilot } from './skills/crm-autopilot';
import { analyzeReputation, applyReviewActions, parseReviews } from './skills/review-reputation';
import { analyzeReactivation, applyReactivateActions, parseCustomerHistory, type CustomerRecord, type Purchase } from './skills/reactivate';
import { apProcessorLabel, runApProcessor } from './skills/ap-processor';
import { closeMonthLabel, runCloseMonthSkill } from './skills/close-month';
import { contractReviewLabel, runContractReview } from './skills/contract-review';
import { inventoryPlannerLabel, runInventoryPlanner } from './skills/inventory-planner';
import { payTheBillsLabel, runPayTheBills } from './skills/pay-the-bills';
import { handlePackRequest } from './skills/report-pack';
import { restockLabel, runRestock } from './skills/restock';

interface BusinessEnv extends TracingEnv {
  DB: D1Database;
  AI: Ai;
  PRIMARY_LLM: string;
  CONTACT_ENC_KEY?: string;
}

export const reportLabels = {
  'business-pulse': 'نبض البيزنس',
  'monday-brief': 'إحاطة الاثنين',
  'request-followup': 'متابعة الطلبات',
  'inbox-manager': 'فرز صندوق طلبات العملاء',
  'inbox-triage': 'فرز الوارد والمسودات',
  'ticket-deflector': 'الأسئلة المتكررة المحتاجة إجابة',
  'booking-status': 'متابعة تأكيد الحجوزات',
  'sales-followup': 'فرص المتابعة من المكالمات',
  'cash-flow-snapshot': 'لمحة الكاش',
  'payroll-eg': 'المرتبات',
  'call-list': 'قائمة المكالمات',
  'crm-autopilot': 'أوتوبايلوت الـCRM',
} as const;

const drafts = {
  'outreach-composer': ['كتابة التواصل','اكتب موضوعًا ونص رسالة للغرض والجمهور المحددين، ودعوة واضحة للرد.'],
  'review-reputation': ['التقييمات والسمعة','حلّل التقييمات المنقولة أو المصدّرة (Google Business Profile أو فيسبوك) وجهّز مسودة رد عربي قصير لكل تقييم وتصعيدًا داخليًا للشكاوى القوية. لا تخترع درجة أو متوسطًا: التقييم بدون درجة «غير متاح»، وكل مصدر بيتحسب لوحده. مفيش نشر علني قبل اعتماد المالك. اطلب نص التقييم إذا غاب.'],
  'seo-ai-visibility': ['الظهور في البحث والذكاء الاصطناعي','اكتب عنوانًا ووصفًا وأسئلة وأجوبة للصفحة المقدمة. افصل الاقتراحات عن أي قياس للترتيب يحتاج بيانات بحث فعلية.'],
  'social-content-engine': ['محتوى السوشيال','جهّز منشورًا للقناة المطلوبة مع دعوة مناسبة للتفاعل. استخدم الأسعار والوعود المثبتة في المعرفة فقط.'],
  'brand-style': ['نبرة العلامة','استخلص من الأمثلة المقدمة قواعد للنبرة ومثالًا قبل وبعد. ميّز القواعد المقترحة عن المعتمدة.'],
  'hiring-egypt': ['التوظيف في مصر','حضّر وصف الوظيفة بالمصري وأسئلة مقابلة ومعايير تقييم مرتبطة بالمهام. اطلب البيانات الناقصة واترك قرار التوظيف للمالك.'],
  'vat-and-einvoice': ['تجهيز بيانات الفاتورة للمحاسب','من البيانات المقدمة جهّز قائمة بالحقول المتاحة والناقصة للبائع والمشتري والبنود والضريبة، وأسئلة للمحاسب. لا تفترض نسبة أو إعفاء أو اعتمادًا أو إرسالًا للمنظومة.'],
  'knowledge-answer': ['اسأل معرفة المنشأة','أجب عن سؤال المالك من بنود المعرفة المعتمدة وأرفق معرف البند لكل معلومة. اذكر بوضوح ما لا تغطيه المصادر المتاحة.'],
  'speed-to-lead': ['الرد السريع على العملاء الجدد','حلّل الاستفسار الوارد (من طلبات العملاء أو المكالمات أو نص ملصوق) وحدد الاستعجال والملاءمة، واكتب مسودة رد عربي واحدة قصيرة (أقل من ١٠٠ كلمة) بالعامية المصرية بمواعيد حقيقية من التقويم إن توفرت. لا تخترع رقمًا أو سعرًا أو ميعادًا. الطلبات الحساسة (باسورد أو دفع أو صلاحية حساب) مفيش لها مسودة وتتصعّد للمالك. كل مسودة تتحفظ كمهمة موافقة، ومفيش إرسال تلقائي.'],
  'inbox-reply': ['الرد على الوارد','اكتب مسودة رد قصيرة بنبرة المالك على الرسالة المرفقة. لا تخترع سعرًا أو ميعادًا أو وعدًا، واسأل عن الناقص. لا ترسل أي رد.'],
  'reactivate': ['استرجاع العملاء الساكتين','اقرأ تاريخ مشتريات العملاء (كشف CSV) واحسب إيقاع كل عميل من تاريخه هو، ورتّب الساكتين بالقيمة والغياب. أي عميل عنده شكوى: مفيش رسالة له، ومتابعة للمالك. اكتب مسودة رسالة عربية واحدة لكل عميل بتشاور على آخر طلب حقيقي. مفيش خصم أو عرض من عندك: العرض من المالك بس، والناقص «غير متاح». كل رسالة مسودة باعتماد منفصل، ومفيش إرسال.'],
} as const;

// Native skills run deterministic Mizan code, not a draft model.
const native = {
  'proposal-builder': proposalBuilderLabel,
  'content-strategy': contentStrategyLabel,
  'vat-eta': vatEtaLabel,
  'month-end-prep': monthEndPrepLabel,
  'ap-processor': apProcessorLabel,
  'close-month': closeMonthLabel,
  'contract-review': contractReviewLabel,
  'inventory-planner': inventoryPlannerLabel,
  'pay-the-bills': payTheBillsLabel,
  'restock': restockLabel,
  'business-profile': businessProfileLabel,
} as const;

// Skills that run on D1 alone: no LLM and no `AI`/`PRIMARY_LLM` binding needed.
const dataSkills = {
  'lead-finder': 'البحث عن عملاء محتملين',
} as const;

export const businessSkillLabels: Record<string,string> = {
  ...reportLabels,
  ...Object.fromEntries(Object.entries(native).map(([id,[label]])=>[id,label])),
  ...dataSkills,
  ...Object.fromEntries(Object.entries(drafts).map(([id,[label]])=>[id,label])),
  'invoice-chase': 'متابعة الفواتير المتأخرة',
  'growth-pulse': 'نبض النمو',
  'report-builder': 'منشئ التقارير',
  'report-pack': 'حزم التقارير',
  'ad-manager': 'مدير الإعلانات',
};

export function isBusinessSkill(id: string) {
  return Object.hasOwn(businessSkillLabels,id);
}

export function businessSkillAvailable(env: Partial<Pick<BusinessEnv, "AI" | "PRIMARY_LLM">>, id: string) {
  return Object.hasOwn(reportLabels,id) || Object.hasOwn(native,id) || Object.hasOwn(dataSkills,id) || id==='invoice-chase' || id==='growth-pulse' || id==='ad-manager' || id==='report-builder' || id==='report-pack' || (Object.hasOwn(drafts,id) && !!env.AI && !!env.PRIMARY_LLM);
}

async function requestSummary(db: D1Database, slug: string) {
  const rows = await db.prepare(`SELECT status,COUNT(*) AS n FROM client_queries
    WHERE tenant_id=? AND status IN ('open','in_progress') GROUP BY status`)
    .bind(slug).all<{status:string;n:number}>();
  const counts = Object.fromEntries(rows.results.map(row=>[row.status,row.n]));
  return 'طلبات العملاء الحالية: مفتوحة '+(counts.open??0)+'، قيد المتابعة '+(counts.in_progress??0)+'.';
}

async function report(db: D1Database, slug: string, id: keyof typeof reportLabels, now: Date, brief = "") {
  if (id==='business-pulse' || id==='monday-brief') {
    const until = Math.floor(now.getTime()/1000);
    const [start,end] = id==='monday-brief' ? previousWeek(now.getTime()) : [until-86400,until];
    const metrics = await db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(booking_confirmed),0) AS bookings,
      COALESCE(SUM(handed_off),0) AS handoffs FROM call_sessions WHERE tenant_slug=? AND started_at>=? AND started_at<?`)
      .bind(slug,start,end).first<{calls:number;bookings:number;handoffs:number}>();
    const approvals = await db.prepare("SELECT COUNT(*) AS n FROM company_tasks WHERE tenant_slug=? AND state='review'").bind(slug).first<{n:number}>();
    return [reportLabels[id], 'فترة المكالمات (UTC): '+new Date(start*1000).toISOString()+' إلى '+new Date(end*1000).toISOString(),
      'مكالمات: '+metrics?.calls+'، حجوزات مؤكدة في المكالمات: '+metrics?.bookings+'، تحويلات لبشر: '+metrics?.handoffs+'.',
      await requestSummary(db,slug),'مهام تنتظر المراجعة الآن: '+approvals?.n+'.'].join('\n');
  }
  if (id==='inbox-manager') {
    const rows = await db.prepare(`SELECT subject,COUNT(*) AS n FROM client_queries
      WHERE tenant_id=? AND status='open' GROUP BY subject ORDER BY n DESC,subject LIMIT 10`)
      .bind(slug).all<{subject:string;n:number}>();
    return [await requestSummary(db,slug), 'مواضيع تنتظر أول رد في صندوق طلبات العملاء:',
      ...rows.results.map(r=>r.n+' · '+r.subject)].join('\n');
  }
  if (id==='request-followup') {
    const rows = await db.prepare(`SELECT id,subject,status,updated_at FROM client_queries
      WHERE tenant_id=? AND status IN ('open','in_progress') ORDER BY updated_at,id LIMIT 12`)
      .bind(slug).all<{id:string;subject:string;status:string;updated_at:string}>();
    const lines = rows.results.map(r=>r.updated_at+' · '+r.id+' · '+r.subject+' · '+(r.status==='open'?'يحتاج رد أول':'راجع نتيجة المتابعة'));
    return [await requestSummary(db,slug),'الأقدم تحديثًا أولًا (حتى ١٢ طلبًا):',...lines].join('\n');
  }
  if (id==='ticket-deflector') {
    const rows = await db.prepare(`SELECT trim(question) AS topic, COUNT(*) AS n FROM knowledge_gaps
      WHERE tenant_slug=? AND status='open' GROUP BY trim(question) HAVING COUNT(*)>1 ORDER BY n DESC,topic LIMIT 10`)
      .bind(slug).all<{topic:string;n:number}>();
    return rows.results.length ? 'مرشحات لإضافة إجابات معتمدة لقاعدة المعرفة:\n'+rows.results.map(r=>r.n+' مرات · '+r.topic).join('\n') : 'مفيش سؤال مطابق متكرر ضمن فجوات المعرفة المفتوحة.';
  }
  if (id==='booking-status') {
    const rows = await db.prepare(`SELECT session_id,status,external_id FROM booking_operations WHERE tenant_slug=?
      ORDER BY created_at DESC,idempotency_key LIMIT 12`).bind(slug).all<{session_id:string;status:string;external_id:string|null}>();
    return rows.results.length ? 'آخر عمليات الحجز المسجلة:\n'+rows.results.map(r=>r.session_id+' · '+(r.status==='confirmed'?'مؤكد · '+(r.external_id??'بدون مرجع'):'معلّق ويحتاج تحقق')).join('\n') : 'مفيش عمليات حجز مسجلة للمنشأة.';
  }
  if (id==='cash-flow-snapshot') return runCashFlowReport(db, slug, now);
  if (id==='payroll-eg') return runPayrollEg({ DB: db }, slug, brief, now);
  if (id==='crm-autopilot') return runCrmAutopilot({ DB: db }, slug, brief, now);
  const leads = await db.prepare(`SELECT id,intent_id FROM call_sessions WHERE tenant_slug=?
    AND intent_id IN ('callback_request','book_appointment') AND booking_confirmed=0
    ORDER BY started_at DESC,id LIMIT 12`).bind(slug).all<{id:string;intent_id:string}>();
  return leads.results.length ? 'مكالمات مرشحة للمتابعة؛ راجع آخر تواصل قبل الاتصال:\n'+leads.results.map(r=>r.id+' · '+(r.intent_id==='callback_request'?'طلب اتصال':'طلب موعد')).join('\n') : 'مفيش مكالمات مطابقة للمتابعة.';
}

export async function runBusinessSkill(env: Omit<BusinessEnv, "AI" | "PRIMARY_LLM"> & Partial<Pick<BusinessEnv, "AI" | "PRIMARY_LLM">>,slug: string,id: string,brief: string,now: Date) {
  if (id === 'inbox-triage') {
    const triage = triageInbox({ tenant_slug: slug, now, items: await readRequestInbox(env, slug) });
    if (!brief.trim()) return triage.digest;
    const receipts = await applyHandoffs({
      scheduleTask: input => scheduleTask(env, slug, input),
      createOpportunity: input => createOpportunity(env, slug, input),
    }, slug, triage.handoffs);
    return [triage.digest, '', ...receipts.map(receipt =>
      `- ${receipt.target}: ${receipt.ok ? 'مسجل' : 'لم يتسجل'}${receipt.id ? ' · ' + receipt.id : ''} — ${receipt.detail}`)].join('\n');
  }
  if (Object.hasOwn(dataSkills, id)) {
    const applyId = /^apply:([A-Za-z0-9_-]{1,128})$/u.exec(brief.trim())?.[1] ?? null;
    if (!applyId) return renderLeadFinderReport(await findLeads({ DB: env.DB }, slug, { now }));
    // The CRM write is a second, explicit task, allowed only after the first one was approved.
    const source = await env.DB.prepare("SELECT state,result FROM company_tasks WHERE id=? AND tenant_slug=?")
      .bind(applyId, slug).first<{ state: string; result: string | null }>();
    if (source?.state !== "approved") return "الكتابة في السجل محتاجة اعتماد المهمة الأصلية أولًا.";
    const report = await findLeads({ DB: env.DB }, slug, { now });
    const approvedText = source.result ?? "";
    const rows = report.crm_write_proposal?.rows.filter(row => approvedText.includes(row.title)) ?? [];
    const proposal = rows.length ? { ...report.crm_write_proposal!, rows, row_count: rows.length } : null;
    const result = await applyApprovedCrmWrite({ DB: env.DB }, slug, { approved: true, proposal });
    return result.detail;
  }
  if (id === 'review-reputation') {
    const parsed = parseReviews(brief, slug);
    if (parsed.reviews.length) {
      const report = analyzeReputation({ tenant_slug: slug, reviews: parsed.reviews, now });
      // Only an explicit instruction writes the internal escalations;
      // a plain analysis stays read-only.
      const wantsTasks = /(?:^|\n)\s*(?:سجّل|سجل|اعمل|افتح|صعّد)\b|تصعيد/iu.test(brief);
      const receipts = wantsTasks ? await applyReviewActions({
        scheduleTask: input => scheduleTask(env, slug, input),
      }, slug, report.escalations) : [];
      return [report.digest, '', ...receipts.map(receipt =>
        `- ${receipt.review_id}: ${receipt.ok ? 'مسجل' : 'لم يتسجل'}${receipt.id ? ' · ' + receipt.id : ''} — ${receipt.detail}`)].join('\n');
    }
  }
  if (id === 'call-list') {
    const sheet = await runCallList({ DB: env.DB }, slug, brief, now);
    if (!/(?:^|\s)(?:اكتب|مسود[ةه]|draft)(?:\s|$)/iu.test(brief)) return sheet;
    if (!env.AI || !env.PRIMARY_LLM) return sheet + '\n\n> المسودة محتاجة موديل الكتابة؛ القائمة جاهزة فوق.';
    const prompt = await resolvePrompt(env, 'mizan-business-call-list', promptCatalog['mizan-business-call-list']);
    const tracing = VoiceTrace.start(env, 'business:' + slug, slug, 'business-skill');
    try {
      const result = await tracing.step('mizan-business-call-list', 'generation', () => generateText({
        model: createAI({ binding: workersAiBinding(env.AI!, env.PRIMARY_LLM!) })(env.PRIMARY_LLM as CloudflareLanguageModelId),
        system: prompt.text,
        prompt: redactPII(JSON.stringify({ request: brief, call_sheet: sheet })),
        maxOutputTokens: 800, maxRetries: 0, abortSignal: AbortSignal.timeout(45000),
      }), { 'langfuse.observation.model.name': env.PRIMARY_LLM, ...prompt.attributes }, generationUsage);
      return [sheet, '', '---', '', result.text].join('\n');
    } finally {
      await tracing.finish();
    }
  }
  if (id === 'reactivate') {
    const parsed = parseCustomerHistory(brief, slug);
    if (parsed.customers.length) return reactivateDigest(env, slug, parsed.customers, brief, now);
    if (!brief.trim() || /كل العملاء|كل الفواتير|(?:سجّل|سجل|اعمل|افتح|صعّد)(?=[\s،,.؛;:!؟?]|$)/iu.test(brief)) return reactivate(env, slug, brief, now);
  }
  if (Object.hasOwn(reportLabels,id)) return report(env.DB,slug,id as keyof typeof reportLabels,now,brief);
  if (id === 'invoice-chase') return invoiceChase(env, slug, brief, now);
  if (id === 'growth-pulse') return growthPulse(env, slug, brief, now);
  if (id === 'ad-manager') return runAdsManagerReport(env.DB, slug, brief, now);
  if (id === 'report-builder') return reportBuilder(env, slug, brief, now);
  if (id==='proposal-builder') return runProposalBuilder(env,slug,brief,now);
  if (id==='content-strategy') return contentStrategy(env,slug,brief,now);
  if (id==='vat-eta') return runVatEta(env,slug,brief,now);
  if (id==='month-end-prep') return runMonthEndPrep(env,slug,brief,now);
  if (id==='close-month') return runCloseMonthSkill(env,slug,brief,now,{
    monthEndPrep: saveClosePrep,
    cashFlow: snapshotCashFlow,
    kpiReport: (stepEnv,stepSlug,request,at) => runReportBuilder(stepEnv,stepSlug,request,{},at),
    vatQuestions: saveVatWorkingPaper,
  });
  if (id==='ap-processor') return runApProcessor(env,slug,brief,now);
  if (id==='contract-review') return runContractReview(env,slug,brief,now);
  if (id==='inventory-planner') return runInventoryPlanner(env,slug,brief,now);
  if (id==='pay-the-bills') return runPayTheBills(env,slug,brief,now);
  if (id==='report-pack') return reportPack(env,slug,brief,now);
  if (id==='restock') return runRestock(env,slug,brief,now);
  if (id==='business-profile') return runBusinessProfile(env,slug,brief,now);
  if (!Object.hasOwn(drafts,id)) throw Error('Unknown business skill');
  if (!env.AI || !env.PRIMARY_LLM) throw Error("Draft model unavailable");
  const words = [...new Set(brief.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(0,12);
  const score = words.map(()=>"CASE WHEN instr(lower(category || ' ' || faq_text),?)>0 THEN 1 ELSE 0 END").join(' + ') || '0.0';
  const knowledge = await env.DB.prepare(`SELECT id,category,substr(faq_text,1,600) AS fact FROM tenant_knowledge
    WHERE tenant_slug=? ORDER BY (${score}) DESC,updated_at DESC,id LIMIT 10`).bind(slug,...words).all();
  const style = await env.DB.prepare(`SELECT substr(body,1,1500) AS body FROM company_manual_versions
    WHERE tenant_slug=? AND name='brand-style.md' ORDER BY revision DESC LIMIT 1`).bind(slug).first();
  const name = "mizan-business-" + id;
  const prompt = await resolvePrompt(env, name, promptCatalog[name]);
  const tracing = VoiceTrace.start(env, "business:" + slug, slug, "business-skill");
  try {
    const result = await tracing.step(name, "generation", () => generateText({
    model:createAI({binding:workersAiBinding(env.AI!,env.PRIMARY_LLM!)})(env.PRIMARY_LLM as CloudflareLanguageModelId),
    system:prompt.text,
    prompt:redactPII(JSON.stringify({request:brief,knowledge:knowledge.results,brand:style})),
    maxOutputTokens:1000,maxRetries:0,abortSignal:AbortSignal.timeout(45000),
    }), { "langfuse.observation.model.name": env.PRIMARY_LLM, ...prompt.attributes }, generationUsage);
    return result.text;
  } finally {
    await tracing.finish();
  }
}

// Invoice chase: the AR source is a pasted CSV export (Daftra or any ledger).
// It only drafts and opens an approval task; nothing is sent here.
async function invoiceChase(env: Parameters<typeof runBusinessSkill>[0], slug: string, brief: string, now: Date) {
  const looksLikeCsv = brief.includes('\n') && /[,\t]/u.test(brief);
  if (!looksLikeCsv) return 'ارفع تقرير أعمار الديون (CSV)، وبعدها أعيد الطلب.';
  const ar = { kind: 'csv' as const, text: brief };
  return renderChaseReport(await runInvoiceChase(env, slug, { ar }, now));
}

// Content strategy: the sales read is the brief itself: a CSV export from
// Daftra or any ledger. It only builds the brief and queues the approval;
// nothing is published here.
async function contentStrategy(env: Parameters<typeof runBusinessSkill>[0], slug: string, brief: string, now: Date) {
  return runContentStrategy(env, slug, brief, now, { invoices: [] });
}

// Growth pulse: revenue from the brief as a CSV export. Ads and review exports
// are uploaded files passed by the caller; with none, those views are "غير متاح".
// Read-only: no external write.
async function growthPulse(env: Parameters<typeof runBusinessSkill>[0], slug: string, brief: string, now: Date) {
  const looksLikeCsv = brief.includes('\n') && /[,\t]/u.test(brief);
  if (!looksLikeCsv) return 'ارفع كشف إيراد (CSV)، وبعدها أعيد نبض النمو. الإعلانات والتقييمات تترفع كملفات CSV كمان.';
  const revenue = { kind: 'csv' as const, text: brief };
  return renderGrowthPulse(await runGrowthPulse(env, slug, { revenue }, now));
}

// Report builder: a plain-language request becomes a saved, repeatable report
// definition over the whitelisted tables, rendered deterministically. A pasted
// CSV export becomes the upload source. No external write: the only write is
// the tenant's own definition row.
async function reportBuilder(env: Parameters<typeof runBusinessSkill>[0], slug: string, brief: string, now: Date) {
  const split = splitUploadBrief(brief);
  const inputs: ReportInputs = {};
  const draft = await draftReportRequest(split.request || brief, { tenant: slug, now, uploadColumns: split.upload?.columns });
  if (split.upload) inputs.upload = split.upload;
  const run = await runReportBuilder(env, slug, brief, inputs, now);
  if (!run.ok) return run.question ?? 'محتاج توضيح للتقرير.';
  return [run.document, '', `- ${run.saved?.ok ? run.saved.detail : 'الحفظ: ' + (run.saved?.detail ?? MISSING_AR)}`].join('\n');
}

// Reactivate: the customer history previously came from an external ledger
// connection that no longer exists. Until a local purchase-history source is
// wired, the skill reports honestly that it has no data source.
async function reactivate(env: Parameters<typeof runBusinessSkill>[0], slug: string, brief: string, now: Date) {
  return 'استرجاع العملاء الساكتين محتاج سجل مشتريات العملاء؛ مصدر البيانات ده غير متاح حاليًا. ارفع كشف CSV لاحقًا أو استخدم تقرير العملاء المحلي.';
}

async function reactivateDigest(env: Parameters<typeof runBusinessSkill>[0], slug: string, customers: CustomerRecord[], brief: string, now: Date) {
  const report = analyzeReactivation({ tenant_slug: slug, customers, now });
  const wantsTasks = /(?:سجّل|سجل|اعمل|افتح|صعّد)(?=[\s،,.؛;:!؟?]|$)/iu.test(brief);
  const receipts = wantsTasks ? await applyReactivateActions({
    scheduleTask: input => scheduleTask(env, slug, input),
  }, slug, report.owner_followups) : [];
  return [report.digest, '', ...receipts.map(receipt =>
    `- ${receipt.customer_ref}: ${receipt.ok ? 'مسجل' : 'لم يتسجل'}${receipt.id ? ' · ' + receipt.id : ''} — ${receipt.detail}`)].join('\n');
}

// Report pack: a saved set of reports delivered as one artifact. There is no
// scheduler a skill can create in this runtime (wrangler.toml's crons are
// deploy-time and run fixed maintenance), so the module saves the requested
// cadence with an honest dated reminder task and never claims an automatic
// run. Nothing leaves Mizan: the portal artifact is the stored chat result,
// email is the artifact delivery endpoint after the owner approves, and
// Telegram waits on a review task.
async function reportPack(env: Parameters<typeof runBusinessSkill>[0], slug: string, brief: string, now: Date) {
  const reply = await handlePackRequest(env, slug, brief, {
    runReport: async id => {
      const output = await runSavedReport(env, slug, id);
      return output ? { document: output.document } : null;
    },
    now,
  });
  return reply.text;
}
