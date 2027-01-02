// S3 OAuth 2.1 resource-server hardening tests for the private MCP surface.
// Keys are generated in-test only (WebCrypto EC P-256); no secrets or PII.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpApi } from '../src/mcp/mizan.ts';
import { authenticateMcp } from '../src/mcp/oauth.ts';

const ISSUER = 'https://auth.example.test';
const AUDIENCE = 'mizan-mcp';

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function stubDb(firstResult) {
  return {
    prepare() {
      return { bind() { return { first: async () => firstResult }; } };
    },
  };
}

function throwingDb() {
  return {
    prepare() {
      return { bind() { return { first: async () => { throw new Error('d1 down'); } }; } };
    },
  };
}

const VALID_TOKEN = 'a'.repeat(32) + '-synthetic-test-token';

function mcpRequest(path, headers = {}, body = {}) {
  return new Request(`https://mizanconsult.com${path}`, {
    method: path === '/.well-known/oauth-protected-resource' ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      'Host': 'mizanconsult.com', ...headers,
    },
    body: path === '/.well-known/oauth-protected-resource' ? undefined : JSON.stringify(body),
  });
}

const INIT = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'oauth-test', version: '0.0.1' } },
};

async function parseMcpResponse(res) {
  const raw = await res.text();
  if ((res.headers.get('Content-Type') ?? '').includes('event-stream')) {
    const dataLine = raw.split('\n').reverse().find(line => line.startsWith('data:'));
    return JSON.parse((dataLine ?? '').slice(5).trim() || '{}');
  }
  return JSON.parse(raw);
}

// --- in-test key generation (EC P-256, WebCrypto only) ---
let privKey, pubJwk;
const b64urlToBuffer = (s) => Buffer.from(s, 'base64url');

async function makeJwks() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  privKey = pair.privateKey;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk = { ...jwk, kid: 'test-key-1', alg: 'ES256', use: 'sig' };
  return { keys: [pubJwk] };
}

async function signJwt(claims, { header = { alg: 'ES256', kid: 'test-key-1', typ: 'JWT' }, key = privKey } = {}) {
  const enc = new TextEncoder();
  const h = b64url(enc.encode(JSON.stringify(header)));
  const p = b64url(enc.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(sig)}`;
}

const now = () => Math.floor(Date.now() / 1000);

function oauthEnv(overrides = {}) {
  return {
    MIZAN_MCP_OAUTH_ISSUER: ISSUER,
    MIZAN_MCP_OAUTH_AUDIENCE: AUDIENCE,
    MIZAN_MCP_OAUTH_JWKS_FETCH: async () => new Response(JSON.stringify(jwksBody), { status: 200 }),
    DB: {},
    ...overrides,
  };
}

let jwksBody;

test('setup: in-test EC key generated', async () => {
  jwksBody = await makeJwks();
  assert.equal(jwksBody.keys.length, 1);
  assert.equal(jwksBody.keys[0].kid, 'test-key-1');
});

test('metadata endpoint serves RFC 9728 protected-resource metadata', async () => {
  const res = await mcpApi(mcpRequest('/.well-known/oauth-protected-resource'), oauthEnv());
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.resource, 'https://mizanconsult.com/mcp');
  assert.equal(json.resource_metadata, 'https://mizanconsult.com/.well-known/oauth-protected-resource');
  assert.deepEqual(json.authorization_servers, [ISSUER]);
  assert.ok(json.scopes_supported.includes('mizan:read'));
});

test('metadata endpoint works without issuer configured (no auth servers)', async () => {
  const res = await mcpApi(mcpRequest('/.well-known/oauth-protected-resource'), {});
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.authorization_servers, undefined);
});

test('valid JWT authenticates with tenant from tenantSlug claim', async () => {
  const token = await signJwt({
    iss: ISSUER, aud: AUDIENCE, exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:read',
  });
  const decision = await authenticateMcp(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }), oauthEnv());
  assert.equal(decision.ok, true);
  assert.equal(decision.tenant, 'acme-corp');
  assert.equal(decision.via, 'jwt');
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT), oauthEnv());
  assert.equal(res.status, 200);
  const json = await parseMcpResponse(res);
  assert.ok(json.result?.serverInfo?.name, 'expected MCP initialize result');
});

test('expired JWT is rejected 401', async () => {
  const token = await signJwt({
    iss: ISSUER, aud: AUDIENCE, exp: now() - 10, tenantSlug: 'acme-corp', scope: 'mizan:read',
  });
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT), oauthEnv());
  assert.equal(res.status, 401);
});

test('wrong audience JWT is rejected 401', async () => {
  const token = await signJwt({
    iss: ISSUER, aud: 'other-service', exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:read',
  });
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT), oauthEnv());
  assert.equal(res.status, 401);
});

test('wrong issuer JWT is rejected 401', async () => {
  const token = await signJwt({
    iss: 'https://evil.example.test', aud: AUDIENCE, exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:read',
  });
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT), oauthEnv());
  assert.equal(res.status, 401);
});

test('JWT with missing tenantSlug claim is rejected 401 (fail closed)', async () => {
  const token = await signJwt({ iss: ISSUER, aud: AUDIENCE, exp: now() + 600, scope: 'mizan:read' });
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT), oauthEnv());
  assert.equal(res.status, 401);
});

test('JWT with invalid tenantSlug shape is rejected 401 (claim is the only tenant source)', async () => {
  const token = await signJwt({
    iss: ISSUER, aud: AUDIENCE, exp: now() + 600, tenantSlug: '../env/MIZAN_MCP_TENANT', scope: 'mizan:read',
  });
  const decision = await authenticateMcp(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }), oauthEnv());
  assert.equal(decision.ok, false);
  assert.equal(decision.response.status, 401);
});

test('JWT without mizan:read scope is denied 403 without internals leaked', async () => {
  const token = await signJwt({
    iss: ISSUER, aud: AUDIENCE, exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:admin',
  });
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT), oauthEnv());
  assert.equal(res.status, 403);
  const json = await res.json();
  assert.equal(json.error, 'Forbidden');
  assert.ok(!JSON.stringify(json).includes('tenantSlug'));
});

test('JWT with bad signature is rejected 401', async () => {
  const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const token = await signJwt(
    { iss: ISSUER, aud: AUDIENCE, exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:read' },
    { key: other.privateKey },
  );
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT), oauthEnv());
  assert.equal(res.status, 401);
});

test('unknown kid JWT is rejected 401', async () => {
  const token = await signJwt(
    { iss: ISSUER, aud: AUDIENCE, exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:read' },
    { header: { alg: 'ES256', kid: 'rotated-away', typ: 'JWT' } },
  );
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT), oauthEnv());
  assert.equal(res.status, 401);
});

test('JWT is rejected 401 when no issuer is configured', async () => {
  const token = await signJwt({
    iss: ISSUER, aud: AUDIENCE, exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:read',
  });
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT),
    { MIZAN_MCP_OAUTH_AUDIENCE: AUDIENCE, DB: {} });
  assert.equal(res.status, 401);
});

test('JWKS fetch failure fails closed (401)', async () => {
  const downIssuer = 'https://down.example.test';
  const token = await signJwt({
    iss: downIssuer, aud: AUDIENCE, exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:read',
  });
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT),
    oauthEnv({
      MIZAN_MCP_OAUTH_ISSUER: downIssuer,
      MIZAN_MCP_OAUTH_JWKS_FETCH: async () => new Response('boom', { status: 500 }),
    }));
  assert.equal(res.status, 401);
});

test('revoked token hash is denied 401', async () => {
  const token = await signJwt({
    iss: ISSUER, aud: AUDIENCE, exp: now() + 600, tenantSlug: 'acme-corp', scope: 'mizan:read',
  });
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${token}` }, INIT),
    oauthEnv({ DB: stubDb({ token_hash: 'x' }) }));
  assert.equal(res.status, 401);
});

test('revoked opaque bearer token is denied 401', async () => {
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${VALID_TOKEN}` }, INIT),
    { MIZAN_MCP_TOKEN: VALID_TOKEN, MIZAN_MCP_TENANT: 'mizan-hq', DB: stubDb({ token_hash: 'y' }) });
  assert.equal(res.status, 401);
});

test('DB failure during revocation check fails closed (401)', async () => {
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${VALID_TOKEN}` }, INIT),
    { MIZAN_MCP_TOKEN: VALID_TOKEN, MIZAN_MCP_TENANT: 'mizan-hq', DB: throwingDb() });
  assert.equal(res.status, 401);
});

test('kill switch MIZAN_MCP_DISABLED=1 returns 503', async () => {
  const res = await mcpApi(mcpRequest('/mcp', { Authorization: `Bearer ${VALID_TOKEN}` }, INIT),
    { MIZAN_MCP_TOKEN: VALID_TOKEN, MIZAN_MCP_TENANT: 'mizan-hq', MIZAN_MCP_DISABLED: '1', DB: {} });
  assert.equal(res.status, 503);
});

test('opaque bearer path keeps full access (fullAccess decision)', async () => {
  const decision = await authenticateMcp(mcpRequest('/mcp', { Authorization: `Bearer ${VALID_TOKEN}` }),
    { MIZAN_MCP_TOKEN: VALID_TOKEN, MIZAN_MCP_TENANT: 'mizan-hq', DB: {} });
  assert.equal(decision.ok, true);
  assert.equal(decision.via, 'bearer');
  assert.equal(decision.fullAccess, true);
  assert.equal(decision.tenant, 'mizan-hq');
});

test('401 WWW-Authenticate advertises resource_metadata', async () => {
  const res = await mcpApi(mcpRequest('/mcp'), oauthEnv());
  assert.equal(res.status, 401);
  const www = res.headers.get('WWW-Authenticate') ?? '';
  assert.match(www, /Bearer/u);
  assert.match(www, /resource_metadata="https:\/\/mizanconsult\.com\/\.well-known\/oauth-protected-resource"/u);
});
