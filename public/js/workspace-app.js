/* Mizan Workspace application (no build step, matching the existing UI system).
   Every server value is rendered as text; the only HTML sinks are our own
   escaped templates. Mutations go through the documented JSON API. */
(() => {
  "use strict";

  const LANG_KEY = "mizan-workspace-lang";
  const THEME_KEY = "mizan-workspace-theme";
  const TERMINAL = ["succeeded", "failed", "cancelled", "interrupted"];
  const RUN_EVENTS = [
    "run.started", "message.started", "message.delta", "tool.started", "tool.completed",
    "tool.failed", "task.proposed", "outbound.proposed", "messenger.proposed",
    "task.observed", "report.ready", "approval.requested", "run.completed",
    "run.failed", "run.cancelled", "run.state", "stream.timeout",
  ];

  const DICT = {
    skip: ["تخطي إلى المحتوى", "Skip to content"],
    menu: ["القائمة", "Menu"],
    workspace: ["Workspace", "Workspace"],
    portal: ["البوابة", "Portal"],
    logout: ["خروج", "Sign out"],
    privacyNote: ["كل محادثة خاصة بصاحبها داخل المنشأة. لا تُشارك ذاكرة المالك أو المنشأة الأخرى معك.", "Each conversation is private to its owner inside the tenant. Owner and other-tenant memory is never shared with you."],

    "nav.home": ["الرئيسية", "Home"],
    "nav.chat": ["المحادثات", "Conversations"],
    "nav.tasks": ["المهام والتنفيذ", "Tasks & runs"],
    "nav.glassbox": ["Glass Box", "Glass Box"],
    "nav.files": ["الملفات والمخرجات", "Files & deliverables"],
    "nav.tools": ["الأدوات والتكاملات", "Tools & integrations"],
    "nav.skills": ["المهارات", "Skills"],
    "nav.agents": ["الوكلاء المتخصصون", "Specialized agents"],
    "nav.memory": ["الذاكرة", "Memory"],
    "nav.voice": ["الصوت", "Voice"],
    "nav.settings": ["الإعدادات", "Settings"],
    "nav.group.work": ["العمل", "Work"],
    "nav.group.build": ["الإعداد", "Configure"],

    loading: ["جارٍ التحميل…", "Loading…"],
    retry: ["إعادة المحاولة", "Retry"],
    error: ["تعذر تحميل البيانات الآن.", "Could not load this right now."],
    empty: ["لا يوجد شيء بعد.", "Nothing here yet."],
    loadMore: ["المزيد", "Load more"],
    search: ["بحث", "Search"],
    send: ["إرسال", "Send"],
    cancel: ["إلغاء", "Cancel"],
    close: ["إغلاق", "Close"],
    save: ["حفظ", "Save"],
    delete: ["حذف", "Delete"],
    add: ["إضافة", "Add"],
    preview: ["معاينة", "Preview"],
    download: ["تنزيل", "Download"],
    newConversation: ["محادثة جديدة", "New conversation"],
    conversations: ["المحادثات", "Conversations"],
    noConversations: ["لا توجد محادثات بعد. ابدأ واحدة.", "No conversations yet. Start one."],
    noMessages: ["اكتب أول رسالة لميزان.", "Write the first message to Mizan."],
    conversationTitle: ["عنوان المحادثة", "Conversation title"],
    rename: ["تغيير الاسم", "Rename"],
    archive: ["أرشفة", "Archive"],
    unarchive: ["إلغاء الأرشفة", "Unarchive"],
    older: ["رسائل أقدم", "Older messages"],
    composerPlaceholder: ["اكتب طلبك… مثال: عميل اسمه أحمد عايز يعرف مواعيد العمل ويسجل طلب متابعة.", "Type your request… e.g. A customer named Ahmed wants opening hours and a follow-up request."],
    sendHint: ["Ctrl+Enter للإرسال", "Ctrl+Enter to send"],
    cancelRun: ["إيقاف التنفيذ", "Stop run"],
    runAgain: ["متابعة الحالة", "Check status"],
    reconnect: ["إعادة الاتصال", "Reconnect"],
    "status.streaming": ["ميزان ينفّذ…", "Mizan is working…"],
    "status.reconnecting": ["جارٍ إعادة الاتصال…", "Reconnecting…"],
    "status.done": ["مكتمل", "Done"],
    "status.failed": ["فشل التنفيذ", "Run failed"],
    "status.cancelled": ["تم الإيقاف", "Stopped"],
    "status.idle": ["جاهز", "Ready"],
    activity: ["نشاط التنفيذ", "Execution activity"],
    evidence: "Glass Box evidence",
    receipt: ["الإيصال", "Receipt"],
    none: ["لا يوجد", "None"],
    privateBadge: ["خاص بك", "Private to you"],
    motionHint: ["الردود تأتي من تنفيذ فعلي. لا تُعرض أدوات غير قابلة للتنفيذ.", "Replies come from real execution. Tools that cannot run are not shown as available."],

    "home.title": ["مساحة عمل ميزان", "Mizan Workspace"],
    "home.subtitle": ["محادثات ومهام ومخرجات بذاكرة معزولة لكل نطاق.", "Conversations, tasks and deliverables with memory isolated per scope."],
    "home.conversations": ["محادثاتك", "Your conversations"],
    "home.activeConversations": ["نشطة", "Active"],
    "home.activeRuns": ["تنفيذ جارٍ", "Active runs"],
    "home.identity": ["هوية ميزان", "Mizan identity"],
    "home.identityBody": ["ميزان واحد عبر مساحة العمل والمكالمات والوكلاء المفوضين. المصري افتراضي، والإنجليزية متاحة بالكامل.", "One Mizan across workspace, calls and delegated agents. Egyptian Arabic is default; English is fully available."],
    "home.quick": ["ابدأ من هنا", "Start here"],
    "home.quickChat": ["افتح محادثة مع ميزان", "Open a conversation with Mizan"],
    "home.quickTasks": ["راجع سجل التنفيذ", "Review execution history"],
    "home.quickTools": ["اعرف الأدوات المتاحة", "See available tools"],
    "home.tenant": ["نطاق المنشأة", "Tenant scope"],

    "tasks.title": ["المهام والتنفيذ", "Tasks & runs"],
    "tasks.subtitle": ["سجل موحد للتنفيذ من مصادر موجودة فقط، مع حالة كل مصدر.", "One record of executions from existing sources only, with each source's state."],
    "tasks.source": ["حالة المصادر", "Source status"],
    "tasks.detail": ["تفاصيل التنفيذ", "Execution detail"],
    "tasks.events": ["الأحداث المسجلة", "Recorded events"],
    "tasks.noEvents": ["لا يوجد سجل أحداث محفوظ لهذا التنفيذ. هذا لا يعني أنه لم يحدث شيء.", "No event history is stored for this execution. That does not mean nothing happened."],

    "glassbox.title": ["Glass Box", "Glass Box"],
    "glassbox.subtitle": ["دليل التنفيذ المحفوظ فقط: بدون تفكير النموذج أو أسرار أو رسائل خام.", "Stored execution evidence only: no model reasoning, secrets or raw messages."],
    "glassbox.filter": ["النوع", "Kind"],
    "glassbox.all": ["الكل", "All"],
    "glassbox.tool": ["أدوات", "Tools"],
    "glassbox.task": ["مهام", "Tasks"],
    "glassbox.queue": ["طوابير", "Queues"],
    "glassbox.subagent": ["وكلاء فرعيون", "Subagents"],
    "glassbox.unavailable": ["مصدر الأدلة غير متاح الآن؛ هذه ليست قائمة فارغة.", "The evidence source is unavailable now; this is not an empty list."],
    "glassbox.truncated": ["عُرضت أحدث الأحداث فقط. حمّل الأقدم للمتابعة.", "Only the newest events are shown. Load older to continue."],

    "files.title": ["الملفات والمخرجات", "Files & deliverables"],
    "files.subtitle": ["مخرجات محفوظة ببيانات وصفية وإيصال وتسليم صريح.", "Stored deliverables with metadata, verification and explicit delivery."],
    "files.none": ["لا توجد مخرجات محفوظة بعد.", "No stored deliverables yet."],
    "files.previewUnavailable": ["المعاينة غير متاحة لهذا النوع.", "Preview is not available for this kind."],

    "tools.title": ["الأدوات والتكاملات", "Tools & integrations"],
    "tools.subtitle": ["ما هو مسجل فعليًا في الجلسة، وحالة كل تكامل من الإعداد الحقيقي.", "What is actually registered this session and each integration's real configuration state."],
    "tools.tools": ["أدوات الجلسة", "Session tools"],
    "tools.integrations": ["التكاملات", "Integrations"],
    "tools.effect": ["الأثر", "Effect"],
    "tools.inbox": ["صندوق العملاء", "Customer inbox"],
    "tools.noTools": ["تعذر قراءة سجل الأدوات.", "The tool registry could not be read."],
    "tools.statusNote": ["حالة التكامل تعني إعدادًا مسجلًا، وليست وعدًا بنجاح كل عملية. كل تنفيذ يعيد نتيجته الفعلية.", "A configured integration is a recorded setup, not a promise that every operation succeeds. Each execution returns its actual result."],

    "skills.title": ["المهارات", "Skills"],
    "skills.subtitle": ["المهارات المتاحة فعليًا لهذه المنشأة حسب الإعداد والصلاحيات.", "Skills actually available to this tenant by configuration and role."],
    "agents.title": ["الوكلاء المتخصصون", "Specialized agents"],
    "agents.subtitle": ["مسؤوليات مختلفة على نفس تشغيل ميزان وهويته. التفويض عبر عقد المهام الحالي.", "Different responsibilities on the same Mizan runtime and identity. Delegation uses the existing task contract."],
    "agents.runtime": ["التشغيل", "Runtime"],
    "agents.delegation": ["التفويض", "Delegation"],

    "memory.title": ["الذاكرة", "Memory"],
    "memory.subtitle": ["نطاقات منفصلة: عام، خاص بالمالك، خاص بالمنشأة، خاص بالعميل، وخاص بالمهمة.", "Separate scopes: global, owner-private, tenant-private, customer and task."],
    "memory.scope": ["النطاق", "Scope"],
    "memory.all": ["كل ما يمكنني قراءته", "Everything I can read"],
    "memory.global": ["عام (المنصة)", "Global (platform)"],
    "memory.owner": ["خاص بالمالك", "Owner-private"],
    "memory.tenant": ["خاص بالمنشأة", "Tenant-private"],
    "memory.customer": ["خاص بالعميل", "Customer"],
    "memory.task": ["خاص بالمهمة", "Task"],
    "memory.content": ["المحتوى", "Content"],
    "memory.kind": ["النوع", "Kind"],
    "memory.subject": ["معرّف العميل", "Customer subject id"],
    "memory.conversation": ["المحادثة", "Conversation"],
    "memory.added": ["تم الحفظ.", "Saved."],
    "memory.deleted": ["تم الحذف.", "Deleted."],
    "memory.share": ["مشاركة تعلّم منقّح كعام", "Share a sanitized learning as global"],
    "memory.shareHint": ["للمالك فقط: يُحفظ النص الذي تكتبه هنا كتعلّم عام. لا تُنسخ الذاكرة الأصلية ولا اسم المنشأة.", "Owner only: the text you write here is stored as a global learning. The original memory and tenant name are not copied."],
    "memory.shared": ["تم نشر التعلّم العام.", "Global learning published."],
    "memory.empty": ["لا توجد عناصر في هذا النطاق.", "No entries in this scope."],
    "memory.privateNote": ["ذاكرة المالك لا تظهر لأي منشأة. ذاكرة منشأة لا تظهر لمنشأة أخرى.", "Owner memory is never shown to a tenant. One tenant's memory is never shown to another."],

    "voice.title": ["الصوت", "Voice"],
    "voice.subtitle": ["مكالمات ميزان تعمل على تشغيل الصوت الحالي نفسه؛ لا تُعاد بناؤه هنا.", "Mizan calls use the existing voice runtime; it is not rebuilt here."],
    "voice.open": ["افتح صفحة المكالمة الصوتية", "Open the voice call page"],
    "voice.note": ["لا يُحفظ صوت المتصل. أرشفة صوت ميزان الصادر من TTS اختيارية ومتوقفة افتراضيًا.", "Caller microphone audio is never stored. Archiving Mizan's outgoing TTS audio is optional and disabled by default."],
    "voice.devices": ["أجهزة الصوت المرتبطة", "Linked voice devices"],
    "voice.devicesUnavailable": ["حالة الأجهزة غير متاحة لحسابك.", "Device status is not available to your account."],

    "settings.title": ["الإعدادات والحساب", "Settings & account"],
    "settings.account": ["الحساب", "Account"],
    "settings.language": ["اللغة", "Language"],
    "settings.theme": ["المظهر", "Appearance"],
    "settings.light": ["فاتح", "Light"],
    "settings.dark": ["داكن", "Dark"],
    "settings.role": ["الدور", "Role"],
    "settings.tenant": ["المنشأة", "Tenant"],
    "settings.api": ["واجهات مساحة العمل", "Workspace endpoints"],
    "settings.signOut": ["تسجيل الخروج", "Sign out"],
    "settings.signedOut": ["تم تسجيل الخروج.", "Signed out."],

    "status.queued": ["في الانتظار", "Queued"],
    "status.running": ["قيد التنفيذ", "Running"],
    "status.awaiting_approval": ["بانتظار موافقة", "Awaiting approval"],
    "status.awaiting_delivery": ["بانتظار التسليم", "Awaiting delivery"],
    "status.succeeded": ["نجح بإيصال", "Succeeded with receipt"],
    "status.failed": ["فشل", "Failed"],
    "status.cancelled": ["ملغى", "Cancelled"],
    "status.uncertain": ["غير مؤكد", "Uncertain"],
    "status.blocked": ["متوقف", "Blocked"],
    "status.closed": ["مغلق", "Closed"],
    "status.interrupted": ["انقطع", "Interrupted"],
    "status.available": ["متاح", "Available"],
    "status.unavailable": ["غير متاح", "Unavailable"],
    "status.partial": ["جزئي", "Partial"],
    "status.configured": ["مُعد", "Configured"],
    "status.operational": ["يعمل", "Operational"],
    "status.implemented": ["منفذ", "Implemented"],
    "status.unverified": ["غير متحقق", "Unverified"],
    "status.registered": ["مسجل", "Registered"],

    "event.tool.started": ["بدأ أداة", "Tool started"],
    "event.tool.completed": ["اكتملت أداة", "Tool completed"],
    "event.tool.failed": ["فشلت أداة", "Tool failed"],
    "event.task.proposed": ["مهمة مقترحة", "Task proposed"],
    "event.outbound.proposed": ["إرسال مقترح", "Outbound proposed"],
    "event.messenger.proposed": ["رد Messenger مقترح", "Messenger reply proposed"],
    "event.task.observed": ["تمت قراءة مهمة", "Task observed"],
    "event.report.ready": ["تقرير جاهز", "Report ready"],
    "event.approval.requested": ["طلب موافقة", "Approval requested"],

    "nav.prospects": ["أسئلة محتملة", "Prospect questions"],
    "prospects.title": ["أسئلة العملاء المحتملين", "Prospect questions"],
    "prospects.subtitle": ["خط أسئلة متوقعة لكل نوع مستخدم، مبنية من بيانات المنشأة الفعلية ومصنّفة حسب المصدر والتغطية.", "A pipeline of likely questions per persona, built from real tenant facts and classified by source and coverage."],
    "prospects.personas": ["الأشخاص", "Personas"],
    "prospects.languages": ["اللغات", "Languages"],
    "prospects.limit": ["حد لكل شخص/لغة", "Limit per persona/language"],
    "prospects.generate": ["ولّد الأسئلة", "Generate questions"],
    "prospects.export": ["تصدير JSON", "Export JSON"],
    "prospects.gaps": ["فجوات تحتاج بيانات أو إعداد", "Gaps needing data or setup"],
    "prospects.answerable": ["قابل للإجابة الآن", "Answerable now"],
    "prospects.needs_data": ["يحتاج بيانات أو إعداد", "Needs data or setup"],
    "prospects.outside_scope": ["خارج نطاق الشخص", "Outside the persona's scope"],
    "prospects.visitor": ["زائر الصفحة", "Page visitor"],
    "prospects.customer": ["عميل حالي", "Existing customer"],
    "prospects.client": ["مسؤول المنشأة", "Tenant administrator"],
    "prospects.owner": ["مالك المنصة", "Platform owner"],
    "prospects.employee": ["موظف", "Employee"],
    "prospects.developer": ["مطوّر / مُكامل", "Developer / integrator"],
    "prospects.empty": ["اختر الأشخاص واللغة ثم ولّد الأسئلة.", "Choose personas and language, then generate."],
    "prospects.roleNote": ["تُبنى الأسئلة من بيانات المنشأة الفعلية ولا تُرسل لأي نموذج. التصنيف يقول ما تدعمه الحالة الحالية، وليس وعدًا بالإجابة.", "Questions are built from real tenant facts and are not sent to any model. The classification states what the current state supports, not a promise of an answer."],
    confirmDelete: ["تأكيد الحذف؟", "Delete this entry?"],
    networkError: ["تعذر الاتصال بالخادم.", "Could not reach the server."],
  };

  const state = {
    lang: localStorage.getItem(LANG_KEY) === "en" ? "en" : "ar",
    theme: localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light",
    user: null,
    view: "home",
    routeToken: 0,
    conversations: [],
    conversationsBefore: null,
    conversationsQuery: "",
    active: null,
    messages: [],
    messagesBefore: null,
    run: null,
    source: null,
    seenEvents: new Set(),
    activity: [],
    sending: false,
    catalog: null,
    memoryScope: "all",
    memory: null,
    memoryBefore: null,
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const main = () => $("#view-root");
  const t = key => {
    const entry = DICT[key];
    if (!entry) return key;
    return state.lang === "ar" ? entry[0] : entry[1];
  };
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = value => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const fmtTime = seconds => {
    if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "—";
    try {
      return new Intl.DateTimeFormat(state.lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { dateStyle: "medium", timeStyle: "short" }).format(new Date(seconds * 1000));
    } catch { return String(seconds); }
  };
  const statusLabel = status => DICT["status." + status] ? t("status." + status) : String(status ?? "");
  const tone = status => {
    if (["succeeded", "available", "configured", "operational", "implemented", "registered", "complete"].includes(status)) return "ok";
    if (["failed", "unavailable", "blocked"].includes(status)) return "danger";
    if (["uncertain", "awaiting_approval", "awaiting_delivery", "partial", "unverified", "cancelled", "cancel_requested"].includes(status)) return "warn";
    if (["running", "queued", "streaming"].includes(status)) return "info";
    return "neutral";
  };
  const badge = (status, label) => `<span class="ws-badge" data-tone="${tone(status)}">${esc(label ?? statusLabel(status))}</span>`;

  class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } }

  async function api(path, options = {}) {
    const { method = "GET", body, headers = {} } = options;
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401) {
      location.replace("/login");
      throw new ApiError("unauthenticated", 401);
    }
    const type = response.headers.get("Content-Type") || "";
    const data = type.includes("application/json") ? await response.json().catch(() => null) : await response.text();
    if (!response.ok) throw new ApiError((data && data.error) || response.statusText || t("error"), response.status);
    return data;
  }

  function toast(message, toneName = "neutral") {
    const node = $("#toast");
    node.textContent = message;
    node.dataset.tone = toneName;
    node.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { node.hidden = true; }, 4200);
  }

  const skeleton = () => `<div class="skeleton" aria-busy="true" aria-label="${esc(t("loading"))}"><span></span><span></span><span></span></div>`;
  const errorBox = (message, retry) => `<div class="alert" role="alert"><span>${esc(message || t("error"))}</span><button class="ws-btn" data-size="sm" data-variant="secondary" data-retry="${esc(retry)}">${esc(t("retry"))}</button></div>`;
  const emptyState = (title, body = "") => `<div class="empty-state"><strong>${esc(title)}</strong>${body ? `<span>${esc(body)}</span>` : ""}</div>`;
  const pageHead = (title, subtitle, actions = "") => `<div class="page-head"><div><h1>${esc(title)}</h1>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div>${actions ? `<div class="ws-toolbar">${actions}</div>` : ""}</div>`;

  function applyLang() {
    document.documentElement.lang = state.lang === "ar" ? "ar" : "en";
    document.documentElement.dir = state.lang === "ar" ? "rtl" : "ltr";
    document.querySelectorAll("[data-i18n]").forEach(node => { node.textContent = t(node.dataset.i18n); });
    document.querySelectorAll("[data-i18n-aria]").forEach(node => { node.setAttribute("aria-label", t(node.dataset.i18nAria)); });
    const toggle = $("#lang-toggle");
    if (toggle) toggle.textContent = state.lang === "ar" ? "EN" : "ع";
  }
  function applyTheme() {
    document.body.dataset.workspaceTheme = state.theme;
  }

  const ICONS = {
    home: '<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1z"/>',
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    tasks: '<path d="M5 6h14M5 12h14M5 18h9"/><circle cx="3" cy="6" r=".6"/><circle cx="3" cy="12" r=".6"/><circle cx="3" cy="18" r=".6"/>',
    glassbox: '<path d="M4 7h16v12H4zM8 7V4h8v3"/><path d="M8 12h8M8 16h5"/>',
    files: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4"/>',
    tools: '<path d="M14 6a4 4 0 0 0-5 5L4 16l3 3 5-5a4 4 0 0 0 5-5l-3 3-3-3z"/>',
    skills: '<path d="m12 3 2.5 5 5.5.8-4 4 1 5.5-5-2.7-5 2.7 1-5.5-4-4L10 8z"/>',
    agents: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><circle cx="17.5" cy="9.5" r="2.5"/><path d="M16 14.5c2.8 0 5 1.8 5 4.5"/>',
    memory: '<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-1 5.8A3 3 0 0 0 9 17v3h6v-3a3 3 0 0 0 4-4.2A3 3 0 0 0 18 7a3 3 0 0 0-3-3z"/><path d="M12 4v16"/>',
    voice: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
    prospects: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .8-1 1.7"/><circle cx="12" cy="17" r=".6"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>',
  };
  const icon = name => `<svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

  const NAV = [
    { group: "main", items: ["home", "chat"] },
    { group: "work", items: ["tasks", "glassbox", "files", "prospects"] },
    { group: "build", items: ["tools", "skills", "agents", "memory", "voice", "settings"] },
  ];

  function renderNav() {
    const nav = $("#app-nav");
    nav.innerHTML = NAV.map(section => {
      const group = section.group === "main" ? "" : `<div class="nav-group">${esc(t("nav.group." + section.group))}</div>`;
      return group + section.items.map(id => `<button type="button" data-nav="${id}" ${state.view === id ? 'aria-current="page"' : ""}>${icon(id)}<span>${esc(t("nav." + id))}</span></button>`).join("");
    }).join("");
    nav.querySelectorAll("[data-nav]").forEach(button => button.addEventListener("click", () => navigate(button.dataset.nav)));
  }

  function navigate(view, arg) {
    location.hash = "#" + view + (arg ? "/" + encodeURIComponent(arg) : "");
    closeSidebar();
  }

  const ROUTES = { home: showHome, chat: showChat, tasks: showTasks, glassbox: showGlassbox, files: showFiles, prospects: showProspects, tools: showTools, skills: showSkills, agents: showAgents, memory: showMemory, voice: showVoice, settings: showSettings };

  function route() {
    stopStream();
    const raw = location.hash.replace(/^#/, "") || "home";
    const [view, ...rest] = raw.split("/");
    state.view = ROUTES[view] ? view : "home";
    state.routeToken += 1;
    renderNav();
    renderRail();
    ROUTES[state.view](rest.join("/") || null, state.routeToken).catch(error => {
      if (error instanceof ApiError) toast(error.message, "danger");
      else console.error(error);
    });
  }

  function setMain(token, html) {
    if (token === state.routeToken) main().innerHTML = html;
  }

  function closeSidebar() {
    const sidebar = $("#sidebar");
    if (!sidebar) return;
    sidebar.classList.remove("open");
    $("#menu-toggle")?.setAttribute("aria-expanded", "false");
  }

  async function renderRail() {
    const rail = $("#conversation-rail");
    if (!rail) return;
    if (state.view !== "chat") { rail.hidden = true; return; }
    rail.hidden = false;
    if (!rail.dataset.bound) {
      rail.dataset.bound = "1";
      rail.innerHTML = `
        <div class="rail-head"><h2>${esc(t("conversations"))}</h2><button class="ws-btn" data-size="sm" data-variant="secondary" id="new-conversation" type="button">+ ${esc(t("newConversation"))}</button></div>
        <div class="field rail-search"><input id="conversation-search" type="search" placeholder="${esc(t("search"))}" aria-label="${esc(t("search"))}"></div>
        <div class="conversation-list" id="conversation-list"></div>
        <button class="ws-btn" data-size="sm" data-variant="ghost" id="conversation-more" type="button" hidden>${esc(t("loadMore"))}</button>`;
      $("#new-conversation").addEventListener("click", () => navigate("chat"));
      let debounce = null;
      $("#conversation-search").addEventListener("input", event => {
        clearTimeout(debounce);
        debounce = setTimeout(() => {
          state.conversationsQuery = event.target.value.trim();
          state.conversationsBefore = null;
          loadConversations(true);
        }, 250);
      });
      $("#conversation-more").addEventListener("click", () => loadConversations(false));
    }
    await loadConversations(true);
  }

  async function loadConversations(reset) {
    const list = $("#conversation-list");
    if (!list) return;
    if (reset) {
      state.conversations = [];
      list.innerHTML = skeleton();
    }
    try {
      const params = new URLSearchParams({ limit: "25" });
      if (state.conversationsQuery) params.set("q", state.conversationsQuery);
      if (!reset && state.conversationsBefore) params.set("before", state.conversationsBefore);
      const data = await api("/api/client/workspace/conversations?" + params);
      state.conversations = reset ? data.conversations : [...state.conversations, ...data.conversations];
      state.conversationsBefore = data.next_before;
      list.innerHTML = state.conversations.length
        ? state.conversations.map(conversation => `<button type="button" data-conversation="${esc(conversation.id)}" ${state.active?.id === conversation.id ? 'aria-current="true"' : ""}><span class="conv-title">${esc(conversation.title || t("newConversation"))}</span><span class="conv-meta">${esc(fmtTime(conversation.updated_at))} · ${esc(conversation.state === "archived" ? t("archive") : conversation.agent)}</span></button>`).join("")
        : `<p class="conv-empty">${esc(t("noConversations"))}</p>`;
      list.querySelectorAll("[data-conversation]").forEach(button => button.addEventListener("click", () => navigate("chat", button.dataset.conversation)));
      $("#conversation-more").hidden = !state.conversationsBefore;
    } catch (error) {
      list.innerHTML = `<p class="conv-empty">${esc(error.message || t("error"))}</p>`;
    }
  }

  // --- Chat ---------------------------------------------------------------

  function stopStream() {
    if (state.source) { state.source.close(); state.source = null; }
  }

  function chatStatus(status) {
    const node = $("#chat-status");
    if (!node) return;
    node.dataset.state = status;
    const label = status === "streaming" ? t("status.streaming") : status === "reconnecting" ? t("status.reconnecting")
      : status === "failed" ? t("status.failed") : status === "cancelled" ? t("status.cancelled")
      : status === "done" ? t("status.done") : t("status.idle");
    node.innerHTML = `<span class="dot"></span><span>${esc(label)}</span>`;
  }

  function sortedMessages() {
    return [...state.messages].sort((a, b) => num(a.created_at) - num(b.created_at) || String(a.id).localeCompare(String(b.id)));
  }

  function messageBubble(message) {
    const meta = `<div class="msg-meta"><span>${esc(message.role === "user" ? (state.user?.email || "") : "Mizan")}</span><span>${esc(fmtTime(message.created_at))}${message.state && message.state !== "complete" ? " · " + esc(statusLabel(message.state)) : ""}</span></div>`;
    return `<div class="msg" data-role="${esc(message.role)}" data-mid="${esc(message.id)}" data-state="${esc(message.state || "complete")}"><div class="msg-body">${esc(message.body)}</div>${meta}</div>`;
  }

  function renderChatMessages() {
    const list = $("#messages");
    if (!list) return;
    const messages = sortedMessages();
    list.innerHTML = (state.messagesBefore ? `<div class="older-row"><button class="ws-btn" data-size="sm" data-variant="ghost" id="older-messages" type="button">${esc(t("older"))}</button></div>` : "") +
      (messages.length ? messages.map(messageBubble).join("") : emptyState(t("noMessages")));
    $("#older-messages")?.addEventListener("click", loadOlderMessages);
    scrollToBottom();
  }

  function scrollToBottom() {
    const list = $("#messages");
    if (list) list.scrollTop = list.scrollHeight;
  }

  function renderActivity() {
    const node = $("#chat-activity");
    if (!node) return;
    node.innerHTML = state.activity.slice(-30).map(item => `<div><strong>${esc(item.label)}</strong>${item.detail ? ` <span class="mono">${esc(item.detail)}</span>` : ""}</div>`).join("");
  }

  function renderChatLayout() {
    main().innerHTML = `
      <div class="chat-with-rail">
        <section class="chat-layout" aria-label="${esc(t("nav.chat"))}">
          <div class="chat-head">
            <h1 id="chat-title">${esc(state.active?.title || t("newConversation"))}</h1>
            <span class="chat-status" id="chat-status" data-state="idle"></span>
            <div class="ws-toolbar">
              <button class="ws-btn" data-size="sm" data-variant="ghost" id="rename-conversation" type="button" ${state.active ? "" : "disabled"}>${esc(t("rename"))}</button>
              <button class="ws-btn" data-size="sm" data-variant="ghost" id="archive-conversation" type="button" ${state.active ? "" : "disabled"}>${esc(t("archive"))}</button>
            </div>
          </div>
          <div class="messages" id="messages" aria-live="polite"></div>
          <div class="chat-activity" id="chat-activity" aria-live="polite"></div>
          <form class="composer" id="composer">
            <textarea id="composer-input" placeholder="${esc(t("composerPlaceholder"))}" maxlength="8000" rows="2" aria-label="${esc(t("composerPlaceholder"))}"></textarea>
            <div class="composer-actions">
              <span class="muted">${esc(t("sendHint"))} · ${esc(t("motionHint"))}</span>
              <button class="ws-btn" data-size="sm" data-variant="secondary" id="cancel-run" type="button" hidden>${esc(t("cancelRun"))}</button>
              <button class="ws-btn" data-size="sm" data-variant="primary" id="send-message" type="submit">${esc(t("send"))}</button>
            </div>
          </form>
        </section>
        <aside class="chat-rail" aria-label="${esc(t("evidence"))}">
          <div class="ws-card"><h3>${esc(t("evidence"))}</h3><p>${esc(t("glassbox.subtitle"))}</p><div class="row" style="margin-block-start:8px"><a class="ws-btn" data-size="sm" data-variant="secondary" href="#glassbox">${esc(t("nav.glassbox"))}</a><a class="ws-btn" data-size="sm" data-variant="ghost" href="#tasks">${esc(t("nav.tasks"))}</a></div></div>
          <div class="ws-card"><h3>${esc(t("memory.title"))}</h3><p>${esc(t("memory.privateNote"))}</p><a class="ws-btn" data-size="sm" data-variant="ghost" href="#memory">${esc(t("nav.memory"))}</a></div>
          <div class="ws-card"><h3>${esc(t("privateBadge"))}</h3><p class="mono ltr">${esc(state.user?.tenantSlug || "")} / ${esc(state.user?.id || "")}</p></div>
        </aside>
      </div>`;
    renderChatMessages();
    renderActivity();
    chatStatus("idle");
    $("#composer").addEventListener("submit", event => { event.preventDefault(); sendMessage(); });
    $("#composer-input").addEventListener("keydown", event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendMessage(); }
    });
    $("#cancel-run").addEventListener("click", cancelRun);
    $("#rename-conversation").addEventListener("click", renameConversation);
    $("#archive-conversation").addEventListener("click", archiveConversation);
  }

  async function showChat(id, token) {
    setMain(token, skeleton());
    if (!id) {
      state.active = null;
      state.messages = [];
      state.messagesBefore = null;
      state.activity = [];
      if (token === state.routeToken) renderChatLayout();
      return;
    }
    try {
      const [conversation, page] = await Promise.all([
        api("/api/client/workspace/conversations/" + encodeURIComponent(id)),
        api(`/api/client/workspace/conversations/${encodeURIComponent(id)}/messages?limit=30`),
      ]);
      if (token !== state.routeToken) return;
      state.active = conversation.conversation;
      state.messages = page.messages;
      state.messagesBefore = page.next_before;
      state.activity = [];
      renderChatLayout();
      if (conversation.latest_run && ["queued", "running"].includes(conversation.latest_run.state)) attachRun(conversation.latest_run.id, true);
      else if (conversation.latest_run) chatStatus(conversation.latest_run.state === "succeeded" ? "done" : conversation.latest_run.state === "cancelled" ? "cancelled" : conversation.latest_run.state === "failed" ? "failed" : "idle");
    } catch (error) {
      setMain(token, errorBox(error.message, "chat"));
    }
  }

  async function loadOlderMessages() {
    if (!state.active || !state.messagesBefore) return;
    const button = $("#older-messages");
    if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
    try {
      const data = await api(`/api/client/workspace/conversations/${encodeURIComponent(state.active.id)}/messages?limit=30&before=${encodeURIComponent(state.messagesBefore)}`);
      const ids = new Set(state.messages.map(message => message.id));
      state.messages = [...data.messages.filter(message => !ids.has(message.id)), ...state.messages];
      state.messagesBefore = data.next_before;
      const list = $("#messages");
      const keepHeight = list?.scrollHeight ?? 0;
      renderChatMessages();
      if (list) list.scrollTop = list.scrollHeight - keepHeight;
    } catch (error) { toast(error.message, "danger"); }
    finally { if (button) { button.disabled = false; button.removeAttribute("aria-busy"); } }
  }

  async function ensureConversation(text) {
    if (state.active) return state.active;
    const conversation = await api("/api/client/workspace/conversations", { method: "POST", body: { title: text.slice(0, 60) } });
    state.active = conversation;
    history.replaceState(null, "", "#chat/" + conversation.id);
    const title = $("#chat-title");
    if (title) title.textContent = conversation.title;
    renderRail();
    return conversation;
  }

  async function sendMessage() {
    const input = $("#composer-input");
    const text = input?.value.trim() || "";
    if (!text || state.sending) return;
    if (state.source) { toast(t("status.streaming")); return; }
    state.sending = true;
    const button = $("#send-message");
    if (button) button.setAttribute("aria-busy", "true");
    try {
      if (!state.active) {
        if (!main().querySelector("#composer")) renderChatLayout();
        await ensureConversation(text);
      }
      const result = await api(`/api/client/workspace/conversations/${encodeURIComponent(state.active.id)}/messages`, {
        method: "POST",
        body: { body: text, client_message_id: crypto.randomUUID() },
      });
      if (input) input.value = "";
      if (!state.messages.some(message => message.id === result.message.id)) state.messages.push(result.message);
      renderChatMessages();
      attachRun(result.run.id, false);
    } catch (error) {
      toast(error.message, "danger");
    } finally {
      state.sending = false;
      if (button) button.removeAttribute("aria-busy");
    }
  }

  function attachRun(runId, resume) {
    stopStream();
    state.run = { id: runId };
    state.seenEvents = new Set();
    state.activity = [];
    renderActivity();
    chatStatus("streaming");
    const source = new EventSource(`/api/client/workspace/runs/${encodeURIComponent(runId)}/events`);
    state.source = source;
    source.onopen = () => chatStatus("streaming");
    source.onerror = async () => {
      chatStatus("reconnecting");
      try {
        const run = await api("/api/client/workspace/runs/" + encodeURIComponent(runId));
        if (TERMINAL.includes(run.state)) { stopStream(); await reconcileChat(); }
      } catch { /* EventSource retries with Last-Event-ID */ }
    };
    for (const type of RUN_EVENTS) {
      source.addEventListener(type, event => handleRunEvent(type, event, source));
    }
    const cancel = $("#cancel-run");
    if (cancel) cancel.hidden = false;
    const send = $("#send-message");
    if (send) send.disabled = true;
    if (resume) chatStatus("streaming");
  }

  function parseEvent(event) {
    try { return JSON.parse(event.data || "{}"); } catch { return {}; }
  }

  function handleRunEvent(type, event, source) {
    const key = type + ":" + (event.lastEventId || "");
    if (event.lastEventId && state.seenEvents.has(key)) return;
    if (event.lastEventId) state.seenEvents.add(key);
    const data = parseEvent(event);
    if (type === "message.started") {
      ensureStreamBubble(data.message_id, true);
    } else if (type === "message.delta") {
      appendDelta(data.message_id, data.text || "");
    } else if (type === "tool.started" || type === "tool.completed" || type === "tool.failed") {
      addActivity(t("event." + type), data.tool || "");
    } else if (type === "task.proposed") {
      addActivity(t("event.task.proposed"), data.skill || data.id || "");
    } else if (type === "outbound.proposed" || type === "messenger.proposed") {
      addActivity(t("event." + type), data.id || "");
    } else if (type === "task.observed") {
      addActivity(t("event.task.observed"), (data.task_id || "") + " · " + (data.state || ""));
    } else if (type === "report.ready") {
      addActivity(t("event.report.ready"), data.skill || "");
    } else if (type === "approval.requested") {
      addActivity(t("event.approval.requested"), String(data.count ?? ""));
    } else if (type === "run.completed" || type === "run.failed" || type === "run.cancelled") {
      finishRun(type === "run.completed" ? "succeeded" : type === "run.cancelled" ? "cancelled" : "failed");
    } else if (type === "run.state") {
      if (TERMINAL.includes(data.state)) finishRun(data.state);
    } else if (type === "stream.timeout") {
      chatStatus("reconnecting");
    }
  }

  function ensureStreamBubble(messageId, reset) {
    if (!messageId) return null;
    let bubble = $(`.msg[data-mid="${CSS.escape(messageId)}"]`);
    if (!bubble) {
      $("#messages")?.insertAdjacentHTML("beforeend", messageBubble({ id: messageId, role: "assistant", body: "", state: "streaming", created_at: Math.floor(Date.now() / 1000) }));
      bubble = $(`.msg[data-mid="${CSS.escape(messageId)}"]`);
    }
    const body = bubble?.querySelector(".msg-body");
    if (body && reset) {
      body.textContent = "";
      bubble.dataset.state = "streaming";
      body.classList.add("cursor");
    }
    return body;
  }

  function appendDelta(messageId, text) {
    const body = ensureStreamBubble(messageId, false);
    if (!body) return;
    body.classList.add("cursor");
    body.textContent += text;
    scrollToBottom();
  }

  function addActivity(label, detail) {
    state.activity.push({ label, detail });
    renderActivity();
  }

  async function finishRun(runState) {
    stopStream();
    chatStatus(runState === "succeeded" ? "done" : runState === "cancelled" ? "cancelled" : "failed");
    const cancel = $("#cancel-run");
    if (cancel) cancel.hidden = true;
    const send = $("#send-message");
    if (send) send.disabled = false;
    await reconcileChat();
  }

  async function reconcileChat() {
    const id = state.active?.id;
    if (!id) return;
    try {
      const [conversation, page] = await Promise.all([
        api("/api/client/workspace/conversations/" + encodeURIComponent(id)),
        api(`/api/client/workspace/conversations/${encodeURIComponent(id)}/messages?limit=30`),
      ]);
      state.active = conversation.conversation;
      state.messages = page.messages;
      state.messagesBefore = page.next_before;
      renderChatMessages();
      const title = $("#chat-title");
      if (title) title.textContent = state.active.title || t("newConversation");
      loadConversations(true);
    } catch (error) { toast(error.message, "danger"); }
  }

  async function cancelRun() {
    if (!state.run?.id) return;
    try {
      const run = await api(`/api/client/workspace/runs/${encodeURIComponent(state.run.id)}/cancel`, { method: "POST", body: {} });
      if (TERMINAL.includes(run.state)) await finishRun(run.state);
      else toast(t("cancelRun"), "neutral");
    } catch (error) { toast(error.message, "danger"); }
  }

  async function renameConversation() {
    if (!state.active) return;
    const title = prompt(t("conversationTitle"), state.active.title || "");
    if (title === null) return;
    try {
      state.active = await api("/api/client/workspace/conversations/" + encodeURIComponent(state.active.id), { method: "PATCH", body: { title } });
      const node = $("#chat-title");
      if (node) node.textContent = state.active.title || t("newConversation");
      loadConversations(true);
    } catch (error) { toast(error.message, "danger"); }
  }

  async function archiveConversation() {
    if (!state.active) return;
    const target = state.active.state === "archived" ? "active" : "archived";
    try {
      state.active = await api("/api/client/workspace/conversations/" + encodeURIComponent(state.active.id), { method: "PATCH", body: { state: target } });
      toast(target === "archived" ? t("archive") : t("unarchive"), "ok");
      loadConversations(true);
    } catch (error) { toast(error.message, "danger"); }
  }

  // --- Home ---------------------------------------------------------------

  async function showHome(_arg, token) {
    setMain(token, skeleton());
    const home = await api("/api/client/workspace/home");
    setMain(token, `
      ${pageHead(t("home.title"), t("home.subtitle"), `<button class="ws-btn" data-variant="primary" data-nav-inline="chat">${esc(t("home.quickChat"))}</button>`)}
      <div class="stat-row">
        <div class="stat"><div class="stat-value">${num(home.conversations?.total)}</div><div class="stat-label">${esc(t("home.conversations"))}</div></div>
        <div class="stat"><div class="stat-value">${num(home.conversations?.active)}</div><div class="stat-label">${esc(t("home.activeConversations"))}</div></div>
        <div class="stat"><div class="stat-value">${num(home.runs?.active)}</div><div class="stat-label">${esc(t("home.activeRuns"))}</div></div>
        <div class="stat"><div class="stat-value mono ltr">${esc(home.tenant_scope || "")}</div><div class="stat-label">${esc(t("home.tenant"))}</div></div>
      </div>
      <div class="card-grid" style="margin-block-start:16px">
        <article class="ws-card"><h3>${esc(t("home.identity"))}</h3><p>${esc(t("home.identityBody"))}</p><div class="chips" style="margin-block-start:10px">${badge("available", "ar-EG")}${badge("available", "English")}</div></article>
        <article class="ws-card"><h3>${esc(t("home.quick"))}</h3><p>${esc(t("home.subtitle"))}</p><div class="row" style="margin-block-start:10px"><button class="ws-btn" data-size="sm" data-nav-inline="tasks">${esc(t("home.quickTasks"))}</button><button class="ws-btn" data-size="sm" data-variant="secondary" data-nav-inline="tools">${esc(t("home.quickTools"))}</button></div></article>
        <article class="ws-card"><h3>${esc(t("privateBadge"))}</h3><p>${esc(t("memory.privateNote"))}</p><a class="ws-btn" data-size="sm" data-variant="ghost" href="#memory">${esc(t("nav.memory"))}</a></article>
      </div>`);
    main().querySelectorAll("[data-nav-inline]").forEach(button => button.addEventListener("click", () => navigate(button.dataset.navInline)));
  }

  // --- Executions ---------------------------------------------------------

  async function showTasks(_arg, token) {
    setMain(token, skeleton());
    const data = await api("/api/client/workspace/executions?limit=20");
    if (token !== state.routeToken) return;
    const executions = data.executions;
    setMain(token, `
      ${pageHead(t("tasks.title"), t("tasks.subtitle"))}
      <div class="row" style="margin-block-end:12px">${badge(data.source_status || "unavailable")}${Object.entries(data.sources || {}).map(([kind, status]) => `<span class="ws-chip" aria-pressed="false">${esc(kind)}: ${esc(status === "available" ? t("status.available") : t("status.unavailable"))}</span>`).join("")}</div>
      <div class="list" id="execution-list">${!Array.isArray(executions) ? emptyState(t("glassbox.unavailable")) : executions.length ? executions.map(executionItem).join("") : emptyState(t("empty"))}</div>
      <div id="execution-detail" style="margin-block-start:16px"></div>
      ${data.next_before ? `<div class="older-row" style="margin-block-start:12px"><button class="ws-btn" data-size="sm" data-variant="ghost" id="executions-more">${esc(t("loadMore"))}</button></div>` : ""}`);
    $("#execution-list").addEventListener("click", event => {
      const button = event.target.closest("[data-execution]");
      if (button) openExecution(button.dataset.execution);
    });
    const more = $("#executions-more");
    if (more) {
      more.dataset.before = data.next_before;
      more.addEventListener("click", async () => {
        try {
          const older = await api("/api/client/workspace/executions?limit=20&before=" + encodeURIComponent(more.dataset.before));
          $("#execution-list").insertAdjacentHTML("beforeend", (older.executions || []).map(executionItem).join(""));
          if (!older.next_before) more.remove(); else more.dataset.before = older.next_before;
        } catch (error) { toast(error.message, "danger"); }
      });
    }
  }

  function executionItem(execution) {
    return `<button class="execution-item" type="button" data-execution="${esc(execution.id)}">
      <span class="ex-head"><strong>${esc(execution.kind)}</strong>${badge(execution.status, statusLabel(execution.status))}</span>
      <span class="ex-semantics">${esc(execution.status_semantics || "")}</span>
      <span class="ex-id ltr">${esc(execution.id)}</span>
      <span class="ex-id">${esc(fmtTime(execution.updated_at))}${execution.receipt ? ` · ${esc(t("receipt"))}: ${esc(execution.receipt.id)}` : ` · ${esc(t("receipt"))}: ${esc(t("none"))}`}</span>
    </button>`;
  }

  async function openExecution(id) {
    const detail = $("#execution-detail");
    if (!detail) return;
    detail.innerHTML = skeleton();
    try {
      const data = await api("/api/client/workspace/executions/" + encodeURIComponent(id));
      const execution = data.execution;
      detail.innerHTML = `<article class="ws-card stack">
        <div class="row" style="justify-content:space-between"><h3 style="margin:0">${esc(t("tasks.detail"))}</h3>${badge(execution.status, statusLabel(execution.status))}</div>
        <dl class="kv">
          <dt>ID</dt><dd class="mono ltr">${esc(execution.id)}</dd>
          <dt>native_status</dt><dd class="mono ltr">${esc(execution.native_status)}</dd>
          <dt>status_source</dt><dd class="mono ltr">${esc(execution.status_source)}</dd>
          <dt>${esc(t("receipt"))}</dt><dd>${execution.receipt ? `${esc(execution.receipt.kind)} · <span class="mono ltr">${esc(execution.receipt.id)}</span><br><span class="muted">${esc(execution.receipt.meaning)}</span>` : esc(t("none"))}</dd>
          <dt>${esc(t("tasks.events"))}</dt><dd>${esc(data.events_status)}</dd>
        </dl>
        <p class="muted">${esc(execution.status_semantics || "")}</p>
        <ol class="timeline">${(data.events || []).length ? data.events.map(event => `<li data-tone="info"><strong>${esc(event.type)}</strong><small>${esc(event.native_state)} · ${esc(fmtTime(event.occurred_at))} · ${esc(event.event_id)}</small></li>`).join("") : `<li data-tone="info">${esc(t("tasks.noEvents"))}</li>`}</ol>
      </article>`;
    } catch (error) { detail.innerHTML = errorBox(error.message, "tasks"); }
  }

  // --- Glass Box ----------------------------------------------------------

  async function showGlassbox(_arg, token) {
    setMain(token, skeleton());
    const data = await api("/api/client/glassbox/executions?exec_kind=all");
    if (token !== state.routeToken) return;
    const events = data.events;
    setMain(token, `
      ${pageHead(t("glassbox.title"), t("glassbox.subtitle"))}
      <div class="row" style="margin-block-end:12px">${badge(data.source_status || "unavailable")}${data.truncated ? `<span class="ws-chip" aria-pressed="false">${esc(t("glassbox.truncated"))}</span>` : ""}</div>
      ${events === null || events === undefined ? emptyState(t("glassbox.unavailable")) : `
        <div class="list">${events.length ? events.map(glassboxEvent).join("") : emptyState(t("empty"))}</div>
        ${data.truncated && events.length ? `<div class="older-row" style="margin-block-start:12px"><button class="ws-btn" data-size="sm" data-variant="ghost" id="glassbox-more">${esc(t("loadMore"))}</button></div>` : ""}`}`);
    $("#glassbox-more")?.addEventListener("click", async () => {
      const before = Math.min(...events.map(event => num(event.occurred_at))) - 1;
      try {
        const older = await api(`/api/client/glassbox/executions?exec_kind=all&before=${before}`);
        if (!older.events?.length) { toast(t("empty")); return; }
        $(".list").insertAdjacentHTML("beforeend", older.events.map(glassboxEvent).join(""));
        $("#glassbox-more")?.remove();
      } catch (error) { toast(error.message, "danger"); }
    });
  }

  function glassboxEvent(event) {
    const fields = [
      ["execution_id", event.execution_id], ["trace_id", event.trace_id], ["operation", event.operation],
      ["outcome", event.outcome_code], ["recovery", event.recovery], ["attempt", event.attempt],
      ["provider", event.provider], ["evidence", event.evidence && typeof event.evidence === "object" ? JSON.stringify(event.evidence).slice(0, 400) : event.evidence],
    ].filter(([, value]) => value !== undefined && value !== null && value !== "");
    return `<article class="list-item">
      <div class="li-head"><h3>${esc(event.product || "")} · ${esc(event.kind || "")} ${badge(event.status || "unverified")}</h3><span class="mono ltr">${esc(event.event_id || "")}</span></div>
      <p>${esc(fmtTime(event.occurred_at))}${event.redactions ? " · redactions: " + esc(typeof event.redactions === "string" ? event.redactions : JSON.stringify(event.redactions)) : ""}</p>
      <dl class="kv">${fields.map(([key, value]) => `<dt>${esc(key)}</dt><dd class="mono ltr">${esc(value)}</dd>`).join("")}</dl>
    </article>`;
  }

  // --- Files --------------------------------------------------------------

  async function showFiles(_arg, token) {
    setMain(token, skeleton());
    const data = await api("/api/client/artifacts?limit=20");
    if (token !== state.routeToken) return;
    const artifacts = data.artifacts || [];
    setMain(token, `
      ${pageHead(t("files.title"), t("files.subtitle"))}
      <p class="muted">${esc(fmtTime(data.generated_at))} · ${esc(data.tenant_scope || "")}</p>
      <div class="list">${artifacts.length ? artifacts.map(artifactItem).join("") : emptyState(t("files.none"))}</div>
      <div id="artifact-preview" style="margin-block-start:16px"></div>`);
    main().querySelectorAll("[data-preview]").forEach(button => button.addEventListener("click", () => previewArtifact(button.dataset.preview)));
  }

  function artifactItem(artifact) {
    const canDownload = artifact.retrieval?.available !== false;
    const canPreview = artifact.preview?.available === true;
    const delivery = artifact.delivery?.supported?.length ? ` · ${esc(t("receipt"))}: ${esc(artifact.delivery.supported.join(" / "))}` : "";
    return `<article class="list-item">
      <div class="li-head"><h3>${esc(artifact.title)}</h3>${badge(artifact.verification?.status || "unverified")}</div>
      <p>${esc(artifact.kind)} · ${esc(artifact.mime)} · ${num(artifact.size_bytes)} bytes · ${esc(fmtTime(artifact.created_at))}${delivery}</p>
      <p class="mono ltr">${esc(artifact.id)}${artifact.links?.execution_id ? " · " + esc(artifact.links.execution_id) : ""}</p>
      <div class="row">${canDownload ? `<a class="ws-btn" data-size="sm" data-variant="secondary" href="/api/client/artifacts/${encodeURIComponent(artifact.id)}/content" rel="noopener">${esc(t("download"))}</a>` : ""}${canPreview ? `<button class="ws-btn" data-size="sm" data-variant="ghost" type="button" data-preview="${esc(artifact.id)}">${esc(t("preview"))}</button>` : ""}${!canDownload && !canPreview ? `<span class="faint">${esc(t("status.unavailable"))}</span>` : ""}</div>
    </article>`;
  }

  async function previewArtifact(id) {
    const target = $("#artifact-preview");
    target.innerHTML = skeleton();
    try {
      const response = await fetch(`/api/client/artifacts/${encodeURIComponent(id)}/preview`, { credentials: "same-origin" });
      if (!response.ok) throw new Error(t("files.previewUnavailable"));
      const html = await response.text();
      target.innerHTML = `<div class="ws-card"><div class="row" style="justify-content:space-between"><h3 style="margin:0">${esc(t("preview"))}</h3><button class="ws-btn" data-size="sm" data-variant="ghost" type="button" id="close-preview">${esc(t("close"))}</button></div><iframe sandbox="" style="inline-size:100%;block-size:420px;border:1px solid var(--ws-line);border-radius:8px;margin-block-start:8px" title="${esc(t("preview"))}"></iframe></div>`;
      target.querySelector("iframe").srcdoc = html;
      $("#close-preview").addEventListener("click", () => { target.innerHTML = ""; });
    } catch (error) { target.innerHTML = errorBox(error.message, "files"); }
  }

  // --- Tools, skills, agents ----------------------------------------------

  async function loadCatalog() {
    if (state.catalog) return state.catalog;
    state.catalog = await api("/api/client/workspace/catalog");
    return state.catalog;
  }

  async function showTools(_arg, token) {
    setMain(token, skeleton());
    const catalog = await loadCatalog();
    if (token !== state.routeToken) return;
    setMain(token, `
      ${pageHead(t("tools.title"), t("tools.subtitle"))}
      ${catalog.source_status !== "available" ? errorBox(t("tools.noTools"), "tools") : `
      <h2 style="font-size:var(--ws-text-lg)">${esc(t("tools.integrations"))}</h2>
      <div class="list">${(catalog.integrations || []).length ? catalog.integrations.map(integration => `<article class="list-item"><div class="li-head"><h3>${esc(integration.label)}</h3>${badge(integration.status)}</div>
        <p class="mono ltr">${esc(integration.id)}</p>
        ${integration.customerInbox ? `<dl class="kv"><dt>${esc(t("tools.inbox"))}</dt><dd>${esc(integration.customerInbox.connection || "unknown")} · reply: ${esc(String(integration.customerInbox.dashboardReplyEligible))}</dd></dl>` : ""}
      </article>`).join("") : emptyState(t("empty"))}</div>
      <h2 style="font-size:var(--ws-text-lg);margin-block-start:20px">${esc(t("tools.tools"))}</h2>
      <p class="muted">${esc(t("tools.statusNote"))}</p>
      <div class="list">${(catalog.tools || []).length ? catalog.tools.map(tool => `<article class="list-item"><div class="li-head"><h3 class="mono ltr">${esc(tool.name)}</h3>${badge("registered", t("status.registered"))}</div><p>${esc(tool.purpose)}</p><p class="mono ltr">${esc(tool.effect)}</p></article>`).join("") : emptyState(t("tools.noTools"))}</div>`}`);
  }

  async function showSkills(_arg, token) {
    setMain(token, skeleton());
    const catalog = await loadCatalog();
    if (token !== state.routeToken) return;
    setMain(token, `${pageHead(t("skills.title"), t("skills.subtitle"))}<div class="list">${(catalog.skills || []).length ? catalog.skills.map(skill => `<article class="list-item"><div class="li-head"><h3>${esc(skill.label)}</h3>${badge(skill.available ? "available" : skill.status)}</div><p class="mono ltr">${esc(skill.id)}</p></article>`).join("") : emptyState(t("empty"))}</div>`);
  }

  async function showAgents(_arg, token) {
    setMain(token, skeleton());
    const catalog = await loadCatalog();
    if (token !== state.routeToken) return;
    setMain(token, `${pageHead(t("agents.title"), t("agents.subtitle"))}<div class="card-grid">${(catalog.agents || []).map(agent => `<article class="ws-card"><div class="row" style="justify-content:space-between"><h3>${esc(agent.label[state.lang] || agent.label.ar)}</h3>${badge(agent.status, agent.status === "available" ? t("status.available") : t("status.unavailable"))}</div><p>${esc(agent.purpose[state.lang] || agent.purpose.ar)}</p><dl class="kv" style="margin-block-start:10px"><dt>${esc(t("agents.runtime"))}</dt><dd class="mono ltr">${esc(agent.runtime)}</dd><dt>${esc(t("agents.delegation"))}</dt><dd class="mono ltr">${esc(agent.delegation)}</dd>${agent.reason ? `<dt>${esc(t("status.unavailable"))}</dt><dd class="mono ltr">${esc(agent.reason)}</dd>` : ""}</dl></article>`).join("")}</div>`);
  }

  // --- Memory -------------------------------------------------------------

  async function showMemory(_arg, token) {
    setMain(token, skeleton());
    const [conversations] = await Promise.all([api("/api/client/workspace/conversations?limit=50")]);
    if (token !== state.routeToken) return;
    const owner = state.user?.role === "super_admin";
    setMain(token, `
      ${pageHead(t("memory.title"), t("memory.subtitle"))}
      <form class="ws-card form-grid" id="memory-form">
        <label class="field">${esc(t("memory.scope"))}<select name="scope" id="memory-scope">
          ${["tenant", "customer", "task", "owner", "global"].filter(scope => owner || !["owner", "global"].includes(scope)).map(scope => `<option value="${scope}">${esc(t("memory." + scope))}</option>`).join("")}
        </select></label>
        <label class="field" data-memory-field="customer" hidden>${esc(t("memory.subject"))}<input name="subject_id" maxlength="160" dir="ltr"></label>
        <label class="field" data-memory-field="task" hidden>${esc(t("memory.conversation"))}<select name="conversation_id">${conversations.conversations.map(conversation => `<option value="${esc(conversation.id)}">${esc(conversation.title || conversation.id)}</option>`).join("")}</select></label>
        <label class="field" style="grid-column:1/-1">${esc(t("memory.content"))}<textarea name="content" maxlength="2000" required></textarea></label>
        <button class="ws-btn" data-variant="primary" type="submit">${esc(t("add"))}</button>
      </form>
      ${owner ? `<form class="ws-card form-grid" id="memory-share-form" style="margin-block-start:12px"><label class="field" style="grid-column:1/-1">${esc(t("memory.share"))}<textarea name="content" maxlength="2000" required></textarea><span class="faint">${esc(t("memory.shareHint"))}</span></label><button class="ws-btn" data-variant="secondary" type="submit">${esc(t("memory.share"))}</button></form>` : ""}
      <div class="row" style="margin-block:16px 8px"><label class="field" style="min-inline-size:220px">${esc(t("memory.scope"))}<select id="memory-filter"><option value="all">${esc(t("memory.all"))}</option>${["global", "owner", "tenant", "customer", "task"].map(scope => `<option value="${scope}">${esc(t("memory." + scope))}</option>`).join("")}</select></label><p class="muted" style="margin:0;flex:1 1 260px">${esc(t("memory.privateNote"))}</p></div>
      <div class="list" id="memory-list"></div>
      <div class="older-row" style="margin-block-start:12px"><button class="ws-btn" data-size="sm" data-variant="ghost" id="memory-more" type="button" hidden>${esc(t("loadMore"))}</button></div>`);
    bindMemory();
    await loadMemory(true);
  }

  function bindMemory() {
    const form = $("#memory-form");
    const scope = $("#memory-scope");
    const syncFields = () => {
      const value = scope.value;
      main().querySelectorAll("[data-memory-field]").forEach(field => { field.hidden = field.dataset.memoryField !== value; });
    };
    scope.addEventListener("change", syncFields);
    syncFields();
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const data = new FormData(form);
      const body = { scope: data.get("scope"), content: data.get("content") };
      if (body.scope === "customer") body.subject_id = data.get("subject_id");
      if (body.scope === "task") body.conversation_id = data.get("conversation_id");
      try {
        await api("/api/client/workspace/memory", { method: "POST", body });
        form.reset();
        syncFields();
        toast(t("memory.added"), "ok");
        await loadMemory(true);
      } catch (error) { toast(error.message, "danger"); }
    });
    $("#memory-share-form")?.addEventListener("submit", async event => {
      event.preventDefault();
      const content = new FormData(event.target).get("content");
      try {
        await api("/api/client/workspace/memory/share", { method: "POST", body: { content, kind: "learning" } });
        event.target.reset();
        toast(t("memory.shared"), "ok");
        await loadMemory(true);
      } catch (error) { toast(error.message, "danger"); }
    });
    $("#memory-filter").addEventListener("change", () => { state.memoryBefore = null; loadMemory(true); });
    $("#memory-more").addEventListener("click", () => loadMemory(false));
  }

  async function loadMemory(reset) {
    const list = $("#memory-list");
    if (!list) return;
    if (reset) { state.memory = null; state.memoryBefore = null; list.innerHTML = skeleton(); }
    const filter = $("#memory-filter")?.value || "all";
    const params = new URLSearchParams({ limit: "25" });
    if (filter !== "all") params.set("scope", filter);
    if (!reset && state.memoryBefore) params.set("before", state.memoryBefore);
    try {
      const data = await api("/api/client/workspace/memory?" + params);
      state.memory = reset ? data.memories : [...(state.memory || []), ...data.memories];
      state.memoryBefore = data.next_before;
      list.innerHTML = state.memory.length ? state.memory.map(memory => `<article class="list-item"><div class="li-head"><h3>${esc(t("memory." + memory.scope))}</h3><div class="row">${badge(memory.scope === "global" ? "available" : "neutral", memory.scope)}<button class="ws-btn" data-size="sm" data-variant="danger" type="button" data-memory-delete="${esc(memory.id)}">${esc(t("delete"))}</button></div></div><p>${esc(memory.content)}</p><p class="mono ltr">${esc(memory.id)} · ${esc(memory.kind)} · ${esc(fmtTime(memory.updated_at))}</p></article>`).join("") : emptyState(t("memory.empty"));
      $("#memory-more").hidden = !state.memoryBefore;
      list.querySelectorAll("[data-memory-delete]").forEach(button => button.addEventListener("click", async () => {
        if (!confirm(t("confirmDelete"))) return;
        try {
          await api("/api/client/workspace/memory/" + encodeURIComponent(button.dataset.memoryDelete), { method: "DELETE" });
          toast(t("memory.deleted"), "ok");
          await loadMemory(true);
        } catch (error) { toast(error.message, "danger"); }
      }));
    } catch (error) { list.innerHTML = errorBox(error.message, "memory"); }
  }

  // --- Prospect questions -------------------------------------------------

  const PROSPECT_PERSONAS = ["visitor", "customer", "client", "owner", "employee", "developer"];
  let lastQuestionBank = null;

  async function showProspects(_arg, token) {
    const owner = state.user?.role === "super_admin";
    const personas = PROSPECT_PERSONAS.filter(persona => owner || persona !== "owner");
    setMain(token, `
      ${pageHead(t("prospects.title"), t("prospects.subtitle"))}
      <form class="ws-card" id="prospects-form">
        <div class="form-grid">
          <fieldset class="field" style="border:0;padding:0;margin:0"><legend>${esc(t("prospects.personas"))}</legend><div class="chips">${personas.map(persona => `<label class="ws-chip" style="cursor:pointer"><input type="checkbox" name="persona" value="${esc(persona)}" checked> ${esc(t("prospects." + persona))}</label>`).join("")}</div></fieldset>
          <fieldset class="field" style="border:0;padding:0;margin:0"><legend>${esc(t("prospects.languages"))}</legend><div class="chips"><label class="ws-chip" style="cursor:pointer"><input type="checkbox" name="language" value="ar" checked> العربية</label><label class="ws-chip" style="cursor:pointer"><input type="checkbox" name="language" value="en" checked> English</label></div></fieldset>
          <label class="field">${esc(t("prospects.limit"))}<select name="limit">${[5, 10, 25].map(value => `<option value="${value}" ${value === 10 ? "selected" : ""}>${value}</option>`).join("")}</select></label>
          <div class="row"><button class="ws-btn" data-variant="primary" type="submit">${esc(t("prospects.generate"))}</button><button class="ws-btn" data-variant="ghost" type="button" id="prospects-export" disabled>${esc(t("prospects.export"))}</button></div>
        </div>
        <p class="faint" style="margin-block-start:8px">${esc(t("prospects.roleNote"))}</p>
      </form>
      <div id="prospects-result" style="margin-block-start:16px">${emptyState(t("prospects.empty"))}</div>`);
    lastQuestionBank = null;
    $("#prospects-form").addEventListener("submit", async event => {
      event.preventDefault();
      const data = new FormData(event.target);
      const languages = data.getAll("language");
      const selected = data.getAll("persona");
      if (!languages.length || !selected.length) { toast(t("prospects.empty")); return; }
      const result = $("#prospects-result");
      result.innerHTML = skeleton();
      try {
        const bank = await api("/api/client/workspace/prospect-questions", {
          method: "POST",
          body: { personas: selected, languages, limit: Number(data.get("limit")) },
        });
        lastQuestionBank = bank;
        $("#prospects-export").disabled = false;
        result.innerHTML = renderQuestionBank(bank);
      } catch (error) { result.innerHTML = errorBox(error.message, "prospects"); }
    });
    $("#prospects-export").addEventListener("click", () => {
      if (!lastQuestionBank) return;
      const blob = new Blob([JSON.stringify(lastQuestionBank, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "mizan-prospect-questions-" + lastQuestionBank.tenant_scope + ".json";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  function renderQuestionBank(bank) {
    const personas = Object.entries(bank.coverage?.by_persona || {});
    const expectation = value => value === "answerable" ? "succeeded" : value === "needs_data" ? "awaiting_approval" : "closed";
    return `
      <div class="stat-row" style="margin-block-end:12px">
        ${personas.map(([persona, counts]) => `<div class="stat"><div class="stat-value">${num(counts.total)}</div><div class="stat-label">${esc(t("prospects." + persona))} · ${num(counts.answerable)} ${esc(t("prospects.answerable"))} · ${num(counts.needs_data)} ${esc(t("prospects.needs_data"))}</div></div>`).join("")}
      </div>
      ${bank.coverage?.gaps?.length ? `<details class="ws-card" style="margin-block-end:12px"><summary>${esc(t("prospects.gaps"))} (${bank.coverage.gaps.length})</summary><ul class="timeline" style="margin-block-start:8px">${bank.coverage.gaps.map(gap => `<li data-tone="${gap.expectation === "needs_data" ? "warn" : "info"}"><strong>${esc(t("prospects." + gap.persona))}</strong> · ${esc(gap.topic)}<small>${esc(gap.source)} · ${esc(t("prospects." + gap.expectation))}</small></li>`).join("")}</ul></details>` : ""}
      ${personas.map(([persona]) => {
        const questions = bank.questions.filter(question => question.persona === persona);
        if (!questions.length) return "";
        return `<section class="ws-card" style="margin-block-end:12px"><h3>${esc(t("prospects." + persona))}</h3><div class="list">${questions.map(question => `<article class="list-item"><div class="li-head"><span>${esc(question.question)}</span>${badge(expectation(question.expectation), t("prospects." + question.expectation))}</div><p class="mono ltr">${esc(question.expected_source)}${question.capability ? " · " + esc(question.capability) : ""} · ${esc(question.language)}</p></article>`).join("")}</div></section>`;
      }).join("")}`;
  }

  // --- Voice --------------------------------------------------------------

  async function showVoice(_arg, token) {
    setMain(token, skeleton());
    let devices = null;
    try { devices = await api("/api/client/voice-devices"); } catch { devices = null; }
    if (token !== state.routeToken) return;
    const tenant = state.user?.tenantSlug || "";
    setMain(token, `
      ${pageHead(t("voice.title"), t("voice.subtitle"))}
      <div class="card-grid">
        <article class="ws-card"><h3>${esc(t("voice.open"))}</h3><p>${esc(t("voice.note"))}</p><a class="ws-btn" style="margin-block-start:10px" href="/c/${encodeURIComponent(tenant)}" target="_blank" rel="noopener">${esc(t("voice.open"))}</a></article>
        <article class="ws-card"><h3>${esc(t("voice.devices"))}</h3>${devices ? `<dl class="kv"><dt>${esc(t("settings.tenant"))}</dt><dd>${esc(devices.tenant || tenant)}</dd><dt>${esc(t("status.available"))}</dt><dd>${esc(String(devices.devices?.length ?? 0))}</dd></dl>` : `<p>${esc(t("voice.devicesUnavailable"))}</p>`}</article>
        <article class="ws-card"><h3>${esc(t("memory.privateNote"))}</h3><p>${esc(t("voice.note"))}</p></article>
      </div>`);
  }

  // --- Settings -----------------------------------------------------------

  async function showSettings(_arg, token) {
    const user = state.user;
    setMain(token, `
      ${pageHead(t("settings.title"), "")}
      <div class="card-grid">
        <article class="ws-card"><h3>${esc(t("settings.account"))}</h3><dl class="kv"><dt>${esc(t("settings.role"))}</dt><dd>${esc(user.role)}</dd><dt>${esc(t("settings.tenant"))}</dt><dd class="mono ltr">${esc(user.tenantSlug)}</dd><dt>Email</dt><dd class="mono ltr">${esc(user.email)}</dd><dt>ID</dt><dd class="mono ltr">${esc(user.id)}</dd></dl></article>
        <article class="ws-card"><h3>${esc(t("settings.language"))}</h3><div class="row"><button class="ws-btn" data-lang-choice="ar">العربية</button><button class="ws-btn" data-lang-choice="en">English</button></div><p style="margin-block-start:8px">${esc(t("home.identityBody"))}</p></article>
        <article class="ws-card"><h3>${esc(t("settings.theme"))}</h3><div class="row"><button class="ws-btn" data-theme-choice="light">${esc(t("settings.light"))}</button><button class="ws-btn" data-theme-choice="dark">${esc(t("settings.dark"))}</button></div></article>
        <article class="ws-card"><h3>${esc(t("settings.api"))}</h3><ul class="mono ltr" style="margin:0;padding-inline-start:18px;font-size:var(--ws-text-xs)"><li>/api/client/workspace/home</li><li>/api/client/workspace/conversations</li><li>/api/client/workspace/runs/:id/events</li><li>/api/client/workspace/memory</li><li>/api/client/workspace/catalog</li></ul></article>
        <article class="ws-card"><h3>${esc(t("settings.signOut"))}</h3><button class="ws-btn" data-variant="danger" id="settings-logout">${esc(t("settings.signOut"))}</button></article>
      </div>`);
    main().querySelectorAll("[data-lang-choice]").forEach(button => button.addEventListener("click", () => { setLang(button.dataset.langChoice); route(); }));
    main().querySelectorAll("[data-theme-choice]").forEach(button => button.addEventListener("click", () => { setTheme(button.dataset.themeChoice); }));
    $("#settings-logout").addEventListener("click", logout);
  }

  // --- Session ------------------------------------------------------------

  function setLang(lang) {
    state.lang = lang === "en" ? "en" : "ar";
    localStorage.setItem(LANG_KEY, state.lang);
    applyLang();
  }
  function setTheme(theme) {
    state.theme = theme === "dark" ? "dark" : "light";
    localStorage.setItem(THEME_KEY, state.theme);
    applyTheme();
  }
  async function logout() {
    try { await api("/api/client/auth/logout", { method: "POST" }); } catch { /* cookie is cleared server-side anyway */ }
    location.replace("/login");
  }

  function bindShell() {
    $("#lang-toggle").addEventListener("click", () => { setLang(state.lang === "ar" ? "en" : "ar"); route(); });
    $("#theme-toggle").addEventListener("click", () => setTheme(state.theme === "light" ? "dark" : "light"));
    $("#logout").addEventListener("click", logout);
    $("#menu-toggle").addEventListener("click", () => {
      const sidebar = $("#sidebar");
      const open = sidebar.classList.toggle("open");
      $("#menu-toggle").setAttribute("aria-expanded", String(open));
    });
    window.addEventListener("hashchange", route);
    document.addEventListener("click", event => {
      const retry = event.target.closest("[data-retry]");
      if (retry) navigate(retry.dataset.retry);
    });
  }

  async function boot() {
    applyLang();
    applyTheme();
    bindShell();
    try {
      const me = await api("/api/client/auth/me");
      state.user = me.user;
      const tenant = $("#tenant-badge");
      tenant.hidden = false;
      tenant.textContent = me.user.tenantSlug;
    } catch { return; }
    route();
  }

  boot();
})();
