import { jsonSchema, tool } from "ai";
import { aggregateStats, redactOps } from "./operations";
import { canUseCapability, type CapabilityEnv } from "./capabilities";
import { businessSkillAvailable, businessSkillLabels, reportLabels, runBusinessSkill } from "./business-skills";
import { currentChatRole, type RuntimeContext } from "./runtime-context";
import { bookingAvailability } from "./zoho/api";
import { VoiceTrace } from "./tracing";
import { proposeOwnerExport, ownerActionStatus } from "./owner-actions";
import { browserNodeConfigured, browserNodeStatus, queueBrowserScan, browserScanStatus } from "./browser-node";
import { outboundTargets, proposeOutbound, outboundStatus, businessMailConfigured } from "./owner-outbound";
import { customerInbox } from "./customer-messaging/messages";
import { customerInboxEnabled } from "./customer-messaging/access";
import { latestOwnerTask, readOwnerTask, retryOwnerTask, startOwnerTask, taskProposal, type TaskProposal, type TaskView } from "./owner-tasks";
import { createOpportunity, getCustomerProfile, listOpportunities, listTasks, registerBusinessRequest, scheduleTask, updateOpportunity, updateTaskStatus } from "./business-core";

const definitions = {
  calls_today: ["voice", "Call totals and outcomes since midnight Cairo time"],
  latest_call: ["voice", "Most recent call status, detected intent and verified resolution"],
  knowledge_summary: ["knowledge", "Knowledge article counts by category"],
  crm_contacts: ["crm", "Count of secure CRM contacts"],
  followups: ["crm", "Open follow-up references and status"],
  customer_profile: ["crm", "Organized profile for one customer by Egyptian mobile number: secure contact, requests, opportunities, tasks, documents and related calls. Returns verified local records only"],
  register_request: ["crm", "Register a native service request in Mizan for a customer; durable local receipt by ID, never claimed as external sync"],
  create_opportunity: ["crm", "Create a sales opportunity with an explicit pipeline stage; durable local receipt by ID"],
  update_opportunity: ["crm", "Move an opportunity to a new pipeline stage by ID"],
  list_opportunities: ["crm", "List sales opportunities by stage"],
  schedule_followup: ["crm", "Schedule a follow-up task for the tenant team, optionally linked to a customer"],
  list_followups: ["crm", "List follow-up tasks by status"],
  update_followup: ["crm", "Move a follow-up task to a new status (open, in_progress, done, cancelled); done/cancelled are terminal"],
  bookings: ["crm", "Booking operation counts by status"],
  integrations: ["integration", "Current integration configuration, actual authorized tools, setup guidance and inbox status"],
  browser_node_status: ["workflow","Check actual Android browser node connection and allowed domains"],
  browser_scan: ["workflow","Queue a read-only metadata scan; during the temporary campaign public HTTPS pages use static HTML inspection, approved homepages can be rendered; returns a job ID, not a finished result"],
  browser_scan_status: ["workflow","Read actual saved browser job status and evidence by ID"],
  outbound_targets: ["integration", "Find eligible Messenger accounts by known name, conversation ID or page-scoped recipient ID; no sending"],
  propose_outbound: ["integration", "Prepare an independent new message, not a reply, to an eligible Messenger conversation or explicitly provided email address; owner confirms exact recipient and content"],
  outbound_status: ["integration", "Read saved status of an outbound action, including provider acceptance or uncertainty"],
  messenger_inbox: ["integration", "Read recent Messenger inbox messages, reply eligibility and recorded status; no send"],
  propose_messenger_reply: ["integration", "Prepare a reply to an existing eligible Messenger inbox message by its ID; authenticated owner confirms the exact text in dashboard before sending"],
  business_skill: ["workflow", "Read a deterministic business report without another language model"],
  knowledge_search: ["knowledge", "Retrieve matching factual knowledge with source IDs"],
  execution_receipts: ["workflow", "Read recorded provider receipts; pending is unconfirmed"],
  improvement_evidence: ["workflow", "Read knowledge gaps and evaluation categories for improvement proposals, never live instructions"],
  usage_summary: ["workflow", "Read current month recorded voice usage, not payment confirmation"],
  create_task: ["workflow", "Run deterministic reports immediately in dashboard chat; prepare a named local draft on explicit request (dashboard draft start requires explicit action); no external action"],
  task_status: ["workflow", "Read recorded task state, result and failure by ID, by requested skill in this conversation, or most recent task in this conversation; use scope tenant only when explicitly asked for the latest tenant task"],
  task_list: ["workflow", "Read recent local tasks and their states or failure references"],
  retry_task: ["workflow", "Prepare a retry of a failed local task only when explicitly requested; never retry external delivery"],
  booking_availability: ["crm", "Attempt a live availability read, not a reservation; provider errors remain unverified"],
  propose_provider_export: ["integration", "Prepare a CRM contact or Desk ticket export from an existing call with confirmed private contact; requires separate authenticated owner confirmation before execution"],
  provider_action_status: ["integration", "Read an owner-confirmed action and its authoritative provider receipt by ID"],
  billing_receipts: ["workflow", "Read recorded billing lifecycle and external receipt IDs; approved is not sent"],
} as const;

function cairoToday(now: Date) {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", numberingSystem: "latn", calendar: "iso8601" }).formatToParts(now);
  const part = (type: string) => parts.find(entry => entry.type === type)?.value;
  const date = `${part("year")}-${part("month")}-${part("day")}`;
  const utc = Date.parse(date + "T00:00:00Z");
  const name = new Intl.DateTimeFormat("en", { timeZone: "Africa/Cairo", timeZoneName: "longOffset" })
    .formatToParts(new Date(utc - 3600000)).find(entry => entry.type === "timeZoneName")?.value;
  const offset = name?.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  const zone = offset ? `${offset[1]}${offset[2].padStart(2, "0")}:${offset[3] ?? "00"}` : "Z";
  return Math.floor(Date.parse(date + "T00:00:00" + zone) / 1000);
}

type ToolName = keyof typeof definitions;
export type MessengerProposal = { id: string; text: string };
type ToolInput = { url?: string; channel?: "messenger"|"email"; recipient?: string; subject?: string; text?: string; skill?: string; brief?: string; query?: string; id?: string; date?: string; service?: string; session_id?: string; scope?: "conversation" | "tenant";
  phone?: string; title?: string; message?: string; kind?: string; stage?: string; status?: string; value_egp?: number; due_at?: number; assignee?: string; details?: string; idempotency_key?: string };
const bounded = (v:unknown,max:number):v is string => typeof v==="string" && v.trim().length>0 && v.trim().length<=max;
export function ownerTools(env: CapabilityEnv, context: RuntimeContext, trace: VoiceTrace, explicitEmails: string[] = []) {
  const { slug } = context;
  const queuedSkills=Object.keys(businessSkillLabels).filter(id=>businessSkillAvailable(env,id));
  const queueEnabled=env.COMPANY_OPERATIONS==="enabled";
  const bookingConfigured=!!env.CONTACT_ENC_KEY && context.capabilities.some(c=>c.id==="zoho_bookings"&&c.visibleToActor&&c.status==="configured");
  const messenger = context.capabilities.find(c=>c.id==="messenger" && c.visibleToActor);
  const inboxReadable = context.channel==="dashboard" && canUseCapability(context.role,"integration") && !!env.CONTACT_ENC_KEY && customerInboxEnabled(env);
  const messengerReplyEligible = inboxReadable && !!messenger?.customerInbox?.dashboardReplyEligible;
  const hqBrowser=slug==="mizan-hq"&&context.role==="platform_owner"&&context.channel==="dashboard"&&browserNodeConfigured(env);
  const hqOutbound = slug==="mizan-hq" && context.role==="platform_owner" && context.channel==="dashboard" && !!env.CONTACT_ENC_KEY;
  const outboundChannels = [...(messengerReplyEligible ? ["messenger"] : []), ...(businessMailConfigured(env) ? ["email"] : [])];
  let outboundProposal: Awaited<ReturnType<typeof proposeOutbound>> | undefined;
  let messengerProposal: MessengerProposal | undefined;
  const approvalNotices = new Set<string>();
  const taskObservations = new Map<string, TaskView>();
  const reportObservations = new Map<string, string>();
  async function readReport(skill: string) {
    if (!Object.hasOwn(reportLabels,skill)) throw Error("Report unavailable");
    const result = redactOps(await runBusinessSkill(env, slug, skill, "", new Date(context.nowIso)));
    if (context.channel === "dashboard") reportObservations.set(skill,result);
    return result;
  }
  let taskProposalForOwner: TaskProposal | undefined;
  let taskLookupAttempted = false;
  let taskMutationAttempted = false;
  const actionChannel=["dashboard","telegram"].includes(context.channel)&&context.conversationId.startsWith("owner:")&&!!env.CONTACT_ENC_KEY;
  const actions = {
    calls_today: () => aggregateStats(env, slug, cairoToday(new Date(context.nowIso)), Math.floor(Date.parse(context.nowIso) / 1000) + 1),
    latest_call: () => env.DB.prepare(`SELECT id, call_status, started_at, intent_id, intent_resolved, booking_confirmed, handed_off
      FROM call_sessions WHERE tenant_slug = ? ORDER BY started_at DESC, id DESC LIMIT 1`).bind(slug).first(),
    knowledge_summary: async () => (await env.DB.prepare("SELECT category, COUNT(*) AS count FROM tenant_knowledge WHERE tenant_slug = ? GROUP BY category").bind(slug).all()).results,
    crm_contacts: () => env.DB.prepare("SELECT COUNT(*) AS count FROM crm_contacts_secure WHERE tenant_id = ?").bind(slug).first(),
    followups: async () => {
      const [counts, items] = await env.DB.batch([
        env.DB.prepare("SELECT status, COUNT(*) AS count FROM client_queries WHERE tenant_id = ? AND status IN ('open','in_progress') GROUP BY status").bind(slug),
        env.DB.prepare("SELECT id, status FROM client_queries WHERE tenant_id = ? AND status IN ('open','in_progress') ORDER BY updated_at, id LIMIT 12").bind(slug),
      ]);
      return { counts: counts.results, items: items.results };
    },
    bookings: async () => (await env.DB.prepare("SELECT status, COUNT(*) AS count FROM booking_operations WHERE tenant_slug = ? GROUP BY status").bind(slug).all()).results,
    customer_profile: async (input:ToolInput) => {
      if(!env.CONTACT_ENC_KEY||!input.phone||!/^01[0125]\d{8}$/.test(input.phone))throw Error("valid_customer_phone_required");
      return getCustomerProfile({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,input.phone);
    },
    register_request: async (input:ToolInput) => {
      if(!bounded(input.subject,200))throw Error("request_subject_required");
      if(input.phone&&!/^01[0125]\d{8}$/.test(input.phone))throw Error("invalid_customer_phone");
      // A retried tool call with the same request data maps to one inquiry.
      const inquiryKey = JSON.stringify([context.conversationId, input.kind ?? "request", input.subject ?? "", input.message ?? "", input.phone ?? ""]);
      const r=await registerBusinessRequest({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,{phone:input.phone,subject:input.subject,message:input.message,kind:input.kind,sessionId:input.session_id,idempotencyKey:inquiryKey});
      return {...r,verified:r.ok?"local_request_record":"not_recorded",external_execution:false};
    },
    create_opportunity: async (input:ToolInput) => {
      if(!bounded(input.title,200))throw Error("opportunity_title_required");
      if(input.phone&&!/^01[0125]\d{8}$/.test(input.phone))throw Error("invalid_customer_phone");
      // Explicit key wins; otherwise a retried tool call in this conversation maps to one opportunity.
      const key=bounded(input.idempotency_key,512)?input.idempotency_key:JSON.stringify([context.conversationId,"opportunity",input.title??"",input.phone??"",input.stage??"",input.value_egp??""]);
      const r=await createOpportunity({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,{phone:input.phone,title:input.title,stage:input.stage,valueEgp:input.value_egp,sourceKind:"chat",sessionId:input.session_id,idempotencyKey:key});
      return {...r,verified:r.ok?"local_opportunity_record":"not_recorded",external_execution:false};
    },
    update_opportunity: async (input:ToolInput) => {
      if(!bounded(input.id,96))throw Error("invalid_opportunity_update");
      if(input.stage===undefined&&input.title===undefined&&input.value_egp===undefined)throw Error("invalid_opportunity_update");
      const r=await updateOpportunity({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,input.id,{stage:input.stage,title:input.title,valueEgp:input.value_egp});
      return {...r,verified:r.ok?"local_opportunity_record":"not_recorded",external_execution:false};
    },
    list_opportunities: async (input:ToolInput) => listOpportunities({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,input.stage),
    schedule_followup: async (input:ToolInput) => {
      if(!bounded(input.title,200))throw Error("followup_title_required");
      if(input.phone&&!/^01[0125]\d{8}$/.test(input.phone))throw Error("invalid_customer_phone");
      const key=bounded(input.idempotency_key,512)?input.idempotency_key:JSON.stringify([context.conversationId,"followup",input.title??"",input.phone??"",input.due_at??"",input.assignee??""]);
      const r=await scheduleTask({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,{phone:input.phone,title:input.title,details:input.details,dueAt:input.due_at,assignee:input.assignee,sourceKind:"chat",sessionId:input.session_id,idempotencyKey:key});
      return {...r,verified:r.ok?"local_task_record":"not_recorded",external_execution:false};
    },
    list_followups: async (input:ToolInput) => listTasks({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,input.status),
    update_followup: async (input:ToolInput) => {
      if(!bounded(input.id,96)||!bounded(input.status,32))throw Error("invalid_followup_update");
      const r=await updateTaskStatus({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,input.id,input.status);
      return {...r,verified:r.ok?"local_task_record":"not_recorded",external_execution:false};
    },
    integrations: async () => ({
      subscription: context.subscription,
      capabilities: context.capabilities.filter(cap => cap.visibleToActor && ["integration", "crm"].includes(cap.permission)),
      availableTools: entries,
    }),
    browser_node_status: () => browserNodeStatus(env,slug,context),
    browser_scan: (input:ToolInput) => queueBrowserScan(env,slug,context,input.url),
    browser_scan_status: (input:ToolInput) => {if(!bounded(input.id,128))throw Error("invalid_job");return browserScanStatus(env,slug,context,input.id);},
    outbound_targets: async (input:ToolInput) => {
      if(!bounded(input.query,128))throw Error("recipient_required");
      return outboundTargets(env,slug,context,input.query);
    },
    propose_outbound: async (input:ToolInput) => {
      if(!hqOutbound || !input.channel || !outboundChannels.includes(input.channel) || !bounded(input.recipient,254) || !bounded(input.text,1500))throw Error("invalid_outbound");
      if(outboundProposal)throw Error("one_outbound_per_turn");
      const emailRef=input.recipient.match(/^email:(\d+)$/);
      const recipient=input.channel==="email" ? (emailRef ? explicitEmails[Number(emailRef[1])-1] : undefined) : input.recipient;
      if(!recipient)throw Error("explicit_recipient_required");
      outboundProposal=await proposeOutbound(env,slug,context,{channel:input.channel,recipient,text:input.text,subject:input.subject});
      return {id:outboundProposal.id,state:"draft",external_execution:false};
    },
    outbound_status: async (input:ToolInput) => {
      if(!bounded(input.id,128))throw Error("invalid_action");
      return outboundStatus(env,slug,context,input.id);
    },
    messenger_inbox: async () => {
      if (!inboxReadable || !env.CONTACT_ENC_KEY) throw Error("inbox_unavailable");
      const rows=await customerInbox({...env,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,new URL("https://local.invalid/?channel=messenger"));
      return rows.slice(0,15).map(r=>({id:r.id,text:redactOps(r.text),reply:r.reply?redactOps(r.reply):null,state:r.state,receivedAt:r.receivedAt,canReply:r.canReply}));
    },
    propose_messenger_reply: async (input:ToolInput) => {
      if (!messengerReplyEligible || !bounded(input.id,128) || !bounded(input.text,1500) || !env.CONTACT_ENC_KEY) throw Error("reply_unavailable");
      const rows=await customerInbox({...env,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,new URL("https://local.invalid/?channel=messenger&filter=review"));
      if(!rows.some(r=>r.id===input.id && r.canReply))throw Error("reply_unavailable");
      messengerProposal={id:input.id,text:input.text.trim()};
      return {proposal:messengerProposal,verified:"proposal_only",external_execution:false};
    },
    business_skill: async (input: ToolInput) => {
      const skill = input.skill ?? "";
      return readReport(skill);
    },
    knowledge_search: async (input:ToolInput) => {
      if(!bounded(input.query,500))throw Error("invalid_query");
      const words=[...new Set(input.query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)??[])].slice(0,12);
      if(!words.length)return [];
      const score=words.map(()=>"CASE WHEN instr(lower(category||' '||faq_text),?)>0 THEN 1 ELSE 0 END").join("+");
      const rows=await env.DB.prepare("SELECT id,category,substr(faq_text,1,1200) AS fact,("+score+") AS relevance FROM tenant_knowledge WHERE tenant_slug=? ORDER BY relevance DESC,updated_at DESC,id LIMIT 10").bind(...words,slug).all<{id:string;category:string;fact:string;relevance:number}>();
      return rows.results.filter(r=>r.relevance>0).map(r=>({...r,fact:redactOps(r.fact)}));
    },
    execution_receipts: async () => {
      const [exports,bookings]=await env.DB.batch([
        env.DB.prepare("SELECT service,session_id,status,external_id,updated_at FROM zoho_exports WHERE tenant_slug=? ORDER BY updated_at DESC LIMIT 15").bind(slug),
        env.DB.prepare("SELECT session_id,status,external_id,created_at FROM booking_operations WHERE tenant_slug=? ORDER BY created_at DESC LIMIT 15").bind(slug),
      ]);
      // Native CRM records are local receipts (re-read from D1); they are never
      // presented as provider executions. Queried separately so a missing
      // migration-025 table cannot hide the provider receipts above.
      const nativeSettled=await Promise.allSettled([
        env.DB.prepare("SELECT id,stage,status,created_at,updated_at FROM business_opportunities WHERE tenant_slug=? ORDER BY updated_at DESC LIMIT 10").bind(slug).all(),
        env.DB.prepare("SELECT id,status,created_at,updated_at FROM business_tasks WHERE tenant_slug=? ORDER BY updated_at DESC LIMIT 10").bind(slug).all(),
        env.DB.prepare("SELECT id,status,created_at,updated_at FROM client_queries WHERE tenant_id=? ORDER BY updated_at DESC LIMIT 10").bind(slug).all(),
      ]);
      const rows=(i:number)=>nativeSettled[i].status==="fulfilled"?nativeSettled[i].value.results:[];
      const native={opportunities:rows(0),tasks:rows(1),requests:rows(2),verified:"local_records",external_execution:false};
      return {exports:exports.results,bookings:bookings.results,native};
    },
    improvement_evidence: async () => {
      const [gaps,signals]=await Promise.allSettled([
        env.DB.prepare("SELECT question,COUNT(*) AS occurrences FROM knowledge_gaps WHERE tenant_slug=? AND status='open' GROUP BY question ORDER BY occurrences DESC,question LIMIT 12").bind(slug).all<{question:string;occurrences:number}>(),
        env.DB.prepare("SELECT category,SUM(evidence_count) AS observations,MAX(max_confidence) AS max_confidence FROM learning_observation_candidates WHERE tenant_slug=? GROUP BY category ORDER BY observations DESC LIMIT 12").bind(slug).all(),
      ]);
      return {knowledge_gaps:gaps.status==="fulfilled"?gaps.value.results.map(r=>({...r,question:redactOps(r.question)})):{status:"unavailable"},evaluation_signals:signals.status==="fulfilled"?signals.value.results:{status:"unavailable"}};
    },
    usage_summary: () => env.DB.prepare("SELECT COUNT(*) AS reservations,COALESCE(SUM(used_seconds),0) AS settled_seconds,COALESCE(SUM(CASE WHEN settled_at IS NULL THEN reserved_seconds ELSE 0 END),0) AS reserved_seconds FROM usage_reservations WHERE tenant_slug=? AND period=?").bind(slug,context.nowIso.slice(0,7)).first(),
    create_task: async (input:ToolInput) => {
      if (!queueEnabled) throw Error("invalid_task");
      if (context.channel === "dashboard") {
        if (input.skill && Object.hasOwn(reportLabels,input.skill)) return { report: await readReport(input.skill), verified: "local_report", external_execution: false };
        taskProposalForOwner = taskProposal(env, input.skill, input.brief);
        return { proposal: taskProposalForOwner, verified: "proposal_only", external_execution: false };
      }
      const receipt = await startOwnerTask(env, slug, context, input.skill, input.brief);
      return { receipt, verified: "local_task_record", external_execution: false };
    },
    task_status: async (input:ToolInput) => {
      taskLookupAttempted = true;
      const task = input.id ? await readOwnerTask(env, slug, context, input.id) : await latestOwnerTask(env, slug, context, input.skill, input.scope);
      if (task) taskObservations.set(task.id, task);
      return task ?? { status: "not_found" };
    },
    task_list: async () => (await env.DB.prepare("SELECT id,role,state,delivery_id,failure_code,touched FROM company_tasks WHERE tenant_slug=? ORDER BY touched DESC,id LIMIT 20").bind(slug).all()).results,
    retry_task: async (input:ToolInput) => {
      if (!bounded(input.id, 128)) throw Error("invalid_task_id");
      if (context.channel === "dashboard") {
        const task = await readOwnerTask(env, slug, context, input.id);
        if (!task || task.state !== "failed" || task.delivery_id) throw Error("retry_not_allowed");
        taskProposalForOwner = { action: "retry", id: input.id };
        return { proposal: taskProposalForOwner, verified: "proposal_only", external_execution: false };
      }
      const receipt = await retryOwnerTask(env, slug, context, input.id);
      return { receipt, verified: "local_task_record", external_execution: false };
    },
    booking_availability: async (input:ToolInput) => {
      if(!bookingConfigured||!env.CONTACT_ENC_KEY||typeof input.date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(input.date))throw Error("invalid_or_unavailable");
      return bookingAvailability({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},slug,input.date);
    },
    propose_provider_export: async (input:ToolInput) => {
      if(!env.CONTACT_ENC_KEY)throw Error("unavailable");
      const result=await proposeOwnerExport({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},context,input.service,input.session_id);
      if(result.proposal) {
        const p=result.proposal;
        approvalNotices.add(`طلب موافقة: ${p.service==='crm'?'تسجيل جهة اتصال في CRM':'إنشاء تذكرة متابعة في Desk'} للمكالمة ${p.session_id} باستخدام بيانات التواصل المؤكدة. صلاحية 15 دقيقة من إنشاء الطلب. للتأكيد: /confirm ${p.id} — للإلغاء: /cancel ${p.id}`);
      }
      return result;
    },
    provider_action_status: async (input:ToolInput) => {
      if(!env.CONTACT_ENC_KEY||!bounded(input.id,128))throw Error("unavailable");
      return ownerActionStatus({DB:env.DB,CONTACT_ENC_KEY:env.CONTACT_ENC_KEY},context,input.id);
    },
    billing_receipts: async () => (await env.DB.prepare("SELECT session_id,status,external_id,updated_at FROM zoho_billing_exports WHERE tenant_slug=? ORDER BY updated_at DESC LIMIT 15").bind(slug).all()).results,
  };
  const entries = (Object.keys(definitions) as ToolName[]).filter(name => canUseCapability(context.role, definitions[name][0]) && (!["create_task","task_status","task_list","retry_task"].includes(name)||queueEnabled) && (name!=="create_task"||queuedSkills.length>0) && (name!=="booking_availability"||bookingConfigured) && (name!=="messenger_inbox"||inboxReadable) && (!["browser_node_status","browser_scan","browser_scan_status"].includes(name)||hqBrowser) && (name!=="outbound_targets"||(hqOutbound&&messengerReplyEligible)) && (name!=="propose_outbound"||(hqOutbound&&outboundChannels.length>0)) && (name!=="outbound_status"||hqOutbound) && (name!=="propose_messenger_reply"||messengerReplyEligible) && (!["propose_provider_export","provider_action_status"].includes(name)||actionChannel));
  const inventory = entries.map(name=>({name, purpose:definitions[name][1], effect:["create_task","retry_task","propose_provider_export","propose_messenger_reply","propose_outbound","browser_scan"].includes(name)?"proposal_or_local_work":["register_request","create_opportunity","update_opportunity","schedule_followup","update_followup"].includes(name)?"reversible_local_write":"read"}));
  async function execute(name: ToolName, input: ToolInput) {
    if (name === "create_task" || name === "retry_task") taskMutationAttempted = true;
    if (!entries.includes(name) || await currentChatRole(env.DB, slug, context) !== context.role) return { ok: false, error: "forbidden" };
    try {
      const data = await trace.step<unknown>("owner-tool-" + name, "tool", () => actions[name](input));
      return { ok: true, data };
    } catch {
      return { ok: false, error: "operation_unavailable" };
    }
  }
  const tools = Object.fromEntries(entries.map(name => [name, tool({
    description: definitions[name][1] + "; effect: " + (["create_task","retry_task","propose_provider_export","propose_messenger_reply","propose_outbound","browser_scan","register_request","create_opportunity","update_opportunity","schedule_followup","update_followup"].includes(name)?"reversible_local":"read"),
    inputSchema: jsonSchema<ToolInput>({
      type: "object",
      properties: name==="browser_scan"?{url:{type:"string",maxLength:512}}:name==="browser_scan_status"?{id:{type:"string",maxLength:128}}:name==="outbound_targets"?{query:{type:"string",maxLength:128}}:name==="outbound_status"?{id:{type:"string",maxLength:128}}:name==="propose_outbound"?{channel:{type:"string",enum:outboundChannels},recipient:{type:"string",maxLength:254},text:{type:"string",maxLength:1500},subject:{type:"string",maxLength:200}}:name==="propose_messenger_reply"?{id:{type:"string",maxLength:128},text:{type:"string",maxLength:1500}}:name==="business_skill"?{skill:{type:"string",enum:Object.keys(reportLabels)}}:name==="create_task"?{skill:{type:"string",enum:queuedSkills},brief:{type:"string",maxLength:2000}}:name==="knowledge_search"?{query:{type:"string",maxLength:500}}:name==="propose_provider_export"?{service:{type:"string",enum:["crm","desk"]},session_id:{type:"string",maxLength:128}}:name==="task_status"?{id:{type:"string",maxLength:128},skill:{type:"string",enum:Object.keys(businessSkillLabels)},scope:{type:"string",enum:["conversation","tenant"]}}:["retry_task","provider_action_status"].includes(name)?{id:{type:"string",maxLength:128}}:name==="booking_availability"?{date:{type:"string"}}:name==="customer_profile"?{phone:{type:"string",pattern:"^01[0125]\\d{8}$"}}:name==="register_request"?{subject:{type:"string",maxLength:200},message:{type:"string",maxLength:2000},phone:{type:"string",pattern:"^01[0125]\\d{8}$"},kind:{type:"string",enum:["request","callback","ticket","business_request","quotation","appointment"]},session_id:{type:"string",maxLength:128}}:name==="create_opportunity"?{title:{type:"string",maxLength:200},phone:{type:"string",pattern:"^01[0125]\\d{8}$"},stage:{type:"string",enum:["new","qualified","quotation","negotiation","won","lost","on_hold"]},value_egp:{type:"number"},session_id:{type:"string",maxLength:128},idempotency_key:{type:"string",maxLength:512}}:name==="update_opportunity"?{id:{type:"string",maxLength:96},stage:{type:"string",enum:["new","qualified","quotation","negotiation","won","lost","on_hold"]},title:{type:"string",maxLength:200},value_egp:{type:"number"}}:name==="list_opportunities"?{stage:{type:"string",enum:["new","qualified","quotation","negotiation","won","lost","on_hold"]}}:name==="schedule_followup"?{title:{type:"string",maxLength:200},details:{type:"string",maxLength:1000},phone:{type:"string",pattern:"^01[0125]\\d{8}$"},due_at:{type:"number"},assignee:{type:"string",maxLength:80},session_id:{type:"string",maxLength:128},idempotency_key:{type:"string",maxLength:512}}:name==="list_followups"?{status:{type:"string",enum:["open","in_progress","done","cancelled"]}}:name==="update_followup"?{id:{type:"string",maxLength:96},status:{type:"string",enum:["open","in_progress","done","cancelled"]}}:{},
      required: name==="browser_scan"?["url"]:name==="browser_scan_status"?["id"]:name==="outbound_targets"?["query"]:name==="outbound_status"?["id"]:name==="propose_outbound"?["channel","recipient","text"]:name==="propose_messenger_reply"?["id","text"]:name==="business_skill"?["skill"]:name==="create_task"?["skill","brief"]:name==="knowledge_search"?["query"]:name==="propose_provider_export"?["service","session_id"]:["retry_task","provider_action_status"].includes(name)?["id"]:name==="booking_availability"?["date"]:name==="customer_profile"?["phone"]:name==="register_request"?["subject"]:name==="create_opportunity"?["title"]:name==="update_opportunity"?["id"]:name==="schedule_followup"?["title"]:name==="update_followup"?["id","status"]:[],
      additionalProperties: false,
    }),
    execute: input => execute(name, input),
  })]));
  return { tools, inventory, execute, outboundChannels, get outboundProposal() { return outboundProposal; }, get messengerProposal() { return messengerProposal; }, approvalNotices, taskObservations, reportObservations, get taskProposal() { return taskProposalForOwner; }, get taskLookupAttempted() { return taskLookupAttempted; }, get taskMutationAttempted() { return taskMutationAttempted; } };
}

