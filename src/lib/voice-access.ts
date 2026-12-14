/** Public voice admission: signed single-use tickets plus atomic D1 capacity/budgets. */
import {usageSettlementStatement} from './billing';
export const MAX_CALL_SECONDS = 25 * 60;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const enc = new TextEncoder();
const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (data: string) => Uint8Array.from(atob(data.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function key(secret: string) {
  if (!secret || secret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters');
  return crypto.subtle.importKey('raw', enc.encode(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign','verify']);
}
export async function privateVoiceKey(secret: string, value: string): Promise<string> {
  return b64(new Uint8Array(await crypto.subtle.sign('HMAC', await key(secret), enc.encode(`voice-ip:v1:${value}`))));
}
export interface DeviceAdmission { id: string; version: number }
export interface CallTicket { slug: string; sessionId: string; origin: string; exp: number; device?: DeviceAdmission }
export async function signCallTicket(ticket: CallTicket, secret: string): Promise<string> {
  const payload = b64(enc.encode(JSON.stringify(ticket)));
  const signature = await crypto.subtle.sign('HMAC', await key(secret), enc.encode(`voice-call:v1:${payload}`));
  return `${payload}.${b64(new Uint8Array(signature))}`;
}
export async function verifyCallTicket(token: string, secret: string, slug: string, sessionId: string, origin: string): Promise<boolean> {
  return !!await readCallTicket(token, secret, slug, sessionId, origin);
}
export async function readCallTicket(token: string, secret: string, slug: string, sessionId: string, origin: string): Promise<CallTicket | null> {
  try {
    if (token.length > 2048) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    if (!await crypto.subtle.verify('HMAC', await key(secret), unb64(parts[1]), enc.encode(`voice-call:v1:${parts[0]}`))) return null;
    const t: CallTicket = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
    const now = Math.floor(Date.now()/1000);
    if (t.device !== undefined && (!t.device || !/^dv_[0-9a-f-]{36}$/u.test(t.device.id) || !Number.isSafeInteger(t.device.version))) return null;
    return t.slug === slug && t.sessionId === sessionId && t.origin === origin && t.exp > now && t.exp <= now + 60 ? t : null;
  } catch { return null; }
}
/** Separate-purpose token: closing a call must not authorize opening one. */
async function signEndTicket(ticket:CallTicket,secret:string):Promise<string> {
 const payload=b64(enc.encode(JSON.stringify(ticket)));
 const signature=await crypto.subtle.sign('HMAC',await key(secret),enc.encode(`voice-end:v1:${payload}`));
 return `${payload}.${b64(new Uint8Array(signature))}`;
}
export async function verifyEndTicket(token:string,secret:string,slug:string,sessionId:string,origin:string):Promise<boolean> {
 try {
  if(token.length>2048)return false;
  const parts=token.split('.');if(parts.length!==2)return false;
  if(!await crypto.subtle.verify('HMAC',await key(secret),unb64(parts[1]),enc.encode(`voice-end:v1:${parts[0]}`)))return false;
  const t:CallTicket=JSON.parse(new TextDecoder().decode(unb64(parts[0]))),now=Math.floor(Date.now()/1000);
  return t.slug===slug && t.sessionId===sessionId && t.origin===origin && Number.isSafeInteger(t.exp) && t.exp>now && t.exp<=now+MAX_CALL_SECONDS+120;
 }catch{return false;}
}
export async function reserveVoiceCall(db: D1Database, slug: string, ipKey: string, max: number, origin: string, secret: string,
  ipHourlyLimit = 10, device?: DeviceAdmission, selfServe = false, ipDailyLimit: number | null = 20, enforceEntitlement = false) {
  const now = Math.floor(Date.now()/1000), sessionId = crypto.randomUUID();
  // One SQLite statement serializes concurrent requests. Reservations count before DO creation.
  const subscription = selfServe ? await db.prepare('SELECT paid_start FROM tenant_subscriptions WHERE tenant_slug=? AND paid_until>?')
    .bind(slug, now).first<{ paid_start: number }>() : null;
  if (selfServe && !subscription) return null;
  const period = subscription ? 'paid:' + subscription.paid_start : new Date(now*1000).toISOString().slice(0,7);
  const results = await db.batch([db.prepare(`INSERT INTO voice_admissions
    (session_id, tenant_slug, ip_key, created_at, expires_at, state)
    SELECT ?, ?, ?, ?, ?, 'reserved'
    WHERE (SELECT COUNT(*) FROM voice_admissions WHERE tenant_slug = ? AND expires_at > ? AND state IN ('reserved','connected')) < ?
      AND (SELECT COUNT(*) FROM voice_admissions WHERE tenant_slug = ? AND created_at > ?) < 60
      AND (SELECT COUNT(*) FROM voice_admissions WHERE ip_key = ? AND created_at > ?) < ?
      ${ipDailyLimit === null ? '' : 'AND (SELECT COUNT(*) FROM voice_admissions WHERE ip_key = ? AND created_at > ?) < ?'}
      AND EXISTS(SELECT 1 FROM tenants WHERE slug = ? AND status <> 'suspended')
      ${enforceEntitlement ? `AND EXISTS(SELECT 1 FROM tenant_entitlements WHERE tenant_slug=? AND product='voice'
        AND revision=(SELECT MAX(revision) FROM tenant_entitlements WHERE tenant_slug=? AND product='voice')
        AND state='active' AND unixepoch(valid_from) <= ?
        AND (valid_until IS NULL OR unixepoch(valid_until) > ?)
        AND json_type(limits_json,'$.voice_seconds')='integer' AND json_extract(limits_json,'$.voice_seconds') > 0
        AND json_type(limits_json,'$.concurrent_calls')='integer' AND json_extract(limits_json,'$.concurrent_calls') >= ?
        AND json_extract(limits_json,'$.voice_seconds') > COALESCE((SELECT SUM(CASE WHEN started_at IS NULL AND expires_at<=? THEN 0
            ELSE COALESCE(used_seconds,reserved_seconds) END) FROM usage_reservations WHERE tenant_slug=? AND period=?),0)
        AND (SELECT COUNT(*) FROM voice_admissions WHERE tenant_slug=? AND expires_at > ? AND state IN ('reserved','connected'))
          < json_extract(limits_json,'$.concurrent_calls'))` : ''}
      ${device ? `AND EXISTS(SELECT 1 FROM voice_devices WHERE id=? AND tenant_slug=? AND status='active' AND COALESCE(rotated_at,created_at)=?)
        AND NOT EXISTS(SELECT 1 FROM voice_admissions WHERE ip_key=? AND expires_at>? AND state IN ('reserved','connected'))` : ''}
      ${subscription ? 'AND EXISTS(SELECT 1 FROM tenant_subscriptions WHERE tenant_slug=? AND paid_start=? AND paid_until>?)' : ''}
      AND ((SELECT monthly_seconds FROM tenant_billing WHERE tenant_slug=?) IS NULL OR
        COALESCE((SELECT max_call_seconds FROM tenant_billing WHERE tenant_slug=?),1500) +
        COALESCE((SELECT SUM(CASE WHEN started_at IS NULL AND expires_at<=? THEN 0 ELSE COALESCE(used_seconds,reserved_seconds) END)
          FROM usage_reservations WHERE tenant_slug=? AND period=?),0)
        <= (SELECT monthly_seconds FROM tenant_billing WHERE tenant_slug=?))`)
    .bind(sessionId,slug,ipKey,now,now+60,slug,now,max,slug,now-3600,ipKey,now-3600,ipHourlyLimit,
      ...(ipDailyLimit === null ? [] : [ipKey,now-86400,ipDailyLimit]),
      slug,
      ...(enforceEntitlement ? [slug,slug,now,now,1,now,slug,period,slug,now] : []),
      ...(device ? [device.id,slug,device.version,ipKey,now] : []),
      ...(subscription ? [slug,subscription.paid_start,now] : []),slug,slug,now,slug,period,slug),
    db.prepare(`INSERT INTO usage_reservations(session_id,tenant_slug,period,reserved_seconds,rate_piasters,started_at,admitted_at,expires_at)
      SELECT session_id,tenant_slug,?,COALESCE((SELECT max_call_seconds FROM tenant_billing WHERE tenant_slug=?),1500),
      COALESCE((SELECT rate_piasters_per_minute FROM tenant_billing WHERE tenant_slug=?),0),NULL,created_at,expires_at
      FROM voice_admissions WHERE session_id=? AND tenant_slug=? AND state='reserved'`)
      .bind(period,slug,slug,sessionId,slug)]);
  if (results[0].meta.changes !== 1) return null;
  return { sessionId, token: await signCallTicket({slug,sessionId,origin,exp:now+60,...(device ? {device} : {})},secret), expiresIn:60,
    endToken:await signEndTicket({slug,sessionId,origin,exp:now+MAX_CALL_SECONDS+120},secret) };
}
export async function claimVoiceCall(db: D1Database, slug: string, sessionId: string, device?: DeviceAdmission, selfServe = false): Promise<boolean> {
  const now = Math.floor(Date.now()/1000);
  const results = await db.batch([db.prepare(`UPDATE voice_admissions SET state = 'connected', expires_at = ? +
    COALESCE((SELECT reserved_seconds FROM usage_reservations WHERE session_id=? AND tenant_slug=?),1500)
    WHERE session_id = ? AND tenant_slug = ? AND state = 'reserved' AND expires_at > ?
    ${device ? `AND ip_key=? AND EXISTS(SELECT 1 FROM voice_devices WHERE id=? AND tenant_slug=? AND status='active' AND COALESCE(rotated_at,created_at)=?)` : `AND ip_key NOT LIKE 'device:%'`}
    ${selfServe ? 'AND EXISTS(SELECT 1 FROM tenant_subscriptions WHERE tenant_slug=? AND paid_until>?)' : ''}`)
    .bind(now,sessionId,slug,sessionId,slug,now,...(device ? [`device:${device.id}`,device.id,slug,device.version] : []),
      ...(selfServe ? [slug,now] : [])),
    db.prepare(`UPDATE usage_reservations SET started_at=?,expires_at=(SELECT expires_at FROM voice_admissions WHERE session_id=? AND tenant_slug=?)
      WHERE session_id=? AND tenant_slug=? AND started_at IS NULL AND settled_at IS NULL
      AND EXISTS(SELECT 1 FROM voice_admissions WHERE session_id=? AND tenant_slug=? AND state='connected')`)
      .bind(now,sessionId,slug,sessionId,slug,sessionId,slug)]);
  return results[0].meta.changes === 1;
}
/** Only release an unanswered device reservation. The connected agent owns settlement. */
export async function releaseReservedVoiceCall(db: D1Database, slug: string, sessionId: string) {
  const now = Math.floor(Date.now()/1000);
  await db.batch([
    db.prepare(`UPDATE voice_admissions SET state='closed',expires_at=MIN(expires_at,?) WHERE session_id=? AND tenant_slug=? AND state='reserved'`).bind(now,sessionId,slug),
    db.prepare(`UPDATE usage_reservations SET used_seconds=0,settled_at=? WHERE session_id=? AND tenant_slug=? AND started_at IS NULL AND settled_at IS NULL
      AND EXISTS(SELECT 1 FROM voice_admissions WHERE session_id=? AND tenant_slug=? AND state='closed')`).bind(now,sessionId,slug,sessionId,slug),
  ]);
}
export async function releaseVoiceCall(db: D1Database, slug: string, sessionId: string, endedAt=Math.floor(Date.now()/1000)) {
  await db.batch([
    db.prepare(`UPDATE voice_admissions SET state='closed',expires_at=MIN(expires_at,?) WHERE session_id=? AND tenant_slug=?`).bind(endedAt,sessionId,slug),
    db.prepare(`UPDATE call_sessions SET call_status='completed',ended_at=MAX(started_at,?) WHERE id=? AND tenant_slug=? AND ended_at IS NULL`).bind(endedAt,sessionId,slug),
    usageSettlementStatement(db,slug,sessionId,endedAt)
  ]);
}
/** Recover lost closes without deleting call history or reconciliation ledgers. */
export async function cleanupVoiceCalls(db:D1Database) {
 return db.batch([
  db.prepare(`UPDATE call_sessions SET call_status='abandoned',ended_at=MAX(started_at,MIN(unixepoch(),
    COALESCE((SELECT a.expires_at FROM voice_admissions a WHERE a.session_id=call_sessions.id AND a.tenant_slug=call_sessions.tenant_slug),started_at+1800)))
    WHERE call_status='active' AND ended_at IS NULL AND (
      EXISTS(SELECT 1 FROM voice_admissions a WHERE a.session_id=call_sessions.id AND a.tenant_slug=call_sessions.tenant_slug AND (a.state='closed' OR a.expires_at<=unixepoch()))
      OR (started_at<=unixepoch()-1800 AND NOT EXISTS(SELECT 1 FROM voice_admissions a WHERE a.session_id=call_sessions.id AND a.tenant_slug=call_sessions.tenant_slug AND a.state='connected' AND a.expires_at>unixepoch())))`),
  db.prepare(`UPDATE voice_admissions SET state='closed',expires_at=MIN(expires_at,unixepoch()) WHERE state!='closed' AND
    (expires_at<=unixepoch() OR EXISTS(SELECT 1 FROM call_sessions s WHERE s.id=voice_admissions.session_id AND s.tenant_slug=voice_admissions.tenant_slug AND s.ended_at IS NOT NULL))`),
  db.prepare(`UPDATE usage_reservations SET used_seconds=CASE
    WHEN started_at IS NULL OR NOT EXISTS(SELECT 1 FROM call_sessions s WHERE s.id=usage_reservations.session_id AND s.tenant_slug=usage_reservations.tenant_slug) THEN 0
    ELSE MIN(reserved_seconds,MAX(0,COALESCE((SELECT s.ended_at FROM call_sessions s WHERE s.id=usage_reservations.session_id AND s.tenant_slug=usage_reservations.tenant_slug),expires_at)-started_at)) END,
    settled_at=MIN(unixepoch(),COALESCE((SELECT s.ended_at FROM call_sessions s WHERE s.id=usage_reservations.session_id AND s.tenant_slug=usage_reservations.tenant_slug),expires_at))
    WHERE settled_at IS NULL AND (expires_at<=unixepoch()
      OR EXISTS(SELECT 1 FROM voice_admissions a WHERE a.session_id=usage_reservations.session_id AND a.tenant_slug=usage_reservations.tenant_slug AND a.state='closed')
      OR EXISTS(SELECT 1 FROM call_sessions s WHERE s.id=usage_reservations.session_id AND s.tenant_slug=usage_reservations.tenant_slug AND s.ended_at IS NOT NULL))`),
  db.prepare("DELETE FROM voice_admissions WHERE state='closed' AND created_at<unixepoch()-86400")
 ]);
}
