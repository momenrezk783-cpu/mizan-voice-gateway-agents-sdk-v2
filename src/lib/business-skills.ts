import { resolvePrompt } from "./managed-prompts";
import { promptCatalog } from "./prompt-catalog";
import { VoiceTrace, generationUsage, type TracingEnv } from "./tracing";
import { workersAiBinding } from "./workers-ai";
import { generateText } from 'ai';
import { createAI, type CloudflareLanguageModelId } from 'agents/models/ai-sdk';
import { redactPII } from './crypto';
import { previousWeek } from './operations';

interface BusinessEnv extends TracingEnv {
  DB: D1Database;
  AI: Ai;
  PRIMARY_LLM: string;
}

export const reportLabels = {
  'business-pulse': 'نبض البيزنس',
  'monday-brief': 'إحاطة الاثنين',
  'request-followup': 'متابعة الطلبات',
  'inbox-manager': 'فرز صندوق طلبات العملاء',
  'ticket-deflector': 'الأسئلة المتكررة المحتاجة إجابة',
  'booking-status': 'متابعة تأكيد الحجوزات',
  'sales-followup': 'فرص المتابعة من المكالمات',
} as const;

const drafts = {
  'outreach-composer': ['كتابة التواصل','اكتب موضوعًا ونص رسالة للغرض والجمهور المحددين، ودعوة واضحة للرد.'],
  'review-reputation': ['التقييمات والسمعة','حلّل التقييم المنقول في المطلوب وجهّز ردًا علنيًا قصيرًا وخطوة متابعة داخلية. اطلب نص التقييم إذا غاب.'],
  'seo-ai-visibility': ['الظهور في البحث والذكاء الاصطناعي','اكتب عنوانًا ووصفًا وأسئلة وأجوبة للصفحة المقدمة. افصل الاقتراحات عن أي قياس للترتيب يحتاج بيانات بحث فعلية.'],
  'social-content-engine': ['محتوى السوشيال','جهّز منشورًا للقناة المطلوبة مع دعوة مناسبة للتفاعل. استخدم الأسعار والوعود المثبتة في المعرفة فقط.'],
  'brand-style': ['نبرة العلامة','استخلص من الأمثلة المقدمة قواعد للنبرة ومثالًا قبل وبعد. ميّز القواعد المقترحة عن المعتمدة.'],
  'hiring-egypt': ['التوظيف في مصر','حضّر وصف الوظيفة بالمصري وأسئلة مقابلة ومعايير تقييم مرتبطة بالمهام. اطلب البيانات الناقصة واترك قرار التوظيف للمالك.'],
  'vat-and-einvoice': ['تجهيز بيانات الفاتورة للمحاسب','من البيانات المقدمة جهّز قائمة بالحقول المتاحة والناقصة للبائع والمشتري والبنود والضريبة، وأسئلة للمحاسب. لا تفترض نسبة أو إعفاء أو اعتمادًا أو إرسالًا للمنظومة.'],
  'knowledge-answer': ['اسأل معرفة المنشأة','أجب عن سؤال المالك من بنود المعرفة المعتمدة وأرفق معرف البند لكل معلومة. اذكر بوضوح ما لا تغطيه المصادر المتاحة.'],
} as const;

export const businessSkillLabels: Record<string,string> = {
  ...reportLabels,
  ...Object.fromEntries(Object.entries(drafts).map(([id,[label]])=>[id,label])),
};

export function isBusinessSkill(id: string) {
  return Object.hasOwn(businessSkillLabels,id);
}

export function businessSkillAvailable(env: BusinessEnv, id: string) {
  return Object.hasOwn(reportLabels,id) || (Object.hasOwn(drafts,id) && !!env.AI && !!env.PRIMARY_LLM);
}

async function requestSummary(db: D1Database, slug: string) {
  const rows = await db.prepare(`SELECT status,COUNT(*) AS n FROM client_queries
    WHERE tenant_id=? AND status IN ('open','in_progress') GROUP BY status`)
    .bind(slug).all<{status:string;n:number}>();
  const counts = Object.fromEntries(rows.results.map(row=>[row.status,row.n]));
  return 'طلبات العملاء الحالية: مفتوحة '+(counts.open??0)+'، قيد المتابعة '+(counts.in_progress??0)+'.';
}

async function report(db: D1Database, slug: string, id: keyof typeof reportLabels, now: Date) {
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
  const leads = await db.prepare(`SELECT id,intent_id FROM call_sessions WHERE tenant_slug=?
    AND intent_id IN ('callback_request','book_appointment') AND booking_confirmed=0
    ORDER BY started_at DESC,id LIMIT 12`).bind(slug).all<{id:string;intent_id:string}>();
  return leads.results.length ? 'مكالمات مرشحة للمتابعة؛ راجع آخر تواصل قبل الاتصال:\n'+leads.results.map(r=>r.id+' · '+(r.intent_id==='callback_request'?'طلب اتصال':'طلب موعد')).join('\n') : 'مفيش مكالمات مطابقة للمتابعة.';
}

export async function runBusinessSkill(env: BusinessEnv,slug: string,id: string,brief: string,now: Date) {
  if (Object.hasOwn(reportLabels,id)) return report(env.DB,slug,id as keyof typeof reportLabels,now);
  if (!Object.hasOwn(drafts,id)) throw Error('Unknown business skill');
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
