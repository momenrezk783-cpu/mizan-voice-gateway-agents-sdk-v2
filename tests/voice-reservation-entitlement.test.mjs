// The entitlement check runs inside the atomic reservation statement, so
// concurrent calls cannot slip between check and reservation.
// Run: node --import ./tests/ts-register.mjs --test tests/voice-reservation-entitlement.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter, SESSION_SECRET } from './reliability-helpers.mjs';
import { reserveVoiceCall } from '../src/lib/voice-access.ts';
import { readFileSync } from 'node:fs';

const ORIGIN = 'https://voice.example.test';

function db() {
  const raw = openDatabase();
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES ('t1','tenant-a','منشأة ألف','active');`);
  raw.exec(readFileSync(new URL('../migration-032.sql', import.meta.url), 'utf8'));
  return { raw, d1: d1Adapter(raw) };
}

function grant(raw, limits = { voice_seconds: 90000, concurrent_calls: 1 }, state = 'active') {
  raw.prepare(`INSERT INTO tenant_entitlements(tenant_slug,tenant_id,product,plan_id,revision,state,valid_from,valid_until,limits_json,features_json,entitlement_json)
    VALUES('tenant-a','hub-1','voice','voice-pro',1,?,'2026-01-01T00:00:00Z',NULL,?, '[]','{}')`)
    .run(state, JSON.stringify(limits));
}

const reserve = (d1, enforce = true) => reserveVoiceCall(d1, 'tenant-a', 'ip-1', 10, ORIGIN, SESSION_SECRET, 10, undefined, false, 20, enforce);

test('without enforcement the existing behavior is unchanged', async () => {
  const { d1 } = db();
  assert.ok(await reserve(d1, false));
});

test('with no entitlement the reservation is refused', async () => {
  const { d1 } = db();
  assert.equal(await reserve(d1), null);
});

test('a concurrent call beyond concurrent_calls is refused atomically', async () => {
  const { raw, d1 } = db();
  grant(raw, { voice_seconds: 90000, concurrent_calls: 1 });
  const first = await reserve(d1);
  assert.ok(first);
  assert.equal(await reserve(d1), null); // second concurrent call denied
  // once the first expires/ closes, a new call is admitted again
  raw.exec(`UPDATE voice_admissions SET state='closed', expires_at=unixepoch()-1`);
  raw.exec(`UPDATE usage_reservations SET used_seconds=10, settled_at=unixepoch()`);
  assert.ok(await reserve(d1));
});

test('exhausted voice_seconds refuses even with free concurrency', async () => {
  const { raw, d1 } = db();
  grant(raw, { voice_seconds: 100, concurrent_calls: 5 });
  raw.prepare(`INSERT INTO usage_reservations(session_id,tenant_slug,period,reserved_seconds,rate_piasters,started_at,admitted_at,expires_at)
    VALUES(?, 'tenant-a', ?, 100, 0, ?, ?, ?)`).run(crypto.randomUUID(), new Date().toISOString().slice(0,7), Math.floor(Date.now()/1000)-50, Math.floor(Date.now()/1000)-50, Math.floor(Date.now()/1000)+1000);
  assert.equal(await reserve(d1), null);
});

test('a suspended entitlement refuses', async () => {
  const { raw, d1 } = db();
  grant(raw, { voice_seconds: 90000, concurrent_calls: 1 }, 'suspended');
  assert.equal(await reserve(d1), null);
});
