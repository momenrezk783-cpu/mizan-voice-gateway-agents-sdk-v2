/* Client-side presentation only; the server authorizes and scopes all data. */
(function(){
 'use strict';
 const $=id=>document.getElementById(id);
 const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n;};
 const fmt=new Intl.NumberFormat('ar-EG',{maximumFractionDigits:1});
 const periods=['7d','30d','90d'];
 const defs=[
  ['calls','المكالمات','count'],['messages','الرسائل','count'],['customers','العملاء','count'],['verified_outcomes','الطلبات المؤكدة','count'],
  ['completion_rate','نسبة اكتمال المكالمات','percent'],['avg_duration_seconds','متوسط مدة المكالمة','seconds'],['first_audio_p95_ms','زمن أول صوت P95','ms'],['followups','متابعات العملاء','count']
 ];
 const finite=x=>typeof x==='number'&&Number.isFinite(x);
 const metric=(raw,unit)=>{
   const v=typeof raw==='object'&&raw!==null?raw.value:raw;
   if(!finite(v))return '—';
   return fmt.format(v)+(unit==='percent'?'%':unit==='ms'?' مللي ثانية':unit==='seconds'?' ثانية':'');
 };
 function applyTheme(value){document.body.dataset.workspaceTheme=value;$('workspace-theme').setAttribute('aria-pressed',String(value==='dark'));$('workspace-theme').textContent=value==='dark'?'☀':'☾';}
 const systemDark=()=>window.matchMedia('(prefers-color-scheme: dark)').matches;
 let stored;try{stored=localStorage.getItem('mizan-workspace-theme');}catch{}
 applyTheme(stored==='dark'||stored==='light'?stored:systemDark()?'dark':'light');
 $('workspace-theme').addEventListener('click',()=>{const theme=document.body.dataset.workspaceTheme==='dark'?'light':'dark';applyTheme(theme);try{localStorage.setItem('mizan-workspace-theme',theme);}catch{}});
 const panel=document.querySelector('.client-sidebar'),toggle=$('workspace-menu'),overlay=$('workspace-overlay');
 function menu(open){
  panel.classList.toggle('workspace-open',open);toggle.setAttribute('aria-expanded',String(open));overlay.hidden=!open;
  if(window.innerWidth<=820)panel.inert=!open;else panel.inert=false;
  if(open)panel.querySelector('a')?.focus(); 
 }
 toggle.addEventListener('click',()=>menu(!panel.classList.contains('workspace-open')));
 overlay.addEventListener('click',()=>{menu(false);toggle.focus();});
 panel.addEventListener('click',e=>{if(e.target.closest('a')&&window.innerWidth<=820)menu(false);});
 window.addEventListener('resize',()=>{if(window.innerWidth>820)menu(false);else panel.inert=!panel.classList.contains('workspace-open');});
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&panel.classList.contains('workspace-open')){menu(false);toggle.focus();}});
 menu(false);
 let period='7d', generation=0, controller;
 const svgNode=(name,attrs={})=>{const n=document.createElementNS('http://www.w3.org/2000/svg',name);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));return n;};
 function lineChart(container,raw){
  container.replaceChildren();
  if(!Array.isArray(raw)||!raw.length||!raw.some(p=>finite(p?.value)&&p.value>=0)){
   container.append(el('p','workspace-empty','لا توجد قياسات متاحة للفترة المحددة.'));return;
  }
  const data=raw.slice(0,100).filter(p=>p&&typeof p.date==='string');
  if(!data.length||!data.some(p=>finite(p.value)&&p.value>=0)){container.append(el('p','workspace-empty','لا توجد قياسات متاحة.'));return;}
  const svg=svgNode('svg',{viewBox:'0 0 600 215',role:'img','aria-label':'تطور عدد المكالمات'});
  const max=Math.max(1,...data.map(p=>finite(p.value)&&p.value>=0?p.value:0));
  for(let i=0;i<=4;i++){
   const y=14+i*40;svg.append(svgNode('line',{x1:48,y1:y,x2:585,y2:y,class:'ws-chart-grid'}));
   const label=svgNode('text',{x:42,y:y+4,'text-anchor':'end',class:'ws-chart-label'});label.textContent=fmt.format(max*(4-i)/4);svg.append(label);
  }
  const x=i=>48+(data.length===1?268:537*i/(data.length-1)), y=v=>174-160*v/max;
  let group=[];
  function flush(){if(!group.length)return;
   if(group.length>1){const points=group.map(p=>p.join(',')).join(' ');svg.append(svgNode('polygon',{points:group[0][0]+',174 '+points+' '+group.at(-1)[0]+',174',class:'ws-chart-area'}));svg.append(svgNode('polyline',{points,class:'ws-chart-line'}));}
   else svg.append(svgNode('circle',{cx:group[0][0],cy:group[0][1],r:4,fill:'var(--ws-accent)'}));group=[];
  }
  data.forEach((p,i)=>{if(finite(p.value)&&p.value>=0)group.push([x(i),y(p.value)]);else flush();});flush();
  const picks=new Set([0,Math.floor((data.length-1)/2),data.length-1]);for(const i of picks){const t=svgNode('text',{x:x(i),y:198,'text-anchor':i===0?'start':i===data.length-1?'end':'middle',class:'ws-chart-label'});t.textContent=data[i].date.slice(5,10);svg.append(t);}
  container.append(svg);
  const details=el('details');details.append(el('summary',null,'جدول البيانات'));const table=el('table');const tbody=el('tbody');for(const p of data){const tr=el('tr');tr.append(el('td',null,p.date),el('td',null,metric(p.value,'count')));tbody.append(tr);}table.append(tbody);details.append(table);container.append(details);
 }
 const breakdownLabels={completed:'مكتملة',abandoned:'غير مكتملة',active:'جارية',failed:'فشل',pending:'قيد المتابعة'};
 function breakdown(container,items){container.replaceChildren();
  const rows=Array.isArray(items)?items.filter(r=>r&&finite(r.value)&&r.value>=0&&typeof r.label==='string'):[];const total=rows.reduce((n,r)=>n+r.value,0);
  if(!rows.length||!total){container.append(el('p','workspace-empty',rows.length?'لا توجد نتائج في الفترة.':'البيانات غير متاحة.'));return;}
  for(const row of rows){const wrap=el('div','workspace-breakdown-row'),head=el('div');head.append(el('span',null,breakdownLabels[row.label]||row.label),el('strong',null,fmt.format(row.value)));const track=el('div','workspace-track'),fill=el('span');fill.style.width=(row.value/total*100)+'%';track.append(fill);wrap.append(head,track);container.append(wrap);}
 }
 function render(data,status){const root=$('workspace-analytics');const grid=$('workspace-metrics');grid.replaceChildren();
  for(const [key,label,unit] of defs){const raw=data?.metrics?.[key],card=el('div','workspace-metric');card.append(el('small',null,label),el('strong',null,metric(raw,unit)));const note=raw&&typeof raw==='object'&&raw.status==='estimated'?'تقديري':raw&&typeof raw==='object'&&raw.status==='unavailable'?'غير متاح':null;if(note)card.append(el('small',null,note));grid.append(card);}
  lineChart($('workspace-trend'),data?.series?.calls);
  breakdown($('workspace-breakdown'),data?.breakdowns?.call_outcomes);
  $('workspace-analytics-status').textContent=status;
  const sources=$('workspace-sources');sources.replaceChildren();
  if(data?.sources&&typeof data.sources==='object'){
   const labels={d1:'سجل ميزان',langfuse:'Langfuse',zoho:'Zoho',paymob:'Paymob',cloudflare:'Cloudflare'};
   const states={available:'متاح',confirmed:'مؤكد',estimated:'تقديري',unavailable:'غير متاح',partial:'جزئي'};
   for(const [key,value] of Object.entries(data.sources)){if(!(key in labels))continue;const state=typeof value==='string'?value:value?.status;sources.append(el('span','workspace-source',labels[key]+': '+(states[state]||'غير محدد')+' · '));}
  }
 }
 async function request(path,signal){const r=await fetch(path,{credentials:'same-origin',cache:'no-store',signal});if(r.status===401){window.location.replace('/login');throw Error('unauthorized');}if(!r.ok){const e=Error('HTTP '+r.status);e.status=r.status;throw e;}return r.json();}
 async function loadAnalytics(){
  const current=++generation;controller?.abort();controller=new AbortController();const signal=controller.signal;
  $('workspace-analytics-status').textContent='جاري تحميل التحليلات…';$('workspace-metrics').replaceChildren();$('workspace-trend').replaceChildren();$('workspace-breakdown').replaceChildren();$('workspace-sources').replaceChildren();
  try{
   const data=await request('/api/client/analytics?period='+period,signal);
   if(current!==generation)return;
   if(!data||typeof data.metrics!=='object'||data.metrics===null||data.period!==period)throw Error('analytics contract mismatch');
   render(data,'الفترة المحددة: '+({'7d':'٧ أيام','30d':'٣٠ يومًا','90d':'٩٠ يومًا'}[period])+(data.generated_at?' · آخر تحديث: '+String(data.generated_at).slice(0,25):''));
  }catch(e){
   if(current!==generation||signal.aborted)return;
   // Only the existing seven-day series can be used as a period-scoped fallback.
   if(period==='7d'&&[404,405,501,503].includes(e.status)){
    try{
     const status=await request('/api/client/assistant-status',signal);if(current!==generation)return;
     const rows=Array.isArray(status.daily_calls)?status.daily_calls.filter(r=>typeof r.day==='string'&&finite(r.count)&&r.count>=0):null;
     if(rows){const now=new Date(),map=new Map(rows.map(r=>[r.day,r.count]));const calls=Array.from({length:7},(_,i)=>{const date=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()-6+i)).toISOString().slice(0,10);return{date,value:map.get(date)??0};});render({metrics:{calls:calls.reduce((n,p)=>n+p.value,0)},series:{calls},sources:{d1:'available'}},'عرض جزئي من سجل المكالمات الحالي (UTC). باقي المؤشرات تنتظر Analytics API.');return;}
    }catch{if(current!==generation||signal.aborted)return;}
   }
   render(null,'التحليلات غير متاحة للفترة المحددة. جرّب التحديث أو راجع حالة الربط.');
  }
 }
 $('workspace-refresh').addEventListener('click',loadAnalytics);
 document.querySelectorAll('[data-analytics-period]').forEach(button=>button.addEventListener('click',()=>{if(!periods.includes(button.dataset.analyticsPeriod))return;period=button.dataset.analyticsPeriod;document.querySelectorAll('[data-analytics-period]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));loadAnalytics();}));
 window.MizanWorkspace={loadAnalytics};
}());
