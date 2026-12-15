// Focused verification for the prospect-question pipeline: real tenant facts,
// persona/language generation, expectation classification, dedupe, coverage and
// tenant isolation. No model is called.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {buildProspectQuestions, cairoDayStart, collectProspectFacts, ProspectInputError} from '../src/lib/prospect-questions.ts';
import {createWorkspaceApp} from '../src/lib/workspace-app.ts';

const root = new URL('..', import.meta.url).pathname;
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(root + 'schema.sql', 'utf8'));
for (const file of fs.readdirSync(root).filter(name => /^migration-0\d+\.sql$/.test(name)).sort()) db.exec(fs.readFileSync(root + file, 'utf8'));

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
  async batch(statements) { const out = []; for (const statement of statements) out.push(await statement.run()); return out; },
};

const now = Math.floor(Date.now() / 1000);
db.exec(`
INSERT INTO tenants(slug,name,industry,status) VALUES('alpha','Alpha Dental','clinic','active'),('beta','Beta Logistics','logistics','active');
INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES
 ('ua','alpha','a@example.test','x','clinic_admin'),('uc','beta','c@example.test','x','clinic_admin'),('ue','alpha','e@example.test','x','employee');
INSERT INTO tenant_knowledge(id,tenant_slug,category,faq_text) VALUES('k1','alpha','hours','نعمل من الأحد للخميس ٩ ص إلى ٥ م'),('k2','alpha','services','فحص وتنظيف وتقويم');
INSERT INTO call_sessions(id,tenant_slug,call_status,started_at) VALUES('ca1','alpha','completed',${now - 60}),('ca2','alpha','completed',${now - 3 * 86400}),('cb1','beta','completed',${now - 60});
INSERT INTO client_queries(id,client_name,subject,message,status,created_at,updated_at,tenant_id) VALUES('q1','c','s','m','open','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','alpha'),('q2','c','s','m','open','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','beta');
INSERT INTO booking_operations(tenant_slug,idempotency_key,session_id,status,external_id,created_at) VALUES('alpha','alpha:ca1:book:1','ca1','confirmed','bk-1',${now - 60});
INSERT INTO zoho_integrations(tenant_slug,service,region,config_json,revision,enabled) VALUES('alpha','crm','eu','{}','r1',1);
INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,revision,state) VALUES('ch1','alpha','telegram','111','T','r1','connected');
INSERT INTO telegram_links(tenant_slug,chat_id) VALUES('alpha','111');
`);

// --- Cairo day boundary ---------------------------------------------------
const start = cairoDayStart(new Date());
assert.ok(start <= now && now - start < 86400 + 1, 'day start is within the last day');
const cairoDate = seconds => new Intl.DateTimeFormat('en-CA', {timeZone: 'Africa/Cairo'}).format(new Date(seconds * 1000));
assert.equal(cairoDate(start), cairoDate(now), 'day start is today in Cairo');

// --- Fact collection is tenant-scoped ------------------------------------
const alpha = await collectProspectFacts(d1, 'alpha');
const beta = await collectProspectFacts(d1, 'beta');
assert.equal(alpha.businessName, 'Alpha Dental');
assert.equal(alpha.knowledgeCount, 2);
assert.equal(alpha.callsToday, 1, 'only calls since Cairo midnight are counted');
assert.equal(beta.callsToday, 1, 'beta counts its own call, not alpha rows');
assert.equal(alpha.zoho.crm, true);
assert.equal(alpha.channels.telegram, 'connected');
assert.equal(alpha.telegramLinked, true);
assert.equal(beta.telegramLinked, false);
assert.equal(alpha.confirmedBookings, 1);

// --- Generation, classification, dedupe ---------------------------------
const bank = buildProspectQuestions(alpha);
assert.equal(bank.contract, 'mizan.prospect-questions.v1');
assert.deepEqual(bank.pipeline, ['collect_facts', 'generate', 'classify', 'dedupe', 'summarize_coverage']);
assert.equal(new Set(bank.questions.map(question => question.id)).size, bank.questions.length, 'ids are unique');
const find = (persona, topic, language = 'ar') => bank.questions.find(question => question.persona === persona && question.topic === topic && question.language === language);
assert.equal(find('visitor', 'working_hours').expectation, 'answerable');
assert.equal(find('visitor', 'working_hours').question.includes('Alpha Dental'), true, 'the tenant name is used');
assert.equal(find('visitor', 'working_hours', 'en').question.includes('Alpha Dental'), true, 'English variant exists');
assert.equal(find('customer', 'request_status').expectation, 'needs_data');
assert.equal(find('client', 'calls_today').expected_source, 'call_sessions');
assert.equal(find('client', 'telegram').expectation, 'answerable', 'linked Telegram makes the integration question answerable');
assert.equal(find('visitor', 'calls_today'), undefined, 'a visitor is not asked about internal call totals');
assert.equal(find('visitor', 'booking').expectation, 'answerable', 'a confirmed booking path exists');

const betaBank = buildProspectQuestions(beta);
for (const question of betaBank.questions) {
  assert.equal(/Alpha|alpha/i.test(question.question), false, 'no cross-tenant fact appears');
}
assert.equal(betaBank.questions.find(question => question.persona === 'client' && question.topic === 'telegram').expectation, 'needs_data');

// Options are validated and bounded.
const limited = buildProspectQuestions(alpha, {personas: ['client'], languages: ['ar'], limit: 3});
assert.equal(limited.questions.length, 3);
assert.ok(limited.questions.every(question => question.persona === 'client' && question.language === 'ar'));
assert.throws(() => buildProspectQuestions(alpha, {personas: ['nobody']}), ProspectInputError);
assert.throws(() => buildProspectQuestions(alpha, {languages: ['fr']}), ProspectInputError);
assert.throws(() => buildProspectQuestions(alpha, {limit: 999}), ProspectInputError);

// Coverage reports totals per persona and the non-answerable gaps.
assert.equal(bank.coverage.by_persona.visitor.total, bank.questions.filter(question => question.persona === 'visitor').length);
assert.ok(bank.coverage.gaps.some(gap => gap.persona === 'customer' && gap.topic === 'request_status' && gap.expectation === 'needs_data'));

// --- HTTP surface: roles and tenant scope --------------------------------
const user = (id, tenantSlug, role) => ({id, tenantSlug, role, email: id + '@example.test'});
const post = async (who, body) => {
  const app = createWorkspaceApp(who);
  const response = await app.fetch(new Request('https://workspace.test/api/client/workspace/prospect-questions', {
    method: 'POST', headers: {Origin: 'https://workspace.test', 'Content-Type': 'application/json'}, body: JSON.stringify(body),
  }), {DB: d1}, {waitUntil() {}, passThroughOnException() {}});
  return {status: response.status, json: await response.json()};
};
const asAlpha = await post(user('ua', 'alpha', 'clinic_admin'), {personas: ['client'], languages: ['ar'], limit: 5});
assert.equal(asAlpha.status, 200);
assert.equal(asAlpha.json.tenant_scope, 'alpha');
assert.equal(asAlpha.json.questions.every(question => question.question.includes('Alpha Dental') || !question.question.includes('Beta')), true);
const asBeta = await post(user('uc', 'beta', 'clinic_admin'), {personas: ['client'], languages: ['ar']});
assert.equal(asBeta.json.tenant_scope, 'beta');
assert.equal(asBeta.json.questions.some(question => question.question.includes('Alpha')), false);
assert.equal((await post(user('ue', 'alpha', 'employee'), {})).status, 403, 'employees cannot read tenant-wide prospect facts');
assert.equal((await post(user('ua', 'alpha', 'clinic_admin'), {personas: ['nobody']})).status, 400);
assert.equal((await post(user('ua', 'alpha', 'clinic_admin'), {extra: true})).status, 400);

console.log('prospect questions: ok');
