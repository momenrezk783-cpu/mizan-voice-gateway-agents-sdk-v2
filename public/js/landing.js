/* Faithful browser ports of src/lib/workspace-contract.ts (mizan.workspace.v1)
   + bilingual labels from workspace-executions.js and workspace-app.js. */
const WORKSPACE_CONTRACT = "mizan.workspace.v1";
const WORKSPACE_KINDS = ["message", "task", "request", "booking", "owner_action"];
const WORKSPACE_KIND_SOURCES = {
  message: "customer_messages",
  task: "company_tasks",
  request: "client_queries",
  booking: "booking_operations",
  owner_action: "owner_business_actions"
};
const WORKSPACE_STATUSES = [
  "queued", "running", "awaiting_approval", "awaiting_delivery", "succeeded",
  "failed", "cancelled", "uncertain", "blocked", "closed"
];
const WORKSPACE_STATUS_SEMANTICS = {
  queued: "Recorded and waiting for a worker or the tenant team. Nothing external has run.",
  running: "A worker holds it and is doing the work now.",
  awaiting_approval: "A human decision is required before it can continue.",
  awaiting_delivery: "Prepared or approved locally; external delivery is not recorded as complete.",
  succeeded: "The source recorded a terminal success and a verified receipt exists. The receipt's kind says exactly what was verified.",
  failed: "Terminal failure with no verified result.",
  cancelled: "Withdrawn or rejected; nothing further will run.",
  uncertain: "An external attempt may have happened, or the recorded state cannot be verified. Do not retry blindly; reconcile first.",
  blocked: "Cannot proceed until configuration or input is fixed.",
  closed: "Manually closed without a verified external result."
};
const WORKSPACE_RECEIPT_KINDS = ["provider_receipt", "delivery_receipt", "calendar_confirmation", "crm_export", "desk_export"];
const WORKSPACE_ID_PATTERN = /^[a-z_]{2,20}:[A-Za-z0-9_.:-]{1,160}$/u;

function workspaceId(kind, sourceId) {
  const id = `${kind}:${sourceId}`;
  if (!WORKSPACE_ID_PATTERN.test(id)) throw new Error("Workspace id is invalid");
  return id;
}
function parseWorkspaceId(value) {
  if (typeof value !== "string" || !WORKSPACE_ID_PATTERN.test(value)) return null;
  const i = value.indexOf(":");
  const kind = value.slice(0, i);
  if (!WORKSPACE_KINDS.includes(kind)) return null;
  return { kind, sourceId: value.slice(i + 1) };
}
function taskWorkspaceLink(sourceId) {
  const v = String(sourceId ?? "").trim();
  return v && WORKSPACE_ID_PATTERN.test(`task:${v}`) ? `task:${v}` : null;
}
function workspaceReceipt(kind, id, source, meaning) {
  const value = String(id ?? "").trim();
  if (!value || value.length > 200) throw new Error("Workspace receipt id is invalid");
  return { kind, id: value, verified: true, source, meaning };
}
function makeExecution(input) {
  const t = v => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
  return {
    contract: WORKSPACE_CONTRACT,
    id: workspaceId(input.kind, input.sourceId),
    kind: input.kind,
    tenant_scope: input.tenantScope,
    status: input.status,
    native_status: input.nativeStatus,
    status_source: input.statusSource,
    status_semantics: input.semantics,
    receipt: input.receipt ?? null,
    interaction: input.interaction ?? null,
    customer_linked: input.customerLinked ?? null,
    created_at: t(input.createdAt),
    updated_at: t(input.updatedAt),
    next_action: input.nextAction ?? "none",
    links: {
      parent_execution_id: input.links?.parent_execution_id ?? null,
      trace_id: input.links?.trace_id ?? null,
      artifact_ids: input.links?.artifact_ids ?? []
    },
    extensions: input.extensions ?? {}
  };
}
function mapMessageExecution(row) {
  const receipt = row.state === "accepted" && String(row.receipt_id ?? "").trim()
    ? workspaceReceipt("provider_receipt", String(row.receipt_id), "customer_messages.receipt_id",
      "The provider accepted the reply. Recipient delivery is not proven by this receipt.") : null;
  let status, semantics, next;
  switch (row.state) {
    case "queued": status = "queued"; semantics = "Waiting for a worker to draft the reply."; next = "none"; break;
    case "drafting": status = "running"; semantics = "A worker is drafting the reply."; next = "none"; break;
    case "review": status = "awaiting_approval"; semantics = "Needs a human decision before anything is sent."; next = "review"; break;
    case "sending": status = "running"; semantics = "The reply is being sent. It must not be sent twice."; next = "none"; break;
    case "accepted":
      status = receipt ? "succeeded" : "uncertain";
      semantics = receipt ? "The provider accepted the reply. Delivery to the recipient is not proven."
        : "The source marks the reply accepted without a provider receipt; delivery is unproven.";
      next = receipt ? "none" : "reconcile"; break;
    case "uncertain": status = "uncertain"; semantics = "A send may have happened. Reconcile with the channel before retrying."; next = "reconcile"; break;
    case "closed": status = "closed"; semantics = "Followed up locally. No verified delivery is recorded."; next = "none"; break;
    default: status = "uncertain"; semantics = "Unknown native state; no conclusion is drawn."; next = "reconcile";
  }
  return makeExecution({
    tenantScope: row.tenant_slug, kind: "message", sourceId: row.id, nativeStatus: row.state,
    statusSource: "customer_messages.state", status, semantics, receipt,
    interaction: { kind: "message_thread", id: row.thread_id }, customerLinked: true,
    createdAt: row.received_at, updatedAt: row.updated_at, nextAction: next
  });
}
function mapTaskExecution(row) {
  const receipt = row.state === "published" && String(row.delivery_id ?? "").trim()
    ? workspaceReceipt("delivery_receipt", String(row.delivery_id), "company_tasks.delivery_id",
      "The provider returned this delivery id for the publication.") : null;
  let status, semantics, next;
  switch (row.state) {
    case "queued": status = "queued"; semantics = "Waiting for an executor."; next = "none"; break;
    case "running": status = "running"; semantics = "An executor is working on it."; next = "none"; break;
    case "review": status = "awaiting_approval"; semantics = "The draft is ready and needs a human decision."; next = "review"; break;
    case "approved": status = "awaiting_delivery"; semantics = "Approved locally. Nothing proves external delivery yet."; next = "none"; break;
    case "publishing": status = "running"; semantics = "Publication is in progress."; next = "none"; break;
    case "published":
      status = receipt ? "succeeded" : "uncertain";
      semantics = receipt ? "Published with a delivery receipt." : "Marked published without a delivery receipt; delivery is unproven.";
      next = receipt ? "none" : "reconcile"; break;
    case "check_delivery": status = "uncertain"; semantics = "The delivery outcome is unknown; reconcile with the provider."; next = "reconcile"; break;
    case "blocked": status = "blocked"; semantics = "Cannot proceed until the executor or input is fixed."; next = "follow_up"; break;
    case "rejected": status = "cancelled"; semantics = "Rejected by a reviewer; it will not run."; next = "none"; break;
    case "failed": status = "failed"; semantics = "Execution failed; no verified result is recorded."; next = "none"; break;
    default: status = "uncertain"; semantics = "Unknown native state; no conclusion is drawn."; next = "reconcile";
  }
  return makeExecution({
    tenantScope: row.tenant_slug, kind: "task", sourceId: row.id, nativeStatus: row.state,
    statusSource: "company_tasks.state", status, semantics, receipt,
    createdAt: row.created_at, updatedAt: row.touched, nextAction: next,
    links: { parent_execution_id: taskWorkspaceLink(row.parent_id) }
  });
}
function mapRequestExecution(row) {
  let status, semantics, next = "none";
  switch (row.status) {
    case "open": status = "queued"; semantics = "Recorded locally and waiting for the tenant team."; break;
    case "in_progress": status = "running"; semantics = "The tenant team is working on it."; break;
    case "responded": status = "closed"; semantics = "A local response is recorded. External delivery is not proven."; break;
    case "closed": status = "closed"; semantics = "Closed locally. External delivery is not proven."; break;
    case "cancelled": status = "cancelled"; semantics = "Cancelled; nothing further will run."; break;
    default: status = "uncertain"; semantics = "Unknown native status; no conclusion is drawn."; next = "reconcile";
  }
  return makeExecution({
    tenantScope: row.tenant_id, kind: "request", sourceId: row.id, nativeStatus: row.status,
    statusSource: "client_queries.status", status, semantics,
    interaction: row.session_id ? { kind: "call", id: row.session_id } : null,
    customerLinked: row.phone_key === undefined || row.phone_key === null ? null : true,
    createdAt: row.created_at, updatedAt: row.updated_at, nextAction: next
  });
}
function mapBookingExecution(row) {
  const receipt = row.status === "confirmed" && String(row.external_id ?? "").trim()
    ? workspaceReceipt("calendar_confirmation", String(row.external_id), "booking_operations.external_id",
      "The calendar provider returned this booking id. It is an external confirmation, not a Mizan promise.") : null;
  const status = receipt ? "succeeded" : row.status === "cancelled" ? "cancelled" : row.status === "failed" ? "failed" : "uncertain";
  const semantics = receipt ? "The calendar provider confirmed the booking."
    : row.status === "confirmed" ? "Marked confirmed without a provider booking id; confirmation is unproven."
    : row.status === "cancelled" ? "A verified resolution says this booking was withdrawn; no external booking is asserted."
    : row.status === "failed" ? "A verified resolution says this booking failed; no external booking is asserted."
    : "A booking attempt has no provider confirmation recorded. It may be in flight or ambiguous; reconcile before retrying.";
  return makeExecution({
    tenantScope: row.tenant_slug, kind: "booking", sourceId: row.idempotency_key,
    nativeStatus: row.status, statusSource: "booking_operations.status", status, semantics, receipt,
    interaction: { kind: "call", id: row.session_id }, createdAt: row.created_at, updatedAt: row.created_at,
    nextAction: receipt ? "none" : "reconcile"
  });
}
function mapOwnerActionExecution(row, now = Math.floor(Date.now() / 1000)) {
  const receipt = row.state === "confirmed" && String(row.verified_receipt ?? "").trim()
    ? workspaceReceipt(row.service === "desk" ? "desk_export" : "crm_export", String(row.verified_receipt), "provider_receipt.external_id",
      "A confirmed provider export matches this action. It proves the provider record, not the customer's response.") : null;
  let status, semantics, next;
  switch (row.state) {
    case "awaiting_confirmation":
      if (row.expires_at > now) { status = "awaiting_approval"; semantics = "Waiting for the owner's explicit approval."; next = "review"; }
      else { status = "failed"; semantics = "Approval expired before execution; this action did not write externally."; next = "follow_up"; }
      break;
    case "cancelled": status = "cancelled"; semantics = "Cancelled; no external write was attempted."; next = "none"; break;
    case "executing": status = "running"; semantics = "The approved external write is in progress."; next = "none"; break;
    case "confirmed":
      status = receipt ? "succeeded" : "uncertain";
      semantics = receipt ? "The provider receipt is confirmed." : "Marked confirmed without a matching provider receipt; verify before trusting it.";
      next = receipt ? "none" : "reconcile"; break;
    case "unconfirmed": status = "uncertain"; semantics = "The external write may have happened. Reconcile the provider receipt before retrying."; next = "reconcile"; break;
    case "failed": status = "failed"; semantics = "The action failed; no verified result is recorded."; next = "none"; break;
    default: status = "uncertain"; semantics = "Unknown native state; no conclusion is drawn."; next = "reconcile";
  }
  return makeExecution({
    tenantScope: row.tenant_slug, kind: "owner_action", sourceId: row.id, nativeStatus: row.state,
    statusSource: "owner_business_actions.state", status, semantics, receipt,
    interaction: { kind: "call", id: row.session_id }, createdAt: row.created_at, updatedAt: row.updated_at, nextAction: next
  });
}
function auditEventType(nativeState) {
  switch (nativeState) {
    case "queued": return "execution.queued";
    case "running": case "publishing": return "execution.running";
    case "review": return "execution.awaiting_approval";
    case "approved": return "execution.awaiting_delivery";
    case "check_delivery": return "execution.uncertain";
    case "blocked": return "execution.blocked";
    case "rejected": return "execution.cancelled";
    case "failed": return "execution.failed";
    default: return "execution.state_changed";
  }
}
function mapTaskAuditEvent(taskId, row) {
  return {
    contract: WORKSPACE_CONTRACT,
    execution_id: workspaceId("task", taskId),
    event_id: `audit:${row.seq}`,
    type: auditEventType(row.state),
    native_state: row.state,
    occurred_at: row.at,
    actor_scope: row.actor ? "member" : "system",
    extensions: { source: "company_audit" }
  };
}

const L = {
  kind: {
    message: { ar: "رسالة", en: "Message", pluralAr: "الرسائل", pluralEn: "Messages", color: "#2563a8", bg: "#ebf3fc" },
    task: { ar: "مهمة", en: "Task", pluralAr: "المهام", pluralEn: "Tasks", color: "#6750a4", bg: "#f1eefb" },
    request: { ar: "طلب", en: "Request", pluralAr: "الطلبات", pluralEn: "Requests", color: "#0f766e", bg: "#e7f6f3" },
    booking: { ar: "حجز", en: "Booking", pluralAr: "الحجوزات", pluralEn: "Bookings", color: "#b96a0b", bg: "#fff4df" },
    owner_action: { ar: "إجراء المالك", en: "Owner action", pluralAr: "إجراءات المالك", pluralEn: "Owner actions", color: "#b42318", bg: "#fdecea" }
  },
  status: {
    queued: { ar: "قيد الانتظار", en: "Queued", tone: "queued" },
    running: { ar: "جارٍ التنفيذ", en: "Running", tone: "running" },
    awaiting_approval: { ar: "بانتظار الموافقة", en: "Awaiting approval", tone: "awaiting_approval" },
    awaiting_delivery: { ar: "بانتظار التسليم", en: "Awaiting delivery", tone: "awaiting_delivery" },
    succeeded: { ar: "ناجح", en: "Succeeded", tone: "succeeded" },
    failed: { ar: "فشل", en: "Failed", tone: "failed" },
    cancelled: { ar: "ملغي", en: "Cancelled", tone: "cancelled" },
    uncertain: { ar: "غير مؤكد", en: "Uncertain", tone: "uncertain" },
    blocked: { ar: "متوقف", en: "Blocked", tone: "blocked" },
    closed: { ar: "مغلق", en: "Closed", tone: "closed" }
  },
  semanticsAr: {
    queued: "مسجّل وينتظر منفّذًا أو فريق المنشأة. لم يُنفَّذ شيء خارجي بعد.",
    running: "يمسك به منفّذ ويعمل عليه الآن؛ لا نتيجة نهائية مؤكدة بعد.",
    awaiting_approval: "مطلوب قرار بشري قبل أن يتكمل التنفيذ. لا يُسلَّم شيء قبل هذا القرار.",
    awaiting_delivery: "مُعدّ أو معتمد محليًا؛ التسليم الخارجي غير مسجّل كمكتمل.",
    succeeded: "سجّل المصدر نجاحًا نهائيًا ويوجد إيصال موثّق. نوع الإيصال يحدد بالضبط ما تم التحقق منه.",
    failed: "فشل نهائي بدون نتيجة موثّقة.",
    cancelled: "سُحب أو رُفض؛ لن يعمل أي شيء بعد الآن.",
    uncertain: "ربما حدثت محاولة خارجية، أو الحالة المسجّلة غير قابلة للتحقق. لا تعِد عميانًا؛ طابِق أولًا.",
    blocked: "لا يمكن المتابعة حتى يُصلَح إعداد أو إدخال ناقص.",
    closed: "أُغلق يدويًا بدون نتيجة خارجية موثّقة."
  },
  next: {
    none: { ar: "لا إجراء مطلوب", en: "No action required" },
    review: { ar: "مراجعة واعتماد أو رفض", en: "Review and approve or reject" },
    reconcile: { ar: "تحقق من النتيجة لدى المزوّد قبل الإعادة", en: "Reconcile with the provider before retrying" },
    follow_up: { ar: "متابعة العائق أو السبب", en: "Follow up on the blocker" }
  },
  receipt: {
    provider_receipt: { ar: "إيصال مزوّد", en: "Provider receipt",
      provesAr: "أن مزوّد المراسلة قبل الرسالة وسجّل معرّف الإيصال (customer_messages.receipt_id).",
      notAr: "لا يثبت وصول الرسالة إلى جهاز المستلم أو قراءتها.",
      provesEn: "The messaging provider accepted the reply (customer_messages.receipt_id).",
      notEn: "It does NOT prove delivery to the recipient's device or that it was read." },
    delivery_receipt: { ar: "إيصال تسليم", en: "Delivery receipt",
      provesAr: "أن مزوّد النشر أعاد معرّف هذا التسليم للمهمة.",
      notAr: "لا يثبت تفاعل الجمهور أو ظهور النشر النهائي خارج نطاق ما سجّله المزوّد.",
      provesEn: "The publication provider returned this delivery id for the task.",
      notEn: "It does not prove audience engagement or downstream platform rendering beyond the recorded delivery." },
    calendar_confirmation: { ar: "تأكيد تقويم", en: "Calendar confirmation",
      provesAr: "أن مزوّد التقويم أعاد معرّف حجز يؤكد وجود الموعد لديه.",
      notAr: "هو تأكيد من المزوّد الخارجي وليس وعدًا من ميزان ولا دليل حضور العميل.",
      provesEn: "The external calendar provider returned a booking id confirming the booking.",
      notEn: "It is a provider confirmation, not a Mizan promise or proof the attendee attended." },
    crm_export: { ar: "تصدير CRM", en: "CRM export receipt",
      provesAr: "وجود إيصال مزود مؤكد مطابق لهذا الإجراء يثبت سجل المزوّد.",
      notAr: "لا يثبت استجابة العميل أو إتمامه الخطوة التالية.",
      provesEn: "A confirmed provider receipt record matches this action (verified_receipt), proving the provider record.",
      notEn: "It proves the provider record, not the customer's response or follow-through." },
    desk_export: { ar: "تصدير Desk", en: "Desk export receipt",
      provesAr: "وجود إيصال تصدير مؤكد مطابق للمرجع verified_receipt الخاص بهذا الإجراء.",
      notAr: "لا يثبت حلّ التذكرة أو استلام العميل لإشعار نهائي.",
      provesEn: "A confirmed provider export receipt matches this action's verified_receipt.",
      notEn: "It proves the desk record exists at the provider, not resolution or customer acknowledgement." }
  },
  operatorRule: {
    queued: { ar: "آمن للانتظار: لم يُنفَّذ شيء خارجي. لا تدخل بشري مطلوب إلا إذا توقفت الطابور.", en: "Safe to wait. Nothing external has run. No human action unless the queue is stalled." },
    running: { ar: "لا تُنشئ نسخة مكررة: منفّذ يعمل الآن. راقب التتبّع ولا تبدأ تشغيلًا ثانيًا.", en: "Do not duplicate. A worker is active. Watch its trace instead of starting a second run." },
    awaiting_approval: { ar: "قرار بشري مطلوب: راجع المسودة أو الإجراء المقترح. لإجراءات المالك افحص وقت انتهاء الموافقة.", en: "Human decision needed. Review the draft or proposed write; for owner actions check expiry." },
    awaiting_delivery: { ar: "اعتماد محلي فقط: لا تعتبره تسليمًا خارجيًا؛ الدليل الخارجي غير مسجّل بعد.", en: "Approved locally only. Delivery is not recorded as complete; do not treat approval as proof." },
    succeeded: { ar: "اقرأ نوع الإيصال: نجاح موثّق بإيصال، لكن الإيصال يثبت فقط معناه المحدد.", en: "Check receipt kind. Verified receipt exists, but it proves only its stated meaning." },
    failed: { ar: "فشل نهائي بلا نتيجة موثّقة: راجع السبب (مثل انتهاء المهلة أو خطأ الكتابة) قبل عمل جديد.", en: "Terminal, unverified. Review the reason before starting fresh work." },
    cancelled: { ar: "توقف نهائي: سُحب أو رُفض ولن يكمل. لا شيء يحتاج إعادة إرسال.", en: "Stopped. Withdrawn or rejected; nothing further will run." },
    uncertain: { ar: "طابِق أولًا — لا إعادة عمياء: قد يكون الأثر الخارجي حدث بالفعل. تحقق من المزوّد قبل أي محاولة جديدة.", en: "Reconcile first — never blind-retry. An external side effect may already exist." },
    blocked: { ar: "أصلح العائق: لا يتقدّم العمل حتى تُستكمل الإعدادات أو المدخلات الناقصة ثم تتم المتابعة.", en: "Fix input or configuration. Work cannot proceed until the blocker is resolved." },
    closed: { ar: "إغلاق محلي: أُغلق أو رُدّ عليه محليًا بلا إثبات تسليم خارجي.", en: "Closed locally. No verified external delivery is asserted." }
  }
};

(() => {
  "use strict";
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const LANG_KEY = "mizan-workspace-lang";
  const THEME_KEY = "mizan-workspace-theme";
  let lang = localStorage.getItem(LANG_KEY) === "en" ? "en" : "ar";
  let theme = localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";

  const NOW = Math.floor(Date.now() / 1000);
  const ago = m => NOW - m * 60;
  const TENANT = "al-noor-clinic";
  const heroRows = [
    { labelAr: "مقبولة + إيصال موثّق", labelEn: "Accepted + receipt", exec: mapMessageExecution({ tenant_slug: TENANT, id: "msg_3098", state: "accepted", receipt_id: "wamid.HBgMOTcxNTU1MDEyMzQ", received_at: ago(300), updated_at: ago(22), thread_id: "thr_8810" }), summaryAr: "تأكيد موعد الفحص أُرسل عبر واتساب وقبله المزوّد.", summaryEn: "Appointment reminder confirmation accepted by the messaging provider." },
    { labelAr: "نفس الحالة بلا إيصال", labelEn: "Same native, no receipt", exec: mapMessageExecution({ tenant_slug: TENANT, id: "msg_3088", state: "accepted", receipt_id: null, received_at: ago(420), updated_at: ago(54), thread_id: "thr_8782" }), summaryAr: "رد الاستقبال مُعلَّم «مقبول» في النظام المحلي لكن receipt_id غائب.", summaryEn: "Reception reply marked accepted in the source without a receipt_id." },
    { labelAr: "حجز بتأكيد تقويم", labelEn: "Calendar booking", exec: mapBookingExecution({ tenant_slug: TENANT, idempotency_key: "bk_ses_7881_initial_consult", session_id: "sess_7881", status: "confirmed", external_id: "gcal_evt_99a72f18", created_at: ago(19) }), summaryAr: "حجز استشارة أسنان في التقويم الخارجي برقم تأكيد من مزوّد التقويم.", summaryEn: "Dental consultation booking confirmed with an external calendar event id." }
  ];
  let heroIdx = 0;
  function statusPill(status) {
    const s = L.status[status] || L.status.unknown || { ar: status, en: status, tone: "queued" };
    return `<span class="status-pill st-${esc(s.tone)}"><span class="dot"></span><span>${esc(lang === "ar" ? s.ar : s.en)}</span><code style="font-size:10.5px;opacity:.85">${esc(status)}</code></span>`;
  }
  function renderHero() {
    const tabs = document.getElementById("truthTabs");
    tabs.innerHTML = heroRows.map((h, i) => `<button class="truth-tab" type="button" role="tab" aria-selected="${i === heroIdx}" data-hidx="${i}">${esc(lang === "ar" ? h.labelAr : h.labelEn)}</button>`).join("");
    const item = heroRows[heroIdx];
    const e = item.exec;
    const r = e.receipt;
    const rc = r ? L.receipt[r.kind] : null;
    document.getElementById("truthBody").innerHTML = `
      <div class="exec-top">
        <span class="kind-pill"><span style="width:7px;height:7px;border-radius:50%;background:${L.kind[e.kind].color};display:inline-block"></span>${esc(lang === "ar" ? L.kind[e.kind].ar : L.kind[e.kind].en)}</span>
        ${statusPill(e.status)}
      </div>
      <div style="font-weight:600;font-size:14px;margin-block-start:10px;line-height:1.55">${esc(lang === "ar" ? item.summaryAr : item.summaryEn)}</div>
      <div class="native-line">
        <span>${lang === "ar" ? "الحالة الأصلية في المصدر:" : "Untouched native_status:"}</span>
        <span class="native-chip">${esc(e.native_status)}</span>
        <span>·</span>
        <code>${esc(e.status_source)}</code>
      </div>
      <div class="semantics-box">${esc(lang === "ar" ? L.semanticsAr[e.status] : e.status_semantics)}</div>
      ${r ? `
      <div class="receipt-box">
        <div class="receipt-head">
          <span>${esc(lang === "ar" ? rc.ar : rc.en)}</span>
          <span class="verified-tag">verified: true</span>
        </div>
        <div class="proves-grid">
          <div class="proves-item yes">
            <strong><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6 9 17l-5-5"/></svg>${lang === "ar" ? "يثبت" : "What it proves"}</strong>
            ${esc(lang === "ar" ? rc.provesAr : rc.provesEn)}
          </div>
          <div class="proves-item no">
            <strong><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/></svg>${lang === "ar" ? "لا يثبت" : "What it does NOT prove"}</strong>
            ${esc(lang === "ar" ? rc.notAr : rc.notEn)}
          </div>
        </div>
      </div>` : `
      <div class="receipt-box none">
        <div class="receipt-head"><span>${lang === "ar" ? "لا يوجد إيصال موثّق" : "No verified receipt"}</span><span class="native-chip">receipt: null</span></div>
        <div class="receipt-meaning">${lang === "ar" ? "رغم أن native_status = accepted، غياب الإيصال يمنع «succeeded» ويحوّل الإسقاط إلى غير مؤكد." : "Even though native_status is accepted, missing receipt_id blocks succeeded and projects uncertain."}</div>
      </div>`}
      <div class="next-line">
        <span>${lang === "ar" ? "الخطوة التالية:" : "Next action:"} <strong style="color:${e.next_action === "reconcile" ? "var(--rust)" : "var(--ink)"}">${esc(L.next[e.next_action][lang === "ar" ? "ar" : "en"])}</strong></span>
        <span>${e.customer_linked === true ? (lang === "ar" ? "مرتبط بعميل" : "Customer linked") : (lang === "ar" ? "الربط بالعميل غير معروف" : "Customer link unknown")}</span>
      </div>
      <details class="ids-toggle">
        <summary>${lang === "ar" ? "المعرّفات التقنية (مخفية افتراضيًا حفاظًا على وضوح القراءة)" : "Technical IDs (kept behind a details toggle)"}</summary>
        <dl class="kv-mini">
          <div><dt>execution.id</dt><dd>${esc(e.id)}</dd></div>
          <div><dt>tenant_scope</dt><dd>${esc(e.tenant_scope)}</dd></div>
          ${r ? `<div><dt>receipt.id</dt><dd>${esc(r.id)}</dd></div>` : ""}
          <div><dt>interaction</dt><dd>${esc(e.interaction ? `${e.interaction.kind}:${e.interaction.id}` : "null")}</dd></div>
        </dl>
      </details>`;
  }
  document.getElementById("truthTabs").addEventListener("click", ev => {
    const b = ev.target.closest("[data-hidx]");
    if (!b) return;
    heroIdx = Number(b.dataset.hidx);
    renderHero();
  });

  // 7 invariants explorer
  const INVARIANTS = [
    {
      tabAr: "١. نجاح = إيصال موثّق", tabEn: "1. Verified success", num: "01",
      titleAr: "succeeded لا تظهر إلا مع إيصال موثّق (verified: true)",
      titleEn: "succeeded appears only with a verified receipt",
      rule: "status === 'succeeded'  ⇒  receipt?.verified === true",
      bodyAr: "الحالة النهائية «ناجح» لا تُبنى من كلمة محلية في قاعدة البيانات، بل من سجل المصدر مع مرجع نتيجة أعاد المزوّد تأكيده فعلًا. أي نجاح محلي غير مثبت يتحوّل إلى «غير مؤكد».",
      bodyEn: "Terminal success is never projected from a local flag alone. The source row must prove a result reference. Unproven success states become uncertain instead.",
      ptsAr: ["الكائن receipt لا يُنشأ إلا بعد تحقق الصف الأصلي من المرجع.", "قيمة verified حرفية هي true — لا يمكن أن تكون false أو غير معروفة."],
      ptsEn: ["WorkspaceReceipt is constructed only after an authoritative row proves the reference.", "verified is a literal true — never inferred from a UI click."],
      demoAr: [{ t: "تذكرة تمت الموافقة عليها محليًا", p: "task · native_status: approved", b: "awaiting_delivery", c: "var(--amber-bg);color:var(--amber)" }, { t: "نُشرت + delivery_id موجود", p: "task · native_status: published + delivery_id", b: "succeeded", c: "var(--green-bg);color:var(--green)" }],
      demoEn: [{ t: "Approved locally", p: "task · native_status: approved", b: "awaiting_delivery", c: "var(--amber-bg);color:var(--amber)" }, { t: "Published with delivery_id", p: "task · native_status: published + delivery_id", b: "succeeded", c: "var(--green-bg);color:var(--green)" }]
    },
    {
      tabAr: "٢. قبول المزوّد ≠ التسليم", tabEn: "2. Acceptance ≠ delivery", num: "02",
      titleAr: "إيصال المزوّد يثبت قبول المزوّد، لا وصول الرسالة للمستلم",
      titleEn: "A provider receipt proves provider acceptance, not delivery",
      rule: "receipt.kind === 'provider_receipt'  ≠  recipient_delivered",
      bodyAr: "هذا الفرق محفور في نص الإيصال نفسه (receipt.meaning) وفي واجهة المستخدم، حتى لا يظن صاحب المنشأة أن رسالة وصلت أو عُرفت استجابتها لمجرد أن خادم المراسلة قبلها.",
      bodyEn: "This distinction is embedded in receipt.meaning and in every card, so no operator mistakes a queue/transport acknowledgement for a delivered message.",
      ptsAr: ["ينطبق أيضًا على إرسال البريد الإلكتروني للمخرجات: delivery_confirmed يظل false ما لم يثبت الناقل.", "لا توجد خانة «تم التسليم» مستنتجة من الموافقة المحلية."],
      ptsEn: ["Email delivery to artifacts follows the same rule: delivery_confirmed stays false unless proven.", "Local approval never produces a delivery receipt."],
      demoAr: [{ t: "المزوّد قبل الرسالة", p: "wamid.HBgMOTcx… · verified: true", b: "يثبت قبول المزوّد ✓", c: "var(--green-bg);color:var(--green)" }, { t: "وصول الرسالة لجهاز العميل", p: "No delivery proof in this receipt", b: "غير مثبت ✕", c: "var(--rust-bg);color:var(--rust)" }],
      demoEn: [{ t: "Provider accepted reply", p: "wamid.HBgMOTcx… · verified: true", b: "Proven ✓", c: "var(--green-bg);color:var(--green)" }, { t: "Arrived on recipient's phone", p: "Not proven by provider_receipt", b: "Unproven ✕", c: "var(--rust-bg);color:var(--rust)" }]
    },
    {
      tabAr: "٣. الحالة الأصلية لا تُمس", tabEn: "3. native_status untouched", num: "03",
      titleAr: "native_status كما ورد من المصدر، وstatus إسقاط موثّق",
      titleEn: "native_status is untouched; status is a documented projection",
      rule: "native_status: 'review'  →  status: 'awaiting_approval'",
      bodyAr: "تعرض الواجهة الحالتين جنبًا إلى جنب مع اسم العمود الأصلي (status_source) ليعرف المشغّل بالضبط من أين جاء كل قرار.",
      bodyEn: "Both values appear side by side with status_source (the authoritative column), so operators know exactly where a projection came from.",
      ptsAr: ["مثال: published بدون delivery_id → uncertain.", "مثال: awaiting_confirmation بعد انتهاء expires_at → failed."],
      ptsEn: ["Example: published without delivery_id maps to uncertain.", "Example: awaiting_confirmation past expires_at maps to failed."],
      demoAr: [{ t: "company_tasks.state", p: "native_status = review", b: "الأصل: review", c: "var(--violet-bg);color:var(--violet)" }, { t: "الإسقاط الموثّق", p: "status_source = company_tasks.state", b: "awaiting_approval", c: "var(--amber-bg);color:var(--amber)" }],
      demoEn: [{ t: "company_tasks.state", p: "native_status = review", b: "review", c: "var(--violet-bg);color:var(--violet)" }, { t: "Documented projection", p: "status_source = company_tasks.state", b: "awaiting_approval", c: "var(--amber-bg);color:var(--amber)" }]
    },
    {
      tabAr: "٤. نطاق المنشأة من الجلسة", tabEn: "4. Tenant from session", num: "04",
      titleAr: "tenant_scope يأتي دائمًا من الجلسة الموقّعة",
      titleEn: "tenant_scope always comes from the signed session",
      rule: "tenant = session.tenantSlug  (no query / body override)",
      bodyAr: "الواجهة لا ترسل معامل tenant لتغيير المنشأة، والخادم يعيد فحص العضوية والدور وحالة المنشأة في قاعدة البيانات مع كل طلب. محاولة تمرير منشأة أخرى مرفوضة وليست مُبعدة بصمت.",
      bodyEn: "The UI never passes a tenant override. The server re-reads membership, role and tenant status from D1 on every request. Cross-tenant parameter overrides are rejected.",
      ptsAr: ["حساب معلّق أو دور غير مصرح يتلقى 403 مع رسالة عربية واضحة.", "محادثات مساحة العمل خاصة بصاحبها حتى داخل نفس المنشأة."],
      ptsEn: ["Suspended tenants and forbidden roles receive 403 with an explicit reason.", "Workspace conversations stay private even to colleagues in the same tenant."],
      demoAr: [{ t: "كوكي الجلسة الموقّع (__Host-)", p: "SessionUser.tenantSlug = 'al-noor-clinic'", b: "المصدر الوحيد للنطاق", c: "var(--green-bg);color:var(--green)" }, { t: "?tenant=other-tenant في الرابط", p: "Rejected: tenant override is not accepted", b: "مرفوض 400 / 403", c: "var(--red-bg);color:var(--red)" }],
      demoEn: [{ t: "Signed __Host- session cookie", p: "SessionUser.tenantSlug = 'al-noor-clinic'", b: "Authoritative scope", c: "var(--green-bg);color:var(--green)" }, { t: "?tenant=other-tenant in URL", p: "Rejected: tenant override is not accepted", b: "Denied 400 / 403", c: "var(--red-bg);color:var(--red)" }]
    },
    {
      tabAr: "٥. الجزئي ليس غيابًا", tabEn: "5. Partial ≠ absence", num: "05",
      titleAr: "الغياب من صفحة جزئية ليس دليلًا على عدم الوجود",
      titleEn: "Absence from a partial page is not proof of absence",
      rule: "source_status: 'available' | 'partial' | 'unavailable'",
      bodyAr: "إذا تعذّر قراءة جدول واحد مثل booking_operations يعيد الخادم source_status: partial وتُعلّم الحجوزات unavailable — وتبقى بقية المصادر ظاهرة مع تحذير صريح، لا صفرًا صامتًا.",
      bodyEn: "If one source like booking_operations fails, the API returns source_status: partial and marks bookings unavailable while other sources still return — never a silent zero.",
      ptsAr: ["سجل الأحداث غير المحفوظ (not_retained) يعني عدم وجود سجل تاريخ، لا عدم حدوث شيء.", "حقل links الفارغ أو null يعني «غير مرتبط» وليس «لا يوجد ارتباط»."],
      ptsEn: ["events_status: not_retained means no history was stored, not that nothing happened.", "A null/empty links field means 'not linked', never 'does not exist'."],
      demoAr: [{ t: "مصدر الحجوزات غير متاح", p: "sources.booking = 'unavailable'", b: "غير متاح — لا نعرض ٠", c: "var(--red-bg);color:var(--red)" }, { t: "باقي المصادر الأربعة", p: "source_status = 'partial'", b: "متاحة مع تنبيه نقص البيانات", c: "var(--amber-bg);color:var(--amber)" }],
      demoEn: [{ t: "Bookings source read failed", p: "sources.booking = 'unavailable'", b: "Unavailable — not 0", c: "var(--red-bg);color:var(--red)" }, { t: "Other four sources", p: "source_status = 'partial'", b: "Available with banner", c: "var(--amber-bg);color:var(--amber)" }]
    },
    {
      tabAr: "٦. هوية ثابتة للربط", tabEn: "6. Stable join identity", num: "06",
      titleAr: "execution.id بصيغة <kind>:<source id> ثابت ويربط كل العقود",
      titleEn: "execution.id is '<kind>:<source id>' and joins all three contracts",
      rule: "workspace.execution.id == glassbox.execution_id == artifact.links.execution_id",
      bodyAr: "نفس المعرّف يُستخدم في سجل مساحة العمل وأحداث الصندوق الزجاجي ومراجع المخرجات. والتقسيم يتم عند أول نقطتين رأسيتين لأن معرّف المصدر قد يحتوي عليهما.",
      bodyEn: "The same identifier links workspace executions, Glass Box events (execution_id) and artifact references (links.execution_id). Parsing splits on the FIRST colon.",
      ptsAr: ["trace_id و parent_execution_id لتجميع الأعمال المرتبطة عندما تُسجّل فعلًا.", "لا نُنشئ معرّفات ربط من التخمين."],
      ptsEn: ["trace_id and parent_execution_id group related work only when recorded.", "Links are never guessed."],
      demoAr: [{ t: "سجل التنفيذ", p: "owner_action:oba_901", b: "mizan.workspace.v1", c: "var(--brand-soft);color:var(--brand-dark)" }, { t: "حدث الصندوق الزجاجي ومرجع المخرجات", p: "execution_id = owner_action:oba_901", b: "glassbox.execution.v1", c: "var(--blue-bg);color:var(--blue)" }],
      demoEn: [{ t: "Workspace execution", p: "owner_action:oba_901", b: "mizan.workspace.v1", c: "var(--brand-soft);color:var(--brand-dark)" }, { t: "Glass Box & artifact refs", p: "execution_id = owner_action:oba_901", b: "glassbox.execution.v1", c: "var(--blue-bg);color:var(--blue)" }]
    },
    {
      tabAr: "٧. خصوصية وبلا عمى", tabEn: "7. Privacy & no blind retries", num: "07",
      titleAr: "لا نصوص رسائل أو بيانات تواصل في السجل، ولا كتابة بلا موافقة",
      titleEn: "No message bodies or PII in the ledger; no unapproved writes",
      rule: "content API → sanitized envelope only · external write → explicit owner approval",
      bodyAr: "واجهة سجل التنفيذ لا تفكّ تشفير رسائل ولا تعيد أرقام هواتف أو أسماء عملاء أو أسرار ربط. وأي كتابة خارجية تحتاج موافقة صريحة، والنتيجة غير المؤكدة تُطابَق مع المزوّد قبل أي إعادة.",
      bodyEn: "The ledger API never decrypts message text or returns phone numbers, names or credentials. External writes require explicit owner approval, and uncertain outcomes are reconciled before any retry.",
      ptsAr: ["معرّفات المعرض تُطوى خلف زر «التفاصيل التقنية» لتقليل الضوضاء.", "الأدوار محدودة بـ super_admin و clinic_admin لواجهة عقد التنفيذ."],
      ptsEn: ["Technical IDs stay tucked behind a details toggle to keep the UI calm.", "Execution ledger API is gated to super_admin and clinic_admin roles."],
      demoAr: [{ t: "uncertain أو unconfirmed", p: "next_action = reconcile · recovery = manual_review", b: "مطابقة فقط — لا زر إعادة", c: "var(--rust-bg);color:var(--rust)" }, { t: "كتابة CRM / Desk خارجية", p: "owner_business_actions.state = awaiting_confirmation", b: "بانتظار موافقة المالك", c: "var(--amber-bg);color:var(--amber)" }],
      demoEn: [{ t: "uncertain or unconfirmed", p: "next_action = reconcile · recovery = manual_review", b: "Reconcile — no retry", c: "var(--rust-bg);color:var(--rust)" }, { t: "External CRM / Desk write", p: "owner_business_actions.state = awaiting_confirmation", b: "Owner approval required", c: "var(--amber-bg);color:var(--amber)" }]
    }
  ];
  let invIdx = 0;
  function renderInv() {
    document.getElementById("invTabs").innerHTML = INVARIANTS.map((it, i) =>
      `<button class="inv-btn" type="button" role="tab" aria-selected="${i === invIdx}" data-inv="${i}">${esc(lang === "ar" ? it.tabAr : it.tabEn)}</button>`).join("");
    const it = INVARIANTS[invIdx];
    const ar = lang === "ar";
    const demos = ar ? it.demoAr : it.demoEn;
    document.getElementById("invPanel").innerHTML = `
      <div class="inv-copy">
        <span class="inv-num">INVARIANT ${it.num} / 07</span>
        <h3>${esc(ar ? it.titleAr : it.titleEn)}</h3>
        <p style="color:var(--muted);margin:0;font-size:14.5px;line-height:1.8">${esc(ar ? it.bodyAr : it.bodyEn)}</p>
        <code class="inv-rule">${esc(it.rule)}</code>
        <ul class="inv-points">${(ar ? it.ptsAr : it.ptsEn).map(p => `<li>${esc(p)}</li>`).join("")}</ul>
      </div>
      <div class="inv-demo">
        <span class="inv-demo-label">${ar ? "مثال مباشر من بيانات المصدر" : "Concrete source-row example"}</span>
        ${demos.map(d => `<div class="compare-box">
          <div class="cb-top"><span>${esc(d.t)}</span><span class="status-pill" style="background:${d.c}">${esc(d.b)}</span></div>
          <p><code>${esc(d.p)}</code></p>
        </div>`).join("")}
      </div>`;
  }
  document.getElementById("invTabs").addEventListener("click", ev => {
    const b = ev.target.closest("[data-inv]");
    if (!b) return;
    invIdx = Number(b.dataset.inv);
    renderInv();
  });

  // Status reference grid (all 10 statuses)
  const STATUS_GROUPS = {
    queued: "active", running: "active", awaiting_delivery: "active",
    awaiting_approval: "attention", uncertain: "attention", blocked: "attention", failed: "attention",
    succeeded: "terminal", cancelled: "terminal", closed: "terminal"
  };
  let statusGroup = "all", statusQ = "";
  function renderStatuses() {
    const q = statusQ.trim().toLowerCase();
    const grid = document.getElementById("statusGrid");
    const items = WORKSPACE_STATUSES.filter(st => {
      if (statusGroup !== "all" && STATUS_GROUPS[st] !== statusGroup) return false;
      if (q && !(`${st} ${L.status[st].ar} ${L.status[st].en} ${L.semanticsAr[st]}`).toLowerCase().includes(q)) return false;
      return true;
    });
    grid.innerHTML = items.length ? items.map(st => {
      const m = L.status[st];
      return `<article class="status-item">
        <div class="status-item-top">${statusPill(st)}<code>${esc(st)}</code></div>
        <p>${esc(lang === "ar" ? L.semanticsAr[st] : WORKSPACE_STATUS_SEMANTICS[st])}</p>
      </article>`;
    }).join("") : `<div class="card" style="grid-column:1/-1;text-align:center;color:var(--muted)">${lang === "ar" ? "لا توجد حالة تطابق بحثك — تذكّر أن الحالات ثابتة وعشر فقط." : "No status matches your search — the contract has ten fixed statuses."}</div>`;
  }
  document.getElementById("statusSearch").addEventListener("input", e => { statusQ = e.target.value; renderStatuses(); });
  document.querySelectorAll("[data-sgroup]").forEach(btn => btn.addEventListener("click", () => {
    statusGroup = btn.dataset.sgroup;
    document.querySelectorAll("[data-sgroup]").forEach(b => b.setAttribute("aria-pressed", String(b === btn)));
    renderStatuses();
  }));

  // Receipt guide dialog
  const guideDialog = document.getElementById("guideDialog");
  document.getElementById("receiptGuideBtn").addEventListener("click", () => {
    document.getElementById("guideDialogTitle").textContent = lang === "ar" ? "أنواع الإيصالات الخمسة: ماذا تثبت وماذا لا تثبت" : "The five receipt kinds: what they prove and what they don't";
    document.getElementById("guideDialogBody").innerHTML = WORKSPACE_RECEIPT_KINDS.map(k => {
      const r = L.receipt[k];
      const ar = lang === "ar";
      return `<div style="margin-block-end:16px">
        <div style="font-weight:700;font-size:14.5px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <span>${esc(ar ? r.ar : r.en)}</span><code style="font-size:12px;color:var(--muted)">${esc(k)}</code>
        </div>
        <div class="proves-grid" style="margin-block-start:8px">
          <div class="proves-item yes"><strong>${ar ? "يثبت" : "Proves"}</strong>${esc(ar ? r.provesAr : r.provesEn)}</div>
          <div class="proves-item no"><strong>${ar ? "لا يثبت" : "Does not prove"}</strong>${esc(ar ? r.notAr : r.notEn)}</div>
        </div>
      </div>`;
    }).join("");
    if (typeof guideDialog.showModal === "function") guideDialog.showModal();
    else guideDialog.setAttribute("open", "");
  });
  document.getElementById("guideCloseBtn").addEventListener("click", () => guideDialog.close());
  guideDialog.addEventListener("click", e => { if (e.target === guideDialog) guideDialog.close(); });


  // Customer voice access: share links, QR, embed preview (local-only preview state)
  const SHARE_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
  const SHARE_DEFAULT_SLUG = "mizan-hq";
  let widgetPos = "right";
  const shareState = {
    slug: SHARE_DEFAULT_SLUG,
    tenantName: "",
    callUrl: new URL(`/c/${SHARE_DEFAULT_SLUG}`, location.origin).href,
    source: "tenant",
    social: null
  };

  function shareSlugFromUrl(raw) {
    try {
      const url = new URL(raw, location.origin);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length !== 2 || parts[0] !== "c") return "";
      const slug = parts[1].toLowerCase();
      return SHARE_SLUG_RE.test(slug) ? slug : "";
    } catch {
      return "";
    }
  }
  function normalizeShareSlug(raw) {
    const value = String(raw || "").trim();
    if (!value) return "";
    if (SHARE_SLUG_RE.test(value.toLowerCase())) return value.toLowerCase();
    return shareSlugFromUrl(value);
  }
  function buildShareCallUrl(slug) {
    return new URL(`/c/${encodeURIComponent(slug)}`, location.origin).href;
  }
  function buildShareLobbyUrl(slug) {
    return new URL(`/call/${encodeURIComponent(slug)}`, location.origin).href;
  }
  function safeShareUrl(raw) {
    try {
      const url = new URL(raw, location.origin);
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
    } catch {
      return null;
    }
  }
  function qrSvg(text, size = 200) {
    try {
      const qr = window.qrcode(0, "M");
      qr.addData(text);
      qr.make();
      const n = qr.getModuleCount();
      const quiet = 3;
      const total = n + quiet * 2;
      const cell = size / total;
      let d = "";
      for (let r = 0; r < n; r++) {
        let run = 0;
        for (let c = 0; c <= n; c++) {
          if (c < n && qr.isDark(r, c)) run++;
          else if (run > 0) {
            const x = ((c - run + quiet) * cell).toFixed(2);
            const y = ((r + quiet) * cell).toFixed(2);
            d += `M${x} ${y}h${(run * cell).toFixed(2)}v${cell.toFixed(2)}h-${(run * cell).toFixed(2)}z`;
            run = 0;
          }
        }
      }
      return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="QR code"><rect width="${size}" height="${size}" rx="10" fill="#ffffff"/><path d="${d}" fill="#133f32"/></svg>`;
    } catch {
      return '<div class="qr-fallback">QR unavailable</div>';
    }
  }
  async function shareCopyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) throw new Error("copy failed");
  }
  function showShareMsg(kind, html) {
    const el = document.getElementById("landLinkMsg");
    if (!el) return;
    el.className = `lmsg show ${kind}`;
    el.innerHTML = html;
  }
  function shareEmbedSnippet() {
    return `<script src="${location.origin}/widget/${shareState.slug}.js" data-position="${widgetPos}" defer><\/script>`;
  }
  function applyOfficialWidgetSide(side) {
    const left = side === "right" ? "auto" : "max(18px, env(safe-area-inset-left))";
    const right = side === "right" ? "max(18px, env(safe-area-inset-right))" : "auto";
    document.querySelectorAll(".mzw-btn").forEach(el => {
      el.style.left = left;
      el.style.right = right;
    });
    document.querySelectorAll(".mzw-panel").forEach(el => {
      el.style.left = left === "auto" ? "auto" : "max(12px, env(safe-area-inset-left))";
      el.style.right = side === "right" ? "max(12px, env(safe-area-inset-right))" : "auto";
    });
  }
  function renderShare() {
    const isAr = lang === "ar";
    const badge = document.getElementById("landSourceBadge");
    if (badge) {
      const labels = {
        tenant: ["صفحة المنشأة", "Business page", "live"],
        live: ["من حسابك (مباشر)", "Live from account", "live"],
        manual: ["معاينة محلية", "Local preview", "manual"]
      };
      const [arLabel, enLabel, cls] = labels[shareState.source] || labels.tenant;
      badge.textContent = isAr ? arLabel : enLabel;
      badge.className = `src-badge ${cls}`;
    }
    const activeUrl = document.getElementById("landActiveUrl");
    if (activeUrl) activeUrl.textContent = shareState.callUrl;
    const lobbyUrl = buildShareLobbyUrl(shareState.slug);
    const lobbyBtn = document.getElementById("landLobbyBtn");
    if (lobbyBtn) lobbyBtn.href = lobbyUrl;
    const callLobbyBtn = document.getElementById("landCallLobbyBtn");
    if (callLobbyBtn) callLobbyBtn.href = lobbyUrl;
    document.querySelectorAll("[data-widget-call]").forEach(a => { a.href = shareState.callUrl; });
    const slugBox = document.getElementById("landCallSlug");
    if (slugBox) slugBox.textContent = `/c/${shareState.slug}`;
    const qrBox = document.getElementById("landQrBox");
    if (qrBox) qrBox.innerHTML = qrSvg(shareState.callUrl, 112);
    const snippetBox = document.getElementById("embedSnippet");
    if (snippetBox) snippetBox.textContent = shareEmbedSnippet();
    const codeTag = document.getElementById("embedCodeTag");
    if (codeTag) codeTag.textContent = `/widget/${shareState.slug}.js`;
    const stage = document.getElementById("stageBubble");
    if (stage) stage.dataset.side = widgetPos;
    document.querySelectorAll("[data-widget-pos]").forEach(btn => {
      btn.setAttribute("aria-pressed", String(btn.dataset.widgetPos === widgetPos));
    });
    const socialWrap = document.getElementById("landSocialRow");
    if (socialWrap) {
      const encoded = encodeURIComponent(shareState.callUrl);
      const links = [
        { label: isAr ? "واتساب" : "WhatsApp", url: safeShareUrl(shareState.social?.whatsapp) || `https://wa.me/?text=${encoded}` },
        { label: isAr ? "تيليجرام" : "Telegram", url: safeShareUrl(shareState.social?.telegram) || `https://t.me/share/url?url=${encoded}` }
      ];
      const facebook = safeShareUrl(shareState.social?.facebook);
      if (facebook) links.push({ label: "Facebook", url: facebook });
      socialWrap.innerHTML = links.map(link =>
        `<a class="btn btn-sm" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer">${esc(link.label)}</a>`
      ).join("");
    }
    const input = document.getElementById("landUrlInput");
    if (input && document.activeElement !== input && shareState.source !== "tenant") {
      input.value = shareState.callUrl;
    }
  }
  function applyShareSlug(slug, source, tenantName) {
    if (!SHARE_SLUG_RE.test(slug)) return false;
    shareState.slug = slug;
    shareState.callUrl = buildShareCallUrl(slug);
    shareState.source = source;
    if (tenantName && String(tenantName).trim()) shareState.tenantName = String(tenantName).trim();
    renderShare();
    return true;
  }
  function openMizanWidget() {
    if (shareState.slug !== "mizan-hq") return false;
    const launcher = document.querySelector('[data-mizan-widget="mizan-hq"]');
    if (!launcher) return false;
    const panel = document.querySelector(".mzw-panel");
    if (panel && !panel.hidden) return true;
    launcher.click();
    return true;
  }
  function resetSharePreview() {
    shareState.social = null;
    applyShareSlug(SHARE_DEFAULT_SLUG, "tenant", "");
    const input = document.getElementById("landUrlInput");
    if (input) input.value = "";
  }

  document.getElementById("headerCallBtn")?.addEventListener("click", event => {
    if (openMizanWidget()) event.preventDefault();
  });
  document.getElementById("home-voice-demo")?.addEventListener("click", event => {
    if (openMizanWidget()) event.preventDefault();
  });
  document.getElementById("openLiveWidgetBtn")?.addEventListener("click", () => {
    if (!openMizanWidget()) window.open(shareState.callUrl, "_blank", "noopener,noreferrer");
  });
  document.querySelectorAll("[data-widget-pos]").forEach(btn => {
    btn.addEventListener("click", () => {
      widgetPos = btn.dataset.widgetPos === "left" ? "left" : "right";
      applyOfficialWidgetSide(widgetPos);
      renderShare();
    });
  });
  document.getElementById("landFetchLiveBtn")?.addEventListener("click", async event => {
    const btn = event.currentTarget;
    btn.disabled = true;
    try {
      const res = await fetch("/api/client/share-links", {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" }
      });
      if (res.status === 401 || res.status === 403) {
        showShareMsg("warn", lang === "ar"
          ? `هذه الميزة تحتاج تسجيل الدخول (HTTP ${res.status}). <a href="/login" style="font-weight:700;text-decoration:underline">سجّل الدخول</a> ثم أعد المحاولة، أو الصق رابط منشأتك بالأسفل.`
          : `This needs sign-in (HTTP ${res.status}). <a href="/login" style="font-weight:700;text-decoration:underline">Sign in</a> and retry, or paste your business link below.`);
        return;
      }
      if (!res.ok) {
        showShareMsg("err", lang === "ar" ? `تعذّر الجلب من الخادم (HTTP ${res.status}).` : `Server fetch failed (HTTP ${res.status}).`);
        return;
      }
      let data;
      try { data = await res.json(); } catch {
        showShareMsg("err", lang === "ar" ? "استجابة غير صالحة من الخادم." : "Invalid server response.");
        return;
      }
      const slug = shareSlugFromUrl(data?.call_url);
      if (!slug) {
        showShareMsg("err", lang === "ar" ? "لم يُرجع الخادم رابط منشأة صالحًا." : "The server did not return a valid business link.");
        return;
      }
      shareState.social = data.social && typeof data.social === "object" ? data.social : null;
      applyShareSlug(slug, "live", data.tenant_name);
      showShareMsg("ok", lang === "ar"
        ? `تم جلب رابط المنشأة${data.tenant_name ? ` (${esc(data.tenant_name)})` : ""} وتحديث المعاينات.`
        : `Fetched the business link${data.tenant_name ? ` (${esc(data.tenant_name)})` : ""} and updated the previews.`);
    } catch {
      showShareMsg("err", lang === "ar" ? "تعذّر الوصول إلى /api/client/share-links." : "Could not reach /api/client/share-links.");
    } finally {
      btn.disabled = false;
      renderShare();
    }
  });
  document.getElementById("landSaveUrlBtn")?.addEventListener("click", () => {
    const input = document.getElementById("landUrlInput");
    const slug = normalizeShareSlug(input?.value);
    if (!slug) {
      showShareMsg("err", lang === "ar"
        ? "صيغة غير صالحة. الصق رابطًا ينتهي بـ /c/&lt;slug&gt; أو معرّف منشأة فقط."
        : "Invalid format. Paste a link ending in /c/&lt;slug&gt; or a tenant slug only.");
      return;
    }
    shareState.social = null;
    applyShareSlug(slug, "manual", "");
    showShareMsg("ok", lang === "ar"
      ? "تم تحديث معاينة الرابط والودجت ورمز QR في هذا المتصفح فقط."
      : "Updated the link, widget and QR previews in this browser only.");
  });
  document.getElementById("landUrlInput")?.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      document.getElementById("landSaveUrlBtn")?.click();
    }
  });
  document.getElementById("landResetUrlBtn")?.addEventListener("click", () => {
    resetSharePreview();
    showShareMsg("warn", lang === "ar" ? "عُدنا إلى رابط المنشأة الافتراضي." : "Restored the default business link.");
  });
  document.getElementById("copyEmbedBtn")?.addEventListener("click", async () => {
    try {
      await shareCopyText(shareEmbedSnippet());
      showShareMsg("ok", lang === "ar" ? "تم نسخ كود التضمين ✓" : "Embed code copied ✓");
    } catch {
      showShareMsg("err", lang === "ar" ? "تعذّر النسخ — انسخ الكود يدويًا." : "Copy failed — copy the code manually.");
    }
  });
  document.getElementById("copyCallUrlBtn")?.addEventListener("click", async () => {
    try {
      await shareCopyText(shareState.callUrl);
      showShareMsg("ok", lang === "ar" ? "تم نسخ رابط الاتصال ✓" : "Call link copied ✓");
    } catch {
      showShareMsg("err", lang === "ar" ? "تعذّر النسخ — انسخ الرابط يدويًا." : "Copy failed — copy the link manually.");
    }
  });

  // Language & theme
  const i18nNodes = Array.from(document.querySelectorAll("[data-en]")).map(el => ({ el, ar: el.innerHTML, en: el.dataset.en }));
  const ariaNodes = Array.from(document.querySelectorAll("[data-en-aria]")).map(el => ({ el, ar: el.getAttribute("aria-label") || "", en: el.dataset.enAria }));
  function applyLang() {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
    i18nNodes.forEach(n => {
      const value = lang === "ar" ? n.ar : n.en;
      if (n.el.tagName === "OPTION") n.el.textContent = value;
      else n.el.innerHTML = value;
    });
    ariaNodes.forEach(n => n.el.setAttribute("aria-label", lang === "ar" ? n.ar : n.en));
    document.getElementById("langToggle").textContent = lang === "ar" ? "EN" : "عربي";
    document.getElementById("langToggle").setAttribute("aria-label", lang === "ar" ? "Switch to English" : "التبديل إلى العربية");
    document.getElementById("statusSearch").placeholder = lang === "ar" ? "ابحث في الحالات (succeeded, review, حجز…)" : "Search statuses (succeeded, review, booking…)";
    document.title = lang === "ar" ? "ميزان — مساحة عمليات تعرف الحقيقة وتثبتها بالإيصال | Mizan Consult" : "Mizan — Operations workspace built on verified truth | Mizan Consult";
    renderHero(); renderInv(); renderStatuses(); renderShare();
  }
  function applyTheme() {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem(THEME_KEY, theme);
  }
  document.getElementById("langToggle").addEventListener("click", () => {
    lang = lang === "ar" ? "en" : "ar";
    localStorage.setItem(LANG_KEY, lang);
    applyLang();
  });
  document.getElementById("themeToggle").addEventListener("click", () => {
    theme = theme === "dark" ? "light" : "dark";
    applyTheme();
  });
  applyTheme();
  applyLang();
})();
