// Client-owned deployment (slice 1): claim flow, credential encryption,
// health endpoint and the static vendor-isolation search.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {bundleModule, d1Adapter, root} from './reliability-helpers.mjs';

const claim = await bundleModule('client-owned/src/claim.ts');
const credentials = await bundleModule('client-owned/src/credentials.ts');
const worker = await bundleModule('client-owned/src/index.ts');

const MASTER_KEY_HEX = 'b'.repeat(64);
const MASTER_KEY_OTHER = 'c'.repeat(64);
const SESSION_SECRET = 'test-session-secret-0123456789abcdef';

function openClientSchema() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(root + 'client-owned/schema.sql', 'utf8'));
  return db;
}

function setup({hostCode} = {}) {
  const db = openClientSchema();
  const env = {DB: d1Adapter(db), SESSION_SECRET, MASTER_KEY: MASTER_KEY_HEX, ...(hostCode ? {MIZAN_CLAIM_CODE: hostCode} : {})};
  return {db, env};
}

// --- claim flow ------------------------------------------------------------

test('claim succeeds only when the displayed code matches the hosting secret', async () => {
  const {db, env} = setup();
  const installation = await claim.ensureInstallation(env);
  assert.equal(installation.status, 'unclaimed');
  const {code} = await claim.issueClaimCode(env);
  env.MIZAN_CLAIM_CODE = code;
  const result = await claim.claimInstallation(env, code);
  assert.equal(result.ok, true);
  assert.ok(result.sessionCookie.includes('__Host-mizan_session='));
  const row = db.prepare(`SELECT status, claim_code_hash, claim_expires_at, claimed_at FROM installation_state`).get();
  assert.equal(row.status, 'claimed');
  assert.equal(row.claim_code_hash, null);      // code invalidated after claim
  assert.equal(row.claim_expires_at, null);
  assert.notEqual(row.claimed_at, null);
});

test('claim attempt without hosting-account control is rejected', async () => {
  // A visitor who knows (or guesses) the code but cannot set the hosting
  // secret MIZAN_CLAIM_CODE cannot claim.
  const {env} = setup();
  const {code} = await claim.issueClaimCode(env);
  const result = await claim.claimInstallation(env, code);   // no MIZAN_CLAIM_CODE set
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal((await claim.ensureInstallation(env)).status, 'unclaimed');
});

test('wrong claim secret is rejected', async () => {
  const {env} = setup({hostCode: 'some-other-code'});
  const {code} = await claim.issueClaimCode(env);
  const result = await claim.claimInstallation(env, code);
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal((await claim.ensureInstallation(env)).status, 'unclaimed');
});

test('expired claim code is rejected', async () => {
  const {db, env} = setup();
  const {code} = await claim.issueClaimCode(env);
  env.MIZAN_CLAIM_CODE = code;
  db.prepare(`UPDATE installation_state SET claim_expires_at = 1000`).run();
  const result = await claim.claimInstallation(env, code);
  assert.equal(result.ok, false);
  assert.equal(result.status, 410);
  assert.equal((await claim.ensureInstallation(env)).status, 'unclaimed');
});

test('reused claim code is rejected after a successful claim', async () => {
  const {env} = setup();
  const {code} = await claim.issueClaimCode(env);
  env.MIZAN_CLAIM_CODE = code;
  const first = await claim.claimInstallation(env, code);
  assert.equal(first.ok, true);
  const second = await claim.claimInstallation(env, code);
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);
});

test('repeated wrong attempts are rate limited', async () => {
  const {db, env} = setup({hostCode: 'wrong-secret'});
  const {code} = await claim.issueClaimCode(env);
  let last;
  for (let attempt = 0; attempt < claim.CLAIM_MAX_ATTEMPTS + 1; attempt++) {
    last = await claim.claimInstallation(env, code);
  }
  assert.equal(last.ok, false);
  assert.equal(last.status, 429);
  // The counter stops at the budget: further attempts are refused without
  // consuming another attempt slot.
  const tries = db.prepare(`SELECT claim_attempts FROM installation_state`).get().claim_attempts;
  assert.equal(tries, claim.CLAIM_MAX_ATTEMPTS);
});

test('first admin cannot be created before the installation is claimed', async () => {
  const {env} = setup();
  const result = await claim.createFirstAdmin(env, 'owner@client.example', 'a-very-long-password');
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
});

test('first admin creation and login work after claim', async () => {
  const {env} = setup();
  const {code} = await claim.issueClaimCode(env);
  env.MIZAN_CLAIM_CODE = code;
  assert.equal((await claim.claimInstallation(env, code)).ok, true);
  const created = await claim.createFirstAdmin(env, 'Owner@Client.Example', 'a-very-long-password');
  assert.equal(created.ok, true);
  assert.equal(created.status, 201);
  const again = await claim.createFirstAdmin(env, 'other@client.example', 'another-long-password');
  assert.equal(again.ok, false);
  assert.equal(again.status, 409);
  const bad = await claim.adminLogin(env, 'owner@client.example', 'wrong password');
  assert.equal(bad.ok, false);
  const ok = await claim.adminLogin(env, 'owner@client.example', 'a-very-long-password');
  assert.equal(ok.ok, true);
  assert.ok(ok.cookie.includes('__Host-mizan_session='));
});

// --- credential encryption ------------------------------------------------

test('credential encryption round-trips and uses a unique nonce per secret', async () => {
  const plaintext = 'EAAG-token-value-that-must-not-leak';
  const a = await credentials.encryptCredential(plaintext, MASTER_KEY_HEX, 'inst-1', 'whatsapp');
  const b = await credentials.encryptCredential(plaintext, MASTER_KEY_HEX, 'inst-1', 'whatsapp');
  assert.notEqual(a, b);                                   // unique nonce
  assert.ok(!a.includes(plaintext));
  assert.equal(await credentials.decryptCredential(a, MASTER_KEY_HEX, 'inst-1', 'whatsapp'), plaintext);
  assert.equal(await credentials.decryptCredential(b, MASTER_KEY_HEX, 'inst-1', 'whatsapp'), plaintext);
});

test('decryption fails with a wrong MASTER_KEY or mismatched AAD', async () => {
  const envelope = await credentials.encryptCredential('secret-value', MASTER_KEY_HEX, 'inst-1', 'whatsapp');
  await assert.rejects(() => credentials.decryptCredential(envelope, MASTER_KEY_OTHER, 'inst-1', 'whatsapp'));
  await assert.rejects(() => credentials.decryptCredential(envelope, MASTER_KEY_HEX, 'inst-2', 'whatsapp'));
  await assert.rejects(() => credentials.decryptCredential(envelope, MASTER_KEY_HEX, 'inst-1', 'messenger'));
});

test('credentials stored in D1 are encrypted at rest', async () => {
  const {db, env} = setup();
  await credentials.storeCredential(env, 'inst-1', 'whatsapp', 'plain-channel-token');
  const row = db.prepare(`SELECT ciphertext FROM encrypted_credentials`).get();
  assert.ok(!row.ciphertext.includes('plain-channel-token'));
  assert.equal(await credentials.readCredential(env, 'inst-1', 'whatsapp'), 'plain-channel-token');
});

// --- health endpoint ------------------------------------------------------

test('health endpoint returns no secrets and no client content', async () => {
  const {env} = setup();
  const {code} = await claim.issueClaimCode(env);
  env.MIZAN_CLAIM_CODE = code;
  const fullEnv = {...env, MIZAN_QUEUE: {send() {}}};
  const response = await worker.default.fetch(new Request('https://client.example/healthz'), fullEnv);
  const body = await response.text();
  assert.equal(response.status, 200);
  const parsed = JSON.parse(body);
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.installation, 'unclaimed');
  for (const forbidden of [MASTER_KEY_HEX, SESSION_SECRET, code]) {
    assert.ok(!body.includes(forbidden));
  }
  assert.deepEqual(Object.keys(parsed).sort(), ['database', 'installation', 'status', 'version']);
});

// --- static vendor-isolation search ----------------------------------------

test('client runtime contains no vendor analytics, crash reporting, tenant registry or vendor endpoints', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = dir + '/' + entry.name;
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|sql|toml)$/.test(entry.name)) files.push(full);
    }
  };
  walk(root + 'client-owned');
  const forbidden = [
    /langfuse/i, /sentry/i, /posthog/i, /composio/i,
    /mizan_hub/i, /ai-hub/i, /analytics[_-]?engine/i, /analytics\b/i,
    /FROM tenants\b/i, /tenant_slug/i, /portal_users/i, /heartbeat/i,
    /api\.telegram\.org/i, /deepgram\.com/i, /elevenlabs\.io/i,
    // NOTE (slice 3): graph.facebook.com and the AI provider base URL are the
    // CLIENT'S OWN channel/AI provider endpoints, called from the client's own
    // installation — they are not vendor destinations and are allowed here.
    // The only vendor destinations permitted in client-owned code are the
    // license and update-manifest endpoints (config vars, see SLICE3_REPORT).
  ];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const pattern of forbidden) {
      assert.doesNotMatch(text, pattern, `${file} references vendor/central/telemetry pattern ${pattern}`);
    }
  }
});
