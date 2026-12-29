// Focused execution-evidence tests for Glass Box:
// - event ordering and keyset cursor stability across pages
// - tenant A/B isolation and suspended-tenant denial
// - attempted / running / succeeded / failed / uncertain states from real rows
// - retry evidence never duplicating a receipt or external action
// - improvement evidence, usage summary and sanitized audit projection
// - Langfuse attribute boundary (IDs and codes only)
// - no caller microphone audio is projected
// Run: node --import ./tests/ts-register.mjs --test tests/glassbox-execution.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryDb, bundleModule } from './security-helpers.mjs';

const execution = await bundleModule('src/lib/glassbox-execution.ts');
const improvement = await bundleModule('src/lib/glassbox-improvement.ts');
const usage = await bundleModule('src/lib/glassbox-usage.ts');
const audit = await bundleModule('src/lib/glassbox-audit.ts');
const traceAttributes = await bundleModule('src/lib/trace-attributes.ts');

const SLUG = 'tenant-a', OTHER = 'tenant-b', SUSPENDED = 'tenant-c';
const ADMIN_A = { id: 'owner-tenant-a', tenantSlug: SLUG, role: 'super_admin' };
const ADMIN_B = { id: 'owner-tenant-b', tenantSlug: OTHER, role: 'super_admin' };
const ADMIN_C = { id: 'owner-tenant-c', tenantSlug: SUSPENDED, role: 'super_admin' };
const now = () => Math.floor(Date.now() / 1000);
const iso = seconds => new Date(seconds * 1000).toISOString();

function seeded() {
  const { db, d1 } = memoryDb();
  for (const [slug, status] of [[SLUG, 'active'], [OTHER, 'active'], [SUSPENDED, 'suspended']]) {
    db.prepare(`INSERT INTO tenants(id, slug, name, status) VALUES (?,?,?,?)`).run(`id-${slug}`, slug, slug, status);
    db.prepare(`INSERT INTO portal_users(id, tenant_slug, email, password_hash, role) VALUES (?,?,?,?,?)`)
      .run(`owner-${slug}`, slug, `${slug}@example.test`, 'x', 'super_admin');
  }
  return { db, d1 };
}

// One real session per tenant: owner_business_actions rows reference it.
function session(db, tenant, id, startedAt) {
  db.prepare(`INSERT INTO call_sessions(id, tenant_slug, call_status, started_at) VALUES (?,?, 'completed', ?)`).run(id, tenant, startedAt);
}

test('tool events: attempted, succeeded and uncertain come from stored rows, not from generated text', async () => {
  const { db, d1 } = seeded();
  const t = now() - 300;
  session(db, SLUG, 'sess-1', t);
  db.prepare(`INSERT INTO integration_actions(tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,external_id,updated_at)
    VALUES (?,'github','issue.create','key-pending-1','r1',?,'pending',NULL,?)`).run(SLUG, 'a'.repeat(64), t);
  db.prepare(`INSERT INTO integration_actions(tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,external_id,updated_at)
    VALUES (?,'github','issue.create','key-confirmed-1','r1',?,'confirmed','gh_123',?)`).run(SLUG, 'b'.repeat(64), t + 1);
  db.prepare(`INSERT INTO integration_actions(tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,external_id,updated_at)
    VALUES (?,'github','issue.create','key-confirmed-no-receipt','r1',?,'confirmed',NULL,?)`).run(SLUG, 'c'.repeat(64), t + 2);
  db.prepare(`INSERT INTO integration_actions(tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,external_id,updated_at)
    VALUES (?,'github','issue.create','key-uncertain','r1',?,'uncertain',NULL,?)`).run(SLUG, 'd'.repeat(64), t + 3);
  db.prepare(`INSERT INTO integration_actions(tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,error_code,updated_at)
    VALUES (?,'github','issue.create','key-failed','r1',?,'failed','provider_rejected',?)`).run(SLUG, 'e'.repeat(64), t + 4);

  const result = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'tool' });
  assert.equal(result.tenant_scope, SLUG);
  const byKey = key => result.events.find(event => event.trace_id === key.trace || event.event_id === key.event);
  const pending = result.events.find(event => event.operation === 'tool.github.issue.create' && event.status === 'attempted');
  assert.ok(pending, 'pending claim is attempted, not running or succeeded');
  assert.equal(pending.recovery, 'unknown');
  const succeeded = result.events.find(event => event.provider?.receipt_id === 'gh_123');
  assert.ok(succeeded, 'confirmed action with an external id has a receipt');
  assert.equal(succeeded.status, 'succeeded');
  assert.equal(succeeded.provider.state, 'confirmed');
  assert.deepEqual(succeeded.result_refs, ['gh_123']);
  const missing = result.events.find(event => event.status === 'uncertain' && event.outcome_code === 'receipt_missing');
  assert.ok(missing, 'confirmed without an external id stays uncertain');
  assert.equal(missing.recovery, 'manual_review');
  const uncertain = result.events.find(event => event.outcome_code === 'reconciliation_required');
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(result.events.some(event => event.status === 'succeeded' && event.provider === null), false);
  assert.equal(byKey({}), undefined);
});

test('retries of one logical action share a trace and never create a second receipt', async () => {
  const { db, d1 } = seeded();
  const t = now() - 120;
  // A failed claim that was reopened keeps the same primary key row; a retry
  // updates it instead of inserting a second action.
  db.prepare(`INSERT INTO integration_actions(tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,external_id,updated_at)
    VALUES (?,'github','issue.create','key-retry','r1',?, 'confirmed','gh_999',?)`).run(SLUG, 'f'.repeat(64), t);
  const first = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'tool' });
  const receipts = first.events.filter(event => event.provider?.receipt_id === 'gh_999');
  assert.equal(receipts.length, 1, 'exactly one receipt event for one logical action');
  db.prepare(`UPDATE integration_actions SET state='pending', external_id=NULL, updated_at=? WHERE tenant_slug=? AND idempotency_key='key-retry'`).run(t + 5, SLUG);
  const second = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'tool' });
  const traces = new Set(second.events.filter(event => event.operation === 'tool.github.issue.create').map(event => event.trace_id));
  assert.equal(traces.size, 1, 'retry evidence stays under the same trace');
  const receiptAfterRetry = second.events.filter(event => event.provider?.receipt_id === 'gh_999');
  assert.equal(receiptAfterRetry.length, 0, 'a reopened attempt no longer claims the old receipt');
  const count = db.prepare(`SELECT COUNT(*) AS n FROM integration_actions WHERE tenant_slug=? AND idempotency_key='key-retry'`).get(SLUG);
  assert.equal(count.n, 1, 'no duplicate action row');
});

test('ordering and opaque cursor: pages are stable, non-overlapping and tenant/filter scoped', async () => {
  const { db, d1 } = seeded();
  const base = now() - 1000;
  // Same-second events force event_id as the tiebreaker.
  for (let i = 0; i < 7; i++) {
    db.prepare(`INSERT INTO integration_actions(tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,updated_at)
      VALUES (?,'github','issue.create',?,'r1',?, 'pending', ?)`).run(SLUG, `page-key-${i}`, String(i).padStart(64, '0'), base + Math.floor(i / 3));
  }
  const pages = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const result = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'tool', limit: 3, cursor });
    pages.push(result.events.map(event => event.event_id));
    if (!result.next_cursor) break;
    cursor = result.next_cursor;
  }
  const flat = pages.flat();
  assert.equal(flat.length, 7, 'every event is returned exactly once');
  assert.equal(new Set(flat).size, flat.length, 'no duplicates across pages');
  const full = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'tool', limit: 200 });
  assert.deepEqual(flat, full.events.map(event => event.event_id), 'paged order equals the single-page order');
  for (let i = 1; i < full.events.length; i++) {
    const a = full.events[i - 1], b = full.events[i];
    assert.ok(a.occurred_at > b.occurred_at || (a.occurred_at === b.occurred_at && a.event_id > b.event_id), 'descending (occurred_at, event_id)');
  }
  const first = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'tool', limit: 3 });
  assert.equal(await execution.executionEvidence({ DB: d1 }, ADMIN_B, true, null, { kind: 'tool', cursor: first.next_cursor }), null, 'cursor is tenant scoped');
  assert.equal(await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'task', cursor: first.next_cursor }), null, 'cursor is filter scoped');
  assert.equal(execution.decodeExecutionCursor('garbage', SLUG, 'tool'), null);
});

test('tenant isolation: A cannot see B rows, suspended tenants and wrong roles are denied', async () => {
  const { db, d1 } = seeded();
  const t = now() - 60;
  db.prepare(`INSERT INTO integration_actions(tenant_slug,provider,operation,idempotency_key,connection_revision,request_hash,state,external_id,updated_at)
    VALUES (?,'github','issue.create','tenant-b-key','r1',?, 'confirmed','gh_b',?)`).run(OTHER, 'e'.repeat(64), t);
  const a = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'tool' });
  assert.equal(a.events.some(event => event.provider?.receipt_id === 'gh_b'), false);
  const b = await execution.executionEvidence({ DB: d1 }, ADMIN_B, true, null, { kind: 'tool' });
  assert.equal(b.events.some(event => event.provider?.receipt_id === 'gh_b'), true);
  assert.equal(await execution.executionEvidence({ DB: d1 }, ADMIN_C, true, null, { kind: 'tool' }), null, 'suspended tenant denied');
  assert.equal(await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, OTHER, { kind: 'tool' }), null, 'cross-tenant selector denied');
  const clientRole = { id: 'owner-tenant-a', tenantSlug: SLUG, role: 'clinic_admin' };
  assert.equal(await execution.executionEvidence({ DB: d1 }, clientRole, true, null, { kind: 'tool' }), null, 'admin reader requires super_admin');
  assert.equal(await improvement.improvementEvidence({ DB: d1 }, ADMIN_C, true, null), null);
  assert.equal(await usage.usageSummary({ DB: d1 }, ADMIN_C, true, null, '30d'), null);
  assert.equal(await audit.auditEvidence({ DB: d1 }, ADMIN_C, true, null), null);
});

test('task lifecycle states map explicitly and generated output is not success', async () => {
  const { db, d1 } = seeded();
  const t = now() - 200;
  db.prepare(`INSERT INTO company_tasks(id, tenant_slug, role, brief, state, result, delivery_id, created_at, touched)
    VALUES ('task-approved', ?, 'content', 'brief', 'approved', 'generated text', NULL, ?, ?)`).run(SLUG, t, t);
  db.prepare(`INSERT INTO company_tasks(id, tenant_slug, role, brief, state, created_at, touched)
    VALUES ('task-published', ?, 'content', 'brief', 'published', ?, ?)`).run(SLUG, t + 1, t + 1);
  db.prepare(`INSERT INTO company_tasks(id, tenant_slug, role, brief, state, delivery_id, created_at, touched)
    VALUES ('task-delivered', ?, 'content', 'brief', 'published', 'fb_777', ?, ?)`).run(SLUG, t + 2, t + 2);
  const result = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'task' });
  const approved = result.events.find(event => event.execution_id === 'task:task-approved');
  assert.equal(approved.status, 'awaiting_delivery');
  assert.equal(approved.provider, null);
  const published = result.events.find(event => event.execution_id === 'task:task-published' && event.operation === 'task.execute.content');
  assert.equal(published.status, 'uncertain', 'published without a delivery id is uncertain');
  assert.equal(published.recovery, 'manual_review');
  const delivered = result.events.find(event => event.execution_id === 'task:task-delivered' && event.operation === 'task.execute.content');
  assert.equal(delivered.status, 'succeeded');
  assert.deepEqual(delivered.result_refs, ['fb_777']);
  assert.equal(result.events.some(event => event.status === 'succeeded' && event.provider === null), false);
});

test('queue retries track attempts and exhausted work is manual review', async () => {
  const { db, d1 } = seeded();
  const t = now() - 50;
  const insert = (id, attempts) => db.prepare(`INSERT INTO voice_background_outbox(event_id, tenant_slug, session_id, event_type, payload_enc, created_at, recovery_attempts)
    VALUES (?,?, 'sess-q', 'record_turn', 'enc', ?, ?)`).run(id, SLUG, t, attempts);
  insert('q-new', 0); insert('q-retrying', 2); insert('q-exhausted', 12);
  db.prepare(`INSERT INTO background_events(event_id) VALUES ('q-new')`).run();
  const result = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, { kind: 'queue' });
  const find = id => result.events.find(event => event.attempt === id);
  assert.equal(find(0).status, 'succeeded');
  assert.equal(find(2).status, 'attempted');
  assert.equal(find(2).outcome_code, 'retry_scheduled');
  assert.equal(find(2).recovery, 'retryable');
  assert.equal(find(12).status, 'failed');
  assert.equal(find(12).recovery, 'manual_review');
  assert.equal(result.source_status.queue, 'partial');
});

test('unavailable sources are reported, never zero', async () => {
  const { d1 } = seeded();
  const broken = {
    prepare(sql) {
      if (/FROM integration_actions/.test(sql)) throw new Error('no such table');
      return d1.prepare(sql);
    },
  };
  const result = await execution.executionEvidence({ DB: broken }, ADMIN_A, true, null, { kind: 'all' });
  assert.equal(result.source_status.tool, 'partial');
  assert.equal(result.source_status.task, 'available');
});

test('improvement evidence exposes only counts and codes, never rule text or reviewer identities', async () => {
  const { db, d1 } = seeded();
  const t = now() - 30;
  db.prepare(`INSERT INTO call_sessions(id, tenant_slug, call_status, started_at) VALUES ('sess-learn', ?, 'completed', ?)`).run(SLUG, t - 60);
  db.prepare(`INSERT INTO learning_observation_events(tenant_slug, session_id, evaluator_version, signals_json, created_at, processed_at)
    VALUES (?, 'sess-learn', 'eval-v1', '{"signals":[{"category":"clarity","confidence":80}]}', ?, ?)`).run(SLUG, t, t);
  db.prepare(`INSERT INTO learning_observation_candidates(tenant_slug, evaluator_version, fingerprint, category, rule_ar, max_confidence, first_seen_at, last_seen_at)
    VALUES (?, 'eval-v1', 'fp-secret', 'clarity', 'SECRET RULE TEXT', 80, ?, ?)`).run(SLUG, t, t);
  db.prepare(`INSERT INTO learning_observation_reviews(tenant_slug, evaluator_version, fingerprint, revision, state, reviewer_id, reviewer_role, reviewed_at)
    VALUES (?, 'eval-v1', 'fp-secret', 1, 'approved', 'reviewer-secret-id', 'super_admin', ?)`).run(SLUG, t);
  const result = await improvement.improvementEvidence({ DB: d1 }, ADMIN_A, true, null);
  assert.equal(result.source_status.observations, 'available');
  assert.equal(result.observations.total, 1);
  assert.equal(result.observations.processed, 1);
  assert.deepEqual(result.observations.evaluator_versions, ['eval-v1']);
  assert.deepEqual(result.candidates.categories, [{ category: 'clarity', count: 1 }]);
  assert.deepEqual(result.reviews.states, [{ state: 'approved', count: 1 }]);
  assert.equal(result.applied, 'not_recorded');
  const json = JSON.stringify(result);
  for (const secret of ['SECRET RULE TEXT', 'fp-secret', 'reviewer-secret-id', 'sess-learn', 'signals']) assert.equal(json.includes(secret), false, secret);
});

test('usage summary separates stored, estimated and unavailable metrics without prices', async () => {
  const { db, d1 } = seeded();
  const t = now() - 40;
  db.prepare(`INSERT INTO call_sessions(id, tenant_slug, call_status, started_at, ended_at) VALUES ('sess-u', ?, 'completed', ?, ?)`).run(SLUG, t, t + 21);
  db.prepare(`INSERT INTO tenant_usage(tenant_slug, metric, value, recorded_at) VALUES (?, 'call_count', 1, ?)`).run(SLUG, t);
  db.prepare(`INSERT INTO usage_reservations(session_id, tenant_slug, period, reserved_seconds, used_seconds, rate_piasters, expires_at)
    VALUES ('sess-u', ?, 'p1', 60, NULL, 100, ?)`).run(SLUG, t + 3600);
  const result = await usage.usageSummary({ DB: d1 }, ADMIN_A, true, null, '30d');
  assert.equal(result.metrics.calls.value, 1);
  assert.equal(result.metrics.call_seconds.value, 21);
  assert.equal(result.metrics.call_seconds.basis, 'server_session_seconds_not_carrier_billable');
  assert.equal(result.metrics['tenant_usage.call_count'].value, 1);
  assert.equal(result.metrics.voice_seconds_settled.status, 'confirmed');
  assert.equal(result.metrics.voice_seconds_unsettled_reserved.status, 'estimated');
  assert.equal(result.metrics.voice_seconds_unsettled_reserved.value, 60);
  assert.equal(JSON.stringify(result).includes('piasters'), false);
  assert.equal(JSON.stringify(result).includes('price'), false);
});

test('sanitized audit keeps role and pseudonymous id, never the raw actor or brief', async () => {
  const { db, d1 } = seeded();
  db.prepare(`INSERT INTO company_tasks(id, tenant_slug, role, brief, state, created_at, touched)
    VALUES ('task-audit', ?, 'content', 'SECRET BRIEF', 'review', unixepoch(), unixepoch())`).run(SLUG);
  db.prepare(`UPDATE company_tasks SET state='approved', reviewed_by='owner-${SLUG}' WHERE id='task-audit'`).run();
  const result = await audit.auditEvidence({ DB: d1 }, ADMIN_A, true, null);
  assert.equal(result.source_status, 'available');
  assert.ok(result.records.length >= 2);
  assert.ok(result.records.some(record => record.actor_role === 'super_admin'), 'reviewer role is resolved');
  for (const record of result.records) {
    assert.match(record.audit_id, /^aud_[a-f0-9]{32}$/);
    assert.equal(record.execution_id, 'task:task-audit');
    assert.equal(Object.keys(record).sort().join(','), 'actor_role,audit_id,execution_id,occurred_at,source,state,tenant_scope');
  }
  const json = JSON.stringify(result);
  for (const secret of ['SECRET BRIEF', `owner-${SLUG}`]) assert.equal(json.includes(secret), false, secret);
});

test('Langfuse boundary: only IDs and fixed codes pass; prompts, arguments and transcripts are dropped', async () => {
  const event = { event_id: 'evt_' + 'a'.repeat(32), trace_id: 'trc_' + 'b'.repeat(32), kind: 'tool', status: 'uncertain', outcome_code: 'reconciliation_required' };
  const attributes = traceAttributes.executionTraceAttributes(event);
  assert.deepEqual(Object.keys(attributes).sort(), [
    'langfuse.trace.metadata.event_id', 'langfuse.trace.metadata.kind', 'langfuse.trace.metadata.outcome_code',
    'langfuse.trace.metadata.status', 'langfuse.trace.metadata.trace_id',
  ]);
  const sanitized = traceAttributes.sanitizeTraceAttributes({
    'langfuse.observation.input': '{"state":"EXECUTING","language":"ar"}',
    'langfuse.observation.output': 'caller said: my number is 01012345678',
    'langfuse.trace.metadata.prompt': 'system prompt text',
    'langfuse.trace.metadata.tool_arguments': '{"phone":"01012345678"}',
    'langfuse.trace.metadata.transcript': 'private transcript',
    'langfuse.trace.metadata.status': 'succeeded',
  });
  assert.deepEqual(sanitized, {
    'langfuse.observation.input': '{"state":"EXECUTING","language":"ar"}',
    'langfuse.trace.metadata.status': 'succeeded',
  });
});

test('no caller microphone audio source exists in the execution projections', async () => {
  // The only audio the Glass Box may touch is optional outgoing Mizan TTS.
  // Execution, audit, improvement and usage projections select no audio column.
  const { db, d1 } = seeded();
  const result = await execution.executionEvidence({ DB: d1 }, ADMIN_A, true, null, {});
  const json = JSON.stringify(result);
  for (const field of ['audio', 'pcm', 'wav', 'mp3', 'recording', 'transcript']) assert.equal(json.includes(field), false, field);
  const tts = await import('../src/lib/glassbox-tts.ts').catch(() => null);
  assert.ok(tts === null || typeof tts.getTtsClip === 'function', 'TTS archive stays the opt-in outgoing path');
});
