/**
 * Mizan Workspace contract v1.
 *
 * A versioned, machine-readable projection of work that already exists in D1:
 * the customer inbox (customer_messages), company tasks (company_tasks),
 * service requests (client_queries), calendar bookings (booking_operations)
 * and owner-confirmed business actions (owner_business_actions).
 *
 * This is not a second conversation system, event store or execution runtime.
 * It adds no table and writes nothing: it names the existing records, keeps
 * each source's own state as `native_status`, and states exactly what can and
 * cannot be concluded from it.
 *
 * Versioning:
 *  - Additive changes stay in mizan.workspace.v1: new optional fields, new
 *    kinds, statuses, receipt kinds or event types. Clients must ignore
 *    unknown fields and unknown enum values they do not understand.
 *  - Removing or renaming a field, or changing what a status means, requires
 *    a new contract string (mizan.workspace.v2).
 */

export const WORKSPACE_CONTRACT = "mizan.workspace.v1" as const;
export const WORKSPACE_CONTRACT_VERSION = 1 as const;
export const WORKSPACE_PAGE_LIMIT = { default: 25, max: 50 } as const;

export const WORKSPACE_KINDS = ["message", "task", "request", "booking", "owner_action"] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/** D1 table each kind is projected from. No kind has its own storage. */
export const WORKSPACE_KIND_SOURCES: Readonly<Record<WorkspaceKind, string>> = {
  message: "customer_messages",
  task: "company_tasks",
  request: "client_queries",
  booking: "booking_operations",
  owner_action: "owner_business_actions",
};

export const WORKSPACE_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "awaiting_delivery",
  "succeeded",
  "failed",
  "cancelled",
  "uncertain",
  "blocked",
  "closed",
] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

/** Fixed meaning of every status, independent of the source that produced it. */
export const WORKSPACE_STATUS_SEMANTICS: Readonly<Record<WorkspaceStatus, string>> = {
  queued: "Recorded and waiting for a worker or the tenant team. Nothing external has run.",
  running: "A worker holds it and is doing the work now.",
  awaiting_approval: "A human decision is required before it can continue.",
  awaiting_delivery: "Prepared or approved locally; external delivery is not recorded as complete.",
  succeeded: "The source recorded a terminal success and a verified receipt exists. The receipt's kind says exactly what was verified.",
  failed: "Terminal failure with no verified result.",
  cancelled: "Withdrawn or rejected; nothing further will run.",
  uncertain: "An external attempt may have happened, or the recorded state cannot be verified. Do not retry blindly; reconcile first.",
  blocked: "Cannot proceed until configuration or input is fixed.",
  closed: "Manually closed without a verified external result.",
};

export const WORKSPACE_RECEIPT_KINDS = [
  "provider_receipt",
  "delivery_receipt",
  "calendar_confirmation",
  "crm_export",
  "desk_export",
] as const;
export type WorkspaceReceiptKind = (typeof WORKSPACE_RECEIPT_KINDS)[number];

/**
 * A verified reference to a result recorded by an authoritative source.
 * `verified: true` is a literal: this object is only constructed after the
 * source row proves the reference. A provider receipt proves provider
 * acceptance, never recipient delivery.
 */
export interface WorkspaceReceipt {
  kind: WorkspaceReceiptKind;
  id: string;
  verified: true;
  source: string;
  meaning: string;
}

export function workspaceReceipt(kind: WorkspaceReceiptKind, id: string, source: string, meaning: string): WorkspaceReceipt {
  const value = String(id ?? "").trim();
  if (!value || value.length > 200) throw new Error("Workspace receipt id is invalid");
  return { kind, id: value, verified: true, source, meaning };
}

/**
 * Stable identifier: "<kind>:<source id>". The source id is the existing D1
 * primary key (or natural key), so the workspace id never changes for a row.
 * Parse by the FIRST colon; the source id may itself contain colons.
 */
export const WORKSPACE_ID_PATTERN = /^[a-z_]{2,20}:[A-Za-z0-9_.:-]{1,160}$/u;

/**
 * Cross-workstream references. `id` on the execution itself is the join key:
 * Glass Box sets the same value as `execution_id` and artifacts set it as
 * `links.execution_id`. Only provable references are filled; null/[] means the
 * link is not known, never that it does not exist.
 */
export interface WorkspaceLinks {
  /** The delegated parent task, from company_tasks.parent_id. */
  parent_execution_id: string | null;
  /** Glass Box trace id (trc_...) when a trace is recorded. */
  trace_id: string | null;
  /** mizan.artifact-reference v1 ids for deliverables of this execution. */
  artifact_ids: string[];
}

export function workspaceId(kind: WorkspaceKind, sourceId: string): string {
  const id = `${kind}:${sourceId}`;
  if (!WORKSPACE_ID_PATTERN.test(id)) throw new Error("Workspace id is invalid");
  return id;
}

export function parseWorkspaceId(value: string): { kind: WorkspaceKind; sourceId: string } | null {
  if (!WORKSPACE_ID_PATTERN.test(value)) return null;
  const separator = value.indexOf(":");
  const kind = value.slice(0, separator) as WorkspaceKind;
  if (!WORKSPACE_KINDS.includes(kind)) return null;
  return { kind, sourceId: value.slice(separator + 1) };
}

/** A provable task link; an unparsable source value is reported as unknown, never guessed. */
export function taskWorkspaceLink(sourceId: string | null | undefined): string | null {
  const value = String(sourceId ?? "").trim();
  return value && WORKSPACE_ID_PATTERN.test(`task:${value}`) ? `task:${value}` : null;
}

export type WorkspaceNextAction = "none" | "review" | "reconcile" | "follow_up";

/**
 * One execution record. `status` is the projection; `native_status` is the
 * untouched source value; `status_source` names the authoritative column.
 */
export interface WorkspaceExecution {
  contract: typeof WORKSPACE_CONTRACT;
  id: string;
  kind: WorkspaceKind;
  tenant_scope: string;
  status: WorkspaceStatus;
  native_status: string;
  status_source: string;
  status_semantics: string;
  receipt: WorkspaceReceipt | null;
  interaction: { kind: "call" | "message_thread"; id: string } | null;
  customer_linked: boolean | null;
  created_at: number | null;
  updated_at: number | null;
  next_action: WorkspaceNextAction;
  links: WorkspaceLinks;
  extensions: Record<string, unknown>;
}

interface ExecutionInput {
  tenantScope: string;
  kind: WorkspaceKind;
  sourceId: string;
  nativeStatus: string;
  statusSource: string;
  status: WorkspaceStatus;
  semantics: string;
  receipt?: WorkspaceReceipt | null;
  interaction?: WorkspaceExecution["interaction"];
  customerLinked?: boolean | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  nextAction?: WorkspaceNextAction;
  links?: Partial<WorkspaceLinks>;
  extensions?: Record<string, unknown>;
}

const time = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

function execution(input: ExecutionInput): WorkspaceExecution {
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
    created_at: time(input.createdAt),
    updated_at: time(input.updatedAt),
    next_action: input.nextAction ?? "none",
    links: {
      parent_execution_id: input.links?.parent_execution_id ?? null,
      trace_id: input.links?.trace_id ?? null,
      artifact_ids: input.links?.artifact_ids ?? [],
    },
    extensions: input.extensions ?? {},
  };
}

export interface MessageExecutionRow {
  tenant_slug: string;
  id: string;
  state: string;
  receipt_id: string | null;
  received_at: number;
  updated_at: number;
  thread_id: string;
}

/** customer_messages: the reply execution inside one customer thread. */
export function mapMessageExecution(row: MessageExecutionRow): WorkspaceExecution {
  const receipt = row.state === "accepted" && String(row.receipt_id ?? "").trim()
    ? workspaceReceipt("provider_receipt", String(row.receipt_id), "customer_messages.receipt_id",
      "The provider accepted the reply. Recipient delivery is not proven by this receipt.")
    : null;
  let status: WorkspaceStatus, semantics: string, next: WorkspaceNextAction;
  switch (row.state) {
    case "queued":
      status = "queued"; semantics = "Waiting for a worker to draft the reply."; next = "none"; break;
    case "drafting":
      status = "running"; semantics = "A worker is drafting the reply."; next = "none"; break;
    case "review":
      status = "awaiting_approval"; semantics = "Needs a human decision before anything is sent."; next = "review"; break;
    case "sending":
      status = "running"; semantics = "The reply is being sent. It must not be sent twice."; next = "none"; break;
    case "accepted":
      status = receipt ? "succeeded" : "uncertain";
      semantics = receipt ? "The provider accepted the reply. Delivery to the recipient is not proven."
        : "The source marks the reply accepted without a provider receipt; delivery is unproven.";
      next = receipt ? "none" : "reconcile"; break;
    case "uncertain":
      status = "uncertain"; semantics = "A send may have happened. Reconcile with the channel before retrying."; next = "reconcile"; break;
    case "closed":
      status = "closed"; semantics = "Followed up locally. No verified delivery is recorded."; next = "none"; break;
    default:
      status = "uncertain"; semantics = "Unknown native state; no conclusion is drawn."; next = "reconcile";
  }
  return execution({
    tenantScope: row.tenant_slug, kind: "message", sourceId: row.id, nativeStatus: row.state,
    statusSource: "customer_messages.state", status, semantics, receipt,
    interaction: { kind: "message_thread", id: row.thread_id },
    customerLinked: true,
    createdAt: row.received_at, updatedAt: row.updated_at,
    nextAction: next,
  });
}

export interface TaskExecutionRow {
  tenant_slug: string;
  id: string;
  state: string;
  delivery_id: string | null;
  created_at: number;
  touched: number;
  parent_id?: string | null;
}

/** company_tasks: a delegated task and its publication/delivery state. */
export function mapTaskExecution(row: TaskExecutionRow): WorkspaceExecution {
  const receipt = row.state === "published" && String(row.delivery_id ?? "").trim()
    ? workspaceReceipt("delivery_receipt", String(row.delivery_id), "company_tasks.delivery_id",
      "The provider returned this delivery id for the publication.")
    : null;
  let status: WorkspaceStatus, semantics: string, next: WorkspaceNextAction;
  switch (row.state) {
    case "queued":
      status = "queued"; semantics = "Waiting for an executor."; next = "none"; break;
    case "running":
      status = "running"; semantics = "An executor is working on it."; next = "none"; break;
    case "review":
      status = "awaiting_approval"; semantics = "The draft is ready and needs a human decision."; next = "review"; break;
    case "approved":
      status = "awaiting_delivery"; semantics = "Approved locally. Nothing proves external delivery yet."; next = "none"; break;
    case "publishing":
      status = "running"; semantics = "Publication is in progress."; next = "none"; break;
    case "published":
      status = receipt ? "succeeded" : "uncertain";
      semantics = receipt ? "Published with a delivery receipt." : "Marked published without a delivery receipt; delivery is unproven.";
      next = receipt ? "none" : "reconcile"; break;
    case "check_delivery":
      status = "uncertain"; semantics = "The delivery outcome is unknown; reconcile with the provider."; next = "reconcile"; break;
    case "blocked":
      status = "blocked"; semantics = "Cannot proceed until the executor or input is fixed."; next = "follow_up"; break;
    case "rejected":
      status = "cancelled"; semantics = "Rejected by a reviewer; it will not run."; next = "none"; break;
    case "failed":
      status = "failed"; semantics = "Execution failed; no verified result is recorded."; next = "none"; break;
    default:
      status = "uncertain"; semantics = "Unknown native state; no conclusion is drawn."; next = "reconcile";
  }
  return execution({
    tenantScope: row.tenant_slug, kind: "task", sourceId: row.id, nativeStatus: row.state,
    statusSource: "company_tasks.state", status, semantics, receipt,
    createdAt: row.created_at, updatedAt: row.touched, nextAction: next,
    links: { parent_execution_id: taskWorkspaceLink(row.parent_id) },
  });
}

export interface RequestExecutionRow {
  tenant_id: string;
  id: string;
  status: string;
  created_at: number | null;
  updated_at: number | null;
  session_id?: string | null;
  phone_key?: string | null;
}

/** client_queries: the durable local request produced by a call or a team. */
export function mapRequestExecution(row: RequestExecutionRow): WorkspaceExecution {
  let status: WorkspaceStatus, semantics: string, next: WorkspaceNextAction = "none";
  switch (row.status) {
    case "open":
      status = "queued"; semantics = "Recorded locally and waiting for the tenant team."; break;
    case "in_progress":
      status = "running"; semantics = "The tenant team is working on it."; break;
    case "responded":
      status = "closed"; semantics = "A local response is recorded. External delivery is not proven."; break;
    case "closed":
      status = "closed"; semantics = "Closed locally. External delivery is not proven."; break;
    case "cancelled":
      status = "cancelled"; semantics = "Cancelled; nothing further will run."; break;
    default:
      status = "uncertain"; semantics = "Unknown native status; no conclusion is drawn."; next = "reconcile";
  }
  return execution({
    tenantScope: row.tenant_id, kind: "request", sourceId: row.id, nativeStatus: row.status,
    statusSource: "client_queries.status", status, semantics,
    interaction: row.session_id ? { kind: "call", id: row.session_id } : null,
    customerLinked: row.phone_key === undefined || row.phone_key === null ? null : true,
    createdAt: row.created_at, updatedAt: row.updated_at, nextAction: next,
  });
}

export interface BookingExecutionRow {
  tenant_slug: string;
  idempotency_key: string;
  session_id: string;
  status: string;
  external_id: string | null;
  created_at: number;
}

/** booking_operations: a calendar write and its provider confirmation. */
export function mapBookingExecution(row: BookingExecutionRow): WorkspaceExecution {
  const receipt = row.status === "confirmed" && String(row.external_id ?? "").trim()
    ? workspaceReceipt("calendar_confirmation", String(row.external_id), "booking_operations.external_id",
      "The calendar provider returned this booking id. It is an external confirmation, not a Mizan promise.")
    : null;
  const status: WorkspaceStatus = receipt ? "succeeded"
    : row.status === "cancelled" ? "cancelled"
      : row.status === "failed" ? "failed" : "uncertain";
  const semantics = receipt ? "The calendar provider confirmed the booking."
    : row.status === "confirmed" ? "Marked confirmed without a provider booking id; confirmation is unproven."
      : row.status === "cancelled" ? "A verified resolution says this booking was withdrawn; no external booking is asserted."
        : row.status === "failed" ? "A verified resolution says this booking failed; no external booking is asserted."
          : "A booking attempt has no provider confirmation recorded. It may be in flight or ambiguous; reconcile before retrying.";
  return execution({
    tenantScope: row.tenant_slug, kind: "booking", sourceId: row.idempotency_key,
    nativeStatus: row.status, statusSource: "booking_operations.status", status, semantics, receipt,
    interaction: { kind: "call", id: row.session_id },
    createdAt: row.created_at, updatedAt: row.created_at,
    nextAction: receipt ? "none" : "reconcile",
  });
}

export interface OwnerActionExecutionRow {
  tenant_slug: string;
  id: string;
  service: string;
  session_id: string;
  state: string;
  external_id: string | null;
  verified_receipt: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

/**
 * owner_business_actions: a provider write that needs the owner's explicit
 * approval. `verified_receipt` is the matching confirmed provider receipt id, not
 * the action's own claim.
 */
export function mapOwnerActionExecution(row: OwnerActionExecutionRow, now = Math.floor(Date.now() / 1000)): WorkspaceExecution {
  const receipt = row.state === "confirmed" && String(row.verified_receipt ?? "").trim()
    ? workspaceReceipt(row.service === "desk" ? "desk_export" : "crm_export", String(row.verified_receipt), "provider_receipt.external_id",
      "A confirmed provider export matches this action. It proves the provider record, not the customer's response.")
    : null;
  let status: WorkspaceStatus, semantics: string, next: WorkspaceNextAction;
  switch (row.state) {
    case "awaiting_confirmation":
      if (row.expires_at > now) {
        status = "awaiting_approval"; semantics = "Waiting for the owner's explicit approval."; next = "review";
      } else {
        status = "failed"; semantics = "Approval expired before execution; this action did not write externally."; next = "follow_up";
      }
      break;
    case "cancelled":
      status = "cancelled"; semantics = "Cancelled; no external write was attempted."; next = "none"; break;
    case "executing":
      status = "running"; semantics = "The approved external write is in progress."; next = "none"; break;
    case "confirmed":
      status = receipt ? "succeeded" : "uncertain";
      semantics = receipt ? "The provider receipt is confirmed." : "Marked confirmed without a matching provider receipt; verify before trusting it.";
      next = receipt ? "none" : "reconcile"; break;
    case "unconfirmed":
      status = "uncertain"; semantics = "The external write may have happened. Reconcile the provider receipt before retrying."; next = "reconcile"; break;
    case "failed":
      status = "failed"; semantics = "The action failed; no verified result is recorded."; next = "none"; break;
    default:
      status = "uncertain"; semantics = "Unknown native state; no conclusion is drawn."; next = "reconcile";
  }
  return execution({
    tenantScope: row.tenant_slug, kind: "owner_action", sourceId: row.id, nativeStatus: row.state,
    statusSource: "owner_business_actions.state", status, semantics, receipt,
    interaction: { kind: "call", id: row.session_id },
    createdAt: row.created_at, updatedAt: row.updated_at, nextAction: next,
  });
}

export const WORKSPACE_EVENT_TYPES = [
  "execution.queued",
  "execution.running",
  "execution.awaiting_approval",
  "execution.awaiting_delivery",
  "execution.succeeded",
  "execution.failed",
  "execution.cancelled",
  "execution.uncertain",
  "execution.blocked",
  "execution.closed",
  "execution.state_changed",
] as const;
export type WorkspaceEventType = (typeof WORKSPACE_EVENT_TYPES)[number];

/**
 * One recorded lifecycle event. Events are only emitted from a durable ledger
 * that actually stored them; an empty list with events_status "not_retained"
 * means no history exists, never that nothing happened.
 */
export interface WorkspaceEvent {
  contract: typeof WORKSPACE_CONTRACT;
  execution_id: string;
  event_id: string;
  type: WorkspaceEventType;
  native_state: string;
  occurred_at: number;
  actor_scope: "system" | "member" | null;
  extensions: Record<string, unknown>;
}

export function eventTypeForStatus(status: WorkspaceStatus): WorkspaceEventType {
  return `execution.${status}` as WorkspaceEventType;
}

/**
 * Audit rows record a native transition, not a receipt. `published` stays a
 * plain state change because the delivery id is not part of the audit row.
 */
export function auditEventType(nativeState: string): WorkspaceEventType {
  switch (nativeState) {
    case "queued": return "execution.queued";
    case "running":
    case "publishing": return "execution.running";
    case "review": return "execution.awaiting_approval";
    case "approved": return "execution.awaiting_delivery";
    case "check_delivery": return "execution.uncertain";
    case "blocked": return "execution.blocked";
    case "rejected": return "execution.cancelled";
    case "failed": return "execution.failed";
    default: return "execution.state_changed";
  }
}

/** company_audit is the one append-only execution ledger that already exists. */
export function mapTaskAuditEvent(
  taskId: string,
  row: { seq: number; state: string; actor: string | null; at: number },
): WorkspaceEvent {
  return {
    contract: WORKSPACE_CONTRACT,
    execution_id: workspaceId("task", taskId),
    event_id: `audit:${row.seq}`,
    type: auditEventType(row.state),
    native_state: row.state,
    occurred_at: row.at,
    actor_scope: row.actor ? "member" : "system",
    extensions: { source: "company_audit" },
  };
}

/**
 * Machine-readable contract descriptor. The other workstreams (frontend,
 * Glass Box, artifacts) can read this instead of guessing field meanings.
 */
export const WORKSPACE_CONTRACT_DESCRIPTOR = {
  contract: WORKSPACE_CONTRACT,
  version: WORKSPACE_CONTRACT_VERSION,
  id: { separator: ":", pattern: WORKSPACE_ID_PATTERN.source, kinds: WORKSPACE_KINDS, sources: WORKSPACE_KIND_SOURCES },
  endpoints: {
    summary: "GET /api/client/workspace",
    descriptor: "GET /api/client/workspace/contract",
    executions: "GET /api/client/workspace/executions?kind=&before=&limit=",
    execution: "GET /api/client/workspace/executions/<kind>:<source id>",
  },
  authorization: {
    roles: ["super_admin", "clinic_admin"],
    tenant_source: "signed session cookie; no tenant query or body parameter is accepted",
    membership: "rechecked per request against portal_users.role and tenants.status",
    content: "this API returns no message text, contact data, credentials or model reasoning",
  },
  confirmation: {
    succeeded_requires_receipt: true,
    provider_receipt_is_not_delivery: true,
  },
  timestamps: { unit: "unix seconds", fields: ["created_at", "updated_at", "occurred_at"] },
  pagination: {
    style: "keyset", parameter: "before", cursor: "<updated_at>.<workspace id>",
    order: "updated_at desc, workspace id desc", limit: WORKSPACE_PAGE_LIMIT,
  },
  extensions: { reserved_fields: ["extensions"], unknown_fields: "ignore" },
  links: {
    join_key: "execution.id",
    fields: ["parent_execution_id", "trace_id", "artifact_ids"],
    producers: {
      parent_execution_id: "company_tasks.parent_id (subagent delegation)",
      trace_id: "Glass Box trace id, when recorded",
      artifact_ids: "mizan.artifact-reference v1 ids, when a deliverable exists",
    },
    unknown: "null or [] means not linked, never that the link does not exist",
  },
  statuses: WORKSPACE_STATUSES.map(status => ({ status, semantics: WORKSPACE_STATUS_SEMANTICS[status] })),
  receipt_kinds: WORKSPACE_RECEIPT_KINDS,
  event_types: WORKSPACE_EVENT_TYPES,
  invariants: [
    "An id is \"<kind>:<source id>\" and never changes for the same source row.",
    "succeeded is returned only together with a verified receipt.",
    "A provider receipt proves provider acceptance, not recipient delivery.",
    "native_status is always the untouched source value; status is a documented projection.",
    "tenant_scope is always the signed session tenant; no request can override it.",
    "Absence from a partial list is not proof of absence; read source_status and sources.",
    "execution.id is the same value Glass Box reports as execution_id and artifacts report as links.execution_id.",
  ],
} as const;
