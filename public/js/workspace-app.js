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

    theme: ["المظهر", "Appearance"],
    langToggle: ["تغيير اللغة", "Change language"],
    navSections: ["أقسام مساحة العمل", "Workspace sections"],
    "nav.home": ["الرئيسية", "Home"],
    "nav.chat": ["المحادثات", "Conversations"],
    "nav.search": ["البحث", "Search"],
    "nav.knowledge": ["قاعدة المعرفة", "Knowledge base"],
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
    cancelRequested: ["طُلب الإيقاف", "Stop requested"],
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
    evidence: ["الأدلة", "Evidence"],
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
    "files.sources": ["مصادر الملفات", "Artifact sources"],
    "files.tasks": ["المهام", "Tasks"],
    "files.messages": ["الرسائل", "Messages"],
    "files.truncated": ["عُرضت أحدث الملفات فقط؛ توجد ملفات أقدم.", "Only the newest files are shown; older files exist."],
    "files.detail": ["تفاصيل الملف", "Artifact detail"],
    "files.card": ["بطاقة الملف", "Artifact card"],
    "files.cardUnavailable": ["تعذر تحميل بطاقة الملف.", "Could not load the artifact card."],
    "files.open": ["عرض التفاصيل", "View details"],
    "files.email": ["تسليم بالبريد الإلكتروني", "Email delivery"],
    "files.emailTo": ["بريد المستلم", "Recipient email"],
    "files.emailSubject": ["الموضوع (اختياري)", "Subject (optional)"],
    "files.emailSend": ["إرسال الملف بالبريد", "Send file by email"],
    "files.emailUnavailable": ["تسليم البريد غير مهيأ لهذا الحساب؛ التنزيل متاح فقط.", "Email delivery is not configured for this account; download only."],
    "files.emailSending": ["جارٍ إرسال طلب التسليم…", "Sending delivery request…"],
    "files.emailResult": ["نتيجة التسليم", "Delivery result"],
    "files.emailError": ["تعذر قراءة نتيجة التسليم من الخادم.", "Could not read the delivery result from the server."],
    "files.emailNetwork": ["تعذر الاتصال بخدمة التسليم.", "Could not reach the delivery service."],
    "files.providerAccepted": ["قبل المزود الطلب", "Provider accepted the request"],
    "files.providerNotAccepted": ["لم يؤكد المزود القبول", "Provider did not confirm acceptance"],
    "files.deliveryConfirmed": ["وصول المستلم مؤكد", "Recipient delivery confirmed"],
    "files.deliveryUnconfirmed": ["وصول المستلم غير مؤكد", "Recipient delivery is not confirmed"],
    "files.retryable": ["يمكن إعادة المحاولة", "Retryable"],
    "files.emailNote.accepted": ["قبلت خدمة البريد الرسالة؛ وصولها للمستلم غير مؤكد.", "The mail transport accepted the message; recipient delivery is not confirmed."],
    "files.emailNote.not_configured": ["خدمة البريد غير مهيأة؛ لم يُرسل شيء.", "The mail transport is not configured. Nothing was sent."],
    "files.emailNote.rate_limited": ["تم بلوغ حد إرسال الملفات بالساعة لهذه المنشأة.", "Hourly artifact email limit reached for this tenant."],
    "files.emailNote.rejected": ["لم تقبل خدمة البريد الرسالة؛ لم يُسلَّم شيء.", "The mail message was not accepted. Nothing was delivered."],
    "files.noUpload": ["رفع الملفات غير متاح في مساحة العمل؛ الملفات تأتي من المهام والرسائل المنفذة.", "File upload is not available in Workspace; files come from executed tasks and messages."],
    "files.sourceNotAuthorized": ["غير مصرح", "Not authorized"],
    "files.verification": ["التحقق", "Verification"],
    "files.loadingOlder": ["جارٍ تحميل الملفات الأقدم…", "Loading older files…"],
    "files.previewTitle": ["معاينة الملف", "Artifact preview"],
    "files.source": ["المصدر", "Source"],
    "files.checksum": ["البصمة", "Checksum"],
    "artifact.report": ["تقرير", "Report"],
    "artifact.document": ["مستند", "Document"],
    "artifact.receipt": ["إيصال", "Receipt"],
    "artifact.transcript": ["نص مكالمة", "Transcript"],
    "artifact.audio": ["صوت", "Audio"],
    "artifact.other": ["ملف", "Other"],

    "delivery.accepted": ["قُبل الطلب", "Request accepted"],
    "delivery.rejected": ["رُفض الطلب", "Request rejected"],
    "delivery.not_configured": ["غير مهيأ", "Not configured"],
    "delivery.rate_limited": ["تم تجاوز الحد المؤقت", "Rate limited"],
    "delivery.sending": ["قيد الإرسال", "Sending"],
    "delivery.uncertain": ["غير مؤكد", "Uncertain"],

    "search.title": ["البحث في مساحة العمل", "Search workspace"],
    "search.subtitle": ["بحث نصي ضمن معرفة المنشأة والمكالمات المسجلة. لا يدّعي البحث الدلالي.", "Text search across tenant knowledge and recorded calls. It does not claim semantic search."],
    "search.placeholder": ["ابحث بالاسم أو النص (حرفان على الأقل)", "Search by name or text (at least 2 characters)"],
    "search.scope": ["النطاق", "Scope"],
    "search.scope.all": ["الكل", "All"],
    "search.scope.knowledge": ["المعرفة", "Knowledge"],
    "search.scope.calls": ["المكالمات", "Calls"],
    "search.submit": ["ابحث", "Search"],
    "search.minChars": ["اكتب حرفين على الأقل للبحث.", "Enter at least 2 characters to search."],
    "search.empty": ["لا توجد نتائج مطابقة.", "No matching results."],
    "search.results": ["النتائج", "Results"],
    "search.kind.knowledge": ["معرفة", "Knowledge"],
    "search.kind.call": ["مكالمة", "Call"],
    "search.kind.tenant": ["منشأة", "Tenant"],
    "search.openKnowledge": ["فتح في قاعدة المعرفة", "Open in knowledge base"],
    "search.callHint": ["تفاصيل المكالمة الكاملة في سجل المكالمات بالبوابة.", "Full call details remain in the Portal call log."],
    "search.loading": ["جارٍ البحث…", "Searching…"],
    "search.queryTooLong": ["الحد الأقصى 120 حرفًا.", "Maximum 120 characters."],

    "knowledge.title": ["قاعدة المعرفة", "Knowledge base"],
    "knowledge.subtitle": ["المعلومات المعتمدة التي يستخدمها ميزان في الإجابات. الإضافة والتعديل متاحان؛ الحذف ورفع الملفات غير متاحين بعد.", "Approved facts Mizan uses in answers. Adding and editing are available; deletion and file upload are not yet available."],
    "knowledge.entries": ["بنود المعرفة", "Knowledge entries"],
    "knowledge.category": ["التصنيف", "Category"],
    "knowledge.content": ["المحتوى", "Content"],
    "knowledge.add": ["إضافة بند", "Add entry"],
    "knowledge.edit": ["تعديل", "Edit"],
    "knowledge.save": ["حفظ التعديل", "Save changes"],
    "knowledge.cancelEdit": ["إلغاء التعديل", "Cancel edit"],
    "knowledge.empty": ["لا توجد بنود معرفة لهذه المنشأة بعد.", "No knowledge entries for this tenant yet."],
    "knowledge.added": ["تمت إضافة بند المعرفة.", "Knowledge entry added."],
    "knowledge.updated": ["تم حفظ التعديل.", "Knowledge entry updated."],
    "knowledge.editing": ["تعديل البند", "Editing entry"],
    "knowledge.limits": ["الحذف ورفع المستندات غير مدعومين في واجهة مساحة العمل الحالية؛ استخدم البوابة لإدارة الملفات.", "Deleting entries and uploading documents are not supported in this Workspace UI; use the Portal for file management."],
    "knowledge.duplicatePricing": ["تنبيه: يوجد أكثر من بند في تصنيف pricing؛ دمجها في بند واحد يمنع إجابات متضاربة. استخدم بيانات المنشأة في البوابة.", "Warning: more than one entry uses the pricing category; merging them into one entry prevents conflicting answers. Use tenant data in the Portal."],
    "knowledge.loadError": ["تعذر تحميل قاعدة المعرفة لهذا الحساب.", "The knowledge base could not be loaded for this account."],
    "knowledge.roleUnavailable": ["قاعدة المعرفة غير متاحة لدور حسابك الحالي.", "The knowledge base is not available for your current account role."],

    "agent.select": ["الوكيل", "Agent"],
    "agent.current": ["الوكيل الحالي", "Current agent"],
    "agent.runtimeNote": ["كل الوكلاء على تشغيل ميزان المشترك وهويته. اختيار الوكيل يوجّه مسؤولية الدور الحالي في التشغيل؛ الصلاحيات والأدوات الفعلية تبقى كما هي.", "All agents run on the shared Mizan runtime and identity. The agent choice directs the current turn's responsibility; actual permissions and tools stay unchanged."],
    "agents.start": ["ابدأ محادثة مع الوكيل", "Start chat with agent"],
    "agents.startPrompt": ["ابدأ العمل بصفتك هذا الوكيل وساعدني في المطلوب.", "Work as this agent and help me with the task."],
    "agent.unavailableInCatalog": ["تعذر قراءة قائمة الوكلاء الآن؛ الوكيل الافتراضي متاح.", "The agent catalog could not be loaded; the default agent is available."],
    "agent.unknown": ["وكيل غير معروف", "Unknown agent"],
    "agent.reason.unknown_agent": ["وكيل غير معروف.", "Unknown agent."],
    "agent.reason.unavailable": ["غير متاح.", "Unavailable."],
    "agent.reason.unverified": ["غير متحقق.", "Unverified."],
    "agent.reason.browser_node_unconfigured": ["عقدة المتصفح غير مهيأة.", "The browser node is not configured."],
    "agent.reason.browser_node_offline": ["عقدة المتصفح متوقفة حالياً.", "The browser node is offline right now."],
    "agent.mizan": ["ميزان", "Mizan"],
    "agent.mizanPurpose": ["المساعد العام للمحادثة وتخطيط الخطوات.", "General conversation and planning assistant."],

    "activity.empty": ["لا توجد أحداث محفوظة لهذا التنفيذ بعد.", "No stored events for this run yet."],
    "activity.evidence": ["الدليل", "Evidence"],
    "activity.taskBrief": ["المطلوب", "Brief"],
    "activity.taskStart": ["بدء المهمة المقترحة", "Start proposed task"],
    "activity.taskRetry": ["تأكيد إعادة المحاولة", "Confirm retry"],
    "activity.taskActionSending": ["جارٍ تسجيل المهمة…", "Recording task…"],
    "activity.taskActionFailed": ["تعذر تنفيذ إجراء المهمة.", "The task action failed."],
    "activity.taskActionNotAllowed": ["إجراء المهمة غير متاح لحسابك أو لإعداد المنشأة.", "The task action is not allowed for this account or tenant setup."],
    "activity.taskActionUnavailable": ["المهمة غير متاحة الآن: قد لا تكون مؤهلة أو تجاوزت حد المهام.", "The task is unavailable now: it may not be eligible or may have reached the task limit."],
    "activity.taskActionDone": ["تم تسجيل الطلب في عقد المهام.", "The request was recorded in the task contract."],
    "taskState.queued": ["في الانتظار", "Queued"],
    "taskState.running": ["قيد التنفيذ", "Running"],
    "taskState.review": ["النتيجة جاهزة للمراجعة", "Ready for review"],
    "taskState.approved": ["تمت الموافقة", "Approved"],
    "taskState.rejected": ["مرفوضة", "Rejected"],
    "taskState.failed": ["فشلت المهمة", "Task failed"],
    "taskState.blocked": ["المهمة متوقفة لوجود عائق", "Task blocked"],
    "taskState.publishing": ["جارٍ التحقق من النشر", "Verifying publication"],
    "taskState.check_delivery": ["التسليم غير مؤكد", "Delivery unconfirmed"],
    "taskState.published": ["النشر مسجل", "Publication recorded"],
    "taskFailure.executor_unconfigured": ["منفذ المهمة غير مهيأ", "Task executor is not configured"],
    "taskFailure.execution_failed": ["تعذر تنفيذ المهمة", "Task execution failed"],
    "taskFailure.execution_timeout": ["انتهت مهلة التنفيذ", "Task execution timed out"],
    "taskFailure.empty_result": ["لم يرجع المنفذ نتيجة", "The executor returned no result"],
    "taskFailure.delivery_unknown": ["نتيجة التسليم تحتاج مراجعة", "Delivery outcome needs review"],
    "activity.taskOpen": ["فتح سجل التنفيذ", "Open execution record"],
    "activity.proposalUnavailable": ["تأكيد هذا الاقتراح غير متاح من مساحة العمل؛ استخدم البوابة.", "Confirming this proposal is not available from Workspace; use the Portal."],
    "activity.eventHistory": ["سجل أحداث محفوظ", "Stored event history"],
    "run.errorCode": ["رمز سبب الفشل", "Failure code"],
    "run.noErrorCode": ["لا يوجد رمز سبب مسجل.", "No failure code was stored."],
    "run.retrySendKept": ["تعذر الإرسال. النص محفوظ؛ إعادة المحاولة ستستخدم نفس المعرّف ولن تكرر الرسالة.", "Sending failed. Your text is kept; retrying reuses the same message id and will not duplicate it."],
    "run.statusCheck": ["تحديث الحالة", "Refresh status"],
    "run.agent": ["الوكيل", "Agent"],
    "runError.run_timeout": ["انتهت مهلة التنفيذ.", "The run timed out."],
    "runError.generation_failed": ["تعذر توليد الرد.", "The reply could not be generated."],
    "runError.interrupted": ["انقطع التنفيذ قبل الاكتمال.", "The run was interrupted before completion."],
    "runError.empty_result": ["لم يرجع التنفيذ ردًا أو نتيجة.", "The run returned no reply or result."],
    "runError.empty_history": ["لم يرجع التنفيذ أي أحداث محفوظة.", "The run returned no stored events."],
    "runError.account_unavailable": ["حساب المنشأة غير متاح للتنفيذ.", "The tenant account is unavailable for execution."],
    "runError.member_unavailable": ["عضوية المستخدم غير متاحة.", "The user membership is unavailable."],
    "runError.conversation_missing": ["المحادثة المرتبطة غير موجودة.", "The linked conversation is missing."],
    "runError.cancelled": ["تم إيقاف التنفيذ.", "The run was stopped."],
    "runError.agent_unavailable": ["الوكيل المختار غير متاح الآن لهذا الحساب.", "The selected agent is not available to this account now."],
    "runError.unknown": ["سبب الفشل غير معروف.", "The failure reason is unknown."],

    "event.run.started": ["بدأ التنفيذ", "Run started"],
    "event.run.completed": ["اكتمل التنفيذ", "Run completed"],
    "event.run.failed": ["فشل التنفيذ", "Run failed"],
    "event.run.cancelled": ["تم إيقاف التنفيذ", "Run cancelled"],
    "event.run.state": ["تغيرت حالة التنفيذ", "Run state changed"],
    "event.stream.timeout": ["انتهت مهلة البث؛ جارٍ إعادة الاتصال", "Stream timed out; reconnecting"],
    "event.message.started": ["بدأ الرد", "Reply started"],

    "tasks.runs": ["تنفيذات المحادثات", "Workspace chat runs"],
    "tasks.runsSubtitle": ["حالة حقيقية لكل طلب في محادثاتك مع سجل الأحداث المحفوظ.", "Real state for each request in your conversations with the stored event history."],
    "tasks.executions": ["سجل التنفيذ الموحد", "Unified execution record"],
    "tasks.noRuns": ["لا توجد تنفيذات محادثات بعد.", "No workspace chat runs yet."],
    "tasks.runDetail": ["تفاصيل التنفيذ", "Run detail"],
    "tasks.openConversation": ["فتح المحادثة", "Open conversation"],
    "tasks.history": ["سجل الأحداث", "Event history"],
    "tasks.runHistoryUnavailable": ["تعذر تحميل سجل هذا التنفيذ.", "Could not load this run's history."],
    "tasks.runsUnavailable": ["تعذر تحميل تنفيذات المحادثات الآن.", "Could not load workspace chat runs now."],
    "tasks.nextAction": ["الخطوة التالية", "Next action"],
    "tasks.links": ["الروابط", "Links"],
    "tasks.eventsStatus": ["حالة الأحداث", "Events status"],
    "tasks.runsFilter": ["تصفية حالة التنفيذ", "Filter run state"],
    "tasks.allStates": ["كل الحالات", "All states"],
    "tasks.status": ["حالة التشغيل", "Run state"],
    "execution.meaning": ["ماذا تعني هذه الحالة؟", "What does this status mean?"],
    "execution.nextAction": ["الخطوة التالية", "Next action"],
    "execution.receiptTitle": ["الإيصال الموثق", "Verified receipt"],
    "execution.noReceipt": ["لا يوجد إيصال موثق لهذا التنفيذ. لا نعتبره ناجحًا أو مسلَّمًا بدون إيصال.", "No verified receipt exists for this execution. It is not treated as succeeded or delivered without a receipt."],
    "execution.receiptKind": ["نوع الإيصال", "Receipt type"],
    "execution.receiptSource": ["المصدر", "Source"],
    "execution.receiptVerified": ["متحقق", "Verified"],
    "execution.receiptMeaning": ["معنى الإيصال", "What the receipt proves"],
    "receipt.provider_receipt": ["إيصال مزوّد", "Provider receipt"],
    "receipt.delivery_receipt": ["إيصال تسليم", "Delivery receipt"],
    "receipt.calendar_confirmation": ["تأكيد تقويم", "Calendar confirmation"],
    "receipt.crm_export": ["تصدير CRM", "CRM export"],
    "receipt.desk_export": ["تصدير Desk", "Desk export"],
    "execution.technical": ["تفاصيل تقنية", "Technical details"],
    "execution.updated": ["آخر تحديث", "Last updated"],
    "execution.originalStatus": ["الحالة الأصلية", "Original status"],
    "execution.statusSource": ["مصدر الحالة", "Status source"],
    "execution.semanticsRaw": ["شرح الحالة من الخادم", "Server status semantics"],
    "execution.eventsEmpty": ["لا توجد أحداث محفوظة لهذا التنفيذ.", "No stored events for this execution."],
    "execution.eventsUnavailable": ["سجل الأحداث غير متاح الآن.", "Event history is unavailable now."],
    "execution.eventsNoneRetained": ["لم يُحفظ سجل أحداث لهذا النوع من التنفيذ.", "Event history is not retained for this execution kind."],
    "execution.eventsStatus": ["حالة سجل الأحداث", "Event history status"],
    "execution.events.available": ["متاح", "Available"],
    "execution.events.truncated": ["معروض جزئيًا", "Partially shown"],
    "execution.events.not_retained": ["غير محفوظ", "Not retained"],
    "execution.events.unavailable": ["غير متاح", "Unavailable"],
    "execution.note.queued": ["التنفيذ مسجل وينتظر بدء المنفذ.", "The execution is recorded and waiting for an executor."],
    "execution.note.running": ["المنفذ يعمل على التنفيذ الآن.", "An executor is working on it now."],
    "execution.note.awaiting_approval": ["النتيجة جاهزة وتنتظر قرارًا بشريًا بالاعتماد أو الرفض. لا يتم التسليم قبل هذا القرار. تُراجع المهام من صفحة تشغيل الفريق بحساب الإدارة.", "The result is ready and waiting for a human approval or rejection decision. Nothing is delivered before that decision. Tasks are reviewed from the Team Operations page with an admin account."],
    "execution.pendingApprovals": ["بانتظار الموافقة", "Awaiting approval"],
    "execution.pendingHint": ["راجع المهام التالية واعتمدها أو ارفضها من صفحة تشغيل الفريق.", "Review the tasks below and approve or reject them from Team Operations."],
    "execution.reviewInCompany": ["فتح صفحة تشغيل الفريق", "Open Team Operations"],
    "execution.note.awaiting_delivery": ["تمت الموافقة محليًا، لكن لا يوجد دليل بعد على التسليم الخارجي.", "Approved locally, but there is no proof of external delivery yet."],
    "execution.note.succeeded": ["نجح التنفيذ مع إيصال موثق. الإيصال يثبت قبول المزوّد أو التسجيل، ولا يعني بالضرورة أن العميل استلم النتيجة.", "The execution succeeded with a verified receipt. The receipt proves provider acceptance or recording; it does not necessarily mean the customer received the result."],
    "execution.note.failed": ["فشل التنفيذ ولم تُسجَّل نتيجة مؤكدة.", "The execution failed and no verified result was recorded."],
    "execution.note.cancelled": ["أُلغي التنفيذ أو رُفض قبل الاكتمال.", "The execution was cancelled or rejected before completion."],
    "execution.note.uncertain": ["النتيجة غير مؤكدة وتحتاج تحققًا من المزوّد قبل أي إعادة.", "The outcome is uncertain and needs provider reconciliation before any retry."],
    "execution.note.blocked": ["التنفيذ متوقف لحين إصلاح إعداد أو إدخال مطلوب.", "The execution is blocked until a required setup or input is fixed."],
    "execution.note.closed": ["أُغلق التنفيذ محليًا؛ لا دليل على تسليم خارجي.", "The execution was closed locally; external delivery is not proven."],
    "execution.next.none": ["لا إجراء مطلوب", "No action required"],
    "execution.next.review": ["مراجعة واعتماد أو رفض", "Review and approve or reject"],
    "execution.next.reconcile": ["تحقق من النتيجة لدى المزوّد", "Reconcile the outcome with the provider"],
    "execution.next.follow_up": ["متابعة العائق", "Follow up on the blocker"],
    "errors.forbidden": ["هذا الحساب لا يملك صلاحية الوصول إلى مساحة العمل.", "This account does not have access to the Workspace."],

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
    "skills.start": ["ابدأ المهارة في محادثة", "Start skill in chat"],
    "skills.startHint": ["يفتح محادثة جديدة بنص طلب مُعبأ؛ راجع النص وأرسله عندما تكون جاهزًا.", "Opens a new chat with a prefilled request; review it and send when ready."],
    "skills.unavailableHint": ["هذه المهارة غير متاحة الآن لهذا الحساب.", "This skill is not available to this account right now."],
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
    "memory.policyTitle": ["كيف تعمل الذاكرة؟", "How memory works"],
    "memory.policyIntro": ["الذاكرة سياق للنموذج وليست صلاحية: الأدوات تعيد فحص صلاحياتها. النطاقات منفصلة ولا تُخلط، والذاكرة الخاصة بالعميل لا تُحقن تلقائيًا في المحادثات.", "Memory is model context, not permission: tools re-check their own permissions. Scopes are separate and never mixed, and customer-scope memory is never auto-injected into conversation prompts."],
    "memory.scope.globalDesc": ["هوية المنصة وتعلّمات عامة منقّحة. يقرأها أي عضو نشط، ويكتبها مالك المنصة فقط.", "Platform identity and sanitized global learnings. Readable by any active member; writable only by the platform owner."],
    "memory.scope.ownerDesc": ["سياق خاص بمالك المنصة. لا يظهر لأي منشأة.", "Owner-private context. Never visible to any tenant."],
    "memory.scope.tenantDesc": ["معرفة خاصة بمنشأة واحدة. يقرأها ويكتبها مديرو هذه المنشأة فقط.", "Knowledge for one tenant only. Read and written only by that tenant's admins."],
    "memory.scope.customerDesc": ["بيانات عميل نهائي داخل منشأة واحدة. لا تظهر لمنشأة أخرى ولا تُحقن تلقائيًا في المحادثة.", "One end customer inside one tenant. Never visible to another tenant and never auto-injected into a conversation."],
    "memory.scope.taskDesc": ["ملاحظات تنفيذ مرتبطة بمحادثة واحدة ومالكها فقط.", "Execution notes for one conversation and its owner only."],
    "memory.policyPrecedence": ["ترتيب الأولوية عند التعارض", "Precedence when memories conflict"],
    "memory.policyRetention": ["مدة الاحتفاظ تختلف حسب نوع الذاكرة، والإيصال يثبت الحذف الفعلي بينما تنتهي النسخ الاحتياطية بجدولها.", "Retention depends on memory class; a receipt proves live deletion while backups expire on their own schedule."],
    "memory.policyUnavailable": ["سياسة الذاكرة غير متاحة الآن؛ تظل النطاقات المذكورة أعلاه مطبقة على الخادم.", "The memory policy is unavailable now; the scopes above still apply server-side."],
    "memory.classLabel": ["نوع الذاكرة", "Memory class"],
    "memory.needsRevalidation": ["يحتاج إعادة تحقق", "Needs revalidation"],
    "memory.retentionDays": ["أيام الاحتفاظ", "Retention days"],
    "memory.revalidateAfter": ["إعادة تحقق", "Revalidate after"],
    "memoryClass.conversation_state": ["حالة محادثة", "Conversation state"],
    "memoryClass.task_context": ["سياق مهمة", "Task context"],
    "memoryClass.preference_inferred": ["تفضيل مستنتج", "Inferred preference"],
    "memoryClass.long_term": ["طويل الأمد", "Long-term"],
    "memoryClass.preference_explicit": ["تفضيل صريح", "Explicit preference"],
    "memoryClass.tenant_knowledge": ["معرفة منشأة", "Tenant knowledge"],
    "memoryClass.platform_policy": ["سياسة منصة", "Platform policy"],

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
    "status.verified": ["متحقق", "Verified"],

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
    seenSeq: new Set(),
    activity: [],
    activityRunId: null,
    taskRun: null,
    sending: false,
    catalog: null,
    catalogUnavailable: false,
    workspaceRuns: [],
    taskRunRequest: 0,
    memoryScope: "all",
    memory: null,
    memoryBefore: null,
    selectedAgent: "mizan",
    chatPrefill: null,
    pendingSend: null,
    latestRun: null,
    runActive: false,
    taskActions: {},
    menuReturnFocus: null,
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
  const executionStatusNote = status => DICT["execution.note." + status] ? t("execution.note." + status) : "";
  const executionNextLabel = next => DICT["execution.next." + next] ? t("execution.next." + next) : String(next ?? "");
  const receiptKindLabel = kind => DICT["receipt." + kind] ? t("receipt." + kind) : String(kind ?? "");
  const executionEventLabel = type => {
    const raw = String(type || "");
    const state = raw.replace(/^execution\./u, "");
    if (state !== raw) return statusLabel(state);
    return DICT["event." + raw] ? t("event." + raw) : raw;
  };
  const eventsStatusLabel = value => DICT["execution.events." + value] ? t("execution.events." + value) : String(value ?? "");
  const tone = status => {
    if (["succeeded", "available", "configured", "operational", "implemented", "registered", "complete", "verified", "accepted"].includes(status)) return "ok";
    if (["failed", "unavailable", "blocked"].includes(status)) return "danger";
    if (["uncertain", "awaiting_approval", "awaiting_delivery", "partial", "unverified", "cancelled", "cancel_requested"].includes(status)) return "warn";
    if (["running", "queued", "streaming"].includes(status)) return "info";
    return "neutral";
  };
  const badge = (status, label) => `<span class="ws-badge" data-tone="${tone(status)}">${esc(label ?? statusLabel(status))}</span>`;

  const FALLBACK_AGENT = { id: "mizan", label: { ar: "ميزان", en: "Mizan" }, purpose: { ar: "المساعد العام للمحادثة وتخطيط الخطوات.", en: "General conversation and planning assistant." }, status: "available", reason: null, runtime: "mizan-agent-runtime", delegation: "company_tasks.parent_id" };
  const agentList = () => {
    const agents = state.catalog?.agents;
    return Array.isArray(agents) && agents.length ? agents : [FALLBACK_AGENT];
  };
  const agentInfo = id => agentList().find(agent => agent.id === id) || null;
  const agentLabel = id => {
    if (!id) return t("agent.unknown");
    const agent = agentInfo(id);
    if (!agent) return `${t("agent.unknown")} (${id})`;
    return agent.label?.[state.lang] || agent.label?.ar || agent.id;
  };
  const agentPurpose = agent => agent?.purpose?.[state.lang] || agent?.purpose?.ar || "";
  const runErrorLabel = code => DICT["runError." + code] ? t("runError." + code) : t("runError.unknown");
  const deliveryStateLabel = value => DICT["delivery." + value] ? t("delivery." + value) : String(value ?? "");
  const agentReasonLabel = reason => DICT["agent.reason." + reason] ? t("agent.reason." + reason) : String(reason ?? "");
  const memoryClassLabel = value => DICT["memoryClass." + value] ? t("memoryClass." + value) : String(value ?? "");
  const taskStateLabel = task => task?.state && DICT["taskState." + task.state] ? t("taskState." + task.state) : (task?.stateLabel || task?.state || "");
  const taskFailureLabel = task => !task?.failure_code ? "" : (state.lang === "ar" && task.failure_detail) ? task.failure_detail : DICT["taskFailure." + task.failure_code] ? t("taskFailure." + task.failure_code) : (task.failureLabel || task.failure_code);
  const artifactKindLabel = kind => DICT["artifact." + kind] ? t("artifact." + kind) : String(kind || t("artifact.other"));
  const verificationLabel = status => status === "verified" ? t("status.verified") : status === "unavailable" ? t("status.unavailable") : t("status.unverified");
  const errorMessage = error => error?.status === 403 ? t("errors.forbidden") : (error?.message || t("error"));
  const safeDecode = value => { try { return decodeURIComponent(value || ""); } catch { return value || ""; } };

  function evidenceHtml(evidence) {
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return "";
    const entries = Object.entries(evidence)
      .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value) && String(value) !== "")
      .slice(0, 8);
    if (!entries.length) return "";
    return entries.map(([key, value]) => `<span class="code ltr">${esc(key)}: ${esc(value)}</span>`).join("");
  }

  /** Map one stored/streamed executor event to a truthful activity row. */
  function activityFromEvent(event) {
    const type = String(event.type || "");
    const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload : {};
    const seq = Number.isSafeInteger(Number(event.seq)) ? Number(event.seq) : null;
    const base = { seq, type, payload, time: event.created_at ?? null };
    if (type === "message.delta") return null;
    if (type === "run.started") return { ...base, label: t("event.run.started"), detail: payload.run_id ? String(payload.run_id) : "" };
    if (type === "message.started") return { ...base, label: t("event.message.started"), detail: payload.message_id ? String(payload.message_id) : "" };
    if (type === "tool.started") return { ...base, label: t("event.tool.started"), detail: payload.tool ? String(payload.tool) : "" };
    if (type === "tool.completed") return { ...base, label: t("event.tool.completed"), detail: payload.tool ? String(payload.tool) : "", evidence: payload.evidence && typeof payload.evidence === "object" ? payload.evidence : null };
    if (type === "tool.failed") return { ...base, label: t("event.tool.failed"), detail: [payload.tool, payload.reason].filter(Boolean).map(String).join(" · "), tone: "danger" };
    if (type === "task.proposed") {
      const action = payload.action === "start" || payload.action === "retry"
        ? { action: payload.action, skill: typeof payload.skill === "string" ? payload.skill : "", brief: typeof payload.brief === "string" ? payload.brief : "", id: typeof payload.id === "string" ? payload.id : "" }
        : null;
      return { ...base, label: t("event.task.proposed"), detail: [payload.action, payload.skill || payload.id].filter(Boolean).map(String).join(" · "), action };
    }
    if (type === "outbound.proposed") return { ...base, label: t("event.outbound.proposed"), detail: [payload.id, payload.channel].filter(Boolean).map(String).join(" · "), note: t("activity.proposalUnavailable") };
    if (type === "messenger.proposed") return { ...base, label: t("event.messenger.proposed"), detail: payload.id ? String(payload.id) : "", note: t("activity.proposalUnavailable") };
    if (type === "task.observed") return { ...base, label: t("event.task.observed"), detail: [payload.task_id, payload.state].filter(Boolean).map(String).join(" · ") };
    if (type === "report.ready") return { ...base, label: t("event.report.ready"), detail: payload.skill ? String(payload.skill) : "" };
    if (type === "approval.requested") return { ...base, label: t("event.approval.requested"), detail: payload.count !== undefined && payload.count !== null ? String(payload.count) : "", note: t("activity.proposalUnavailable") };
    if (type === "run.completed") return { ...base, label: t("event.run.completed"), detail: payload.message_id ? String(payload.message_id) : "" };
    if (type === "run.failed") return { ...base, label: t("event.run.failed"), detail: [payload.code, payload.message_id].filter(Boolean).map(String).join(" · "), tone: "danger" };
    if (type === "run.cancelled") return { ...base, label: t("event.run.cancelled"), detail: [payload.reason, payload.message_id].filter(Boolean).map(String).join(" · "), tone: "warn" };
    if (type === "run.state") return { ...base, label: t("event.run.state"), detail: payload.state ? String(payload.state) : "" };
    if (type === "stream.timeout") return { ...base, label: t("event.stream.timeout"), detail: payload.state ? String(payload.state) : "", tone: "warn" };
    return { ...base, label: type || "event", detail: "" };
  }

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
    document.title = state.lang === "ar" ? "مساحة عمل ميزان" : "Mizan Workspace";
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
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    knowledge: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11"/>',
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
    { group: "main", items: ["home", "chat", "search"] },
    { group: "work", items: ["tasks", "glassbox", "files", "knowledge", "prospects"] },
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
    const target = "#" + view + (arg ? "/" + encodeURIComponent(arg) : "");
    if (location.hash === target) route();
    else location.hash = target;
    closeSidebar(true);
  }

  const ROUTES = { home: showHome, chat: showChat, search: showSearch, tasks: showTasks, glassbox: showGlassbox, files: showFiles, knowledge: showKnowledge, prospects: showProspects, tools: showTools, skills: showSkills, agents: showAgents, memory: showMemory, voice: showVoice, settings: showSettings };

  function route() {
    stopStream();
    const raw = location.hash.replace(/^#/, "") || "home";
    const [view, ...rest] = raw.split("/");
    state.view = ROUTES[view] ? view : "home";
    state.routeToken += 1;
    const token = state.routeToken;
    renderNav();
    renderRail();
    ROUTES[state.view](rest.join("/") || null, token).catch(error => {
      if (token !== state.routeToken) return;
      if (error instanceof ApiError && error.status === 401) return;
      if (!(error instanceof ApiError)) console.error(error);
      setMain(token, errorBox(errorMessage(error), state.view));
    });
  }

  function setMain(token, html) {
    if (token === state.routeToken) main().innerHTML = html;
  }

  const isMobileNav = () => typeof window.matchMedia === "function" && window.matchMedia("(max-width: 900px)").matches;

  function openSidebar() {
    const sidebar = $("#sidebar");
    if (!sidebar) return;
    if (!sidebar.classList.contains("open")) state.menuReturnFocus = document.activeElement;
    sidebar.classList.add("open");
    $("#menu-toggle")?.setAttribute("aria-expanded", "true");
    if (isMobileNav()) main()?.setAttribute("inert", "");
    const first = sidebar.querySelector("button:not([disabled]), a[href], input:not([disabled]), select:not([disabled])");
    if (first && typeof first.focus === "function") first.focus();
  }

  function closeSidebar(restoreFocus = false) {
    const sidebar = $("#sidebar");
    if (!sidebar) return;
    const wasOpen = sidebar.classList.contains("open");
    sidebar.classList.remove("open");
    $("#menu-toggle")?.setAttribute("aria-expanded", "false");
    main()?.removeAttribute("inert");
    sidebar.removeAttribute("inert");
    if (restoreFocus && wasOpen && isMobileNav()) {
      const target = $("#menu-toggle");
      if (target && typeof target.focus === "function") target.focus();
      else if (state.menuReturnFocus && typeof state.menuReturnFocus.focus === "function") state.menuReturnFocus.focus();
    }
    state.menuReturnFocus = null;
  }

  async function renderRail() {
    const rail = $("#conversation-rail");
    if (!rail) return;
    if (state.view !== "chat") { rail.hidden = true; return; }
    rail.hidden = false;
    rail.setAttribute("aria-label", t("conversations"));
    const previousQuery = state.conversationsQuery;
    rail.innerHTML = `
      <div class="rail-head"><h2>${esc(t("conversations"))}</h2><button class="ws-btn" data-size="sm" data-variant="secondary" id="new-conversation" type="button">+ ${esc(t("newConversation"))}</button></div>
      <div class="field rail-search"><input id="conversation-search" type="search" placeholder="${esc(t("search"))}" aria-label="${esc(t("search"))}" value="${esc(previousQuery)}"></div>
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
        ? state.conversations.map(conversation => `<button type="button" data-conversation="${esc(conversation.id)}" ${state.active?.id === conversation.id ? 'aria-current="true"' : ""}><span class="conv-title">${esc(conversation.title || t("newConversation"))}</span><span class="conv-meta">${esc(fmtTime(conversation.updated_at))} · ${esc(conversation.state === "archived" ? t("archive") : agentLabel(conversation.agent))}</span></button>`).join("")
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

  function runChatStatus(run, active = false) {
    if (active || ["queued", "running"].includes(run?.state)) return "streaming";
    if (run?.state === "succeeded") return "done";
    if (run?.state === "failed" || run?.state === "interrupted") return "failed";
    if (run?.state === "cancelled") return "cancelled";
    return "idle";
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

  function taskActionKey(runId, seq) {
    return String(runId || "") + ":" + String(seq || "");
  }

  function activityListHtml(items, runId, options = {}) {
    if (!Array.isArray(items) || !items.length) {
      return options.empty ? `<p class="muted activity-empty">${esc(t("activity.empty"))}</p>` : "";
    }
    return `<ol class="timeline activity-list">${items.map(item => {
      const key = runId && item.seq !== null && item.seq !== undefined ? taskActionKey(runId, item.seq) : "";
      const actionState = key ? state.taskActions[key] : null;
      const canAct = item.type === "task.proposed" && item.action && item.seq !== null && item.seq !== undefined && runId;
      const evidence = evidenceHtml(item.evidence);
      const taskAction = canAct ? `
        <div class="activity-action">
          ${item.action.brief ? `<p class="activity-brief"><span class="muted">${esc(t("activity.taskBrief"))}:</span> ${esc(item.action.brief)}</p>` : ""}
          <div class="row">
            <button class="ws-btn" data-size="sm" data-variant="secondary" type="button" data-task-action="${esc(runId)}" data-event-seq="${esc(item.seq)}" ${actionState?.state === "pending" ? 'disabled aria-busy="true"' : ""}>${esc(t(item.action.action === "start" ? "activity.taskStart" : "activity.taskRetry"))}</button>
            ${actionState?.state === "pending" ? `<span class="muted" role="status">${esc(t("activity.taskActionSending"))}</span>` : ""}
          </div>
          ${actionState?.state === "done" ? `<p class="task-action-result" role="status">${esc(t("activity.taskActionDone"))} · ${esc(actionState.task?.label || "")} · ${esc(taskStateLabel(actionState.task))}${actionState.task?.id ? ` · <span class="mono ltr">${esc(actionState.task.id)}</span>` : ""}${actionState.task?.failure_code ? ` · ${esc(taskFailureLabel(actionState.task))}` : ""}</p>` : ""}
          ${actionState?.state === "error" ? `<p class="task-action-result" data-tone="danger" role="alert">${esc(t("activity.taskActionFailed"))} · ${esc(actionState.message || "")}</p>` : ""}
        </div>` : "";
      return `<li data-tone="${esc(item.tone || "info")}">
        <strong>${esc(item.label)}</strong>
        ${item.detail ? ` <span class="mono ltr">${esc(item.detail)}</span>` : ""}
        ${item.time ? `<small>${esc(fmtTime(item.time))}</small>` : ""}
        ${evidence ? `<div class="chips activity-evidence">${evidence}</div>` : ""}
        ${item.note ? `<span class="activity-note">${esc(item.note)}</span>` : ""}
        ${taskAction}
      </li>`;
    }).join("")}</ol>`;
  }

  function renderActivity() {
    const node = $("#chat-activity");
    if (!node) return;
    node.innerHTML = activityListHtml(state.activity, state.activityRunId || state.run?.id || null, { empty: false });
  }

  function refreshTaskActivity(runId) {
    if (state.run?.id === runId || state.activityRunId === runId) renderActivity();
    const taskActivity = $("#task-run-activity");
    if (taskActivity && state.taskRun?.run?.id === runId) {
      taskActivity.innerHTML = activityListHtml(state.taskRun.items, runId, { empty: true });
    }
  }

  async function confirmTaskProposal(runId, seq) {
    const key = taskActionKey(runId, seq);
    if (state.taskActions[key]?.state === "pending") return;
    state.taskActions[key] = { state: "pending" };
    refreshTaskActivity(runId);
    try {
      const data = await api(`/api/client/workspace/runs/${encodeURIComponent(runId)}/tasks`, {
        method: "POST",
        body: { event_seq: seq },
      });
      state.taskActions[key] = { state: "done", task: data.task };
      toast(t("activity.taskActionDone"), "ok");
    } catch (error) {
      const message = error?.status === 403 ? t("activity.taskActionNotAllowed")
        : error?.status === 409 ? t("activity.taskActionUnavailable")
        : (error?.message || t("activity.taskActionFailed"));
      state.taskActions[key] = { state: "error", message };
      toast(t("activity.taskActionFailed"), "danger");
    }
    refreshTaskActivity(runId);
  }

  function bindTaskActions(root) {
    if (!root || root.dataset.taskBound === "1") return;
    root.dataset.taskBound = "1";
    root.addEventListener("click", event => {
      const button = event.target.closest("[data-task-action]");
      if (!button || button.disabled) return;
      const runId = button.dataset.taskAction;
      const seq = Number(button.dataset.eventSeq);
      if (!runId || !Number.isSafeInteger(seq) || seq < 1) return;
      confirmTaskProposal(runId, seq);
    });
  }

  function agentOptionsHtml(selected) {
    return agentList().map(agent => {
      const available = agent.status === "available";
      const label = agent.label?.[state.lang] || agent.label?.ar || agent.id;
      const reason = !available ? ` — ${t("status.unavailable")}${agent.reason ? `: ${agentReasonLabel(agent.reason)}` : ""}` : "";
      return `<option value="${esc(agent.id)}" ${available ? "" : "disabled"} ${agent.id === selected ? "selected" : ""}>${esc(label + reason)}</option>`;
    }).join("");
  }

  function selectedAgentSafe() {
    const agents = agentList();
    const current = agents.find(agent => agent.id === state.selectedAgent && agent.status === "available");
    if (current) return current;
    const fallback = agents.find(agent => agent.id === "mizan" && agent.status === "available") || agents.find(agent => agent.status === "available") || FALLBACK_AGENT;
    state.selectedAgent = fallback.id;
    return fallback;
  }

  function agentBarHtml() {
    if (state.active) {
      return `<div class="chat-agent-bar">
        <span class="ws-chip">${esc(t("agent.current"))}: ${esc(agentLabel(state.active.agent))}</span>
        <span class="muted small">${esc(t("agent.runtimeNote"))}</span>
      </div>`;
    }
    const selected = selectedAgentSafe();
    return `<div class="chat-agent-bar">
      <label class="field chat-agent-field">${esc(t("agent.select"))}
        <select id="agent-select" name="agent" aria-describedby="agent-purpose">${agentOptionsHtml(selected.id)}</select>
      </label>
      <p class="muted small" id="agent-purpose">${esc(agentPurpose(selected))}</p>
      <p class="muted small" id="agent-runtime-note">${esc(t(state.catalogUnavailable ? "agent.unavailableInCatalog" : "agent.runtimeNote"))}</p>
    </div>`;
  }

  function refreshAgentBar() {
    const node = $("#chat-agent-bar");
    if (!node) return;
    node.innerHTML = agentBarHtml();
    const select = $("#agent-select");
    if (select) {
      select.addEventListener("change", () => {
        state.selectedAgent = select.value;
        const agent = selectedAgentSafe();
        const purpose = $("#agent-purpose");
        if (purpose) purpose.textContent = agentPurpose(agent);
      });
    }
  }

  function renderRunNotice(run) {
    const node = $("#run-notice");
    if (!node) return;
    if (!run) { node.innerHTML = ""; return; }
    if (["queued", "running"].includes(run.state)) {
      node.innerHTML = `<div class="run-notice" data-tone="info" role="status"><span>${esc(t(run.state === "queued" ? "status.queued" : "status.running"))}</span><span class="mono ltr">${esc(run.id || "")}</span></div>`;
      return;
    }
    if (run.state === "failed") {
      const code = run.error_code || "";
      node.innerHTML = `<div class="alert" data-tone="danger"><span>${esc(t("status.failed"))}: ${esc(code ? runErrorLabel(code) : t("run.noErrorCode"))}${code ? ` · <span class="mono ltr">${esc(t("run.errorCode"))}: ${esc(code)}</span>` : ""}</span><a class="ws-btn" data-size="sm" data-variant="secondary" href="#tasks">${esc(t("tasks.runDetail"))}</a></div>`;
      return;
    }
    if (run.state === "cancelled") {
      node.innerHTML = `<div class="run-notice" data-tone="warn" role="status">${esc(runErrorLabel("cancelled"))} <span class="mono ltr">${esc(run.id || "")}</span></div>`;
      return;
    }
    if (run.state === "interrupted") {
      node.innerHTML = `<div class="run-notice" data-tone="warn" role="status">${esc(runErrorLabel("interrupted"))} <span class="mono ltr">${esc(run.id || "")}</span></div>`;
      return;
    }
    node.innerHTML = "";
  }

  async function fetchRunHistory(runId) {
    const items = [];
    const seqs = new Set();
    let after = 0;
    let run = null;
    for (let page = 0; page < 10; page += 1) {
      const data = await api(`/api/client/workspace/runs/${encodeURIComponent(runId)}/history?limit=200&after=${after}`);
      if (data.run) run = data.run;
      for (const event of data.events || []) {
        if (seqs.has(event.seq)) continue;
        seqs.add(event.seq);
        const item = activityFromEvent(event);
        if (item) items.push(item);
      }
      if (!data.next_after) break;
      after = data.next_after;
    }
    return { items, seqs, run };
  }

  function renderChatLayout() {
    main().innerHTML = `
      <div class="chat-with-rail">
        <section class="chat-layout" aria-label="${esc(t("nav.chat"))}">
          <div class="chat-head">
            <h1 id="chat-title">${esc(state.active?.title || t("newConversation"))}</h1>
            <span class="chat-status" id="chat-status" data-state="idle" role="status" aria-live="polite"></span>
            <div class="ws-toolbar">
              <button class="ws-btn" data-size="sm" data-variant="ghost" id="rename-conversation" type="button" ${state.active ? "" : "disabled"}>${esc(t("rename"))}</button>
              <button class="ws-btn" data-size="sm" data-variant="ghost" id="archive-conversation" type="button" ${state.active ? "" : "disabled"}>${esc(t("archive"))}</button>
            </div>
          </div>
          <div id="chat-agent-bar"></div>
          <div class="messages" id="messages" role="log" aria-live="polite" aria-label="${esc(t("conversations"))}"></div>
          <div id="run-notice" aria-live="polite"></div>
          <div class="chat-activity" id="chat-activity" aria-live="polite" aria-label="${esc(t("activity"))}"></div>
          <div class="alert" id="chat-send-error" role="alert" hidden><span id="chat-send-error-text"></span><button class="ws-btn" data-size="sm" data-variant="secondary" id="retry-send" type="button">${esc(t("retry"))}</button></div>
          <form class="composer" id="composer">
            <textarea id="composer-input" placeholder="${esc(t("composerPlaceholder"))}" maxlength="8000" rows="2" dir="auto" aria-label="${esc(t("composerPlaceholder"))}"></textarea>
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
    refreshAgentBar();
    renderChatMessages();
    renderActivity();
    renderRunNotice(state.latestRun);
    chatStatus(runChatStatus(state.latestRun, state.runActive));
    bindTaskActions($("#chat-activity"));
    $("#composer").addEventListener("submit", event => { event.preventDefault(); sendMessage(); });
    $("#composer-input").addEventListener("keydown", event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendMessage(); }
    });
    $("#cancel-run").addEventListener("click", cancelRun);
    $("#retry-send").addEventListener("click", () => sendMessage({ retry: true }));
    $("#rename-conversation").addEventListener("click", renameConversation);
    $("#archive-conversation").addEventListener("click", archiveConversation);
  }

  function startPrefilledChat(text, agentId) {
    if (agentId) state.selectedAgent = agentId;
    state.chatPrefill = text;
    navigate("chat");
  }

  async function showChat(rawId, token) {
    const id = rawId ? safeDecode(rawId) : null;
    setMain(token, skeleton());
    try {
      await loadCatalog();
      state.catalogUnavailable = false;
    } catch {
      state.catalogUnavailable = true;
    }
    if (token !== state.routeToken) return;
    if (!id) {
      state.active = null;
      state.messages = [];
      state.messagesBefore = null;
      state.activity = [];
      state.activityRunId = null;
      state.latestRun = null;
      state.run = null;
      state.runActive = false;
      state.taskActions = {};
      state.pendingSend = null;
      renderChatLayout();
      const draft = state.chatPrefill;
      state.chatPrefill = null;
      if (draft) {
        const input = $("#composer-input");
        if (input) {
          input.value = draft;
          input.focus();
          input.setSelectionRange(draft.length, draft.length);
        }
      }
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
      state.activityRunId = null;
      state.latestRun = conversation.latest_run || null;
      state.run = conversation.latest_run ? { id: conversation.latest_run.id } : null;
      state.runActive = false;
      state.taskActions = {};
      if (state.pendingSend && state.pendingSend.conversationId !== state.active.id) state.pendingSend = null;
      renderChatLayout();
      if (conversation.latest_run) await hydrateRun(conversation.latest_run, token);
    } catch (error) {
      if (token !== state.routeToken) return;
      setMain(token, errorBox(errorMessage(error), "chat"));
    }
  }

  async function hydrateRun(latest, token) {
    const runId = latest.id;
    state.run = { id: runId };
    state.activityRunId = runId;
    state.activity = [];
    state.latestRun = latest;
    state.seenSeq = new Set();
    state.seenEvents = new Set();
    renderActivity();
    renderRunNotice(latest);
    try {
      const { items, seqs, run } = await fetchRunHistory(runId);
      if (token !== state.routeToken) return;
      state.activity = items;
      state.seenSeq = seqs;
      if (run) state.latestRun = run;
      renderActivity();
      renderRunNotice(state.latestRun);
      if (["queued", "running"].includes(state.latestRun.state)) {
        const lastSeq = seqs.size ? Math.max(...seqs) : 0;
        attachRun(runId, state.latestRun, lastSeq);
      } else {
        state.runActive = false;
        chatStatus(runChatStatus(state.latestRun));
      }
    } catch (error) {
      if (token !== state.routeToken) return;
      toast(t("tasks.runHistoryUnavailable"), "danger");
      if (["queued", "running"].includes(latest.state)) attachRun(runId, latest, 0);
      else {
        state.runActive = false;
        chatStatus(runChatStatus(latest));
      }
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
    let conversation;
    try {
      conversation = await api("/api/client/workspace/conversations", {
        method: "POST",
        body: { title: text.slice(0, 60), agent: state.selectedAgent || "mizan" },
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        state.selectedAgent = "mizan";
        state.catalog = null;
        try { await loadCatalog(); state.catalogUnavailable = false; } catch { state.catalogUnavailable = true; }
        refreshAgentBar();
        toast(t("agent.unavailableInCatalog"), "danger");
      }
      throw error;
    }
    state.active = conversation;
    history.replaceState(null, "", "#chat/" + conversation.id);
    const title = $("#chat-title");
    if (title) title.textContent = conversation.title;
    refreshAgentBar();
    renderRail();
    return conversation;
  }

  function showSendError(message) {
    const box = $("#chat-send-error");
    const text = $("#chat-send-error-text");
    if (!box || !text) return;
    text.textContent = message;
    box.hidden = false;
  }

  function hideSendError() {
    const box = $("#chat-send-error");
    if (box) box.hidden = true;
  }

  async function sendMessage(options = {}) {
    if (state.sending) return;
    if (state.source) { toast(t("status.streaming")); return; }
    const input = $("#composer-input");
    let body = "";
    let clientMessageId = "";
    if (options.retry && state.pendingSend) {
      body = state.pendingSend.body;
      clientMessageId = state.pendingSend.clientMessageId;
    } else {
      body = input?.value.trim() || "";
      if (!body) return;
      const pending = state.pendingSend;
      const reuse = pending && pending.body === body && (!pending.conversationId || !state.active || pending.conversationId === state.active.id);
      clientMessageId = reuse ? pending.clientMessageId : crypto.randomUUID();
      state.pendingSend = { body, clientMessageId, conversationId: state.active?.id || null };
    }
    if (!body || !clientMessageId) return;
    state.sending = true;
    hideSendError();
    const sendButton = $("#send-message");
    const retryButton = $("#retry-send");
    for (const button of [sendButton, retryButton]) {
      if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
    }
    try {
      if (!state.active) {
        if (!main().querySelector("#composer")) renderChatLayout();
        await ensureConversation(body);
      }
      if (state.pendingSend && state.pendingSend.clientMessageId === clientMessageId) {
        state.pendingSend.conversationId = state.active.id;
      }
      const result = await api(`/api/client/workspace/conversations/${encodeURIComponent(state.active.id)}/messages`, {
        method: "POST",
        body: { body, client_message_id: clientMessageId },
      });
      state.pendingSend = null;
      if (input && (!options.retry || input.value.trim() === body)) input.value = "";
      if (!state.messages.some(message => message.id === result.message.id)) state.messages.push(result.message);
      renderChatMessages();
      state.latestRun = result.run;
      state.run = { id: result.run.id };
      state.activity = [];
      state.activityRunId = result.run.id;
      state.seenSeq = new Set();
      state.seenEvents = new Set();
      state.taskActions = {};
      renderActivity();
      renderRunNotice(result.run);
      if (["queued", "running"].includes(result.run.state)) {
        state.runActive = true;
        attachRun(result.run.id, result.run, 0);
      } else {
        state.runActive = false;
        chatStatus(runChatStatus(result.run));
      }
    } catch (error) {
      const message = errorMessage(error);
      showSendError(message + " — " + t("run.retrySendKept"));
      toast(message, "danger");
    } finally {
      state.sending = false;
      for (const button of [sendButton, retryButton]) {
        if (button) { button.disabled = false; button.removeAttribute("aria-busy"); }
      }
      if (sendButton && state.runActive) sendButton.disabled = true;
    }
  }

  function attachRun(runId, run = null, afterSeq = 0) {
    stopStream();
    state.run = { id: runId };
    state.activityRunId = runId;
    state.runActive = true;
    state.seenEvents = new Set();
    if (run) { state.latestRun = run; renderRunNotice(run); }
    renderActivity();
    hideSendError();
    chatStatus("streaming");
    const source = new EventSource(`/api/client/workspace/runs/${encodeURIComponent(runId)}/events?after=${encodeURIComponent(afterSeq || 0)}`);
    state.source = source;
    source.onopen = () => { if (state.source === source) chatStatus("streaming"); };
    source.onerror = async () => {
      if (state.source !== source) return;
      chatStatus("reconnecting");
      try {
        const current = await api("/api/client/workspace/runs/" + encodeURIComponent(runId));
        if (state.source !== source) return;
        if (TERMINAL.includes(current.state)) {
          state.source = null;
          source.close();
          await finishRun(current);
        }
      } catch { /* EventSource retries with Last-Event-ID from stored events. */ }
    };
    for (const type of RUN_EVENTS) {
      source.addEventListener(type, event => handleRunEvent(type, event, source));
    }
    const cancel = $("#cancel-run");
    if (cancel) cancel.hidden = false;
    const send = $("#send-message");
    if (send) send.disabled = true;
  }

  function parseEvent(event) {
    try { return JSON.parse(event.data || "{}"); } catch { return {}; }
  }

  function handleRunEvent(type, event, source) {
    if (state.source !== source) return;
    const seq = Number(event.lastEventId);
    const hasSeq = Number.isSafeInteger(seq) && seq > 0;
    if (hasSeq) {
      if (state.seenSeq.has(seq)) return;
      state.seenSeq.add(seq);
    } else {
      const key = type + ":" + (event.data || "");
      if (state.seenEvents.has(key)) return;
      state.seenEvents.add(key);
    }
    const data = parseEvent(event);
    if (type === "message.started") {
      ensureStreamBubble(data.message_id, true);
    } else if (type === "message.delta") {
      appendDelta(data.message_id, data.text || "");
    }
    if (type !== "message.delta") {
      const item = activityFromEvent({ type, payload: data, seq: hasSeq ? seq : null, created_at: Math.floor(Date.now() / 1000) });
      if (item) { state.activity.push(item); renderActivity(); }
    }
    if (type === "run.completed" || type === "run.failed" || type === "run.cancelled") {
      const runState = type === "run.completed" ? "succeeded" : type === "run.cancelled" ? "cancelled" : "failed";
      finishRun({ id: state.run?.id, state: runState, error_code: data.code ?? null }).catch(() => {});
    } else if (type === "run.state" && TERMINAL.includes(data.state)) {
      finishRun({ id: state.run?.id, state: data.state }).catch(() => {});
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

  async function finishRun(known = null) {
    const runId = known?.id || state.run?.id;
    const conversationId = state.active?.id;
    stopStream();
    state.runActive = false;
    chatStatus(runChatStatus(known || state.latestRun));
    const cancel = $("#cancel-run");
    if (cancel) cancel.hidden = true;
    const send = $("#send-message");
    if (send && !state.sending) send.disabled = false;
    if (runId) {
      const [runResult, historyResult] = await Promise.allSettled([
        api("/api/client/workspace/runs/" + encodeURIComponent(runId)),
        fetchRunHistory(runId),
      ]);
      if (state.run?.id !== runId && state.activityRunId !== runId) return;
      if (runResult.status === "fulfilled") state.latestRun = runResult.value;
      else if (known) state.latestRun = { ...(state.latestRun || {}), ...known };
      if (historyResult.status === "fulfilled") {
        state.activity = historyResult.value.items;
        state.seenSeq = historyResult.value.seqs;
        if (historyResult.value.run) state.latestRun = historyResult.value.run;
      }
      // The terminal SSE event can arrive just before finalizeRun updates the
      // run row. Never downgrade a known terminal state back to running.
      if (known?.state && TERMINAL.includes(known.state) && (!state.latestRun || !TERMINAL.includes(state.latestRun.state))) {
        state.latestRun = { ...(state.latestRun || {}), ...known };
      }
      renderActivity();
      renderRunNotice(state.latestRun);
      chatStatus(runChatStatus(state.latestRun || known));
    }
    if (state.view === "chat" && state.active?.id === conversationId) await reconcileChat();
  }

  async function reconcileChat() {
    const id = state.active?.id;
    if (!id) return;
    try {
      const [conversation, page] = await Promise.all([
        api("/api/client/workspace/conversations/" + encodeURIComponent(id)),
        api(`/api/client/workspace/conversations/${encodeURIComponent(id)}/messages?limit=30`),
      ]);
      if (state.active?.id !== id) return;
      state.active = conversation.conversation;
      state.messages = page.messages;
      state.messagesBefore = page.next_before;
      renderChatMessages();
      const title = $("#chat-title");
      if (title) title.textContent = state.active.title || t("newConversation");
      loadConversations(true);
    } catch (error) { toast(errorMessage(error), "danger"); }
  }

  async function cancelRun() {
    if (!state.run?.id) return;
    try {
      const run = await api(`/api/client/workspace/runs/${encodeURIComponent(state.run.id)}/cancel`, { method: "POST", body: {} });
      if (TERMINAL.includes(run.state)) await finishRun(run);
      else { renderRunNotice(run); toast(t("cancelRun"), "neutral"); }
    } catch (error) { toast(errorMessage(error), "danger"); }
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

  // --- Knowledge ----------------------------------------------------------

  async function showKnowledge(highlight, token) {
    setMain(token, skeleton());
    let editingId = null;
    let entries = [];

    function entryForm(entry) {
      return `<form class="ws-card form-grid knowledge-edit" data-knowledge-form="${esc(entry.id)}">
        <label class="field">${esc(t("knowledge.category"))}<input name="category" maxlength="50" value="${esc(entry.category || "general")}" required></label>
        <label class="field" style="grid-column:1/-1">${esc(t("knowledge.content"))}<textarea name="faq_text" maxlength="10000" dir="auto" required>${esc(entry.faq_text || "")}</textarea></label>
        <div class="row"><button class="ws-btn" data-size="sm" data-variant="primary" type="submit">${esc(t("knowledge.save"))}</button><button class="ws-btn" data-size="sm" data-variant="ghost" type="button" data-knowledge-cancel>${esc(t("knowledge.cancelEdit"))}</button></div>
      </form>`;
    }

    function render() {
      if (token !== state.routeToken) return;
      setMain(token, `
        ${pageHead(t("knowledge.title"), t("knowledge.subtitle"))}
        <form class="ws-card form-grid" id="knowledge-form">
          <label class="field">${esc(t("knowledge.category"))}<input name="category" maxlength="50" placeholder="general" value="general"></label>
          <label class="field" style="grid-column:1/-1">${esc(t("knowledge.content"))}<textarea name="faq_text" maxlength="10000" dir="auto" required></textarea></label>
          <div class="row"><button class="ws-btn" data-variant="primary" type="submit">${esc(t("knowledge.add"))}</button></div>
        </form>
        <p class="notice">${esc(t("knowledge.limits"))}</p>
        ${entries.filter(entry => String(entry.category || "").trim().toLowerCase() === "pricing").length > 1 ? `<p class="notice" role="status" data-tone="warn">${esc(t("knowledge.duplicatePricing"))}</p>` : ""}
        <h2 class="section-title">${esc(t("knowledge.entries"))}</h2>
        <div class="list" id="knowledge-list">${entries.length ? entries.map(entry => {
          if (entry.id === editingId) return entryForm(entry);
          return `<article class="list-item knowledge-item" data-knowledge-id="${esc(entry.id)}" tabindex="-1">
            <div class="li-head"><h3>${esc(entry.category || "general")}</h3><div class="row"><span class="mono ltr">${esc(fmtTime(entry.updated_at))}</span><button class="ws-btn" data-size="sm" data-variant="secondary" type="button" data-knowledge-edit="${esc(entry.id)}">${esc(t("knowledge.edit"))}</button></div></div>
            <p class="knowledge-text">${esc(entry.faq_text || "")}</p>
            <p class="mono ltr">${esc(entry.id)}</p>
          </article>`;
        }).join("") : emptyState(t("knowledge.empty"))}</div>`);

      const form = $("#knowledge-form");
      form.addEventListener("submit", async event => {
        event.preventDefault();
        const data = new FormData(form);
        const faqText = String(data.get("faq_text") || "").trim();
        if (!faqText) { toast(t("knowledge.loadError"), "danger"); return; }
        const button = form.querySelector('button[type="submit"]');
        if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
        try {
          await api("/api/client/knowledge", {
            method: "POST",
            body: { category: String(data.get("category") || "").trim() || "general", faq_text: faqText },
          });
          toast(t("knowledge.added"), "ok");
          await refresh();
        } catch (error) {
          toast(errorMessage(error), "danger");
        } finally {
          if (button) { button.disabled = false; button.removeAttribute("aria-busy"); }
        }
      });

      main().querySelectorAll("[data-knowledge-edit]").forEach(button => button.addEventListener("click", () => {
        editingId = button.dataset.knowledgeEdit;
        render();
      }));
      main().querySelectorAll("[data-knowledge-cancel]").forEach(button => button.addEventListener("click", () => {
        editingId = null;
        render();
      }));
      main().querySelectorAll("[data-knowledge-form]").forEach(formNode => formNode.addEventListener("submit", async event => {
        event.preventDefault();
        const data = new FormData(formNode);
        const faqText = String(data.get("faq_text") || "").trim();
        const category = String(data.get("category") || "").trim();
        if (!faqText || !category) { toast(t("knowledge.loadError"), "danger"); return; }
        const button = formNode.querySelector('button[type="submit"]');
        if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
        try {
          await api("/api/client/knowledge/" + encodeURIComponent(formNode.dataset.knowledgeForm), {
            method: "PUT",
            body: { category, faq_text: faqText },
          });
          editingId = null;
          toast(t("knowledge.updated"), "ok");
          await refresh();
        } catch (error) {
          toast(errorMessage(error), "danger");
        } finally {
          if (button) { button.disabled = false; button.removeAttribute("aria-busy"); }
        }
      }));

      if (highlight) {
        const targetId = safeDecode(highlight);
        const target = [...main().querySelectorAll("[data-knowledge-id]")].find(node => node.dataset.knowledgeId === targetId);
        if (target) {
          target.classList.add("is-highlight");
          target.scrollIntoView({ block: "center" });
          target.focus({ preventScroll: true });
        }
      }
    }

    async function refresh() {
      try {
        const data = await api("/api/client/knowledge");
        if (token !== state.routeToken) return;
        entries = Array.isArray(data.entries) ? data.entries : [];
        render();
      } catch (error) {
        if (token !== state.routeToken) return;
        const message = error?.status === 403 ? t("knowledge.roleUnavailable") : t("knowledge.loadError");
        setMain(token, `${pageHead(t("knowledge.title"), t("knowledge.subtitle"))}${errorBox(message, "knowledge")}<p class="notice">${esc(t("knowledge.limits"))}</p>`);
      }
    }

    await refresh();
  }

  // --- Search -------------------------------------------------------------

  async function showSearch(arg, token) {
    const initial = arg ? safeDecode(arg) : "";
    let requestSeq = 0;
    let debounce = null;
    setMain(token, `
      ${pageHead(t("search.title"), t("search.subtitle"))}
      <form class="ws-card search-form" id="workspace-search-form" role="search">
        <label class="field search-query">${esc(t("search.placeholder"))}<input id="workspace-search-input" type="search" name="q" value="${esc(initial)}" maxlength="120" dir="auto" autocomplete="off" placeholder="${esc(t("search.placeholder"))}"></label>
        <label class="field">${esc(t("search.scope"))}<select id="workspace-search-scope" name="scope"><option value="all">${esc(t("search.scope.all"))}</option><option value="knowledge">${esc(t("search.scope.knowledge"))}</option><option value="calls">${esc(t("search.scope.calls"))}</option></select></label>
        <button class="ws-btn" data-variant="primary" type="submit">${esc(t("search.submit"))}</button>
      </form>
      <p class="muted small search-note">${esc(t("search.subtitle"))}</p>
      <div id="search-status" class="search-status" role="status" aria-live="polite"></div>
      <div id="search-results" class="list" aria-live="polite"></div>`);

    const form = $("#workspace-search-form");
    const input = $("#workspace-search-input");
    const scope = $("#workspace-search-scope");
    const status = $("#search-status");
    const results = $("#search-results");

    function setStatus(text, toneName = "") {
      status.textContent = text || "";
      status.dataset.tone = toneName;
    }

    function resultRow(hit) {
      const kind = String(hit.kind || "");
      const kindLabel = DICT["search.kind." + kind] ? t("search.kind." + kind) : kind;
      const action = kind === "knowledge"
        ? `<button class="ws-btn" data-size="sm" data-variant="secondary" type="button" data-open-knowledge="${esc(hit.id)}">${esc(t("search.openKnowledge"))}</button>`
        : kind === "call" ? `<span class="faint">${esc(t("search.callHint"))}</span>` : "";
      return `<article class="list-item search-result">
        <div class="li-head"><h3>${esc(hit.title || kindLabel)}</h3>${badge("neutral", kindLabel)}</div>
        <p class="wrap">${esc(hit.detail || "")}</p>
        <p class="muted small">${esc(fmtTime(hit.timestamp))}</p>
        ${action ? `<div class="row">${action}</div>` : ""}
      </article>`;
    }

    async function runSearch() {
      clearTimeout(debounce);
      const query = input.value.trim();
      const current = ++requestSeq;
      results.removeAttribute("aria-busy");
      if (query.length < 2) {
        results.innerHTML = "";
        setStatus(t("search.minChars"), "warn");
        return;
      }
      if (query.length > 120) {
        results.innerHTML = "";
        setStatus(t("search.queryTooLong"), "warn");
        return;
      }
      setStatus(t("search.loading"));
      results.setAttribute("aria-busy", "true");
      results.innerHTML = skeleton();
      try {
        const params = new URLSearchParams({ q: query, scope: scope.value });
        const data = await api("/api/client/search?" + params);
        if (current !== requestSeq || token !== state.routeToken) return;
        const rows = Array.isArray(data.results) ? data.results : [];
        results.removeAttribute("aria-busy");
        setStatus("");
        results.innerHTML = rows.length ? rows.map(resultRow).join("") : emptyState(t("search.empty"));
        results.querySelectorAll("[data-open-knowledge]").forEach(button => button.addEventListener("click", () => navigate("knowledge", button.dataset.openKnowledge)));
      } catch (error) {
        if (current !== requestSeq || token !== state.routeToken) return;
        results.removeAttribute("aria-busy");
        setStatus("");
        const message = error?.status === 403 ? t("errors.forbidden") : (error?.message || t("error"));
        results.innerHTML = `<div class="alert" role="alert"><span>${esc(message)}</span><button class="ws-btn" data-size="sm" data-variant="secondary" id="search-retry" type="button">${esc(t("retry"))}</button></div>`;
        $("#search-retry")?.addEventListener("click", runSearch);
      }
    }

    form.addEventListener("submit", event => { event.preventDefault(); runSearch(); });
    input.addEventListener("input", () => {
      clearTimeout(debounce);
      debounce = setTimeout(runSearch, 350);
    });
    scope.addEventListener("change", runSearch);
    if (initial.trim()) runSearch();
  }

  // --- Executions ---------------------------------------------------------

  function runItemHtml(run) {
    const active = ["queued", "running"].includes(run.state);
    return `<article class="list-item run-item">
      <div class="li-head"><h3>${esc(run.conversation_title || t("newConversation"))}</h3><div class="row">${active && run.cancel_requested ? `<span class="ws-chip">${esc(t("cancelRequested"))}</span>` : ""}${badge(run.state, statusLabel(run.state))}</div></div>
      <p>${esc(t("run.agent"))}: ${esc(agentLabel(run.conversation_agent))} · ${esc(fmtTime(run.created_at))}${run.finished_at ? " → " + esc(fmtTime(run.finished_at)) : ""}</p>
      ${run.state === "failed" ? `<p class="run-error">${esc(t("run.errorCode"))}: <span class="mono ltr">${esc(run.error_code || "—")}</span> · ${esc(runErrorLabel(run.error_code))}</p>` : ""}
      <p class="mono ltr">${esc(run.id)}</p>
      <div class="row"><button class="ws-btn" data-size="sm" data-variant="secondary" type="button" data-run-open="${esc(run.id)}">${esc(t("tasks.runDetail"))}</button><a class="ws-btn" data-size="sm" data-variant="ghost" href="#chat/${encodeURIComponent(run.conversation_id)}">${esc(t("tasks.openConversation"))}</a></div>
    </article>`;
  }

  function renderTasksRunDetail() {
    const detail = $("#run-detail");
    if (!detail || !state.taskRun?.run) return;
    const run = state.taskRun.run;
    detail.innerHTML = `<article class="ws-card stack">
      <div class="row" style="justify-content:space-between"><h3 style="margin:0">${esc(t("tasks.runDetail"))}</h3>${badge(run.state, statusLabel(run.state))}</div>
      <dl class="kv">
        <dt>ID</dt><dd class="mono ltr">${esc(run.id)}</dd>
        <dt>${esc(t("run.agent"))}</dt><dd>${esc(agentLabel(run.conversation_agent))}</dd>
        <dt>${esc(t("tasks.openConversation"))}</dt><dd><a href="#chat/${encodeURIComponent(run.conversation_id)}">${esc(run.conversation_title || run.conversation_id)}</a></dd>
        <dt>${esc(t("tasks.status"))}</dt><dd>${esc(statusLabel(run.state))}</dd>
        ${run.error_code ? `<dt>${esc(t("run.errorCode"))}</dt><dd><span class="mono ltr">${esc(run.error_code)}</span> · ${esc(runErrorLabel(run.error_code))}</dd>` : ""}
        <dt>${esc(t("tasks.links"))}</dt><dd class="mono ltr">${esc(run.conversation_id)}</dd>
      </dl>
      ${["queued", "running"].includes(run.state) ? `<div class="row"><button class="ws-btn" data-size="sm" data-variant="secondary" type="button" data-run-refresh="${esc(run.id)}">${esc(t("run.statusCheck"))}</button></div>` : ""}
      <h4 class="section-title">${esc(t("tasks.history"))}</h4>
      <div id="task-run-activity">${activityListHtml(state.taskRun.items, run.id, { empty: true })}</div>
    </article>`;
  }

  async function openTasksRun(runId) {
    const detail = $("#run-detail");
    if (!detail) return;
    const request = ++state.taskRunRequest;
    const route = state.routeToken;
    detail.innerHTML = skeleton();
    try {
      const { items, run } = await fetchRunHistory(runId);
      if (request !== state.taskRunRequest || route !== state.routeToken) return;
      const summary = (state.workspaceRuns || []).find(item => item.id === runId) || {};
      state.taskRun = { run: { ...summary, ...(run || {}) }, items };
      renderTasksRunDetail();
    } catch (error) {
      if (request !== state.taskRunRequest || route !== state.routeToken) return;
      detail.innerHTML = errorBox(errorMessage(error), "tasks");
    }
  }

  async function showTasks(_arg, token) {
    setMain(token, skeleton());
    const [runsResult, execResult] = await Promise.allSettled([
      api("/api/client/workspace/runs?limit=20"),
      api("/api/client/workspace/executions?limit=20"),
    ]);
    if (token !== state.routeToken) return;
    if (runsResult.status === "rejected" && execResult.status === "rejected") {
      setMain(token, errorBox(errorMessage(runsResult.reason), "tasks"));
      return;
    }
    const runsData = runsResult.status === "fulfilled" ? runsResult.value : null;
    const execData = execResult.status === "fulfilled" ? execResult.value : null;
    state.workspaceRuns = Array.isArray(runsData?.runs) ? runsData.runs : [];
    state.taskRun = null;
    const executions = execData?.executions;
    const pendingApprovals = Array.isArray(executions) ? executions.filter(execution => execution.status === "awaiting_approval").length : 0;
    const approvalBanner = pendingApprovals
      ? `<div class="alert" role="status" data-tone="warn" style="margin-block-end:12px"><span><strong>${esc(t("execution.pendingApprovals"))}: ${esc(String(pendingApprovals))}</strong> — ${esc(t("execution.pendingHint"))}</span>${state.user?.role === "super_admin" ? `<a class="ws-btn" data-size="sm" data-variant="secondary" href="/company">${esc(t("execution.reviewInCompany"))}</a>` : ""}</div>`
      : "";
    setMain(token, `
      ${pageHead(t("tasks.title"), t("tasks.subtitle"))}
      <section class="tasks-section" aria-labelledby="tasks-runs-title">
        <div class="section-head">
          <div><h2 id="tasks-runs-title" class="section-title">${esc(t("tasks.runs"))}</h2><p class="muted">${esc(t("tasks.runsSubtitle"))}</p></div>
          <label class="field compact-field">${esc(t("tasks.runsFilter"))}<select id="runs-state-filter"><option value="">${esc(t("tasks.allStates"))}</option>${["queued", "running", "succeeded", "failed", "cancelled", "interrupted"].map(stateName => `<option value="${stateName}">${esc(statusLabel(stateName))}</option>`).join("")}</select></label>
        </div>
        ${runsData ? `<div class="list" id="runs-list">${runsData.runs.length ? runsData.runs.map(runItemHtml).join("") : emptyState(t("tasks.noRuns"))}</div><div class="older-row"><button class="ws-btn" data-size="sm" data-variant="ghost" id="runs-more" type="button" ${runsData.next_before ? "" : "hidden"}>${esc(t("loadMore"))}</button></div>` : errorBox(t("tasks.runsUnavailable"), "tasks")}
        <div id="run-detail" style="margin-block-start:16px"></div>
      </section>
      <section class="tasks-section" aria-labelledby="tasks-executions-title">
        <h2 id="tasks-executions-title" class="section-title">${esc(t("tasks.executions"))}</h2>
        ${approvalBanner}
        ${execData ? `<div class="row" style="margin-block-end:12px">${badge(execData.source_status || "unavailable")}${Object.entries(execData.sources || {}).map(([kind, status]) => `<span class="ws-chip" aria-pressed="false">${esc(kind)}: ${esc(status === "available" ? t("status.available") : t("status.unavailable"))}</span>`).join("")}</div><div class="list" id="execution-list">${!Array.isArray(executions) ? emptyState(t("glassbox.unavailable")) : executions.length ? executions.map(executionItem).join("") : emptyState(t("empty"))}</div>${execData.next_before ? `<div class="older-row" style="margin-block-start:12px"><button class="ws-btn" data-size="sm" data-variant="ghost" id="executions-more">${esc(t("loadMore"))}</button></div>` : ""}` : errorBox(t("glassbox.unavailable"), "tasks")}
        <div id="execution-detail" style="margin-block-start:16px"></div>
      </section>`);

    const runsList = $("#runs-list");
    if (runsList) {
      runsList.addEventListener("click", event => {
        const button = event.target.closest("[data-run-open]");
        if (button) openTasksRun(button.dataset.runOpen);
      });
    }
    bindTaskActions($("#run-detail"));
    $("#run-detail")?.addEventListener("click", event => {
      const button = event.target.closest("[data-run-refresh]");
      if (button) openTasksRun(button.dataset.runRefresh);
    });

    let listFilterSeq = 0;
    const runsMore = $("#runs-more");
    if (runsMore) {
      runsMore.dataset.before = runsData.next_before || "";
      runsMore.addEventListener("click", async () => {
        runsMore.disabled = true;
        runsMore.setAttribute("aria-busy", "true");
        const filterSeq = listFilterSeq;
        try {
          const params = new URLSearchParams({ limit: "20", before: runsMore.dataset.before });
          const filter = $("#runs-state-filter")?.value || "";
          if (filter) params.set("state", filter);
          const older = await api("/api/client/workspace/runs?" + params);
          if (token !== state.routeToken || filterSeq !== listFilterSeq) return;
          state.workspaceRuns = [...(state.workspaceRuns || []), ...(older.runs || [])];
          $("#runs-list")?.insertAdjacentHTML("beforeend", (older.runs || []).map(runItemHtml).join(""));
          if (!older.next_before) runsMore.hidden = true;
          else runsMore.dataset.before = older.next_before;
        } catch (error) {
          if (token === state.routeToken && filterSeq === listFilterSeq) toast(errorMessage(error), "danger");
        } finally {
          runsMore.disabled = false;
          runsMore.removeAttribute("aria-busy");
        }
      });
    }

    $("#runs-state-filter")?.addEventListener("change", async event => {
      if (!runsList) return;
      const filterSeq = ++listFilterSeq;
      const filter = event.target.value;
      runsList.innerHTML = skeleton();
      if (runsMore) runsMore.hidden = true;
      state.taskRun = null;
      state.taskRunRequest += 1;
      const detail = $("#run-detail");
      if (detail) detail.innerHTML = "";
      try {
        const params = new URLSearchParams({ limit: "20" });
        if (filter) params.set("state", filter);
        const data = await api("/api/client/workspace/runs?" + params);
        if (token !== state.routeToken || filterSeq !== listFilterSeq) return;
        state.workspaceRuns = data.runs || [];
        runsList.innerHTML = state.workspaceRuns.length ? state.workspaceRuns.map(runItemHtml).join("") : emptyState(t("tasks.noRuns"));
        if (runsMore) {
          runsMore.dataset.before = data.next_before || "";
          runsMore.hidden = !data.next_before;
        }
      } catch (error) {
        if (token !== state.routeToken || filterSeq !== listFilterSeq) return;
        runsList.innerHTML = errorBox(t("tasks.runsUnavailable"), "tasks");
      }
    });

    const execList = $("#execution-list");
    if (execList) {
      execList.addEventListener("click", event => {
        const button = event.target.closest("[data-execution]");
        if (button) openExecution(button.dataset.execution);
      });
    }
    const more = $("#executions-more");
    if (more) {
      more.dataset.before = execData.next_before;
      more.addEventListener("click", async () => {
        try {
          const older = await api("/api/client/workspace/executions?limit=20&before=" + encodeURIComponent(more.dataset.before));
          if (token !== state.routeToken) return;
          execList?.insertAdjacentHTML("beforeend", (older.executions || []).map(executionItem).join(""));
          if (!older.next_before) more.remove(); else more.dataset.before = older.next_before;
        } catch (error) { toast(errorMessage(error), "danger"); }
      });
    }
  }

  function executionItem(execution) {
    const meaning = executionStatusNote(execution.status) || execution.status_semantics || "";
    return `<button class="execution-item" type="button" data-execution="${esc(execution.id)}">
      <span class="ex-head"><strong>${esc(execution.kind)}</strong>${badge(execution.status, statusLabel(execution.status))}</span>
      <span class="ex-semantics">${esc(meaning)}</span>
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
      const meaning = executionStatusNote(execution.status) || execution.status_semantics || "";
      const nextAction = execution.next_action ? executionNextLabel(execution.next_action) : t("execution.next.none");
      const approvedHint = execution.status === "awaiting_approval" && state.user?.role === "super_admin"
        ? `<p class="muted small"><a href="/company">${esc(t("execution.note.awaiting_approval"))}</a></p>` : "";
      const receipt = execution.receipt
        ? `<dl class="kv">
            <dt>${esc(t("execution.receiptKind"))}</dt><dd>${esc(receiptKindLabel(execution.receipt.kind))}</dd>
            <dt>${esc(t("execution.receiptSource"))}</dt><dd>${esc(execution.receipt.source || "—")}</dd>
            <dt>${esc(t("execution.receiptVerified"))}</dt><dd>${execution.receipt.verified === true ? esc(t("status.verified")) : esc(t("status.unverified"))}</dd>
            <dt>${esc(t("execution.receiptMeaning"))}</dt><dd>${esc(execution.receipt.meaning || "—")}</dd>
            <dt>ID</dt><dd class="mono ltr">${esc(execution.receipt.id)}</dd>
          </dl>`
        : `<p class="muted">${esc(t("execution.noReceipt"))}</p>`;
      const events = Array.isArray(data.events) ? data.events : [];
      const eventsHtml = events.length
        ? `<ol class="timeline">${events.map(event => `<li data-tone="${tone(event.native_state || "info")}"><strong>${esc(executionEventLabel(event.type))}</strong><small>${esc(fmtTime(event.occurred_at))}</small></li>`).join("")}</ol>`
        : `<p class="muted">${esc(data.events_status === "unavailable" ? t("execution.eventsUnavailable") : data.events_status === "not_retained" ? t("execution.eventsNoneRetained") : t("execution.eventsEmpty"))}</p>`;
      const technical = `<details class="ws-card"><summary>${esc(t("execution.technical"))}</summary>
        <dl class="kv" style="margin-block-start:12px">
          <dt>ID</dt><dd class="mono ltr">${esc(execution.id)}</dd>
          <dt>${esc(t("execution.originalStatus"))}</dt><dd class="mono ltr">${esc(execution.native_status || "—")}</dd>
          <dt>${esc(t("execution.statusSource"))}</dt><dd class="mono ltr">${esc(execution.status_source || "—")}</dd>
          <dt>${esc(t("execution.semanticsRaw"))}</dt><dd>${esc(execution.status_semantics || "—")}</dd>
          <dt>${esc(t("execution.eventsStatus"))}</dt><dd>${esc(eventsStatusLabel(data.events_status) || "—")}</dd>
        </dl>
      </details>`;
      detail.innerHTML = `<article class="ws-card stack">
        <div class="row" style="justify-content:space-between"><h3 style="margin:0">${esc(t("tasks.detail"))}</h3>${badge(execution.status, statusLabel(execution.status))}</div>
        <p class="muted">${esc(meaning)}</p>
        ${approvedHint}
        <dl class="kv">
          <dt>ID</dt><dd class="mono ltr">${esc(execution.id)}</dd>
          <dt>${esc(t("execution.nextAction"))}</dt><dd>${esc(nextAction)}</dd>
          <dt>${esc(t("tasks.links"))}</dt><dd>${execution.links?.parent_execution_id ? `<span class="mono ltr">${esc(execution.links.parent_execution_id)}</span>` : esc(t("none"))}</dd>
          <dt>${esc(t("execution.updated"))}</dt><dd>${esc(fmtTime(execution.updated_at))}</dd>
        </dl>
        <h4 class="section-title">${esc(t("execution.receiptTitle"))}</h4>
        ${receipt}
        <h4 class="section-title">${esc(t("tasks.history"))}</h4>
        ${eventsHtml}
        ${technical}
      </article>`;
      detail.dataset.executionLoaded = execution.id;
    } catch (error) { detail.innerHTML = errorBox(errorMessage(error), "tasks"); }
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

  const sourceStatusLabel = value => value === "available" ? t("status.available")
    : value === "not_authorized" ? t("files.sourceNotAuthorized")
    : t("status.unavailable");

  async function showFiles(_arg, token) {
    setMain(token, skeleton());
    let artifacts = [];
    let truncated = false;
    let sources = null;
    let selectedId = null;
    let detailData = null;
    let detailError = "";
    let cardHtml = null;
    let cardError = false;
    let deliveryOutcome = null;
    let deliveryError = "";

    try {
      const data = await api("/api/client/artifacts?limit=20");
      if (token !== state.routeToken) return;
      artifacts = Array.isArray(data.artifacts) ? data.artifacts : [];
      truncated = data.truncated === true;
      sources = data.sources && typeof data.sources === "object" ? data.sources : null;
      renderPage();
    } catch (error) {
      if (token !== state.routeToken) return;
      setMain(token, `${pageHead(t("files.title"), t("files.subtitle"))}${errorBox(errorMessage(error), "files")}<p class="notice">${esc(t("files.noUpload"))}</p>`);
    }

    function artifactItemHtml(artifact) {
      const canDownload = artifact.retrieval?.available !== false && typeof artifact.retrieval?.href === "string";
      const canPreview = artifact.preview?.available === true;
      const verification = artifact.verification?.status || "unverified";
      const email = Array.isArray(artifact.delivery?.supported) && artifact.delivery.supported.includes("email");
      const source = artifact.source ? `${artifact.source.type}:${artifact.source.id || ""}` : "—";
      return `<article class="list-item artifact-item" data-artifact-id="${esc(artifact.id)}">
        <div class="li-head"><h3>${esc(artifact.title || artifactKindLabel(artifact.kind))}</h3><div class="row">${badge("neutral", artifactKindLabel(artifact.kind))}${badge(verification === "verified" ? "succeeded" : verification, verificationLabel(verification))}</div></div>
        <p>${esc(artifact.mime || "")} · ${num(artifact.size_bytes)} bytes · ${esc(fmtTime(artifact.created_at))}${email ? " · " + esc(t("files.email")) : ""}</p>
        <p class="wrap">${esc(t("files.source"))}: <span class="mono ltr">${esc(source)}</span>${artifact.links?.execution_id ? ` · <span class="mono ltr">${esc(artifact.links.execution_id)}</span>` : ""}</p>
        <p class="mono ltr">${esc(artifact.id)}</p>
        <div class="row">
          <button class="ws-btn" data-size="sm" data-variant="secondary" type="button" data-artifact-open="${esc(artifact.id)}">${esc(t("files.open"))}</button>
          ${canDownload ? `<a class="ws-btn" data-size="sm" data-variant="ghost" href="${esc(artifact.retrieval.href)}" rel="noopener" download>${esc(t("download"))}</a>` : ""}
          ${canPreview ? `<button class="ws-btn" data-size="sm" data-variant="ghost" type="button" data-artifact-preview="${esc(artifact.id)}">${esc(t("preview"))}</button>` : `<span class="faint">${esc(t("files.previewUnavailable"))}</span>`}
        </div>
      </article>`;
    }

    function renderList() {
      const list = $("#artifact-list");
      if (!list) return;
      list.innerHTML = artifacts.length ? artifacts.map(artifactItemHtml).join("") : emptyState(t("files.none"));
      const more = $("#artifact-more");
      if (more) more.hidden = !truncated;
      const note = $("#files-truncated");
      if (note) note.hidden = !truncated;
    }

    function renderPage() {
      if (token !== state.routeToken) return;
      setMain(token, `
        ${pageHead(t("files.title"), t("files.subtitle"))}
        <p class="notice">${esc(t("files.noUpload"))}</p>
        <div class="row files-sources" aria-label="${esc(t("files.sources"))}">
          <strong>${esc(t("files.sources"))}</strong>
          ${sources ? Object.entries(sources).map(([name, value]) => `<span class="ws-chip" data-tone="${value === "available" ? "ok" : "warn"}">${esc(name)}: ${esc(sourceStatusLabel(String(value)))}</span>`).join("") : `<span class="faint">${esc(t("status.unavailable"))}</span>`}
        </div>
        <p class="notice" id="files-truncated" ${truncated ? "" : "hidden"}>${esc(t("files.truncated"))}</p>
        <div class="files-layout">
          <div>
            <div class="list" id="artifact-list">${artifacts.length ? artifacts.map(artifactItemHtml).join("") : emptyState(t("files.none"))}</div>
            <div class="older-row" style="margin-block-start:12px"><button class="ws-btn" data-size="sm" data-variant="ghost" id="artifact-more" type="button" ${truncated ? "" : "hidden"}>${esc(t("loadMore"))}</button></div>
          </div>
          <div id="artifact-detail" class="artifact-detail" aria-live="polite"></div>
        </div>`);
      bindPage();
    }

    function bindPage() {
      $("#artifact-list")?.addEventListener("click", async event => {
        const openButton = event.target.closest("[data-artifact-open]");
        if (openButton) { await openArtifact(openButton.dataset.artifactOpen); return; }
        const previewButton = event.target.closest("[data-artifact-preview]");
        if (previewButton) {
          const id = previewButton.dataset.artifactPreview;
          await openArtifact(id);
          if (selectedId === id && detailData) await loadPreview(id);
        }
      });
      $("#artifact-more")?.addEventListener("click", async () => {
        const button = $("#artifact-more");
        if (!button || button.disabled || !artifacts.length) return;
        const before = Math.min(...artifacts.map(artifact => num(artifact.created_at)));
        if (!Number.isSafeInteger(before) || before <= 0) return;
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        try {
          const data = await api(`/api/client/artifacts?limit=20&before=${before}`);
          if (token !== state.routeToken) return;
          const known = new Set(artifacts.map(artifact => artifact.id));
          const fresh = (data.artifacts || []).filter(artifact => !known.has(artifact.id));
          artifacts = [...artifacts, ...fresh];
          truncated = data.truncated === true && fresh.length > 0;
          if (data.sources && typeof data.sources === "object") sources = data.sources;
          renderList();
        } catch (error) {
          toast(errorMessage(error), "danger");
        } finally {
          if (button.isConnected) { button.disabled = false; button.removeAttribute("aria-busy"); }
        }
      });
      const detailNode = $("#artifact-detail");
      detailNode?.addEventListener("click", event => {
        const previewButton = event.target.closest("[data-artifact-detail-preview]");
        if (previewButton) loadPreview(previewButton.dataset.artifactDetailPreview);
      });
      detailNode?.addEventListener("submit", event => {
        const form = event.target.closest("#artifact-delivery-form");
        if (!form) return;
        event.preventDefault();
        submitDelivery(form, selectedId);
      });
    }

    async function openArtifact(id) {
      selectedId = id;
      detailData = null;
      detailError = "";
      cardHtml = null;
      cardError = false;
      deliveryOutcome = null;
      deliveryError = "";
      renderDetail();
      const detailPromise = api("/api/client/artifacts/" + encodeURIComponent(id));
      const cardPromise = fetch(`/api/client/artifacts/${encodeURIComponent(id)}/card`, { credentials: "same-origin" })
        .then(async response => {
          if (response.status === 401) { location.replace("/login"); throw new ApiError("unauthenticated", 401); }
          if (!response.ok) throw new Error(t("files.cardUnavailable"));
          return response.text();
        });
      const [detailResult, cardResult] = await Promise.allSettled([detailPromise, cardPromise]);
      if (token !== state.routeToken || selectedId !== id) return;
      if (detailResult.status === "fulfilled") detailData = detailResult.value;
      else detailError = errorMessage(detailResult.reason);
      if (cardResult.status === "fulfilled") cardHtml = cardResult.value;
      else cardError = true;
      renderDetail();
    }

    function deliveryOutcomeHtml() {
      if (deliveryError) return `<p class="alert" role="alert">${esc(deliveryError)}</p>`;
      if (!deliveryOutcome) return "";
      const outcome = deliveryOutcome;
      const parts = [
        `<strong>${esc(t("files.emailResult"))}: ${esc(deliveryStateLabel(outcome.state))}</strong>`,
        esc(outcome.provider_accepted ? t("files.providerAccepted") : t("files.providerNotAccepted")),
        esc(outcome.delivery_confirmed ? t("files.deliveryConfirmed") : t("files.deliveryUnconfirmed")),
        outcome.code ? `<span class="mono ltr">${esc(outcome.code)}</span>` : "",
        outcome.retryable ? esc(t("files.retryable")) : "",
      ].filter(Boolean);
      const noteKey = "files.emailNote." + outcome.state;
      const note = DICT[noteKey] ? t(noteKey) : (outcome.note || "");
      return `<div class="delivery-outcome" data-tone="${outcome.state === "accepted" ? "ok" : outcome.retryable ? "warn" : "danger"}">${parts.join(" · ")}${note ? `<p class="faint small">${esc(note)}</p>` : ""}</div>`;
    }

    function renderDetail() {
      const node = $("#artifact-detail");
      if (!node) return;
      if (!selectedId) { node.innerHTML = ""; return; }
      if (detailError) { node.innerHTML = errorBox(detailError, "files"); return; }
      if (!detailData) { node.innerHTML = skeleton(); return; }
      const artifact = detailData.artifact;
      const verification = artifact.verification?.status || "unverified";
      const canDownload = artifact.retrieval?.available !== false && typeof artifact.retrieval?.href === "string";
      const canPreview = artifact.preview?.available === true;
      const emailSupported = Array.isArray(artifact.delivery?.supported) && artifact.delivery.supported.includes("email");
      const deliveryHtml = !emailSupported
        ? `<p class="notice">${esc(t("files.emailUnavailable"))}</p>`
        : `<form class="ws-card delivery-form" id="artifact-delivery-form">
            <h4 class="section-title">${esc(t("files.email"))}</h4>
            ${artifact.delivery?.note ? `<p class="faint small">${esc(artifact.delivery.note)}</p>` : ""}
            <div class="form-grid">
              <label class="field">${esc(t("files.emailTo"))}<input name="to" type="email" dir="ltr" autocomplete="email" required placeholder="name@example.com"></label>
              <label class="field">${esc(t("files.emailSubject"))}<input name="subject" type="text" maxlength="180" autocomplete="off"></label>
              <div class="row"><button class="ws-btn" data-variant="secondary" type="submit">${esc(t("files.emailSend"))}</button></div>
            </div>
            <div id="delivery-result" role="status" aria-live="polite">${deliveryOutcomeHtml()}</div>
          </form>`;
      node.innerHTML = `<article class="ws-card stack artifact-detail-card" data-artifact-id="${esc(artifact.id)}">
        <div class="row" style="justify-content:space-between">
          <div><h3 style="margin:0">${esc(artifact.title || artifactKindLabel(artifact.kind))}</h3><p class="muted small">${esc(artifactKindLabel(artifact.kind))} · ${esc(artifact.mime || "")}</p></div>
          <div class="row">${badge(verification === "verified" ? "succeeded" : verification, verificationLabel(verification))}</div>
        </div>
        <div class="row">
          ${canDownload ? `<a class="ws-btn" data-size="sm" data-variant="secondary" href="${esc(artifact.retrieval.href)}" rel="noopener" download>${esc(t("download"))}</a>` : `<span class="faint">${esc(t("status.unavailable"))}</span>`}
          ${canPreview ? `<button class="ws-btn" data-size="sm" data-variant="ghost" type="button" data-artifact-detail-preview="${esc(artifact.id)}">${esc(t("preview"))}</button>` : `<span class="faint">${esc(t("files.previewUnavailable"))}</span>`}
        </div>
        <dl class="kv">
          <dt>ID</dt><dd class="mono ltr">${esc(artifact.id)}</dd>
          <dt>${esc(t("files.source"))}</dt><dd>${esc(artifact.source?.type || "")} · <span class="mono ltr">${esc(artifact.source?.id || "")}</span></dd>
          <dt>${esc(t("files.checksum"))}</dt><dd class="mono ltr">${esc(artifact.checksum?.algorithm || "sha-256")}: ${esc(artifact.checksum?.value || "")}</dd>
          <dt>${esc(t("files.verification"))}</dt><dd>${esc(verificationLabel(verification))} · ${esc(fmtTime(artifact.verification?.checked_at))}</dd>
          <dt>${esc(t("tasks.links"))}</dt><dd class="mono ltr">${esc(artifact.links?.execution_id || t("none"))}</dd>
          <dt>${esc(t("files.email"))}</dt><dd>${emailSupported ? esc(t("status.available")) : esc(t("files.emailUnavailable"))}</dd>
        </dl>
        <div class="artifact-card-preview">
          <h4 class="section-title">${esc(t("files.card"))}</h4>
          ${cardError ? `<p class="faint" role="status">${esc(t("files.cardUnavailable"))}</p>` : cardHtml !== null ? `<iframe class="artifact-frame" sandbox="" referrerpolicy="no-referrer" title="${esc(t("files.card"))} — ${esc(artifact.title || "")}" srcdoc="${esc(cardHtml)}"></iframe>` : skeleton()}
        </div>
        <div id="artifact-preview-region"></div>
        <div id="artifact-delivery-region">${deliveryHtml}</div>
      </article>`;
    }

    async function loadPreview(id) {
      const region = $("#artifact-preview-region");
      if (!region || selectedId !== id) return;
      region.innerHTML = skeleton();
      try {
        const response = await fetch(`/api/client/artifacts/${encodeURIComponent(id)}/preview`, { credentials: "same-origin" });
        if (response.status === 401) { location.replace("/login"); throw new ApiError("unauthenticated", 401); }
        if (!response.ok) throw new Error(t("files.previewUnavailable"));
        const type = (response.headers.get("Content-Type") || "").toLowerCase();
        const text = await response.text();
        if (selectedId !== id || token !== state.routeToken) return;
        region.innerHTML = `<div class="artifact-preview-head"><h4 class="section-title">${esc(t("files.previewTitle"))}</h4><button class="ws-btn" data-size="sm" data-variant="ghost" type="button" id="close-artifact-preview">${esc(t("close"))}</button></div><div class="artifact-preview-host"></div>`;
        const host = region.querySelector(".artifact-preview-host");
        if (type.includes("html") || detailData?.artifact?.preview?.mode === "sandboxed_html") {
          const frame = document.createElement("iframe");
          frame.className = "artifact-frame";
          frame.setAttribute("sandbox", "");
          frame.setAttribute("referrerpolicy", "no-referrer");
          frame.title = t("files.previewTitle") + " — " + String(detailData?.artifact?.title || id);
          frame.srcdoc = text;
          host?.append(frame);
        } else {
          const pre = document.createElement("pre");
          pre.className = "artifact-text-preview";
          pre.setAttribute("dir", "auto");
          pre.textContent = text;
          host?.append(pre);
        }
        $("#close-artifact-preview")?.addEventListener("click", () => { region.innerHTML = ""; });
      } catch (error) {
        if (selectedId === id) region.innerHTML = `<p class="alert" role="alert">${esc(errorMessage(error))}</p>`;
      }
    }

    async function submitDelivery(form, artifactId) {
      if (!artifactId) return;
      const data = new FormData(form);
      const to = String(data.get("to") || "").trim();
      const subject = String(data.get("subject") || "").trim();
      if (!to) { form.querySelector('input[name="to"]')?.focus(); return; }
      const button = form.querySelector('button[type="submit"]');
      const result = $("#delivery-result");
      deliveryOutcome = null;
      deliveryError = "";
      if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
      if (result) result.innerHTML = `<p class="muted" role="status">${esc(t("files.emailSending"))}</p>`;
      try {
        const response = await fetch(`/api/client/artifacts/${encodeURIComponent(artifactId)}/deliver`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ channel: "email", to, ...(subject ? { subject } : {}) }),
        });
        if (response.status === 401) { location.replace("/login"); return; }
        const type = (response.headers.get("Content-Type") || "").toLowerCase();
        const payload = type.includes("application/json") ? await response.json().catch(() => null) : null;
        if (payload?.delivery && typeof payload.delivery === "object") {
          deliveryOutcome = payload.delivery;
        } else {
          const serverError = payload && typeof payload.error === "string" ? payload.error : "";
          deliveryError = serverError || (response.ok ? t("files.emailError") : `${t("files.emailError")} (${response.status})`);
        }
        if (result) result.innerHTML = deliveryOutcomeHtml();
      } catch {
        deliveryError = t("files.emailNetwork");
        if (result) result.innerHTML = deliveryOutcomeHtml();
      } finally {
        if (button) { button.disabled = false; button.removeAttribute("aria-busy"); }
      }
    }
  }

  // --- Tools, skills, agents ----------------------------------------------

  async function loadCatalog() {
    if (state.catalog) return state.catalog;
    state.catalog = await api("/api/client/workspace/catalog");
    state.catalogUnavailable = false;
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
    const skills = Array.isArray(catalog.skills) ? catalog.skills : [];
    setMain(token, `${pageHead(t("skills.title"), t("skills.subtitle"))}<div class="list">${skills.length ? skills.map(skill => `<article class="list-item"><div class="li-head"><h3>${esc(skill.label)}</h3><div class="row">${badge(skill.available ? "available" : skill.status)}${skill.available ? `<button class="ws-btn" data-size="sm" data-variant="secondary" type="button" data-start-skill="${esc(skill.id)}" data-skill-label="${esc(skill.label)}">${esc(t("skills.start"))}</button>` : ""}</div></div><p class="mono ltr">${esc(skill.id)}</p><p class="muted small">${esc(skill.available ? t("skills.startHint") : t("skills.unavailableHint"))}</p></article>`).join("") : emptyState(t("empty"))}</div>`);
    main().querySelectorAll("[data-start-skill]").forEach(button => button.addEventListener("click", () => {
      const label = button.dataset.skillLabel || button.dataset.startSkill || "";
      const prompt = state.lang === "ar"
        ? `ابدأ مهارة «${label}» وساعدني في تنفيذها.`
        : `Start the "${label}" skill and help me run it.`;
      startPrefilledChat(prompt);
    }));
  }

  async function showAgents(_arg, token) {
    setMain(token, skeleton());
    const catalog = await loadCatalog();
    if (token !== state.routeToken) return;
    const agents = Array.isArray(catalog.agents) ? catalog.agents : [];
    setMain(token, `${pageHead(t("agents.title"), t("agents.subtitle"))}<div class="card-grid">${agents.map(agent => `<article class="ws-card"><div class="row" style="justify-content:space-between"><h3>${esc(agent.label[state.lang] || agent.label.ar)}</h3>${badge(agent.status, agent.status === "available" ? t("status.available") : t("status.unavailable"))}</div><p>${esc(agent.purpose[state.lang] || agent.purpose.ar)}</p><dl class="kv" style="margin-block-start:10px"><dt>${esc(t("agents.runtime"))}</dt><dd class="mono ltr">${esc(agent.runtime)}</dd><dt>${esc(t("agents.delegation"))}</dt><dd class="mono ltr">${esc(agent.delegation)}</dd>${agent.reason ? `<dt>${esc(t("status.unavailable"))}</dt><dd>${esc(agentReasonLabel(agent.reason))} · <span class="mono ltr">${esc(agent.reason)}</span></dd>` : ""}</dl>${agent.status === "available" ? `<div class="row" style="margin-block-start:10px"><button class="ws-btn" data-size="sm" data-variant="secondary" type="button" data-start-agent="${esc(agent.id)}" data-agent-label="${esc(agent.label[state.lang] || agent.label.ar)}">${esc(t("agents.start"))}</button></div>` : ""}</article>`).join("")}</div>`);
    main().querySelectorAll("[data-start-agent]").forEach(button => button.addEventListener("click", () => {
      const label = button.dataset.agentLabel || button.dataset.startAgent || "";
      const prompt = state.lang === "ar"
        ? `${t("agents.startPrompt")} (${label})`
        : `${t("agents.startPrompt")} (${label})`;
      startPrefilledChat(prompt, button.dataset.startAgent);
    }));
  }

  // --- Memory -------------------------------------------------------------

  async function showMemory(_arg, token) {
    setMain(token, skeleton());
    const [conversations, policy] = await Promise.all([
      api("/api/client/workspace/conversations?limit=50"),
      api("/api/client/workspace/memory/policy").catch(() => null),
    ]);
    if (token !== state.routeToken) return;
    const owner = state.user?.role === "super_admin";
    const scopes = ["global", "owner", "tenant", "customer", "task"];
    const classNames = classes => (Array.isArray(classes) ? classes.map(value => memoryClassLabel(value)).join("، ") : "—");
    const policyHtml = policy && Array.isArray(policy.classes)
      ? `<p class="muted">${esc(t("memory.policyIntro"))}</p>
        <dl class="kv">${scopes.map(scope => `<dt>${esc(t("memory." + scope))}</dt><dd>${esc(t("memory.scope." + scope + "Desc"))}<br><span class="faint">${esc(classNames(policy.classes.filter(item => Array.isArray(item.scopes) && item.scopes.includes(scope)).map(item => item.class)))}</span></dd>`).join("")}</dl>
        <h4 class="section-title" style="margin-block-start:14px">${esc(t("memory.policyPrecedence"))}</h4>
        <p class="small">${esc((Array.isArray(policy.precedence) ? policy.precedence : []).map(value => memoryClassLabel(value)).join(" ← "))}</p>
        <h4 class="section-title" style="margin-block-start:14px">${esc(t("memory.classLabel"))}</h4>
        <dl class="kv">${policy.classes.map(item => `<dt>${esc(memoryClassLabel(item.class))}</dt><dd>${esc(t("memory.retentionDays"))}: ${esc(item.retention_days == null ? "—" : String(item.retention_days))}${item.revalidate_after_days != null ? ` · ${esc(t("memory.revalidateAfter"))}: ${esc(String(item.revalidate_after_days))}` : ""}</dd>`).join("")}</dl>
        <p class="faint" style="margin-block-start:12px">${esc(t("memory.policyRetention"))}</p>`
      : `<p class="muted">${esc(t("memory.policyUnavailable"))}</p>`;
    setMain(token, `
      ${pageHead(t("memory.title"), t("memory.subtitle"))}
      <details class="ws-card" style="margin-block-end:12px"><summary>${esc(t("memory.policyTitle"))}</summary><div style="margin-block-start:12px">${policyHtml}</div></details>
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
      list.innerHTML = state.memory.length ? state.memory.map(memory => `<article class="list-item"><div class="li-head"><h3>${esc(t("memory." + memory.scope))}</h3><div class="row">${badge(memory.scope === "global" ? "available" : "neutral", memory.scope)}<button class="ws-btn" data-size="sm" data-variant="danger" type="button" data-memory-delete="${esc(memory.id)}">${esc(t("delete"))}</button></div></div><p>${esc(memory.content)}</p><p class="muted small">${esc(memoryClassLabel(memory.memory_class))}${memory.needs_revalidation ? ` · ${esc(t("memory.needsRevalidation"))}` : ""} · ${esc(fmtTime(memory.updated_at))}</p><p class="mono ltr">${esc(memory.id)} · ${esc(memory.kind)}</p></article>`).join("") : emptyState(t("memory.empty"));
      $("#memory-more").hidden = !state.memoryBefore;
      list.querySelectorAll("[data-memory-delete]").forEach(button => button.addEventListener("click", async () => {
        if (!confirm(t("confirmDelete"))) return;
        try {
          const result = await api("/api/client/workspace/memory/" + encodeURIComponent(button.dataset.memoryDelete), { method: "DELETE" });
          const receiptId = result && result.receipt && result.receipt.id;
          toast(receiptId ? t("memory.deleted") + " · " + t("receipt") + ": " + receiptId : t("memory.deleted"), "ok");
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
        <article class="ws-card"><h3>${esc(t("settings.api"))}</h3><ul class="mono ltr" style="margin:0;padding-inline-start:18px;font-size:var(--ws-text-xs)"><li>/api/client/workspace/home</li><li>/api/client/workspace/conversations</li><li>/api/client/workspace/runs</li><li>/api/client/workspace/runs/:id/events</li><li>/api/client/workspace/runs/:id/history</li><li>/api/client/workspace/memory</li><li>/api/client/workspace/catalog</li><li>/api/client/knowledge</li><li>/api/client/search</li><li>/api/client/artifacts</li></ul></article>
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
      if (sidebar?.classList.contains("open")) closeSidebar(true);
      else openSidebar();
    });
    document.addEventListener("keydown", event => {
      const sidebar = $("#sidebar");
      if (!sidebar?.classList.contains("open") || !isMobileNav()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeSidebar(true);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...sidebar.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')];
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    window.addEventListener("resize", () => {
      if (!isMobileNav()) {
        main()?.removeAttribute("inert");
        const sidebar = $("#sidebar");
        sidebar?.classList.remove("open");
        $("#menu-toggle")?.setAttribute("aria-expanded", "false");
      }
    });
    window.addEventListener("hashchange", route);
    document.addEventListener("click", event => {
      const retry = event.target.closest("[data-retry]");
      if (!retry) return;
      if (retry.dataset.retry === state.view) route();
      else navigate(retry.dataset.retry);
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
