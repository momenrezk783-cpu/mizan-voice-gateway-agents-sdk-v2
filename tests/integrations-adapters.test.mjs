// Local adapter verification with mocked provider transport and synthetic data.
// No live credentials or provider network calls are used.
import assert from 'node:assert/strict';
import test from 'node:test';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const adapters = await bundleModule('src/lib/integrations/adapters/index.ts');
const store = await bundleModule('src/lib/integrations/store.ts');
const KEY = 'a'.repeat(64);
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: {'Content-Type': 'application/json'},
});

function database(extra = {}) {
  const {db, d1} = memoryDb();
  db.exec("INSERT INTO tenants(slug,name,status) VALUES('tenant-a','A','active'),('tenant-b','B','active')");
  return {db, d1, env: {DB: d1, CONTACT_ENC_KEY: KEY, ...extra}};
}

async function connect(env, tenant, provider, input) {
  const adapter = adapters.getTenantAdapter(provider);
  const prepared = await adapter.prepare(env, input.config ?? {}, input.credentials, null);
  return store.saveConnection(env, tenant, {
    provider,
    accountId: prepared.accountId,
    accountLabel: input.label ?? prepared.accountLabel,
    authKind: prepared.authKind,
    config: prepared.config,
    ...(prepared.credentials !== undefined ? {credentials: prepared.credentials} : {}),
    scopes: prepared.scopes,
  });
}

function mock(routes) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({url: String(url), init});
    const route = routes.find(([pattern]) => pattern instanceof RegExp ? pattern.test(String(url)) : String(url).startsWith(pattern));
    if (!route) throw new Error('unexpected provider URL: ' + url);
    return typeof route[1] === 'function' ? route[1](String(url), init, calls.length) : route[1];
  };
  return {fetcher, calls};
}

test('prepare validation enforces provider-specific inputs and stores scopes server-side', async () => {
  const {env} = database();
  const zoho = adapters.getTenantAdapter('zoho_books');
  await assert.rejects(() => zoho.prepare(env, {region: 'xx', org_id: '123'}, undefined, null),
    err => err.code === 'invalid_input' || err.code === 'invalid_credentials');
  await assert.rejects(() => zoho.prepare(env, {region: 'eu', org_id: 'abc'}, undefined, null),
    err => err.code === 'invalid_input');
  const goodZoho = await zoho.prepare(env, {region: 'eu', org_id: '12345'}, {
    client_id: 'zoho-client-id-123', client_secret: 'zoho-client-secret-123', refresh_token: 'zoho-refresh-token-123',
  }, null);
  assert.equal(goodZoho.accountId, 'eu:12345');
  assert.deepEqual([...goodZoho.scopes], ['ZohoBooks.invoices.READ', 'ZohoBooks.contacts.READ']);

  const github = adapters.getTenantAdapter('github');
  await assert.rejects(() => github.prepare(env, {}, undefined, null), err => err.code === 'credentials_required');
  await assert.rejects(() => github.prepare(env, {}, {token: 'short'}, null), err => err.code === 'invalid_credentials');
  await assert.rejects(() => github.prepare(env, {extra: true}, {token: 'github_pat_12345678901234567890'}, null),
    err => err.code === 'invalid_input');

  const google = adapters.getTenantAdapter('google_drive');
  await assert.rejects(() => google.prepare(env, {}, {refresh_token: '1//refresh-token-example-123456', client_id: 'client-id-123456'}, null),
    err => err.code === 'invalid_credentials');

  const composio = adapters.getTenantAdapter('composio');
  await assert.rejects(() => composio.prepare(env, {connected_account_id: 'ca_123456'}, {api_key: 'should-not-store'}, null),
    err => err.code === 'invalid_input');

  // Same Google refresh token derives the same account id and cannot attach to two tenants.
  const prepared = await google.prepare(env, {}, {refresh_token: '1//refresh-token-example-123456'}, null);
  await store.saveConnection(env, 'tenant-a', {
    provider: 'google_drive', accountId: prepared.accountId, accountLabel: 'Drive A', authKind: prepared.authKind,
    config: prepared.config, credentials: prepared.credentials, scopes: prepared.scopes,
  });
  await assert.rejects(() => store.saveConnection(env, 'tenant-b', {
    provider: 'google_drive', accountId: prepared.accountId, accountLabel: 'Drive B', authKind: prepared.authKind,
    config: prepared.config, credentials: prepared.credentials, scopes: prepared.scopes,
  }), err => err.code === 'provider_account_already_connected');
});

test('Zoho Books reads are region-pinned, token-cached, scoped and sanitized', async () => {
  const {d1, env} = database();
  const adapter = adapters.getTenantAdapter('zoho_books');
  await connect(env, 'tenant-a', 'zoho_books', {
    config: {region: 'eu', org_id: '12345'},
    credentials: {client_id: 'zoho-client-id-123', client_secret: 'zoho-client-secret-123', refresh_token: 'zoho-refresh-token-123'},
  });
  let row = await store.getConnection(env, 'tenant-a', 'zoho_books');

  const {fetcher, calls} = mock([
    ['https://accounts.zoho.eu/oauth/v2/token', () => jsonRes({
      access_token: 'zoho-access-token-12345', expires_in: 3600, token_type: 'Bearer', api_domain: 'https://www.zohoapis.eu',
    })],
    [/^https:\/\/www\.zohoapis\.eu\/books\/v3\/invoices\?/, url => {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('organization_id'), '12345');
      assert.equal(calls[1].init.headers.get('Authorization'), 'Zoho-oauthtoken zoho-access-token-12345');
      assert.equal(String(url).includes('zoho-access-token'), false);
      return jsonRes({
        code: 0,
        invoices: [{
          invoice_id: '123', invoice_number: 'INV-1', status: 'sent', customer_name: 'Test Customer',
          total: 100, balance: 50, currency_code: 'USD', provider_secret_field: 'DO_NOT_RETURN',
        }],
        page_context: {page: 1, per_page: 25, has_more_page: false},
      });
    }],
    [/^https:\/\/www\.zohoapis\.eu\/books\/v3\/invoices\/123\?/, () => jsonRes({
      code: 0, invoice: {invoice_id: '123', invoice_number: 'INV-1', extra_nested: {secret: 'x'}},
    })],
  ]);

  const verified = await adapter.verify(env, row, fetcher);
  assert.equal(verified.accountId, 'eu:12345');
  assert.equal(verified.accountLabel, 'Zoho Books 12345 (eu)');
  assert.equal(calls.length, 2);
  const tokenCall = calls[0];
  assert.equal(tokenCall.init.redirect, 'manual');
  const tokenBody = new URLSearchParams(String(tokenCall.init.body));
  assert.equal(tokenBody.get('grant_type'), 'refresh_token');
  assert.equal(tokenBody.get('refresh_token'), 'zoho-refresh-token-123');
  assert.equal(String(tokenCall.url).includes('zoho-refresh-token'), false);
  assert.equal(String(tokenCall.url).includes('zoho-client-secret'), false);
  assert.equal(await store.markConnectionVerified(env, 'tenant-a', 'zoho_books', row.revision, verified.accountId, verified.accountLabel), true);

  // Encrypted token cache is opaque in D1.
  const raw = await d1.prepare("SELECT secret_enc FROM integration_connections WHERE tenant_slug='tenant-a' AND provider='zoho_books'").first();
  assert.equal(raw.secret_enc.includes('zoho-access-token-12345'), false);
  assert.equal(raw.secret_enc.includes('zoho-refresh-token-123'), false);

  row = await store.getConnection(env, 'tenant-a', 'zoho_books');
  const listed = await adapter.execute(env, row, 'invoices.list', {page: 1, per_page: 10}, {fetcher});
  assert.equal(listed.status, 'confirmed');
  assert.equal(listed.data.items.length, 1);
  assert.equal(listed.data.items[0].invoice_id, '123');
  assert.equal('provider_secret_field' in listed.data.items[0], false);
  assert.equal(calls.length, 3, 'cached access token avoids a second refresh');

  await assert.rejects(() => adapter.execute(env, row, 'invoices.list', {page: 0}, {fetcher}),
    err => err.code === 'invalid_parameters');
  await assert.rejects(() => adapter.execute(env, row, 'invoices.list', {unexpected: 1}, {fetcher}),
    err => err.code === 'invalid_parameters');
  await assert.rejects(() => adapter.execute(env, row, 'invoices.get', {invoice_id: '../other'}, {fetcher}),
    err => err.code === 'invalid_parameters');
  assert.equal(calls.length, 3, 'input validation fails before provider calls');

  const detail = await adapter.execute(env, row, 'invoices.get', {invoice_id: '123'}, {fetcher});
  assert.equal(detail.data.invoice.invoice_id, '123');
  assert.equal('extra_nested' in detail.data.invoice, false);

  // Stored scope downgrade blocks an operation without refreshing the token or calling the provider.
  await d1.prepare("UPDATE integration_connections SET scopes_json=? WHERE tenant_slug='tenant-a' AND provider='zoho_books'")
    .bind(JSON.stringify(['ZohoBooks.invoices.READ'])).run();
  row = await store.getConnection(env, 'tenant-a', 'zoho_books');
  await assert.rejects(() => adapter.execute(env, row, 'contacts.list', {}, {fetcher}),
    err => err.code === 'insufficient_scope' && err.status === 403);
  assert.equal(calls.length, 4);

  // Wrong-region token payload is rejected before any Books API call.
  const other = database();
  const otherEnv = other.env;
  await connect(otherEnv, 'tenant-a', 'zoho_books', {
    config: {region: 'eu', org_id: '999'},
    credentials: {client_id: 'zoho-client-id-123', client_secret: 'zoho-client-secret-123', refresh_token: 'zoho-refresh-token-999'},
  });
  const otherRow = await store.getConnection(otherEnv, 'tenant-a', 'zoho_books');
  const wrongRegion = mock([
    ['https://accounts.zoho.eu/oauth/v2/token', () => jsonRes({
      access_token: 'zoho-access-token-12345', expires_in: 3600, api_domain: 'https://www.zohoapis.com',
    })],
  ]);
  await assert.rejects(() => adapters.getTenantAdapter('zoho_books').execute(otherEnv, otherRow, 'invoices.list', {}, {fetcher: wrongRegion.fetcher}),
    err => err.code === 'provider_token_region_mismatch');
  assert.equal(wrongRegion.calls.length, 1);
});

test('Google Drive refresh token caching, verification and metadata reads', async () => {
  const {env} = database();
  const adapter = adapters.getTenantAdapter('google_drive');
  await connect(env, 'tenant-a', 'google_drive', {
    credentials: {refresh_token: '1//drive-refresh-token-1234567890', client_id: 'google-client-id', client_secret: 'google-client-secret'},
  });
  let row = await store.getConnection(env, 'tenant-a', 'google_drive');
  let tokenCalls = 0;
  const {fetcher, calls} = mock([
    ['https://oauth2.googleapis.com/token', () => {
      tokenCalls += 1;
      return jsonRes({
        access_token: 'google-access-token-12345', expires_in: 3600, token_type: 'Bearer', scope: DRIVE_SCOPE,
      });
    }],
    [/^https:\/\/www\.googleapis\.com\/drive\/v3\/about/, () => jsonRes({
      user: {emailAddress: 'owner@example.test', displayName: 'Owner', permissionId: 'perm-1'},
      storageQuota: {limit: '1000', usage: '42'},
    })],
    [/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\?/, () => jsonRes({
      files: [{id: 'file-1', name: 'Report.pdf', mimeType: 'application/pdf', modifiedTime: '2026-01-01T00:00:00Z', owners: [{email: 'x@example.test'}]}],
      nextPageToken: 'next-page',
    })],
    [/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/file-1\?/, () => jsonRes({
      id: 'file-1', name: 'Report.pdf', mimeType: 'application/pdf', trashed: false, extra: 'hide',
    })],
  ]);

  const verified = await adapter.verify(env, row, fetcher);
  assert.equal(verified.accountId, 'google-drive:perm-1');
  assert.equal(verified.accountLabel, 'owner@example.test');
  assert.equal(tokenCalls, 1);
  const tokenBody = new URLSearchParams(String(calls[0].init.body));
  assert.equal(tokenBody.get('refresh_token'), '1//drive-refresh-token-1234567890');
  assert.equal(tokenBody.get('client_secret'), 'google-client-secret');
  assert.equal(String(calls[0].url).includes('refresh-token'), false);
  assert.equal(calls[1].init.headers.get('Authorization'), 'Bearer google-access-token-12345');

  row = await store.getConnection(env, 'tenant-a', 'google_drive');
  const listed = await adapter.execute(env, row, 'files.list', {pageSize: 10}, {fetcher});
  assert.equal(listed.status, 'confirmed');
  assert.equal(listed.data.files.length, 1);
  assert.equal('owners' in listed.data.files[0], false);
  assert.equal(listed.data.nextPageToken, 'next-page');
  assert.equal(tokenCalls, 1, 'cached token reused');
  assert.equal(calls.length, 3);

  const file = await adapter.execute(env, row, 'files.get', {fileId: 'file-1'}, {fetcher});
  assert.equal(file.data.file.id, 'file-1');
  assert.equal('extra' in file.data.file, false);
  await assert.rejects(() => adapter.execute(env, row, 'files.get', {fileId: '../../etc/passwd'}, {fetcher}),
    err => err.code === 'invalid_parameters');
  await assert.rejects(() => adapter.execute(env, row, 'files.list', {pageSize: 500}, {fetcher}),
    err => err.code === 'invalid_parameters');
  assert.equal(calls.length, 4);

  // Missing client credentials fail closed.
  const noClient = database();
  await connect(noClient.env, 'tenant-a', 'google_drive', {credentials: {refresh_token: '1//drive-refresh-token-no-client'}});
  const noClientRow = await store.getConnection(noClient.env, 'tenant-a', 'google_drive');
  await assert.rejects(() => adapters.getTenantAdapter('google_drive').execute(noClient.env, noClientRow, 'files.list', {}, {fetcher}),
    err => err.code === 'oauth_client_missing');
  assert.equal(noClientRow.tenant_slug, 'tenant-a');
});

test('Google Sheets verification requires observed scope and values reads are bounded', async () => {
  const {env} = database();
  const adapter = adapters.getTenantAdapter('google_sheets');
  await connect(env, 'tenant-a', 'google_sheets', {
    credentials: {refresh_token: '1//sheets-refresh-token-1234567890', client_id: 'google-client-id', client_secret: 'google-client-secret'},
  });
  let row = await store.getConnection(env, 'tenant-a', 'google_sheets');

  // Token response without scope cannot prove scope access for Sheets verification.
  const noScope = mock([['https://oauth2.googleapis.com/token', () => jsonRes({
    access_token: 'google-access-token-12345', expires_in: 3600, token_type: 'Bearer',
  })]]);
  await assert.rejects(() => adapter.verify(env, row, noScope.fetcher), err => err.code === 'scope_unverified');

  row = await store.getConnection(env, 'tenant-a', 'google_sheets');
  const granted = mock([
    ['https://oauth2.googleapis.com/token', () => jsonRes({
      access_token: 'google-access-token-12345', expires_in: 3600, token_type: 'Bearer', scope: SHEETS_SCOPE,
    })],
  ]);
  const verified = await adapter.verify(env, row, granted.fetcher);
  assert.equal(verified.accountLabel, 'Google Sheets account');

  // Scope mismatch on refresh is rejected.
  const badScopeDb = database();
  await connect(badScopeDb.env, 'tenant-a', 'google_sheets', {
    credentials: {refresh_token: '1//sheets-refresh-token-bad-scope', client_id: 'google-client-id', client_secret: 'google-client-secret'},
  });
  const badRow = await store.getConnection(badScopeDb.env, 'tenant-a', 'google_sheets');
  const badScope = mock([['https://oauth2.googleapis.com/token', () => jsonRes({
    access_token: 'google-access-token-12345', expires_in: 3600, scope: DRIVE_SCOPE,
  })]]);
  await assert.rejects(() => adapters.getTenantAdapter('google_sheets').verify(badScopeDb.env, badRow, badScope.fetcher),
    err => err.code === 'insufficient_scope');

  row = await store.getConnection(env, 'tenant-a', 'google_sheets');
  const {fetcher, calls} = mock([
    [/^https:\/\/sheets\.googleapis\.com\/v4\/spreadsheets\/sheet-id-1234567890\?/, () => jsonRes({
      properties: {spreadsheetId: 'sheet-id-1234567890', title: 'Ops', locale: 'en_US', timeZone: 'Africa/Cairo'},
      sheets: [{properties: {sheetId: 0, title: 'Sheet1', index: 0, gridProperties: {rowCount: 50, columnCount: 5}}}],
    })],
    [/^https:\/\/sheets\.googleapis\.com\/v4\/spreadsheets\/sheet-id-1234567890\/values\/Sheet1!A1%3AB2\?/, () => jsonRes({
      range: 'Sheet1!A1:B2', majorDimension: 'ROWS', values: [['Name', 'Value'], ['Test', 42]],
    })],
  ]);
  const meta = await adapter.execute(env, row, 'spreadsheets.get', {spreadsheetId: 'sheet-id-1234567890'}, {fetcher});
  assert.equal(meta.data.spreadsheet.title, 'Ops');
  assert.equal(meta.data.sheets[0].rowCount, 50);
  const values = await adapter.execute(env, row, 'values.get', {spreadsheetId: 'sheet-id-1234567890', range: 'Sheet1!A1:B2'}, {fetcher});
  assert.deepEqual(values.data.values, [['Name', 'Value'], ['Test', 42]]);
  assert.equal(calls.length, 2, 'token shared with verify cache');
  await assert.rejects(() => adapter.execute(env, row, 'values.get', {spreadsheetId: 'short', range: 'A1:B2'}, {fetcher}),
    err => err.code === 'invalid_parameters');
  await assert.rejects(() => adapter.execute(env, row, 'values.get', {spreadsheetId: 'sheet-id-1234567890', range: 'A1\nB2'}, {fetcher}),
    err => err.code === 'invalid_parameters');
});

test('Google rejected token is invalidated and refreshed on the next operation', async () => {
  const {env} = database();
  const adapter = adapters.getTenantAdapter('google_drive');
  await connect(env, 'tenant-a', 'google_drive', {
    credentials: {refresh_token: '1//drive-refresh-token-invalidate', client_id: 'google-client-id', client_secret: 'google-client-secret'},
  });
  let tokenCalls = 0;
  let filesCalls = 0;
  const fetcher = async (url, init = {}) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      tokenCalls += 1;
      return jsonRes({access_token: `google-access-token-000${tokenCalls}`, expires_in: 3600, token_type: 'Bearer', scope: DRIVE_SCOPE});
    }
    if (String(url).startsWith('https://www.googleapis.com/drive/v3/files?')) {
      filesCalls += 1;
      if (filesCalls === 1) return jsonRes({error: 'expired'}, 401);
      return jsonRes({files: []});
    }
    throw new Error('unexpected URL ' + url);
  };
  const row = await store.getConnection(env, 'tenant-a', 'google_drive');
  await assert.rejects(() => adapter.execute(env, row, 'files.list', {}, {fetcher}), err => err.code === 'provider_auth_rejected');
  const fresh = await store.getConnection(env, 'tenant-a', 'google_drive');
  const credentials = await store.loadCredentials(env, fresh);
  assert.equal(credentials.access_token, undefined, 'rejected token was removed from the cache');
  const result = await adapter.execute(env, fresh, 'files.list', {}, {fetcher});
  assert.equal(result.status, 'confirmed');
  assert.equal(tokenCalls, 2);
  assert.equal(filesCalls, 2);
});

test('GitHub token stays in headers; verification, scopes and sanitized reads work', async () => {
  const {d1, env} = database();
  const adapter = adapters.getTenantAdapter('github');
  await connect(env, 'tenant-a', 'github', {credentials: {token: 'github_pat_12345678901234567890'}});
  let row = await store.getConnection(env, 'tenant-a', 'github');
  const {fetcher, calls} = mock([
    ['https://api.github.com/user', () => jsonRes({id: 9001, login: 'mizan-test', name: 'Mizan Test'})],
    [/^https:\/\/api\.github\.com\/repos\/mizan\/test$/, () => jsonRes({
      id: 55, full_name: 'mizan/test', private: true, archived: false, default_branch: 'main',
      html_url: 'https://github.com/mizan/test', description: 'Test repo', extra_secret: 'hide',
    })],
    [/^https:\/\/api\.github\.com\/repos\/mizan\/test\/issues\?/, () => jsonRes([
      {number: 7, title: 'Bug', state: 'open', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
        html_url: 'https://github.com/mizan/test/issues/7', body: 'hidden body'},
    ])],
  ]);
  const verified = await adapter.verify(env, row, fetcher);
  assert.equal(verified.accountId, 'github:9001');
  assert.equal(verified.accountLabel, 'mizan-test');
  assert.equal(calls[0].init.headers.get('Authorization'), 'Bearer github_pat_12345678901234567890');
  assert.equal(String(calls[0].url).includes('github_pat_'), false);
  assert.equal(await store.markConnectionVerified(env, 'tenant-a', 'github', row.revision, verified.accountId, verified.accountLabel), true);

  row = await store.getConnection(env, 'tenant-a', 'github');
  const repo = await adapter.execute(env, row, 'repo.get', {owner: 'mizan', repo: 'test'}, {fetcher});
  assert.equal(repo.data.repository.full_name, 'mizan/test');
  assert.equal('extra_secret' in repo.data.repository, false);
  const issues = await adapter.execute(env, row, 'issues.list', {owner: 'mizan', repo: 'test', state: 'open'}, {fetcher});
  assert.equal(issues.data.issues[0].number, 7);
  assert.equal('body' in issues.data.issues[0], false);
  await assert.rejects(() => adapter.execute(env, row, 'issues.list', {owner: 'mizan', repo: 'test', state: 'invalid'}, {fetcher}),
    err => err.code === 'invalid_parameters');

  // Removing issues scope blocks issue listing before any provider request.
  const before = calls.length;
  await d1.prepare("UPDATE integration_connections SET scopes_json=? WHERE tenant_slug='tenant-a' AND provider='github'")
    .bind(JSON.stringify(['account:read', 'repository.metadata:read'])).run();
  row = await store.getConnection(env, 'tenant-a', 'github');
  await assert.rejects(() => adapter.execute(env, row, 'issues.list', {owner: 'mizan', repo: 'test'}, {fetcher}),
    err => err.code === 'insufficient_scope');
  assert.equal(calls.length, before);
});

test('Instagram adapter verifies profile and sanitizes media metadata', async () => {
  const {env} = database({META_GRAPH_VERSION: 'v21.0'});
  const adapter = adapters.getTenantAdapter('instagram');
  await connect(env, 'tenant-a', 'instagram', {credentials: {access_token: 'IGQVJexample-token-1234567890'}});
  let row = await store.getConnection(env, 'tenant-a', 'instagram');
  const {fetcher, calls} = mock([
    ['https://graph.instagram.com/v21.0/me?fields=id,username', () => jsonRes({id: '17841400000000001', username: 'mizan.test'})],
    [/^https:\/\/graph\.instagram\.com\/v21\.0\/me\/media\?/, () => jsonRes({data: [{
      id: '17841400000000002', caption: 'Hello', media_type: 'IMAGE',
      permalink: 'https://www.instagram.com/p/abc/', timestamp: '2026-01-01T00:00:00+0000',
    }, {
      id: '17841400000000003', caption: 'Bad link', media_type: 'IMAGE',
      permalink: 'https://evil.example/p/', timestamp: '2026-01-02T00:00:00+0000',
    }]})],
  ]);
  const verified = await adapter.verify(env, row, fetcher);
  assert.equal(verified.accountId, 'instagram:17841400000000001');
  assert.equal(verified.accountLabel, '@mizan.test');
  assert.equal(calls[0].init.headers.get('Authorization'), 'Bearer IGQVJexample-token-1234567890');
  assert.equal(String(calls[0].url).includes('IGQVJ'), false);
  row = await store.getConnection(env, 'tenant-a', 'instagram');
  const media = await adapter.execute(env, row, 'media.list', {limit: 5}, {fetcher});
  assert.equal(media.data.media.length, 2);
  assert.equal(media.data.media[0].permalink, 'https://www.instagram.com/p/abc/');
  assert.equal(media.data.media[1].permalink, null);
  await assert.rejects(() => adapter.execute(env, row, 'media.list', {limit: 100}, {fetcher}),
    err => err.code === 'invalid_parameters');
});

test('Composio verifies connected account, enforces allowlist and hides provider secrets', async () => {
  const {env} = database({COMPOSIO_API_KEY: 'composio_platform_key_123456', COMPOSIO_ALLOWED_TOOLS: 'SEND_EMAIL,LIST_EVENTS'});
  const adapter = adapters.getTenantAdapter('composio');
  await connect(env, 'tenant-a', 'composio', {config: {connected_account_id: 'ca_123456', user_id: 'tenant-a-user'}, credentials: {}});
  let row = await store.getConnection(env, 'tenant-a', 'composio');
  assert.equal(row.account_id, 'ca_123456');
  const verifyMock = mock([
    ['https://backend.composio.dev/api/v3/connected_accounts/ca_123456', () => jsonRes({
      id: 'ca_123456', status: 'ACTIVE', toolkit: {slug: 'gmail'},
      auth_config: {id: 'ac_1'}, data: {access_token: 'COMPOSIO_SECRET_AUTH_DATA'},
    })],
  ]);
  const verified = await adapter.verify(env, row, verifyMock.fetcher);
  assert.equal(verified.accountId, 'ca_123456');
  assert.equal(verified.accountLabel, 'Composio gmail');
  assert.equal(JSON.stringify(verified).includes('COMPOSIO_SECRET_AUTH_DATA'), false);
  assert.equal(verifyMock.calls[0].init.headers.get('x-api-key'), 'composio_platform_key_123456');

  const inactive = mock([['https://backend.composio.dev/api/v3/connected_accounts/ca_123456', () => jsonRes({id: 'ca_123456', status: 'EXPIRED'})]]);
  await assert.rejects(() => adapter.verify(env, row, inactive.fetcher), err => err.code === 'composio_account_not_active');

  // Not allowlisted and missing idempotency key fail before any provider call.
  const blocked = mock([]);
  await assert.rejects(() => adapter.execute(env, row, 'tool.execute', {tool_slug: 'DELETE_ALL', arguments: {}}, {fetcher: blocked.fetcher, idempotencyKey: 'action-key-0001'}),
    err => err.code === 'tool_not_allowlisted');
  await assert.rejects(() => adapter.execute(env, row, 'tool.execute', {tool_slug: 'SEND_EMAIL', arguments: {}}, {fetcher: blocked.fetcher}),
    err => err.code === 'idempotency_key_required');
  assert.equal(blocked.calls.length, 0);
});

test('Composio write ledger confirms once, replays receipts and never resends ambiguous calls', async () => {
  const {env} = database({COMPOSIO_API_KEY: 'composio_platform_key_123456', COMPOSIO_ALLOWED_TOOLS: 'SEND_EMAIL,LIST_EVENTS'});
  const adapter = adapters.getTenantAdapter('composio');
  await connect(env, 'tenant-a', 'composio', {config: {connected_account_id: 'ca_123456'}, credentials: {}});
  const row = await store.getConnection(env, 'tenant-a', 'composio');

  const success = mock([
    ['https://backend.composio.dev/api/v3/tools/execute/SEND_EMAIL', () => jsonRes({
      successful: true, log_id: 'log_confirmed_1', data: {provider_payload: 'not-returned'},
    })],
  ]);
  const args = {tool_slug: 'SEND_EMAIL', arguments: {recipient: 'test@example.test', subject: 'Hi'}};
  const first = await adapter.execute(env, row, 'tool.execute', args, {fetcher: success.fetcher, idempotencyKey: 'action-key-0001'});
  assert.deepEqual(first, {status: 'confirmed', externalId: 'log_confirmed_1'});
  assert.equal(success.calls.length, 1);
  const body = JSON.parse(String(success.calls[0].init.body));
  assert.equal(body.connected_account_id, 'ca_123456');
  assert.deepEqual(body.arguments, {recipient: 'test@example.test', subject: 'Hi'});
  assert.equal(success.calls[0].init.headers.get('x-api-key'), 'composio_platform_key_123456');
  assert.equal(success.calls[0].init.redirect, 'manual');

  const replay = await adapter.execute(env, row, 'tool.execute', args, {fetcher: success.fetcher, idempotencyKey: 'action-key-0001'});
  assert.deepEqual(replay, {status: 'confirmed', externalId: 'log_confirmed_1', replayed: true});
  assert.equal(success.calls.length, 1, 'replay did not call provider again');
  await assert.rejects(() => adapter.execute(env, row, 'tool.execute',
    {tool_slug: 'SEND_EMAIL', arguments: {different: true}}, {fetcher: success.fetcher, idempotencyKey: 'action-key-0001'}),
    err => err.code === 'idempotency_conflict');
  const ledger = await store.getIntegrationAction(env, 'tenant-a', 'composio', 'action-key-0001');
  assert.equal(ledger.state, 'confirmed');
  assert.equal(ledger.external_id, 'log_confirmed_1');

  // Network ambiguity becomes uncertain and is not resent automatically.
  const network = mock([['https://backend.composio.dev/api/v3/tools/execute/LIST_EVENTS', async () => { throw new Error('socket reset'); }]]);
  const ambiguousArgs = {tool_slug: 'LIST_EVENTS', arguments: {calendar: 'primary'}};
  const uncertain = await adapter.execute(env, row, 'tool.execute', ambiguousArgs, {fetcher: network.fetcher, idempotencyKey: 'action-key-0002'});
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.errorCode, 'provider_outcome_uncertain');
  assert.equal(uncertain.retryable, false);
  assert.equal(network.calls.length, 1, 'writes are not auto-retried');
  const uncertainLedger = await store.getIntegrationAction(env, 'tenant-a', 'composio', 'action-key-0002');
  assert.equal(uncertainLedger.state, 'uncertain');
  const replayUncertain = await adapter.execute(env, row, 'tool.execute', ambiguousArgs, {fetcher: network.fetcher, idempotencyKey: 'action-key-0002'});
  assert.equal(replayUncertain.status, 'uncertain');
  assert.equal(replayUncertain.replayed, true);
  assert.equal(network.calls.length, 1, 'uncertain action is never auto-resent');

  // Server error on write is also treated as uncertain.
  const unavailable = mock([['https://backend.composio.dev/api/v3/tools/execute/LIST_EVENTS', () => jsonRes({error: 'boom'}, 503)]]);
  const failedUnavailable = await adapter.execute(env, row, 'tool.execute', ambiguousArgs, {fetcher: unavailable.fetcher, idempotencyKey: 'action-key-0003'});
  assert.equal(failedUnavailable.status, 'uncertain');
  assert.equal((await store.getIntegrationAction(env, 'tenant-a', 'composio', 'action-key-0003')).state, 'uncertain');

  // Definite provider rejection is recorded as failed; retry with the same key may run once more.
  let attempts = 0;
  const rejectThenConfirm = mock([['https://backend.composio.dev/api/v3/tools/execute/LIST_EVENTS', () => {
    attempts += 1;
    if (attempts === 1) return jsonRes({error: 'bad request'}, 400);
    return jsonRes({successful: true, log_id: 'log_retry_ok'});
  }]]);
  const rejected = await adapter.execute(env, row, 'tool.execute', ambiguousArgs, {fetcher: rejectThenConfirm.fetcher, idempotencyKey: 'action-key-0004'});
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.errorCode, 'provider_rejected');
  assert.equal((await store.getIntegrationAction(env, 'tenant-a', 'composio', 'action-key-0004')).state, 'failed');
  const retried = await adapter.execute(env, row, 'tool.execute', ambiguousArgs, {fetcher: rejectThenConfirm.fetcher, idempotencyKey: 'action-key-0004'});
  assert.equal(retried.status, 'confirmed');
  assert.equal(retried.externalId, 'log_retry_ok');
  assert.equal(rejectThenConfirm.calls.length, 2);
  assert.equal((await store.getIntegrationAction(env, 'tenant-a', 'composio', 'action-key-0004')).state, 'confirmed');

  // Different tenant cannot reuse the same key or read the action ledger entry.
  assert.equal(await store.getIntegrationAction(env, 'tenant-b', 'composio', 'action-key-0001'), null);
});
