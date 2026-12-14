// ============================================================================
// Mizan Mobile Gateway — device enrollment, request authentication, status
// ============================================================================
// A cellular gateway is a tenant-scoped device, never a browser. It authenticates
// every control request with a one-time issued secret over HMAC-SHA256, a
// timestamp and a single-use nonce. Tenant identity comes from the device row,
// never from a request body. Plaintext secrets are returned once at enrollment
// and stored only as SHA-256 hashes.
//
// Scope note: this phase allows enrollment only for tenants listed in
// VOICE_DEVICE_TENANTS (default: mizan-hq). Provisioning any other tenant is an
// explicit configuration change, not a caller choice.

import {UUID, reserveVoiceCall, releaseReservedVoiceCall, MAX_CALL_SECONDS} from './voice-access';
import {InputError, readRequestBytes} from './request-validation';

export const DEVICE_ID = /^dv_[0-9a-f-]{36}$/u;
export const NONCE = /^[A-Za-z0-9_-]{16,64}$/u;
export const EVENT_ID = /^[A-Za-z0-9_.:-]{8,128}$/u;
export const EVENT_TYPES = new Set([
  'call_missed', 'call_answered', 'call_ended', 'provider_error',
  'handoff_requested', 'audio_ready', 'audio_unavailable', 'gateway_state',
  'call_outcome', 'gateway_fallback',
]);
export const MAX_CLOCK_SKEW_SECONDS = 120;
export const ONLINE_WINDOW_SECONDS = 90;
const DEFAULT_ALLOWED_TENANTS = ['mizan-hq'];
const enc = new TextEncoder();
const dec = new TextDecoder();

export interface VoiceDevice {
  id: string;
  tenant_slug: string;
  label: string;
  secret_hash: string;
  status: 'active' | 'revoked';
  created_at: number;
  rotated_at: number | null;
  revoked_at: number | null;
  last_seen_at: number | null;
  last_heartbeat_at: number | null;
  active_session_id: string | null;
  active_call_started_at: number | null;
  app_version: string | null;
  android_sdk: number | null;
  shizuku_state: string | null;
  audio_ready: number | null;
  network_quality: string | null;
  battery_optimized: number | null;
  capabilities_json: string | null;
}

function b64u(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? enc.encode(input) : input;
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

async function hmac(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

export function newDeviceId(): string {
  return `dv_${crypto.randomUUID()}`;
}

export function newDeviceSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  // The Android pilot accepts 32 random bytes encoded as lowercase hex.
  // Existing base64url credentials remain valid in verifyCallerIdentity.
  return `mzd_${hex(bytes)}`;
}

export async function hashDeviceSecret(secret: string): Promise<string> {
  return sha256Hex(secret);
}

export function allowedDeviceTenants(env: {VOICE_DEVICE_TENANTS?: string}): string[] {
  const configured = (env.VOICE_DEVICE_TENANTS ?? '').split(',').map(v => v.trim()).filter(Boolean);
  return configured.length ? configured : DEFAULT_ALLOWED_TENANTS;
}

function publicDevice(row: VoiceDevice, now = Math.floor(Date.now() / 1000)) {
  const seen = row.last_seen_at ?? 0;
  return {
    id: row.id,
    tenantSlug: row.tenant_slug,
    label: row.label,
    status: row.status,
    createdAt: row.created_at,
    rotatedAt: row.rotated_at,
    revokedAt: row.revoked_at,
    lastSeenAt: row.last_seen_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    online: row.status === 'active' && seen > now - ONLINE_WINDOW_SECONDS,
    activeSessionId: row.active_session_id,
    activeCallStartedAt: row.active_call_started_at,
    appVersion: row.app_version,
    androidSdk: row.android_sdk,
    shizukuState: row.shizuku_state,
    audioReady: row.audio_ready === null ? null : row.audio_ready === 1,
    networkQuality: row.network_quality,
    batteryOptimized: row.battery_optimized === null ? null : row.battery_optimized === 1,
    capabilities: parseJson(row.capabilities_json),
  };
}

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function safeText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, '[email]')
    .replace(/\+?\d[\d\s()-]{6,}\d/gu, '[number]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max);
  return cleaned || null;
}

export async function enrollDevice(
  db: D1Database,
  tenantSlug: string,
  label: string,
  allowedTenants: string[],
) {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/u.test(tenantSlug)) return {error: 'Invalid tenant', status: 400} as const;
  if (!allowedTenants.includes(tenantSlug)) {
    return {error: 'Device enrollment is not enabled for this tenant', status: 403} as const;
  }
  const tenant = await db.prepare(`SELECT 1 AS ok FROM tenants WHERE slug = ? AND status <> 'suspended'`)
    .bind(tenantSlug).first<{ok: number}>();
  if (!tenant) return {error: 'Tenant not found or suspended', status: 404} as const;
  const id = newDeviceId();
  const secret = newDeviceSecret();
  const cleanLabel = (label || '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 80);
  const inserted = await db.prepare(`INSERT INTO voice_devices (id, tenant_slug, label, secret_hash, status, created_at)
    SELECT ?, ?, ?, ?, 'active', unixepoch()
    WHERE (SELECT COUNT(*) FROM voice_devices WHERE tenant_slug = ? AND status = 'active') < 20`)
    .bind(id, tenantSlug, cleanLabel, await hashDeviceSecret(secret), tenantSlug).run();
  if (inserted.meta.changes !== 1) return {error: 'Active device limit reached', status: 429} as const;
  const row = await db.prepare(`SELECT * FROM voice_devices WHERE id = ?`).bind(id).first<VoiceDevice>();
  return {device: row ? publicDevice(row) : null, secret} as const;
}

export async function rotateDeviceSecret(db: D1Database, tenantSlug: string, id: string) {
  const secret = newDeviceSecret();
  const result = await db.prepare(`UPDATE voice_devices SET secret_hash = ?, rotated_at = MAX(unixepoch(), COALESCE(rotated_at, created_at) + 1)
    WHERE id = ? AND tenant_slug = ? AND status = 'active'`)
    .bind(await hashDeviceSecret(secret), id, tenantSlug).run();
  return result.meta.changes === 1 ? {secret} as const : null;
}

export async function revokeDevice(db: D1Database, tenantSlug: string, id: string) {
  const result = await db.prepare(`UPDATE voice_devices SET status = 'revoked', revoked_at = unixepoch(),
    active_session_id = NULL, active_call_started_at = NULL
    WHERE id = ? AND tenant_slug = ? AND status = 'active'`).bind(id, tenantSlug).run();
  return result.meta.changes === 1;
}

export async function listDevices(db: D1Database, tenantSlug?: string) {
  const rows = tenantSlug
    ? await db.prepare(`SELECT * FROM voice_devices WHERE tenant_slug = ? ORDER BY created_at DESC LIMIT 100`)
      .bind(tenantSlug).all<VoiceDevice>()
    : await db.prepare(`SELECT * FROM voice_devices ORDER BY created_at DESC LIMIT 200`).all<VoiceDevice>();
  const now = Math.floor(Date.now() / 1000);
  return rows.results.map(row => publicDevice(row, now));
}

// The slash-prefixed key is outside the device event ID alphabet.
const CALLBACK_REVIEW_PREFIX = '/callback-reviewed/';

export async function reviewDeviceCallback(db: D1Database, tenantSlug: string, requestId: string) {
  const markerId = CALLBACK_REVIEW_PREFIX + requestId;
  const [, reviewed] = await db.batch<{created_at:number}>([
    db.prepare(`INSERT OR IGNORE INTO voice_device_events (id, device_id, tenant_slug, event_id, type)
      SELECT ?, device_id, tenant_slug, ?, 'callback_reviewed'
      FROM voice_device_events WHERE id = ? AND tenant_slug = ? AND type = 'handoff_requested'`)
      .bind(markerId, markerId, requestId, tenantSlug),
    db.prepare(`SELECT created_at FROM voice_device_events
      WHERE id = ? AND tenant_slug = ? AND type = 'callback_reviewed'`)
      .bind(markerId, tenantSlug),
  ]);
  return reviewed.results[0]?.created_at ?? null;
}

export async function gatewayStatus(db: D1Database, tenantSlug: string) {
  const [devices, events, counts] = await Promise.all([
    db.prepare(`SELECT * FROM voice_devices WHERE tenant_slug = ? ORDER BY created_at DESC LIMIT 100`)
      .bind(tenantSlug).all<VoiceDevice>(),
    db.prepare(`SELECT e.id, e.event_id, e.device_id, e.type, e.session_id, e.outcome, e.detail, e.created_at,
      review.created_at AS callback_reviewed_at
      FROM voice_device_events e LEFT JOIN voice_device_events review
        ON e.type = 'handoff_requested' AND review.id = ? || e.id
        AND review.tenant_slug = e.tenant_slug AND review.device_id = e.device_id AND review.type = 'callback_reviewed'
      WHERE e.tenant_slug = ? AND e.type <> 'callback_reviewed' ORDER BY e.created_at DESC, e.id DESC LIMIT 50`)
      .bind(CALLBACK_REVIEW_PREFIX, tenantSlug).all<{id: string; event_id: string; device_id: string; type: string; session_id: string | null;
        outcome: string | null; detail: string | null; created_at: number; callback_reviewed_at: number | null}>(),
    db.prepare(`SELECT type, COUNT(*) AS n FROM voice_device_events
      WHERE tenant_slug = ? AND type <> 'callback_reviewed' AND created_at > unixepoch() - 86400 GROUP BY type`)
      .bind(tenantSlug).all<{type: string; n: number}>(),
  ]);
  const now = Math.floor(Date.now() / 1000);
  return {
    tenantSlug,
    devices: devices.results.map(row => publicDevice(row, now)),
    events: events.results.map(row => ({
      eventId: row.event_id, deviceId: row.device_id, type: row.type,
      sessionId: row.session_id, outcome: row.outcome, detail: row.detail, createdAt: row.created_at,
      ...(row.type === 'handoff_requested' ? {callbackRequestId: row.id, callbackReviewedAt: row.callback_reviewed_at} : {}),
    })),
    last24h: Object.fromEntries(counts.results.map(row => [row.type, row.n])),
    capabilities: {
      liveTransfer: false,
      callbackRequest: true,
      inboundCellular: true,
      outboundCellular: false,
      note: 'Live transfer on a single cellular SIM is not implemented; the dashboard only exposes an honest callback request.',
    },
  };
}

export interface DeviceAuth { device: VoiceDevice }
export interface CallerIdentity extends DeviceAuth { tenantSlug: string }

/**
 * Verifies a signed device request and binds the caller identity to the device row.
 * `body` must be the exact bytes the device signed. A nonce is consumed only after
 * the signature is valid. When `expectedTenant` is supplied, a device belonging to
 * another tenant is rejected before any nonce is consumed.
 */
export async function verifyCallerIdentity(
  request: Request, db: D1Database, body: Uint8Array, expectedTenant?: string,
): Promise<CallerIdentity | {error: string; status: number}> {
  const id = request.headers.get('X-Mizan-Device-Id') || '';
  const timestamp = Number(request.headers.get('X-Mizan-Timestamp') || '');
  const nonce = request.headers.get('X-Mizan-Nonce') || '';
  const signature = request.headers.get('X-Mizan-Signature') || '';
  const auth = request.headers.get('Authorization') || '';
  const secret = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!DEVICE_ID.test(id) || !NONCE.test(nonce) || !Number.isSafeInteger(timestamp) ||
      !/^[A-Za-z0-9_-]{40,64}$/u.test(signature) || secret.length < 32 || secret.length > 128) {
    return {error: 'Invalid device authentication', status: 401};
  }
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > MAX_CLOCK_SKEW_SECONDS) return {error: 'Device clock outside the allowed window', status: 401};
  const device = await db.prepare(`SELECT * FROM voice_devices WHERE id = ?`).bind(id).first<VoiceDevice>();
  if (!device) return {error: 'Unknown device', status: 401};
  if (device.status !== 'active') return {error: 'Device revoked', status: 403};
  if (expectedTenant && device.tenant_slug !== expectedTenant) return {error: 'Device tenant mismatch', status: 403};
  if (!timingSafeEqual(await hashDeviceSecret(secret), device.secret_hash)) {
    return {error: 'Invalid device credential', status: 401};
  }
  const bodyHash = await sha256Hex(body);
  const message = `mizan-device-v1\n${request.method.toUpperCase()}\n${new URL(request.url).pathname}\n${timestamp}\n${nonce}\n${bodyHash}`;
  const expected = b64u(await hmac(secret, message));
  if (!timingSafeEqual(expected, signature)) return {error: 'Invalid device signature', status: 401};
  const used = await db.prepare(`INSERT OR IGNORE INTO voice_device_nonces (device_id, nonce, expires_at)
    VALUES (?, ?, ?)`).bind(id, nonce, now + 300).run();
  if (used.meta.changes !== 1) return {error: 'Replayed device request', status: 409};
  return {device, tenantSlug: device.tenant_slug};
}

/**
 * Verifies a signed device request. `body` must be the exact bytes the device signed.
 * A nonce is consumed only after the signature is valid. Returns an error status too.
 */
export async function verifyDeviceRequest(
  request: Request, db: D1Database, body: Uint8Array,
): Promise<DeviceAuth | {error: string; status: number}> {
  const auth = await verifyCallerIdentity(request, db, body);
  return 'error' in auth ? auth : {device: auth.device};
}

export async function reserveDeviceCall(
  db: D1Database, device: VoiceDevice, origin: string, secret: string, enforceEntitlements = false,
) {
  const now = Math.floor(Date.now() / 1000);
  const tenant = await db.prepare(`SELECT max_concurrent_sessions,plan_tier FROM tenants WHERE slug = ? AND status <> 'suspended'`)
    .bind(device.tenant_slug).first<{max_concurrent_sessions: number; plan_tier: string}>();
  if (!tenant) return null;
  // Entitlement limits are enforced atomically inside the reservation statement.
  const ticket = await reserveVoiceCall(db, device.tenant_slug, `device:${device.id}`, tenant.max_concurrent_sessions,
    origin, secret, 120, {id: device.id, version: device.rotated_at ?? device.created_at}, tenant.plan_tier === 'self_serve', null, enforceEntitlements);
  if (!ticket) return null;
  await db.prepare(`UPDATE voice_devices SET active_session_id = ?, active_call_started_at = ?
    WHERE id = ? AND tenant_slug = ? AND status = 'active' AND COALESCE(rotated_at,created_at)=?
      AND EXISTS(SELECT 1 FROM voice_admissions WHERE session_id=? AND tenant_slug=? AND state IN ('reserved','connected'))`)
    .bind(ticket.sessionId, now, device.id, device.tenant_slug, device.rotated_at ?? device.created_at, ticket.sessionId, device.tenant_slug).run();
  return ticket;
}

export async function releaseDeviceSession(
  db: D1Database, device: VoiceDevice, sessionId: string,
): Promise<boolean> {
  const admitted = await db.prepare(`SELECT 1 AS ok FROM voice_admissions WHERE session_id = ? AND tenant_slug = ? AND ip_key = ?`)
    .bind(sessionId, device.tenant_slug, `device:${device.id}`).first<{ok: number}>();
  if (!admitted) return false;
  await releaseReservedVoiceCall(db, device.tenant_slug, sessionId);
  await db.prepare(`UPDATE voice_devices SET active_session_id = NULL, active_call_started_at = NULL
    WHERE id = ? AND active_session_id = ? AND NOT EXISTS(SELECT 1 FROM voice_admissions WHERE session_id=? AND tenant_slug=? AND state='connected')`).bind(device.id, sessionId, sessionId, device.tenant_slug).run();
  return true;
}

export interface HeartbeatInput {
  appVersion?: unknown; androidSdk?: unknown; shizuku?: unknown; audioReady?: unknown;
  networkQuality?: unknown; batteryOptimized?: unknown; activeCall?: unknown; capabilities?: unknown;
}

function boundedInt(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? Math.trunc(value) : null;
}

export async function recordHeartbeat(db: D1Database, device: VoiceDevice, input: HeartbeatInput) {
  const appVersion = safeText(input.appVersion, 32);
  const shizuku = safeText(input.shizuku, 32);
  const quality = safeText(input.networkQuality, 24);
  const sdk = boundedInt(input.androidSdk, 21, 99);
  const audioReady = typeof input.audioReady === 'boolean' ? (input.audioReady ? 1 : 0) : null;
  const battery = typeof input.batteryOptimized === 'boolean' ? (input.batteryOptimized ? 1 : 0) : null;
  const capabilities = input.capabilities && typeof input.capabilities === 'object'
    ? JSON.stringify(input.capabilities).slice(0, 500) : null;
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(`UPDATE voice_devices SET last_seen_at = ?, last_heartbeat_at = ?,
    app_version = COALESCE(?, app_version), android_sdk = COALESCE(?, android_sdk),
    shizuku_state = COALESCE(?, shizuku_state), audio_ready = COALESCE(?, audio_ready),
    network_quality = COALESCE(?, network_quality), battery_optimized = COALESCE(?, battery_optimized),
    capabilities_json = COALESCE(?, capabilities_json)
    WHERE id = ? AND status = 'active'`)
    .bind(now, now, appVersion, sdk, shizuku, audioReady, quality, battery, capabilities, device.id).run();
  if (input.activeCall === false) {
    await db.prepare(`UPDATE voice_devices SET active_session_id = NULL, active_call_started_at = NULL
      WHERE id = ? AND active_session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM voice_admissions a WHERE a.session_id = voice_devices.active_session_id
          AND a.state = 'connected' AND a.expires_at > ?)`).bind(device.id, now).run();
  }
  const current = await db.prepare(`SELECT active_session_id FROM voice_devices WHERE id = ?`)
    .bind(device.id).first<{active_session_id: string | null}>();
  return {
    ok: true,
    serverTime: now,
    tenantSlug: device.tenant_slug,
    activeSessionId: current?.active_session_id ?? null,
    heartbeatIntervalSeconds: 30,
    capabilities: {
      liveTransfer: false,
      callbackRequest: true,
      maxCallSeconds: MAX_CALL_SECONDS,
    },
  };
}

export async function recordDeviceEvent(db: D1Database, device: VoiceDevice, input: {
  eventId?: unknown; type?: unknown; sessionId?: unknown; outcome?: unknown; detail?: unknown;
}) {
  const eventId = typeof input.eventId === 'string' ? input.eventId : '';
  const type = typeof input.type === 'string' ? input.type : '';
  if (!EVENT_ID.test(eventId) || !EVENT_TYPES.has(type)) return 'invalid' as const;
  const sessionId = typeof input.sessionId === 'string' && UUID.test(input.sessionId) ? input.sessionId : null;
  if (sessionId && !await db.prepare(`SELECT 1 AS ok FROM voice_admissions WHERE session_id = ? AND tenant_slug = ? AND ip_key = ?`)
    .bind(sessionId, device.tenant_slug, `device:${device.id}`).first<{ok:number}>()) return 'invalid' as const;
  const outcome = safeText(input.outcome, 48);
  const detail = safeText(input.detail, 160);
  const result = await db.prepare(`INSERT OR IGNORE INTO voice_device_events
    (id, device_id, tenant_slug, event_id, type, session_id, outcome, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())`)
    .bind(crypto.randomUUID(), device.id, device.tenant_slug, eventId, type, sessionId, outcome, detail).run();
  return result.meta.changes === 1 ? 'accepted' as const : 'duplicate' as const;
}

export async function cleanupVoiceDevices(db: D1Database) {
  // Older deployments and intentional legacy-schema tests have no device tables yet.
  // Skip only when the entire feature schema is absent; partial migrations and
  // real database failures must still surface rather than be silently ignored.
  const schema = await db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type = 'table' AND name IN ('voice_devices','voice_device_nonces','voice_device_events')`).first<{count:number}>();
  if (schema?.count === 0) return;
  if (schema?.count !== 3) throw new Error('Incomplete voice device schema: apply migration-015.sql');
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare(`DELETE FROM voice_device_nonces WHERE expires_at <= ?`).bind(now),
    db.prepare(`UPDATE voice_devices SET active_session_id = NULL, active_call_started_at = NULL
      WHERE active_session_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM voice_admissions a WHERE a.session_id = voice_devices.active_session_id
          AND a.state IN ('reserved','connected') AND a.expires_at > ?)`).bind(now),
    db.prepare(`DELETE FROM voice_device_events WHERE created_at < ?`).bind(now - 90 * 86400),
  ]);
}

// ---------------------------------------------------------------------------
// Worker route handler for /api/voice/device/*
// ---------------------------------------------------------------------------

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
  });
}

export async function deviceApi(
  request: Request, env: {DB: D1Database; SESSION_SECRET: string; VOICE_DEVICE_TENANTS?: string; ENTITLEMENTS_ENFORCED?: string}, url: URL,
): Promise<Response | null> {
  if (!url.pathname.startsWith('/api/voice/device/')) return null;
  if (request.method !== 'POST') return json({error: 'Method not allowed'}, 405);
  const LIMIT = 16 * 1024;
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (request.body && !contentType.startsWith('application/json')) return json({error: 'Unsupported content type'}, 415);
  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > LIMIT) return json({error: 'Request body too large'}, 413);
  let raw: Uint8Array;
  try {
    // Bound the actual streamed bytes before anything is buffered in memory.
    raw = request.body ? await readRequestBytes(request, LIMIT) : new Uint8Array(0);
  } catch (error) {
    return json({error: 'Request body too large'}, error instanceof InputError && error.status === 413 ? 413 : 400);
  }
  const auth = await verifyCallerIdentity(request, env.DB, raw);
  if ('error' in auth) return json({error: auth.error}, auth.status);
  const device = auth.device;
  if (!allowedDeviceTenants(env).includes(device.tenant_slug)) return json({error: 'Device tenant is disabled'}, 403);
  let body: Record<string, unknown> = {};
  if (raw.byteLength) {
    try { body = JSON.parse(dec.decode(raw)) as Record<string, unknown>; } catch { return json({error: 'Invalid JSON'}, 400); }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({error: 'Invalid body'}, 400);

  if (url.pathname === '/api/voice/device/call') {
    // Tenant identity is always derived from the authenticated device row, never the body.
    const ticket = await reserveDeviceCall(env.DB, device, url.origin, env.SESSION_SECRET, env.ENTITLEMENTS_ENFORCED === 'true');
    if (!ticket) return json({error: 'Device busy or call capacity exhausted'}, 429);
    const query = `session_id=${encodeURIComponent(ticket.sessionId)}&call_token=${encodeURIComponent(ticket.token)}`;
    return json({
      sessionId: ticket.sessionId,
      token: ticket.token,
      endToken: ticket.endToken,
      expiresIn: ticket.expiresIn,
      origin: url.origin,
      wsPath: `/agents/mizan-voice-agent/${device.tenant_slug}?${query}`,
      tenantSlug: device.tenant_slug,
    });
  }
  if (url.pathname === '/api/voice/device/end') {
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (!UUID.test(sessionId)) return json({error: 'Invalid session'}, 400);
    const released = await releaseDeviceSession(env.DB, device, sessionId);
    return released ? json({ok: true}) : json({error: 'Session not found for this device tenant'}, 404);
  }
  if (url.pathname === '/api/voice/device/heartbeat') {
    return json(await recordHeartbeat(env.DB, device, body));
  }
  if (url.pathname === '/api/voice/device/event') {
    const result = await recordDeviceEvent(env.DB, device, body);
    if (result === 'invalid') return json({error: 'Invalid event'}, 400);
    return json({ok: true, duplicate: result === 'duplicate'});
  }
  return json({error: 'Not found'}, 404);
}
