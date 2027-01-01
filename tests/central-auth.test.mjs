// Focused verification for central Mizan authentication (AI Hub -> Voice).
// Runs the real modules against in-memory SQLite and a stub Hub: no network.
// Run: node --import ./tests/ts-register.mjs --test tests/central-auth.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter, SESSION_SECRET } from './reliability-helpers.mjs';
import {
  centralAuthStart, centralAuthCallback, resolveHubTenant, voiceRole,
} from '../src/lib/central-auth.ts';
import { getSessionUser } from '../src/lib/auth.ts';

const HUB = 'https://hub.example.test';
const env = (db, extra = {}) => ({
  DB: db, SESSION_SECRET, CENTRAL_AUTH_ENABLED: 'true', MIZAN_HUB_ORIGIN: HUB,
  MIZAN_HUB_CLIENT_ID: 'voice-client', MIZAN_HUB_CLIENT_SECRET: 'hub-client-secret-value', ...extra,
});

function seed() {
  const raw = openDatabase();
  const db = d1Adapter(raw);
  raw.exec(`INSERT INTO tenants(id, slug, name, status) VALUES
    ('t-a','tenant-a','منشأة ألف','active'),
    ('t-b','tenant-b','منشأة باء','active');`);
  raw.prepare(`INSERT INTO portal_users(id, tenant_slug, email, password_hash, role) VALUES (?,?,?,?,?)`)
    .run('u-a', 'tenant-a', 'owner@example.test', 'hash', 'tenant_admin');
  return { raw, db };
}

function identity(overrides = {}) {
  return {
    token_type: 'Bearer',
    account: { id: 'hub-acc-1', email: 'owner@example.test', name: 'Owner' },
    tenant: { id: 'hub-tenant-1', name: 'منشأة ألف', role: 'owner' },
    memberships: [{ tenant_id: 'hub-tenant-1', name: 'منشأة ألف', role: 'owner' }],
    product: { id: 'voice', access: 'active' },
    revision: 'rev-1',
    authorized: true,
    ...overrides,
  };
}

/** Runs start, then returns the callback request a browser would make. */
async function startAndCallback(environment, { code = 'hub-code-1', hubError = null } = {}) {
  const start = await centralAuthStart(environment, new Request('https://voice.example.test/auth/central/start?next=/client'));
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get('location'));
  assert.equal(location.origin + location.pathname, HUB + '/auth/google/start');
  const stateCookie = start.headers.get('set-cookie').split(';')[0];
  const state = location.searchParams.get('state');
  const callbackUrl = new URL('https://voice.example.test/auth/central/callback');
  if (hubError) callbackUrl.searchParams.set('error', hubError);
  else callbackUrl.searchParams.set('code', code);
  callbackUrl.searchParams.set('state', state);
  return {
    location,
    request: new Request(callbackUrl, { headers: { cookie: stateCookie } }),
  };
}

const hubStub = (payload) => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return Response.json(payload);
  };
  return { calls, fetcher };
};

test('start redirects to AI Hub with PKCE and a signed state cookie', async () => {
  const { db } = seed();
  const start = await centralAuthStart(env(db), new Request('https://voice.example.test/auth/central/start'));
  const location = new URL(start.headers.get('location'));
  assert.equal(location.searchParams.get('client_id'), 'voice-client');
  assert.equal(location.searchParams.get('redirect_uri'), 'https://voice.example.test/auth/central/callback');
  assert.match(location.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  const cookie = start.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
});

test('start refuses when central auth is not configured', async () => {
  const { db } = seed();
  const response = await centralAuthStart(env(db, { CENTRAL_AUTH_ENABLED: 'false' }), new Request('https://voice.example.test/auth/central/start'));
  assert.equal(response.status, 503);
});

test('a valid callback redeems the code server-to-server and opens a Voice session', async () => {
  const { raw, db } = seed();
  raw.exec(`INSERT INTO hub_tenant_links(hub_tenant_id, tenant_slug) VALUES ('hub-tenant-1','tenant-a');
            INSERT INTO hub_account_links(hub_account_id, user_id) VALUES ('hub-acc-1','u-a');`);
  const { request, location } = await startAndCallback(env(db));
  const { calls, fetcher } = hubStub(identity());
  const response = await centralAuthCallback(env(db), request, fetcher);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/client');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, HUB + '/v1/auth/token');
  assert.equal(calls[0].body.client_id, 'voice-client');
  assert.equal(calls[0].body.client_secret, 'hub-client-secret-value');
  assert.equal(calls[0].body.code, 'hub-code-1');
  assert.match(calls[0].body.code_verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(calls[0].body.redirect_uri, 'https://voice.example.test/auth/central/callback');
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some((cookie) => cookie.includes('__Host-mizan_session=')));
  assert.ok(cookies.some((cookie) => /__Host-mizan_central_state=;.*Max-Age=0/.test(cookie)));
  const sessionRequest = new Request('https://voice.example.test/api/client/auth/me', {
    headers: { cookie: cookies.find((cookie) => cookie.includes('__Host-mizan_session=')).split(';')[0] },
  });
  const user = await getSessionUser(sessionRequest, { SESSION_SECRET, DB: db });
  assert.equal(user?.tenantSlug, 'tenant-a');
  assert.equal(user?.id, 'u-a');
  assert.equal(location.searchParams.get('state') !== null, true);
});

test('a PKCE-only Hub client sends no client_secret', async () => {
  const { raw, db } = seed();
  raw.exec(`INSERT INTO hub_tenant_links(hub_tenant_id, tenant_slug) VALUES ('hub-tenant-1','tenant-a');
            INSERT INTO hub_account_links(hub_account_id, user_id) VALUES ('hub-acc-1','u-a');`);
  const publicClient = env(db, { MIZAN_HUB_CLIENT_SECRET: '' });
  const { request } = await startAndCallback(publicClient);
  const { calls, fetcher } = hubStub(identity());
  const response = await centralAuthCallback(publicClient, request, fetcher);
  assert.equal(response.status, 302);
  assert.equal('client_secret' in calls[0].body, false);
});

test('a mismatched state is refused before any Hub call', async () => {
  const { db } = seed();
  const { request } = await startAndCallback(env(db));
  const forged = new Request(request.url.replace(/state=[^&]+/, 'state=forged'), { headers: request.headers });
  const { calls, fetcher } = hubStub(identity());
  const response = await centralAuthCallback(env(db), forged, fetcher);
  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);
});

test('an expired state is refused', async () => {
  const { db } = seed();
  const { request } = await startAndCallback(env(db));
  const { calls, fetcher } = hubStub(identity());
  const later = () => Date.now() + 11 * 60 * 1000;
  const response = await centralAuthCallback(env(db), request, fetcher, later);
  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);
});

test('a replayed code (Hub refuses the second redemption) fails closed', async () => {
  const { raw, db } = seed();
  raw.exec(`INSERT INTO hub_tenant_links(hub_tenant_id, tenant_slug) VALUES ('hub-tenant-1','tenant-a');
            INSERT INTO hub_account_links(hub_account_id, user_id) VALUES ('hub-acc-1','u-a');`);
  const { request } = await startAndCallback(env(db));
  const replay = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  const response = await centralAuthCallback(env(db), request, replay);
  assert.equal(response.status, 401);
});

test('a callback without a Voice entitlement is refused', async () => {
  const { raw, db } = seed();
  raw.exec(`INSERT INTO hub_tenant_links(hub_tenant_id, tenant_slug) VALUES ('hub-tenant-1','tenant-a');`);
  const { request } = await startAndCallback(env(db));
  const { fetcher } = hubStub(identity({ product: { id: 'voice', access: 'none' }, authorized: false }));
  const response = await centralAuthCallback(env(db), request, fetcher);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'voice_access_required');
});

test('an unlinked Hub tenant is refused, not inferred', async () => {
  const { db } = seed();
  const { request } = await startAndCallback(env(db));
  const { fetcher } = hubStub(identity());
  const response = await centralAuthCallback(env(db), request, fetcher);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'tenant_not_linked');
});

test('a suspended Voice tenant is refused', async () => {
  const { raw, db } = seed();
  raw.exec(`UPDATE tenants SET status='suspended' WHERE slug='tenant-a';
            INSERT INTO hub_tenant_links(hub_tenant_id, tenant_slug) VALUES ('hub-tenant-1','tenant-a');
            INSERT INTO hub_account_links(hub_account_id, user_id) VALUES ('hub-acc-1','u-a');`);
  const { request } = await startAndCallback(env(db));
  const { fetcher } = hubStub(identity());
  const response = await centralAuthCallback(env(db), request, fetcher);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'tenant_inactive');
});

test('an existing Voice tenant requires an explicit account link', async () => {
  const { raw, db } = seed();
  raw.exec(`INSERT INTO hub_tenant_links(hub_tenant_id, tenant_slug) VALUES ('hub-tenant-1','tenant-a')`);
  const { request } = await startAndCallback(env(db));
  const { fetcher } = hubStub(identity());
  const response = await centralAuthCallback(env(db), request, fetcher);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'account_link_required');
});

test('the first Hub account bootstraps an empty tenant as its admin', async () => {
  const { raw, db } = seed();
  raw.exec(`DELETE FROM portal_users;
            INSERT INTO hub_tenant_links(hub_tenant_id, tenant_slug) VALUES ('hub-tenant-2','tenant-b')`);
  const { request } = await startAndCallback(env(db));
  const { fetcher } = hubStub(identity({ tenant: { id: 'hub-tenant-2', name: 'منشأة باء', role: 'owner' } }));
  const response = await centralAuthCallback(env(db), request, fetcher);
  assert.equal(response.status, 302);
  const user = raw.prepare(`SELECT role, tenant_slug FROM portal_users WHERE tenant_slug='tenant-b'`).get();
  assert.equal(user.role, 'tenant_admin');
  const link = raw.prepare(`SELECT hub_account_id FROM hub_account_links l JOIN portal_users u ON u.id=l.user_id WHERE u.tenant_slug='tenant-b'`).get();
  assert.equal(link.hub_account_id, 'hub-acc-1');
});

test('a linked account cannot silently move to another tenant', async () => {
  const { raw, db } = seed();
  raw.exec(`INSERT INTO hub_tenant_links(hub_tenant_id, tenant_slug) VALUES ('hub-tenant-1','tenant-a'),('hub-tenant-2','tenant-b');
            INSERT INTO hub_account_links(hub_account_id, user_id) VALUES ('hub-acc-1','u-a');`);
  const { request } = await startAndCallback(env(db));
  const { fetcher } = hubStub(identity({ tenant: { id: 'hub-tenant-2', name: 'منشأة باء', role: 'owner' } }));
  const response = await centralAuthCallback(env(db), request, fetcher);
  assert.equal(response.status, 403);
});

test('the environment map resolves tenants when no link row exists', async () => {
  const { raw, db } = seed();
  raw.exec(`INSERT INTO hub_account_links(hub_account_id, user_id) VALUES ('hub-acc-1','u-a')`);
  const mapped = env(db, { MIZAN_HUB_TENANT_MAP: JSON.stringify({ 'hub-tenant-1': 'tenant-a' }) });
  const { request } = await startAndCallback(mapped);
  const { fetcher } = hubStub(identity());
  const response = await centralAuthCallback(mapped, request, fetcher);
  assert.equal(response.status, 302);
});

test('tenant ids are validated, never guessed', async () => {
  const { db } = seed();
  assert.equal(await resolveHubTenant(env(db), 'unknown'), null);
  assert.equal(await resolveHubTenant(env(db), ''), null);
  assert.equal(await resolveHubTenant(env(db), '../etc'), null);
  const bad = env(db, { MIZAN_HUB_TENANT_MAP: JSON.stringify({ x: '../etc' }) });
  assert.equal(await resolveHubTenant(bad, 'x'), null);
});

test('Hub roles map to Voice roles with least privilege', () => {
  assert.equal(voiceRole('owner'), 'tenant_admin');
  assert.equal(voiceRole('billing_admin'), 'tenant_admin');
  assert.equal(voiceRole('operator'), 'employee');
  assert.equal(voiceRole('reviewer'), 'employee');
  assert.equal(voiceRole('observer'), 'employee');
  assert.equal(voiceRole('something-new'), 'employee');
});

test('error responses never echo the secret, the code or the Hub body', async () => {
  const { db } = seed();
  const { request } = await startAndCallback(env(db));
  const failing = async () => new Response(JSON.stringify({ detail: 'invalid code hub-code-1' }), { status: 400 });
  const response = await centralAuthCallback(env(db), request, failing);
  const body = await response.text();
  assert.ok(!body.includes('hub-code-1'));
  assert.ok(!body.includes('hub-client-secret-value'));
  assert.ok(!body.includes('invalid code'));
});
