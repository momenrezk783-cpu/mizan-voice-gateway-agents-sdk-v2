/* Mizan Workspace: authenticated, role-specific presentation of the actual Analytics API.
   Also hosts the small shared UI runtime (theme, drawer, toast, confirm dialog). */
(function(){
'use strict';
const $=id=>document.getElementById(id);
const role=document.body.dataset.tourContext==='admin'?'admin':'client';
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined&&text!==null)n.textContent=String(text);return n;};
const finite=n=>typeof n==='number'&&Number.isFinite(n);
const number=new Intl.NumberFormat('ar-EG',{maximumFractionDigits:2});
const dateFormat=new Intl.DateTimeFormat('ar-EG',{dateStyle:'medium',timeStyle:'short'});
const date=v=>{const d=new Date(v);return v&&Number.isFinite(d.getTime())?dateFormat.format(d):'غير متاح';};
function format(value,unit){if(!finite(value))return '—';switch(unit){
case 'ratio':return number.format(value*100)+'%';
case 'EGP_piasters':return number.format(value/100)+' ج.م.';
case 'USD':return new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:6}).format(value);
case 'seconds':return value>=60?number.format(value/60)+' دقيقة':number.format(value)+' ث';
case 'ms':return number.format(value)+' ms';
default:return number.format(value);
}}
const labels={calls:'المكالمات',avg_duration:'متوسط مدة المكالمة',completion_rate:'نسبة المكالمات المكتملة',llm_errors:'أخطاء النموذج',first_audio_latency:'متوسط زمن أول صوت',messages:'الرسائل',conversations:'المحادثات',accepted_replies:'الردود المقبولة من المزود',customers:'العملاء المتواصلون',requests:'الطلبات',follow_ups:'طلبات قيد المتابعة',voice_committed:'الاستخدام الصوتي المحجوز',voice_remaining:'الصوت المتبقي',messages_used:'رسائل الباقة المستخدمة',messages_remaining:'الرسائل المتبقية',crm_exports:'عمليات CRM المؤكدة',leads:'عملاء محتملون مؤكدون',tickets:'تذاكر مؤكدة',bookings:'حجوزات مؤكدة',invoices:'فواتير مرسلة مؤكدة',active_subscriptions:'الاشتراكات النشطة',mrr:'الإيراد الشهري المتكرر (MRR)',arr:'الإيراد السنوي التقديري (ARR)',revenue:'صافي التحصيل خلال الفترة',acquired_customers:'العملاء المدفوعون الجدد',retention:'الاحتفاظ بالعملاء',churn:'فقد العملاء',customer_growth:'نمو العملاء',observed_tokens:'التوكنات المرصودة',observed_model_cost:'تكلفة النماذج المرصودة',voice_metric_events:'أحداث قياس الصوت',cost_per_tenant:'تكلفة لكل منشأة متصلة',cost_per_call:'تكلفة لكل مكالمة',cost_per_minute:'تكلفة لكل دقيقة',margin:'هامش صافي التحصيل'};
const sourceLabels={calls:'سجل المكالمات',call_days:'اتجاه المكالمات',call_hours:'ساعات المكالمات',audio:'قياسات أول صوت',inbox:'صندوق الرسائل',crm_contacts:'جهات الاتصال',requests:'طلبات العملاء',entitlements:'الاشتراك والاستهلاك',bookings:'الحجوزات المؤكدة',billing_exports:'الفواتير المؤكدة',subscriptions:'الاشتراكات',live_receipts:'إيصالات الدفع',paid_cohort:'العملاء المدفوعون',cash_days:'التدفقات النقدية',plans:'الباقات',paymob_history:'سجل Paymob الفعلي',channels:'قنوات الرسائل',langfuse:'Langfuse',analytics_engine:'Cloudflare Analytics Engine',cost_ledger:'سجل التكاليف المسوّاة'};
const common=[['النشاط والأداء',['calls','completion_rate','avg_duration','first_audio_latency','llm_errors']]];
const groups=role==='admin'?[['الإيرادات والاشتراكات',['mrr','arr','revenue','active_subscriptions']],['نمو العملاء والاحتفاظ',['acquired_customers','customer_growth','retention','churn']],['النماذج والبنية التحتية',['observed_tokens','observed_model_cost','voice_metric_events','llm_errors']],['اقتصاديات التشغيل — الأيام المكتملة فقط',['cost_per_tenant','cost_per_call','cost_per_minute','margin']],['العمليات المؤكدة',['calls','completion_rate','avg_duration','first_audio_latency','bookings','crm_exports','leads','tickets','invoices']]]:[['تواصل العملاء',['calls','messages','conversations','customers']],['الطلبات والنتائج',['requests','follow_ups','bookings','leads','tickets','crm_exports','accepted_replies','invoices']],['أداء المساعد',['completion_rate','avg_duration','first_audio_latency','llm_errors']],['استهلاك دورة الاشتراك الحالية',['voice_committed','voice_remaining','messages_used','messages_remaining']]];
const unitFor={mrr:'EGP_piasters',arr:'EGP_piasters',revenue:'EGP_piasters',retention:'ratio',churn:'ratio',customer_growth:'ratio',completion_rate:'ratio',margin:'ratio',avg_duration:'seconds',first_audio_latency:'ms',voice_committed:'seconds',voice_remaining:'seconds',observed_model_cost:'USD',cost_per_tenant:'EGP_piasters',cost_per_call:'EGP_piasters',cost_per_minute:'EGP_piasters'};
const scopeNotes={mrr:'لقطة حالية للاشتراكات المتجددة تلقائيًا',arr:'تقدير سنوي مبني على MRR الحالي',active_subscriptions:'لقطة حالية للاشتراكات المدفوعة',voice_committed:'يشمل المحجوز والمستهلك في دورة الاشتراك الحالية',observed_model_cost:'تكلفة مرصودة للنموذج فقط؛ ليست إجمالي التكلفة',voice_metric_events:'عدد أحداث مقدّر؛ ليس عدد المكالمات',cost_per_tenant:'إجمالي تكلفة الأيام المكتملة ÷ المنشآت المتصلة',cost_per_call:'يشمل التكاليف المشتركة المسوّاة',cost_per_minute:'يتطلب اكتمال التكاليف ومدد المكالمات',margin:'صافي التحصيل ناقص التكاليف المسوّاة للأيام المكتملة',customers:'جهات الاتصال ذات آخر اتصال خلال الفترة',completion_rate:'من المكالمات المنتهية، لا يعني نجاح طلب تجاري'};

/* ---------------------------------------------------------------------------
   Theme
   ------------------------------------------------------------------------- */
const THEME_KEY='mizan-workspace-theme';
const readTheme=()=>{try{const value=localStorage.getItem(THEME_KEY);return value==='dark'||value==='light'?value:null;}catch{return null;}};
const systemPrefersDark=matchMedia('(prefers-color-scheme: dark)');
function applyTheme(theme){
  const dark=theme==='dark';
  document.body.dataset.workspaceTheme=dark?'dark':'light';
  document.documentElement.style.colorScheme=dark?'dark':'light';
  const control=$('workspace-theme');
  if(control){
    control.setAttribute('aria-pressed',String(dark));
    control.setAttribute('aria-label',dark?'التبديل إلى المظهر الفاتح':'التبديل إلى المظهر الداكن');
    control.setAttribute('title',dark?'مظهر فاتح':'مظهر داكن');
    control.textContent=dark?'☀':'☾';
  }
  const meta=document.querySelector('meta[name="theme-color"]');
  if(meta)meta.setAttribute('content',dark?'#0a1520':'#f4f6f9');
}
applyTheme(readTheme()||(systemPrefersDark.matches?'dark':'light'));
$('workspace-theme')?.addEventListener('click',()=>{
  const theme=document.body.dataset.workspaceTheme==='dark'?'light':'dark';
  applyTheme(theme);
  try{localStorage.setItem(THEME_KEY,theme);}catch{}
});
systemPrefersDark.addEventListener('change',event=>{if(!readTheme())applyTheme(event.matches?'dark':'light');});

/* ---------------------------------------------------------------------------
   Mobile navigation drawer
   ------------------------------------------------------------------------- */
const sidebar=document.querySelector('.sb'),toggle=$('client-menu')||$('workspace-menu'),overlay=$('workspace-overlay'),main=document.querySelector('.mn');
const mobile=matchMedia('(max-width:820px)');
const focusables=root=>[...root.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])')].filter(node=>node.getClientRects().length);
function menu(open,restoreFocus=false){
  if(!sidebar||!toggle||!overlay)return;
  const isOpen=Boolean(open&&mobile.matches);
  sidebar.classList.toggle('workspace-open',isOpen);
  toggle.setAttribute('aria-expanded',String(isOpen));
  sidebar.querySelector('.nvs')?.classList.toggle('open',isOpen);
  overlay.hidden=!isOpen;
  sidebar.inert=mobile.matches&&!isOpen;
  if(main)main.inert=isOpen;
  if(isOpen){const first=focusables(sidebar)[0];first?.focus();}
  else if(restoreFocus)toggle.focus();
}
toggle?.addEventListener('click',()=>menu(!sidebar.classList.contains('workspace-open')));
overlay?.addEventListener('click',()=>menu(false,true));
sidebar?.addEventListener('click',event=>{if(event.target.closest('a')&&mobile.matches)menu(false);});
mobile.addEventListener('change',()=>menu(false));
document.addEventListener('keydown',event=>{
  if(!sidebar?.classList.contains('workspace-open'))return;
  if(event.key==='Escape'){event.preventDefault();menu(false,true);return;}
  if(event.key!=='Tab')return;
  const items=focusables(sidebar);
  if(!items.length)return;
  const first=items[0],last=items.at(-1);
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
});
menu(false);

/* ---------------------------------------------------------------------------
   Shared UI runtime: toast + confirm dialog
   ------------------------------------------------------------------------- */
let toastRegion=null;
function toast(message,{tone='neutral',timeout=4200}={}){
  if(!toastRegion){
    toastRegion=el('div','ws-toast-region');
    toastRegion.setAttribute('role','status');
    toastRegion.setAttribute('aria-live','polite');
    document.body.append(toastRegion);
  }
  while(toastRegion.childElementCount>=3)toastRegion.firstElementChild.remove();
  const item=el('div','ws-toast',message);
  if(tone!=='neutral')item.dataset.tone=tone;
  toastRegion.append(item);
  const dismiss=()=>{
    clearTimeout(timer);
    if(!item.isConnected)return;
    item.dataset.leaving='true';
    setTimeout(()=>item.remove(),200);
  };
  const timer=setTimeout(dismiss,timeout);
  item.addEventListener('click',dismiss);
  return {dismiss};
}
let activeConfirm=null;
function confirmDialog(options={}){
  const opts=typeof options==='string'?{message:options}:options;
  if(activeConfirm){try{activeConfirm.dialog.close('cancel');}catch{}}
  const dialog=el('dialog','ws-dialog');
  const titleId='mizan-confirm-title';
  dialog.setAttribute('aria-labelledby',titleId);
  const form=el('form');
  form.method='dialog';
  const title=el('h2',null,opts.title||'تأكيد الإجراء');
  title.id=titleId;
  const message=el('p',null,opts.message||'');
  const actions=el('div','ws-dialog-actions');
  const cancel=el('button',null,opts.cancelLabel||'إلغاء');
  cancel.type='submit';cancel.value='cancel';cancel.className='ws-btn';cancel.dataset.variant='secondary';
  const proceed=el('button',null,opts.confirmLabel||'تأكيد');
  proceed.type='submit';proceed.value='confirm';proceed.className='ws-btn';
  if(opts.tone==='danger')proceed.dataset.variant='danger';else proceed.dataset.variant='primary';
  actions.append(cancel,proceed);
  form.append(title,message,actions);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise(resolve=>{
    const entry={dialog,resolve};
    activeConfirm=entry;
    dialog.addEventListener('close',()=>{
      dialog.remove();
      if(activeConfirm===entry)activeConfirm=null;
      resolve(dialog.returnValue==='confirm');
    },{once:true});
    dialog.showModal();
    proceed.focus();
  });
}
window.MizanUI={toast,confirm:confirmDialog};

/* ---------------------------------------------------------------------------
   Analytics
   ------------------------------------------------------------------------- */
function empty(container,message){container.replaceChildren(el('p','workspace-empty',message));}
function cards(data){const root=$('workspace-metrics');root.replaceChildren();for(const [title,keys] of groups){root.append(el('h2','workspace-section-title',title));const grid=el('div','workspace-analytics-grid');for(const key of keys){const raw=data?.metrics?.[key],valid=raw&&finite(raw.value)&&raw.status!=='unavailable';const card=el('div','workspace-metric');card.dataset.status=valid?(raw.status||'confirmed'):'unavailable';card.append(el('small',null,labels[key]),el('strong',null,format(valid?raw.value:null,raw?.unit||unitFor[key])));const note=valid?(raw.status==='estimated'?'تقديري':'مؤكد'):'غير متاح';card.append(el('small','workspace-unit',note+(scopeNotes[key]?' · '+scopeNotes[key]:'')));grid.append(card);}root.append(grid);}}
const svg=(tag,attrs={})=>{const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));return n;};
function chart(container,rows,unit,source,dayCount){
 if(!container)return;
 if(rows===null||!Array.isArray(rows)){empty(container,'البيانات غير متاحة.');return;}
 if(!rows.length){empty(container,'لا توجد سجلات في هذه الفترة.');return;}
 const records=rows.filter(r=>r&&typeof r.day==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(r.day)&&finite(r.value)).sort((a,b)=>a.day.localeCompare(b.day));
 if(!records.length){empty(container,'لا توجد قياسات صالحة للعرض.');return;}
 const data=[];const first=new Date(records[0].day+'T00:00:00Z'),last=new Date(records.at(-1).day+'T00:00:00Z');
 const span=Math.round((last-first)/86400000);const map=new Map(records.map(p=>[p.day,p.value]));
 if(Number.isInteger(span)&&span>=0&&span<=dayCount+1){for(let i=0;i<=span;i++){const day=new Date(first.getTime()+i*86400000).toISOString().slice(0,10);data.push({day,value:map.get(day)??0});}}else data.push(...records.slice(0,100));
 container.replaceChildren();const graphic=svg('svg',{viewBox:'0 0 680 240',role:'img','aria-label':unit==='EGP_piasters'?'صافي التحصيل اليومي':'المكالمات اليومية',dir:'ltr'});
 const min=Math.min(0,...data.map(r=>r.value)),rawMax=Math.max(0,...data.map(r=>r.value)),max=rawMax===min?rawMax+1:rawMax;const scale=max-min;
 const left=84,right=666,top=15,bottom=195;
 const X=i=>left+(data.length===1?(right-left)/2:(right-left)*i/(data.length-1));
 const Y=v=>bottom-(v-min)*(bottom-top)/scale;const zero=Y(0);
 for(let i=0;i<=4;i++){const val=max-(scale*i/4),y=top+(bottom-top)*i/4;graphic.append(svg('line',{x1:left,x2:right,y1:y,y2:y,class:'ws-chart-grid'}));const t=svg('text',{x:left-6,y:y+4,'text-anchor':'end',class:'ws-chart-label'});t.textContent=number.format(unit==='EGP_piasters'?val/100:val);graphic.append(t);}
 graphic.append(svg('line',{x1:left,x2:right,y1:zero,y2:zero,class:'ws-chart-zero'}));
 const pts=data.map((p,i)=>X(i)+','+Y(p.value)).join(' ');
 if(data.length>1){graphic.append(svg('polygon',{points:X(0)+','+zero+' '+pts+' '+X(data.length-1)+','+zero,class:'ws-chart-area'}));graphic.append(svg('polyline',{points:pts,class:'ws-chart-line'}));}else graphic.append(svg('circle',{cx:X(0),cy:Y(data[0].value),r:4,fill:'var(--ws-accent)'}));
 for(const i of new Set([0,Math.floor((data.length-1)/2),data.length-1])){const t=svg('text',{x:X(i),y:220,'text-anchor':i===0?'start':i===data.length-1?'end':'middle',class:'ws-chart-label'});t.textContent=data[i].day.slice(5);graphic.append(t);}
 container.append(graphic);
 const details=el('details');details.append(el('summary',null,'عرض البيانات اليومية'));const table=el('table'),head=el('thead'),hr=el('tr');hr.append(el('th',null,'التاريخ UTC'),el('th',null,'القيمة'));head.append(hr);const body=el('tbody');for(const p of data){const tr=el('tr');tr.append(el('td',null,p.day),el('td',null,format(p.value,unit)));body.append(tr);}table.append(head,body);details.append(table);container.append(details);
}
function bars(container,rows,hours=false){if(!container)return;if(!Array.isArray(rows)){empty(container,'البيانات غير متاحة.');return;}const valid=rows.filter(r=>r&&typeof r.category==='string'&&finite(r.value)&&r.value>=0);if(!valid.length){empty(container,'لا توجد سجلات في هذه الفترة.');return;}container.replaceChildren();const max=Math.max(1,...valid.map(r=>r.value));const names={crm:'CRM',desk:'Desk',bookings:'Bookings',billing:'Billing',unknown:'غير محدد'};for(const row of valid){const wrap=el('div','workspace-breakdown-row'),h=el('div');h.append(el('span',null,hours?row.category+':00 UTC':names[row.category]||row.category),el('strong',null,number.format(row.value)));const track=el('div','workspace-track'),fill=el('span');fill.style.width=row.value/max*100+'%';track.append(fill);wrap.append(h,track);container.append(wrap);}}
function sources(data){const box=$('workspace-sources');box.replaceChildren();const entries=Object.entries(data?.sources||{});if(!entries.length){box.append(el('p','workspace-empty','حالة المصادر غير متاحة.'));return;}for(const [key,value] of entries){const item=el('div','workspace-source-item'),dot=el('i','workspace-state-dot');dot.dataset.available=String(value?.available===true);item.append(dot,el('strong',null,sourceLabels[key]||key),el('small',null,value?.available===true?'متاح':'غير متاح'),el('small',null,'آخر سجل: '+date(value?.latest_at)));box.append(item);}}
let period='7d',generation=0,controller;
function render(data,status){cards(data);chart($('workspace-trend'),data?.series?.calls,'count',data?.sources?.call_days,parseInt(period));bars($('workspace-breakdown'),data?.breakdowns?.calls_by_hour_utc,true);
 if(role==='admin'){chart($('workspace-revenue'),data?.series?.revenue,'EGP_piasters',data?.sources?.cash_days,parseInt(period));bars($('workspace-plans'),data?.breakdowns?.active_by_plan);bars($('workspace-models'),data?.breakdowns?.model_generations);bars($('workspace-channels'),data?.breakdowns?.channel_states);}
 sources(data);$('workspace-analytics-status').textContent=status;}
async function request(path,signal){const r=await fetch(path,{credentials:'same-origin',cache:'no-store',signal});if(r.status===401){location.replace('/login');throw Error('unauthorized');}if(!r.ok){const e=Error('HTTP '+r.status);e.status=r.status;throw e;}return r.json();}
async function loadAnalytics(){const run=++generation;controller?.abort();controller=new AbortController();const signal=controller.signal;const status=$('workspace-analytics-status');if(status)status.textContent='جاري تحميل التحليلات…';$('workspace-analytics')?.setAttribute('aria-busy','true');for(const id of ['workspace-metrics','workspace-trend','workspace-breakdown','workspace-sources','workspace-revenue','workspace-plans','workspace-models','workspace-channels'])$(id)?.replaceChildren();
 try{const data=await request('/api/'+role+'/analytics?period='+period,signal);if(run!==generation)return;if(data?.period!==period||!data.metrics||typeof data.metrics!=='object'||Array.isArray(data.metrics))throw Error('Invalid analytics contract');render(data,'آخر تحديث: '+date(data.generated_at)+' · الفترة المختارة تنتهي الآن؛ المقاييس الحالية موضحة على بطاقاتها.');}
 catch(e){if(run!==generation||signal.aborted)return;if(role==='client'&&period==='7d'&&[404,405,501,503].includes(e.status)){try{const s=await request('/api/client/assistant-status',signal);if(run!==generation)return;const rows=Array.isArray(s.daily_calls)?s.daily_calls.filter(r=>typeof r.day==='string'&&finite(r.count)&&r.count>=0):null;if(rows){const now=new Date(),map=new Map(rows.map(r=>[r.day,r.count]));const calls=Array.from({length:7},(_,i)=>{const day=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()-6+i)).toISOString().slice(0,10);return{day,value:map.get(day)??0};});render({metrics:{calls:{value:calls.reduce((n,p)=>n+p.value,0),unit:'count',status:'confirmed'}},series:{calls},sources:{calls:{available:true,latest_at:null}}},'عرض جزئي: آخر ٧ أيام تقويمية UTC من سجل المكالمات الحالي. باقي التحليلات غير متاحة.');return;}}catch{}}
 render(null,e.status===403?'لا تملك صلاحية الاطلاع على هذه التحليلات.':'تعذر تحميل التحليلات؛ حاول التحديث.');}
 finally{if(run===generation)$('workspace-analytics')?.setAttribute('aria-busy','false');}}
$('workspace-refresh')?.addEventListener('click',loadAnalytics);
document.querySelectorAll('[data-analytics-period]').forEach(b=>b.addEventListener('click',()=>{if(!['7d','30d','90d'].includes(b.dataset.analyticsPeriod))return;period=b.dataset.analyticsPeriod;document.querySelectorAll('[data-analytics-period]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));loadAnalytics();}));
window.MizanWorkspace={loadAnalytics,closeMenu:()=>menu(false)};
}());
