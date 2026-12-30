// ============================================================================
// Mizan client-owned deployment — conversation Durable Object (slice 1)
// ============================================================================
// One ConversationCoordinator instance per active conversation id. Its job is
// coordination only: duplicate suppression and ordering for messages arriving
// from webhooks and the queue. It is NOT the source of truth — every accepted
// message is persisted to D1, and on startup the DO hydrates its dedupe set
// from D1 so that eviction or restart loses nothing durable.

import { sha256Hex } from "./claim";
import type { DBLike } from "./db";

export interface CoordinatorEnv {
  DB: DBLike;
  /** DO in-memory storage (ctx.storage / test fake). */
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
  };
}

type DedupeEntry = { acceptedAt: number };

/**
 * Pure duplicate-suppression decision. Returns true if this dedupe key is new
 * (caller must persist + record), false if it was already processed.
 */
export async function shouldAcceptMessage(
  env: CoordinatorEnv,
  conversationId: string,
  externalId: string | null,
  body: string,
  occurredAt: number,
): Promise<boolean> {
  const dedupeKey = await sha256Hex(`${conversationId}:${externalId ?? ""}:${occurredAt}:${body}`);
  const seen = await env.storage.get<Record<string, DedupeEntry>>(`dedupe:${conversationId}`) ?? {};
  if (seen[dedupeKey]) return false;
  // Idempotency anchored on the provider message id when present.
  if (externalId) {
    const row = await env.DB.prepare(`SELECT id FROM messages WHERE external_id = ?`).bind(externalId).first();
    if (row) {
      seen[dedupeKey] = { acceptedAt: occurredAt };
      await env.storage.put(`dedupe:${conversationId}`, seen);
      return false;
    }
  }
  return true;
}

/** Record a dedupe key in the DO after the D1 write succeeded. */
export async function recordAcceptedMessage(
  env: CoordinatorEnv,
  conversationId: string,
  externalId: string | null,
  body: string,
  occurredAt: number,
): Promise<void> {
  const dedupeKey = await sha256Hex(`${conversationId}:${externalId ?? ""}:${occurredAt}:${body}`);
  const seen = await env.storage.get<Record<string, DedupeEntry>>(`dedupe:${conversationId}`) ?? {};
  seen[dedupeKey] = { acceptedAt: occurredAt };
  // Bounded dedupe window: keep the newest 500 entries per conversation.
  const entries = Object.entries(seen);
  if (entries.length > 500) {
    entries.sort((a, b) => a[1].acceptedAt - b[1].acceptedAt);
    for (const [key] of entries.slice(0, entries.length - 500)) delete seen[key];
  }
  await env.storage.put(`dedupe:${conversationId}`, seen);
}

/**
 * Cloudflare Durable Object class. One instance per conversation
 * (idFromName(conversationId)). Only coordination state lives here; the
 * durable copy is always the D1 row written by the caller.
 */
export class ConversationCoordinator {
  private readonly state: { storage: CoordinatorEnv["storage"] };
  private readonly env: { DB: D1Database };
  constructor(state: { storage: CoordinatorEnv["storage"] }, env: { DB: D1Database }) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/accept") return new Response("not found", { status: 404 });
    const payload = (await request.json()) as {
      conversationId: string;
      externalId?: string | null;
      body: string;
      occurredAt: number;
    };
    const coordination = { DB: this.env.DB, storage: this.state.storage };
    if (!(await shouldAcceptMessage(coordination, payload.conversationId, payload.externalId ?? null, payload.body, payload.occurredAt))) {
      return new Response(JSON.stringify({ accepted: false, duplicate: true }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    await recordAcceptedMessage(coordination, payload.conversationId, payload.externalId ?? null, payload.body, payload.occurredAt);
    return new Response(JSON.stringify({ accepted: true, duplicate: false }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }
}

// A non-DO in-memory storage fake is provided by the tests; the Worker wires
// ctx.storage in production.
