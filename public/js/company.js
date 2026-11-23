'use strict';
const el=id=>document.getElementById(id);
const roles={orchestrator:'تنسيق المهام',spec:'المواصفات',quality:'مراجعة الجودة',reception:'الاستقبال',growth:'النمو والمبيعات',content:'المحتوى',billing:'تقرير الاستخدام'};
const states={queued:'في الانتظار',running:'قيد التنفيذ',review:'محتاج مراجعة',approved:'تم الاعتماد',rejected:'مرفوض',failed:'تعذّر التنفيذ',publishing:'جارٍ النشر',published:'تم النشر',check_delivery:'راجع التسليم في فيسبوك'};
let settings={},manuals=[],generation=0;
for(const [key,name] of Object.entries(roles))el('role').add(new Option(name,key));
async function api(url,body){
 const response=await fetch(url,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 const data=await response.json();
 if(!response.ok)throw Error(response.status===401?'سجّل دخولك بحساب الإدارة':data.error||'تعذر تنفيذ الطلب');
 return data;
}
function endpoint(slug,action=''){return '/api/admin/tenants/'+encodeURIComponent(slug)+'/company'+(action?'/'+action:'');}
function render(tasks){
 el('page').textContent=settings.page_name?'الصفحة المتصلة: '+settings.page_name:'مفيش صفحة متصلة';
 el('disconnect').hidden=!settings.page_id;
 el('schedule').textContent=settings.scheduled?'إيقاف المهام الدورية':'تفعيل المهام الدورية بتوقيت القاهرة';
 el('jobs').replaceChildren();
 if(!tasks.length)el('jobs').textContent='لسه مفيش مهام للمنشأة دي.';
 for(const task of tasks){
  const article=document.createElement('article'),title=document.createElement('h3'),brief=document.createElement('p'),result=document.createElement('pre');
  title.textContent=roles[task.role]+' · '+states[task.state];brief.textContent=task.brief;result.textContent=task.result||'';
  article.append(title,brief,result);
  const add=(label,action)=>{const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=()=>mutate(action,{id:task.id,page_id:settings.page_id});article.append(b);};
  if(task.state==='review'){add('اعتماد النسخة','approve');add('رفض','reject');}
  if(task.state==='approved'&&task.role==='content'&&settings.page_id)add('نشر على '+settings.page_name,'publish');
  el('jobs').append(article);
 }
}
async function load(){
 const slug=el('tenant').value,rev=++generation;
 el('workspace').disabled=true;el('manualbody').value='';el('manuals').textContent='';manuals=[];el('jobs').replaceChildren();el('token').value='';el('pageid').value='';el('page').textContent='';el('brief').value='';settings={};
 if(!slug){el('status').textContent='اختار منشأة.';return;}
 try{const data=await api(endpoint(slug));if(rev!==generation)return;el('tick').hidden=!data.preview;settings=data.settings||{};manuals=data.manuals||[];el('manuals').textContent=manuals.map(m=>m.name+' · v'+m.revision).join('، ')||'مفيش مراجع معتمدة لسه.';render(data.tasks);el('workspace').disabled=false;el('status').textContent='تم تحديث الحالة';}
 catch(e){if(rev===generation)el('status').textContent=e.message;}
}
async function mutate(action,body){
 if(el('workspace').disabled)return;
 const slug=el('tenant').value;
 el('workspace').disabled=true;el('tenant').disabled=true;el('status').textContent='جارٍ التنفيذ…';
 try{await api(endpoint(slug,action),body);await load();}
 catch(e){el('status').textContent=e.message;el('workspace').disabled=false;}
 finally{el('tenant').disabled=false;el('token').value='';}
}
el('tenant').onchange=load;el('refresh').onclick=load;
el('create').onsubmit=e=>{e.preventDefault();mutate('create',{role:el('role').value,brief:el('brief').value});};
el('connect').onsubmit=e=>{e.preventDefault();mutate('connect',{page_id:el('pageid').value,token:el('token').value});};
el('disconnect').onclick=()=>mutate('disconnect',{});
el('schedule').onclick=()=>mutate('schedule',{enabled:!settings.scheduled});
api('/api/admin/tenants').then(({tenants})=>{for(const t of tenants)el('tenant').add(new Option(t.name,t.slug));}).catch(e=>el('status').textContent=e.message);

el('manual').onsubmit=e=>{e.preventDefault();const name=el('manualname').value;mutate('manual',{name,body:el('manualbody').value,revision:manuals.find(m=>m.name===name)?.revision||0});};

el('tick').onclick=()=>mutate('tick',{});
