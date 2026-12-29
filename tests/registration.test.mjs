// Acceptance verification for independent email registration.
// Uses the real schema.sql + migration files in in-memory SQLite (node:sqlite)
// and the real TypeScript modules bundled with esbuild.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {build} from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const ORIGIN = 'https://mizanconsult.com';
const SECRET = 'test-session-secret-0123456789abcdef';

const schema = fs.readFileSync(root + 'schema.sql', 'utf8');
const migrations = fs.readdirSync(root).filter(name => /^migration-0\d+\.sql$/.test(name)).sort()
  .map(name => fs.readFileSync(root + name, 'utf8'));

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  for (const migration of migrations) db.exec(migration);
  return db;
}

function d1For(db) {
  return {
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
}

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/lib/registration.ts';
      export * from './src/lib/entitlements.ts';
      export { hashPassword, verifyPassword, createSessionResponse, getSessionUser, canAccessTenant } from './src/lib/auth.ts';
      export { sendAccountLink, resetAccountPassword } from './src/lib/subscriptions/accounts.ts';
      export { reserveVoiceCall } from './src/lib/voice-access.ts';
    `,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

function envFor(db) {
  return {
    DB: d1For(db), SESSION_SECRET: SECRET, MIZAN_ACCOUNT_ORIGIN: ORIGIN,
    MIZAN_SMTP_HOST: 'smtp.example.net', MIZAN_SMTP_USER: 'no-reply@mizanconsult.com', MIZAN_SMTP_PASSWORD: 'test-password',
    MIZAN_MAIL_FROM: 'no-reply@mizanconsult.com',
  };
}

function requestFor(ip = '203.0.113.7') {
  return new Request(ORIGIN + '/api/public/register', {method: 'POST', headers: {'CF-Connecting-IP': ip}});
}

function mailer() {
  const sent = [];
  return {sent, async send(message) { sent.push(message); return {ok: true}; }};
}

const codeFrom = (message, kind = 'verify') => new RegExp('#' + kind + '=([a-f0-9]{64})').exec(message.text)?.[1];

async function register(env, mail, email, password = 'correct horse battery', ip = '203.0.113.7') {
  const response = await mod.registerAccount(env, requestFor(ip), {email, password}, mail);
  assert.equal(response.status, 202);
  return mail.sent.at(-1);
}

test('registration creates a verified account with no commercial entitlement', async () => {
  const db = freshDb();
  const env = envFor(db);
  const mail = mailer();
  await register(env, mail, 'new@example.test');
  assert.equal(mail.sent.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM portal_users').get().n, 0, 'account must not exist before verification');

  const verified = await mod.verifyRegistration(env, {code: codeFrom(mail.sent[0])});
  assert.equal(verified.status, 200);
  assert.equal((await verified.json()).verified, true);

  const user = db.prepare('SELECT * FROM portal_users WHERE email=?').get('new@example.test');
  assert.ok(user);
  assert.equal(user.role, 'clinic_admin');
  assert.equal(await mod.verifyPassword('correct horse battery', user.password_hash), true);
  const tenant = db.prepare('SELECT * FROM tenants WHERE slug=?').get(user.tenant_slug);
  assert.equal(tenant.plan_tier, 'self_serve');
  assert.ok(['trial', 'active'].includes(tenant.status));
  for (const table of ['tenant_subscriptions', 'subscription_checkouts', 'tenant_api_keys', 'tenant_billing']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'subscription_checkouts' ? 'email' : 'tenant_slug'}=?`)
      .get(table === 'subscription_checkouts' ? 'new@example.test' : user.tenant_slug).n, 0, table + ' must stay empty');
  }
});

test('duplicate registration is answered generically and sends no second email', async () => {
  const db = freshDb();
  const env = envFor(db);
  const mail = mailer();
  await register(env, mail, 'dup@example.test');
  await mod.verifyRegistration(env, {code: codeFrom(mail.sent[0])});
  const sentBefore = mail.sent.length;
  const response = await mod.registerAccount(env, requestFor(), {email: 'dup@example.test', password: 'another long password'}, mail);
  assert.equal(response.status, 202);
  assert.equal(mail.sent.length, sentBefore);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM portal_users WHERE email=?').get('dup@example.test').n, 1);
});

test('verification tokens are single-use and reject invalid or expired links', async () => {
  const db = freshDb();
  const env = envFor(db);
  const mail = mailer();
  await assert.rejects(() => mod.verifyRegistration(env, {code: 'not-a-token'}), /الرابط|link/);
  await register(env, mail, 'expiry@example.test');
  const first = codeFrom(mail.sent.at(-1));
  db.prepare('UPDATE account_registrations SET expires_at=unixepoch()-60').run();
  await assert.rejects(() => mod.verifyRegistration(env, {code: first}), /الرابط|link/);

  await register(env, mail, 'expiry@example.test');
  const second = codeFrom(mail.sent.at(-1));
  assert.equal((await mod.verifyRegistration(env, {code: second})).status, 200);
  await assert.rejects(() => mod.verifyRegistration(env, {code: second}), /الرابط|link/);
});

test('registration is rate limited per email', async () => {
  const db = freshDb();
  const env = envFor(db);
  const mail = mailer();
  for (let i = 0; i < 4; i++) await register(env, mail, 'limit@example.test', 'long enough password');
  await assert.rejects(
    () => mod.registerAccount(env, requestFor(), {email: 'limit@example.test', password: 'long enough password'}, mail),
    error => error.status === 429,
  );
});

test('identity is isolated per tenant and does not grant paid voice access', async () => {
  const db = freshDb();
  const env = envFor(db);
  const mail = mailer();
  await register(env, mail, 'a@example.test', 'password for a user');
  await mod.verifyRegistration(env, {code: codeFrom(mail.sent[0])});
  await register(env, mail, 'b@example.test', 'password for b user', '198.51.100.9');
  await mod.verifyRegistration(env, {code: codeFrom(mail.sent[1])});
  const a = db.prepare('SELECT * FROM portal_users WHERE email=?').get('a@example.test');
  const b = db.prepare('SELECT * FROM portal_users WHERE email=?').get('b@example.test');
  assert.notEqual(a.tenant_slug, b.tenant_slug);
  const sessionA = {id: a.id, email: a.email, role: a.role, tenantSlug: a.tenant_slug};
  assert.equal(mod.canAccessTenant(sessionA, a.tenant_slug), true);
  assert.equal(mod.canAccessTenant(sessionA, b.tenant_slug), false);
  assert.equal(await mod.tenantEntitled(env.DB, a.tenant_slug), false);
  assert.equal(await mod.reserveVoiceCall(env.DB, a.tenant_slug, 'ip-key-a2', 1, ORIGIN, SECRET, 10, undefined, true), null,
    'self-serve voice calls require a paid subscription');

  db.prepare("INSERT INTO tenants(id,slug,name,status,plan_tier) VALUES('c_pilot','pilot','Pilot','active','pilot_14d')").run();
  assert.equal(await mod.tenantEntitled(env.DB, 'pilot'), true, 'approved plans keep their existing access');
  assert.ok(await mod.reserveVoiceCall(env.DB, 'pilot', 'ip-key-pilot', 1, ORIGIN, SECRET));
});

test('sessions are signed, bound to the account revision and invalidated by password reset', async () => {
  const db = freshDb();
  const env = envFor(db);
  const mail = mailer();
  await register(env, mail, 'session@example.test', 'old password is long');
  await mod.verifyRegistration(env, {code: codeFrom(mail.sent[0])});
  const user = db.prepare('SELECT * FROM portal_users WHERE email=?').get('session@example.test');
  const sessionUser = {id: user.id, email: user.email, role: user.role, tenantSlug: user.tenant_slug};
  const cookie = await mod.createSessionResponse(sessionUser, env);
  const withCookie = token => new Request(ORIGIN + '/', {headers: {Cookie: token}});
  const token = cookie.split(';')[0];
  assert.equal((await mod.getSessionUser(withCookie(token), env)).email, 'session@example.test');
  assert.equal(await mod.getSessionUser(withCookie(token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a')), env), null);

  const resetMail = mailer();
  await mod.sendAccountLink(env, requestFor(), {email: 'session@example.test'}, 'reset', resetMail);
  assert.equal(resetMail.sent.length, 1);
  const reset = await mod.resetAccountPassword(env, {code: codeFrom(resetMail.sent[0], 'reset'), password: 'new password is long'});
  assert.equal(reset.status, 200);
  const updated = db.prepare('SELECT password_hash FROM portal_users WHERE id=?').get(user.id);
  assert.equal(await mod.verifyPassword('old password is long', updated.password_hash), false);
  assert.equal(await mod.verifyPassword('new password is long', updated.password_hash), true);
  assert.equal(await mod.getSessionUser(withCookie(token), env), null, 'pre-reset session must be rejected');
});
