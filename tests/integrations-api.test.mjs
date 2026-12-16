// Integration API route tests: authorization, same-origin/CSRF, bounded bodies,
// tenant isolation, connection lifecycle and write idempotency. Synthetic data
// and mocked provider transport only; no live credentials or network calls.
import assert from 'node:assert/strict';
import test from 'node:test';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const api = await bundleModule('src/lib/integrations/api.ts');
const auth = await bundleModule('src/lib/auth.ts');
const registry = await bundleModule('src/lib/integrations/registry.ts');

const KEY = 'a'.repeat(64);
const SESSION = 'test-session-secret-at-least-32-chars!!';
const ORIGIN = 'https://portal.example.test';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: {'Content-Type': 'application/json'},
});

function database(extra = {}) {
  const {db, d1} = memoryDb();
  db.exec(`INSERT INTO tenants(slug,name,status) VALUES
    ('tenant-a','A','active'),('tenant-b','B','active'),('paused','Paused','suspended')`);
  db.exec(`INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
    ('admin-a','tenant-a','a@example.test','x','clinic_admin'),
    ('super-a','tenant-a','s@example.test','x','super_admin'),
    ('worker-a','tenant-a','w@example.test','x','employee')`);
  return {db, d1, env: {DB: d1, CONTACT_ENC_KEY: KEY, ...extra}};
}

function request(path, {method = 'GET', body, origin = ORIGIN, headers = {}, raw} = {}) {
  const h = {...headers};
  if (body !== undefined || raw !== undefined) h['Content-Type'] = h['Content-Type'] ?? 'application/json';
  if (origin !== null && method !== 'GET') h.Origin = origin;
  return new Request(ORIGIN + path, {
    method, headers: h,
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
}

async function expectJson(response, status) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  return response.json();
}

function assertNoLeak(payload, secrets) {
  const rendered = JSON.stringify(payload);
  for (const secret of secrets) assert.equal(rendered.includes(secret), false, 'secret leaked in API response');
}

function mock(routes) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({url: String(url), init});
    const route = routes.find(([pattern]) => pattern instanceof RegExp ? pattern.test(String(url)) : String(url).startsWith(pattern));
    if (!route) throw new Error('unexpected provider URL: ' + url);
    return typeof route[1] === 'function' ? route[1](String(url), init) : route[1];
  };
  return {fetcher, calls};
}

const providerInputs = {
  zoho_books: {
    config: {region: 'eu', org_id: '12345'},
    credentials: {client_id: 'zoho-client-id-123', client_secret: 'zoho-client-secret-1234', refresh_token: 'zoho-refresh-token-1234'},
    secrets: ['zoho-client-id-123', 'zoho-client-secret-1234', 'zoho-refresh-token-1234'],
  },
  google_drive: {
    config: {},
    credentials: {refresh_token: '1//drive-refresh-token-123456', client_id: 'google-client-id-123', client_secret: 'google-client-secret-123'},
    secrets: ['1//drive-refresh-token-123456', 'google-client-id-123', 'google-client-secret-123'],
  },
  google_sheets: {
    config: {},
    credentials: {refresh_token: '1//sheets-refresh-token-123456', client_id: 'google-client-id-123', client_secret: 'google-client-secret-123'},
    secrets: ['1//sheets-refresh-token-123456', 'google-client-id-123', 'google-client-secret-123'],
  },
  github: {
    config: {},
    credentials: {token: 'github_pat_12345678901234567890'},
    secrets: ['github_pat_12345678901234567890'],
  },
  instagram: {
    config: {},
    credentials: {access_token: 'IGQVJexample-token-1234567890'},
    secrets: ['IGQVJexample-token-1234567890'],
  },
  composio: {
    config: {connected_account_id: 'ca_123456', user_id: 'tenant-a-user'},
    secrets: [],
  },
};

test('only tenant admins and platform admins pass the integration route role gate', async () => {
  const {d1, env} = database({COMPOSIO_API_KEY: 'composio_platform_key_123456', COMPOSIO_ALLOWED_TOOLS: 'SEND_EMAIL'});
  const list = path => request(path);

  // A signed clinic_admin session resolves from the database and can read status.
  const cookie = await auth.createSessionResponse(
    {id: 'admin-a', email: 'a@example.test', role: 'clinic_admin', tenantSlug: 'tenant-a'},
    {SESSION_SECRET: SESSION},
  );
  const sessionRequest = new Request(ORIGIN + '/api/client/integrations', {headers: {Cookie: cookie.split(';')[0]}});
  const user = await auth.getSessionUser(sessionRequest, {SESSION_SECRET: SESSION, DB: d1});
  assert.equal(user?.role, 'clinic_admin');
  const listed = await expectJson(await api.integrationsApi(list('/api/client/integrations'), env, user.tenantSlug, user.role), 200);
  assert.equal(listed.integrations.length, 15);
  assert.deepEqual(listed.integrations.map(row => row.provider).sort(), registry.INTEGRATION_PROVIDERS.map(p => p.id).sort());
  assertNoLeak(listed, [KEY]);

  // Employees and unknown roles are forbidden even if the route is called directly.
  assert.equal((await api.integrationsApi(list('/api/client/integrations'), env, 'tenant-a', 'employee')).status, 403);
  assert.equal((await api.integrationsApi(list('/api/client/integrations'), env, 'tenant-a', 'unknown')).status, 403);

  // Unknown provider and unrelated paths.
  assert.equal((await api.integrationsApi(list('/api/client/integrations/unknown'), env, 'tenant-a', 'clinic_admin')).status, 404);
  assert.equal(await api.integrationsApi(list('/api/client/operations'), env, 'tenant-a', 'clinic_admin'), null);
  const one = await expectJson(await api.integrationsApi(list('/api/client/integrations/github'), env, 'tenant-a', 'clinic_admin'), 200);
  assert.equal(one.integration.provider, 'github');

  // Platform admin route is super_admin only and maps to a tenant-scoped call.
  const adminList = request('/api/admin/tenants/tenant-a/integrations');
  assert.equal((await api.integrationsAdminApi(adminList, env, 'clinic_admin')).status, 403);
  const adminOk = await expectJson(await api.integrationsAdminApi(adminList, env, 'super_admin'), 200);
  assert.equal(adminOk.integrations.length, 15);
  assert.equal((await api.integrationsAdminApi(request('/api/admin/tenants/missing/integrations'), env, 'super_admin')).status, 404);
  assert.equal(await api.integrationsAdminApi(request('/api/admin/tenants/tenant-a/other'), env, 'super_admin'), null);
});

test('existing provider mutations are rejected as managed elsewhere; CSRF and body limits apply', async () => {
  const {d1, env} = database();
  const call = async (r, role = 'clinic_admin') => api.integrationsApi(r, env, 'tenant-a', role);

  for (const provider of ['zoho_crm', 'zoho_desk', 'zoho_bookings', 'zoho_billing', 'zoho_mail',
    'telegram', 'whatsapp', 'facebook', 'messenger']) {
    const put = await call(request(`/api/client/integrations/${provider}`, {method: 'PUT', body: {config: {}}}));
    assert.equal(put.status, 409, provider + ' PUT');
    assert.equal((await put.json()).error, 'provider_managed_elsewhere');
    const del = await call(request(`/api/client/integrations/${provider}`, {method: 'DELETE'}));
    assert.equal(del.status, 409, provider + ' DELETE');
    const verify = await call(request(`/api/client/integrations/${provider}/verify`, {method: 'POST'}));
    assert.equal(verify.status, 409, provider + ' verify');
    const execute = await call(request(`/api/client/integrations/${provider}/execute`, {
      method: 'POST', body: {operation: 'mail.send', parameters: {}},
    }));
    assert.equal(execute.status, 409, provider + ' execute');
  }
  assert.equal((await d1.prepare('SELECT COUNT(*) AS n FROM integration_connections').first()).n, 0);

  // Missing or foreign Origin is rejected on every cookie-state-changing verb.
  for (const [method, path, input] of [
    ['PUT', '/api/client/integrations/github', {body: {config: {}}}],
    ['DELETE', '/api/client/integrations/github', {}],
    ['POST', '/api/client/integrations/github/verify', {}],
    ['POST', '/api/client/integrations/github/execute', {body: {operation: 'user.get', parameters: {}}}],
  ]) {
    for (const origin of [null, 'https://evil.example.test']) {
      const response = await call(request(path, {method, origin, ...input}));
      assert.equal(response.status, 403, `${method} ${path} origin=${origin}`);
    }
  }
  // GET status does not need an Origin header.
  assert.equal((await call(request('/api/client/integrations', {origin: null}))).status, 200);

  // Bounded body: streamed JSON beyond the route limit is rejected before parsing.
  const huge = await call(request('/api/client/integrations/github', {
    method: 'PUT', body: {config: {}, account_label: 'x'.repeat(40 * 1024)},
  }));
  assert.equal(huge.status, 413);
  const hugeExecute = await call(request('/api/client/integrations/github/execute', {
    method: 'POST', body: {operation: 'user.get', parameters: {blob: 'x'.repeat(40 * 1024)}},
  }));
  assert.equal(hugeExecute.status, 413);
  const badJson = await call(request('/api/client/integrations/github', {method: 'PUT', raw: '{oops'}));
  assert.equal(badJson.status, 400);
  const wrongType = await call(request('/api/client/integrations/github', {
    method: 'PUT', raw: 'config=x', headers: {'Content-Type': 'text/plain'},
  }));
  assert.equal(wrongType.status, 415);
  // Unknown body fields (including client-supplied scopes) are rejected.
  const scopes = await call(request('/api/client/integrations/github', {
    method: 'PUT', body: {config: {}, credentials: {token: 'github_pat_12345678901234567890'}, scopes: ['admin']},
  }));
  assert.equal(scopes.status, 400);
});

test('all newly manageable providers save encrypted connections without leaking credentials', async () => {
  const {d1, env} = database({
    COMPOSIO_API_KEY: 'composio_platform_key_123456',
    COMPOSIO_ALLOWED_TOOLS: 'SEND_EMAIL',
    GOOGLE_OAUTH_CLIENT_ID: 'google-client-id-123',
    GOOGLE_OAUTH_CLIENT_SECRET: 'google-client-secret-123',
  });
  const call = r => api.integrationsApi(r, env, 'tenant-a', 'clinic_admin');
  const allSecrets = [];

  for (const [provider, input] of Object.entries(providerInputs)) {
    allSecrets.push(...input.secrets);
    const response = await call(request(`/api/client/integrations/${provider}`, {
      method: 'PUT',
      body: {
        config: input.config,
        ...(input.credentials ? {credentials: input.credentials} : {}),
        account_label: `${provider} test`,
      },
    }));
    const saved = await expectJson(response, 200);
    assert.equal(saved.ok, true);
    assert.equal(saved.integration.provider, provider);
    assert.equal(saved.integration.configured, true);
    assert.equal(saved.integration.verified, false);
    assert.equal(saved.integration.account_label, `${provider} test`);
    assert.deepEqual([...saved.integration.scopes].sort(), [...registry.getIntegrationProvider(provider).scopes].sort());
    assertNoLeak(saved, allSecrets);

    const row = await d1.prepare('SELECT secret_enc,state,scopes_json FROM integration_connections WHERE tenant_slug=? AND provider=?')
      .bind('tenant-a', provider).first();
    assert.ok(row.secret_enc && row.secret_enc.length > 20, provider + ' secret encrypted');
    assert.equal(row.state, 'configured');
    for (const secret of input.secrets) assert.equal(row.secret_enc.includes(secret), false, provider + ' ciphertext contains plaintext');
    assert.deepEqual(JSON.parse(row.scopes_json).sort(), [...registry.getIntegrationProvider(provider).scopes].sort());
  }
  assert.equal((await d1.prepare('SELECT COUNT(*) AS n FROM integration_connections').first()).n, 6);

  // Secret values are never returned by list or detail reads.
  const list = await expectJson(await call(request('/api/client/integrations')), 200);
  assertNoLeak(list, allSecrets);
  const detail = await expectJson(await call(request('/api/client/integrations/github')), 200);
  assertNoLeak(detail, allSecrets);
  const raw = await d1.prepare('SELECT secret_enc FROM integration_connections').all();
  assertNoLeak(raw.results, allSecrets);

  // Invalid credential input returns a safe code without echoing the value.
  const bad = await call(request('/api/client/integrations/github', {
    method: 'PUT', body: {config: {}, credentials: {token: 'bad token with spaces'}},
  }));
  const badPayload = await expectJson(bad, 400);
  assert.equal(badPayload.error, 'invalid_credentials');
  assertNoLeak(badPayload, ['bad token with spaces']);

  // Disconnect removes the local secret and marks the integration unavailable.
  const disconnected = await expectJson(await call(request('/api/client/integrations/instagram', {method: 'DELETE'})), 200);
  assert.equal(disconnected.ok, true);
  assert.equal(disconnected.integration.configured, false);
  const gone = await d1.prepare("SELECT state,secret_enc,account_id FROM integration_connections WHERE tenant_slug='tenant-a' AND provider='instagram'").first();
  assert.equal(gone.state, 'disabled');
  assert.equal(gone.secret_enc, null);
  assert.equal(gone.account_id, null);
  assert.equal((await call(request('/api/client/integrations/instagram', {method: 'DELETE'}))).status, 404);

  // A tenant still needs an active tenant row.
  const paused = await api.integrationsApi(request('/api/client/integrations/github', {
    method: 'PUT', body: {config: {}, credentials: {token: 'github_pat_12345678901234567890'}},
  }), env, 'paused', 'clinic_admin');
  assert.equal(paused.status, 403);
  assert.equal((await paused.json()).error, 'tenant_unavailable');
});

test('GitHub flow requires verification, executes scoped reads, and hides tokens', async () => {
  const {env} = database();
  const call = (r, fetcher) => api.integrationsApi(r, env, 'tenant-a', 'clinic_admin', fetcher);
  const TOKEN = 'github_pat_12345678901234567890';

  const saved = await expectJson(await call(request('/api/client/integrations/github', {
    method: 'PUT', body: {config: {}, credentials: {token: TOKEN}},
  })), 200);
  assert.equal(saved.integration.configured, true);

  const {fetcher, calls} = mock([
    ['https://api.github.com/user', () => jsonRes({id: 9001, login: 'mizan-test', name: 'Mizan Test', secret: 'hide'})],
    ['https://api.github.com/repos/mizan/test', () => jsonRes({
      id: 55, full_name: 'mizan/test', private: true, archived: false, default_branch: 'main',
      html_url: 'https://github.com/mizan/test', description: 'Test repo', extra_secret: 'hide',
    })],
  ]);

  // Execute before verification fails closed without calling the provider.
  const early = await expectJson(await call(request('/api/client/integrations/github/execute', {
    method: 'POST', body: {operation: 'user.get', parameters: {}},
  }), fetcher), 409);
  assert.equal(early.error, 'connection_not_verified');
  assert.equal(calls.length, 0);

  const verified = await expectJson(await call(request('/api/client/integrations/github/verify', {method: 'POST'}), fetcher), 200);
  assert.equal(verified.ok, true);
  assert.equal(verified.integration.verified, true);
  assert.equal(verified.integration.state, 'configured');
  assert.equal(verified.integration.account_label, 'mizan-test');
  assert.ok(verified.integration.verified_at > 0);
  assert.equal(calls[0].init.headers.get('Authorization'), 'Bearer ' + TOKEN);
  assert.equal(String(calls[0].url).includes(TOKEN), false);
  assertNoLeak(verified, [TOKEN, 'hide']);

  const account = await expectJson(await call(request('/api/client/integrations/github/execute', {
    method: 'POST', body: {operation: 'user.get', parameters: {}},
  }), fetcher), 200);
  assert.equal(account.ok, true);
  assert.equal(account.status, 'confirmed');
  assert.equal(account.data.account.login, 'mizan-test');
  assert.equal(account.receipt.confirmed, true);
  assert.equal(account.receipt.provider, 'github');
  assert.equal('secret' in account.data.account, false);
  assertNoLeak(account, [TOKEN, 'hide']);

  const repo = await expectJson(await call(request('/api/client/integrations/github/execute', {
    method: 'POST', body: {operation: 'repo.get', parameters: {owner: 'mizan', repo: 'test'}},
  }), fetcher), 200);
  assert.equal(repo.data.repository.full_name, 'mizan/test');
  assert.equal('extra_secret' in repo.data.repository, false);

  // Unknown operation, invalid parameters and insufficient scope fail safely.
  const unknown = await expectJson(await call(request('/api/client/integrations/github/execute', {
    method: 'POST', body: {operation: 'repo.delete', parameters: {}},
  }), fetcher), 400);
  assert.equal(unknown.error, 'unsupported_operation');
  const invalid = await expectJson(await call(request('/api/client/integrations/github/execute', {
    method: 'POST', body: {operation: 'repo.get', parameters: {owner: '../x', repo: 'test'}},
  }), fetcher), 400);
  assert.equal(invalid.error, 'invalid_parameters');
  const local = database();
  const localEnv = local.env;
  await api.integrationsApi(request('/api/client/integrations/github', {
    method: 'PUT', body: {config: {}, credentials: {token: TOKEN}},
  }), localEnv, 'tenant-a', 'clinic_admin', fetcher);
  await api.integrationsApi(request('/api/client/integrations/github/verify', {method: 'POST'}), localEnv, 'tenant-a', 'clinic_admin', fetcher);
  await local.d1.prepare("UPDATE integration_connections SET scopes_json=? WHERE tenant_slug='tenant-a' AND provider='github'")
    .bind(JSON.stringify(['account:read'])).run();
  const localBefore = calls.length;
  const blocked = await api.integrationsApi(request('/api/client/integrations/github/execute', {
    method: 'POST', body: {operation: 'repo.get', parameters: {owner: 'mizan', repo: 'test'}},
  }), localEnv, 'tenant-a', 'clinic_admin', fetcher);
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error, 'insufficient_scope');
  assert.equal(calls.length, localBefore);
});

test('Google Drive OAuth connection uses configured app credentials and caches tokens encrypted', async () => {
  const {env} = database({
    GOOGLE_OAUTH_CLIENT_ID: 'google-client-id-123',
    GOOGLE_OAUTH_CLIENT_SECRET: 'google-client-secret-123',
  });
  const REFRESH = '1//drive-refresh-token-123456';
  const ACCESS = 'google-access-token-1234567890';
  const call = (r, fetcher) => api.integrationsApi(r, env, 'tenant-a', 'clinic_admin', fetcher);
  const {fetcher, calls} = mock([
    ['https://oauth2.googleapis.com/token', () => jsonRes({
      access_token: ACCESS, expires_in: 3600, token_type: 'Bearer', scope: DRIVE_SCOPE,
    })],
    [/^https:\/\/www\.googleapis\.com\/drive\/v3\/about\?/, () => jsonRes({
      user: {displayName: 'Drive User', emailAddress: 'drive@example.test', permissionId: 'perm-1'},
      storageQuota: {limit: '1000', usage: '10'},
    })],
    [/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\?/, () => jsonRes({
      files: [{id: 'file-1', name: 'Doc', mimeType: 'application/pdf', modifiedTime: '2026-01-01T00:00:00Z', size: '12', secret: 'hide'}],
    })],
  ]);
  const saved = await expectJson(await call(request('/api/client/integrations/google_drive', {
    method: 'PUT', body: {config: {}, credentials: {refresh_token: REFRESH}},
  }), fetcher), 200);
  assert.equal(saved.integration.configured, true);

  const verified = await expectJson(await call(request('/api/client/integrations/google_drive/verify', {method: 'POST'}), fetcher), 200);
  assert.equal(verified.integration.verified, true);
  assert.equal(verified.integration.account_label, 'drive@example.test');
  assertNoLeak(verified, [REFRESH, ACCESS, 'google-client-secret-123']);
  assert.equal(String(calls[0].url).includes(REFRESH), false);
  const tokenBody = new URLSearchParams(String(calls[0].init.body));
  assert.equal(tokenBody.get('refresh_token'), REFRESH);
  assert.equal(tokenBody.get('client_id'), 'google-client-id-123');
  assert.equal(tokenBody.get('client_secret'), 'google-client-secret-123');

  const listed = await expectJson(await call(request('/api/client/integrations/google_drive/execute', {
    method: 'POST', body: {operation: 'files.list', parameters: {pageSize: 5}},
  }), fetcher), 200);
  assert.equal(listed.ok, true);
  assert.equal(listed.data.files[0].id, 'file-1');
  assert.equal('secret' in listed.data.files[0], false);
  assertNoLeak(listed, [REFRESH, ACCESS, 'google-client-secret-123', 'hide']);
  assert.equal(calls.filter(c => c.url.startsWith('https://oauth2.googleapis.com/token')).length, 1, 'access token cached');
  const row = await env.DB.prepare("SELECT secret_enc FROM integration_connections WHERE tenant_slug='tenant-a' AND provider='google_drive'").first();
  assert.equal(row.secret_enc.includes(ACCESS), false);
  assert.equal(row.secret_enc.includes(REFRESH), false);
});

test('Composio write execution requires an idempotency key and replays receipts', async () => {
  const {env} = database({
    COMPOSIO_API_KEY: 'composio_platform_key_123456',
    COMPOSIO_ALLOWED_TOOLS: 'SEND_EMAIL,LIST_EVENTS',
  });
  const call = (r, fetcher) => api.integrationsApi(r, env, 'tenant-a', 'clinic_admin', fetcher);
  const saved = await expectJson(await call(request('/api/client/integrations/composio', {
    method: 'PUT', body: {config: {connected_account_id: 'ca_123456'}},
  })), 200);
  assert.equal(saved.integration.configured, true);

  const {fetcher, calls} = mock([
    ['https://backend.composio.dev/api/v3/connected_accounts/ca_123456', () => jsonRes({
      id: 'ca_123456', status: 'ACTIVE', toolkit: {slug: 'gmail'}, data: {access_token: 'COMPOSIO_SECRET_AUTH_DATA'},
    })],
    ['https://backend.composio.dev/api/v3/tools/execute/SEND_EMAIL', () => jsonRes({
      successful: true, log_id: 'log_confirmed_1', data: {provider_secret: 'HIDE_ME'},
    })],
  ]);
  const verified = await expectJson(await call(request('/api/client/integrations/composio/verify', {method: 'POST'}), fetcher), 200);
  assert.equal(verified.integration.verified, true);
  assert.equal(verified.integration.account_label, 'Composio gmail');
  assertNoLeak(verified, ['composio_platform_key_123456', 'COMPOSIO_SECRET_AUTH_DATA']);

  const body = {
    operation: 'tool.execute',
    parameters: {tool_slug: 'SEND_EMAIL', arguments: {to: 'test@example.test', subject: 'Hello'}},
  };
  const missingKey = await expectJson(await call(request('/api/client/integrations/composio/execute', {method: 'POST', body}), fetcher), 400);
  assert.equal(missingKey.error, 'idempotency_key_required');
  assert.equal(calls.length, 1);

  const invalidKey = await expectJson(await call(request('/api/client/integrations/composio/execute', {
    method: 'POST', body, headers: {'Idempotency-Key': 'short'},
  }), fetcher), 400);
  assert.equal(invalidKey.error, 'invalid_idempotency_key');

  const first = await expectJson(await call(request('/api/client/integrations/composio/execute', {
    method: 'POST', body, headers: {'Idempotency-Key': 'action-key-0001'},
  }), fetcher), 200);
  assert.equal(first.ok, true);
  assert.equal(first.status, 'confirmed');
  assert.equal(first.receipt.external_id, 'log_confirmed_1');
  assert.equal(first.receipt.confirmed, true);
  assertNoLeak(first, ['composio_platform_key_123456', 'HIDE_ME']);
  assert.equal(calls.length, 2);
  const sent = calls[1];
  assert.equal(sent.init.headers.get('x-api-key'), 'composio_platform_key_123456');
  assert.equal(sent.init.redirect, 'manual');
  assert.equal(JSON.parse(String(sent.init.body)).connected_account_id, 'ca_123456');

  const replay = await expectJson(await call(request('/api/client/integrations/composio/execute', {
    method: 'POST', body, headers: {'Idempotency-Key': 'action-key-0001'},
  }), fetcher), 200);
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.receipt.external_id, 'log_confirmed_1');
  assert.equal(calls.length, 2, 'replay did not contact provider');

  const conflict = await expectJson(await call(request('/api/client/integrations/composio/execute', {
    method: 'POST',
    body: {operation: 'tool.execute', parameters: {tool_slug: 'SEND_EMAIL', arguments: {to: 'other@example.test'}}},
    headers: {'Idempotency-Key': 'action-key-0001'},
  }), fetcher), 409);
  assert.equal(conflict.error, 'idempotency_conflict');

  const blocked = await expectJson(await call(request('/api/client/integrations/composio/execute', {
    method: 'POST',
    body: {operation: 'tool.execute', parameters: {tool_slug: 'DELETE_ALL', arguments: {}}},
    headers: {'Idempotency-Key': 'action-key-0002'},
  }), fetcher), 403);
  assert.equal(blocked.error, 'tool_not_allowlisted');
  assert.equal(calls.length, 2);

  const network = mock([
    ['https://backend.composio.dev/api/v3/tools/execute/LIST_EVENTS', async () => { throw new Error('socket reset'); }],
  ]);
  const uncertainBody = {
    operation: 'tool.execute',
    parameters: {tool_slug: 'LIST_EVENTS', arguments: {calendar: 'primary'}},
  };
  const uncertain = await expectJson(await call(request('/api/client/integrations/composio/execute', {
    method: 'POST', body: uncertainBody, headers: {'Idempotency-Key': 'action-key-0003'},
  }), network.fetcher), 502);
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.error.retryable, false);
  const again = await expectJson(await call(request('/api/client/integrations/composio/execute', {
    method: 'POST', body: uncertainBody, headers: {'Idempotency-Key': 'action-key-0003'},
  }), network.fetcher), 502);
  assert.equal(again.replayed, true);
  assert.equal(network.calls.length, 1, 'ambiguous write is never auto-resent');
});

test('cross-tenant connection access is denied and provider accounts stay single-tenant', async () => {
  const {env} = database();
  const REFRESH = '1//shared-refresh-token-123456';
  const fetchCalls = [];
  const fetcher = async (url) => {
    fetchCalls.push(String(url));
    throw new Error('unexpected call ' + url);
  };
  const saveA = await api.integrationsApi(request('/api/client/integrations/google_drive', {
    method: 'PUT', body: {config: {}, credentials: {refresh_token: REFRESH}},
  }), env, 'tenant-a', 'clinic_admin', fetcher);
  assert.equal(saveA.status, 200);

  // Tenant B cannot attach the same provider account.
  const saveB = await api.integrationsApi(request('/api/client/integrations/google_drive', {
    method: 'PUT', body: {config: {}, credentials: {refresh_token: REFRESH}},
  }), env, 'tenant-b', 'clinic_admin', fetcher);
  assert.equal(saveB.status, 409);
  const conflict = await saveB.json();
  assert.equal(conflict.error, 'provider_account_already_connected');
  assertNoLeak(conflict, [REFRESH]);

  // Tenant B sees no connection and cannot verify, execute or disconnect tenant A's.
  const listB = await expectJson(await api.integrationsApi(request('/api/client/integrations'), env, 'tenant-b', 'clinic_admin'), 200);
  assert.equal(listB.integrations.find(row => row.provider === 'google_drive').configured, false);
  const detailB = await expectJson(await api.integrationsApi(request('/api/client/integrations/google_drive'), env, 'tenant-b', 'clinic_admin'), 200);
  assert.equal(detailB.integration.configured, false);
  assert.equal((await api.integrationsApi(request('/api/client/integrations/google_drive/verify', {method: 'POST'}), env, 'tenant-b', 'clinic_admin', fetcher)).status, 404);
  assert.equal((await api.integrationsApi(request('/api/client/integrations/google_drive/execute', {
    method: 'POST', body: {operation: 'about.get', parameters: {}},
  }), env, 'tenant-b', 'clinic_admin', fetcher)).status, 404);
  assert.equal((await api.integrationsApi(request('/api/client/integrations/google_drive', {method: 'DELETE'}), env, 'tenant-b', 'clinic_admin', fetcher)).status, 404);
  assert.equal(fetchCalls.length, 0);

  // Tenant A's connection is untouched and still visible only to tenant A.
  const listA = await expectJson(await api.integrationsApi(request('/api/client/integrations'), env, 'tenant-a', 'clinic_admin'), 200);
  assert.equal(listA.integrations.find(row => row.provider === 'google_drive').configured, true);
  const adminA = await expectJson(await api.integrationsAdminApi(
    request('/api/admin/tenants/tenant-a/integrations/google_drive'), env, 'super_admin', fetcher,
  ), 200);
  assert.equal(adminA.integration.configured, true);
  const adminB = await expectJson(await api.integrationsAdminApi(
    request('/api/admin/tenants/tenant-b/integrations/google_drive'), env, 'super_admin', fetcher,
  ), 200);
  assert.equal(adminB.integration.configured, false);
  assertNoLeak({listA, adminA}, [REFRESH]);

  // Platform admin writes forward the JSON body through the tenant-scoped route
  // with the same Origin guard and only affect the selected tenant.
  const ADMIN_TOKEN = 'github_pat_99887766554433221100';
  const adminCsrf = await api.integrationsAdminApi(request('/api/admin/tenants/tenant-b/integrations/github', {
    method: 'PUT', body: {config: {}, credentials: {token: ADMIN_TOKEN}}, origin: null,
  }), env, 'super_admin', fetcher);
  assert.equal(adminCsrf.status, 403);
  const adminSave = await api.integrationsAdminApi(request('/api/admin/tenants/tenant-b/integrations/github', {
    method: 'PUT', body: {config: {}, credentials: {token: ADMIN_TOKEN}},
  }), env, 'super_admin', fetcher);
  const savedB = await expectJson(adminSave, 200);
  assert.equal(savedB.ok, true);
  assert.equal(savedB.integration.configured, true);
  assertNoLeak(savedB, [ADMIN_TOKEN]);
  const tenantAState = await expectJson(await api.integrationsApi(
    request('/api/client/integrations/github'), env, 'tenant-a', 'clinic_admin', fetcher,
  ), 200);
  assert.equal(tenantAState.integration.configured, false);
});
