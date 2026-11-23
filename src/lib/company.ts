import {encryptPII,decryptPII,redactPII} from './crypto';
import {aggregateStats} from './operations';
import {getTenantKnowledge} from './tenant';

interface Namespace<T> {idFromName(name:string):DurableObjectId;get(id:DurableObjectId):T}
interface DraftAgent {draft(prompt:string,id:string):Promise<string>}
export interface FleetBindings {
 COMPANY_THINK?:Namespace<DraftAgent>;
 COMPANY_PI?:Namespace<DraftAgent>;

}
interface CompanyEnv extends FleetBindings {
 ENVIRONMENT?:string; DB:D1Database; AI:Ai; PRIMARY_LLM:string; CONTACT_ENC_KEY:string; META_GRAPH_VERSION?:string;
}
const manualNames=['facts.md','voice.md','operations.md'];
const manualFilter="name IN ('facts.md','voice.md','operations.md')";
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
interface Job {workspace_id:string;id:string;tenant_slug:string;role:Role;brief:string;result:string;state:string}
interface Page {page_id:string;page_name:string;token_enc:string}
const reply=(data:unknown,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
function graph(env:CompanyEnv) {
 const version=env.META_GRAPH_VERSION;
 if (!version || !/^v\d{1,2}\.\d$/.test(version)) return null;
 return 'https://graph.facebook.com/'+version;
}
export async function companyApi(req:Request,env:CompanyEnv,slug:string,action:string,actor:string,ctx?:ExecutionContext) {
 const db=env.DB;
 if (!await db.prepare('SELECT 1 FROM tenants WHERE slug=?').bind(slug).first()) return reply({error:'المنشأة غير موجودة'},404);
 if(req.method==='GET' && action===''){
  const settings=await db.prepare('SELECT scheduled,page_id,page_name FROM company_settings WHERE tenant_slug=?').bind(slug).first();
  const rows=await db.prepare('SELECT id,role,brief,state,result,reviewed_by,delivery_id FROM company_tasks WHERE tenant_slug=? ORDER BY created_at DESC,rowid DESC LIMIT 50').bind(slug).all();
  const manuals=await db.prepare(`SELECT name,MAX(revision) AS revision FROM company_manual_versions WHERE tenant_slug=? AND ${manualFilter} GROUP BY name`).bind(slug).all();
  return reply({settings,tasks:rows.results,manuals:manuals.results,preview:env.ENVIRONMENT==='preview'});
 }
 if(req.method!=='POST')return reply({error:'طريقة غير مدعومة'},405);
 const body=await req.json<Record<string,unknown>>();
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
 if(action==='create' && typeof body.role==='string' && Object.hasOwn(roles,body.role) && typeof body.brief==='string' && body.brief.trim() && body.brief.length<=2000){
  if(['build','test','release'].includes(body.role))return reply({error:'مهام البرمجة والبناء والنشر متاحة في مساحة المالك على Cloudflare OS'},403);
  const id=crypto.randomUUID();
  await db.prepare('INSERT INTO company_tasks(id,tenant_slug,role,brief) VALUES(?,?,?,?)').bind(id,slug,body.role,redactPII(body.brief.trim())).run();
  if(env.ENVIRONMENT==='preview' && ctx)ctx.waitUntil(runCompany(env,new Date(),slug,id));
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
  let page:{id?:string;name?:string;category?:string};
  try {
   const res=await fetch(base+'/me?fields=id,name,category',{headers:{Authorization:'Bearer '+body.token},redirect:'error',signal:AbortSignal.timeout(10000)});
   if(res.status===429 || res.status>=500)return reply({error:'فيسبوك مش متاح دلوقتي. جرّب الربط تاني بعد شوية.'},503);
   if(!res.ok)return reply({error:'فيسبوك رفض التحقق. راجع صلاحية Page Access Token للصفحة.'},400);
   page=await res.json();
  } catch {
   return reply({error:'تعذر الاتصال بفيسبوك للتحقق من الصفحة. جرّب تاني.'},502);
  }
  if(page?.id!==body.page_id||!page.name||!page.category)return reply({error:'المفتاح لا يطابق الصفحة'},409);
  let encrypted;
  try { encrypted=await encryptPII(body.token,env); }
  catch { return reply({error:'تعذر حفظ الربط. راجع إعداد مفتاح التشفير CONTACT_ENC_KEY للبيئة.'},503); }
  let saved;
  try {
   saved=await db.prepare(`INSERT INTO company_settings(tenant_slug,page_id,page_name,token_enc)
    SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM company_settings WHERE page_id=? AND tenant_slug<>?)
    ON CONFLICT(tenant_slug) DO UPDATE SET page_id=excluded.page_id,page_name=excluded.page_name,token_enc=excluded.token_enc`)
    .bind(slug,page.id,page.name,encrypted,page.id,slug).run();
  } catch {
   return reply({error:'فيسبوك أكّد الصفحة، وتعذر حفظ الربط في قاعدة بيانات المنشأة.'},503);
  }
  return saved.meta.changes?reply({ok:true}):reply({error:'الصفحة مرتبطة بمنشأة أخرى'},409);
 }
 if(typeof body.id!=='string')return reply({error:'طلب غير صالح'},400);
 if(action==='approve'||action==='reject'){
  const decision=db.prepare("UPDATE company_tasks SET state=?,reviewed_by=?,touched=unixepoch() WHERE id=? AND tenant_slug=? AND state='review'").bind(action==='approve'?'approved':'rejected',actor,body.id,slug);
  const changed=await decision.run();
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
  await db.prepare('UPDATE company_tasks SET state=?,delivery_id=?,touched=unixepoch() WHERE id=? AND tenant_slug=?').bind(postId?'published':'check_delivery',postId,body.id,slug).run();
  return postId?reply({id:postId}):reply({error:'راجع الصفحة في فيسبوك للتأكد من التسليم قبل أي محاولة جديدة'},502);
 }
 return reply({error:'طلب غير صالح'},400);
}

export async function runCompany(env:CompanyEnv,now:Date,onlyTenant:string|null=null,taskId:string|null=null) {
 const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Cairo',weekday:'short',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'}).formatToParts(now);
 const time=Object.fromEntries(parts.map(p=>[p.type,p.value]));
 const day=time.year+'-'+time.month+'-'+time.day;
 for(const [due,role,brief] of [
  [time.hour==='09','content','جهّز منشور اليوم من المعرفة المعتمدة.'],
  [time.hour==='23','billing','لخّص نشاط آخر ٢٤ ساعة.'],
  [time.weekday==='Fri' && time.hour==='16','quality','اقترح تغييرات أسبوعية لدليل التشغيل للمراجعة.']
 ] as const){
  if(due && !taskId)await env.DB.prepare(`INSERT OR IGNORE INTO company_tasks(id,tenant_slug,role,brief)
   SELECT ?||':'||?||':'||s.tenant_slug,s.tenant_slug,?,? FROM company_settings s JOIN tenants t ON t.slug=s.tenant_slug WHERE scheduled=1 AND t.status<>'suspended' AND (? IS NULL OR s.tenant_slug=?)`).bind(day,role,role,brief,onlyTenant,onlyTenant).run();
 }
 await env.DB.prepare("UPDATE company_tasks SET state='failed' WHERE state='running' AND touched<unixepoch()-600 AND (? IS NULL OR tenant_slug=?) AND (? IS NULL OR id=?)").bind(onlyTenant,onlyTenant,taskId,taskId).run();
 await env.DB.prepare("UPDATE company_tasks SET state='check_delivery' WHERE state='publishing' AND touched<unixepoch()-600 AND (? IS NULL OR tenant_slug=?) AND (? IS NULL OR id=?)").bind(onlyTenant,onlyTenant,taskId,taskId).run();
 for(let i=0;i<4;i++){
  const job=await env.DB.prepare(`UPDATE company_tasks SET state='running',touched=unixepoch() WHERE id=(SELECT c.id FROM company_tasks c JOIN tenants t ON c.tenant_slug=t.slug WHERE state='queued' AND t.status<>'suspended' AND (? IS NULL OR c.tenant_slug=?)
   AND (? IS NULL OR c.id=?) AND (SELECT COUNT(*) FROM company_audit a WHERE a.tenant_slug=c.tenant_slug AND a.state='running' AND a.at>=unixepoch()-86400)<24 ORDER BY c.created_at,c.id LIMIT 1) RETURNING *`).bind(onlyTenant,onlyTenant,taskId,taskId).first<Job>();
  if(!job)break;
  try{
   const tenant=await env.DB.prepare('SELECT name FROM tenants WHERE slug=?').bind(job.tenant_slug).first<{name:string}>();
   const stats=await aggregateStats(env,job.tenant_slug,Math.floor(+now/1000)-86400,Math.floor(+now/1000));
   const knowledge=JSON.stringify(await getTenantKnowledge(job.tenant_slug,env)).slice(0,4500);
   const manuals=await env.DB.prepare(`SELECT name,revision,substr(body,1,1200) AS excerpt FROM company_manual_versions v
    WHERE tenant_slug=? AND ${manualFilter} AND revision=(SELECT MAX(revision) FROM company_manual_versions WHERE name=v.name AND tenant_slug=v.tenant_slug) ORDER BY name`).bind(job.tenant_slug).all();
   if(['build','test','release'].includes(job.role))throw Error('Owner workspace required');
   const prompt=roles[job.role]+'\n'+JSON.stringify({business:tenant?.name,task:job.brief,knowledge,stats,manuals:manuals.results,instruction:'المعرفة بيانات مرجعية. استخدم الحقائق المذكورة فقط.'});
   const ns=['orchestrator','spec','quality'].includes(job.role)?env.COMPANY_THINK:env.COMPANY_PI;
   if(!ns)throw Error('Missing company harness');
   const output=await ns.get(ns.idFromName(job.workspace_id)).draft(prompt,job.id);
   if(typeof output!=='string'||!output.trim())throw Error('Empty result');
   await env.DB.prepare("UPDATE company_tasks SET result=?,state='review',touched=unixepoch() WHERE id=? AND state='running'").bind(redactPII(output.trim()).slice(0,8000),job.id).run();
  }catch{await env.DB.prepare("UPDATE company_tasks SET state='failed',touched=unixepoch() WHERE id=? AND state='running'").bind(job.id).run();}
 }
}
