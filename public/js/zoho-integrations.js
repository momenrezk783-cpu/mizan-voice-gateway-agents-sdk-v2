(function () {
  'use strict';
  const root = document.getElementById('zoho-integrations');
  if (!root) return;
  // Static markup only. All provider/config/history values use DOM text/value.
  root.innerHTML = `
    <div class="card">
      <h3>ربط Zoho</h3>
      <p class="sub">اختار الخدمة وبيانات حساب منشأتك. احفظ الربط، وبعدها افحص تجديد صلاحية OAuth. تصدير العملاء والتذاكر يتم بطلب منك.</p>
      <form id="zoho-config-form" autocomplete="off">
        <div class="fld"><label class="l" for="zoho-service">الخدمة</label><select id="zoho-service"><option value="crm">Zoho CRM</option><option value="desk">Zoho Desk</option><option value="bookings">Zoho Bookings</option></select></div>
        <div class="fld"><label class="l" for="zoho-region">منطقة حساب Zoho</label><select id="zoho-region"><option value="us">US</option><option value="eu">EU</option><option value="in">IN</option><option value="au">AU</option><option value="jp">JP</option><option value="ca">CA</option><option value="uk" data-crm-only>UK</option><option value="sa" data-crm-only>SA</option><option value="cn" data-crm-only>CN</option></select></div>
        <div data-zoho-service="crm">
          <div class="fld"><label class="l" for="zoho-module">نوع السجلات</label><select id="zoho-module"><option>Leads</option><option>Contacts</option></select></div>
          <div class="fld"><label class="l" for="zoho-external-field">اسم API لحقل الربط الفريد في CRM</label><input id="zoho-external-field" dir="ltr" maxlength="80" placeholder="Mizan_Reference"><p class="sub">أنشئ حقل External ID فريدًا في Zoho بنفس الاسم لمنع السجلات المكررة.</p></div>
        </div>
        <div data-zoho-service="desk">
          <div class="fld"><label class="l" for="zoho-org">رقم المؤسسة في Desk</label><input id="zoho-org" dir="ltr" inputmode="numeric"></div>
          <div class="fld"><label class="l" for="zoho-department">رقم قسم الدعم</label><input id="zoho-department" dir="ltr" inputmode="numeric"></div>
        </div>
        <div data-zoho-service="bookings">
          <div class="fld"><label class="l" for="zoho-booking-service">رقم خدمة الحجز</label><input id="zoho-booking-service" dir="ltr" inputmode="numeric"></div>
          <div class="fld"><label class="l" for="zoho-staff">رقم الموظف المسؤول عن المواعيد</label><input id="zoho-staff" dir="ltr" inputmode="numeric"></div>
          <p class="sub">حفظ Bookings يختاره كتقويم المنشأة بدل تكامل التقويم الحالي، وفصل الربط يرجّع التقويم السابق لو ما غيرتوش يدويًا. المواعيد تُنشأ من مسار الحجز في المكالمة بعد تأكيد بيانات الطلب.</p>
        </div>
        <details><summary>بيانات OAuth — أول ربط أو استبدال الصلاحيات</summary>
          <p class="sub">سيب الحقول الثلاثة فاضية للاحتفاظ بالبيانات المحفوظة. البيانات السرية لا تظهر بعد الحفظ.</p>
          <div class="fld"><label class="l" for="zoho-client-id">Client ID</label><input id="zoho-client-id" type="password" autocomplete="new-password" dir="ltr" maxlength="4096"></div>
          <div class="fld"><label class="l" for="zoho-client-secret">Client Secret</label><input id="zoho-client-secret" type="password" autocomplete="new-password" dir="ltr" maxlength="4096"></div>
          <div class="fld"><label class="l" for="zoho-refresh-token">Refresh Token</label><input id="zoho-refresh-token" type="password" autocomplete="new-password" dir="ltr" maxlength="4096"></div>
        </details>
        <p><label><input id="zoho-share" type="checkbox" required> أوافق على استخدام هذا الحساب لاستكمال طلبات العملاء ومشاركة بيانات التواصل المؤكدة معه.</label></p>
        <button class="btn" type="button" id="zoho-authorize" data-zoho-service="crm">ربط Zoho</button>
        <button class="btn o" type="submit">حفظ الربط</button>
        <button class="btn o" type="button" id="zoho-verify">فحص OAuth</button>
        <button class="btn o" type="button" id="zoho-disconnect">فصل الربط</button>
      </form>
      <p id="zoho-status" role="status" aria-live="polite"></p>
    </div>
    <div class="card" style="margin-top:20px">
      <h3>تصدير طلب أو مراجعة نتيجة</h3>
      <p class="sub">من رقم المكالمة، نرسل بيانات نموذج التواصل وملخص الطلب للخدمة المختارة. لا نرسل تسجيلًا أو نص الحوار. سياسات Zoho المفعلة بحسابك قد تعمل عند إنشاء السجل.</p>
      <div class="fld"><label class="l" for="zoho-session">رقم المكالمة</label><input id="zoho-session" dir="ltr" maxlength="128"></div>
      <p><label><input id="zoho-export-confirm" type="checkbox"> أؤكد تصدير بيانات هذا الطلب للخدمة المختارة.</label></p>
      <button class="btn" type="button" id="zoho-export">تصدير إلى CRM أو Desk</button>
      <details><summary>مراجعة تصدير معلّق</summary><p class="sub">لو النتيجة معلّقة، راجع Zoho أولًا. أدخل رقم السجل الموجود للتحقق منه وربطه بالمكالمة دون إنشاء نسخة جديدة.</p><div class="fld"><label class="l" for="zoho-external-id">رقم السجل أو التذكرة في Zoho</label><input id="zoho-external-id" dir="ltr" inputmode="numeric"></div><button type="button" class="btn o" id="zoho-reconcile">تحقق من السجل</button></details>
      <p id="zoho-export-status" role="status" aria-live="polite"></p>
      <button type="button" class="btn o" id="zoho-history-refresh">تحديث سجل التصدير</button>
      <div id="zoho-history"></div>
    </div>
    <div class="card" style="margin-top:20px"><h3>المواعيد المتاحة في Zoho Bookings</h3><div class="fld"><label class="l" for="zoho-date">التاريخ</label><input id="zoho-date" type="date"></div><button type="button" class="btn o" id="zoho-availability">اعرض المواعيد</button><p id="zoho-slots" role="status"></p></div>`;
  const $ = id => document.getElementById('zoho-' + id);
  const secrets = ['client-id','client-secret','refresh-token'];
  let busy = false, generation = 0;
  function clearSecrets() { secrets.forEach(id => $(id).value = ''); }
  const messages = {zoho_oauth_region_unavailable:'الربط التلقائي للمنطقة دي لسه محتاج تفعيل على الخادم.',zoho_oauth_app_unavailable:'الربط التلقائي لسه محتاج تهيئة تطبيق Zoho على الخادم.',zoho_oauth_region_mismatch:'منطقة حساب Zoho مختلفة عن المنطقة المهيأة للربط التلقائي.',zoho_oauth_already_connected:'الحساب مربوط بالفعل. تقدر تفحص OAuth.',zoho_not_connected:'الخدمة مش مربوطة.',zoho_auth_rejected:'Zoho رفض صلاحية الاتصال. راجع الربط.',zoho_token_rejected:'تعذر تجديد الصلاحية. راجع بيانات OAuth.',zoho_rate_limited:'وصلت لحد طلبات Zoho. حاول لاحقًا.',zoho_export_connection_changed:'الربط اتغير بعد التصدير. راجع السجل في حساب Zoho السابق.',zoho_remote_record_scope_mismatch:'السجل مش مطابق لمرجع المكالمة.',zoho_unavailable_check_configuration_and_migration:'تعذر فتح التكامل. راجع تهيئة الخدمة وترقية قاعدة البيانات.'};
  async function api(path, method = 'GET', body) {
    const response = await fetch('/api/client/' + path, {method,credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json'},...(method === 'GET' ? {} : {body:JSON.stringify(body ?? {})})});
    const data = await response.json();
    if (!response.ok) throw new Error(messages[data.error] || 'العملية ما اكتملتش. راجع الإعدادات والصلاحيات وحاول تاني.');
    return data;
  }
  async function action(target, run) {
    if (busy) return;
    busy = true;
    root.querySelectorAll('button,select,input').forEach(el => el.disabled = true);
    target.textContent = 'جاري التنفيذ...';
    try { await run(); } catch (error) { target.textContent = error.message; }
    finally {busy = false;root.querySelectorAll('button,select,input').forEach(el => el.disabled = false);}
  }
  async function load() {
    const product = $('service').value, current = ++generation;
    clearSecrets();$('share').checked = false;
    $('export-confirm').checked = false;$('export-status').textContent = '';
    $('region').querySelectorAll('[data-crm-only]').forEach(el => el.hidden = el.disabled = product !== 'crm');
    root.querySelectorAll('[data-zoho-service]').forEach(el => el.hidden = el.dataset.zohoService !== product);
    // Clear previous service values before any asynchronous request completes.
    for (const id of ['external-field','org','department','booking-service','staff']) $(id).value = '';
    $('region').value = 'us';$('module').value = 'Leads';$('status').textContent = 'جاري تحميل الربط...';
    try {
      const data = await api('integrations/zoho/' + product);
      if (current !== generation) return;
      const c = data.integration, cfg = c?.config || {};
      $('region').value = c?.region || 'us';$('module').value = cfg.module || 'Leads';
      for (const [id,key] of [['external-field','external_id_field'],['org','org_id'],['department','department_id'],['booking-service','service_id'],['staff','staff_id']]) $(id).value = cfg[key] || '';
      $('status').textContent = c?.enabled ? 'بيانات الربط محفوظة. استخدم فحص OAuth ثم اختبر العملية.' : 'الخدمة غير مفعلة.';
    } catch(error) { if (current === generation) $('status').textContent = error.message; }
    await history();
  }
  async function history() {
    try {
      const data = await api('integrations/zoho/exports'), container = $('history');container.replaceChildren();
      for (const item of data.results || []) {
        const p = document.createElement('p');
        p.textContent = `${item.service} · ${item.session_id} · ${item.status === 'confirmed' ? 'مؤكد' : 'معلّق للمراجعة'}${item.external_id ? ' · ' + item.external_id : ''}`;
        container.append(p);
      }
      if (!container.childNodes.length) container.textContent = 'مفيش عمليات تصدير مسجلة.';
    } catch { $('history').textContent = 'تعذر تحميل سجل التصدير.'; }
  }
  $('service').addEventListener('change', load);
  $('session').addEventListener('input',()=>{$('export-confirm').checked=false;$('export-status').textContent='';});
  $('authorize').addEventListener('click', () => action($('status'), async () => {
    if (!$('share').checked) throw new Error('أكد موافقتك على مشاركة بيانات الطلبات.');
    const result = await api('integrations/zoho/crm/oauth/start', 'POST', {
      region: $('region').value, share_contact: true,
      config: { module: $('module').value, external_id_field: $('external-field').value.trim() },
    });
    window.location.assign(result.authorization_url);
  }));
  $('config-form').addEventListener('submit', event => {event.preventDefault();action($('status'),async()=>{
    if (!$('share').checked) throw new Error('أكد موافقتك على مشاركة بيانات الطلبات.');
    const product = $('service').value;
    const config = product === 'crm' ? {module:$('module').value,external_id_field:$('external-field').value.trim()} : product === 'desk' ? {org_id:$('org').value.trim(),department_id:$('department').value.trim()} : {service_id:$('booking-service').value.trim(),staff_id:$('staff').value.trim()};
    const body = {region:$('region').value,config,share_contact:true};
    const supplied = secrets.filter(id => $(id).value.trim()).length;
    if (supplied && supplied !== secrets.length) throw new Error('اكتب بيانات OAuth الثلاثة مع بعض علشان تقدر تستبدل الصلاحية.');
    if (supplied) body.credentials = {client_id:$('client-id').value.trim(),client_secret:$('client-secret').value.trim(),refresh_token:$('refresh-token').value.trim()};
    try {await api('integrations/zoho/' + product,'PUT',body);$('status').textContent = 'تم حفظ الربط. الخطوة الجاية فحص OAuth واختبار العملية.';} finally {clearSecrets();}
  });});
  $('verify').addEventListener('click',()=>action($('status'),async()=>{await api('integrations/zoho/'+$('service').value+'/verify','POST');$('status').textContent='تجديد صلاحية OAuth نجح. إعدادات المنتج وصلاحيات تنفيذ الطلبات محتاجة اختبار منفصل.';}));
  $('disconnect').addEventListener('click',()=>{if(window.confirm('تفصل الربط المحلي؟ العمليات السابقة هتفضل محفوظة، وسجلات Zoho مش هتتمسح.'))action($('status'),async()=>{await api('integrations/zoho/'+$('service').value,'DELETE');clearSecrets();$('share').checked=false;$('status').textContent='تم فصل الربط المحلي. تقدر تلغي التفويض بالكامل من حساب Zoho.';});});
  async function exportOrReconcile(reconcile) {
    const product=$('service').value, session=$('session').value.trim();
    if (!['crm','desk'].includes(product) || !/^[\w-]{1,128}$/.test(session))throw new Error('اختار CRM أو Desk واكتب رقم مكالمة صحيح.');
    if (!$('export-confirm').checked)throw new Error('أكد تصدير بيانات الطلب أولًا.');
    const data=await api(`sessions/${encodeURIComponent(session)}/zoho/${product}${reconcile?'/reconcile':''}`,'POST',{confirm:true,...(reconcile?{external_id:$('external-id').value.trim()}:{})});
    $('export-status').textContent=data.status==='confirmed'?'التصدير مؤكد. رقم السجل: '+data.external_id:'النتيجة معلّقة للمراجعة. راجع Zoho قبل أي محاولة جديدة.';
    await history();
  }
  $('export').addEventListener('click',()=>action($('export-status'),()=>exportOrReconcile(false)));
  $('reconcile').addEventListener('click',()=>action($('export-status'),()=>exportOrReconcile(true)));
  $('history-refresh').addEventListener('click',history);
  $('availability').addEventListener('click',()=>action($('slots'),async()=>{const data=await api('integrations/zoho/bookings/availability?date='+encodeURIComponent($('date').value));$('slots').textContent=`المنطقة الزمنية: ${data.time_zone} · ${data.slots.length?data.slots.join('، '):'مفيش مواعيد متاحة'}`;}));
  window.MizanZoho = {load};
}());
