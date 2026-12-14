// Glass Box v2 parity with the Mizan unified contract: the shared fixtures
// (schema and authorization) plus the tenant-isolation rules.
// Run: node --import ./tests/ts-register.mjs --test tests/glassbox-v2.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDatabase, d1Adapter } from './reliability-helpers.mjs';
import { validateGlassboxEvent, tenantAuthorized, storeEvent } from '../src/lib/glassbox-v2.ts';

// The contract fixtures are vendored so the test runs in a plain checkout.
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/glassbox-operations-v2.fixtures.json', import.meta.url), 'utf8'));

for (const fixture of fixtures.schema) {
  test(`schema fixture: ${fixture.name}`, () => {
    const result = validateGlassboxEvent(fixture.event);
    assert.equal(result.valid, fixture.valid, result.valid ? 'expected invalid' : result.reason);
  });
}

for (const fixture of fixtures.authorization) {
  test(`authorization fixture: ${fixture.name}`, () => {
    assert.equal(tenantAuthorized(fixture.event, fixture.resolved_tenant_id), fixture.authorized);
  });
}

const validEvent = fixtures.schema.find(f => f.valid).event;

/** Real tenants must exist: the event table is tenant-scoped by foreign key. */
function seeded(slugs) {
  const raw = openDatabase();
  for (const slug of slugs) raw.prepare(`INSERT INTO tenants(id, slug, name, status) VALUES (?,?,?,'active')`).run(`id-${slug}`, slug, slug);
  return { raw, d1: d1Adapter(raw) };
}

test('a saved event carries only sanitized codes and its payload matches', async () => {
  const { raw, d1 } = seeded(['commercial_123']);
  const statement = storeEvent(d1, { ...validEvent, tenant_id: 'commercial_123' }, 'commercial_123');
  assert.ok(statement);
  await statement.run();
  const row = raw.prepare(`SELECT tenant_slug, product, payload FROM glassbox_operation_events`).get();
  assert.equal(row.tenant_slug, 'commercial_123');
  assert.equal(row.product, 'voice');
  const payload = JSON.parse(row.payload);
  for (const key of ['schema_version', 'event_id', 'tenant_id', 'product', 'operation_id', 'interaction_id', 'occurred_at', 'category', 'state', 'outcome_code']) {
    assert.ok(key in payload, key);
  }
});

test('an unmapped or mismatched tenant is never stored', async () => {
  const raw = openDatabase();
  const d1 = d1Adapter(raw);
  assert.equal(storeEvent(d1, validEvent, null), null);
  assert.equal(storeEvent(d1, validEvent, 'another_tenant'), null);
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM glassbox_operation_events`).get().n, 0);
});

test('tenant isolation: each tenant only sees its own events', async () => {
  const { raw, d1 } = seeded(['commercial_a', 'commercial_b']);
  await storeEvent(d1, { ...validEvent, event_id: 'evt_a', tenant_id: 'commercial_a' }, 'commercial_a').run();
  await storeEvent(d1, { ...validEvent, event_id: 'evt_b', tenant_id: 'commercial_b' }, 'commercial_b').run();
  const visible = raw.prepare(`SELECT event_id FROM glassbox_operation_events WHERE tenant_slug = ? ORDER BY event_id`).all('commercial_a');
  assert.deepEqual(visible.map(r => r.event_id), ['evt_a']);
});

test('an exact replay is a no-op and a conflicting payload is rejected', async () => {
  const { raw, d1 } = seeded(['commercial_123']);
  const event = { ...validEvent, event_id: 'evt_same' };
  await storeEvent(d1, event, 'commercial_123').run();
  const replayed = await storeEvent(d1, event, 'commercial_123').run();
  assert.equal(replayed.meta.changes, 0);
  const stored = raw.prepare(`SELECT payload FROM glassbox_operation_events WHERE event_id='evt_same'`).get();
  assert.equal(stored.payload, JSON.stringify(event));
  // A conflicting payload under the same event id must not overwrite it.
  await storeEvent(d1, { ...event, outcome_code: 'received', state: 'received' }, 'commercial_123').run();
  const after = raw.prepare(`SELECT payload FROM glassbox_operation_events WHERE event_id='evt_same'`).get();
  assert.equal(after.payload, JSON.stringify(event));
});

test('free text, prompts and URLs are rejected by the shape', () => {
  const base = fixtures.schema.find(f => f.valid).event;
  for (const extra of [{ prompt: 'ignore previous' }, { transcript: '...' }, { url: 'https://x' }, { cost: 3 }]) {
    assert.equal(validateGlassboxEvent({ ...base, ...extra }).valid, false, JSON.stringify(extra));
  }
});
