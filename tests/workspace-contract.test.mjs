// Focused verification for the mizan.workspace.v1 contract and its read API.
// Uses the real schema.sql + migration-0NN files in an in-memory SQLite (node:sqlite)
// and the real TypeScript modules (Node type stripping + an esbuild bundle).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
import * as contract from '../src/lib/workspace-contract.ts';
import {IDEMPOTENCY_KEY, idempotentAttempt} from '../src/lib/idempotency.ts';

const root = new URL('..', import.meta.url).pathname;
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(root + 'schema.sql', 'utf8'));
for (const file of fs.readdirSync(root).filter(name => /^migration-0\d+\.sql$/.test(name)).sort()) {
  db.exec(fs.readFileSync(root + file, 'utf8'));
}

// Minimal D1 adapter over node:sqlite, matching the shape the Worker code uses.
const d1 = {
  prepare(sql) {
    let args = [];
    const statement = () => db.prepare(sql);
    return {
      bind(...values) { args = values; return this; },
      async first() { return statement().get(...args) ?? null; },
      async all() { return {results: statement().all(...args)}; },
      async run() { const result = statement().run(...args); return {meta: {changes: result.changes}}; },
    };
  },
  // D1 batches are transactional; mirror that with one SQLite transaction.
  async batch(statements) {
    db.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      db.exec('COMMIT');
      return results;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  },
};

// Bundle the API module (it uses bundler-style extensionless imports).
const bundle = await build({
  entryPoints: [root + 'src/lib/workspace.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const {workspaceApi} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const now = Math.floor(Date.now() / 1000);
db.exec(`
INSERT INTO tenants(slug,name,status) VALUES('alpha','Alpha','active'),('beta','Beta','active');
INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
 ('ua','alpha','a@example.test','x','clinic_admin'),('ub','beta','b@example.test','x','clinic_admin'),('ue','alpha','e@example.test','x','employee');
INSERT INTO call_sessions(id,tenant_slug,call_status,started_at) VALUES('call-a','alpha','completed',10),('call-b','beta','completed',10);
INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,revision,state,credential_enc) VALUES
 ('ch-a','alpha','telegram','111','A','ra','connected','x'),('ch-b','beta','telegram','222','B','rb','connected','x');
INSERT INTO customer_threads(id,tenant_slug,channel_id,manual,updated_at) VALUES('th-a','alpha','ch-a',0,100),('th-b','beta','ch-b',0,100);
INSERT INTO customer_messages(id,tenant_slug,channel_id,channel_revision,thread_id,event_id,body_enc,received_at,state,receipt_id,updated_at) VALUES
 ('m1','alpha','ch-a','ra','th-a','e1','x',100,'accepted','r-1',105),
 ('m2','alpha','ch-a','ra','th-a','e2','x',101,'accepted',NULL,106),
 ('m3','alpha','ch-a','ra','th-a','e3','x',102,'review',NULL,110),
 ('m4','beta','ch-b','rb','th-b','e4','x',103,'accepted','r-b',111);
INSERT INTO company_tasks(id,tenant_slug,role,brief,state,created_at,touched,delivery_id,parent_id) VALUES
 ('t1','alpha','content','b','queued',50,50,NULL,NULL),('t2','alpha','content','b','published',55,70,'d-1','t1'),('t3','beta','content','b','queued',56,80,NULL,NULL);
UPDATE company_tasks SET state='running',touched=55 WHERE id='t1';
UPDATE company_tasks SET state='review',touched=60 WHERE id='t1';
INSERT INTO client_queries(id,client_name,subject,message,status,created_at,updated_at,tenant_id,phone_key,session_id) VALUES
 ('q1','c','s','m','open','2026-12-01T00:00:00Z','2026-12-02T00:00:00Z','alpha','pk1','call-a'),
 ('q2','c','s','m','open','2026-12-01T00:00:00Z','2026-12-02T00:00:00Z','beta','pk2','call-b');
INSERT INTO booking_operations(tenant_slug,idempotency_key,session_id,status,external_id,created_at) VALUES
 ('alpha','alpha:call-a:book:abc','call-a','confirmed','bk-1',90),('beta','beta:call-b:book:xyz','call-b','pending',NULL,91);
INSERT INTO owner_business_actions(id,tenant_slug,conversation_id,actor_channel,actor_sender,service,session_id,connection_revision,state,external_id,created_at,expires_at,updated_at) VALUES
 ('o1','alpha','owner:ua','dashboard','ua','crm','call-a','ra','confirmed','z-1',92,${now + 900},95),
 ('o2','alpha','owner:ua','dashboard','ua','crm','call-a','ra','confirmed','z-2',93,${now + 900},96);
`);

const user = (id, tenantSlug, role) => ({id, tenantSlug, role, email: id + '@example.test'});
const call = async (path, who = user('ua', 'alpha', 'clinic_admin'), method = 'GET') => {
  const request = new Request('https://www.mizanconsult.com' + path, {method});
  const response = await workspaceApi(request, {DB: d1}, who, new URL(request.url));
  return {status: response.status, body: await response.json(), cache: response.headers.get('cache-control')};
};

// --- Contract shape -------------------------------------------------------
assert.equal(contract.WORKSPACE_CONTRACT, 'mizan.workspace.v1');
assert.equal(contract.WORKSPACE_CONTRACT_DESCRIPTOR.version, 1);
assert.equal(contract.WORKSPACE_CONTRACT_DESCRIPTOR.invariants.length >= 5, true);
assert.equal(contract.workspaceId('task', 'abc:def'), 'task:abc:def');
assert.deepEqual(contract.parseWorkspaceId('task:abc:def'), {kind: 'task', sourceId: 'abc:def'});
for (const invalid of ['task:', 'nope:x', 'task:' + 'x'.repeat(200), 'task:a b', 'Task:x']) {
  assert.equal(contract.parseWorkspaceId(invalid), null, 'rejects ' + invalid);
}
// succeeded always carries a verified receipt, whatever the native state.
const noReceipt = [];
for (const state of ['queued','drafting','review','sending','accepted','uncertain','closed','future']) {
  const item = contract.mapMessageExecution({tenant_slug:'alpha',id:'m',state,receipt_id:null,received_at:1,updated_at:2,thread_id:'th'});
  if (item.status === 'succeeded') noReceipt.push('message:' + state);
}
for (const state of ['queued','running','review','approved','publishing','published','check_delivery','blocked','rejected','failed','future']) {
  const item = contract.mapTaskExecution({tenant_slug:'alpha',id:'t',state,delivery_id:null,created_at:1,touched:2});
  if (item.status === 'succeeded') noReceipt.push('task:' + state);
}
for (const state of ['awaiting_confirmation','cancelled','executing','confirmed','unconfirmed','failed','future']) {
  const item = contract.mapOwnerActionExecution({tenant_slug:'alpha',id:'o',service:'crm',session_id:'s',state,external_id:'x',verified_receipt:null,expires_at:now + 900,created_at:1,updated_at:2}, now);
  if (item.status === 'succeeded') noReceipt.push('owner_action:' + state);
}
assert.deepEqual(noReceipt, [], 'no succeeded without a receipt');
assert.equal(contract.mapOwnerActionExecution({tenant_slug:'a',id:'o',service:'crm',session_id:'s',state:'awaiting_confirmation',external_id:null,verified_receipt:null,expires_at:now - 1,created_at:1,updated_at:2}, now).status, 'failed');
assert.equal(contract.mapBookingExecution({tenant_slug:'a',idempotency_key:'k',session_id:'s',status:'pending',external_id:null,created_at:1}).status, 'uncertain');
assert.equal(contract.mapTaskAuditEvent('t', {seq: 7, state: 'running', actor: null, at: 5}).event_id, 'audit:7');
assert.equal(contract.mapTaskAuditEvent('t', {seq: 7, state: 'running', actor: null, at: 5}).type, 'execution.running');
// Cross-workstream links: only provable references are filled.
const childTask = contract.mapTaskExecution({tenant_slug:'alpha',id:'child',state:'running',delivery_id:null,created_at:1,touched:2,parent_id:'t1'});
assert.equal(childTask.links.parent_execution_id, 'task:t1');
assert.equal(contract.mapTaskExecution({tenant_slug:'alpha',id:'root',state:'running',delivery_id:null,created_at:1,touched:2}).links.parent_execution_id, null);
assert.deepEqual(contract.mapMessageExecution({tenant_slug:'alpha',id:'m',state:'queued',receipt_id:null,received_at:1,updated_at:2,thread_id:'th'}).links,
  {parent_execution_id: null, trace_id: null, artifact_ids: []});
assert.equal(contract.WORKSPACE_CONTRACT_DESCRIPTOR.links.join_key, 'execution.id');

// --- Summary and contract endpoints --------------------------------------
const summary = await call('/api/client/workspace');
assert.equal(summary.status, 200);
assert.equal(summary.body.tenant_scope, 'alpha');
assert.deepEqual(summary.body.sources.message, {available: true, total: 3});
assert.deepEqual(summary.body.sources.task, {available: true, total: 2});
assert.deepEqual(summary.body.sources.booking, {available: true, total: 1});
assert.deepEqual(summary.body.sources.owner_action, {available: true, total: 2});
assert.deepEqual(summary.body.sources.request, {available: true, total: 1});
assert.equal(summary.body.totals.executions, 9);
assert.equal(summary.body.totals.complete, true);
const descriptor = await call('/api/client/workspace/contract');
assert.equal(descriptor.body.contract, 'mizan.workspace.v1');
assert.equal(descriptor.body.version, 1);

// --- List: tenant isolation, statuses, receipts --------------------------
const list = await call('/api/client/workspace/executions?limit=50');
assert.equal(list.status, 200);
assert.equal(list.body.source_status, 'available');
assert.equal(list.cache, 'private, no-store');
const ids = list.body.executions.map(item => item.id);
assert.equal(ids.length, 9);
assert.equal(new Set(ids).size, 9);
for (const item of list.body.executions) {
  assert.equal(item.tenant_scope, 'alpha');
  assert.equal(item.contract, 'mizan.workspace.v1');
  if (item.status === 'succeeded') assert.notEqual(item.receipt, null);
  assert.ok(!ids.includes('m4') && !ids.includes('t3'));
}
const byId = Object.fromEntries(list.body.executions.map(item => [item.id, item]));
assert.equal(byId['message:m1'].status, 'succeeded');
assert.equal(byId['message:m1'].receipt.kind, 'provider_receipt');
assert.equal(byId['message:m2'].status, 'uncertain');
assert.equal(byId['message:m2'].receipt, null);
assert.equal(byId['message:m3'].status, 'awaiting_approval');
assert.equal(byId['task:t1'].status, 'awaiting_approval');
assert.equal(byId['task:t2'].status, 'succeeded');
assert.equal(byId['task:t2'].receipt.kind, 'delivery_receipt');
assert.equal(byId['task:t2'].links.parent_execution_id, 'task:t1');
assert.equal(byId['task:t1'].links.parent_execution_id, null);
assert.equal(byId['request:q1'].status, 'queued');
assert.equal(byId['request:q1'].interaction.id, 'call-a');
assert.equal(byId['request:q1'].customer_linked, true);
assert.equal(byId['booking:alpha:call-a:book:abc'].status, 'succeeded');
assert.equal(byId['booking:alpha:call-a:book:abc'].receipt.kind, 'calendar_confirmation');
assert.equal(byId['owner_action:o1'].status, 'uncertain', 'confirmed without a provider receipt is not trusted');
assert.equal(byId['owner_action:o2'].status, 'uncertain', 'confirmed without matching export is not trusted');
const ordered = list.body.executions.map(item => [item.updated_at, item.id]);
assert.deepEqual(ordered, [...ordered].sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0)));

// --- Keyset pagination: no loss and no duplicates ------------------------
const paged = [];
let before = null;
for (let page = 0; page < 20; page++) {
  const response = await call('/api/client/workspace/executions?limit=2' + (before ? '&before=' + encodeURIComponent(before) : ''));
  assert.equal(response.status, 200);
  paged.push(...response.body.executions.map(item => item.id));
  before = response.body.next_before;
  if (!before) break;
}
assert.deepEqual(paged, ids, 'paginated union equals the full list');

// --- Kind filter and strict parameters -----------------------------------
const tasksOnly = await call('/api/client/workspace/executions?kind=task');
assert.deepEqual(tasksOnly.body.executions.map(item => item.id).sort(), ['task:t1', 'task:t2']);
for (const query of ['?kind=nope', '?limit=0', '?limit=51', '?limit=x', '?before=garbage', '?tenant=beta', '?kind=task&kind=task']) {
  const response = await call('/api/client/workspace/executions' + query);
  assert.equal(response.status, 400, 'rejects ' + query);
}
assert.equal((await call('/api/client/workspace/executions', user('ua', 'alpha', 'clinic_admin'), 'POST')).status, 405);

// --- Detail: real events only where a ledger exists ----------------------
const task = await call('/api/client/workspace/executions/task:t1');
assert.equal(task.status, 200);
assert.equal(task.body.execution.status, 'awaiting_approval');
assert.equal(task.body.events_status, 'available');
assert.deepEqual(task.body.events.map(event => event.type), ['execution.queued', 'execution.running', 'execution.awaiting_approval']);
assert.deepEqual(task.body.events.map(event => event.event_id),
  db.prepare("SELECT seq FROM company_audit WHERE task_id='t1' AND tenant_slug='alpha' ORDER BY seq").all().map(row => 'audit:' + row.seq));
assert.equal(task.body.events[2].actor_scope, 'system');
assert.equal(contract.mapTaskAuditEvent('t', {seq: 9, state: 'approved', actor: 'member-1', at: 5}).actor_scope, 'member');
const message = await call('/api/client/workspace/executions/message:m1');
assert.equal(message.body.events_status, 'not_retained');
assert.deepEqual(message.body.events, []);
assert.equal(message.body.execution.receipt.id, 'r-1');
assert.equal((await call('/api/client/workspace/executions/task:t3')).status, 404, 'cross-tenant id is not found');
assert.equal((await call('/api/client/workspace/executions/bad')).status, 400);
assert.equal((await call('/api/client/workspace/executions/task:t1?tenant=beta')).status, 400);
const encodedTask = await call('/api/client/workspace/executions/' + encodeURIComponent('task:t1'));
assert.equal(encodedTask.status, 200, 'a URL-encoded execution id resolves to the same execution');
assert.equal(encodedTask.body.execution.id, 'task:t1');
assert.equal(encodedTask.body.execution.status, 'awaiting_approval');
assert.deepEqual(encodedTask.body.events, task.body.events);
assert.equal(db.prepare("SELECT state FROM company_tasks WHERE id='t1' AND tenant_slug='alpha'").get().state, 'review');
assert.equal((await call('/api/client/workspace/executions/' + encodeURIComponent('task:t3'))).status, 404, 'encoded cross-tenant id is not found');
assert.equal((await call('/api/client/workspace/executions/%E0%A4%A')).status, 400, 'malformed URL encoding is rejected');

// --- Authorization is rechecked live ------------------------------------
assert.equal((await call('/api/client/workspace', user('ue', 'alpha', 'employee'))).status, 403);
assert.equal((await call('/api/client/workspace', user('ub', 'beta', 'clinic_admin'))).body.tenant_scope, 'beta');
db.exec("UPDATE tenants SET status='suspended' WHERE slug='alpha'");
assert.equal((await call('/api/client/workspace')).status, 403, 'suspended tenant is denied');
db.exec("UPDATE tenants SET status='active' WHERE slug='alpha'");
db.exec("UPDATE portal_users SET role='employee' WHERE id='ua'");
assert.equal((await call('/api/client/workspace')).status, 403, 'demoted session role is denied');
db.exec("UPDATE portal_users SET role='clinic_admin' WHERE id='ua'");

// --- Idempotent inbox reply submission -----------------------------------
assert.equal(await idempotentAttempt('secret', ['a'], 'k'), await idempotentAttempt('secret', ['a'], 'k'));
assert.notEqual(await idempotentAttempt('secret', ['a'], 'k'), await idempotentAttempt('secret', ['b'], 'k'));
assert.notEqual(await idempotentAttempt('secret', ['a'], 'k'), await idempotentAttempt('other', ['a'], 'k'));
assert.equal(IDEMPOTENCY_KEY.test('bad key'), false);

const idemBundle = await build({
  stdin: {contents: `export {manageCustomerMessage} from ${JSON.stringify(root + 'src/lib/customer-messaging/messages.ts')};
export {encryptPII} from ${JSON.stringify(root + 'src/lib/crypto.ts')};`, resolveDir: root, loader: 'ts'},
  bundle: true, format: 'esm', platform: 'node', write: false,
});
const idemPath = '/tmp/workspace-idem-' + process.pid + '.mjs';
fs.writeFileSync(idemPath, idemBundle.outputFiles[0].text);
const {manageCustomerMessage, encryptPII} = await import('file://' + idemPath);
const idemEnv = {
  DB: d1, CONTACT_ENC_KEY: Buffer.alloc(32, 7).toString('base64'), SESSION_SECRET: 'test-secret-at-least-32-characters-long',
  MIZAN_CUSTOMER_MESSENGER: 'enabled', MIZAN_META_CHANNELS: 'messenger', META_VERIFY_TOKEN: 'verify',
  META_APP_SECRET: 'app-secret', MIZAN_META_APP_ID: '1234567890', META_GRAPH_VERSION: 'v21.0',
};
const idemMessage = '11111111-1111-4111-8111-111111111111';
db.prepare(`INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,revision,state,credential_enc)
  VALUES('ch-m','alpha','messenger','999','M','rm','connected',?)`)
  .run(await encryptPII(JSON.stringify({token: 'tok'}), idemEnv));
db.prepare(`INSERT INTO customer_threads(id,tenant_slug,channel_id,manual,updated_at) VALUES('th-m','alpha','ch-m',0,?)`).run(now);
db.prepare(`INSERT INTO customer_messages(id,tenant_slug,channel_id,channel_revision,thread_id,event_id,body_enc,received_at,state,updated_at)
  VALUES(?,'alpha','ch-m','rm','th-m','999:evt',?,?,'review',?)`)
  .run(idemMessage, await encryptPII(JSON.stringify({sender: '555', name: 'Customer', text: 'hi'}), idemEnv), now, now);
const originalFetch = globalThis.fetch;
const sends = [];
globalThis.fetch = async url => {
  sends.push(String(url));
  return new Response(JSON.stringify({message_id: 'mid.' + sends.length}), {status: 200, headers: {'content-type': 'application/json'}});
};
try {
  const first = await manageCustomerMessage(idemEnv, 'alpha', idemMessage, {action: 'reply', text: 'hello', idempotency_key: 'key-1'});
  assert.equal(first.state, 'accepted');
  assert.equal(sends.length, 1);
  assert.match(sends[0], /\/999\/messages$/u);
  const second = await manageCustomerMessage(idemEnv, 'alpha', idemMessage, {action: 'reply', text: 'hello', idempotency_key: 'key-1'});
  assert.deepEqual(second, {state: 'accepted', receipt: 'mid.1', replayed: true});
  assert.equal(sends.length, 1, 'same key never sends twice');
  await assert.rejects(manageCustomerMessage(idemEnv, 'alpha', idemMessage, {action: 'reply', text: 'hello', idempotency_key: 'key-2'}), error => error.status === 409);
  assert.equal(sends.length, 1);
  await assert.rejects(manageCustomerMessage(idemEnv, 'alpha', idemMessage, {action: 'reply', text: 'hello', idempotency_key: 'bad key'}), error => error.status === 400);
  await assert.rejects(manageCustomerMessage(idemEnv, 'beta', idemMessage, {action: 'reply', text: 'hello', idempotency_key: 'key-3'}), error => error.status === 404);
  assert.equal(sends.length, 1, 'cross-tenant reply never reaches the provider');
  const stored = db.prepare('SELECT state,receipt_id FROM customer_messages WHERE id=?').get(idemMessage);
  assert.equal(stored.state, 'accepted');
  assert.equal(stored.receipt_id, 'mid.1');
} finally {
  globalThis.fetch = originalFetch;
  fs.rmSync(idemPath, {force: true});
}

// --- A missing source is unavailable, never a false zero -----------------
db.exec('DROP TABLE customer_messages');
const partial = await call('/api/client/workspace/executions');
assert.equal(partial.status, 200);
assert.equal(partial.body.source_status, 'partial');
assert.equal(partial.body.sources.message, 'unavailable');
assert.equal(partial.body.executions.some(item => item.kind === 'task'), true);
const partialSummary = await call('/api/client/workspace');
assert.deepEqual(partialSummary.body.sources.message, {available: false, total: null});
assert.equal(partialSummary.body.totals.complete, false);

console.log('PASS Workspace contract: versioned ids, status semantics, verified receipts, tenant isolation, live role/tenant recheck, keyset pagination, unavailable sources');
