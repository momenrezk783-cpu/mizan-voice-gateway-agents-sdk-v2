import { resolvePrompt } from "./managed-prompts";
import { promptCatalog } from "./prompt-catalog";
import { VoiceTrace, type TracingEnv } from "./tracing";
import {reportLabels,businessSkillLabels,isBusinessSkill,businessSkillAvailable,runBusinessSkill} from './business-skills';
import {messengerInbox,sendMessengerReply} from './messenger';
import {whatsappInbox,sendWhatsAppReply,type WhatsAppSettings} from './whatsapp';
import {encryptPII,decryptPII,redactPII} from './crypto';
import {aggregateStats} from './operations';
import {getTenantKnowledge} from './tenant';

interface Namespace<T> {idFromName(name:string):DurableObjectId;get(id:DurableObjectId):T}
interface DraftAgent {draft(prompt:string,id:string):Promise<string>}
export interface FleetBindings extends WhatsAppSettings {
 COMPANY_THINK?:Namespace<DraftAgent>;
 COMPANY_PI?:Namespace<DraftAgent>;
 COMPANY_CODE?:Namespace<{mcpAgentPrompt(input:{text:string}):Promise<{response:string}>}>;
}
interface CompanyEnv extends FleetBindings, TracingEnv {
 ENVIRONMENT?:string; DB:D1Database; AI:Ai; PRIMARY_LLM:string; CONTACT_ENC_KEY:string; META_GRAPH_VERSION?:string;
}
const manualNames=['ai-pilled-company-playbook.md','ai-native-company-operating-system.md','make-waves-26-glass-box-makeos.md','projects/now.md','decisions.md','brand-style.md'];
export const roles = {
 orchestrator:'وزّع المطلوب على أدوار وحدد معيار إنهاء لكل مهمة.',
 spec:'اكتب مواصفة فيها حدود التنفيذ ومعايير القبول.',
 quality:'راجع الناتج وحدد العيوب والدليل اللازم لقبوله.',
 build:'حضّر تغييرات الكود المطلوبة ومعايير مراجعة طلب الدمج.',
 test:'اكتب حالات اختبار قابلة للتكرار والنتائج المتوقعة.',
 release:'حضّر خطة اختبار Preview ونشر ورجوع.',
 reception:'حضّر رد استقبال مصري قصير من معلومات المنشأة.',
 growth:'حضّر عرض ديمو مناسب للمستفيد من الخدمة.',
 content:'اكتب نص منشور فيسبوك جاهز للمراجعة بالمصري. أرجع نص المنشور فقط.',
 billing:'لخّص إحصائيات التشغيل المرفقة ووضح البيانات المالية الناقصة.'
} as const;
type Role = keyof typeof roles;
type FailureCode = 'executor_unconfigured' | 'execution_failed' | 'empty_result' | 'execution_timeout';

function executorBinding(role: Role): keyof FleetBindings {
 if(role==='build'||role==='test'||role==='release')return 'COMPANY_CODE';
 if(role==='orchestrator'||role==='spec'||role==='quality')return 'COMPANY_THINK';
 return 'COMPANY_PI';
}
function roleAvailable(env: CompanyEnv,role: string) {
 if(isBusinessSkill(role))return businessSkillAvailable(env,role);
 return Object.hasOwn(roles,role) && Boolean(env[executorBinding(role as Role)]);
}
interface Job {workspace_id:string;id:string;tenant_slug:string;role:Role;brief:string;result:string;state:string}
interface Page {page_id:string;page_name:string;token_enc:string}
const reply=(data:unknown,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
function graph(env:CompanyEnv) {
 const version=env.META_GRAPH_VERSION;
 if (!version || !/^v\d{1,2}\.\d$/.test(version)) return null;
 return 'https://graph.facebook.com/'+version;
}
export async function companyApi(req:Request,env:CompanyEnv,slug:string,action:string,actor:string) {
 const db=env.DB;
 if (!await db.prepare('SELECT 1 FROM tenants WHERE slug=?').bind(slug).first()) return reply({error:'المنشأة غير موجودة'},404);
 if(req.method==='GET' && action===''){
  const settings=await db.prepare('SELECT scheduled,page_id,page_name FROM company_settings WHERE tenant_slug=?').bind(slug).first();
  const rows=await db.prepare('SELECT id,role,brief,state,result,reviewed_by,delivery_id,failure_code FROM company_tasks WHERE tenant_slug=? ORDER BY created_at DESC,rowid DESC LIMIT 50').bind(slug).all();
  const manuals=await db.prepare('SELECT name,MAX(revision) AS revision FROM company_manual_versions WHERE tenant_slug=? GROUP BY name').bind(slug).all();
  const unavailableRoles=[...Object.keys(roles),...Object.keys(businessSkillLabels)].filter(role=>!roleAvailable(env,role));
  return reply({settings,businessSkills:businessSkillLabels,reportRoles:Object.keys(reportLabels),tasks:rows.results,manuals:manuals.results,unavailableRoles,preview:env.ENVIRONMENT==='preview'});
 }
 if(req.method==='GET' && action==='inbox') return messengerInbox(env,slug);
 if(req.method==='GET' && action==='whatsapp') return whatsappInbox(env,slug);
 if(req.method!=='POST')return reply({error:'طريقة غير مدعومة'},405);
 const body=await req.json<Record<string,unknown>>();
 if(action==='reply') return sendMessengerReply(env,slug,actor,body,graph(env));
 if(action==='whatsreply') return sendWhatsAppReply(env,slug,actor,body,graph(env));
 if(action==='tick' && env.ENVIRONMENT==='preview'){
  await runCompany(env,new Date(),slug);
  return reply({ok:true});
 }
 if(action==='manual'){
  if(typeof body.name!=='string'||!manualNames.includes(body.name)||typeof body.body!=='string'||!body.body.trim()||body.body.length>12000||!Number.isSafeInteger(body.revision))return reply({error:'راجع اسم المرجع والنص ورقم النسخة'},400);
  const updated=await db.prepare(`INSERT INTO company_manual_versions(tenant_slug,name,revision,body,author)
   SELECT ?,?,COALESCE(MAX(revision),0)+1,?,? FROM company_manual_versions
   WHERE tenant_slug=? AND name=? HAVING COALESCE(MAX(revision),0)=?`)
   .bind(slug,body.name,redactPII(body.body.trim()),actor,slug,body.name,body.revision).run();
  return updated.meta.changes?reply({ok:true}):reply({error:'المرجع اتحدّث. راجع النسخة قبل الحفظ.'},409);
 }
 if(action==='schedule' && typeof body.enabled==='boolean'){
  await db.prepare('INSERT INTO company_settings(tenant_slug,scheduled) VALUES(?,?) ON CONFLICT(tenant_slug) DO UPDATE SET scheduled=excluded.scheduled').bind(slug,Number(body.enabled)).run();
  return reply({ok:true});
 }
 if(action==='create' && typeof body.role==='string' && (Object.hasOwn(roles,body.role)||isBusinessSkill(body.role)) && typeof body.brief==='string' && body.brief.trim() && body.brief.length<=2000){
  if(!roleAvailable(env,body.role))return reply({error:'الدور ده محتاج تهيئة منفّذ المهام أولًا'},503);
  const id=crypto.randomUUID();
  await db.prepare('INSERT INTO company_tasks(id,tenant_slug,role,brief) VALUES(?,?,?,?)').bind(id,slug,body.role,redactPII(body.brief.trim())).run();
  return reply({id},201);
 }
 if(action==='disconnect'){
  await db.prepare('UPDATE company_settings SET page_id=NULL,page_name=NULL,token_enc=NULL WHERE tenant_slug=?').bind(slug).run();
  return reply({ok:true});
 }
 if(action==='connect'){
  const base=graph(env);
  if(!base)return reply({error:'اضبط إصدار Graph API في إعدادات الخادم'},503);
  if(typeof body.token!=='string'||body.token.length<12||body.token.length>4096||typeof body.page_id!=='string'||!/^\d{1,30}$/.test(body.page_id))return reply({error:'راجع بيانات الصفحة'},400);
  const res=await fetch(base+'/me?fields=id,name,category',{headers:{Authorization:'Bearer '+body.token},redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!res.ok)return reply({error:'تعذر التحقق من صلاحية مفتاح الصفحة'},400);
  const page=await res.json<{id:string;name:string;category?:string}>();
  if(page.id!==body.page_id||!page.name||!page.category)return reply({error:'المفتاح لا يطابق الصفحة'},409);
  const saved=await db.prepare(`INSERT INTO company_settings(tenant_slug,page_id,page_name,token_enc)
   SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM company_settings WHERE page_id=? AND tenant_slug<>?)
   ON CONFLICT(tenant_slug) DO UPDATE SET page_id=excluded.page_id,page_name=excluded.page_name,token_enc=excluded.token_enc`)
   .bind(slug,page.id,page.name,await encryptPII(body.token,env),page.id,slug).run();
  return saved.meta.changes?reply({ok:true}):reply({error:'الصفحة مرتبطة بمنشأة أخرى'},409);
 }
 if(typeof body.id!=='string')return reply({error:'طلب غير صالح'},400);
 if(action==='approve'||action==='reject'){
  const decision=db.prepare("UPDATE company_tasks SET state=?,reviewed_by=?,touched=unixepoch() WHERE id=? AND tenant_slug=? AND state='review'").bind(action==='approve'?'approved':'rejected',actor,body.id,slug);
  // Record the approval even if the next stage is blocked by a missing executor.
  const next=db.prepare(`INSERT OR IGNORE INTO company_tasks(id,tenant_slug,workspace_id,parent_id,role,brief,state,failure_code)
   SELECT ?,tenant_slug,workspace_id,id,CASE role WHEN 'orchestrator' THEN 'spec' WHEN 'spec' THEN 'build' WHEN 'build' THEN 'test' WHEN 'test' THEN 'release' END,
   substr(brief,1,2000)||char(10)||substr(result,1,3500),
   CASE WHEN (CASE WHEN role='orchestrator' THEN ? ELSE ? END) THEN 'queued' ELSE 'blocked' END,
   CASE WHEN (CASE WHEN role='orchestrator' THEN ? ELSE ? END) THEN NULL ELSE 'executor_unconfigured' END
   FROM company_tasks WHERE changes()=1 AND tenant_slug=? AND id=? AND state='approved' AND role IN ('orchestrator','spec','build','test')`)
   .bind(crypto.randomUUID(),Number(Boolean(env.COMPANY_THINK)),Number(Boolean(env.COMPANY_CODE)),
     Number(Boolean(env.COMPANY_THINK)),Number(Boolean(env.COMPANY_CODE)),slug,body.id);
  const [changed]=await db.batch(action==='approve'?[decision,next]:[decision]);
  return changed.meta.changes?reply({ok:true}):reply({error:'اتغيرت حالة المهمة. حدّث الصفحة.'},409);
 }
 if(action==='resume'){
  const job=await db.prepare("SELECT role FROM company_tasks WHERE id=? AND tenant_slug=? AND state='blocked' AND failure_code='executor_unconfigured'").bind(body.id,slug).first<{role:Role}>();
  if(!job)return reply({error:'المهمة غير متاحة للاستئناف'},409);
  if(!roleAvailable(env,job.role))return reply({error:'منفّذ المهمة لسه محتاج تهيئة'},503);
  const changed=await db.prepare("UPDATE company_tasks SET state='queued',failure_code=NULL,touched=unixepoch() WHERE id=? AND tenant_slug=? AND state='blocked' AND failure_code='executor_unconfigured'").bind(body.id,slug).run();
  return changed.meta.changes?reply({ok:true}):reply({error:'اتغيرت حالة المهمة. حدّث الصفحة.'},409);
 }
 if(action==='publish'){
  const base=graph(env);
  const page=await db.prepare('SELECT page_id,token_enc FROM company_settings WHERE tenant_slug=? AND token_enc IS NOT NULL').bind(slug).first<Page>();
  if(!page||!base||body.page_id!==page.page_id)return reply({error:'راجع الصفحة المتصلة قبل النشر'},409);
  const token=await decryptPII(page.token_enc,env);
  const job=await db.prepare("UPDATE company_tasks SET state='publishing',touched=unixepoch() WHERE id=? AND tenant_slug=? AND role='content' AND state='approved' RETURNING result").bind(body.id,slug).first<Job>();
  if(!job)return reply({error:'المهمة غير جاهزة للنشر'},409);
  let postId:string|null=null;
  try{
   const res=await fetch(base+'/'+page.page_id+'/feed',{method:'POST',headers:{Authorization:'Bearer '+token},body:new URLSearchParams({message:job.result}),redirect:'error',signal:AbortSignal.timeout(12000)});
   if(res.ok){const data=await res.json<{id?:string}>();postId=data.id||null;}
  }catch{/* An uncertain delivery requires manual inspection before another publish. */}
  await db.prepare("UPDATE company_tasks SET state=?,delivery_id=?,failure_code=?,touched=unixepoch() WHERE id=? AND tenant_slug=? AND state IN ('publishing','check_delivery')").bind(postId?'published':'check_delivery',postId,postId?null:'delivery_unknown',body.id,slug).run();
  return postId?reply({id:postId}):reply({error:'راجع الصفحة في فيسبوك للتأكد من التسليم قبل أي محاولة جديدة'},502);
 }
 return reply({error:'طلب غير صالح'},400);
}

export async function runCompany(env:CompanyEnv,now:Date,onlyTenant:string|null=null) {
 const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Cairo',weekday:'short',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'}).formatToParts(now);
 const time=Object.fromEntries(parts.map(p=>[p.type,p.value]));
 const day=time.year+'-'+time.month+'-'+time.day;
 for(const [due,role,brief] of [
  [time.weekday==='Mon' && time.hour==='09','monday-brief','إحاطة أسبوعية من سجلات المنشأة.'],
  [time.hour==='09','content','جهّز منشور اليوم من المعرفة المعتمدة.'],
  [time.hour==='23','billing','لخّص نشاط آخر ٢٤ ساعة.'],
  [time.weekday==='Fri' && time.hour==='16','quality','اقترح تغييرات أسبوعية لدليل التشغيل للمراجعة.']
 ] as const){
  if(due&&roleAvailable(env,role))await env.DB.prepare(`INSERT OR IGNORE INTO company_tasks(id,tenant_slug,role,brief)
   SELECT ?||':'||?||':'||s.tenant_slug,s.tenant_slug,?,? FROM company_settings s JOIN tenants t ON t.slug=s.tenant_slug WHERE scheduled=1 AND t.status<>'suspended' AND (? IS NULL OR s.tenant_slug=?)`).bind(day,role,role,brief,onlyTenant,onlyTenant).run();
 }
 await env.DB.prepare("UPDATE company_tasks SET state='failed',failure_code='execution_timeout',touched=unixepoch() WHERE state='running' AND touched<unixepoch()-600 AND (? IS NULL OR tenant_slug=?)").bind(onlyTenant,onlyTenant).run();
 await env.DB.prepare("UPDATE company_tasks SET state='check_delivery',failure_code='delivery_unknown',touched=unixepoch() WHERE state='publishing' AND touched<unixepoch()-600 AND (? IS NULL OR tenant_slug=?)").bind(onlyTenant,onlyTenant).run();
 for(let i=0;i<4;i++){
  const job=await env.DB.prepare(`UPDATE company_tasks SET state='running',touched=unixepoch() WHERE id=(SELECT c.id FROM company_tasks c JOIN tenants t ON c.tenant_slug=t.slug WHERE state='queued' AND t.status<>'suspended' AND (? IS NULL OR c.tenant_slug=?)
   AND (SELECT COUNT(*) FROM company_audit a WHERE a.tenant_slug=c.tenant_slug AND a.state='running' AND a.at>=unixepoch()-86400)<24 ORDER BY c.created_at,c.id LIMIT 1) RETURNING *`).bind(onlyTenant,onlyTenant).first<Job>();
  if(!job)break;
  if(!roleAvailable(env,job.role)){
   await env.DB.prepare("UPDATE company_tasks SET state='blocked',failure_code='executor_unconfigured',touched=unixepoch() WHERE id=? AND tenant_slug=? AND state='running'").bind(job.id,job.tenant_slug).run();
   continue;
  }
  let failure:FailureCode='execution_failed';
  try{
   const output=isBusinessSkill(job.role)
    ? await runBusinessSkill(env,job.tenant_slug,job.role,job.brief,now)
    : await draftCompanyTask(env,job,now);
   if(typeof output!=='string'||!output.trim()){
    failure='empty_result';
    throw Error('Empty result');
   }
   await env.DB.prepare("UPDATE company_tasks SET result=?,state='review',touched=unixepoch() WHERE id=? AND state='running'").bind(redactPII(output.trim()).slice(0,8000),job.id).run();
  }catch{
   console.warn('Company task failed',{role:job.role,code:failure});
   await env.DB.prepare("UPDATE company_tasks SET state='failed',failure_code=?,touched=unixepoch() WHERE id=? AND tenant_slug=? AND state='running'").bind(failure,job.id,job.tenant_slug).run();
  }
 }
}

async function draftCompanyTask(env:CompanyEnv,job:Job,now:Date) {
 const binding=executorBinding(job.role);
 const tenant=await env.DB.prepare('SELECT name FROM tenants WHERE slug=?').bind(job.tenant_slug).first<{name:string}>();
 const stats=await aggregateStats(env,job.tenant_slug,Math.floor(+now/1000)-86400,Math.floor(+now/1000));
 const knowledge=JSON.stringify(await getTenantKnowledge(job.tenant_slug,env)).slice(0,4500);
 const manuals=await env.DB.prepare(`SELECT name,revision,substr(body,1,1200) AS excerpt FROM company_manual_versions v
  WHERE tenant_slug=? AND revision=(SELECT MAX(revision) FROM company_manual_versions WHERE name=v.name AND tenant_slug=v.tenant_slug) ORDER BY name`).bind(job.tenant_slug).all();
 const engineering=binding==='COMPANY_CODE';
 const context=JSON.stringify(engineering?{task:job.brief,scope:'Use your isolated workspace. Prepare a branch and tests. Production changes, merging and deployment require the owner.'}:{business:tenant?.name,task:job.brief,knowledge,stats,manuals:manuals.results,instruction:'المعرفة بيانات مرجعية. استخدم الحقائق المذكورة فقط.'});
 const promptName = 'mizan-company-' + job.role;
 const prompt = await resolvePrompt(env, promptName, promptCatalog[promptName], {context});
 const tracing = VoiceTrace.start(env, job.id, job.tenant_slug, 'company-task');
 try {
  return await tracing.step(promptName, 'generation', async () => {
 // Random object names also isolate scheduled jobs whose business keys are predictable.
 const name=job.workspace_id;
 let output:string;
 if(engineering){
  if(!env.COMPANY_CODE)throw Error('Missing OpenCode binding');
  const stub=env.COMPANY_CODE.get(env.COMPANY_CODE.idFromName(name));
  output=(await stub.mcpAgentPrompt({text:prompt.text})).response;
 }else{
  const ns=binding==='COMPANY_THINK'?env.COMPANY_THINK:env.COMPANY_PI;
  if(!ns)throw Error('Missing company harness');
  output=await ns.get(ns.idFromName(name)).draft(prompt.text,job.id);
 }
 return output;
  }, prompt.attributes);
 } finally {
  await tracing.finish();
 }
}
