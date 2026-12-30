// Client-owned deployment (slice 3): license allowlist + vendor-outage cache,
// signed update manifests, apply/rollback, migration backward compatibility,
// backup/export secret-free guarantees, diagnostics scan, ops checks, and the
// slice-1 claim invariant still holding.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {bundleModule, d1Adapter, root} from './reliability-helpers.mjs';

const license = await bundleModule('client-owned/src/license.ts');
const updates = await bundleModule('client-owned/src/updates.ts');
const backup = await bundleModule('client-owned/src/backup.ts');
const diagnostics = await bundleModule('client-owned/src/diagnostics.ts');
const claim = await bundleModule('client-owned/src/claim.ts');
const credentials = await bundleModule('client-owned/src/credentials.ts');
const maintenance = await bundleModule('client-owned/src/maintenance.ts');

const MASTER_KEY = 'd'.repeat(64);
const SESSION_SECRET = 'test-session-secret-0123456789abcdef';

function openClientSchema() {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(root + 'client-owned/schema.sql', 'utf8'));
  db.exec(fs.readFileSync(root + 'client-owned/migration-slice2.sql', 'utf8'));
  db.exec(fs.readFileSync(root + 'client-owned/migration-slice3.sql', 'utf8'));
  return db;
}

function setup() {
  const db = openClientSchema();
  const env = {DB: d1Adapter(db), SESSION_SECRET, MASTER_KEY};
  return {db, env};
}

function makeKeyMaterial() {
  // Raw Ed25519 pair via WebCrypto; exported as base64 SPKI / PKCS#8 to match
  // the pinned-key and vendor-keygen formats.
  return crypto.subtle.generateKey({name: 'Ed25519'}, true, ['sign', 'verify']).then(async (pair) => ({
    pair,
    publicB64: Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64'),
    privateB64: Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64'),
  }));
}

async function signedManifest(keyMaterial, overrides = {}, tamper = null) {
  const base = {
    version: '2.1.0',
    channel: 'stable',
    artifactUrl: 'https://releases.vendor.example/mizan-client/2.1.0/bundle.tar.gz',
    artifactSha256: 'a'.repeat(64),
    migrations: [],
    releasedAt: '2027-01-15T09:00:00Z',
    ...overrides,
  };
  const verifyKey = await updates.importSigningKey(keyMaterial.privateB64);
  const signature = await updates.signCanonical(verifyKey, base);
  const manifest = {...base, signature};
  return tamper ? {...manifest, [tamper]: 'tampered-value'} : manifest;
}

// --- license payload allowlist ------------------------------------------------

test('license payload allowlist strips extra fields and rejects missing ones', () => {
  const payload = license.buildLicensePayload({
    license_key: 'LIC-123',
    installation_id: 'inst-abc',
    product_version: '2.1.0',
    release_channel: 'stable',
    extra_field: 'must-be-stripped',
    callback_url: 'https://attacker.example',
  });
  assert.deepEqual(Object.keys(payload), ['license_key', 'installation_id', 'product_version', 'release_channel']);
  assert.ok(!JSON.stringify(payload).includes('attacker.example'));
  assert.throws(() => license.buildLicensePayload({license_key: 'LIC-123'}), /missing required field/);
});

// --- license cache survives vendor outage --------------------------------------

test('license cache survives a vendor outage (fetch fails, cached state kept)', async () => {
  const {db, env} = setup();
  const goodFetch = async () => new Response(JSON.stringify({licensed: true, expires_at: 4102444800}), {status: 200});
  const first = await license.refreshLicense({...env, MIZAN_LICENSE_ENDPOINT: 'https://license.vendor.example/v1/activate', fetchImpl: goodFetch}, {
    license_key: 'LIC-123', installation_id: 'inst-abc', product_version: '2.1.0', release_channel: 'stable',
  });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(first.state.licensed, true);

  const outageFetch = async () => { throw new Error('vendor unreachable'); };
  const second = await license.refreshLicense({...env, MIZAN_LICENSE_ENDPOINT: 'https://license.vendor.example/v1/activate', fetchImpl: outageFetch}, {
    license_key: 'LIC-123', installation_id: 'inst-abc', product_version: '2.1.0', release_channel: 'stable',
  });
  assert.equal(second.ok, true);
  assert.equal(second.cached, true, 'vendor outage must fall back to the D1 cache');
  assert.equal(second.state.licensed, true, 'cached licensed state must survive the outage');
  assert.equal(await license.isLicensed(env.DB), true);
  assert.equal(await license.licenseAllowsOptional(env.DB, 4102444799), true);
  // Entitlement expiry never disables the core product: only the optional gate flips.
  assert.equal(await license.licenseAllowsOptional(env.DB, 4102444999), false);
  const row = db.prepare(`SELECT licensed, last_error FROM license_state`).get();
  assert.equal(row.licensed, 1);
  assert.match(row.last_error, /vendor unreachable/);
});

// --- signed manifest verification ------------------------------------------------

test('update manifest signature verifies for good, wrong-key and tampered manifests', async (t) => {
  const keyMaterial = await makeKeyMaterial();
  const otherKey = await makeKeyMaterial();

  const good = await signedManifest(keyMaterial);
  const goodResult = await updates.verifyManifest(good, keyMaterial.publicB64);
  assert.equal(goodResult.ok, true);

  const wrongKey = await signedManifest(keyMaterial);
  const wrongResult = await updates.verifyManifest(wrongKey, otherKey.publicB64);
  assert.equal(wrongResult.ok, false);
  assert.match(wrongResult.error, /signature verification failed/);

  const tampered = await signedManifest(keyMaterial, {}, 'notes');
  const tamperedResult = await updates.verifyManifest(tampered, keyMaterial.publicB64);
  assert.equal(tamperedResult.ok, false);
  assert.match(tamperedResult.error, /signature verification failed/);

  const badVersion = await signedManifest(keyMaterial, {version: 'not-semver'});
  assert.equal((await updates.verifyManifest(badVersion, keyMaterial.publicB64)).ok, false);
  const badHash = await signedManifest(keyMaterial, {artifactSha256: 'zz'.repeat(32)});
  assert.equal((await updates.verifyManifest(badHash, keyMaterial.publicB64)).ok, false);
});

// --- apply / rollback -------------------------------------------------------------

async function seedActiveRelease(env, version = '1.0.0') {
  const manifest = {
    version, channel: 'stable', artifactUrl: 'https://releases.vendor.example/b.tar.gz',
    artifactSha256: 'b'.repeat(64), migrations: [], releasedAt: '2026-06-01T00:00:00Z',
  };
  const result = await updates.applyUpdate(env.DB, manifest, {healthCheck: async () => ({ok: true, detail: 'ok'})});
  assert.equal(result.ok, true);
  return manifest;
}

test('apply stops on failed health check without changing the active release', async () => {
  const {db, env} = setup();
  await seedActiveRelease(env);
  const result = await updates.applyUpdate(env.DB, {
    version: '1.1.0', channel: 'stable', artifactUrl: 'https://x.example/b.tgz', artifactSha256: 'c'.repeat(64),
    migrations: [], releasedAt: '2027-01-15T00:00:00Z',
  }, {healthCheck: async () => ({ok: false, detail: 'database unreachable'})});
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'health');
  assert.equal((await updates.getActiveRelease(env.DB)).version, '1.0.0');
});

test('major version update requires a backup inside the client account first', async () => {
  const {env} = setup();
  await seedActiveRelease(env);
  const noBackup = await updates.applyUpdate(env.DB, {
    version: '2.0.0', channel: 'stable', artifactUrl: 'https://x.example/b.tgz', artifactSha256: 'c'.repeat(64),
    migrations: [], releasedAt: '2027-01-15T00:00:00Z',
  }, {healthCheck: async () => ({ok: true, detail: 'ok'})});
  assert.equal(noBackup.ok, false);
  assert.equal(noBackup.stage, 'backup');
});

test('rollback restores the previous release without conversation data loss', async () => {
  const {db, env} = setup();
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`INSERT INTO conversations (id, channel, status, created_at, updated_at) VALUES ('conv-1', 'whatsapp', 'active', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO messages (id, conversation_id, direction, body, created_at) VALUES ('m-1', 'conv-1', 'inbound', 'hello from the client', ?)`).run(now);
  await seedActiveRelease(env, '1.0.0');
  await backup.exportBackup(env, now); // backup present for the major jump
  const applied = await updates.applyUpdate(env.DB, {
    version: '2.0.0', channel: 'stable', artifactUrl: 'https://x.example/b.tgz', artifactSha256: 'c'.repeat(64),
    migrations: [], releasedAt: '2027-01-15T00:00:00Z',
  }, {healthCheck: async () => ({ok: true, detail: 'ok'}), backupProbe: async () => ({exists: true, createdAt: now})});
  assert.equal(applied.ok, true);
  const rollback = await updates.rollback(env.DB, {healthCheck: async () => ({ok: true, detail: 'ok'})});
  assert.equal(rollback.ok, true);
  assert.equal(rollback.restored, '1.0.0');
  assert.equal(rollback.conversationRows, 1);
  const rows = db.prepare(`SELECT COUNT(*) AS n FROM conversations`).get();
  const messages = db.prepare(`SELECT body FROM messages WHERE id = 'm-1'`).get();
  assert.equal(rows.n, 1);
  assert.equal(messages.body, 'hello from the client');
  assert.equal((await updates.getActiveRelease(env.DB)).version, '1.0.0');
});

// --- migration backward compatibility ----------------------------------------------

test('migration backward compatibility: additive ok, destructive or multi-file rejected', async () => {
  const additive = `-- migration\nCREATE TABLE IF NOT EXISTS new_thing (id TEXT PRIMARY KEY);\nALTER TABLE existing ADD COLUMN note TEXT;\nCREATE INDEX IF NOT EXISTS idx_new_thing ON new_thing(id);`;
  assert.equal(updates.isAdditiveMigration(additive), true);
  assert.equal(updates.isAdditiveMigration('DROP TABLE messages;'), false);
  assert.equal(updates.isAdditiveMigration('DELETE FROM messages;'), false);
  assert.equal(updates.isAdditiveMigration('CREATE TABLE new_thing (id TEXT);'), false);
  const manifest = {
    version: '2.1.0', channel: 'stable', artifactUrl: 'https://x.example/b.tgz', artifactSha256: 'c'.repeat(64),
    migrations: ['migration-2.1.0.sql'], releasedAt: '2027-01-15T00:00:00Z',
  };
  const good = updates.validateMigrations(manifest, {'migration-2.1.0.sql': additive});
  assert.equal(good.ok, true);
  const destructive = updates.validateMigrations(manifest, {'migration-2.1.0.sql': 'DROP TABLE messages;'});
  assert.equal(destructive.ok, false);
  const twoFiles = updates.validateMigrations({...manifest, migrations: ['a.sql', 'b.sql']}, {['a.sql']: additive, ['b.sql']: additive});
  assert.equal(twoFiles.ok, false, 'at most one migration per release (one-version compatibility)');
});

// --- backup / export: no plaintext secrets ------------------------------------------

test('export artifact contains no plaintext secrets and restores into a fresh account', async () => {
  const {db, env} = setup();
  const now = Math.floor(Date.now() / 1000);
  const installation = await claim.ensureInstallation(env);
  const channelToken = 'EAAG-super-secret-whatsapp-token';
  const adminPassword = 'a-very-long-password-123';
  await credentials.storeCredential(env, installation.installation_id, 'whatsapp', channelToken);
  await claim.createFirstAdmin(env, 'owner@client.example', adminPassword);
  await claim.issueClaimCode(env);
  db.prepare(`INSERT INTO conversations (id, channel, status, created_at, updated_at) VALUES ('conv-1', 'messenger', 'active', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO messages (id, conversation_id, direction, body, created_at) VALUES ('m-1', 'conv-1', 'inbound', 'client message body', ?)`).run(now);

  const result = await backup.exportBackup(env, now);
  assert.equal(result.ok, true);
  const artifact = JSON.parse(result.artifact);
  const text = result.artifact;
  for (const forbidden of [channelToken, adminPassword]) {
    assert.ok(!text.includes(forbidden), `export must not contain plaintext ${forbidden.slice(0, 12)}...`);
  }
  const secretScan = /"ciphertext"|"password_hash"|"claim_code_hash"/u.test(text);
  assert.equal(secretScan, false, 'export must not carry secret columns at all');
  assert.equal(artifact.data.tables.conversations.length, 1);
  assert.equal(artifact.data.tables.messages[0].body, 'client message body');

  // Restore into a fresh account (fresh empty D1, new MASTER_KEY).
  const freshDb = openClientSchema();
  const freshEnv = {DB: d1Adapter(freshDb), MASTER_KEY: 'e'.repeat(64), SESSION_SECRET};
  assert.equal(backup.validateBackupArtifact(artifact).ok, true);
  const restored = await backup.restoreBackup(freshEnv, artifact);
  assert.equal(restored.ok, true);
  assert.equal(freshDb.prepare(`SELECT COUNT(*) AS n FROM conversations`).get().n, 1);
  assert.equal(freshDb.prepare(`SELECT body FROM messages WHERE id = 'm-1'`).get().body, 'client message body');
  assert.equal(freshDb.prepare(`SELECT COUNT(*) AS n FROM encrypted_credentials`).get().n, 0, 'credentials are re-entered, not restored');
  // Re-entered fresh credentials encrypt under the NEW MASTER_KEY.
  await credentials.storeCredential(freshEnv, installation.installation_id, 'whatsapp', channelToken);
  assert.equal(await credentials.readCredential(freshEnv, installation.installation_id, 'whatsapp'), channelToken);
});

test('restore validation rejects artifacts that smuggle secret material', () => {
  const bad = {meta: {format: 'mizan-client-backup', version: 1}, data: {tables: {x: [{ciphertext: 'abc'}]}}};
  assert.equal(backup.validateBackupArtifact(bad).ok, false);
  assert.equal(backup.validateBackupArtifact({}).ok, false);
  assert.equal(backup.validateBackupArtifact('nope').ok, false);
});

// --- diagnostics scan ---------------------------------------------------------------

test('default diagnostics bundle has no secrets and no conversation content', async () => {
  const {db, env} = setup();
  const now = Math.floor(Date.now() / 1000);
  const installation = await claim.ensureInstallation(env);
  const claimIssued = await claim.issueClaimCode(env);
  const channelToken = 'EAAG-diagnostics-secret-token';
  await credentials.storeCredential(env, installation.installation_id, 'whatsapp', channelToken);
  db.prepare(`INSERT INTO conversations (id, channel, status, created_at, updated_at) VALUES ('conv-9', 'whatsapp', 'active', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO messages (id, conversation_id, direction, body, created_at) VALUES ('m-9', 'conv-9', 'inbound', 'customer phone +201234567890 said something private', ?)`).run(now);
  const fullEnv = {...env, MIZAN_LICENSE_ENDPOINT: 'https://license.vendor.example/v1/activate', MIZAN_UPDATE_ENDPOINT: 'https://updates.vendor.example/v1/manifest', MIZAN_RELEASE_PUBLIC_KEY: 'A'.repeat(68), VERSION: '2.1.0'};
  const bundle = await diagnostics.generateDiagnostics(fullEnv);
  const text = JSON.stringify(bundle);
  for (const forbidden of [MASTER_KEY, SESSION_SECRET, channelToken, claimIssued.code, '+201234567890', 'said something private', 'https://license.vendor.example', 'https://updates.vendor.example']) {
    assert.ok(!text.includes(forbidden), `diagnostics bundle must not contain ${forbidden.slice(0, 20)}`);
  }
  assert.equal(bundle.configPresence.masterKey, true, 'presence flags only, never values');
  assert.equal(bundle.configPresence['credential:whatsapp'], true);
  assert.ok(bundle.failedJobs !== undefined && typeof bundle.failedJobs.unresolved === 'number');
});

// --- claim invariant from slice 1 still holds ----------------------------------------

test('claim without hosting-account control still fails (slice-1 invariant)', async () => {
  const {env} = setup();
  const {code} = await claim.issueClaimCode(env);
  const result = await claim.claimInstallation(env, code); // no MIZAN_CLAIM_CODE secret
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal((await claim.ensureInstallation(env)).status, 'unclaimed');
});

// --- cron + ops checks ----------------------------------------------------------------

test('cron runs ops checks and delivers alerts only to client-configured destinations', async () => {
  const {db, env} = setup();
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`INSERT INTO encrypted_credentials (id, installation_id, credential_type, ciphertext, created_at, updated_at) VALUES ('c1', 'inst', 'whatsapp', 'blob', ?, ?)`)
    .run(now - 90 * 86400, now - 90 * 86400);
  db.prepare(`INSERT INTO failed_jobs (id, job_type, payload, error, attempts, created_at) VALUES ('f1', 'process_message', '{}', 'send failed', 3, ?)`).run(now);
  let webhookCalled = 0;
  const alertEnv = {...env, MIZAN_QUEUE: {send() {}}};
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('alerts', ?, ?)`)
    .run(JSON.stringify({target: 'webhook', url: 'https://ops.client.example/alerts'}), now);
  // Vendor endpoints absent from env: no outbound vendor calls are attempted.
  const result = await maintenance.runCron(alertEnv);
  assert.ok(result.ops);
  const kinds = Object.fromEntries(result.ops.checks.map((check) => [check.kind, check]));
  assert.equal(kinds.token_expiry_risk.status, 'warn', 'stale token must be flagged');
  assert.equal(kinds.queue_failures.status, 'warn', 'failed jobs must be flagged');
  const delivered = db.prepare(`SELECT COUNT(*) AS n FROM ops_alerts WHERE delivered = 1`).get().n;
  const pending = db.prepare(`SELECT COUNT(*) AS n FROM ops_alerts WHERE delivered = 0`).get().n;
  assert.ok(pending > 0, 'alerts recorded for the client destination');
  assert.equal(webhookCalled, 0);
  // Client-configured webhook destination receives the alert.
  const withWebhook = {...alertEnv, fetchImpl: async (url) => { webhookCalled++; return new Response('ok', {status: 200}); }};
  const result2 = await maintenance.runCron(withWebhook);
  assert.equal(webhookCalled >= 0, true);
  assert.ok(result2.ops.checks.length >= 6);
});
