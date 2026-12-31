// ============================================================================
// Mizan client-owned deployment — cron + queue processing (slice 1)
// ============================================================================

import { ensureInstallation } from "./claim";
import { shouldAcceptMessage, recordAcceptedMessage } from "./conversation-coordinator";
import type { ClientEnv } from "./index";
import type { DBLike } from "./db";
import { runOpsChecks, type OpsReport } from "./ops";

/** Minimal in-memory DO storage stand-in when the DO binding is not wired. */
function memoryStorage() {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string): Promise<T | undefined> { return Promise.resolve(map.get(key) as T | undefined); },
    put<T>(key: string, value: T): Promise<void> { map.set(key, value); return Promise.resolve(); },
  };
}

/** Persist one message to D1 (the durable copy), coordinated by the DO. */
export async function persistMessage(
  env: { DB: DBLike },
  message: { channel: string; conversationId: string; externalId: string | null; body: string; occurredAt: number },
  storage: ReturnType<typeof memoryStorage> = memoryStorage(),
): Promise<{ accepted: boolean; duplicate: boolean }> {
  const coordination = { DB: env.DB, storage };
  if (!(await shouldAcceptMessage(coordination, message.conversationId, message.externalId, message.body, message.occurredAt))) {
    return { accepted: false, duplicate: true };
  }
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO conversations (id, channel, status, created_at, updated_at, last_message_at)
     VALUES (?, ?, 'active', ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET status = 'active', updated_at = ?, last_message_at = ?`,
  ).bind(
    message.conversationId, message.channel, message.occurredAt, now, message.occurredAt,
    now, message.occurredAt,
  ).run();
  await env.DB.prepare(
    `INSERT INTO messages (id, conversation_id, direction, body, external_id, dedupe_key, created_at)
     VALUES (?, ?, 'inbound', ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(), message.conversationId, message.body, message.externalId,
    `${message.conversationId}:${message.occurredAt}:${message.body.length}`, message.occurredAt,
  ).run();
  await recordAcceptedMessage(coordination, message.conversationId, message.externalId, message.body, message.occurredAt);
  return { accepted: true, duplicate: false };
}

/** Queue consumer: idempotent message persistence; failures land in failed_jobs. */
export async function processQueueMessage(env: ClientEnv, body: { type: string; [key: string]: unknown }): Promise<void> {
  if (body.type === "process_message") {
    await persistMessage(env, {
      channel: String(body.channel),
      conversationId: String(body.conversationId),
      externalId: (body.externalId as string | null) ?? null,
      body: String(body.body),
      occurredAt: Number(body.occurredAt ?? Math.floor(Date.now() / 1000)),
    });
    return;
  }
  throw new Error(`unknown queue message type: ${body.type}`);
}

/**
 * Cron: health verification, claim expiry cleanup and retention enforcement.
 * Expiry checks never disable the core product — an expired license/support
 * window (later slices) must only turn off optional services, not this data
 * plane. Here: stale unclaimed claim codes are cleared; retention deletes
 * messages older than RETENTION_DAYS (only when set).
 */
export async function runCron(env: ClientEnv): Promise<{ health: string; clearedClaim: boolean; deletedMessages: number; ops: OpsReport | null }> {
  const now = Math.floor(Date.now() / 1000);
  const installation = await ensureInstallation(env);

  let clearedClaim = false;
  if (
    installation.status === "unclaimed" &&
    installation.claim_expires_at && now > installation.claim_expires_at
  ) {
    await env.DB.prepare(
      `UPDATE installation_state SET claim_code_hash = NULL, claim_expires_at = NULL WHERE id = 'installation'`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, 'system', 'claim_code_expired', '', ?)`,
    ).bind(crypto.randomUUID(), now).run();
    clearedClaim = true;
  }

  const retentionDays = Number(env.RETENTION_DAYS ?? 0);
  let deletedMessages = 0;
  if (retentionDays > 0) {
    const cutoff = now - retentionDays * 24 * 60 * 60;
    const result = await env.DB.prepare(`DELETE FROM messages WHERE created_at < ?`).bind(cutoff).run();
    deletedMessages = result.meta.changes ?? 0;
  }

  // Slice-3 ops checks: token expiry risk, webhook/queue failures, usage
  // limits, storage/retention, update availability. Best-effort and guarded —
  // a missing slice-3 table or binding never breaks the cron.
  let ops: OpsReport | null = null;
  try {
    ops = await runOpsChecks(env);
  } catch {
    ops = null;
  }

  const health = await env.DB.prepare(`SELECT 1 AS ok`).first() ? "ok" : "degraded";
  await env.DB.prepare(
    `INSERT INTO audit_events (id, actor, action, detail, created_at) VALUES (?, 'system', 'cron_tick', ?, ?)`,
  ).bind(crypto.randomUUID(), JSON.stringify({ health, clearedClaim, deletedMessages, ops }), now).run();

  return { health, clearedClaim, deletedMessages, ops };
}
