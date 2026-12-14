/**
 * Glass Box operational event v2 (Mizan unified contract).
 *
 * Validates and normalizes a v2 operation event against
 * glassbox-operations-v2.schema.json without free text: every field is a code
 * from the contract vocabulary. This module never invents a tenant mapping: a
 * caller must pass the canonical commercial tenant id resolved server-side,
 * and the event's tenant_id must equal it. No mapping means no shared export.
 */

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const PRODUCTS = ["voice", "ai_hub"] as const;
const CATEGORIES = ["interaction", "request", "booking", "contact_record", "support_record", "invoice", "message_reply", "company_task", "api_execution"] as const;
const STATES = ["received", "recorded", "planned", "executing", "verified", "delivered", "pending_approval", "waiting", "failed", "cancelled", "requires_follow_up"] as const;
const OUTCOMES = ["received", "persisted", "planned", "execution_started", "provider_confirmed", "provider_accepted", "delivery_confirmed", "approval_required", "waiting", "execution_failed", "cancelled", "reconciliation_required", "unavailable"] as const;
const NEXT_ACTIONS = ["review", "approve", "reconcile", "retry_after_review", "follow_up", "none"] as const;

/** state -> the outcome codes the contract allows for it. */
const STATE_OUTCOMES: Record<string, readonly string[]> = {
  received: ["received"],
  recorded: ["persisted"],
  planned: ["planned"],
  executing: ["execution_started"],
  verified: ["provider_confirmed", "provider_accepted"],
  delivered: ["delivery_confirmed"],
  pending_approval: ["approval_required"],
  waiting: ["waiting"],
  failed: ["execution_failed", "reconciliation_required", "unavailable"],
  cancelled: ["cancelled"],
  requires_follow_up: ["reconciliation_required"],
};

/** Categories that always describe an interaction and need a real interaction id. */
const INTERACTION_CATEGORIES = new Set(["interaction", "message_reply"]);

export interface GlassboxEventV2 {
  schema_version: "2.0";
  event_id: string;
  tenant_id: string;
  product: "voice" | "ai_hub";
  operation_id: string;
  interaction_id: string | null;
  occurred_at: string;
  category: typeof CATEGORIES[number];
  state: typeof STATES[number];
  outcome_code: typeof OUTCOMES[number];
  evidence_ref?: string;
  delivery_ref?: string;
  trace_id?: string;
  next_action?: typeof NEXT_ACTIONS[number];
}

export type GlassboxValidation =
  | { valid: true; event: GlassboxEventV2 }
  | { valid: false; reason: string };

const oneOf = (list: readonly string[]) => `must be one of ${list.join(", ")}`;

function optionalId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && ID.test(value));
}

/**
 * Validates the schema-level rules (the fixtures' "schema" half). Authorization
 * against a resolved tenant is a separate check: see `tenantAuthorized`.
 */
export function validateGlassboxEvent(input: unknown): GlassboxValidation {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { valid: false, reason: "event must be an object" };
  const e = input as Record<string, unknown>;
  const allowed = new Set(["schema_version", "event_id", "tenant_id", "product", "operation_id", "interaction_id", "occurred_at",
    "category", "state", "outcome_code", "evidence_ref", "delivery_ref", "trace_id", "next_action"]);
  for (const key of Object.keys(e)) if (!allowed.has(key)) return { valid: false, reason: `unexpected field ${key}` };
  if (e.schema_version !== "2.0") return { valid: false, reason: "schema_version must be 2.0" };
  for (const key of ["event_id", "tenant_id", "operation_id"] as const) {
    if (typeof e[key] !== "string" || !ID.test(e[key] as string)) return { valid: false, reason: `${key} is not a valid id` };
  }
  if (!PRODUCTS.includes(e.product as typeof PRODUCTS[number])) return { valid: false, reason: `product ${oneOf(PRODUCTS)}` };
  if (e.interaction_id !== null && (typeof e.interaction_id !== "string" || !ID.test(e.interaction_id))) {
    return { valid: false, reason: "interaction_id must be a valid id or null" };
  }
  const at = typeof e.occurred_at === "string" ? Date.parse(e.occurred_at) : Number.NaN;
  if (!Number.isFinite(at) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/u.test(e.occurred_at as string)) {
    return { valid: false, reason: "occurred_at must be a UTC date-time" };
  }
  if (!CATEGORIES.includes(e.category as typeof CATEGORIES[number])) return { valid: false, reason: `category ${oneOf(CATEGORIES)}` };
  if (!STATES.includes(e.state as typeof STATES[number])) return { valid: false, reason: `state ${oneOf(STATES)}` };
  if (!OUTCOMES.includes(e.outcome_code as typeof OUTCOMES[number])) return { valid: false, reason: `outcome_code ${oneOf(OUTCOMES)}` };
  if (!STATE_OUTCOMES[e.state as string].includes(e.outcome_code as string)) {
    return { valid: false, reason: `state ${e.state} does not permit outcome ${e.outcome_code}` };
  }
  if (INTERACTION_CATEGORIES.has(e.category as string) && e.interaction_id === null) {
    return { valid: false, reason: "an interaction event requires an interaction_id" };
  }
  for (const key of ["evidence_ref", "delivery_ref", "trace_id"] as const) {
    if (!optionalId(e[key])) return { valid: false, reason: `${key} is not a valid id` };
  }
  if (e.next_action !== undefined && !NEXT_ACTIONS.includes(e.next_action as typeof NEXT_ACTIONS[number])) {
    return { valid: false, reason: `next_action ${oneOf(NEXT_ACTIONS)}` };
  }
  // A delivery reference is only meaningful for a delivered event, and a
  // delivered event needs both delivery and evidence references.
  if (e.delivery_ref !== undefined && e.state !== "delivered") {
    return { valid: false, reason: "delivery_ref is only permitted when delivered" };
  }
  if (e.state === "delivered" && (e.delivery_ref === undefined || e.evidence_ref === undefined)) {
    return { valid: false, reason: "delivered requires evidence_ref and delivery_ref" };
  }
  if (e.state === "verified" && e.evidence_ref === undefined) {
    return { valid: false, reason: "verified requires evidence_ref" };
  }
  return { valid: true, event: e as unknown as GlassboxEventV2 };
}

/**
 * The independent authorization check: the event's tenant_id must equal the
 * canonical commercial id the server resolved for this request. A local slug,
 * a model-supplied value or a syntactically valid but unmapped id is rejected.
 */
export function tenantAuthorized(event: { tenant_id: string }, resolvedTenantId: string | null): boolean {
  return typeof resolvedTenantId === "string" && resolvedTenantId.length > 0 && event.tenant_id === resolvedTenantId;
}

/**
 * Reduces a v2 event to the stored row shape. Only sanitized codes are kept;
 * there is no free text, prompt, transcript, tool argument, cost or URL.
 */
export function storeEvent(db: D1Database, event: GlassboxEventV2, resolvedTenantId: string | null) {
  if (!tenantAuthorized(event, resolvedTenantId)) return null;
  return db.prepare(`INSERT OR IGNORE INTO glassbox_operation_events
    (tenant_slug, product, event_id, operation_id, interaction_id, category, state, outcome_code, occurred_at, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(resolvedTenantId, event.product, event.event_id, event.operation_id, event.interaction_id,
      event.category, event.state, event.outcome_code, Math.floor(Date.parse(event.occurred_at) / 1000), JSON.stringify(event));
}
