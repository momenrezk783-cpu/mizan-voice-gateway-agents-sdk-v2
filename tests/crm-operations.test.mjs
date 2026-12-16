// Focused verification for native CRM/customer operations: exactly-once writes,
// tenant isolation, follow-up lifecycle, verified updates, receipts, quote replay,
// and booking exactly-once against a fake webhook provider. Dummy data only.
// Run: node --import ./tests/ts-register.mjs --test tests/crm-operations.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter, bundleModule } from './reliability-helpers.mjs';
import {
  createOpportunity, updateOpportunity, updateOpportunityStage, listOpportunities,
  scheduleTask, updateTaskStatus, listTasks,
  registerBusinessRequest, recordDocument, getBusinessReceipt,
} from '../src/lib/business-core.ts';
import { submitQuote } from '../src/lib/quote-requests.ts';
import { encryptPII } from '../src/lib/crypto.ts';

const CONTACT_ENC_KEY = Buffer.alloc(32, 7).toString('base64');
const SESSION_SECRET = 'crm-test-session-secret-0123456789';

function seed() {
  const raw = openDatabase();
  const db = d1Adapter(raw);
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES
    ('t-a','tenant-a','Dummy Clinic A','active'),
    ('t-b','tenant-b','Dummy Clinic B','active'),
    ('t-hq','mizan-hq','Mizan HQ','active');`);
  const env = { DB: db, CONTACT_ENC_KEY };
  return { raw, db, env };
}
const count = (raw, sql, ...args) => raw.prepare(sql).get(...args)?.n ?? 0;

test('opportunity create replays the same key to one row; a new key creates a new row', async () => {
  const { raw, env } = seed();
  const input = { title: 'طلب شراء تجريبي', stage: 'new', valueEgp: 5000, idempotencyKey: 'crm-opp-1' };
  const first = await createOpportunity(env, 'tenant-a', input);
  assert.equal(first.ok, true);
  const replay = await createOpportunity(env, 'tenant-a', { ...input });
  assert.equal(replay.ok, true);
  assert.equal(replay.id, first.id);
  assert.equal(replay.replayed, true);
  assert.equal(count(raw, 'SELECT COUNT(*) AS n FROM business_opportunities WHERE tenant_slug=?', 'tenant-a'), 1);

  const second = await createOpportunity(env, 'tenant-a', { ...input, idempotencyKey: 'crm-opp-2' });
  assert.equal(second.ok, true);
  assert.notEqual(second.id, first.id);
  assert.equal(count(raw, 'SELECT COUNT(*) AS n FROM business_opportunities WHERE tenant_slug=?', 'tenant-a'), 2);
});

test('an idempotency key reused with a different title is a conflict, not a duplicate or overwrite', async () => {
  const { raw, env } = seed();
  const first = await createOpportunity(env, 'tenant-a', { title: 'فرصة أولى تجريبية', idempotencyKey: 'crm-opp-x' });
  assert.equal(first.ok, true);
  const conflict = await createOpportunity(env, 'tenant-a', { title: 'فرصة مختلفة تماماً', idempotencyKey: 'crm-opp-x' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  const rows = raw.prepare('SELECT title FROM business_opportunities').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'فرصة أولى تجريبية');
});

test('opportunities are tenant-isolated: same key in tenant B is a separate record', async () => {
  const { env } = seed();
  const a = await createOpportunity(env, 'tenant-a', { title: 'فرصة العميل ألف', idempotencyKey: 'shared-key' });
  const b = await createOpportunity(env, 'tenant-b', { title: 'فرصة العميل باء', idempotencyKey: 'shared-key' });
  assert.equal(a.ok && b.ok, true);
  assert.notEqual(a.id, b.id);
  const listA = await listOpportunities(env, 'tenant-a');
  assert.deepEqual(listA.opportunities.map(o => o.id), [a.id]);
  const cross = await updateOpportunityStage(env, 'tenant-b', a.id, 'won');
  assert.equal(cross.ok, false);
  const receiptB = await getBusinessReceipt(env, 'tenant-b', 'opportunity', a.id);
  assert.equal(receiptB.found, false);
});

test('opportunity update patches stage/title/value and verifies by re-read', async () => {
  const { env } = seed();
  const created = await createOpportunity(env, 'tenant-a', { title: 'فرصة قابلة للتحديث', valueEgp: 1000 });
  const updated = await updateOpportunity(env, 'tenant-a', created.id, { stage: 'quotation', title: 'فرصة محدثة تجريبياً', valueEgp: 2500 });
  assert.equal(updated.ok, true);
  assert.equal(updated.opportunity.stage, 'quotation');
  assert.equal(updated.opportunity.title, 'فرصة محدثة تجريبياً');
  assert.equal(updated.opportunity.value_egp, 2500);

  const invalid = await updateOpportunity(env, 'tenant-a', created.id, { stage: 'bogus' });
  assert.equal(invalid.ok, false);
  const after = await getBusinessReceipt(env, 'tenant-a', 'opportunity', created.id);
  assert.equal(after.stage, 'quotation');
});

test('follow-up scheduling is idempotent and the lifecycle closes terminally', async () => {
  const { raw, env } = seed();
  const input = { title: 'متابعة العميل التجريبي', idempotencyKey: 'crm-task-1' };
  const first = await scheduleTask(env, 'tenant-a', input);
  assert.equal(first.ok, true);
  const replay = await scheduleTask(env, 'tenant-a', input);
  assert.equal(replay.id, first.id);
  assert.equal(replay.replayed, true);
  assert.equal(count(raw, 'SELECT COUNT(*) AS n FROM business_tasks WHERE tenant_slug=?', 'tenant-a'), 1);

  assert.equal((await updateTaskStatus(env, 'tenant-a', first.id, 'in_progress')).ok, true);
  assert.equal((await updateTaskStatus(env, 'tenant-a', first.id, 'done')).ok, true);
  const sameAgain = await updateTaskStatus(env, 'tenant-a', first.id, 'done');
  assert.equal(sameAgain.ok, true);
  const reopen = await updateTaskStatus(env, 'tenant-a', first.id, 'open');
  assert.equal(reopen.ok, false);
  const crossTenant = await updateTaskStatus(env, 'tenant-b', first.id, 'open');
  assert.equal(crossTenant.ok, false);
  const listed = await listTasks(env, 'tenant-a', 'done');
  assert.deepEqual(listed.tasks.map(t => t.id), [first.id]);
});

test('register request replays by key and conflicts on a different subject', async () => {
  const { raw, env } = seed();
  const input = { subject: 'طلب خدمة تجريبي', message: 'تفاصيل تجريبية', idempotencyKey: 'crm-req-1' };
  const first = await registerBusinessRequest(env, 'tenant-a', input);
  assert.equal(first.ok, true);
  const replay = await registerBusinessRequest(env, 'tenant-a', input);
  assert.equal(replay.ok, true);
  assert.equal(replay.id, first.id);
  assert.equal(replay.replayed, true);
  assert.equal(count(raw, 'SELECT COUNT(*) AS n FROM client_queries WHERE tenant_id=?', 'tenant-a'), 1);

  const conflict = await registerBusinessRequest(env, 'tenant-a', { ...input, subject: 'طلب آخر مختلف' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(count(raw, 'SELECT COUNT(*) AS n FROM client_queries WHERE tenant_id=?', 'tenant-a'), 1);
});

test('document indexing is idempotent and receipts are tenant-scoped', async () => {
  const { raw, env } = seed();
  const input = { kind: 'report', title: 'تقرير تجريبي', idempotencyKey: 'crm-doc-1' };
  const first = await recordDocument(env, 'tenant-a', input);
  assert.equal(first.ok, true);
  const replay = await recordDocument(env, 'tenant-a', input);
  assert.equal(replay.id, first.id);
  assert.equal(count(raw, 'SELECT COUNT(*) AS n FROM business_documents WHERE tenant_slug=?', 'tenant-a'), 1);

  const receipt = await getBusinessReceipt(env, 'tenant-a', 'document', first.id);
  assert.equal(receipt.found, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.external_execution, false);
  assert.equal((await getBusinessReceipt(env, 'tenant-b', 'document', first.id)).found, false);
  assert.equal((await getBusinessReceipt(env, 'tenant-a', 'receipt-kind', first.id)).found, false);
});

test('a replayed quote submission creates exactly one opportunity', async () => {
  const { raw, db } = seed();
  const quoteEnv = { DB: db, SESSION_SECRET, CONTACT_ENC_KEY };
  const body = {
    requestId: crypto.randomUUID(), name: 'Dummy Customer', email: 'dummy@example.test',
    phone: '01012345678', organization: 'Dummy Co', service: 'voice-growth',
    description: 'Dummy quotation request for CRM verification.', consent: true,
  };
  await submitQuote({ ...body }, '203.0.113.10', quoteEnv);
  await submitQuote({ ...body }, '203.0.113.10', quoteEnv);
  assert.equal(count(raw, 'SELECT COUNT(*) AS n FROM quote_requests'), 1);
  assert.equal(count(raw, 'SELECT COUNT(*) AS n FROM business_opportunities WHERE tenant_slug=?', 'mizan-hq'), 1);
});

test('booking exactly-once: provider is called once per key and unconfirmed stays pending', async () => {
  const { raw, db } = seed();
  const secretEnc = await encryptPII(JSON.stringify({ tenant: 'tenant-a', key: 'dummy-webhook-secret' }), { CONTACT_ENC_KEY });
  raw.prepare(`INSERT INTO calendar_integrations(tenant_slug, provider, config_json, secret_enc, enabled)
    VALUES('tenant-a','webhook',?, ?, 1)`).run(JSON.stringify({ url: 'https://hooks.example.test/book' }), secretEnc);
  raw.prepare(`INSERT INTO call_sessions(id, tenant_slug, call_status, ended_at) VALUES('sess-a','tenant-a','active',NULL)`).run();

  const { calendarBooking } = await bundleModule('src/lib/operations.ts');
  const env = { DB: db, CONTACT_ENC_KEY, INTEGRATION_ALLOWED_HOSTS: 'hooks.example.test' };
  const slots = { name: 'Dummy Customer', phone: '01012345678', date: '2026-12-20', time: '12:00', email: 'dummy@example.test' };

  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ confirmed: true, booking_id: 'dummy-booking-1' });
  };
  try {
    const first = await calendarBooking(env, 'tenant-a', 'sess-a', 'crm-book-1', slots);
    assert.equal(first.ok, true);
    assert.equal(first.externalId, 'dummy-booking-1');
    const replay = await calendarBooking(env, 'tenant-a', 'sess-a', 'crm-book-1', slots);
    assert.equal(replay.ok, true);
    assert.equal(replay.externalId, 'dummy-booking-1');
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }

  // Unconfirmed provider response must not be reported as success nor retried blindly.
  globalThis.fetch = async () => { calls++; return Response.json({ confirmed: false }); };
  try {
    const unconfirmed = await calendarBooking(env, 'tenant-a', 'sess-a', 'crm-book-2', slots);
    assert.equal(unconfirmed.ok, false);
    const callsAfterFirst = calls;
    const retry = await calendarBooking(env, 'tenant-a', 'sess-a', 'crm-book-2', slots);
    assert.equal(retry.ok, false);
    assert.equal(calls, callsAfterFirst);
  } finally { globalThis.fetch = originalFetch; }

  const row = raw.prepare('SELECT status, external_id FROM booking_operations WHERE tenant_slug=? AND idempotency_key=?')
    .get('tenant-a', 'crm-book-1');
  assert.equal(row.status, 'confirmed');
  assert.equal(row.external_id, 'dummy-booking-1');
});
