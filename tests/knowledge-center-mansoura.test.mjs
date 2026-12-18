// Focused verification for the Knowledge Center Mansoura tenant:
// profile validation, idempotent provisioning, knowledge isolation and
// idempotent inquiry capture. Runs on the real schema + migrations in memory.
// No model, provider or live channel is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {parseTenantProfile, provisionTenant, provisionTenantStatements, statementsToSql, TenantProfileError} from '../src/lib/tenant-provisioning.ts';
import {createTenant, tenantCreationStatements} from '../src/lib/tenant-creation.ts';
import {getTenantKnowledge} from '../src/lib/tenant.ts';
import {renderAccountBlock} from '../src/lib/mizan-persona.ts';
import {searchTenantKnowledge} from '../src/lib/company-tools.ts';
import {registerBusinessRequest} from '../src/lib/business-core.ts';

const root = new URL('..', import.meta.url).pathname;
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(root + 'schema.sql', 'utf8'));
for (const file of fs.readdirSync(root).filter(name => /^migration-[\w-]+\.sql$/u.test(name)).sort()) db.exec(fs.readFileSync(root + file, 'utf8'));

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

const raw = JSON.parse(fs.readFileSync(root + 'tenants/knowledge-center-mansoura/profile.json', 'utf8'));
const profile = parseTenantProfile(raw);
assert.equal(profile.slug, 'knowledge-center-mansoura');
assert.equal(profile.industry, 'education');
assert.equal(profile.locale.default, 'ar-EG');
const verified = profile.knowledge.filter(entry => entry.status === 'verified');
const pending = profile.knowledge.filter(entry => entry.status !== 'verified');
assert.ok(verified.length >= 10, 'the profile has sourced knowledge');
assert.ok(profile.pending_owner_confirmation.length >= 5, 'missing information is tracked, not invented');
for (const entry of verified) assert.ok(entry.sources.length > 0, entry.id + ' has a source');

// Invalid profiles fail closed.
assert.throws(() => parseTenantProfile({...raw, contract: 'other'}), TenantProfileError);
assert.throws(() => parseTenantProfile({...raw, slug: 'Bad Slug'}), TenantProfileError);
assert.throws(() => parseTenantProfile({...raw, knowledge: [{id: 'x', category: 'c', status: 'verified', text: 't', sources: []}]}), TenantProfileError);
assert.throws(() => parseTenantProfile({...raw, knowledge: [verified[0], verified[0]]}), TenantProfileError);

// Other tenants with their own private knowledge.
db.exec(`
INSERT INTO tenants(id,slug,name,status) VALUES('c_mizan-hq','mizan-hq','Mizan HQ','active'),('c_alpha','alpha','Alpha','active');
INSERT INTO tenant_knowledge(id,tenant_slug,category,faq_text) VALUES
 ('owner-secret','mizan-hq','private','سر المالك لا يظهر لأي منشأة'),
 ('alpha-secret','alpha','private','سر منشأة ألفا');
`);

const report = await provisionTenant(d1, profile);
assert.equal(report.tenant, 'created');
assert.equal(report.tenant_id, 'c_knowledge-center-mansoura');
assert.equal(report.voice_config, 'created');
assert.equal(report.knowledge.verified, verified.length);
assert.equal(report.knowledge.imported, verified.length);
assert.equal(report.knowledge.pending, pending.length);
assert.equal(report.knowledge.drifted, 0);

const tenant = db.prepare('SELECT id,slug,name,industry,status,plan_tier,max_concurrent_sessions FROM tenants WHERE slug = ?').get(profile.slug);
assert.equal(tenant.id, 'c_knowledge-center-mansoura');
assert.equal(tenant.name, 'Knowledge Center Mansoura');
assert.equal(tenant.industry, 'education');
assert.equal(tenant.status, 'active');
const voice = db.prepare('SELECT system_prompt FROM tenant_voice_config WHERE tenant_slug = ?').get(profile.slug);
assert.equal(voice.system_prompt, '', 'no tenant prompt override is written');
const centerKnowledge = () => db.prepare('SELECT id,faq_text FROM tenant_knowledge WHERE tenant_slug = ?').all(profile.slug);
assert.equal(centerKnowledge().length, verified.length);
assert.ok(centerKnowledge().every(row => row.id.startsWith('kc-knowledge-center-mansoura-')));

// The provisioning path is the normal tenant creation path, not a parallel one:
// the same statements the admin API builds (including voice_id) create the center.
const canonicalInput = {
  slug: profile.slug, name: profile.name, industry: profile.industry, domain: profile.domain,
  status: profile.status, plan_tier: profile.plan_tier, max_concurrent_sessions: profile.max_concurrent_sessions,
  theme_color: profile.theme_color, logo_url: profile.logo_url, system_prompt: '',
};
assert.deepEqual(provisionTenantStatements(profile).slice(0, 2), tenantCreationStatements(canonicalInput, {idempotent: true}));

// A tenant created the usual way has the same structure and behaves the same.
await createTenant(d1, {slug: 'ordinary-business', name: 'Ordinary Business', industry: 'general', system_prompt: ''});
const tenantColumns = 'status, plan_tier, max_concurrent_sessions, theme_color';
assert.deepEqual(
  {...db.prepare(`SELECT ${tenantColumns} FROM tenants WHERE slug = ?`).get(profile.slug)},
  {...db.prepare(`SELECT ${tenantColumns} FROM tenants WHERE slug = ?`).get('ordinary-business')},
);
const voiceColumns = 'system_prompt, tenant_customization, voice_id, allow_medical_advice, ttl_seconds';
assert.deepEqual(
  {...db.prepare(`SELECT ${voiceColumns} FROM tenant_voice_config WHERE tenant_slug = ?`).get(profile.slug)},
  {...db.prepare(`SELECT ${voiceColumns} FROM tenant_voice_config WHERE tenant_slug = ?`).get('ordinary-business')},
);
const listed = db.prepare('SELECT slug FROM tenants ORDER BY created_at DESC').all().map(row => row.slug);
assert.ok(listed.includes(profile.slug) && listed.includes('ordinary-business'), 'both tenants appear in the same list');

// Idempotent creation keeps an owner-edited voice configuration.
db.prepare('UPDATE tenant_voice_config SET voice_id = ? WHERE tenant_slug = ?').run('ownerVoice123456', profile.slug);
await createTenant(d1, canonicalInput, {idempotent: true});
assert.equal(db.prepare('SELECT voice_id FROM tenant_voice_config WHERE tenant_slug = ?').get(profile.slug).voice_id, 'ownerVoice123456');

// Rerun imports nothing twice and keeps everything.
const again = await provisionTenant(d1, profile);
assert.equal(again.tenant, 'existing');
assert.equal(again.voice_config, 'existing');
assert.equal(again.knowledge.imported, 0);
assert.equal(again.knowledge.existing, verified.length);
assert.equal(centerKnowledge().length, verified.length);

// An owner-edited entry is preserved and reported as drifted, not overwritten.
db.prepare('UPDATE tenant_knowledge SET faq_text = ? WHERE id = ?').run('نص عدله المالك', 'kc-knowledge-center-mansoura-phone-posts');
const third = await provisionTenant(d1, profile);
assert.equal(third.knowledge.drifted, 1);
assert.equal(third.knowledge.imported, 0);
assert.equal(db.prepare('SELECT faq_text FROM tenant_knowledge WHERE id = ?').get('kc-knowledge-center-mansoura-phone-posts').faq_text, 'نص عدله المالك');

// Isolation: the center only sees its own knowledge, in both read paths.
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tenant_knowledge WHERE tenant_slug = 'mizan-hq'").get().n, 1);
assert.deepEqual(await searchTenantKnowledge(d1, profile.slug, 'سر'), []);
assert.equal((await searchTenantKnowledge(d1, 'mizan-hq', 'سر المالك')).length, 1);
const knowledge = await getTenantKnowledge(profile.slug, {DB: d1});
const block = renderAccountBlock({businessName: 'Knowledge Center Mansoura', status: 'active', knowledge: Object.values(knowledge)});
assert.match(block, /Knowledge Center Mansoura/u);
assert.doesNotMatch(block, /سر المالك|سر منشأة ألفا/u);

// Grounding: published facts are retrievable, unpublished ones are absent.
const asks = async query => (await searchTenantKnowledge(d1, profile.slug, query)).length;
assert.ok(await asks('إعدادي') >= 1, 'stages are grounded');
assert.ok(await asks('رياضيات') >= 1, 'subjects are grounded');
assert.ok(await asks('محمد عبد المعطي') >= 1, 'the public teacher entry is grounded');
assert.ok(await asks('تسجيل') >= 1, 'the registration path is grounded');
assert.ok(await asks('قناة السويس') >= 1, 'the location is grounded');
const storedFaqs = centerKnowledge().map(row => row.faq_text);
for (const [query, why] of [['سعر', 'price'], ['خصم', 'offer']]) {
  const hits = await searchTenantKnowledge(d1, profile.slug, query);
  assert.ok(hits.every(hit => storedFaqs.includes(hit.faq)), `no ${why} is invented: only stored facts match`);
}
assert.equal(await asks('ميعاد مجموعة الصف الثالث'), 0, 'no detailed group schedule is invented');

// The same statements drive the SQL-script path used by the CLI.
const script = statementsToSql(provisionTenantStatements(profile));
assert.match(script, /INSERT INTO tenants/u);
assert.match(script, /ON CONFLICT\(slug\) DO NOTHING/u);
assert.match(script, /INSERT OR IGNORE INTO tenant_knowledge/u);
assert.equal((script.match(/INSERT OR IGNORE INTO tenant_knowledge/gu) ?? []).length, verified.length);

// Inquiry capture: one logical request, one record; retries return the first id.
const env = {DB: d1, CONTACT_ENC_KEY: 'ab'.repeat(32)};
// An incomplete inquiry is refused rather than stored with a blank subject.
assert.equal((await registerBusinessRequest(env, profile.slug, {subject: ' ', kind: 'request'})).ok, false);
const first = await registerBusinessRequest(env, profile.slug, {subject: 'استفسار عن مجموعة الصف الثالث الإعدادي', message: 'عايز أسجل', kind: 'request', idempotencyKey: 'conv-1|group-3-prep'});
const retry = await registerBusinessRequest(env, profile.slug, {subject: 'استفسار عن مجموعة الصف الثالث الإعدادي', message: 'عايز أسجل', kind: 'request', idempotencyKey: 'conv-1|group-3-prep'});
assert.equal(first.ok, true);
assert.equal(first.id, retry.id);
const countForCenter = () => db.prepare("SELECT COUNT(*) AS n FROM client_queries WHERE tenant_id = ?").get(profile.slug).n;
assert.equal(countForCenter(), 1, 'a retry never duplicates the inquiry');
const distinct = await registerBusinessRequest(env, profile.slug, {subject: 'استفسار تاني', kind: 'request'});
assert.notEqual(distinct.id, first.id, 'without a key the existing behavior is unchanged');
assert.equal(countForCenter(), 2);
assert.equal(db.prepare('SELECT tenant_id FROM client_queries WHERE id = ?').get(first.id).tenant_id, profile.slug);

console.log('knowledge center mansoura: ok');
