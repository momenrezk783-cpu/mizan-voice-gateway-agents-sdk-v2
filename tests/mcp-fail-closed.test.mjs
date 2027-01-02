// S0 fail-closed regression tests for the private MCP surface (/mcp).
// Root cause (see reports/mizan-skills-mcp-audit.md): mcpApi previously
// downgraded unauthenticated /mcp requests to the public toolset instead of
// returning 401. These tests pin the fail-closed contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpApi } from '../src/mcp/mizan.ts';
import { publicMcpApi } from '../src/mcp/public.ts';

const VALID_TOKEN = 'a'.repeat(32) + '-synthetic-test-token';
const env = {
  MIZAN_MCP_TOKEN: VALID_TOKEN,
  MIZAN_MCP_TENANT: 'mizan-hq',
  // DB is unused before the handler runs; initialize does not touch it.
  DB: {},
};

function mcpPost(path, headers = {}, body = {}) {
  return new Request(`https://mizanconsult.com${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      'Host': 'mizanconsult.com', ...headers
    },
    body: JSON.stringify(body),
  });
}

async function parseMcpResponse(res) {
  const type = res.headers.get('Content-Type') ?? '';
  const raw = await res.text();
  if (type.includes('event-stream')) {
    const dataLine = raw.split('\n').reverse().find(line => line.startsWith('data:'));
    return JSON.parse((dataLine ?? '').slice(5).trim() || '{}');
  }
  return JSON.parse(raw);
}

test('private MCP without auth is rejected 401 (no public downgrade)', async () => {
  const res = await mcpApi(mcpPost('/mcp'), env);
  assert.equal(res.status, 401);
  assert.match(res.headers.get('WWW-Authenticate') ?? '', /Bearer/u);
  const json = await res.json();
  assert.equal(json.error, 'Unauthorized');
});

test('private MCP with a wrong token is rejected 401', async () => {
  const res = await mcpApi(mcpPost('/mcp', { Authorization: `Bearer ${'b'.repeat(40)}` }), env);
  assert.equal(res.status, 401);
});

test('private MCP with a valid synthetic token passes auth (initialize succeeds)', async () => {
  const res = await mcpApi(mcpPost('/mcp', { Authorization: `Bearer ${VALID_TOKEN}` }, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'audit-test', version: '0.0.1' } },
  }), env);
  assert.equal(res.status, 200);
  const json = await parseMcpResponse(res);
  assert.equal(json.jsonrpc, '2.0');
  assert.ok(json.result?.serverInfo?.name, 'expected an MCP initialize result');
});

test('missing auth config (no MIZAN_MCP_TOKEN) denies access even with a token', async () => {
  const res = await mcpApi(mcpPost('/mcp', { Authorization: `Bearer ${VALID_TOKEN}` }), {});
  assert.equal(res.status, 401);
});

test('missing auth config denies access without a token too', async () => {
  const res = await mcpApi(mcpPost('/mcp'), {});
  assert.equal(res.status, 401);
});

test('short/invalid configured token denies access', async () => {
  const res = await mcpApi(mcpPost('/mcp', { Authorization: `Bearer ${'short'}` }), { MIZAN_MCP_TOKEN: 'short' });
  assert.equal(res.status, 401);
});

test('public calculators on /mcp/public still work without auth', async () => {
  const res = await publicMcpApi(mcpPost('/mcp/public', {}, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'audit-test', version: '0.0.1' } },
  }));
  assert.equal(res.status, 200);
const json = await parseMcpResponse(res);
  assert.ok(json.result?.serverInfo?.name, 'expected the public MCP server initialize result');
});

test('a private tool cannot be called through the public surface', async () => {
  const res = await publicMcpApi(mcpPost('/mcp/public', {}, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'mizan_business_summary', arguments: {} },
  }));
  assert.equal(res.status, 200);
  const json = await parseMcpResponse(res);
  const text = json.error?.message ?? json.result?.content?.[0]?.text ?? JSON.stringify(json);
  assert.match(text, /not found|unknown tool|invalid/i, 'public server must not know private tool names');
});

test('error responses never echo tokens or Authorization headers', async () => {
  const secret = VALID_TOKEN.slice(0, 16);
  const res = await mcpApi(mcpPost('/mcp', { Authorization: `Bearer ${'x'.repeat(40)}` }), env);
  const raw = await res.text();
  assert.ok(!raw.includes(secret), 'error body must not contain token material');
});
