import { clearSessionCookie, hashPassword, readCookie } from '../auth';
import { loginRateKey } from '../login-throttle';
import { smtpMailConfig, type MailTransportEnv } from '../mail/smtp-config';
import { validAddress, type Mailer } from '../mail/types';
import { InputError } from '../request-validation';
import { privateVoiceKey } from '../voice-access';

export interface AccountEnv extends MailTransportEnv {
  DB: D1Database;
  SESSION_SECRET: string;
  MIZAN_ACCOUNT_ORIGIN?: string;
}

const ENROLL_COOKIE = '__Host-mizan_enrollment';
const KEY_PATTERN = /^[a-f0-9]{64}$/u;
const LINK_TTL = 1800;
const ENROLL_TTL = 86400;
const randomKey = () => crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');

export function accountOrigin(env: AccountEnv) {
  try {
    const url = new URL(env.MIZAN_ACCOUNT_ORIGIN ?? '');
    if (url.origin !== env.MIZAN_ACCOUNT_ORIGIN) return null;
    return url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1') ? url.origin : null;
  } catch { return null; }
}

export function accountMailerConfigured(env: AccountEnv & MailTransportEnv) {
  return smtpMailConfig(env) !== null;
}

export function accountJson(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export function newPassword(value: unknown) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128 || !value.trim()) {
    throw new InputError('اكتب كلمة مرور من 12 إلى 128 حرفًا.');
  }
  return value;
}

export function normalizeEmail(value: unknown) {
  if (typeof value !== 'string' || !validAddress(value.trim())) throw new InputError('راجع البريد الإلكتروني.');
  return value.trim().toLowerCase();
}

export async function consumeAccountRate(env: AccountEnv, purpose: string, ip: string, identity: string) {
  const now = Math.floor(Date.now() / 1000);
  const limits = [['ip', ip, 20], ['identity', identity, 4]] as const;
  const queries = await Promise.all(limits.map(async ([type, value, limit]) => {
    const key = await loginRateKey('account:' + purpose + ':' + type, value);
    return env.DB.prepare(`INSERT INTO auth_login_attempts(attempt_key,failures,reset_at) VALUES (?,1,?)
      ON CONFLICT(attempt_key) DO UPDATE SET
        failures=CASE WHEN reset_at<=? THEN 1 ELSE failures+1 END,
        reset_at=CASE WHEN reset_at<=? THEN excluded.reset_at ELSE reset_at END
      WHERE reset_at<=? OR failures<?`).bind(key, now + 900, now, now, now, limit);
  }));
  if ((await env.DB.batch(queries)).some(result => result.meta.changes !== 1)) {
    throw new InputError('محاولات كثيرة. جرّب بعد قليل.', 429);
  }
}

export async function sendAccountLink(
  env: AccountEnv, request: Request, body: Record<string, unknown>,
  purpose: 'signup' | 'reset', mailer: Mailer,
) {
  const origin = accountOrigin(env);
  if (!origin || !accountMailerConfigured(env)) throw new InputError('إرسال روابط الحساب غير متاح حاليًا.', 503);
  const email = normalizeEmail(body.email);
  await consumeAccountRate(env, purpose, request.headers.get('CF-Connecting-IP') ?? 'unknown', email);
  const user = await env.DB.prepare('SELECT id FROM portal_users WHERE email=?').bind(email).first<{ id: string }>();
  if ((purpose === 'signup' && user) || (purpose === 'reset' && !user)) return accountJson({ accepted: true }, 202);

  const code = randomKey();
  const hash = await privateVoiceKey(env.SESSION_SECRET, 'account-link:' + purpose + ':' + code);
  await env.DB.prepare('INSERT INTO account_link_tokens(token_hash,purpose,email,user_id,expires_at) VALUES (?,?,?,?,unixepoch()+?)')
    .bind(hash, purpose, email, user?.id ?? null, LINK_TTL).run();
  const signup = purpose === 'signup';
  const link = origin + (signup ? '/signup#verify=' : '/reset-password#reset=') + code;
  const sent = await mailer.send({
    to: email,
    subject: signup ? 'تأكيد بريدك في ميزان' : 'استعادة كلمة مرور ميزان',
    text: (signup ? 'أكّد بريدك وأكمل اشتراك ميزان.' : 'استخدم الرابط لتعيين كلمة مرور جديدة لحساب ميزان.') +
      '\n\n' + link + '\n\nالرابط صالح لمدة 30 دقيقة.',
  });
  if (!sent.ok) {
    await env.DB.prepare('DELETE FROM account_link_tokens WHERE token_hash=?').bind(hash).run();
    console.warn('Mizan account mail was unavailable', { purpose, code: sent.code });
  }
  return accountJson({ accepted: true }, 202);
}

async function linkHash(env: AccountEnv, purpose: 'signup' | 'reset', value: unknown) {
  if (typeof value !== 'string' || !KEY_PATTERN.test(value)) throw new InputError('الرابط غير صالح أو انتهت صلاحيته.');
  return privateVoiceKey(env.SESSION_SECRET, 'account-link:' + purpose + ':' + value);
}

export async function verifySignup(env: AccountEnv, body: Record<string, unknown>) {
  const hash = await linkHash(env, 'signup', body.code);
  const session = randomKey();
  const access = await privateVoiceKey(env.SESSION_SECRET, 'account-enrollment:' + session);
  const [result] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO account_enrollments(session_hash,email,expires_at)
      SELECT ?,email,unixepoch()+? FROM account_link_tokens
      WHERE token_hash=? AND purpose='signup' AND consumed_at IS NULL AND expires_at>unixepoch()`).bind(access, ENROLL_TTL, hash),
    env.DB.prepare(`UPDATE account_link_tokens SET consumed_at=unixepoch()
      WHERE token_hash=? AND purpose='signup' AND consumed_at IS NULL AND expires_at>unixepoch()`).bind(hash),
  ]);
  if (result.meta.changes !== 1) throw new InputError('الرابط غير صالح أو انتهت صلاحيته.');
  return accountJson({ verified: true }, 200, {
    'Set-Cookie': ENROLL_COOKIE + '=' + session + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + ENROLL_TTL,
  });
}

export async function enrollmentEmail(env: AccountEnv, request: Request) {
  const session = readCookie(request, ENROLL_COOKIE);
  if (!session || !KEY_PATTERN.test(session)) throw new InputError('أكّد بريدك أولًا.', 401);
  const hash = await privateVoiceKey(env.SESSION_SECRET, 'account-enrollment:' + session);
  const row = await env.DB.prepare('SELECT email FROM account_enrollments WHERE session_hash=? AND expires_at>unixepoch()')
    .bind(hash).first<{ email: string }>();
  if (!row) throw new InputError('انتهت جلسة التسجيل. اطلب رابط تأكيد جديد.', 401);
  return row.email;
}

export async function resetAccountPassword(env: AccountEnv, body: Record<string, unknown>) {
  const hash = await linkHash(env, 'reset', body.code);
  const password = newPassword(body.password);
  const row = await env.DB.prepare(`SELECT user_id,email FROM account_link_tokens
    WHERE token_hash=? AND purpose='reset' AND consumed_at IS NULL AND expires_at>unixepoch()`)
    .bind(hash).first<{ user_id: string; email: string }>();
  if (!row) throw new InputError('الرابط غير صالح أو انتهت صلاحيته.');

  const valid = `EXISTS(SELECT 1 FROM account_link_tokens
    WHERE token_hash=? AND purpose='reset' AND consumed_at IS NULL AND expires_at>unixepoch())`;
  const revision = crypto.randomUUID();
  const [updated] = await env.DB.batch([
    env.DB.prepare(`UPDATE portal_users SET password_hash=? WHERE id=? AND email=? AND ${valid}`)
      .bind(await hashPassword(password), row.user_id, row.email, hash),
    env.DB.prepare(`INSERT INTO account_session_revisions(user_id,revision)
      SELECT id,? FROM portal_users WHERE id=? AND email=? AND ${valid}
      ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision`).bind(revision, row.user_id, row.email, hash),
    env.DB.prepare(`UPDATE account_link_tokens SET consumed_at=unixepoch()
      WHERE purpose='reset' AND user_id=? AND consumed_at IS NULL AND EXISTS(
        SELECT 1 FROM account_session_revisions WHERE user_id=? AND revision=?)`).bind(row.user_id, row.user_id, revision),
  ]);
  if (updated.meta.changes !== 1) throw new InputError('الرابط غير صالح أو انتهت صلاحيته.');
  return accountJson({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() });
}

export function cleanAccountLinks(db: D1Database) {
  return db.batch([
    db.prepare('DELETE FROM account_link_tokens WHERE expires_at<unixepoch()'),
    db.prepare('DELETE FROM account_enrollments WHERE expires_at<unixepoch()'),
  ]);
}
