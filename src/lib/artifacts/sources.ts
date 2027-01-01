// Artifact sources.
//
// There is no second artifact store. References are derived on demand from
// records that already exist and are already authorized through the signed
// dashboard session:
//   - approved/visible owner task results (company_tasks via listChatTasks)
//   - stored assistant report messages (voice_chat_messages, "## " reports)
//
// Anything that is not actually present and retrievable is omitted. Source
// failures are reported as unavailable rather than filled with fabricated
// documents, receipts or downloads.
import type { SessionUser } from "../auth";
import type { CapabilityEnv } from "../capabilities";
import type { OwnerRole } from "../capabilities";
import type { ChatActor } from "../runtime-context";
import { listChatTasks, ownerTaskAllowed } from "../owner-tasks";
import { ensureChatSchema } from "../support";
import { storedReportHtml } from "../report-files";
import { redactPII } from "../crypto";
import {
  ArtifactTooLargeError, buildArtifactReference, cleanTitle, isArtifactId,
  type ArtifactContent, type ArtifactDelivery, type ArtifactReference, type ArtifactSourceRef,
} from "./contract";
import { deliveryCapability } from "./delivery";

export type ArtifactEnv = CapabilityEnv;

export interface ArtifactListOptions {
  limit?: number;
  before?: number | null;
}

export interface ArtifactHistory {
  artifacts: ArtifactReference[];
  truncated: boolean;
  sources: { tasks: string; messages: string };
}

export interface ResolvedArtifact {
  reference: ArtifactReference;
  content: ArtifactContent;
  text: string;
}

export const ARTIFACT_DEFAULT_LIMIT = 20;
export const ARTIFACT_MAX_LIMIT = 50;
const MAX_SCAN_MESSAGES = 200;

export function artifactActor(user: SessionUser): ChatActor {
  const role: OwnerRole = user.role === "super_admin" ? "platform_owner"
    // NOTE (legacy): 'clinic_admin' is the stored D1 role value; mapped to the
    // generic display role tenant_admin.
    : user.role === "clinic_admin" || user.role === "tenant_admin" ? "tenant_admin" : "employee";
  return {
    channel: "dashboard",
    sender: user.id,
    role,
    conversationId: (role === "employee" ? "employee:" : "owner:") + user.id,
  };
}

// Rechecks current membership, role and tenant status from the signed session
// claims. Tenant scope always comes from the session, never from a request.
export async function artifactMember(db: D1Database, user: SessionUser): Promise<boolean> {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/u.test(user.tenantSlug)) return false;
  return !!(await db.prepare(`SELECT 1 AS ok FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug
    WHERE u.id=? AND u.tenant_slug=? AND u.role=? AND t.status<>'suspended'`)
    .bind(user.id, user.tenantSlug, user.role).first());
}

function historyLimit(value: number | undefined): number {
  if (!Number.isInteger(value) || !value || value < 1) return ARTIFACT_DEFAULT_LIMIT;
  return Math.min(value, ARTIFACT_MAX_LIMIT);
}

async function buildReportArtifact(input: {
  tenant: string;
  title: string;
  text: string;
  createdAt: number;
  source: ArtifactSourceRef;
  delivery: ArtifactDelivery;
}): Promise<ResolvedArtifact | null> {
  const title = cleanTitle(redactPII(input.title));
  const html = storedReportHtml({ title, result: input.text, recordId: input.source.id, createdAt: input.createdAt });
  try {
    const built = await buildArtifactReference({
      tenant: input.tenant,
      kind: "report",
      title,
      createdAt: input.createdAt,
      source: input.source,
      content: { mime: "text/html; charset=utf-8", body: html },
      delivery: input.delivery,
    });
    return { ...built, text: input.text };
  } catch (error) {
    // Oversized or malformed entries are not surfaced as artifacts.
    if (error instanceof ArtifactTooLargeError) return null;
    return null;
  }
}

async function collect(
  env: ArtifactEnv,
  user: SessionUser,
  options: ArtifactListOptions
): Promise<{ items: ResolvedArtifact[]; sources: ArtifactHistory["sources"] }> {
  const delivery = deliveryCapability(env);
  const actor = artifactActor(user);
  const items: ResolvedArtifact[] = [];
  const sources = { tasks: "not_authorized", messages: "available" };

  try {
    if (!await ownerTaskAllowed(env, user.tenantSlug, actor)) {
      sources.tasks = "not_authorized";
    } else {
      const tasks = await listChatTasks(env, user.tenantSlug, actor);
      sources.tasks = "available";
      for (const task of tasks) {
        if (!task.result) continue;
        const artifact = await buildReportArtifact({
          tenant: user.tenantSlug,
          title: task.label,
          text: task.result,
          createdAt: task.touched,
          source: { type: "task", id: task.id, label: task.label },
          delivery,
        });
        if (artifact) items.push(artifact);
      }
    }
  } catch {
    sources.tasks = "unavailable";
  }

  try {
    await ensureChatSchema(env.DB);
    const { results } = await env.DB.prepare(`SELECT id,body,created_at AS createdAt FROM voice_chat_messages
      WHERE tenant_slug=? AND conversation_id=? AND role='mizan' AND substr(body,1,3)='## '
      ORDER BY id DESC LIMIT ?`).bind(user.tenantSlug, actor.conversationId, MAX_SCAN_MESSAGES)
      .all<{ id: number; body: string; createdAt: number }>();
    for (const row of results) {
      const title = row.body.split("\n")[0].slice(3).trim();
      const artifact = await buildReportArtifact({
        tenant: user.tenantSlug,
        title,
        text: row.body,
        createdAt: row.createdAt,
        source: { type: "tool", id: "support-message:" + row.id, label: "support-report" },
        delivery,
      });
      if (artifact) items.push(artifact);
    }
  } catch {
    sources.messages = "unavailable";
  }

  const unique = new Map<string, ResolvedArtifact>();
  for (const item of items) if (!unique.has(item.reference.id)) unique.set(item.reference.id, item);
  let list = [...unique.values()].sort((a, b) =>
    b.reference.created_at - a.reference.created_at || a.reference.id.localeCompare(b.reference.id));
  if (typeof options.before === "number") list = list.filter(item => item.reference.created_at < options.before!);
  return { items: list, sources };
}

export async function listArtifacts(env: ArtifactEnv, user: SessionUser, options: ArtifactListOptions = {}): Promise<ArtifactHistory> {
  const limit = historyLimit(options.limit);
  const { items, sources } = await collect(env, user, { limit, before: options.before ?? null });
  return { artifacts: items.slice(0, limit).map(item => item.reference), truncated: items.length > limit, sources };
}

// Resolves only within the caller's tenant and authorized conversation scope.
// Unknown, foreign-tenant and guessed ids all resolve to null (the API returns
// the same 404 for each).
export async function resolveArtifact(env: ArtifactEnv, user: SessionUser, id: string): Promise<ResolvedArtifact | null> {
  if (!isArtifactId(id)) return null;
  const { items } = await collect(env, user, { limit: Number.MAX_SAFE_INTEGER, before: null });
  return items.find(item => item.reference.id === id) ?? null;
}
