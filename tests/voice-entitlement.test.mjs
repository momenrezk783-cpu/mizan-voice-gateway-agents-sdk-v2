// Focused verification for the Voice entitlement gate (Mizan unified contract v1).
// Run: node --import ./tests/ts-register.mjs --test tests/voice-entitlement.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter } from './reliability-helpers.mjs';
import { checkVoiceEntitlement } from '../src/lib/voice-entitlement.ts';
import { readFileSync } from 'node:fs';

const NOW = 1797206400; // fixed instant: 2026-12-14T00:00:00Z

function db() {
  const raw = openDatabase();
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES ('t1','tenant-a','منشأة ألف','active');`);
  raw.exec(readFileSync(new URL('../migration-032.sql', import.meta.url), 'utf8'));
  return { raw, d1: d1Adapter(raw) };
}

function grant(raw, overrides = {}) {
  const row = {
    tenant_id: 'hub-tenant-1',
    product: 'voice',
    plan_id: 'voice-pro',
    revision: 1,
    state: 'active',
    valid_from: '2026-01-01T00:00:00Z',
    valid_until: null,
    limits: { voice_seconds: 90000, concurrent_calls: 2 },
    features: ['booking'],
    ...overrides,
  };
  raw.prepare(`INSERT INTO tenant_entitlements(tenant_slug,tenant_id,product,plan_id,revision,state,valid_from,valid_until,limits_json,features_json,entitlement_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run('tenant-a', row.tenant_id, row.product, row.plan_id, row.revision, row.state, row.valid_from,
      row.valid_until, JSON.stringify(row.limits), JSON.stringify(row.features), JSON.stringify(row));
  return row;
}

function reserve(raw, seconds) {
  raw.prepare(`INSERT INTO usage_reservations(session_id,tenant_slug,period,reserved_seconds,rate_piasters,admitted_at,expires_at)
    VALUES(?,?,?,?,0,?,?)`).run(crypto.randomUUID(), 'tenant-a', '2026-12', seconds, NOW, NOW + 1500);
}

test('no entitlement denies', async () => {
  const { d1 } = db();
  const decision = await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW);
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, 'entitlement_missing');
});

test('an active entitlement with positive limits allows', async () => {
  const { raw, d1 } = db();
  grant(raw);
  const decision = await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW);
  assert.equal(decision.allowed, true);
  assert.equal(decision.concurrentLimit, 2);
  assert.equal(decision.remainingSeconds, 90000);
  assert.equal(decision.entitlement.revision, 1);
});

test('missing voice_seconds or concurrent_calls denies, never unlimited', async () => {
  for (const limits of [{}, { voice_seconds: 90000 }, { concurrent_calls: 2 }, { voice_seconds: 0, concurrent_calls: 2 }]) {
    const { raw, d1 } = db();
    grant(raw, { limits });
    const decision = await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW);
    assert.equal(decision.allowed, false, JSON.stringify(limits));
    assert.equal(decision.code, 'limit_missing');
  }
});

test('non-active states deny', async () => {
  for (const state of ['pending', 'suspended', 'expired', 'revoked']) {
    const { raw, d1 } = db();
    grant(raw, { state });
    const decision = await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW);
    assert.equal(decision.allowed, false, state);
    assert.equal(decision.code, 'entitlement_inactive');
  }
});

test('outside the validity window denies', async () => {
  const { raw, d1 } = db();
  grant(raw, { valid_from: '2026-12-20T00:00:00Z' });
  assert.equal((await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW)).code, 'entitlement_inactive');
  const second = db();
  grant(second.raw, { valid_until: '2026-12-01T00:00:00Z' });
  assert.equal((await checkVoiceEntitlement(second.d1, 'tenant-a', '2026-12', NOW)).code, 'entitlement_inactive');
});

test('the latest revision wins: a higher-revision suspension revokes access', async () => {
  const { raw, d1 } = db();
  grant(raw, { revision: 1 });
  assert.equal((await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW)).allowed, true);
  grant(raw, { revision: 2, state: 'suspended' });
  assert.equal((await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW)).code, 'entitlement_inactive');
});

test('exhausted seconds deny; committed reservations count', async () => {
  const { raw, d1 } = db();
  grant(raw, { limits: { voice_seconds: 1200, concurrent_calls: 1 } });
  reserve(raw, 600);
  const decision = await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW);
  assert.equal(decision.allowed, true);
  assert.equal(decision.remainingSeconds, 600);
  reserve(raw, 600);
  assert.equal((await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW)).code, 'seconds_exhausted');
});

test('an unparseable row denies instead of crashing', async () => {
  const { raw, d1 } = db();
  grant(raw);
  raw.exec(`UPDATE tenant_entitlements SET limits_json='not json'`);
  assert.equal((await checkVoiceEntitlement(d1, 'tenant-a', '2026-12', NOW)).code, 'entitlement_unverifiable');
});

test('another tenant entitlement never applies', async () => {
  const { raw, d1 } = db();
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES ('t2','tenant-b','منشأة باء','active');`);
  grant(raw); // belongs to tenant-a
  assert.equal((await checkVoiceEntitlement(d1, 'tenant-b', '2026-12', NOW)).code, 'entitlement_missing');
});
