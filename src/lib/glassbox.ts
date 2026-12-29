import { listTtsClips, getTtsClip } from './glassbox-tts';
import { mobileCallEvidence } from './glassbox-mobile';
import { executionEvidence, decodeExecutionCursor, type ExecutionKind } from './glassbox-execution';
import { executionPanel } from './glassbox-execution-panel';
import { improvementEvidence } from './glassbox-improvement';
import { usageSummary, USAGE_PERIODS, type UsagePeriod } from './glassbox-usage';
import { auditEvidence } from './glassbox-audit';
import type { SessionUser } from './auth';
import { redactPII } from './crypto';

type Env={DB:D1Database;CONTACT_ENC_KEY?:string;AUDIO_BUCKET?:R2Bucket};
type Row=Record<string,string|number|null>;
type State='received'|'recorded'|'planned'|'executing'|'verified'|'delivered'|'pending_approval'|'waiting'|'failed'|'cancelled'|'requires_follow_up';
type Operation={operation_id:string;interaction_id:string|null;category:string;objective:string;state:State;timestamp:number|null;outcome_code:string;receipt_ref:string|null;next_action:string|null};
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'};
const json=(data:unknown,status=200)=>Response.json(data,{status,headers});
const esc=(v:unknown)=>String(v??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const good=(v:unknown):v is string=>typeof v==='string'&&v.trim().length>0;
const validId=(v:string)=>/^[A-Za-z0-9_:-]{1,180}$/.test(v);
const timestamp=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;
const labels:Record<string,string>={call:'مكالمة',message:'رسالة',task:'مهمة',request:'طلب',booking:'حجز',contact_record:'تسجيل جهة اتصال',support_record:'تسجيل طلب دعم',invoice:'فاتورة',received:'تم الاستلام',recorded:'مسجل',planned:'مخطط',executing:'جارٍ التنفيذ',verified:'نتيجة موثقة',delivered:'تم التسليم',pending_approval:'بانتظار الموافقة',waiting:'انتظار',failed:'تعذر التنفيذ',cancelled:'ملغي',requires_follow_up:'يحتاج متابعة',persisted:'السجل محفوظ',call_ended:'انتهت المكالمة؛ لا يعني تنفيذ الطلب',call_abandoned:'المكالمة لم تكتمل',call_active:'مكالمة جارية',provider_confirmed:'تأكيد من الخدمة',provider_accepted:'الخدمة قبلت الطلب؛ وصوله للمتلقي غير مثبت',delivery_confirmed:'تسليم مثبت',reconciliation_required:'النتيجة غير مؤكدة؛ راجعها قبل إعادة المحاولة',approval_required:'موافقة مطلوبة',unavailable:'لا يوجد دليل كافٍ',request_closed:'أغلق الطلب محليًا؛ التسليم غير مثبت',request_responded:'تم تسجيل رد محلي؛ وصوله غير مثبت',legacy_status:'حالة قديمة تحتاج مراجعة',execution_failed:'تعذر التنفيذ',cancelled_reason:'ألغي',follow_up:'متابعة',review:'مراجعة',reconcile:'تحقق من النتيجة',none:'لا إجراء مسجل'};
const title=(v:string)=>labels[v]??v;
const date=(v:unknown)=>typeof v==='number'?new Date(v*1000).toISOString().replace('T',' ').slice(0,16)+' UTC':'غير متاح';
function op(category:string,id:string,interaction:string|null,objective:string,state:State,time:unknown,outcome:string,receipt:string|null=null,next:string|null=null):Operation{
 return {operation_id:category+':'+id,interaction_id:interaction,category,objective,state,timestamp:timestamp(time),outcome_code:outcome,receipt_ref:receipt,next_action:next};
}
async function member(db:D1Database,user:SessionUser,admin:boolean){
 const role=admin?'super_admin':'clinic_admin';
 return user.role===role&&!!await db.prepare("SELECT 1 FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug WHERE u.id=? AND u.tenant_slug=? AND u.role=? AND t.status<>'suspended'").bind(user.id,user.tenantSlug,role).first();
}
async function requestId(secret:string,tenant:string,id:string,action:string){
 const enc=new TextEncoder(),key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode(JSON.stringify([tenant,id,action]))))).map(b=>b.toString(16).padStart(2,'0')).join('');
}
function requestOp(row:Row,interaction:string|null){
 const state:State=row.status==='cancelled'?'cancelled':row.status==='closed'||row.status==='responded'?'recorded':row.status==='in_progress'?'executing':'requires_follow_up';
 return op('request',String(row.id),interaction,'طلب عميل',state,row.at,row.status==='closed'?'request_closed':row.status==='responded'?'request_responded':row.status==='cancelled'?'cancelled_reason':row.status==='open'||row.status==='in_progress'?'persisted':'legacy_status',null,state==='requires_follow_up'?'follow_up':null);
}
function callOp(row:Row){
 const state:State=row.call_status==='active'?'executing':row.call_status==='abandoned'?'requires_follow_up':'recorded';
 return op('call',String(row.id),String(row.id),'مكالمة واردة أو صادرة',state,row.started_at,row.call_status==='active'?'call_active':row.call_status==='abandoned'?'call_abandoned':'call_ended',null,state==='requires_follow_up'?'follow_up':null);
}
function messageOp(row:Row){
 const receipt=row.state==='accepted'&&good(row.receipt_id)?row.receipt_id:null;
 const state:State=receipt?'verified':row.state==='review'?'pending_approval':row.state==='sending'||row.state==='drafting'?'executing':row.state==='queued'?'recorded':row.state==='closed'?'recorded':'requires_follow_up';
 return op('message',String(row.id),String(row.id),'رد على رسالة',state,row.at,receipt?'provider_accepted':state==='pending_approval'?'approval_required':state==='requires_follow_up'?'reconciliation_required':'persisted',receipt,state==='requires_follow_up'?'reconcile':state==='pending_approval'?'review':null);
}
function taskOp(row:Row){
 const receipt=row.state==='published'&&good(row.delivery_id)?row.delivery_id:null;
 const state:State=receipt?'delivered':row.state==='review'?'pending_approval':row.state==='running'||row.state==='publishing'?'executing':row.state==='queued'?'waiting':row.state==='failed'?'failed':row.state==='rejected'?'cancelled':row.state==='blocked'||row.state==='check_delivery'||row.state==='published'?'requires_follow_up':'recorded';
 return op('task',String(row.id),null,'مهمة تشغيلية',state,row.at,receipt?'delivery_confirmed':state==='failed'?'execution_failed':state==='requires_follow_up'?'reconciliation_required':state==='pending_approval'?'approval_required':state==='cancelled'?'cancelled_reason':'persisted',receipt,state==='requires_follow_up'?'reconcile':state==='pending_approval'?'review':null);
}
const sources={
 call:"SELECT id,call_status,started_at,ended_at,direction FROM call_sessions WHERE tenant_slug=?",
 message:"SELECT id,state,receipt_id,received_at,updated_at AS at FROM customer_messages WHERE tenant_slug=?",
 task:"SELECT id,state,delivery_id,created_at,touched AS at FROM company_tasks WHERE tenant_slug=?",
 request:"SELECT id,status,unixepoch(created_at) AS at FROM client_queries WHERE tenant_id=?"
};
type Kind=keyof typeof sources;
const project=(kind:Kind,row:Row)=>kind==='call'?callOp(row):kind==='message'?messageOp(row):kind==='task'?taskOp(row):requestOp(row,null);
async function list(db:D1Database,slug:string,kind:Kind,before:number,q:string){
 const time=kind==='call'?'started_at':kind==='message'?'received_at':kind==='task'?'created_at':'unixepoch(created_at)';
 // Search opaque IDs only; no unredacted text or provider arguments.
 const rows=await db.prepare(sources[kind]+' AND '+time+'<=? AND (? = \'\' OR instr(id,?)>0) ORDER BY '+time+' DESC,id DESC LIMIT 101').bind(slug,before,q,q).all<Row>();
 return {operations:rows.results.slice(0,100).map(x=>project(kind,x)),truncated:rows.results.length>100};
}
// Only explicitly approved customer-facing outputs; internal engineering tasks are not artifacts.
// Explicit policy: approved business-facing work only; no internal agent/engineering output.
const customerOutputRoles=['content','reception','growth','billing','business-pulse','monday-brief','request-followup','inbox-manager','ticket-deflector','booking-status','sales-followup','outreach-composer','review-reputation','seo-ai-visibility','social-content-engine','brand-style','hiring-egypt','vat-and-einvoice','knowledge-answer'] as const;
async function approvedOutput(db:D1Database,slug:string,id:string){
 return db.prepare("SELECT result,state,delivery_id FROM company_tasks WHERE tenant_slug=? AND id=? AND state IN ('approved','published') AND role IN (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) AND reviewed_by IS NOT NULL AND length(trim(result))>0").bind(slug,id,...customerOutputRoles).first<{result:string;state:string;delivery_id:string|null}>();
}
async function detail(env:Env,slug:string,kind:Kind,id:string,admin:boolean){
 const db=env.DB;
 const row=await db.prepare(sources[kind]+' AND id=?').bind(slug,id).first<Row>();
 if(!row)return null;
 const root=project(kind,row),operations:Operation[]=[root],availability:Record<string,string>={};
 let conversation:Row[]|null=null,events:Row[]|null=null;
 let mobile:Awaited<ReturnType<typeof mobileCallEvidence>>|null=null;
 let ttsClips:Awaited<ReturnType<typeof listTtsClips>>=[];
 const ownerAttempts:{id:string;category:string;state:Row[string];at:Row[string];expired:boolean;receipt_verified:boolean}[]=[];
 const read=async(name:string,sql:string,...args:(string|number)[])=>{
   try{const rows=(await db.prepare(sql).bind(...args).all<Row>()).results;availability[name]=rows.length>200?'truncated':'available';return rows.slice(0,200);}
   catch{availability[name]='unavailable';return null;}
 };
 if(kind==='call'){
   // Call termination, intent flags, and generation are not proof of an external action.
   try{mobile=await mobileCallEvidence(db,slug,id);availability.mobile_gateway=mobile.channel==='cellular'?mobile.events_status:mobile.source;}
   catch{availability.mobile_gateway='unavailable';}
   // Cellular capture stays excluded: no established notice/policy/lawful basis.
   // Unknown historical browser records retain existing redacted access; never label them cellular.
   if(!admin&&mobile?.channel!=='cellular'&&mobile?.channel!=='conflict')conversation=await read('conversation','SELECT speaker,transcript_redacted,created_at,turn_index FROM call_turns WHERE tenant_slug=? AND session_id=? ORDER BY turn_index,created_at,id LIMIT 201',slug,id);
   availability.call_record=mobile?.channel==='cellular'?'metadata_only_transcript_disabled':mobile?.channel==='conflict'?'channel_conflict_transcript_withheld':mobile?.channel==='browser'?'transcript_only':'channel_unconfirmed_existing_redacted_records';
   if(!admin){try{ttsClips=await listTtsClips(env,slug,id);availability.tts_output=!env.AUDIO_BUCKET?'not_configured':ttsClips.length?'available_may_be_partial':'no_supported_clips_or_disabled';}catch{availability.tts_output='unavailable';}}
   const bookings=await read('bookings','SELECT idempotency_key,status,external_id,created_at FROM booking_operations WHERE tenant_slug=? AND session_id=? ORDER BY created_at,idempotency_key LIMIT 201',slug,id);
   for(const x of bookings??[]){const receipt=x.status==='confirmed'&&good(x.external_id)?x.external_id:null;operations.push(op('booking',String(x.idempotency_key),id,'تنفيذ حجز',receipt?'verified':'requires_follow_up',x.created_at,receipt?'provider_confirmed':'reconciliation_required',receipt,receipt?null:'reconcile'));}
   // One authoritative operation per session/service; owner attempts are separate evidence, not extra completed operations.
   if(env.CONTACT_ENC_KEY){
     const keys=await Promise.all(['request_callback','create_ticket','record_business_request'].map(a=>requestId(env.CONTACT_ENC_KEY!,slug,id,a)));
     const requests=await read('requests','SELECT id,status,unixepoch(created_at) AS at FROM client_queries WHERE tenant_id=? AND id IN (?,?,?) LIMIT 201',slug,...keys);
     for(const x of requests??[]){
       const request=requestOp(x,id);
       if(x.id===keys[0]){request.category='callback_request';request.objective='طلب معاودة الاتصال';}
      if(x.id===keys[2]){request.objective='طلب خدمة / فرصة بيع';}
       operations.push(request);
     }
     if(availability.requests==='available')availability.requests='current_key_only';
   }else availability.requests='unavailable';
   // Only the administrator receives the correlation key already used by VoiceTrace;
   // export success is unknown. No raw trace is fetched or linked for the tenant.
   availability.trace='export_unverified';
   events=await read('operation_events','SELECT event_id,operation_id,interaction_id,category,state,outcome_code,occurred_at FROM glassbox_operation_events WHERE tenant_slug=? AND interaction_id=? AND occurred_at>=unixepoch()-2592000 ORDER BY occurred_at,event_id LIMIT 201',slug,id);
 }
 if(kind==='message')availability.conversation='authorized_inbox';
 let deliverable:{content:string;state:string;receipt_ref:string|null}|null=null;
 if(kind==='task'){
   try{
     const output=await approvedOutput(db,slug,id);
     if(output)deliverable={content:redactPII(output.result),state:output.state,receipt_ref:output.state==='published'&&good(output.delivery_id)?output.delivery_id:null};
     availability.deliverable=output?'approved_local_output':'unavailable';
   }catch{availability.deliverable='unavailable';}
 }
 const milestones=kind==='call'?[{code:'call_started',at:timestamp(row.started_at)},{code:'call_ended',at:timestamp(row.ended_at)}].filter(x=>x.at!==null):[];
 return {tenant_scope:slug,mobile_gateway:mobile,duration_basis:kind==='call'?(row.call_status==='abandoned'?'estimated_server_session':'server_session_not_cellular_billable_duration'):null,tts_output_clips:ttsClips,deliverable,owner_action_attempts:ownerAttempts,operation:root,operations,availability,conversation,events,milestones,duration_seconds:kind==='call'&&typeof row.ended_at==='number'&&typeof row.started_at==='number'&&row.ended_at>=row.started_at?row.ended_at-row.started_at:null,interaction_status:kind==='call'?row.call_status:row.state??row.status,trace_correlation:admin&&kind==='call'?{session_id:id,export_verified:false}:null};
}
function page(admin:boolean,slug:string,kind:Kind,q:string,items:Operation[],truncated:boolean,selected:Awaited<ReturnType<typeof detail>>,warning:string|null){
 const path='/api/'+(admin?'admin':'client')+'/glassbox/workspace';
 const url=(k:Kind,id?:string)=>path+'?'+new URLSearchParams({kind:k,...(admin?{tenant:slug}:{}),...(id?{id}:{})});
 const link=(href:string,name:string)=>'<a href="'+esc(href)+'">'+esc(name)+'</a>';
 const cards=items.map(x=>'<li>'+link(url(kind,x.operation_id.slice(kind.length+1)),x.objective+' · '+title(x.state))+'<small>'+esc(date(x.timestamp))+' · '+esc(x.operation_id)+'</small></li>').join('');
 const rows=selected?.operations.map(x=>'<li><strong>'+esc(x.objective)+'</strong> — '+esc(title(x.state))+'<small>'+esc(title(x.outcome_code))+' · '+esc(date(x.timestamp))+(x.receipt_ref?' · مرجع إثبات: '+esc(x.receipt_ref):' · لا يوجد إثبات تسليم')+(x.next_action?' · التالي: '+esc(title(x.next_action)):'')+'</small></li>').join('')??'';
 const turns=selected?.conversation?.map(t=>'<li><strong>'+esc(t.speaker==='caller'?'المتصل':'ميزان')+'</strong> '+esc(t.transcript_redacted)+'<small>'+esc(date(t.created_at))+'</small></li>').join('');
 const milestoneRows=selected?.milestones.map(e=>'<li>'+esc(e.code==='call_started'?'وقت بدء المكالمة المحفوظ':'وقت انتهاء المكالمة المحفوظ')+'<small>'+esc(date(e.at))+'</small></li>').join('')??'';
 const timeline=selected?.events?.map(e=>'<li>'+esc(title(String(e.state)))+' · '+esc(title(String(e.outcome_code)))+'<small>'+esc(date(e.occurred_at))+'</small></li>').join('');
 const attempts=selected?.owner_action_attempts.length?'<h3>محاولات التنفيذ المعتمدة من المالك</h3><ul>'+selected.owner_action_attempts.map(a=>'<li>'+esc(title(a.category))+' · '+esc(a.expired?'انتهت مهلة الموافقة':a.state==='confirmed'&&!a.receipt_verified?'تأكيد غير مطابق للإيصال الحالي':a.state)+'<small>'+esc(a.id)+' · '+esc(date(a.at))+'</small></li>').join('')+'</ul>':'';
 const output=selected?.deliverable?'<h3>الناتج المحلي المعتمد</h3><p>الموافقة لا تعني التسليم الخارجي.</p><pre style="white-space:pre-wrap;overflow-wrap:anywhere">'+esc(selected.deliverable.content)+'</pre>':'';
 const tts=selected?.tts_output_clips.length&&!admin?'<h3>صوت ميزان المرسل من TTS فقط</h3><p>قد تكون المقاطع جزئية أو غير متاحة لبعض الصيغ؛ لا تثبت تشغيل الصوت لدى المستمع.</p><ul>'+selected.tts_output_clips.map(c=>'<li>'+link('/api/client/glassbox/tts-output?'+new URLSearchParams({kind:'call',id:selected.operation.interaction_id??'',clip:c.id}),'تحميل المقطع الصوتي')+'<small>'+esc(date(c.created_at))+'</small></li>').join('')+'</ul>':'';
 const mobile=selected?.mobile_gateway;
 const eventLabels:Record<string,string>={call_missed:'مكالمة فائتة',call_answered:'الجهاز أبلغ بالرد',call_ended:'الجهاز أبلغ بانتهاء المكالمة',provider_error:'خطأ مزود',handoff_requested:'طلب معاودة الاتصال',audio_ready:'الصوت جاهز حسب الجهاز',audio_unavailable:'الصوت غير متاح',gateway_state:'تغير حالة الجهاز',call_outcome:'نتيجة أبلغ بها الجهاز',gateway_fallback:'العودة للهاتف'};
 const outcomeLabels:Record<string,string>={completed:'مكتملة حسب جلسة الخادم فقط',failed:'فاشلة أو منقطعة',callback:'طلب معاودة اتصال — للمراجعة فقط',transfer:'تحويل مباشر مثبت',caller_hung_up:'المتصل أنهى المكالمة',unknown:'غير مصنفة'};
 const mobilePanel=kind!=='call'?'':mobile?.channel==='cellular'?'<h3>بوابة ميزان الخلوية</h3><p>مدة السجل تخص جلسة الخادم، وقد تكون تقديرية عند انقطاعها؛ ليست مدة اتصال شركة الهاتف. حالة الجهاز الحالية ليست إثباتًا لسماع الصوت أو تنفيذ إجراء. التحويل البشري المباشر غير منفذ.</p>'+
  (mobile.device?'<p>الجهاز: '+esc(mobile.device.id)+' · '+esc(mobile.device.status)+' · '+(mobile.device.online?'متصل حديثًا':'غير متصل حديثًا')+' · آخر نشاط '+esc(date(mobile.device.last_seen_at))+' · جاهزية الصوت '+esc(mobile.device.audio_ready===null?'غير معروفة':mobile.device.audio_ready?'جاهز':'غير جاهز')+'</p>':'<p>حالة الجهاز غير متاحة</p>')+
  (mobile.outcome_classification?'<p>تصنيف نتيجة المكالمة: '+esc(outcomeLabels[mobile.outcome_classification.state]??mobile.outcome_classification.state)+' · التحويل البشري المباشر غير منفذ؛ التصنيف لا يثبت تنفيذ إجراء تجاري.</p>':'')+
  (mobile.server_outcome?'<p>نتيجة جلسة الخادم: '+esc(mobile.server_outcome.end_reason??'غير متاحة')+' · طلب تدخل بشري: '+(mobile.server_outcome.human_requested?'نعم':'غير مثبت')+' · أخطاء النموذج: '+esc(mobile.server_outcome.llm_errors)+'</p>':'')+
  '<p>أحداث مبلّغ عنها من الجهاز (وقت الاستلام على الخادم): '+esc(mobile.events_status)+'</p><ul>'+(mobile.events?.map(e=>'<li>'+esc(eventLabels[e.type]??'حدث تشغيلي')+(e.type==='handoff_requested'?(e.callback_reviewed_at?' · تمت مراجعة الطلب، لا إثبات اتصال':' · بانتظار مراجعة الطلب'):'')+'<small>'+esc(date(e.created_at))+'</small></li>').join('')||(mobile.events===null?'<li>مصدر أحداث الجهاز غير متاح</li>':'<li>لا توجد أحداث مرتبطة في المصدر المتاح</li>'))+'</ul>':
  mobile?.channel==='conflict'?'<p>تعارض في مصدر القناة؛ لا يمكن إثبات قناة الاتصال.</p>':mobile?.channel==='unknown'||!mobile?'<p>قناة الاتصال غير مؤكدة؛ قد تكون بيانات الربط انتهت مدة الاحتفاظ بها.</p>':'';
 const data=selected?'<h2>ماذا حدث؟</h2><p>الحالة المسجلة: '+esc(selected.interaction_status)+' · المدة: '+esc(selected.duration_seconds==null?'غير متاحة':selected.duration_seconds+' ثانية')+'</p>'+mobilePanel+'<h3>العمل ونتائجه المثبتة</h3><ul>'+rows+'</ul>'+attempts+'<h3>التسلسل المسجل (آخر 30 يومًا)</h3><ul>'+(milestoneRows+ (timeline??'')||'<li>لا توجد أحداث متاحة لهذا التفاعل</li>')+'</ul><h3>المحادثة</h3><ul>'+(turns||(kind==='message'?'<li>'+link('/client','صندوق الرسائل في بوابة المنشأة')+'</li>':'<li>لا توجد محادثة متاحة هنا</li>'))+'</ul>'+(mobile?.channel==='cellular'?'<p>نص المكالمة الخلوية غير محفوظ؛ المقاطع الاختيارية تخص صوت ميزان المرسل من TTS فقط.</p>':'<p>سجل المتصل نصي فقط؛ المقاطع الاختيارية تخص صوت ميزان المرسل من TTS.</p>')+tts+''+output+'<h3>تغطية الأدلة</h3><ul>'+Object.entries(selected.availability).map(([k,v])=>'<li>'+esc(k)+': '+esc(v)+'</li>').join('')+'</ul>':'<p>اختر تفاعلًا أو مهمة لعرض العمل المرتبط بها.</p>';
 const html='<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ميزان | سجل العمل</title><style>body{font:16px system-ui;margin:0;background:#f5f7fa;color:#152538}main{max-width:1100px;margin:auto;padding:24px}a{color:#087d8d}nav,form{display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin:16px 0}input,button{font:inherit;padding:9px;border:1px solid #a1b3bd;border-radius:6px}button{background:#0b2d4b;color:white}section{background:white;padding:20px;border:1px solid #d7dfe5;border-radius:14px;min-width:0}article{display:grid;grid-template-columns:1fr 1.5fr;gap:16px}ul{list-style:none;padding:0}li{padding:12px 0;border-bottom:1px solid #d7dfe5;overflow-wrap:anywhere}small{display:block;color:#526273;margin-top:5px}@media(max-width:720px){article{grid-template-columns:1fr}main{padding:12px}}</style><main>'+link(admin?'/dashboard':'/client','العودة إلى البوابة')+'<h1>ميزان — سجل العمل</h1><p>من التفاعل إلى النتيجة: يعرض هذا السجل الأدلة المحفوظة فقط، وليس تفكير النموذج.</p><nav>'+(['call','message','task','request'] as Kind[]).map(k=>link(url(k),title(k))).join('')+'</nav><form method="get" action="'+path+'"><input type="hidden" name="kind" value="'+kind+'">'+(admin?'<label>المنشأة <input name="tenant" required value="'+esc(slug)+'"></label>':'')+'<label>بحث بمعرف السجل <input name="q" maxlength="180" value="'+esc(q)+'"></label><button>بحث / تحديث</button></form><p>'+link(admin?'/dashboard':'/client','الاستخدام والنتائج التجارية: التحليلات في البوابة')+'</p>'+(warning?'<p role="alert">'+esc(warning)+'</p>':'')+'<article><section><h2>أحدث السجلات</h2><ul>'+(cards||'<li>لا توجد سجلات مطابقة في المصدر المتاح</li>')+'</ul>'+(truncated?'<p>يعرض أول 100 سجل؛ استخدم البحث بالمعرف.</p>':'')+'</section><section>'+data+'</section></article></main></html>';
 return new Response(html,{headers:{...headers,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"}});
}
export async function glassboxApi(req:Request,env:Env,user:SessionUser,admin:boolean){
 if(req.method!=='GET')return json({error:'Method not allowed'},405);
 if(!await member(env.DB,user,admin))return json({error:'Forbidden'},403);
 const url=new URL(req.url),params=url.searchParams;
 const execSuffix=url.pathname.split('/glassbox')[1];
 const executionPath=execSuffix==='/executions'?'json' as const:execSuffix==='/executions/workspace'?'panel' as const:null;
 if(executionPath){
  if([...params.keys()].some(k=>!['tenant','exec_kind','id','before','cursor'].includes(k))||[...params.keys()].some(k=>params.getAll(k).length!==1)||(!admin&&params.has('tenant')))return json({error:'Invalid query'},400);
  const requested=params.get('tenant');
  if(requested!==null&&(!admin||!/^[a-z0-9][a-z0-9-]{1,62}$/.test(requested)))return json({error:'Invalid tenant'},400);
  const execKind=params.get('exec_kind')??'all',id=params.get('id'),cursor=params.get('cursor');
  const beforeParam=params.get('before');
  const before=beforeParam===null?undefined:Number(beforeParam);
  if(!['all','tool','task','queue','subagent'].includes(execKind)||id!==null&&!validId(id)||(beforeParam!==null&&(!Number.isSafeInteger(before)||before!<0))||(cursor!==null&&beforeParam!==null))return json({error:'Invalid filter'},400);
  const scopeTenant=admin?(requested??user.tenantSlug):user.tenantSlug;
  if(cursor!==null&&!decodeExecutionCursor(cursor,scopeTenant,execKind as ExecutionKind|'all'))return json({error:'Invalid cursor'},400);
  try{
   const result=await executionEvidence(env,user,admin,requested,{kind:execKind as ExecutionKind|'all',id,before:before??null,cursor,limit:100});
   if(!result)return json({error:'Forbidden'},403);
   if(executionPath==='json')return json(result);
   return new Response(executionPanel(result,{admin,tenant:result.tenant_scope,kind:execKind,id,before:before??Math.floor(Date.now()/1000)}),{headers:{...headers,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"}});
  }catch{return json({source_status:'unavailable',events:null},503);}
 }
 const evidencePath=execSuffix==='/improvements'?'improvements':execSuffix==='/usage-summary'?'usage':execSuffix==='/audit'?'audit':null;
 if(evidencePath){
  const allowed=evidencePath==='usage'?['tenant','period']:evidencePath==='audit'?['tenant','before','limit']:['tenant'];
  if([...params.keys()].some(k=>!allowed.includes(k))||[...params.keys()].some(k=>params.getAll(k).length!==1)||(!admin&&params.has('tenant')))return json({error:'Invalid query'},400);
  const requested=params.get('tenant');
  if(requested!==null&&(!admin||!/^[a-z0-9][a-z0-9-]{1,62}$/.test(requested)))return json({error:'Invalid tenant'},400);
  if(evidencePath==='improvements'){
   const result=await improvementEvidence(env,user,admin,requested);
   return result?json(result):json({error:'Forbidden'},403);
  }
  if(evidencePath==='usage'){
   const period=(params.get('period')??'30d') as UsagePeriod;
   if(!USAGE_PERIODS.includes(period))return json({error:'Invalid period'},400);
   const result=await usageSummary(env,user,admin,requested,period);
   return result?json(result):json({error:'Forbidden'},403);
  }
  const beforeParam=params.get('before'),limitParam=params.get('limit');
  const before=beforeParam===null?undefined:Number(beforeParam),limit=limitParam===null?undefined:Number(limitParam);
  if(beforeParam!==null&&(!Number.isSafeInteger(before)||before!<0)||limitParam!==null&&(!Number.isSafeInteger(limit)||limit!<1||limit!>200))return json({error:'Invalid filter'},400);
  const result=await auditEvidence(env,user,admin,requested,{before:before??null,limit});
  return result?json(result):json({error:'Forbidden'},403);
 }
 if([...params.keys()].some(k=>!['tenant','kind','id','q','before','clip'].includes(k))||[...params.keys()].some(k=>params.getAll(k).length!==1)||(!admin&&params.has('tenant')))return json({error:'Invalid query'},400);
 const slug=admin?(params.get('tenant')??user.tenantSlug):user.tenantSlug;
 if(!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug))return json({error:'Invalid tenant'},400);
 if(admin&&!await env.DB.prepare('SELECT 1 FROM tenants WHERE slug=?').bind(slug).first())return json({error:'Tenant not found'},404);
 const kind=(params.get('kind')??'call') as Kind,id=params.get('id'),q=params.get('q')??'',before=Number(params.get('before')??Math.floor(Date.now()/1000));
 if(!Object.prototype.hasOwnProperty.call(sources,kind)||id!==null&&!validId(id)||q.length>180||!Number.isSafeInteger(before)||before<0)return json({error:'Invalid filter'},400);
 const suffix=url.pathname.split('/glassbox')[1];
 if(!['','/workspace','/delivery','/tts-output'].includes(suffix))return json({error:'Not found'},404);
 try{
  if(suffix==='/tts-output'){
   const clip=params.get('clip');if(admin||kind!=='call'||!id||!clip)return json({error:'Not found'},404);
   const audio=await getTtsClip(env,slug,id,clip);if(!audio)return json({error:'Not found'},404);
   return new Response(audio.body,{headers:{...headers,'Content-Type':audio.mime,'Content-Disposition':'attachment; filename="mizan-tts.'+(audio.mime==='audio/wav'?'wav':'mp3')+'"'}});
  }
  if(suffix==='/delivery'){
   if(kind!=='task'||!id)return json({error:'Not found'},404);
   const row=await approvedOutput(env.DB,slug,id);
   return row?json({receipt_ref:row.state==='published'&&good(row.delivery_id)?row.delivery_id:null,artifact:{kind:'approved_local_text',content:redactPII(row.result)},availability:'approved_local_output'}):json({error:'Not found'},404);
  }
  const selected=id?await detail(env,slug,kind,id,admin):null;
  if(id&&!selected)return json({error:'Not found'},404);
  if(selected&&suffix==='')return json(selected);
  const result=await list(env.DB,slug,kind,before,q);
  return suffix==='/workspace'?page(admin,slug,kind,q,result.operations,result.truncated,selected,null):json({tenant_scope:slug,source_status:'available',...result});
 }catch{
  return suffix==='/workspace'?page(admin,slug,kind,q,[],false,null,'المصدر غير متاح الآن؛ لا يمكن استنتاج عدد السجلات.'):json({source_status:'unavailable',operations:null},503);
 }
}

