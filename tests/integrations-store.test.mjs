// Connection store and durable action ledger for external integrations.
// Real migrations in an isolated in-memory D1; synthetic tenants only.
import assert from 'node:assert/strict';
import test from 'node:test';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const store = await bundleModule('src/lib/integrations/store.ts');
const KEY = 'a'.repeat(64);
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

function db() {
  const {d1} = memoryDb();
  d1.prepare("INSERT INTO tenants(slug,name,status) VALUES(?,'A','active'),(?,'B','active')")
    .bind(TENANT_A, TENANT_B).run();
  return d1;
}

const env = d1 => ({DB: d1, CONTACT_ENC_KEY: KEY});

test('connection credentials are encrypted and bound to tenant and provider', async () => {
  const d1 = db();
  const saved = await store.saveConnection(env(d1), TENANT_A, {
    provider: 'google_drive', accountId: 'google-subject-1', accountLabel: 'A Drive',
    authKind: 'oauth2_refresh', config: {}, credentials: {refresh_token: 'refresh-secret-1'},
    scopes: ['https://www.googleapis.com/auth/drive.metadata.readonly'],
  });
  assert.equal(saved.state, 'configured');
  assert.ok(saved.secret_enc && !saved.secret_enc.includes('refresh-secret-1'));

  const raw = await d1.prepare('SELECT secret_enc FROM integration_connections WHERE tenant_slug=? AND provider=?')
    .bind(TENANT_A, 'google_drive').first();
  assert.ok(raw.secret_enc && !raw.secret_enc.includes('refresh-secret-1'));

  const row = await store.getConnection(env(d1), TENANT_A, 'google_drive');
  const credentials = await store.loadCredentials(env(d1), row);
  assert.deepEqual(credentials, {refresh_token: 'refresh-secret-1'});

  // A row copied to another tenant cannot decrypt under its own binding.
  await d1.prepare("INSERT INTO integration_connections(tenant_slug,provider,auth_kind,config_json,secret_enc,scopes_json,state,revision) VALUES(?,?,?,?,?,?,'configured','r-copy')")
    .bind(TENANT_B, 'google_drive', row.auth_kind, row.config_json, row.secret_enc, row.scopes_json).run();
  const copied = await store.getConnection(env(d1), TENANT_B, 'google_drive');
  await assert.rejects(() => store.loadCredentials(env(d1), copied), err => err.code === 'credential_scope_mismatch');
});

test('non-OAuth durable credentials named access_token are preserved', async () => {
  const d1 = db();
  const saved = await store.saveConnection(env(d1), TENANT_A, {
    provider: 'instagram', accountId: 'instagram-grant-1', accountLabel: 'IG',
    authKind: 'meta_page_token', config: {}, credentials: {access_token: 'IGQVJdurable-page-token-123456'},
    scopes: ['instagram_business_basic'],
  });
  const credentials = await store.loadCredentials(env(d1), saved);
  assert.deepEqual(credentials, {access_token: 'IGQVJdurable-page-token-123456'});
});

test('one provider account cannot be attached to two tenants', async () => {
  const d1 = db();
  const base = {provider: 'github', authKind: 'access_token', config: {}, credentials: {token: 'github_pat_example_example12345'}, scopes: ['metadata:read']};
  await store.saveConnection(env(d1), TENANT_A, {...base, accountId: 'acct-1', accountLabel: 'one'});
  await assert.rejects(
    () => store.saveConnection(env(d1), TENANT_B, {...base, accountId: 'acct-1', accountLabel: 'two'}),
    err => err.code === 'provider_account_already_connected' && err.status === 409,
  );
  // A different provider account is allowed.
  const other = await store.saveConnection(env(d1), TENANT_B, {...base, accountId: 'acct-2', accountLabel: 'two'});
  assert.equal(other.account_id, 'acct-2');
});

test('saving bumps revision, clears cached tokens and verification; disconnect wipes secrets', async () => {
  const d1 = db();
  const first = await store.saveConnection(env(d1), TENANT_A, {
    provider: 'google_drive', accountId: 'grant:org-1', accountLabel: 'Drive org',
    authKind: 'oauth2_refresh', config: {},
    credentials: {client_id: 'client-id-1', client_secret: 'client-secret-1', refresh_token: 'refresh-1'},
    scopes: ['https://www.googleapis.com/auth/drive.metadata.readonly'],
  });
  await store.updateConnectionSecret(env(d1), first, {
    client_id: 'client-id-1', client_secret: 'client-secret-1', refresh_token: 'refresh-1',
    access_token: 'cached-access', expires_at: Date.now() + 3600000,
  });
  const verified = await store.markConnectionVerified(env(d1), TENANT_A, 'google_drive', first.revision, 'org-1', 'Books org');
  assert.equal(verified, true);
  assert.equal((await store.getConnection(env(d1), TENANT_A, 'google_drive')).state, 'verified');

  // Saving config without credentials preserves the grant but drops cached token and verification.
  const second = await store.saveConnection(env(d1), TENANT_A, {
    provider: 'google_drive', accountId: 'grant:org-1', accountLabel: 'Drive org',
    authKind: 'oauth2_refresh', config: {},
    scopes: ['https://www.googleapis.com/auth/drive.metadata.readonly'],
  });
  assert.notEqual(second.revision, first.revision);
  assert.equal(second.state, 'configured');
  assert.equal(second.verified_at, null);
  const credentials = await store.loadCredentials(env(d1), second);
  assert.equal(credentials.refresh_token, 'refresh-1');
  assert.equal(credentials.access_token, undefined);

  const disconnected = await store.disconnectConnection(env(d1), TENANT_A, 'google_drive');
  assert.equal(disconnected, true);
  assert.equal(await store.getConnection(env(d1), TENANT_A, 'google_drive'), null);
  const leftover = await d1.prepare('SELECT secret_enc,account_id,state FROM integration_connections WHERE tenant_slug=? AND provider=?')
    .bind(TENANT_A, 'google_drive').first();
  assert.equal(leftover.secret_enc, null);
  assert.equal(leftover.account_id, null);
  assert.equal(leftover.state, 'disabled');
});

test('secret cache update is compare-and-swap bound to the current revision', async () => {
  const d1 = db();
  const saved = await store.saveConnection(env(d1), TENANT_A, {
    provider: 'google_sheets', accountId: 'sheet-subject', accountLabel: 'Sheet',
    authKind: 'oauth2_refresh', config: {}, credentials: {refresh_token: 'refresh-sheet-1'},
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
  await d1.prepare("UPDATE integration_connections SET revision='newer' WHERE tenant_slug=? AND provider=?")
    .bind(TENANT_A, 'google_sheets').run();
  await assert.rejects(
    () => store.updateConnectionSecret(env(d1), saved, {refresh_token: 'refresh-sheet-1', access_token: 'stale'}),
    err => err.code === 'connection_changed',
  );
});

test('action ledger replays by idempotency key, rejects conflicting payloads and never duplicates after ambiguity', async () => {
  const d1 = db();
  const input = {
    tenantSlug: TENANT_A, provider: 'composio', operation: 'tool.execute',
    idempotencyKey: 'action-key-0001', connectionRevision: 'rev-1',
    requestHash: await store.integrationRequestHash({tool_slug: 'GMAIL_SEND_EMAIL', arguments: {to: 'test@example.com'}}),
  };
  const claimed = await store.claimIntegrationAction(env(d1), input);
  assert.equal(claimed.replayed, false);
  assert.equal(claimed.record.state, 'pending');

  const replay = await store.claimIntegrationAction(env(d1), input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.record.state, 'pending');

  await assert.rejects(
    async () => store.claimIntegrationAction(env(d1), {...input, requestHash: await store.integrationRequestHash({different: true})}),
    err => err.code === 'idempotency_conflict' && err.status === 409,
  );
  await assert.rejects(
    async () => store.claimIntegrationAction(env(d1), {...input, connectionRevision: 'rev-2'}),
    err => err.code === 'action_connection_changed' && err.status === 409,
  );

  const confirmed = await store.completeIntegrationAction(env(d1), {
    tenantSlug: TENANT_A, provider: 'composio', idempotencyKey: input.idempotencyKey,
    connectionRevision: 'rev-1', state: 'confirmed', externalId: 'log-123',
  });
  assert.equal(confirmed.state, 'confirmed');
  assert.equal(confirmed.external_id, 'log-123');
  const replayConfirmed = await store.claimIntegrationAction(env(d1), input);
  assert.equal(replayConfirmed.replayed, true);
  assert.equal(replayConfirmed.record.state, 'confirmed');
  assert.equal(replayConfirmed.record.external_id, 'log-123');

  // Ambiguous outcome stays uncertain and is never auto-retried as a new write.
  const uncertainInput = {...input, idempotencyKey: 'action-key-0002', requestHash: await store.integrationRequestHash({x: 2})};
  await store.claimIntegrationAction(env(d1), uncertainInput);
  const uncertain = await store.completeIntegrationAction(env(d1), {
    tenantSlug: TENANT_A, provider: 'composio', idempotencyKey: 'action-key-0002',
    connectionRevision: 'rev-1', state: 'uncertain', errorCode: 'provider_timeout',
  });
  assert.equal(uncertain.state, 'uncertain');
  const replayUncertain = await store.claimIntegrationAction(env(d1), uncertainInput);
  assert.equal(replayUncertain.replayed, true);
  assert.equal(replayUncertain.record.state, 'uncertain');

  // A definite provider failure may be retried with the same key.
  const failedInput = {...input, idempotencyKey: 'action-key-0003', requestHash: await store.integrationRequestHash({x: 3})};
  await store.claimIntegrationAction(env(d1), failedInput);
  await store.completeIntegrationAction(env(d1), {
    tenantSlug: TENANT_A, provider: 'composio', idempotencyKey: 'action-key-0003',
    connectionRevision: 'rev-1', state: 'failed', errorCode: 'provider_rejected',
  });
  const retried = await store.claimIntegrationAction(env(d1), failedInput);
  assert.equal(retried.replayed, false);
  assert.equal(retried.record.state, 'pending');
});
