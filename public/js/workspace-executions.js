/* Mizan Workspace executions: two explicit, linked slots inside the activity page.
     #workspace-executions  mizan.workspace.v1      (backend status is the source of truth)
     #glassbox-executions   glassbox.execution.v1   (sanitized execution evidence only)
   Artifacts (mizan.artifact-reference v1) are rendered for the opened execution in
   sandboxed iframes. This file never renders model reasoning, prompts, tool arguments,
   credentials or transcripts: only fields the APIs actually return.
   It does not use the legacy Glass Box Operation list. */
(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const wsSlot = $('workspace-executions');
  const gbSlot = $('glassbox-executions');
  if (!wsSlot && !gbSlot) return;

  const DATE = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' });
  const TIME = new Intl.DateTimeFormat('ar-EG', { timeStyle: 'short' });
  const NUMBER = new Intl.NumberFormat('ar-EG');
  const WORKSPACE_ID = /^[a-z_]{2,20}:[A-Za-z0-9_.:-]{1,160}$/u;
  const ARTIFACT_ID = /^art1_[a-f0-9]{64}$/u;
  const GLASSBOX_ID = /^[A-Za-z0-9_:-]{1,180}$/;
  const WORKSPACE_KINDS = ['message', 'task', 'request', 'booking', 'owner_action'];
  const GLASSBOX_KINDS = ['all', 'tool', 'task', 'queue', 'subagent'];

  const WORKSPACE_KIND_LABELS = {
    message: 'رسالة', task: 'مهمة', request: 'طلب', booking: 'حجز', owner_action: 'إجراء المالك'
  };
  const WORKSPACE_STATUS_LABELS = {
    queued: 'قيد الانتظار', running: 'جارٍ التنفيذ', awaiting_approval: 'بانتظار الموافقة',
    awaiting_delivery: 'بانتظار التسليم', succeeded: 'ناجح', failed: 'فشل', cancelled: 'ملغي',
    uncertain: 'غير مؤكد', blocked: 'متوقف', closed: 'مغلق'
  };
  const WORKSPACE_STATUS_TONES = {
    queued: 'neutral', running: 'info', awaiting_approval: 'warn', awaiting_delivery: 'warn',
    succeeded: 'ok', failed: 'danger', cancelled: 'neutral', uncertain: 'warn', blocked: 'danger',
    closed: 'neutral'
  };
  const NEXT_ACTION_LABELS = {
    none: 'لا إجراء مطلوب', review: 'مراجعة واعتماد أو رفض', reconcile: 'تحقق من النتيجة قبل الإعادة', follow_up: 'متابعة'
  };
  const NATIVE_STATE_LABELS = {
    queued: 'قيد الانتظار', running: 'جارٍ التنفيذ', review: 'جاهزة للمراجعة', approved: 'معتمدة محليًا',
    publishing: 'جارٍ النشر', published: 'نُشرت', check_delivery: 'التسليم غير مؤكد', blocked: 'متوقفة',
    rejected: 'مرفوضة', failed: 'فشلت'
  };
  const WORKSPACE_STATUS_NOTES = {
    queued: 'التنفيذ مسجل وينتظر بدء المنفذ.',
    running: 'المنفذ يعمل على التنفيذ الآن.',
    awaiting_approval: 'النتيجة جاهزة وتنتظر قرارًا بشريًا بالاعتماد أو الرفض. لا يتم التسليم قبل هذا القرار. تُراجع المهام من صفحة تشغيل الفريق بحساب الإدارة.',
    awaiting_delivery: 'تمت الموافقة محليًا، لكن لا يوجد دليل بعد على التسليم الخارجي.',
    succeeded: 'نجح التنفيذ مع إيصال موثق. الإيصال يثبت قبول المزوّد أو التسجيل، ولا يعني بالضرورة أن العميل استلم النتيجة.',
    failed: 'فشل التنفيذ ولم تُسجَّل نتيجة مؤكدة.',
    cancelled: 'أُلغي التنفيذ أو رُفض قبل الاكتمال.',
    uncertain: 'النتيجة غير مؤكدة وتحتاج تحققًا من المزوّد قبل أي إعادة.',
    blocked: 'التنفيذ متوقف لحين إصلاح إعداد أو إدخال مطلوب.',
    closed: 'أُغلق التنفيذ محليًا؛ لا دليل على تسليم خارجي.'
  };
  const RECEIPT_KIND_LABELS = {
    provider_receipt: 'إيصال مزود', delivery_receipt: 'إيصال تسليم', calendar_confirmation: 'تأكيد تقويم',
    crm_export: 'تصدير CRM', desk_export: 'تصدير Desk'
  };
  const INTERACTION_LABELS = { call: 'مكالمة', message_thread: 'محادثة رسائل' };
  const EVENTS_STATUS_LABELS = {
    available: 'متاح', truncated: 'معروض جزئيًا (محدود)', not_retained: 'غير محفوظ', unavailable: 'غير متاح'
  };
  const ACTOR_LABELS = { system: 'النظام', member: 'عضو' };

  const GLASSBOX_KIND_LABELS = { tool: 'أداة', task: 'مهمة', queue: 'طابور', subagent: 'وكيل فرعي' };
  const GLASSBOX_STATUS_LABELS = {
    pending: 'قيد الانتظار', running: 'جارٍ', awaiting_approval: 'بانتظار الموافقة',
    awaiting_delivery: 'بانتظار التسليم', succeeded: 'نجح', failed: 'فشل', blocked: 'متوقف',
    cancelled: 'ملغي', unknown: 'غير معروف'
  };
  const GLASSBOX_STATUS_TONES = {
    pending: 'neutral', running: 'info', awaiting_approval: 'warn', awaiting_delivery: 'warn',
    succeeded: 'ok', failed: 'danger', blocked: 'danger', cancelled: 'neutral', unknown: 'warn'
  };
  const GLASSBOX_STATUS_SEMANTICS = {
    pending: 'تم القبول ولم يبدأ بعد؛ ينتظر عاملًا أو مزودًا أو نافذة موافقة.',
    running: 'تم حجزه أو هو قيد التنفيذ؛ لا نتيجة نهائية مؤكدة.',
    awaiting_approval: 'نتيجة محلية تحتاج قرار المالك.',
    awaiting_delivery: 'معتمد محليًا ولم يُسلَّم خارجيًا بعد.',
    succeeded: 'اكتملت خطوة التنفيذ، ومع الإيصال حيث ينطبق. لا يعني وصول النتيجة للعميل.',
    failed: 'فشل التنفيذ أو تعذر مطابقة إيصال.',
    blocked: 'لا يمكن البدء لغياب منفّذ أو إعداد مطلوب.',
    cancelled: 'رُفض أو أُلغي قبل الاكتمال.',
    unknown: 'الحالة المحفوظة ناقصة أو متعارضة أو غير قابلة للتحقق.'
  };
  const RECOVERY_LABELS = {
    retryable: 'يمكن إعادة المحاولة', terminal: 'نهائي؛ لا إعادة بدون قرار جديد',
    manual_review: 'مراجعة يدوية قبل الإعادة', not_applicable: 'لا ينطبق', unknown: 'غير معروف'
  };
  const RECOVERY_TONES = {
    retryable: 'info', terminal: 'neutral', manual_review: 'warn', not_applicable: 'neutral', unknown: 'warn'
  };
  const EVIDENCE_LABELS = { complete: 'مكتمل', partial: 'جزئي', unavailable: 'غير متاح' };
  const SOURCE_STATE_LABELS = { available: 'متاح', partial: 'جزئي', unavailable: 'غير متاح', not_authorized: 'غير مصرح' };
  const SOURCE_STATE_TONES = { available: 'ok', partial: 'warn', unavailable: 'danger' };
  const RECEIPT_STATE_LABELS = {
    confirmed: 'مؤكد', accepted: 'مقبول من المزود', unverified: 'غير متحقق', none: 'لا يوجد', unavailable: 'غير متاح'
  };

  const ARTIFACT_KIND_LABELS = {
    report: 'تقرير', document: 'مستند', receipt: 'إيصال', transcript: 'نص مكالمة', audio: 'صوت', other: 'ملف'
  };
  const ARTIFACT_SOURCE_LABELS = { tasks: 'المهام', messages: 'الرسائل' };
  const DELIVERY_STATE_LABELS = {
    accepted: 'قبل مزود البريد الرسالة', rejected: 'رفض المزود الرسالة',
    not_configured: 'البريد غير مهيأ', rate_limited: 'تجاوز الحد المؤقت؛ أعد المحاولة لاحقًا'
  };

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  function dateSeconds(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'غير متاح';
    const parsed = new Date(value * 1000);
    return Number.isFinite(parsed.getTime()) ? DATE.format(parsed) : 'غير متاح';
  }

  function dateIso(value) {
    if (typeof value !== 'string' || !value) return 'غير متاح';
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? DATE.format(parsed) : 'غير متاح';
  }

  function epochOf(value) {
    if (typeof value !== 'string') return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
  }

  function nowLabel() {
    return TIME.format(new Date());
  }

  function badge(text, tone, withDot = true) {
    const node = element('span', 'ws-badge', text);
    node.dataset.tone = tone || 'neutral';
    if (!withDot) node.dataset.dot = 'false';
    return node;
  }

  function mono(text, extra = '') {
    const node = element('bdi', ('ws-mono ws-bidi ' + extra).trim(), text);
    return node;
  }

  function icon(name) {
    const paths = {
      message: ['M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l2-4a8.5 8.5 0 1 1 15-4.5z'],
      task: ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'],
      request: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h5'],
      booking: ['M8 2v4M16 2v4', 'M3 9h18', 'M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M9 15l2 2 4-4'],
      owner_action: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 'M9 12l2 2 4-4'],
      tool: ['M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-3-3z'],
      queue: ['M4 6h16', 'M4 12h16', 'M4 18h10'],
      subagent: ['M12 8a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M4 22c0-4.4 3.6-7 8-7s8 2.6 8 7', 'M17 3l3 3-3 3'],
      default: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 8v5', 'M12 16h.01']
    };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths[name] || paths.default) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  function section(title, hint) {
    const wrap = element('section', 'ws-op-section');
    const heading = element('h4', null, title);
    if (hint) heading.append(element('small', null, hint));
    wrap.append(heading);
    return wrap;
  }

  function kvGrid(entries) {
    const grid = element('dl', 'ws-kv-grid');
    for (const [term, value] of entries) {
      if (value === undefined) continue;
      const row = element('div');
      row.append(element('dt', null, term));
      const dd = element('dd');
      if (value instanceof Node) dd.append(value);
      else dd.textContent = String(value);
      row.append(dd);
      grid.append(row);
    }
    return grid;
  }

  function alertBox(message, tone = 'danger', retry) {
    const box = element('div', 'ws-alert', message);
    box.dataset.tone = tone;
    box.setAttribute('role', tone === 'danger' ? 'alert' : 'status');
    if (retry) {
      const actions = element('div', 'ws-alert-actions');
      const button = element('button', 'ws-btn', 'إعادة المحاولة');
      button.type = 'button';
      button.dataset.variant = 'secondary';
      button.dataset.size = 'sm';
      button.addEventListener('click', retry);
      actions.append(button);
      box.append(actions);
    }
    return box;
  }

  function skeleton() {
    const stack = element('div', 'ws-skeleton-stack');
    for (const size of ['lg', 'md', null, 'md']) {
      const line = element('span', 'ws-skeleton ws-skeleton-line');
      if (size) line.dataset.size = size;
      stack.append(line);
    }
    stack.setAttribute('aria-hidden', 'true');
    return stack;
  }

  function emptyState(title, text) {
    const box = element('div', 'ws-empty');
    box.append(element('strong', null, title), element('p', null, text));
    return box;
  }

  async function request(path, signal) {
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
    if (response.status === 401) {
      location.replace('/login');
      throw Object.assign(Error('unauthorized'), { code: 401 });
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(Error('HTTP ' + response.status), { code: response.status, data });
    return data;
  }

  async function requestText(path, signal) {
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
    if (response.status === 401) {
      location.replace('/login');
      throw Object.assign(Error('unauthorized'), { code: 401 });
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) throw Object.assign(Error('HTTP ' + response.status), { code: response.status, text });
    return text;
  }

  function failureMessage(error, subject) {
    if (error.code === 403) return 'لا تملك صلاحية عرض ' + subject + ' لهذا الحساب.';
    if (error.code === 404) return subject + ' غير متاح أو لا يخص منشأتك.';
    if (error.code === 400) return 'طلب غير صالح. راجع المعرّف أو الفلتر.';
    if (error.code === 503) return 'المصدر غير متاح الآن؛ لا يمكن استنتاج أي نتيجة من غيابه.';
    if (error.code === 401) return 'انتهت الجلسة؛ سجّل الدخول مرة أخرى.';
    return 'تعذر تحميل ' + subject + '. راجع الاتصال وحاول مرة أخرى.';
  }

  /* ------------------------------------------------------------------ */
  /* Workspace executions slot (mizan.workspace.v1)                     */
  /* ------------------------------------------------------------------ */
  const ws = {
    kind: '', before: null, nextBefore: null, items: [], sources: null, sourceStatus: null,
    loading: false, generation: 0, controller: null, exhausted: false, hasLoaded: false
  };
  const wsList = $('workspace-executions-list');
  const wsMore = $('workspace-executions-more');
  const wsKinds = $('workspace-executions-kinds');

  function wsStatus(text) {
    const node = $('workspace-executions-status');
    if (node) node.textContent = text;
  }

  function wsAlert(node) {
    const box = $('workspace-executions-alert');
    if (box) box.replaceChildren(...(node ? [node] : []));
  }

  function sourceChips(container, entries, labels) {
    if (!container) return;
    container.replaceChildren();
    const list = Object.entries(entries || {});
    if (!list.length) return;
    for (const [key, value] of list) {
      container.append(badge(
        (labels[key] || key) + ': ' + (SOURCE_STATE_LABELS[value] || String(value)),
        SOURCE_STATE_TONES[value] || 'neutral', false
      ));
    }
  }

  async function loadWorkspace(reset = true) {
    if (!wsList) return;
    if (reset) {
      ws.before = null;
      ws.nextBefore = null;
      ws.items = [];
      ws.exhausted = false;
      wsList.replaceChildren();
    }
    ws.controller?.abort();
    const controller = new AbortController();
    ws.controller = controller;
    const run = ++ws.generation;
    ws.loading = true;
    wsAlert(null);
    const refresh = $('workspace-executions-refresh');
    if (refresh) refresh.disabled = true;
    if (wsMore) { wsMore.disabled = true; wsMore.hidden = true; }
    wsList.setAttribute('aria-busy', 'true');
    wsStatus(reset ? 'جاري تحميل تنفيذات مساحة العمل…' : 'جاري تحميل تنفيذات أقدم…');
    if (reset) wsList.append(skeleton());

    const params = new URLSearchParams({ limit: '25' });
    if (ws.kind) params.set('kind', ws.kind);
    if (!reset && ws.before) params.set('before', ws.before);

    try {
      const data = await request('/api/client/workspace/executions?' + params, controller.signal);
      if (run !== ws.generation) return;
      const executions = Array.isArray(data?.executions) ? data.executions : null;
      ws.sourceStatus = data?.source_status || null;
      ws.sources = data?.sources || null;
      sourceChips($('workspace-executions-sources'), data?.sources, WORKSPACE_KIND_LABELS);
      if (executions === null || data?.source_status === 'unavailable') {
        if (reset) wsList.replaceChildren();
        wsStatus('تعذر تحميل تنفيذات مساحة العمل.');
        wsAlert(alertBox('مصدر التنفيذات غير متاح الآن. لا يمكن استنتاج عدد التنفيذات أو حالتها من صفحة فارغة.', 'danger', () => loadWorkspace(reset)));
        if (wsMore) wsMore.hidden = true;
        return;
      }
      const known = new Set(ws.items.map(item => item.id));
      const fresh = executions.filter(item => {
        if (!item || typeof item.id !== 'string' || known.has(item.id)) return false;
        known.add(item.id);
        return true;
      });
      if (reset) wsList.replaceChildren();
      ws.items.push(...fresh);
      for (const execution of fresh) wsList.append(workspaceCard(execution));
      ws.nextBefore = typeof data?.next_before === 'string' && data.next_before ? data.next_before : null;
      ws.before = ws.nextBefore;
      ws.hasLoaded = true;

      if (!ws.items.length) {
        wsList.append(emptyState(
          ws.kind ? 'لا توجد تنفيذات من هذا النوع' : 'لا توجد تنفيذات محفوظة',
          'السجل يعرض ما حُفظ فعلًا فقط. قد تكون مصادر أخرى غير متاحة دون أن تكون فارغة.'
        ));
      }
      const notices = [];
      if (!reset && fresh.length === 0 && executions.length) {
        ws.exhausted = true;
        notices.push('لم تُرجع الصفحة تنفيذات جديدة. استخدم معرّف التنفيذ للوصول المباشر.');
      }
      if (data?.source_status === 'partial') {
        const missing = Object.entries(data?.sources || {}).filter(([, value]) => value === 'unavailable').map(([kind]) => WORKSPACE_KIND_LABELS[kind] || kind);
        notices.push('بعض المصادر غير متاحة الآن (' + missing.join('، ') + ')؛ القائمة قد تكون ناقصة، وليست فارغة.');
      }
      const pendingApprovals = ws.items.filter(item => item.status === 'awaiting_approval').length;
      if (pendingApprovals) {
        notices.push('من بين التنفيذات المعروضة ' + NUMBER.format(pendingApprovals) + ' بانتظار الموافقة البشرية. تُعتمد أو تُرفض المهام من صفحة تشغيل الفريق بحساب الإدارة، ولا يتم التسليم قبل ذلك.');
      }
      wsAlert(notices.length ? alertBox(notices.join(' '), 'warn') : null);
      if (wsMore) {
        wsMore.hidden = !ws.nextBefore || ws.exhausted;
        wsMore.disabled = false;
      }
      wsStatus(
        'التنفيذات المعروضة: ' + NUMBER.format(ws.items.length) +
        (ws.kind ? ' · النوع: ' + (WORKSPACE_KIND_LABELS[ws.kind] || ws.kind) : '') +
        (ws.nextBefore && !ws.exhausted ? ' · توجد تنفيذات أقدم' : ' · وصلت لأقدم تنفيذ متاح') +
        (pendingApprovals ? ' · بانتظار الموافقة: ' + NUMBER.format(pendingApprovals) : '') +
        ' · آخر تحديث ' + nowLabel()
      );
    } catch (error) {
      if (run !== ws.generation || controller.signal.aborted) return;
      if (reset) wsList.replaceChildren();
      wsAlert(alertBox(failureMessage(error, 'تنفيذات مساحة العمل'), 'danger', () => loadWorkspace(reset)));
      wsStatus('تعذر تحميل تنفيذات مساحة العمل.');
      if (!reset && ws.items.length && wsMore) { wsMore.hidden = false; wsMore.disabled = false; }
    } finally {
      if (run === ws.generation) {
        ws.loading = false;
        wsList.setAttribute('aria-busy', 'false');
        if (refresh) refresh.disabled = false;
      }
    }
  }

  function workspaceCard(execution) {
    const card = element('details', 'ws-op');
    card.dataset.state = String(execution.status || '');
    card.dataset.executionId = execution.id;

    const summary = document.createElement('summary');
    const category = element('span', 'ws-op-cat');
    category.append(icon(execution.kind));
    const title = element('span', 'ws-op-title');
    title.append(
      element('strong', null, WORKSPACE_KIND_LABELS[execution.kind] || execution.kind || 'تنفيذ'),
      element('small', null, execution.id || 'معرّف غير متاح')
    );
    const side = element('span', 'ws-op-side');
    side.append(badge(
      WORKSPACE_STATUS_LABELS[execution.status] || String(execution.status || 'غير محدد'),
      WORKSPACE_STATUS_TONES[execution.status] || 'neutral'
    ));
    if (typeof execution.updated_at === 'number') {
      const time = element('span', 'ws-meta');
      time.append(element('time', null, dateSeconds(execution.updated_at)));
      side.append(time);
    }
    summary.append(category, title, side);

    const body = element('div', 'ws-op-body');
    body.dataset.loaded = 'false';
    card.append(summary, body);
    card.addEventListener('toggle', () => {
      if (card.open && body.dataset.loaded === 'false' && body.dataset.loading !== 'true') {
        loadWorkspaceDetail(execution, body);
      }
    });
    return card;
  }

  async function loadWorkspaceDetail(execution, body) {
    body.dataset.loading = 'true';
    body.replaceChildren(skeleton());
    try {
      const data = await request('/api/client/workspace/executions/' + encodeURIComponent(execution.id));
      if (!data?.execution) throw Object.assign(Error('missing'), { code: 404 });
      body.replaceChildren(...await renderWorkspaceDetail(data));
      body.dataset.loaded = 'true';
    } catch (error) {
      if (error.code === 401) return;
      body.replaceChildren(alertBox(failureMessage(error, 'تفاصيل التنفيذ'), 'danger', () => loadWorkspaceDetail(execution, body)));
      body.dataset.loaded = 'false';
    } finally {
      body.dataset.loading = 'false';
    }
  }

  async function renderWorkspaceDetail(data) {
    const execution = data.execution;
    const parts = [];

    const header = element('div', 'ws-between');
    const heading = element('div');
    heading.append(element('strong', null, (WORKSPACE_KIND_LABELS[execution.kind] || execution.kind) + ' · ' + execution.id));
    const meta = element('p', 'ws-meta');
    meta.append(
      element('span', null, 'المنشأة: ' + String(data.tenant_scope || execution.tenant_scope || 'غير متاح')),
      element('span', null, 'آخر تحديث: ' + dateSeconds(execution.updated_at))
    );
    heading.append(meta);
    header.append(heading, badge(
      WORKSPACE_STATUS_LABELS[execution.status] || String(execution.status || 'غير محدد'),
      WORKSPACE_STATUS_TONES[execution.status] || 'neutral'
    ));
    parts.push(header);

    const semantics = section('ماذا تعني هذه الحالة؟', 'الحالة إسقاط موثق، وليست وعدًا بالتنفيذ');
    semantics.append(element('p', 'ws-small', String(WORKSPACE_STATUS_NOTES[execution.status] || execution.status_semantics || 'لا يوجد شرح مسجل لهذه الحالة.')));
    if (execution.status === 'awaiting_approval') {
      semantics.append(element('p', 'ws-meta', 'لا يمكن اعتماد المهمة من هذه الصفحة؛ تُعتمد أو تُرفض من صفحة تشغيل الفريق بحساب الإدارة.'));
    }
    parts.push(semantics);

    const interaction = execution.interaction
      ? (INTERACTION_LABELS[execution.interaction.kind] || execution.interaction.kind) + ' · ' + execution.interaction.id
      : 'لا يوجد تفاعل مرتبط';
    parts.push(kvGrid([
      ['الإجراء التالي', NEXT_ACTION_LABELS[execution.next_action] || String(execution.next_action || 'غير متاح')],
      ['مرتبط بعميل', execution.customer_linked === true ? 'نعم' : execution.customer_linked === false ? 'لا' : 'غير معروف'],
      ['التفاعل', interaction],
      ['أُنشئ', dateSeconds(execution.created_at)],
      ['آخر تحديث', dateSeconds(execution.updated_at)],
      ['التنفيذ الأب', execution.links?.parent_execution_id ? mono(execution.links.parent_execution_id) : 'غير مرتبط'],
      ['معرّف التتبع', execution.links?.trace_id ? mono(execution.links.trace_id) : 'غير مرتبط'],
      ['معرّفات المرفقات', Array.isArray(execution.links?.artifact_ids) && execution.links.artifact_ids.length
        ? element('span', 'ws-small', execution.links.artifact_ids.join('، ')) : 'لا يوجد']
    ]));

    const technical = element('details', 'ws-disclosure');
    technical.append(element('summary', null, 'تفاصيل تقنية'));
    const technicalBody = element('div', 'ws-disclosure-body');
    technicalBody.append(kvGrid([
      ['ID', mono(String(execution.id || 'غير متاح'))],
      ['الحالة الأصلية', mono(String(execution.native_status ?? 'غير متاح'))],
      ['مصدر الحالة', mono(String(execution.status_source || 'غير متاح'))],
      ['شرح الحالة من الخادم', String(execution.status_semantics || 'غير متاح')]
    ]));
    technical.append(technicalBody);
    parts.push(technical);

    const receipt = section('الإيصال الموثق', 'الإيصال يثبت ما أكده المصدر فقط');
    if (execution.receipt) {
      receipt.append(kvGrid([
        ['النوع', RECEIPT_KIND_LABELS[execution.receipt.kind] || execution.receipt.kind],
        ['المعرّف', mono(execution.receipt.id)],
        ['المصدر', String(execution.receipt.source || 'غير متاح')],
        ['متحقق', execution.receipt.verified === true ? 'نعم' : 'لا'],
        ['المعنى', String(execution.receipt.meaning || 'غير متاح')]
      ]));
    } else {
      receipt.append(element('p', 'ws-muted ws-small', 'لا يوجد إيصال موثق لهذا التنفيذ. لا يُستنتج النجاح أو التسليم بدون إيصال.'));
    }
    parts.push(receipt);

    const events = section('أحداث دورة حياة التنفيذ', 'السجل المحفوظ فقط');
    const eventsStatus = EVENTS_STATUS_LABELS[data.events_status] || String(data.events_status || 'غير متاح');
    events.append(element('p', 'ws-meta', 'حالة سجل الأحداث: ' + eventsStatus));
    if (Array.isArray(data.events) && data.events.length) {
      const timeline = element('ol', 'ws-timeline');
      for (const event of data.events) {
        const row = document.createElement('li');
        const status = String(event.type || '').replace(/^execution\./u, '');
        row.dataset.tone = WORKSPACE_STATUS_TONES[status] || 'info';
        row.append(element('strong', null, WORKSPACE_STATUS_LABELS[status] || String(event.type || 'حدث')));
        const nativeLabel = event.native_state
          ? (NATIVE_STATE_LABELS[event.native_state] || WORKSPACE_STATUS_LABELS[event.native_state] || String(event.native_state)) : null;
        row.append(element('small', null,
          [nativeLabel ? 'الحالة وقت الحدث: ' + nativeLabel : null,
            ACTOR_LABELS[event.actor_scope] || 'الجهة: غير معروفة',
            dateSeconds(event.occurred_at)].filter(Boolean).join(' · ')));
        timeline.append(row);
      }
      events.append(timeline);
    } else if (data.events_status === 'not_retained') {
      events.append(element('p', 'ws-muted ws-small', 'لا يوجد سجل أحداث محفوظ لهذا المصدر؛ غياب السجل لا يعني عدم حدوث شيء.'));
    } else if (data.events_status === 'unavailable') {
      events.append(element('p', 'ws-muted ws-small', 'سجل الأحداث غير متاح الآن.'));
    } else {
      events.append(element('p', 'ws-muted ws-small', 'لا توجد أحداث محفوظة.'));
    }
    parts.push(events);

    const linked = await linkedGlassboxSection(execution);
    parts.push(linked.section);

    parts.push(await artifactsSection(execution, linked.artifactIds));

    if (execution.extensions && Object.keys(execution.extensions).length) {
      const extras = element('details', 'ws-disclosure');
      extras.append(element('summary', null, 'بيانات إضافية (extensions)'));
      const body = element('div', 'ws-disclosure-body');
      body.append(element('pre', 'ws-code', JSON.stringify(execution.extensions, null, 2)));
      extras.append(body);
      parts.push(extras);
    }

    const footer = element('p', 'ws-meta');
    footer.append(
      element('span', null, 'العقد: ' + String(execution.contract || 'mizan.workspace.v1')),
      element('span', null, 'المعرّف: ' + String(execution.id || 'غير متاح'))
    );
    parts.push(footer);
    return parts;
  }

  /* ------------------------------------------------------------------ */
  /* Glass Box executions slot (glassbox.execution.v1)                  */
  /* ------------------------------------------------------------------ */
  const gb = {
    kind: 'all', id: '', before: null, events: [], truncated: false, sourceStatus: null,
    loading: false, generation: 0, controller: null, exhausted: false, hasLoaded: false
  };
  const gbList = $('glassbox-executions-list');
  const gbMore = $('glassbox-executions-more');
  const gbKinds = $('glassbox-executions-kinds');

  function gbStatus(text) {
    const node = $('glassbox-executions-status');
    if (node) node.textContent = text;
  }

  function gbAlert(node) {
    const box = $('glassbox-executions-alert');
    if (box) box.replaceChildren(...(node ? [node] : []));
  }

  async function loadGlassbox(reset = true) {
    if (!gbList) return;
    if (reset) {
      gb.before = null;
      gb.events = [];
      gb.truncated = false;
      gb.exhausted = false;
      gbList.replaceChildren();
    }
    gb.controller?.abort();
    const controller = new AbortController();
    gb.controller = controller;
    const run = ++gb.generation;
    gb.loading = true;
    gbAlert(null);
    const refresh = $('glassbox-executions-refresh');
    if (refresh) refresh.disabled = true;
    if (gbMore) { gbMore.disabled = true; gbMore.hidden = true; }
    gbList.setAttribute('aria-busy', 'true');
    gbStatus(reset ? 'جاري تحميل أدلة Glass Box…' : 'جاري تحميل أحداث أقدم…');
    if (reset) gbList.append(skeleton());

    const params = new URLSearchParams({ exec_kind: gb.kind });
    if (gb.id) params.set('id', gb.id);
    if (!reset && gb.before !== null) params.set('before', String(gb.before));

    try {
      const data = await request('/api/client/glassbox/executions?' + params, controller.signal);
      if (run !== gb.generation) return;
      const events = Array.isArray(data?.events) ? data.events : null;
      gb.sourceStatus = data?.source_status || null;
      sourceChips($('glassbox-executions-sources'), data?.source_status, GLASSBOX_KIND_LABELS);
      if (events === null) {
        if (reset) gbList.replaceChildren();
        gbStatus('تعذر تحميل أدلة Glass Box.');
        gbAlert(alertBox('مصدر الأدلة غير متاح الآن. لا يمكن استنتاج عدد الأحداث أو حالتها.', 'danger', () => loadGlassbox(reset)));
        return;
      }
      const known = new Set(gb.events.map(event => event.event_id));
      const fresh = events.filter(event => {
        if (!event || typeof event.event_id !== 'string' || known.has(event.event_id)) return false;
        known.add(event.event_id);
        return true;
      });
      if (reset) gbList.replaceChildren();
      gb.events.push(...fresh);
      for (const event of fresh) gbList.append(glassboxEventCard(event, { link: true }));
      gb.truncated = data?.truncated === true;
      gb.hasLoaded = true;

      const oldest = gb.events.reduce((value, event) => {
        const epoch = epochOf(event.occurred_at);
        return epoch !== null && (value === null || epoch < value) ? epoch : value;
      }, null);
      gb.before = oldest;

      if (!gb.events.length) {
        gbList.append(emptyState(
          gb.id ? 'لا توجد أحداث مطابقة' : 'لا توجد أدلة محفوظة',
          'يعرض هذا السجل أحداث التنفيذ المحفوظة فقط، وليس محتوى المحادثات أو تفكير النموذج.'
        ));
      }
      if (!reset && fresh.length === 0 && events.length) {
        gb.exhausted = true;
        gbAlert(alertBox('لم تُرجع الصفحة أحداثًا جديدة، غالبًا لأن عدة أحداث تتشارك نفس الثانية الزمنية. استخدم معرّف الحدث أو التتبع للمتابعة.', 'warn'));
      }
      if (gbMore) {
        gbMore.hidden = !gb.truncated || gb.exhausted || oldest === null;
        gbMore.disabled = false;
      }
      const sourceNote = Object.entries(data?.source_status || {})
        .filter(([, value]) => value !== 'available')
        .map(([kind, value]) => (GLASSBOX_KIND_LABELS[kind] || kind) + ': ' + (SOURCE_STATE_LABELS[value] || value));
      gbStatus(
        'الأحداث المعروضة: ' + NUMBER.format(gb.events.length) +
        (gb.id ? ' · المعرّف: ' + gb.id : '') +
        (sourceNote.length ? ' · مصادر: ' + sourceNote.join('، ') : '') +
        (gb.truncated && !gb.exhausted ? ' · توجد أحداث أقدم' : ' · وصلت لأقدم حدث متاح') +
        ' · آخر تحديث ' + nowLabel()
      );
    } catch (error) {
      if (run !== gb.generation || controller.signal.aborted) return;
      if (reset) gbList.replaceChildren();
      gbAlert(alertBox(failureMessage(error, 'أدلة Glass Box'), 'danger', () => loadGlassbox(reset)));
      gbStatus('تعذر تحميل أدلة Glass Box.');
      if (!reset && gb.events.length && gbMore) { gbMore.hidden = false; gbMore.disabled = false; }
    } finally {
      if (run === gb.generation) {
        gb.loading = false;
        gbList.setAttribute('aria-busy', 'false');
        if (refresh) refresh.disabled = false;
      }
    }
  }

  function glassboxEventCard(event, options = {}) {
    const card = element('details', 'ws-op');
    card.dataset.state = String(event.status || '');
    card.dataset.eventId = event.event_id;

    const summary = document.createElement('summary');
    const category = element('span', 'ws-op-cat');
    category.append(icon(event.kind));
    const title = element('span', 'ws-op-title');
    title.append(
      element('strong', null, String(event.operation || GLASSBOX_KIND_LABELS[event.kind] || 'حدث تنفيذ')),
      element('small', null, String(event.event_id || 'معرّف غير متاح'))
    );
    const side = element('span', 'ws-op-side');
    side.append(
      badge(GLASSBOX_KIND_LABELS[event.kind] || String(event.kind || 'غير محدد'), 'brand', false),
      badge(GLASSBOX_STATUS_LABELS[event.status] || String(event.status || 'غير محدد'), GLASSBOX_STATUS_TONES[event.status] || 'neutral')
    );
    const time = element('span', 'ws-meta');
    time.append(element('time', null, dateIso(event.occurred_at)));
    side.append(time);
    summary.append(category, title, side);

    const body = element('div', 'ws-op-body');

    const semantics = element('p', 'ws-small');
    semantics.textContent = GLASSBOX_STATUS_SEMANTICS[event.status] || 'لا يوجد شرح محفوظ لهذه الحالة.';
    body.append(semantics);

    const provider = event.provider
      ? event.provider.provider + ' · ' + (RECEIPT_STATE_LABELS[event.provider.state] || event.provider.state) +
        (event.provider.receipt_id ? ' · ' + event.provider.receipt_id : ' · بلا معرّف إيصال')
      : 'لا يوجد إيصال مزود';

    body.append(kvGrid([
      ['النتيجة (outcome_code)', mono(String(event.outcome_code || 'غير متاح'))],
      ['الاسترداد', (RECOVERY_LABELS[event.recovery] || String(event.recovery || 'غير متاح'))],
      ['جودة الأدلة', EVIDENCE_LABELS[event.evidence] || String(event.evidence || 'غير متاح')],
      ['المنتج', String(event.product || 'غير متاح')],
      ['المحاولة', typeof event.attempt === 'number' ? NUMBER.format(event.attempt) : 'غير متاح'],
      ['إيصال المزود', provider],
      ['معرّف التتبع', event.trace_id ? mono(event.trace_id) : 'غير متاح'],
      ['التنفيذ المرتبط', event.execution_id ? mono(event.execution_id) : 'غير مرتبط'],
      ['الحدث الأب', event.parent_event_id ? mono(event.parent_event_id) : 'غير متاح'],
      ['نطاق العميل', event.customer_scope ? mono(event.customer_scope) : 'غير متاح']
    ]));

    if (event.recovery && event.recovery !== 'not_applicable') {
      const recovery = element('p', 'ws-meta');
      recovery.append(badge(
        RECOVERY_LABELS[event.recovery] || String(event.recovery),
        RECOVERY_TONES[event.recovery] || 'neutral', false
      ));
      body.append(recovery);
    }

    if (Array.isArray(event.result_refs) && event.result_refs.length) {
      const refs = element('p', 'ws-meta');
      refs.append(element('span', null, 'مراجع النتيجة: '), mono(event.result_refs.join('، ')));
      body.append(refs);
    }
    if (Array.isArray(event.artifact_ids) && event.artifact_ids.length) {
      const artifacts = element('p', 'ws-meta');
      artifacts.append(element('span', null, 'معرّفات المرفقات: '), mono(event.artifact_ids.join('، ')));
      body.append(artifacts);
    }
    if (Array.isArray(event.redactions) && event.redactions.length) {
      body.append(element('p', 'ws-meta', 'حقول أُزيلت قبل العرض: ' + event.redactions.join('، ')));
    }

    if (options.link && event.execution_id && WORKSPACE_ID.test(event.execution_id)) {
      const actions = element('div', 'ws-cluster');
      const button = element('button', 'ws-btn', 'عرض التنفيذ في مساحة العمل');
      button.type = 'button';
      button.dataset.variant = 'secondary';
      button.dataset.size = 'sm';
      const target = element('div', 'ws-op-section');
      target.hidden = true;
      button.addEventListener('click', () => {
        if (target.hidden) {
          target.hidden = false;
          button.textContent = 'إخفاء التنفيذ';
          openExecutionInline(event.execution_id, target);
        } else {
          target.hidden = true;
          button.textContent = 'عرض التنفيذ في مساحة العمل';
        }
      });
      actions.append(button);
      body.append(actions, target);
    }

    card.append(summary, body);
    return card;
  }

  async function openExecutionInline(id, container) {
    container.replaceChildren(skeleton());
    try {
      const data = await request('/api/client/workspace/executions/' + encodeURIComponent(id));
      if (!data?.execution) throw Object.assign(Error('missing'), { code: 404 });
      const parts = await renderWorkspaceDetail(data);
      const wrap = section('تنفيذ مساحة العمل المرتبط', 'الربط: execution_id');
      wrap.classList.add('ws-op-section');
      wrap.append(...parts);
      container.replaceChildren(wrap);
    } catch (error) {
      if (error.code === 401) return;
      container.replaceChildren(alertBox(failureMessage(error, 'التنفيذ المرتبط'), 'danger', () => openExecutionInline(id, container)));
    }
  }

  async function linkedGlassboxSection(execution) {
    const wrap = section('أدلة Glass Box المرتبطة', 'الربط: event.execution_id = execution.id');
    const artifactIds = [];
    const params = new URLSearchParams({ exec_kind: 'all' });
    let mode = 'latest';
    if (execution.links?.trace_id && GLASSBOX_ID.test(execution.links.trace_id)) {
      params.set('id', execution.links.trace_id);
      mode = 'trace';
    }
    try {
      const data = await request('/api/client/glassbox/executions?' + params);
      const events = Array.isArray(data?.events) ? data.events.filter(event => event?.execution_id === execution.id) : null;
      const sourceNote = Object.entries(data?.source_status || {})
        .filter(([, value]) => value !== 'available')
        .map(([kind, value]) => (GLASSBOX_KIND_LABELS[kind] || kind) + ': ' + (SOURCE_STATE_LABELS[value] || value));
      if (sourceNote.length) wrap.append(element('p', 'ws-meta', 'حالة المصادر: ' + sourceNote.join('، ')));
      if (events === null) {
        wrap.append(element('p', 'ws-muted ws-small', 'أدلة Glass Box غير متاحة الآن.'));
      } else if (!events.length) {
        wrap.append(element('p', 'ws-muted ws-small', mode === 'trace'
          ? 'لا توجد أحداث مطابقة لهذا التنفيذ في مسار التتبع المحفوظ.'
          : 'لا توجد أحداث مطابقة في أحدث صفحة أدلة؛ قد تكون الأحداث أقدم من الصفحة.'));
      } else {
        const list = element('div', 'ws-op-list');
        for (const event of events) {
          for (const id of Array.isArray(event.artifact_ids) ? event.artifact_ids : []) {
            if (ARTIFACT_ID.test(id) && !artifactIds.includes(id)) artifactIds.push(id);
          }
          list.append(glassboxEventCard(event, { link: false }));
        }
        wrap.append(list);
        if (data?.truncated) wrap.append(element('p', 'ws-meta', 'قائمة الأدلة معروضة جزئيًا (محدودة).'));
      }
    } catch (error) {
      if (error.code === 401) return { section: wrap, artifactIds };
      wrap.append(element('p', 'ws-muted ws-small', failureMessage(error, 'أدلة Glass Box المرتبطة')));
    }
    return { section: wrap, artifactIds };
  }

  /* ------------------------------------------------------------------ */
  /* Artifacts (mizan.artifact-reference v1)                            */
  /* ------------------------------------------------------------------ */
  async function artifactsSection(execution, extraIds) {
    const wrap = section('المرفقات المرتبطة', 'mizan.artifact-reference v1');
    const ids = new Set((Array.isArray(execution.links?.artifact_ids) ? execution.links.artifact_ids : []).filter(id => ARTIFACT_ID.test(id)));
    for (const id of extraIds || []) if (ARTIFACT_ID.test(id)) ids.add(id);

    try {
      const data = await request('/api/client/artifacts?limit=50');
      if (Array.isArray(data?.artifacts)) {
        for (const artifact of data.artifacts) {
          if (artifact?.links?.execution_id === execution.id && ARTIFACT_ID.test(artifact.id)) ids.add(artifact.id);
        }
      }
      if (data?.truncated) wrap.append(element('p', 'ws-meta', 'قائمة المرفقات معروضة جزئيًا (أحدث صفحة)؛ قد توجد مرفقات أقدم.'));
      const sources = Object.entries(data?.sources || {});
      if (sources.length) {
        wrap.append(element('p', 'ws-meta', 'مصادر المرفقات: ' + sources.map(([key, value]) =>
          (ARTIFACT_SOURCE_LABELS[key] || key) + ': ' + (SOURCE_STATE_LABELS[value] || value)).join('، ')));
      }
    } catch (error) {
      if (error.code === 401) return wrap;
      wrap.append(element('p', 'ws-meta', error.code === 403
        ? 'قائمة المرفقات الكاملة غير مصرح بها لهذا الحساب؛ تُعرض المرفقات المرتبطة صراحة فقط.'
        : 'تعذر تحميل قائمة المرفقات؛ تُعرض المرفقات المرتبطة صراحة فقط.'));
    }

    if (!ids.size) {
      wrap.append(element('p', 'ws-muted ws-small', 'لا توجد مرفقات مرتبطة معروفة لهذا التنفيذ.'));
      return wrap;
    }
    for (const id of ids) wrap.append(artifactCard(id));
    return wrap;
  }

  function artifactCard(id) {
    const card = element('div', 'ws-artifact');
    card.dataset.artifactId = id;
    const head = element('div', 'ws-artifact-head');
    const title = element('strong', null, 'مرفق');
    const kindBadge = badge('جارٍ التحميل', 'neutral', false);
    head.append(title, kindBadge);
    const body = element('div', 'ws-artifact-body');
    body.append(skeleton());
    card.append(head, body);
    loadArtifact(id, card, title, kindBadge, body);
    return card;
  }

  async function loadArtifact(id, card, title, kindBadge, body) {
    try {
      const data = await request('/api/client/artifacts/' + id);
      const artifact = data?.artifact;
      if (!artifact) throw Object.assign(Error('invalid artifact'), { code: 500 });
      card.dataset.artifactId = artifact.id;
      title.textContent = String(artifact.title || 'مرفق');
      kindBadge.textContent = ARTIFACT_KIND_LABELS[artifact.kind] || String(artifact.kind || 'ملف');
      kindBadge.dataset.tone = 'brand';
      body.replaceChildren();

      body.append(kvGrid([
        ['الحالة', artifact.verification?.status === 'verified' ? 'متحقق (بصمة المحتوى)' : String(artifact.verification?.status || 'غير معروف')],
        ['النوع', String(artifact.mime || 'غير متاح')],
        ['الحجم', typeof artifact.size_bytes === 'number' ? NUMBER.format(artifact.size_bytes) + ' بايت' : 'غير متاح'],
        ['تاريخ الإنشاء', dateSeconds(artifact.created_at)],
        ['المصدر', String(artifact.source?.type || 'غير متاح') + ' · ' + String(artifact.source?.id || '')],
        ['التنفيذ المرتبط', artifact.links?.execution_id ? mono(artifact.links.execution_id) : 'غير مرتبط'],
        ['البصمة', mono(String(artifact.checksum?.value || 'غير متاح'))]
      ]));

      const frameWrap = element('div', 'ws-stack');
      frameWrap.dataset.gap = 'sm';
      const frame = document.createElement('iframe');
      frame.className = 'ws-artifact-frame';
      frame.setAttribute('sandbox', '');
      frame.setAttribute('title', 'بطاقة المرفق ' + String(artifact.title || artifact.id));
      frame.setAttribute('loading', 'lazy');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frameWrap.append(frame);
      body.append(frameWrap);

      const actions = element('div', 'ws-artifact-actions');
      if (artifact.retrieval?.available && artifact.retrieval?.href) {
        const link = element('a', 'ws-btn', 'تنزيل الملف');
        link.href = artifact.retrieval.href;
        link.dataset.variant = 'secondary';
        link.dataset.size = 'sm';
        link.setAttribute('rel', 'noopener');
        actions.append(link);
      } else {
        actions.append(element('span', 'ws-muted ws-small', 'التنزيل غير متاح'));
      }
      let previewNode = null;
      if (artifact.preview?.available && artifact.preview?.href) {
        const details = element('details', 'ws-disclosure');
        details.append(element('summary', null, 'معاينة آمنة (إطار معزول)'));
        const previewBody = element('div', 'ws-disclosure-body');
        let loaded = false;
        details.addEventListener('toggle', () => {
          if (!details.open || loaded) return;
          loaded = true;
          const preview = document.createElement('iframe');
          preview.className = 'ws-artifact-frame';
          preview.setAttribute('sandbox', '');
          preview.setAttribute('src', artifact.preview.href);
          preview.setAttribute('title', 'معاينة المرفق ' + String(artifact.id));
          preview.setAttribute('referrerpolicy', 'no-referrer');
          previewBody.append(preview, element('p', 'ws-meta', 'إن لم تكن المعاينة متاحة لهذا النوع فسيظهر ذلك داخل الإطار.'));
        });
        details.append(previewBody);
        previewNode = details;
      }
      body.append(actions);
      if (previewNode) body.append(previewNode);
      else body.append(element('p', 'ws-meta', 'المعاينة غير متاحة'));

      if (artifact.delivery?.email) body.append(deliveryForm(artifact));
      else body.append(element('p', 'ws-meta', 'تسليم البريد غير متاح لهذا المرفق.'));

      try {
        frame.srcdoc = await requestText('/api/client/artifacts/' + id + '/card');
      } catch (error) {
        if (error.code !== 401) frameWrap.replaceChildren(alertBox(failureMessage(error, 'بطاقة المرفق'), 'danger'));
      }
    } catch (error) {
      if (error.code === 401) return;
      kindBadge.textContent = error.code === 404 ? 'غير متاح' : error.code === 403 ? 'ممنوع' : 'خطأ';
      kindBadge.dataset.tone = 'danger';
      body.replaceChildren(alertBox(failureMessage(error, 'المرفق'), 'danger'));
    }
  }

  function deliveryForm(artifact) {
    const form = element('form', 'ws-delivery-form');
    form.append(element('strong', 'ws-small', 'تسليم بالبريد الإلكتروني'));

    const emailLabel = element('label', 'ws-small', 'بريد المستلم');
    const email = document.createElement('input');
    email.type = 'email';
    email.name = 'to';
    email.required = true;
    email.autocomplete = 'email';
    email.dir = 'ltr';
    email.placeholder = 'name@example.com';
    emailLabel.append(email);

    const subjectLabel = element('label', 'ws-small', 'الموضوع (اختياري)');
    const subject = document.createElement('input');
    subject.type = 'text';
    subject.name = 'subject';
    subject.maxLength = 180;
    subjectLabel.append(subject);

    const button = element('button', 'ws-btn', 'إرسال بالبريد');
    button.type = 'submit';
    button.dataset.variant = 'secondary';
    button.dataset.size = 'sm';

    const status = element('p', 'ws-meta');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    form.append(emailLabel, subjectLabel, button, status);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const to = email.value.trim();
      if (!to) { email.focus(); return; }
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      status.textContent = 'جارٍ إرسال الطلب…';
      try {
        const response = await fetch('/api/client/artifacts/' + artifact.id + '/deliver', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channel: 'email',
            to,
            ...(subject.value.trim() ? { subject: subject.value.trim() } : {})
          })
        });
        if (response.status === 401) { location.replace('/login'); return; }
        const data = await response.json().catch(() => null);
        const delivery = data?.delivery;
        if (!delivery) {
          status.textContent = 'تعذر قراءة نتيجة التسليم من الخادم.';
          return;
        }
        status.textContent = [
          DELIVERY_STATE_LABELS[delivery.state] || String(delivery.state),
          delivery.provider_accepted ? 'قبل المزود الرسالة' : 'لم يتأكد قبول المزود',
          delivery.delivery_confirmed ? 'وصول المستلم مؤكد' : 'وصول المستلم غير مؤكد'
        ].join(' · ');
      } catch {
        status.textContent = 'تعذر إرسال طلب التسليم. راجع الاتصال وحاول مرة أخرى.';
      } finally {
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
    });
    return form;
  }

  /* ------------------------------------------------------------------ */
  /* Controls                                                           */
  /* ------------------------------------------------------------------ */
  wsKinds?.addEventListener('click', event => {
    const button = event.target.closest('[data-workspace-kind]');
    if (!button) return;
    const kind = button.dataset.workspaceKind || '';
    if (kind && !WORKSPACE_KINDS.includes(kind)) return;
    ws.kind = kind;
    for (const item of wsKinds.querySelectorAll('[data-workspace-kind]')) {
      item.setAttribute('aria-pressed', String((item.dataset.workspaceKind || '') === kind));
    }
    loadWorkspace(true);
  });

  gbKinds?.addEventListener('click', event => {
    const button = event.target.closest('[data-glassbox-kind]');
    if (!button) return;
    const kind = button.dataset.glassboxKind || 'all';
    if (!GLASSBOX_KINDS.includes(kind)) return;
    gb.kind = kind;
    for (const item of gbKinds.querySelectorAll('[data-glassbox-kind]')) {
      item.setAttribute('aria-pressed', String((item.dataset.glassboxKind || 'all') === kind));
    }
    loadGlassbox(true);
  });

  $('workspace-executions-search')?.addEventListener('submit', event => {
    event.preventDefault();
    const input = $('workspace-executions-query');
    const value = input ? input.value.trim() : '';
    if (!value) { loadWorkspace(true); return; }
    if (!WORKSPACE_ID.test(value)) {
      wsAlert(alertBox('معرّف غير صالح. الصيغة المتوقعة: <kind>:<source id> مثل task:…', 'warn'));
      return;
    }
    wsAlert(null);
    const card = element('details', 'ws-op');
    card.open = true;
    const summary = document.createElement('summary');
    const category = element('span', 'ws-op-cat');
    category.append(icon(value.slice(0, value.indexOf(':'))));
    const title = element('span', 'ws-op-title');
    title.append(element('strong', null, 'فتح تنفيذ بمعرّفه'), element('small', null, value));
    summary.append(category, title, element('span', 'ws-op-side', 'مباشر'));
    const body = element('div', 'ws-op-body');
    card.append(summary, body);
    wsList?.prepend(card);
    loadWorkspaceDetail({ id: value }, body);
  });

  $('glassbox-executions-search')?.addEventListener('submit', event => {
    event.preventDefault();
    const input = $('glassbox-executions-query');
    const value = input ? input.value.trim() : '';
    if (value && !GLASSBOX_ID.test(value)) {
      gbAlert(alertBox('معرّف غير صالح. استخدم معرّف حدث أو تتبع من الحروف والأرقام و : _ - فقط.', 'warn'));
      return;
    }
    gb.id = value;
    loadGlassbox(true);
  });

  $('workspace-executions-refresh')?.addEventListener('click', () => loadWorkspace(true));
  $('workspace-executions-more')?.addEventListener('click', () => loadWorkspace(false));
  $('glassbox-executions-refresh')?.addEventListener('click', () => loadGlassbox(true));
  $('glassbox-executions-more')?.addEventListener('click', () => loadGlassbox(false));

  window.MizanExecutions = {
    load: () => {
      if (!ws.hasLoaded && !ws.loading) loadWorkspace(true);
      if (!gb.hasLoaded && !gb.loading) loadGlassbox(true);
    },
    reload: () => {
      loadWorkspace(true);
      loadGlassbox(true);
    }
  };
}());
