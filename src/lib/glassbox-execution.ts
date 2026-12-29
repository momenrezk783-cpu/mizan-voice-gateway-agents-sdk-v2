// Glass Box execution-observability contract (v1).
//
// This module turns authoritative execution rows into a single sanitized
// event envelope. It is a read projection, not a second execution engine:
// every event is derived from an existing source of truth
// (company_tasks/company_audit, voice_background_outbox/background_events,
// owner_business_actions and tenant scope always comes from the
// signed session.
//
// It never projects model reasoning, system prompts, tool arguments,
// credentials, transcripts, raw provider payloads or caller PII. A producer
// that hands untrusted data to sanitizeExecutionEvent gets an allowlisted
// envelope or null - never a best-effort copy of the input.

import type { SessionUser } from './auth';

export const EXECUTION_SCHEMA_VERSION = 'glassbox.execution.v1' as const;

export type ExecutionKind = 'tool' | 'task' | 'queue' | 'subagent';
export type ExecutionStatus =
  | 'pending'
  | 'attempted'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_delivery'
  | 'succeeded'
  | 'failed'
  | 'uncertain'
  | 'blocked'
  | 'cancelled'
  | 'unknown';
export type ExecutionRecovery = 'retryable' | 'terminal' | 'manual_review' | 'not_applicable' | 'unknown';
export type EvidenceState = 'complete' | 'partial' | 'unavailable';
export type ReceiptState = 'confirmed' | 'accepted' | 'unverified' | 'none' | 'unavailable';
export type SourceState = 'available' | 'unavailable' | 'partial';

export interface ProviderReceipt {
  provider: string;
  receipt_id: string | null;
  state: ReceiptState;
}

export interface ExecutionEvent {
  schema_version: typeof EXECUTION_SCHEMA_VERSION;
  event_id: string;
  trace_id: string;
  parent_event_id: string | null;
  /** Join key with mizan.workspace.v1 `execution.id`; null when no workspace record exists. */
  execution_id: string | null;
  tenant_scope: string;
  customer_scope: string | null;
  product: string;
  kind: ExecutionKind;
  operation: string;
  status: ExecutionStatus;
  outcome_code: string;
  recovery: ExecutionRecovery;
  occurred_at: string;
  evidence: EvidenceState;
  attempt: number | null;
  provider: ProviderReceipt | null;
  result_refs: string[];
  /** mizan.artifact-reference v1 ids linked to this execution; never invented. */
  artifact_ids: string[];
  redactions: string[];
}

export interface ExecutionEvidence {
  schema_version: typeof EXECUTION_SCHEMA_VERSION;
  tenant_scope: string;
  generated_at: string;
  source_status: Record<ExecutionKind, SourceState>;
  events: ExecutionEvent[];
  truncated: boolean;
  /** Opaque, tenant+filter scoped cursor for the next older page; null when not truncated. */
  next_cursor: string | null;
}

export interface ExecutionQuery {
  kind?: ExecutionKind | 'all';
  id?: string | null;
  before?: number | null;
  cursor?: string | null;
  limit?: number;
}

// Documented status semantics. `succeeded` means the execution step itself
// verified; it never implies the business outcome reached the recipient.
export const STATUS_SEMANTICS: Record<ExecutionStatus, string> = {
  pending: 'Accepted but not started; waiting for a worker, provider or approval window.',
  attempted: 'An attempt or durable claim was recorded, but no start or terminal result is proven.',
  running: 'Claimed or in flight. No terminal result is asserted.',
  awaiting_approval: 'Local execution produced a result that needs an owner decision.',
  awaiting_delivery: 'Approved locally but not yet published or sent.',
  succeeded: 'The execution step finished and, where applicable, a provider receipt exists.',
  failed: 'Execution failed or a receipt could not be reconciled.',
  uncertain: 'An external side effect may exist, or the receipt is missing/mismatched. Reconcile before retrying.',
  blocked: 'Cannot start because a required executor or configuration is missing.',
  cancelled: 'Rejected or cancelled before completion.',
  unknown: 'The stored state is missing, conflicting or not verifiable.',
};

export const RECOVERY_SEMANTICS: Record<ExecutionRecovery, string> = {
  retryable: 'A new attempt is safe or the scheduler will retry automatically.',
  terminal: 'Do not retry without a new owner decision or configuration change.',
  manual_review: 'An external side effect may exist; reconcile before retrying.',
  not_applicable: 'No failure is recorded.',
  unknown: 'Recovery cannot be determined from the stored evidence.',
};

const KINDS: readonly ExecutionKind[] = ['tool', 'task', 'queue', 'subagent'];
const STATUSES = new Set<ExecutionStatus>(Object.keys(STATUS_SEMANTICS) as ExecutionStatus[]);
const RECOVERIES = new Set<ExecutionRecovery>(Object.keys(RECOVERY_SEMANTICS) as ExecutionRecovery[]);
const EVIDENCE = new Set<EvidenceState>(['complete', 'partial', 'unavailable']);
const RECEIPTS = new Set<ReceiptState>(['confirmed', 'accepted', 'unverified', 'none', 'unavailable']);

const TENANT = /^[a-z0-9][a-z0-9-]{1,62}$/;
const EVENT_ID = /^(?:evt|trc)_[a-f0-9]{24,64}$/;
const OPAQUE_ID = /^[A-Za-z0-9_:-]{1,180}$/;
const CODE = /^[a-z][a-z0-9_.-]{0,63}$/;
const PRODUCT = /^[a-z][a-z0-9_-]{0,31}$/;
const PROVIDER = /^[a-z][a-z0-9_]{0,31}$/;
const RECEIPT_ID = /^[A-Za-z0-9_.:-]{1,180}$/;
const WORKSPACE_ID = /^[a-z_]{2,20}:[A-Za-z0-9_.:-]{1,160}$/;
const ARTIFACT_ID = /^art1_[a-f0-9]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

const FIELD_ALLOWLIST = new Set([
  'schema_version', 'event_id', 'trace_id', 'parent_event_id', 'execution_id', 'tenant_scope', 'customer_scope',
  'product', 'kind', 'operation', 'status', 'outcome_code', 'recovery', 'occurred_at', 'evidence',
  'attempt', 'provider', 'result_refs', 'artifact_ids', 'redactions',
]);

// Keys that must never survive normalization. Only the fixed label is kept.
const SENSITIVE_FIELDS: Record<string, string> = {
  reasoning: 'private_reasoning', chain_of_thought: 'private_reasoning', thought: 'private_reasoning',
  thoughts: 'private_reasoning', thinking: 'private_reasoning', inference: 'private_reasoning',
  system_prompt: 'system_prompt', system: 'system_prompt', prompt: 'system_prompt',
  messages: 'system_prompt', instructions: 'system_prompt',
  arguments: 'tool_arguments', args: 'tool_arguments', tool_input: 'tool_arguments',
  tool_args: 'tool_arguments', input: 'tool_arguments',
  credentials: 'credentials', token: 'credentials', access_token: 'credentials',
  api_key: 'credentials', secret: 'credentials', authorization: 'credentials',
  password: 'credentials', cookie: 'credentials',
  transcript: 'raw_content', text: 'raw_content', content: 'raw_content', result: 'raw_content',
  output: 'raw_content', body: 'raw_content', message: 'raw_content', payload: 'raw_content',
  phone: 'raw_pii', email: 'raw_pii', name: 'raw_pii', address: 'raw_pii', national_id: 'raw_pii',
};

function opaque(value: unknown): string | null {
  return typeof value === 'string' && OPAQUE_ID.test(value) ? value : null;
}

function code(value: unknown): string | null {
  return typeof value === 'string' && CODE.test(value) ? value : null;
}

function isoTime(value: unknown): string | null {
  if (typeof value !== 'string' || !ISO.test(value)) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const year = new Date(parsed).getUTCFullYear();
  return year >= 2000 && year <= 2100 ? value : null;
}

/**
 * Strictly normalize an untrusted execution event. Unknown or prohibited
 * fields are dropped and reported as fixed redaction labels; they are never
 * copied into the result. Returns null when a required field is invalid.
 */
export function sanitizeExecutionEvent(raw: unknown): ExecutionEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const redactions = new Set<string>();
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined || entry === '') continue;
    const label = SENSITIVE_FIELDS[key.toLowerCase()];
    if (label) redactions.add(label);
    else if (!FIELD_ALLOWLIST.has(key)) redactions.add('unknown_fields');
  }
  if (value.schema_version !== undefined && value.schema_version !== EXECUTION_SCHEMA_VERSION) return null;

  const eventId = typeof value.event_id === 'string' && EVENT_ID.test(value.event_id) ? value.event_id : null;
  const traceId = typeof value.trace_id === 'string' && EVENT_ID.test(value.trace_id) ? value.trace_id : null;
  const tenant = typeof value.tenant_scope === 'string' && TENANT.test(value.tenant_scope) ? value.tenant_scope : null;
  const product = typeof value.product === 'string' && PRODUCT.test(value.product) ? value.product : null;
  const operation = code(value.operation);
  const outcome = code(value.outcome_code);
  const occurredAt = isoTime(value.occurred_at);
  const kind = KINDS.includes(value.kind as ExecutionKind) ? value.kind as ExecutionKind : null;
  const status = STATUSES.has(value.status as ExecutionStatus) ? value.status as ExecutionStatus : null;
  const recovery = RECOVERIES.has(value.recovery as ExecutionRecovery) ? value.recovery as ExecutionRecovery : null;
  const evidence = EVIDENCE.has(value.evidence as EvidenceState) ? value.evidence as EvidenceState : null;
  if (!eventId || !traceId || !tenant || !product || !operation || !outcome || !occurredAt || !kind || !status || !recovery || !evidence) return null;

  const parent = value.parent_event_id === undefined || value.parent_event_id === null
    ? null
    : typeof value.parent_event_id === 'string' && EVENT_ID.test(value.parent_event_id) ? value.parent_event_id : undefined;
  if (parent === undefined) return null;
  const executionId = value.execution_id === undefined || value.execution_id === null
    ? null
    : typeof value.execution_id === 'string' && WORKSPACE_ID.test(value.execution_id) ? value.execution_id : undefined;
  if (executionId === undefined) return null;
  const customer = value.customer_scope === undefined || value.customer_scope === null ? null : opaque(value.customer_scope);
  if (value.customer_scope !== undefined && value.customer_scope !== null && customer === null) return null;
  const attempt = value.attempt === undefined || value.attempt === null
    ? null
    : Number.isSafeInteger(value.attempt) && (value.attempt as number) >= 0 && (value.attempt as number) <= 1_000_000 ? value.attempt as number : undefined;
  if (attempt === undefined) return null;

  let provider: ProviderReceipt | null = null;
  if (value.provider !== undefined && value.provider !== null) {
    const p = value.provider as Record<string, unknown>;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    if (typeof p.provider !== 'string' || !PROVIDER.test(p.provider)) return null;
    const receipt = p.receipt_id === undefined || p.receipt_id === null ? null : typeof p.receipt_id === 'string' && RECEIPT_ID.test(p.receipt_id) ? p.receipt_id : undefined;
    if (receipt === undefined || !RECEIPTS.has(p.state as ReceiptState)) return null;
    provider = { provider: p.provider, receipt_id: receipt, state: p.state as ReceiptState };
  }

  const refs: string[] = [];
  if (value.result_refs !== undefined && value.result_refs !== null) {
    if (!Array.isArray(value.result_refs) || value.result_refs.length > 8) return null;
    for (const ref of value.result_refs) {
      if (typeof ref !== 'string' || !RECEIPT_ID.test(ref)) return null;
      refs.push(ref);
    }
  }
  const artifactIds: string[] = [];
  if (value.artifact_ids !== undefined && value.artifact_ids !== null) {
    if (!Array.isArray(value.artifact_ids) || value.artifact_ids.length > 8) return null;
    for (const id of value.artifact_ids) {
      if (typeof id !== 'string' || !ARTIFACT_ID.test(id)) return null;
      artifactIds.push(id);
    }
  }

  return {
    schema_version: EXECUTION_SCHEMA_VERSION,
    event_id: eventId,
    trace_id: traceId,
    parent_event_id: parent,
    execution_id: executionId,
    tenant_scope: tenant,
    customer_scope: customer,
    product,
    kind,
    operation,
    status,
    outcome_code: outcome,
    recovery,
    occurred_at: occurredAt,
    evidence,
    attempt,
    provider,
    result_refs: refs,
    artifact_ids: artifactIds,
    redactions: [...redactions].sort(),
  };
}

// ---------------------------------------------------------------------------
// Stable identifiers
// ---------------------------------------------------------------------------

async function stableId(prefix: 'evt' | 'trc', ...parts: string[]): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([EXECUTION_SCHEMA_VERSION, ...parts].join('\u001f')));
  return prefix + '_' + Array.from(new Uint8Array(bytes).slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

const CURSOR_PREFIX = 'gbxc1_';

export interface ExecutionCursorPoint {
  occurred_at: string;
  event_id: string;
}

/**
 * Opaque keyset cursor. It is scoped to the authenticated tenant and the
 * requested kind/filter; a cursor replayed under another tenant or kind is
 * rejected. The cursor is only a pagination hint and never grants access.
 */
export function decodeExecutionCursor(cursor: string, tenant: string, kind: ExecutionKind | 'all'): ExecutionCursorPoint | null {
  if (typeof cursor !== 'string' || !cursor.startsWith(CURSOR_PREFIX) || cursor.length > 512) return null;
  try {
    const body = cursor.slice(CURSOR_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
    const padded = body + '='.repeat((4 - body.length % 4) % 4);
    const parsed = JSON.parse(atob(padded)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.v !== 1 || parsed.t !== tenant || parsed.k !== kind) return null;
    if (typeof parsed.o !== 'string' || !ISO.test(parsed.o) || typeof parsed.e !== 'string' || !EVENT_ID.test(parsed.e)) return null;
    return { occurred_at: parsed.o, event_id: parsed.e };
  } catch {
    return null;
  }
}

export function encodeExecutionCursor(tenant: string, kind: ExecutionKind | 'all', point: ExecutionCursorPoint): string {
  const raw = JSON.stringify({ v: 1, t: tenant, k: kind, o: point.occurred_at, e: point.event_id });
  return CURSOR_PREFIX + btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function iso(seconds: unknown): string | null {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds < 4_102_444_800
    ? new Date(seconds * 1000).toISOString()
    : null;
}

function roleCode(role: unknown): string {
  return typeof role === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(role) ? role : 'custom';
}

// ---------------------------------------------------------------------------
// Source adapters (existing authoritative tables only)
// ---------------------------------------------------------------------------

type Row = Record<string, string | number | null>;

const QUEUE_RECOVERY_LIMIT = 12; // Matches recoverCallJobs' attempt cap in background-outbox.ts.

type TaskState = { status: ExecutionStatus; outcome: string; recovery: ExecutionRecovery; evidence: EvidenceState; receipt: ReceiptState };

function taskState(state: string, failure: string | null, delivery: string | null): TaskState {
  switch (state) {
    case 'queued': return { status: 'pending', outcome: 'queued', recovery: 'not_applicable', evidence: 'complete', receipt: 'none' };
    case 'running': return { status: 'running', outcome: 'running', recovery: 'unknown', evidence: 'complete', receipt: 'none' };
    case 'review': return { status: 'awaiting_approval', outcome: 'awaiting_review', recovery: 'not_applicable', evidence: 'complete', receipt: 'none' };
    case 'approved': return { status: 'awaiting_delivery', outcome: 'approved_local_output', recovery: 'not_applicable', evidence: 'complete', receipt: 'none' };
    case 'publishing': return { status: 'running', outcome: 'publishing', recovery: 'unknown', evidence: 'partial', receipt: 'unverified' };
    case 'check_delivery': return { status: 'uncertain', outcome: 'delivery_unverified', recovery: 'manual_review', evidence: 'partial', receipt: 'unverified' };
    case 'published': return delivery
      ? { status: 'succeeded', outcome: 'delivery_confirmed', recovery: 'not_applicable', evidence: 'complete', receipt: 'accepted' }
      : { status: 'uncertain', outcome: 'delivery_unverified', recovery: 'manual_review', evidence: 'partial', receipt: 'unverified' };
    case 'failed': {
      const retryable = failure === 'execution_timeout' || failure === 'execution_failed' || failure === 'empty_result';
      return { status: 'failed', outcome: failure === 'execution_timeout' ? 'timed_out' : failure === 'empty_result' ? 'empty_result' : 'execution_failed', recovery: retryable ? 'retryable' : 'manual_review', evidence: 'complete', receipt: 'none' };
    }
    case 'blocked': return { status: 'blocked', outcome: failure === 'executor_unconfigured' ? 'executor_unconfigured' : 'blocked', recovery: 'terminal', evidence: 'complete', receipt: 'none' };
    case 'rejected': return { status: 'cancelled', outcome: 'rejected', recovery: 'terminal', evidence: 'complete', receipt: 'none' };
    default: return { status: 'unknown', outcome: 'unknown_state', recovery: 'unknown', evidence: 'partial', receipt: 'unavailable' };
  }
}

async function taskEvents(db: D1Database, tenant: string, before: number, limit: number): Promise<ExecutionEvent[]> {
  const rows = (await db.prepare(`SELECT id,parent_id,role,state,failure_code,delivery_id,touched
    FROM company_tasks WHERE tenant_slug=? AND touched<=? ORDER BY touched DESC,id DESC LIMIT ?`).bind(tenant, before, limit).all<Row>()).results;
  if (!rows.length) return [];
  const byId = new Map(rows.map(r => [String(r.id), r]));
  const root = (row: Row): string => {
    let current = String(row.id), seen = new Set<string>([current]);
    for (let depth = 0; depth < 16; depth++) {
      const parent = current === String(row.id) ? row.parent_id : byId.get(current)?.parent_id;
      if (typeof parent !== 'string' || !parent || seen.has(parent)) break;
      seen.add(parent); current = parent;
    }
    return current;
  };
  const events: ExecutionEvent[] = [];
  for (const row of rows) {
    const state = taskState(String(row.state), row.failure_code === null ? null : String(row.failure_code), row.delivery_id === null ? null : String(row.delivery_id));
    const trace = await stableId('trc', 'task', tenant, root(row));
    const eventId = await stableId('evt', 'task', tenant, String(row.id), String(row.state), String(row.touched));
    const occurred = iso(row.touched);
    if (!occurred) continue;
    const receipt = state.receipt === 'accepted' && row.delivery_id !== null ? String(row.delivery_id) : null;
    // Reference the parent's current event only when that row is in the same
    // page; never invent a parent event id.
    const parentRow = typeof row.parent_id === 'string' ? byId.get(row.parent_id) : undefined;
    const parentEvent = parentRow
      ? await stableId('evt', 'task', tenant, String(parentRow.id), String(parentRow.state), String(parentRow.touched))
      : null;
    events.push({
      schema_version: EXECUTION_SCHEMA_VERSION,
      event_id: eventId,
      trace_id: trace,
      parent_event_id: parentEvent,
      execution_id: 'task:' + String(row.id),
      tenant_scope: tenant,
      customer_scope: null,
      product: 'company',
      kind: row.parent_id === null ? 'task' : 'subagent',
      operation: (row.parent_id === null ? 'task.execute.' : 'subagent.execute.') + roleCode(row.role),
      status: state.status,
      outcome_code: state.outcome,
      recovery: state.recovery,
      occurred_at: occurred,
      evidence: state.evidence,
      attempt: null,
      provider: receipt ? { provider: 'meta_graph', receipt_id: receipt, state: 'accepted' } : null,
      result_refs: receipt ? [receipt] : [],
      artifact_ids: [],
      redactions: [],
    });
  }
  const audits = (await db.prepare(`SELECT seq,task_id,state,at FROM company_audit
    WHERE tenant_slug=? AND at<=? ORDER BY at DESC,seq DESC LIMIT ?`).bind(tenant, before, limit).all<Row>()).results;
  for (const row of audits) {
    const occurred = iso(row.at);
    if (!occurred) continue;
    const task = byId.get(String(row.task_id));
    const trace = await stableId('trc', 'task', tenant, task ? root(task) : String(row.task_id));
    const mapped = taskState(String(row.state), null, null);
    const subagent = !!task && task.parent_id !== null;
    events.push({
      schema_version: EXECUTION_SCHEMA_VERSION,
      event_id: await stableId('evt', 'task-lifecycle', tenant, String(row.seq), String(row.task_id)),
      trace_id: trace,
      parent_event_id: null,
      execution_id: 'task:' + String(row.task_id),
      tenant_scope: tenant,
      customer_scope: null,
      product: 'company',
      kind: subagent ? 'subagent' : 'task',
      operation: subagent ? 'subagent.lifecycle' : 'task.lifecycle',
      status: mapped.status,
      outcome_code: mapped.outcome === 'unknown_state' ? 'lifecycle_state' : mapped.outcome,
      recovery: mapped.recovery,
      occurred_at: occurred,
      evidence: 'complete',
      attempt: null,
      provider: null,
      result_refs: [],
      artifact_ids: [],
      redactions: [],
    });
  }
  return events;
}

async function queueEvents(db: D1Database, tenant: string, before: number, limit: number): Promise<ExecutionEvent[]> {
  const rows = (await db.prepare(`SELECT o.event_id,o.session_id,o.event_type,o.created_at,o.recovery_attempts,
      CASE WHEN b.event_id IS NULL THEN 0 ELSE 1 END AS processed
    FROM voice_background_outbox o LEFT JOIN background_events b ON b.event_id=o.event_id
    WHERE o.tenant_slug=? AND o.created_at<=? ORDER BY o.created_at DESC,o.event_id DESC LIMIT ?`).bind(tenant, before, limit).all<Row>()).results;
  const events: ExecutionEvent[] = [];
  for (const row of rows) {
    const occurred = iso(row.created_at);
    const attempts = typeof row.recovery_attempts === 'number' ? row.recovery_attempts : 0;
    if (!occurred || !['record_turn', 'end_session', 'record_usage'].includes(String(row.event_type))) continue;
    const processed = Number(row.processed) === 1;
    const exhausted = !processed && attempts >= QUEUE_RECOVERY_LIMIT;
    events.push({
      schema_version: EXECUTION_SCHEMA_VERSION,
      event_id: await stableId('evt', 'queue', tenant, String(row.event_id)),
      trace_id: await stableId('trc', 'queue', tenant, String(row.session_id)),
      parent_event_id: null,
      execution_id: null,
      tenant_scope: tenant,
      customer_scope: opaque(row.session_id),
      product: 'voice',
      kind: 'queue',
      operation: 'queue.background.' + String(row.event_type),
      status: processed ? 'succeeded' : exhausted ? 'failed' : attempts ? 'attempted' : 'pending',
      outcome_code: processed ? 'processed' : exhausted ? 'retry_exhausted' : attempts ? 'retry_scheduled' : 'queued',
      recovery: processed ? 'not_applicable' : exhausted ? 'manual_review' : 'retryable',
      occurred_at: occurred,
      evidence: 'complete',
      attempt: attempts,
      provider: null,
      result_refs: [],
      artifact_ids: [],
      redactions: [],
    });
  }
  return events;
}

function toolState(state: string, expired: boolean, exportStatus: string | null, exportId: string | null, actionId: string | null): TaskState {
  switch (state) {
    case 'awaiting_confirmation':
      return expired
        ? { status: 'failed', outcome: 'approval_expired', recovery: 'retryable', evidence: 'complete', receipt: 'none' }
        : { status: 'pending', outcome: 'approval_required', recovery: 'not_applicable', evidence: 'complete', receipt: 'none' };
    case 'executing': return { status: 'running', outcome: 'executing', recovery: 'unknown', evidence: 'partial', receipt: 'unverified' };
    case 'confirmed': {
      const verified = exportStatus === 'confirmed' && !!exportId && (actionId === null || actionId === exportId);
      return verified
        ? { status: 'succeeded', outcome: 'receipt_confirmed', recovery: 'not_applicable', evidence: 'complete', receipt: 'confirmed' }
        : { status: 'uncertain', outcome: 'receipt_mismatch', recovery: 'manual_review', evidence: 'partial', receipt: exportStatus ? 'unverified' : 'none' };
    }
    case 'unconfirmed': return { status: 'uncertain', outcome: 'reconciliation_required', recovery: 'manual_review', evidence: 'partial', receipt: 'unverified' };
    case 'failed': return { status: 'failed', outcome: 'execution_failed', recovery: 'manual_review', evidence: 'partial', receipt: 'unverified' };
    case 'cancelled': return { status: 'cancelled', outcome: 'cancelled', recovery: 'terminal', evidence: 'complete', receipt: 'none' };
    default: return { status: 'unknown', outcome: 'unknown_state', recovery: 'unknown', evidence: 'partial', receipt: 'unavailable' };
  }
}

function integrationActionState(state: string, externalId: string | null): TaskState {
  switch (state) {
    case 'pending': return { status: 'attempted', outcome: 'execution_claimed', recovery: 'unknown', evidence: 'partial', receipt: 'none' };
    case 'confirmed':
      return externalId
        ? { status: 'succeeded', outcome: 'receipt_confirmed', recovery: 'not_applicable', evidence: 'complete', receipt: 'confirmed' }
        : { status: 'uncertain', outcome: 'receipt_missing', recovery: 'manual_review', evidence: 'partial', receipt: 'unverified' };
    case 'failed': return { status: 'failed', outcome: 'execution_failed', recovery: 'retryable', evidence: 'complete', receipt: 'none' };
    case 'uncertain': return { status: 'uncertain', outcome: 'reconciliation_required', recovery: 'manual_review', evidence: 'partial', receipt: 'unverified' };
    case 'cancelled': return { status: 'cancelled', outcome: 'execution_cancelled', recovery: 'terminal', evidence: 'complete', receipt: 'none' };
    case 'refunded': return { status: 'cancelled', outcome: 'execution_refunded', recovery: 'terminal', evidence: 'complete', receipt: 'unverified' };
    default: return { status: 'unknown', outcome: 'unknown_state', recovery: 'unknown', evidence: 'partial', receipt: 'unavailable' };
  }
}

async function toolEvents(db: D1Database, tenant: string, before: number, limit: number): Promise<{ events: ExecutionEvent[]; integrationAvailable: boolean }> {
  const now = Math.floor(Date.now() / 1000);
  const actions = (await db.prepare(`SELECT a.id,a.session_id,a.conversation_id,a.service,a.state,a.external_id,a.expires_at,a.updated_at
    FROM owner_business_actions a
    WHERE a.tenant_slug=? AND a.updated_at<=? ORDER BY a.updated_at DESC,a.id DESC LIMIT ?`).bind(tenant, before, limit).all<Row>()).results;
  const events: ExecutionEvent[] = [];
  for (const row of actions) {
    const occurred = iso(row.updated_at);
    if (!occurred || !['crm', 'desk'].includes(String(row.service))) continue;
    const state = toolState(String(row.state), typeof row.expires_at === 'number' && row.expires_at <= now, null, null, typeof row.external_id === 'string' ? row.external_id : null);
    const receipt = null;
    events.push({
      schema_version: EXECUTION_SCHEMA_VERSION,
      event_id: await stableId('evt', 'tool', tenant, String(row.id), String(row.state), String(row.updated_at)),
      trace_id: await stableId('trc', 'tool', tenant, String(row.session_id)),
      parent_event_id: null,
      execution_id: 'owner_action:' + String(row.id),
      tenant_scope: tenant,
      customer_scope: opaque(row.conversation_id),
      product: 'voice',
      kind: 'tool',
      operation: 'tool.' + String(row.service) + '.sync',
      status: state.status,
      outcome_code: state.outcome,
      recovery: state.recovery,
      occurred_at: occurred,
      evidence: state.evidence,
      attempt: null,
      provider: null,
      result_refs: [],
      artifact_ids: [],
      redactions: [],
    });
  }
  let integrationAvailable = true;
  try {
    // Generic external integration action ledger. One logical action per
    // (tenant, provider, idempotency_key): retries mutate the same row, so
    // state events share a trace and never produce a second receipt ref.
    const integrations = (await db.prepare(`SELECT provider,operation,idempotency_key,state,external_id,updated_at
      FROM integration_actions WHERE tenant_slug=? AND updated_at<=?
      ORDER BY updated_at DESC,provider,idempotency_key LIMIT ?`).bind(tenant, before, limit).all<Row>()).results;
    for (const row of integrations) {
      const occurred = iso(row.updated_at);
      const provider = typeof row.provider === 'string' && PROVIDER.test(row.provider) ? row.provider : null;
      if (!occurred || !provider) continue;
      const key = String(row.idempotency_key);
      const externalId = row.state === 'confirmed' && typeof row.external_id === 'string' && RECEIPT_ID.test(row.external_id) ? row.external_id : null;
      const state = integrationActionState(String(row.state), externalId);
      const opCode = code(row.operation);
      const operation = opCode && ('tool.' + provider + '.' + opCode).length <= 64 ? 'tool.' + provider + '.' + opCode : 'tool.' + provider + '.custom';
      const receipt = state.receipt === 'confirmed' && externalId ? externalId : null;
      events.push({
        schema_version: EXECUTION_SCHEMA_VERSION,
        event_id: await stableId('evt', 'integration', tenant, provider, key, String(row.state), String(row.updated_at), externalId ?? ''),
        trace_id: await stableId('trc', 'integration', tenant, provider, key),
        parent_event_id: null,
        // No mizan.workspace.v1 kind exists for generic integration actions;
        // the stable trace groups attempts without guessing a workspace id.
        execution_id: null,
        tenant_scope: tenant,
        customer_scope: null,
        product: 'company',
        kind: 'tool',
        operation,
        status: state.status,
        outcome_code: state.outcome,
        recovery: state.recovery,
        occurred_at: occurred,
        evidence: state.evidence,
        attempt: null,
        provider: receipt
          ? { provider, receipt_id: receipt, state: 'confirmed' }
          : state.receipt === 'unverified'
            ? { provider, receipt_id: null, state: 'unverified' }
            : null,
        result_refs: receipt ? [receipt] : [],
        artifact_ids: [],
        redactions: [],
      });
    }
  } catch {
    integrationAvailable = false;
  }
  return { events, integrationAvailable };
}

// ---------------------------------------------------------------------------
// Authorization-aware reader
// ---------------------------------------------------------------------------

export async function glassboxTenantScope(db: D1Database, user: SessionUser, admin: boolean, requestedTenant: string | null): Promise<string | null> {
  const role = admin ? 'super_admin' : 'clinic_admin';
  if (user.role !== role) return null;
  // The tenant is the signed session's tenant. A requested tenant is only a
  // selector that must match it; it is never used as the scope.
  if (requestedTenant !== null && requestedTenant !== user.tenantSlug) return null;
  const tenant = user.tenantSlug;
  if (!TENANT.test(tenant)) return null;
  const member = await db.prepare(`SELECT 1 FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug
    WHERE u.id=? AND u.tenant_slug=? AND u.role=? AND t.status<>'suspended'`).bind(user.id, tenant, role).first();
  return member ? tenant : null;
}

export async function executionEvidence(
  env: { DB: D1Database },
  user: SessionUser,
  admin: boolean,
  requestedTenant: string | null,
  query: ExecutionQuery = {},
): Promise<ExecutionEvidence | null> {
  const tenant = await glassboxTenantScope(env.DB, user, admin, requestedTenant);
  if (!tenant) return null;
  const kind = query.kind ?? 'all';
  const limit = Number.isSafeInteger(query.limit) && query.limit! > 0 && query.limit! <= 200 ? query.limit! : 50;
  const cursor = query.cursor ? decodeExecutionCursor(query.cursor, tenant, kind) : null;
  if (query.cursor && !cursor) return null;
  const cursorSeconds = cursor ? Math.floor(Date.parse(cursor.occurred_at) / 1000) : null;
  const before = cursorSeconds !== null
    ? cursorSeconds
    : Number.isSafeInteger(query.before) && query.before! > 0 ? query.before! : Math.floor(Date.now() / 1000);
  const fetchLimit = query.id || query.cursor ? 200 : Math.min(200, Math.max(limit * 5, 60));
  const source_status: Record<ExecutionKind, SourceState> = { tool: 'available', task: 'available', queue: 'available', subagent: 'available' };
  const events: ExecutionEvent[] = [];
  // Subagent rows are company tasks with a parent link, so one task read
  // covers both kinds and both source states.
  try {
    const tasks = await taskEvents(env.DB, tenant, before, fetchLimit);
    events.push(...tasks);
  } catch {
    source_status.task = 'unavailable';
    source_status.subagent = 'unavailable';
  }
  try {
    events.push(...await queueEvents(env.DB, tenant, before, fetchLimit));
    // The outbox is a recovery ledger: successful jobs are deleted and
    // background_events has no tenant column, so processed history is partial.
    source_status.queue = 'partial';
  } catch { source_status.queue = 'unavailable'; }
  try {
    const tools = await toolEvents(env.DB, tenant, before, fetchLimit);
    events.push(...tools.events);
    if (!tools.integrationAvailable) source_status.tool = 'partial';
  } catch { source_status.tool = 'unavailable'; }

  const unique = new Map<string, ExecutionEvent>();
  for (const event of events) {
    if (kind !== 'all' && event.kind !== kind) continue;
    if (query.id && event.event_id !== query.id && event.trace_id !== query.id && event.execution_id !== query.id) continue;
    unique.set(event.event_id, event);
  }
  const sorted = [...unique.values()].sort((a, b) => b.occurred_at.localeCompare(a.occurred_at) || b.event_id.localeCompare(a.event_id));
  const remaining = cursor
    ? sorted.filter(event => event.occurred_at < cursor.occurred_at
      || (event.occurred_at === cursor.occurred_at && event.event_id < cursor.event_id))
    : sorted;
  const page = remaining.slice(0, limit);
  const truncated = remaining.length > limit;
  const last = page[page.length - 1];
  return {
    schema_version: EXECUTION_SCHEMA_VERSION,
    tenant_scope: tenant,
    generated_at: new Date().toISOString(),
    source_status,
    events: page,
    truncated,
    next_cursor: truncated && last
      ? encodeExecutionCursor(tenant, kind, { occurred_at: last.occurred_at, event_id: last.event_id })
      : null,
  };
}
