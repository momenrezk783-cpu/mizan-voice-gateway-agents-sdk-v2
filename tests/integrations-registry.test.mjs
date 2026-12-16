// Registry completeness/least-privilege plus tenant-scoped status and
// capability discovery against real migrations. Synthetic tenants only.
import assert from 'node:assert/strict';
import test from 'node:test';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const registry = await bundleModule('src/lib/integrations/registry.ts');
const statusModule = await bundleModule('src/lib/integrations/status.ts');
const capabilities = await bundleModule('src/lib/capabilities.ts');

const EXPECTED = [
  'zoho_crm', 'zoho_desk', 'zoho_bookings', 'zoho_books', 'zoho_billing', 'zoho_mail',
  'google_drive', 'google_sheets', 'github', 'telegram', 'whatsapp', 'facebook',
  'messenger', 'instagram', 'composio',
];

function seeded() {
  const memory = memoryDb();
  memory.d1.prepare("INSERT INTO tenants(slug,name,status) VALUES('tenant-a','A','active'),('tenant-b','B','active')").run();
  return memory;
}

test('registry declares every mission provider with unique implemented operations and least-privilege scopes', () => {
  const providers = registry.INTEGRATION_PROVIDERS;
  assert.deepEqual(providers.map(p => p.id).sort(), [...EXPECTED].sort());
  assert.equal(new Set(providers.map(p => p.id)).size, providers.length);
  assert.deepEqual(
    providers.filter(p => p.manageable).map(p => p.id).sort(),
    ['composio', 'github', 'google_drive', 'google_sheets', 'instagram', 'zoho_books'],
  );
  for (const provider of providers) {
    assert.ok(provider.operations.length > 0, `${provider.id} has operations`);
    assert.ok(provider.scopes.length > 0, `${provider.id} has scopes`);
    const opIds = provider.operations.map(op => op.id);
    assert.equal(new Set(opIds).size, opIds.length, `${provider.id} operation ids unique`);
    for (const scope of provider.scopes) {
      assert.doesNotMatch(scope, /\.ALL$|\.DELETE$/i, `${provider.id} scope ${scope} is not broad`);
      assert.ok(provider.operations.some(op => op.scopes.includes(scope)), `${provider.id} scope ${scope} is used by an operation`);
    }
    for (const op of provider.operations) {
      assert.ok(['read', 'write'].includes(op.access));
      assert.ok(['read_safe', 'provider_idempotent', 'no_auto_retry'].includes(op.retry));
      for (const scope of op.scopes) {
        assert.ok(provider.scopes.includes(scope), `${provider.id}:${op.id} scope declared by provider`);
      }
    }
  }
  const drive = registry.getIntegrationProvider('google_drive');
  assert.deepEqual(drive.scopes, ['https://www.googleapis.com/auth/drive.metadata.readonly']);
  const sheets = registry.getIntegrationProvider('google_sheets');
  assert.deepEqual(sheets.scopes, ['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const instagram = registry.getIntegrationProvider('instagram');
  assert.ok(instagram.operations.every(op => op.access === 'read'));
  const books = registry.getIntegrationProvider('zoho_books');
  assert.ok(books.operations.every(op => op.access === 'read'));
  assert.equal(registry.isIntegrationProviderId('google_drive'), true);
  assert.equal(registry.isIntegrationProviderId('unknown'), false);
  assert.equal(registry.operationScopes('github', 'issues.list').includes('repository.issues:read'), true);
});

test('status discovery is tenant-scoped, truthful, and does not expose credentials', async () => {
  const {d1} = seeded();
  d1.prepare("INSERT INTO integration_connections(tenant_slug,provider,account_id,account_label,auth_kind,config_json,secret_enc,scopes_json,state,revision,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .bind('tenant-a', 'google_drive', 'grant:abc', 'Finance Drive', 'oauth2_refresh', '{}', 'encrypted-secret',
      JSON.stringify(['https://www.googleapis.com/auth/drive.metadata.readonly']), 'verified', 'rev-1', 1700000000).run();
  d1.prepare("INSERT INTO integration_connections(tenant_slug,provider,account_id,account_label,auth_kind,config_json,secret_enc,scopes_json,state,revision) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .bind('tenant-a', 'composio', 'ca_123456', 'Composio main', 'connected_account', '{}', 'encrypted-empty', '["tools:execute:allowlisted"]', 'configured', 'rev-2').run();
  d1.prepare("INSERT INTO integration_connections(tenant_slug,provider,account_id,account_label,auth_kind,config_json,secret_enc,scopes_json,state,revision) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .bind('tenant-b', 'google_sheets', 'grant:def', 'Ops Sheet', 'oauth2_refresh', '{}', 'encrypted-secret-b', '["https://www.googleapis.com/auth/spreadsheets.readonly"]', 'configured', 'rev-b1').run();
  d1.prepare("INSERT INTO zoho_integrations(tenant_slug,service,region,config_json,secret_enc,revision,enabled) VALUES(?,?,?,?,?,?,1)")
    .bind('tenant-a', 'crm', 'eu', '{}', 'zoho-cipher', 'r-z1').run();

  const envA = {DB: d1, CONTACT_ENC_KEY: 'a'.repeat(64), COMPOSIO_API_KEY: 'test-key'};
  const statusesA = await statusModule.listIntegrationStatuses(envA, 'tenant-a');
  const byIdA = Object.fromEntries(statusesA.map(row => [row.provider, row]));
  assert.equal(statusesA.length, EXPECTED.length);
  assert.equal(byIdA.google_drive.configured, true);
  assert.equal(byIdA.google_drive.verified, true);
  assert.equal(byIdA.google_drive.verified_at, 1700000000);
  assert.equal(byIdA.google_drive.account_label, 'Finance Drive');
  assert.equal(byIdA.composio.configured, true);
  assert.equal(byIdA.google_sheets.configured, false);
  assert.equal(byIdA.zoho_crm.configured, true);
  assert.equal(byIdA.zoho_desk.configured, false);
  assert.equal(byIdA.github.configured, false);
  assert.equal(JSON.stringify(statusesA).includes('encrypted-secret'), false);
  assert.equal(JSON.stringify(statusesA).includes('zoho-cipher'), false);

  // Composio without the platform secret is not configured/available.
  const statusesNoKey = await statusModule.listIntegrationStatuses({DB: d1, CONTACT_ENC_KEY: 'a'.repeat(64)}, 'tenant-a');
  assert.equal(statusesNoKey.find(row => row.provider === 'composio').configured, false);

  // Tenant B sees its own sheet and none of tenant A's connections.
  const statusesB = await statusModule.listIntegrationStatuses({DB: d1, CONTACT_ENC_KEY: 'a'.repeat(64), COMPOSIO_API_KEY: 'test-key'}, 'tenant-b');
  const byIdB = Object.fromEntries(statusesB.map(row => [row.provider, row]));
  assert.equal(byIdB.google_sheets.configured, true);
  assert.equal(byIdB.google_sheets.account_label, 'Ops Sheet');
  assert.equal(byIdB.google_drive.configured, false);
  assert.equal(byIdB.composio.configured, false);
  assert.equal(byIdB.zoho_crm.configured, false);
});

test('status discovery reports existing mail/channel/page providers and survives a missing migration', async () => {
  const {db, d1} = seeded();
  await d1.prepare("INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,state,credential_enc,revision) VALUES(?,?,?,?,?,?,?,?)")
    .bind('ch-1', 'tenant-a', 'whatsapp', '15550001', 'Sales line', 'connected', 'cipher', 'rev').run();
  await d1.prepare("INSERT INTO company_settings(tenant_slug,page_id,page_name,token_enc) VALUES(?,?,?,?)")
    .bind('tenant-a', '12345', 'Mizan Page', 'cipher').run();
  const env = {
    DB: d1, COMPANY_OPERATIONS: 'enabled', ENVIRONMENT: 'staging',
    ZOHO_SMTP_USER: 'owner@example.test', ZOHO_SMTP_PASSWORD: 'app-password', ZOHO_MAIL_FROM: 'owner@example.test',
  };
  const byId = Object.fromEntries((await statusModule.listIntegrationStatuses(env, 'tenant-a')).map(row => [row.provider, row]));
  assert.equal(byId.whatsapp.configured, true);
  assert.equal(byId.whatsapp.account_label, 'Sales line');
  assert.equal(byId.facebook.configured, true);
  assert.equal(byId.facebook.account_label, 'Mizan Page');
  assert.equal(byId.zoho_mail.configured, true);
  assert.equal(statusModule.mailProviderConfigured({}), false);

  db.exec('DROP TABLE integration_connections');
  const afterDrop = await statusModule.listIntegrationStatuses(env, 'tenant-a');
  const drive = afterDrop.find(row => row.provider === 'google_drive');
  assert.equal(drive.state, 'unverified');
  assert.equal(drive.configured, false);
});

test('capability discovery surfaces configured new integrations without breaking existing entries', async () => {
  const {db, d1} = seeded();
  d1.prepare("INSERT INTO integration_connections(tenant_slug,provider,account_id,account_label,auth_kind,config_json,secret_enc,scopes_json,state,revision) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .bind('tenant-a', 'google_sheets', 'grant:abc', 'Ops Sheet', 'oauth2_refresh', '{}', 'cipher', '["https://www.googleapis.com/auth/spreadsheets.readonly"]', 'verified', 'rev').run();
  const env = {DB: d1, CONTACT_ENC_KEY: 'a'.repeat(64)};
  const subscription = {paymentRequired: false, status: 'active', customerMessagingAllowed: true};
  const rows = await capabilities.discoverCapabilities(env, 'tenant-a', 'tenant_admin', 'dashboard', 'user-1', subscription);
  const byId = Object.fromEntries(rows.map(row => [row.id, row]));
  assert.equal(byId.google_sheets.status, 'configured');
  assert.equal(byId.google_sheets.integrationConnection.verified, true);
  assert.equal(byId.google_drive.status, 'unavailable');
  assert.equal(byId.zoho_books.status, 'unavailable');
  assert.equal(byId.zoho_mail.status, 'unavailable');
  assert.equal(byId.github.status, 'unavailable');
  assert.equal(byId.composio.status, 'unavailable');
  assert.equal(byId.zoho_crm.status, 'unavailable');
  assert.equal(byId.google_sheets.permission, 'integration');
  assert.ok(rows.some(row => row.id === 'voice_calls'));

  // Existing smoke after removing the new table: discovery degrades to unverified, no throw.
  db.exec('DROP TABLE integration_connections');
  const degraded = await capabilities.discoverCapabilities(env, 'tenant-a', 'tenant_admin', 'dashboard', 'user-1', subscription);
  assert.equal(degraded.find(row => row.id === 'google_sheets').status, 'unverified');
});
