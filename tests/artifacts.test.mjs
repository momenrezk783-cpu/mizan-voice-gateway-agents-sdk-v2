// Focused functional verification for the artifacts / document delivery
// increment. Runs against local SQLite (node:sqlite) with synthetic tenants
// A and B, an employee, and a suspended tenant. No network, no paid provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {
  ARTIFACT_MAX_BYTES, ArtifactTooLargeError, buildArtifactReference, isArtifactId,
} from '../src/lib/artifacts/contract.ts';
import {artifactCardHtml} from '../src/lib/artifacts/card.ts';
import {artifactContentResponse, artifactPreviewResponse} from '../src/lib/artifacts/retrieval.ts';
import {deliverArtifact, deliveryCapability} from '../src/lib/artifacts/delivery.ts';
import {taskKey} from '../src/lib/owner-tasks.ts';
import {artifactsApi} from '../src/lib/artifacts/api.ts';

const delivery = {supported: ['download'], email: false, messaging: false, note: 'n'};
const source = {type: 'task', id: 'owner-1', label: 'Report'};

// ---- Contract: stable, tenant-scoped, content-addressed ids ----------------
const build = (tenant, body, mime = 'text/html; charset=utf-8') => buildArtifactReference({
  tenant, kind: 'report', title: 'T', createdAt: 100, source, content: {mime, body}, delivery,
});
const a1 = await build('tenant-a', '<p>hi</p>');
const a2 = await build('tenant-a', '<p>hi</p>');
const b1 = await build('tenant-b', '<p>hi</p>');
const a3 = await build('tenant-a', '<p>hi2</p>');
assert.equal(a1.reference.id, a2.reference.id, 'stable for unchanged content');
assert.notEqual(a1.reference.id, b1.reference.id, 'tenant-scoped id');
assert.notEqual(a1.reference.id, a3.reference.id, 'content-sensitive id');
assert.ok(isArtifactId(a1.reference.id));
assert.equal(a1.reference.checksum.algorithm, 'sha-256');
assert.equal(a1.reference.checksum.value.length, 64);
assert.equal(a1.reference.preview.mode, 'sandboxed_html');
assert.equal(a1.reference.retrieval.cache, 'no-store');
assert.equal(a1.reference.retrieval.auth, 'session');
assert.equal(a1.reference.links.execution_id, 'task:owner-1', 'task source joins the workspace execution');
assert.equal(a1.reference.links.trace_id, null);
const toolSource = await buildArtifactReference({tenant: 'tenant-a', kind: 'report', title: 'T', createdAt: 100, source: {type: 'tool', id: 'support-message:1'}, content: {mime: 'text/plain', body: 'x'}, delivery});
assert.equal(toolSource.reference.links.execution_id, null, 'unprovable tool link stays null');
await assert.rejects(
  buildArtifactReference({tenant: 'tenant-a', kind: 'report', title: 'T', createdAt: 1, source, content: {mime: 'text/plain', body: 'x'.repeat(ARTIFACT_MAX_BYTES + 1)}, delivery}),
  ArtifactTooLargeError,
);
await assert.rejects(buildArtifactReference({tenant: 'BAD TENANT!', kind: 'report', title: 'T', createdAt: 1, source, content: {mime: 'text/plain', body: 'x'}, delivery}));
const binary = await build('tenant-a', 'xyz', 'audio/mpeg');
assert.equal(binary.reference.preview.available, false, 'binary preview unavailable');

// ---- Retrieval responses --------------------------------------------------
const resolved = {...a1, text: 'hi'};
const content = artifactContentResponse(resolved);
assert.match(content.headers.get('content-disposition'), /^attachment/);
assert.match(content.headers.get('cache-control'), /no-store/);
assert.match(content.headers.get('content-security-policy'), /script-src 'none'/);
assert.doesNotMatch(content.headers.get('content-security-policy'), /sandbox/);
const preview = artifactPreviewResponse(resolved);
assert.match(preview.headers.get('content-disposition'), /^inline/);
assert.match(preview.headers.get('content-security-policy'), /^sandbox/);
const previewNone = artifactPreviewResponse({...resolved, reference: {...a1.reference, preview: {available: false, mode: 'none', mime: 'audio/mpeg', href: null}}});
assert.equal(previewNone.status, 404);

// ---- Card: self-contained, escaped, no dead controls ---------------------
const card = artifactCardHtml({...a1.reference, title: '<script>x</script>'});
assert.ok(card.includes('&lt;script&gt;') && !card.includes('<script>x</script>'), 'title escaped');
assert.ok(card.includes(`data-artifact-id="${a1.reference.id}"`));
assert.ok(card.includes(`href="${a1.reference.retrieval.href}"`), 'real download link');
const cardOff = artifactCardHtml({...a1.reference, retrieval: {...a1.reference.retrieval, available: false, href: null}, preview: {available: false, mode: 'none', mime: 'text/html', href: null}});
assert.ok(!cardOff.includes('href='), 'unavailable actions are not dead links');

// ---- Delivery adapter -----------------------------------------------------
function sqliteD1(db) {
  const stmt = (sql) => {
    const mk = (args) => ({
      async run() { const r = db.prepare(sql).run(...args); return {meta: {changes: Number(r.changes)}}; },
      async first() { return db.prepare(sql).get(...args) || null; },
      async all() { return {results: db.prepare(sql).all(...args)}; },
    });
    return {...mk([]), bind(...args) { return mk(args); }};
  };
  return {prepare: stmt, batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; }};
}
const mailDb = new DatabaseSync(':memory:');
mailDb.exec("CREATE TABLE rate_limit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,tenant_slug TEXT NOT NULL,endpoint TEXT NOT NULL,blocked INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL DEFAULT (unixepoch()))");
const mailD1 = sqliteD1(mailDb);
const deliver = (overrides = {}) => deliverArtifact({db: mailD1, tenant: 'tenant-a', reference: a1.reference, text: 'body', mailer: {async send() { return {ok: true}; }}, request: {channel: 'email', to: 'user@example.com'}, ...overrides});
const accepted = await deliver();
assert.equal(accepted.state, 'accepted');
assert.equal(accepted.provider_accepted, true);
assert.equal(accepted.delivery_confirmed, false, 'mailer acceptance is not recipient delivery');
assert.equal((await deliver({request: {channel: 'email', to: 'bad'}})).state, 'rejected');
assert.equal((await deliver({request: {channel: 'whatsapp', to: 'user@example.com'}})).state, 'rejected', 'messaging is not a document transport');
assert.equal((await deliver({mailer: {async send() { return {ok: false, code: 'not_configured', retryable: false}; }}})).state, 'not_configured');
const thrown = await deliver({mailer: {async send() { throw new Error('boom'); }}});
assert.equal(thrown.state, 'rejected');
assert.equal(thrown.retryable, true);
assert.equal(deliveryCapability({}).email, false, 'no mail env -> download only');
const limitDb = new DatabaseSync(':memory:');
limitDb.exec("CREATE TABLE rate_limit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,tenant_slug TEXT NOT NULL,endpoint TEXT NOT NULL,blocked INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL DEFAULT (unixepoch()))");
const limitD1 = sqliteD1(limitDb);
const limited = [];
for (let i = 0; i < 3; i++) limited.push(await deliver({db: limitD1, hourlyLimit: 2}));
assert.deepEqual(limited.map(r => r.state), ['accepted', 'accepted', 'rate_limited']);
assert.equal((await deliver({db: limitD1, hourlyLimit: 2, tenant: 'tenant-b'})).state, 'accepted', 'other tenant not limited');

// ---- API integration with the real schema -------------------------------
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
db.exec(fs.readFileSync(new URL('../migration-009.sql', import.meta.url), 'utf8'));
db.exec(`CREATE TABLE IF NOT EXISTS voice_chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_slug TEXT NOT NULL, conversation_id TEXT NOT NULL, channel TEXT NOT NULL, sender TEXT NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
ALTER TABLE company_tasks ADD COLUMN failure_code TEXT;
INSERT INTO tenants(id,slug,name,status) VALUES('ta','tenant-a','A','active'),('tb','tenant-b','B','active'),('ts','tenant-s','S','suspended');
INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
 ('ua','tenant-a','a@x.com','h','clinic_admin'),('ea','tenant-a','e@x.com','h','employee'),
 ('ub','tenant-b','b@x.com','h','clinic_admin'),('us','tenant-s','s@x.com','h','clinic_admin');`);
const env = {DB: sqliteD1(db), COMPANY_OPERATIONS: 'enabled'};
const user = (id, tenantSlug, role) => ({id, tenantSlug, role, email: 'x@x.com'});
const A = user('ua', 'tenant-a', 'clinic_admin');
const B = user('ub', 'tenant-b', 'clinic_admin');
const call = (path, {method = 'GET', u = A, body, mailerFactory} = {}) => {
  const url = new URL('https://x' + path);
  const req = new Request(url, {method, body: body === undefined ? undefined : JSON.stringify(body), headers: body === undefined ? {} : {'content-type': 'application/json'}});
  return artifactsApi(req, env, url, u, mailerFactory);
};
const insert = db.prepare('INSERT INTO voice_chat_messages(tenant_slug,conversation_id,channel,sender,role,body,created_at) VALUES(?,?,?,?,?,?,?)');
insert.run('tenant-a', 'owner:ua', 'dashboard', 'ua', 'mizan', '## Quarterly report\nRevenue up', 1000);
insert.run('tenant-b', 'owner:ub', 'dashboard', 'ub', 'mizan', '## B secret report\nB only', 1001);
insert.run('tenant-a', 'owner:ua', 'dashboard', 'ua', 'mizan', 'not a report', 1002);
const taskId = await taskKey('tenant-a', 'owner:ua', 'reporting', 'quarterly brief');
db.prepare('INSERT INTO company_tasks(id,tenant_slug,role,brief,state,result,touched) VALUES(?,?,?,?,?,?,?)')
  .run(taskId, 'tenant-a', 'reporting', 'quarterly brief', 'approved', 'Result with phone 01012345678', 2000);

const history = await (await call('/api/client/artifacts')).json();
assert.equal(history.contract, 'mizan.artifact-reference');
assert.equal(history.tenant_scope, 'tenant-a');
assert.equal(history.artifacts.length, 2, 'one report + one task artifact, none from tenant B');
assert.equal(history.sources.tasks, 'available');
assert.ok(history.artifacts.every(a => a.tenant_scope === 'tenant-a'));
assert.ok(history.artifacts.every(a => !a.title.includes('01012345678')), 'title PII redacted');
const idA = history.artifacts.find(a => a.source.type === 'tool').id;

assert.equal((await call('/api/client/artifacts/' + idA)).status, 200);
assert.equal((await call('/api/client/artifacts/' + idA + '/content')).status, 200);
assert.equal((await call('/api/client/artifacts/' + idA + '/preview')).status, 200);
assert.equal((await call('/api/client/artifacts/' + idA + '/card')).status, 200);
const cross = await call('/api/client/artifacts/' + idA, {u: B});
const unknown = await call('/api/client/artifacts/art1_' + '0'.repeat(64), {u: B});
assert.equal(cross.status, 404, 'cross-tenant id denied');
assert.deepEqual(await cross.json(), await unknown.json(), 'guessed and unknown ids are indistinguishable');
assert.equal((await call('/api/client/artifacts/' + idA + '/content', {u: B})).status, 404);
assert.equal((await call('/api/client/artifacts', {u: user('us', 'tenant-s', 'clinic_admin')})).status, 403, 'suspended tenant');
assert.equal((await call('/api/client/artifacts', {u: user('ea', 'tenant-a', 'employee')})).status, 200, 'employee may reach the route');
assert.equal((await call('/api/client/artifacts/not-an-id')).status, 404);
assert.equal((await call('/api/client/artifacts?limit=999')).status, 400);
assert.equal((await call('/api/client/artifacts?foo=1')).status, 400);
assert.equal((await call('/api/client/artifacts', {method: 'POST'})).status, 405);
assert.equal((await call('/api/client/artifacts/' + idA + '/deliver', {method: 'POST', body: {channel: 'email', to: 'u@x.com'}})).status, 503, 'no mail transport -> honest 503');
const delivered = await call('/api/client/artifacts/' + idA + '/deliver', {method: 'POST', body: {channel: 'email', to: 'u@x.com'}, mailerFactory: () => ({async send() { return {ok: true}; }})});
assert.equal(delivered.status, 202);
assert.equal((await delivered.json()).delivery.delivery_confirmed, false);
assert.equal((await call('/api/client/artifacts/' + idA + '/deliver', {method: 'POST', u: B, body: {channel: 'email', to: 'u@x.com'}, mailerFactory: () => ({async send() { return {ok: true}; }})})).status, 404, 'no cross-tenant delivery');

// Pagination
for (let i = 0; i < 4; i++) insert.run('tenant-a', 'owner:ua', 'dashboard', 'ua', 'mizan', '## Paged ' + i, 3000 + i);
const page1 = await (await call('/api/client/artifacts?limit=2')).json();
assert.equal(page1.artifacts.length, 2);
assert.equal(page1.truncated, true);
assert.ok(page1.artifacts[0].created_at >= page1.artifacts[1].created_at, 'descending order');
const page2 = await (await call('/api/client/artifacts?limit=2&before=' + page1.artifacts[1].created_at)).json();
assert.ok(page2.artifacts.every(a => a.created_at < page1.artifacts[1].created_at));
assert.equal((await call('/api/client/artifacts?limit=0')).status, 400);
assert.equal((await call('/api/client/artifacts?before=abc')).status, 400);

console.log('PASS artifacts: contract ids/checksum/size, retrieval no-store + sandboxed preview, self-contained card, honest delivery states + tenant rate limit, tenant-scoped API with cross-tenant 404 parity, suspended 403, pagination');
