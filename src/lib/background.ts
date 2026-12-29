import { recordCallEvidence } from './glassbox-events';
import type { BackgroundMessage } from '../agent';
import { callEventId } from './background-outbox';
import { redactPII } from './crypto';
import {updateCallSessionOutcome} from "./conversation-manager/db";
import {settleCallContact} from "./private-contact";
import {releaseVoiceCall} from './voice-access';
import {processLearningObservation} from './learning-observation';
import { Observability } from './observability';

export async function processBackgroundMessage(msg: Exclude<BackgroundMessage, {type: 'customer_message' | 'company_task'}>, env: {DB:D1Database; CONTACT_ENC_KEY?:string; LEARNING_OBSERVATION_TENANT?:string}): Promise<void> {
  if (msg.type === 'observe_learning') return processLearningObservation(env,msg);
  const eventId = callEventId(msg);
  const now = Math.floor(Date.now()/1000);
  const occurredAt = Number.isSafeInteger(msg.occurredAt) && msg.occurredAt! > 0 ? Math.min(now,msg.occurredAt!) : now;
  const obs = new Observability({ DB: env.DB });
  let ensureSession: D1PreparedStatement | null = null;
  let mutation: D1PreparedStatement;
  switch (msg.type) {
    case 'record_turn':
      // One logical call record per admitted call: a turn must never exist
      // without its session, or the dashboard JOIN hides the call entirely.
      // Re-assert the row before the turn. INSERT OR IGNORE leaves a completed
      // session completed, so a late turn attaches to the closed call record
      // instead of being dropped or reopening it.
      ensureSession = env.DB.prepare(`INSERT OR IGNORE INTO call_sessions
        (id,tenant_slug,direction,call_status,started_at)
        SELECT ?,?,'inbound','active',? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`)
        .bind(msg.sessionId,msg.tenantSlug,occurredAt,msg.tenantSlug);
      // First delivery of a logical turn wins: the same (session, turn_index)
      // from a different event id (DO restart collision, outbox replay with a
      // recomputed id) must not fragment the transcript. A turn may land after
      // its session is completed: end_session can be consumed before a turn
      // that was already accepted from the call, and dropping it would lose
      // the caller's or Mizan's final words. The turn insert never changes the
      // session row, so it cannot resurrect a finished call as "active".
      const turnIndex = msg.turnIndex ?? 0;
      const indexGuard = Number.isSafeInteger(turnIndex) && turnIndex > 0;
      mutation = env.DB.prepare(`INSERT INTO call_turns
        (id,session_id,tenant_slug,turn_index,speaker,transcript_redacted,latency_ms,created_at)
        SELECT ?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM background_events WHERE event_id = ?)
          AND EXISTS (SELECT 1 FROM call_sessions s WHERE s.id = ? AND s.tenant_slug = ?)
          ${indexGuard ? 'AND NOT EXISTS (SELECT 1 FROM call_turns t WHERE t.tenant_slug = ? AND t.session_id = ? AND t.turn_index = ?)' : ''}`)
        .bind(eventId,msg.sessionId,msg.tenantSlug,turnIndex,msg.speaker ?? 'caller',redactPII(msg.transcript ?? ''),msg.latencyMs ?? null,occurredAt,eventId,msg.sessionId,msg.tenantSlug,
          ...(indexGuard ? [msg.tenantSlug,msg.sessionId,turnIndex] : []));
      break;
    case 'record_usage':
      // The tenant is never taken from the message alone: usage is billed to
      // the tenant that owns the admitted call session.
      mutation = env.DB.prepare(`INSERT INTO tenant_usage (tenant_slug,metric,value,recorded_at)
        SELECT s.tenant_slug, 'call_count', 1, ? FROM call_sessions s
        WHERE s.id = ? AND s.tenant_slug = ? AND NOT EXISTS (SELECT 1 FROM background_events WHERE event_id = ?)`)
        .bind(occurredAt,msg.sessionId,msg.tenantSlug,eventId);
      break;
    case 'end_session':
      // A zero-turn call whose connect-time insert failed still gets its one
      // logical record, completed by the UPDATE below in the same batch.
      ensureSession = env.DB.prepare(`INSERT OR IGNORE INTO call_sessions
        (id,tenant_slug,direction,call_status,started_at)
        SELECT ?,?,'inbound','active',? WHERE EXISTS (SELECT 1 FROM tenants WHERE slug=? AND status<>'suspended')`)
        .bind(msg.sessionId,msg.tenantSlug,occurredAt,msg.tenantSlug);
      mutation = env.DB.prepare(`UPDATE call_sessions SET call_status = 'completed', ended_at = MAX(started_at,?)
        WHERE id = ? AND tenant_slug = ? AND ended_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM background_events WHERE event_id = ?)`)
        .bind(occurredAt,msg.sessionId,msg.tenantSlug,eventId);
      break;
    default: throw new Error('Unknown background event');
  }
  // D1 batch is transactional. A crash cannot leave the write without its dedupe marker.
  // First-audio latency per agent turn, plus the LLM share of it when known:
  // the difference is TTS/playback time and shows where a slow turn spent it.
  const measured = (value: unknown) => Number.isFinite(value) && (value as number) >= 0 && (value as number) <= 120000;
  const measurements = msg.type === "record_turn" && msg.speaker === "agent" && measured(msg.firstAudioMs)
    ? [env.DB.prepare(`INSERT OR IGNORE INTO voice_audio_measurements (turn_id, tenant_slug, latency_ms, llm_ms, created_at)
        SELECT id, tenant_slug, ?, ?, ? FROM call_turns WHERE id = ? AND tenant_slug = ?`)
        .bind(msg.firstAudioMs, measured(msg.latencyMs) ? msg.latencyMs : null, occurredAt, eventId, msg.tenantSlug)]
    : [];
  const markEvent = env.DB.prepare("INSERT OR IGNORE INTO background_events (event_id) VALUES (?)").bind(eventId);
  const writes = [...(ensureSession ? [ensureSession] : []), mutation, ...measurements, markEvent];
  try {
    await env.DB.batch(writes);
  } catch (error) {
    if (!measurements.length || !/no such table: (?:main\.)?voice_audio_measurements\b/i.test(String(error))) throw error;
    // Keep transcript and dedupe writes atomic while the measurement migration rolls out.
    await env.DB.batch([...(ensureSession ? [ensureSession] : []), mutation, markEvent]);
  }
  // Redelivery also repairs capacity when the dedupe marker already exists.
  if (msg.type === 'end_session') {
    await releaseVoiceCall(env.DB, msg.tenantSlug, msg.sessionId, occurredAt);
    if (msg.outcome) await updateCallSessionOutcome(env.DB, msg.sessionId, msg.tenantSlug, msg.outcome, true);
    // Emit concurrency sample after call ends (decrement observed concurrency).
    try {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS active FROM voice_admissions
         WHERE tenant_slug = ? AND expires_at > ? AND state IN ('reserved','connected')`
      ).bind(msg.tenantSlug, now).first<{active:number}>();
      const concurrent = Number(row?.active ?? 0);
      await obs.concurrency({
        tenantSlug: msg.tenantSlug,
        concurrentCalls: concurrent,
        limitCalls: 1,
        saturated: false,
      });
    } catch { /* observability is best-effort */ }
    const contactKey=env.CONTACT_ENC_KEY;
    // Capacity is already released. Run evidence and contact/provider settlement
    // independently: a provider preflight outage must not suppress local evidence.
    const results=await Promise.allSettled([
      (async()=>{
        const marker=await env.DB.prepare('SELECT processed_at FROM background_events WHERE event_id=?').bind(eventId).first<{processed_at:number}>();
        if(!marker)throw Error('missing close marker');
        await recordCallEvidence(env.DB,msg.tenantSlug,msg.sessionId,eventId,marker.processed_at);
      })(),
      (async()=>{
        if(!contactKey)return;
        await settleCallContact(env.DB,msg.tenantSlug,msg.sessionId,contactKey,occurredAt);
      })()
    ]);
    if(results.some(result=>result.status==='rejected'))throw Error('call_close_followup_incomplete');
  }
}
