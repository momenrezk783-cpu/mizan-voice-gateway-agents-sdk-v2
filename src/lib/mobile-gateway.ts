import { resolveTenant } from "./tenant";
import { parseJsonBody, readJsonBytes } from "./request-validation";
import { UUID, releaseReservedVoiceCall, reserveVoiceCall } from "./voice-access";

const devicePattern = /^dv_[0-9a-f-]{36}$/u;
const secretPattern = /^mzd_[0-9a-f]{64}$/u;
const encoder = new TextEncoder();
const hex = (value: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(value), b => b.toString(16).padStart(2, "0")).join("");
const digest = async (value: BufferSource) => hex(await crypto.subtle.digest("SHA-256", value));
const response = (body: unknown, status = 200) => Response.json(body, {
  status,
  headers: { "Cache-Control": "no-store", ...(status === 429 ? { "Retry-After": "60" } : {}) },
});

type DeviceEnv = Parameters<typeof resolveTenant>[1] & {
  SESSION_SECRET: string;
  MOBILE_GATEWAY_TENANTS?: string;
};

function enabled(env: DeviceEnv, slug: string) {
  return (env.MOBILE_GATEWAY_TENANTS ?? "").split(",").some(entry => entry.trim() === slug);
}

export function mobileGatewayTenantEnabled(env: DeviceEnv, slug: string) {
  return enabled(env, slug);
}

const deviceKey = (id: string) => `mobile:${id}`;
const activeSession = (db: D1Database, id: string, slug: string, now: number) => db.prepare(
  "SELECT session_id FROM voice_admissions WHERE tenant_slug=? AND ip_key=? AND expires_at>? AND state IN ('reserved','connected')",
).bind(slug, deviceKey(id), now).first<string>("session_id");

export async function mobileGatewayPortal(request: Request, env: DeviceEnv, url: URL, slug: string, userId: string) {
  if (!enabled(env, slug)) return response({ error: "Mobile gateway is unavailable for this account" }, 404);
  const member = await env.DB.prepare(`SELECT 1 FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug
    WHERE u.id=? AND u.tenant_slug=? AND u.role IN ('clinic_admin','super_admin') AND t.status <> 'suspended'`)
    .bind(userId, slug).first();
  if (!member) return response({ error: "Forbidden" }, 403);

  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  const suffix = url.pathname.slice("/api/client/mobile-gateway".length);
  if (suffix === "" && request.method === "GET") {
    const { results } = await db.prepare(`SELECT d.id, d.label, d.created_at, d.revoked_at, d.last_heartbeat, d.health_json,
      (SELECT session_id FROM voice_admissions WHERE tenant_slug=d.tenant_slug AND ip_key='mobile:'||d.id
        AND expires_at>? AND state IN ('reserved','connected')) AS active_session_id
      FROM mobile_gateway_devices d WHERE d.tenant_slug=? ORDER BY d.created_at DESC LIMIT 100`)
      .bind(now, slug).all<{id:string; label:string; created_at:number; revoked_at:number|null; last_heartbeat:number|null; health_json:string|null; active_session_id:string|null}>();
    const recent = await db.prepare(`SELECT e.device_id, e.event_id, e.session_id, e.kind, e.outcome, e.created_at, e.callback_acknowledged_at FROM mobile_gateway_events e
      JOIN mobile_gateway_devices d ON d.id=e.device_id WHERE d.tenant_slug=? ORDER BY e.created_at DESC LIMIT 100`).bind(slug).all();
    return response({ devices: results.map(({ health_json, ...device }) => ({
      ...device, online: device.revoked_at === null && device.last_heartbeat !== null && now - device.last_heartbeat <= 90,
      health: health_json ? JSON.parse(health_json) : null,
    })), events: recent.results });
  }
  const callback = suffix.match(/^\/(dv_[0-9a-f-]{36})\/callbacks\/([\w-]{1,96})\/acknowledge$/u);
  if (callback && request.method === "POST") {
    const result = await db.prepare(`UPDATE mobile_gateway_events SET callback_acknowledged_at=COALESCE(callback_acknowledged_at,?)
      WHERE device_id=? AND event_id=? AND kind='handoff_requested'
        AND EXISTS(SELECT 1 FROM mobile_gateway_devices WHERE id=? AND tenant_slug=?)`)
      .bind(now, callback[1], callback[2], callback[1], slug).run();
    return result.meta.changes ? response({ ok: true }) : response({ error: "Callback request not found" }, 404);
  }
  const match = suffix.match(/^\/(dv_[0-9a-f-]{36})\/(rotate|revoke)$/u);
  if (request.method !== "POST" || (suffix !== "" && !match)) return response({ error: "Not found" }, 404);
  const id = match?.[1] ?? `dv_${crypto.randomUUID()}`;
  if (match?.[2] === "revoke") {
    const result = await db.prepare("UPDATE mobile_gateway_devices SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND tenant_slug=?")
      .bind(now, id, slug).run();
    return result.meta.changes ? response({ ok: true }) : response({ error: "Device not found" }, 404);
  }
  const secret = `mzd_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  const hash = await digest(encoder.encode(secret));
  const version = crypto.randomUUID();
  if (!match) {
    const { label } = await request.json<{ label?: unknown }>();
    if (typeof label !== "string" || !label.trim() || label.length > 80) return response({ error: "Enter a device label" }, 400);
    const result = await db.prepare(`INSERT INTO mobile_gateway_devices (id,tenant_slug,label,secret_hash,credential_version,created_at)
      SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM mobile_gateway_devices WHERE tenant_slug=? AND revoked_at IS NULL)<20`)
      .bind(id, slug, label.trim(), hash, version, now, slug).run();
    if (!result.meta.changes) return response({ error: "Device limit reached" }, 429);
  } else {
    const result = await db.prepare(`UPDATE mobile_gateway_devices SET secret_hash=?,credential_version=?,last_heartbeat=NULL,health_json=NULL
      WHERE id=? AND tenant_slug=? AND revoked_at IS NULL`).bind(hash, version, id, slug).run();
    if (!result.meta.changes) return response({ error: "Active device not found" }, 404);
  }
  return response({ serverUrl: url.origin, deviceId: id, secret, tenantSlug: slug }, match ? 200 : 201);
}

export async function mobileGatewayDevice(request: Request, env: DeviceEnv, url: URL) {
  const operation = url.pathname.match(/^\/api\/voice\/device\/(heartbeat|call|end|event)$/u)?.[1];
  if (request.method !== "POST" || !operation) return response({ error: "Not found" }, 404);
  const id = request.headers.get("X-Mizan-Device-Id") ?? "";
  const secret = request.headers.get("Authorization")?.match(/^Bearer (mzd_[0-9a-f]{64})$/u)?.[1] ?? "";
  const timestamp = request.headers.get("X-Mizan-Timestamp") ?? "";
  const nonce = request.headers.get("X-Mizan-Nonce") ?? "";
  const signature = request.headers.get("X-Mizan-Signature") ?? "";
  const now = Math.floor(Date.now() / 1000);
  if (!devicePattern.test(id) || !secretPattern.test(secret) || !/^\d{10}$/u.test(timestamp) ||
    Math.abs(now - Number(timestamp)) > 90 || !/^[\w-]{22}$/u.test(nonce) || !/^[\w-]{43}$/u.test(signature)) {
    return response({ error: "Unauthorized device" }, 401);
  }
  const bytes = await readJsonBytes(request, 4096);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = encoder.encode(`mizan-device-v1\nPOST\n${url.pathname}\n${timestamp}\n${nonce}\n${await digest(bytes)}`);
  const tag = Uint8Array.from(atob(signature.replace(/-/gu, "+").replace(/_/gu, "/") + "="), c => c.charCodeAt(0));
  if (!await crypto.subtle.verify("HMAC", key, tag, signed)) return response({ error: "Unauthorized device" }, 401);
  const db = env.DB;
  const hash = await digest(encoder.encode(secret));
  const device = await db.prepare("SELECT tenant_slug, credential_version FROM mobile_gateway_devices WHERE id=? AND secret_hash=? AND revoked_at IS NULL")
    .bind(id, hash).first<{ tenant_slug: string; credential_version: string }>();
  if (!device || !enabled(env, device.tenant_slug)) return response({ error: "Unauthorized device" }, 401);
  const slug = device.tenant_slug;
  const tenant = await resolveTenant(slug, env);
  if (!tenant) return response({ error: "Unauthorized device" }, 401);
  const [, added] = await db.batch([
    db.prepare("DELETE FROM mobile_gateway_nonces WHERE device_id=? AND seen_at<?").bind(id, now - 180),
    db.prepare(`INSERT OR IGNORE INTO mobile_gateway_nonces (device_id,nonce,seen_at)
      SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM mobile_gateway_devices WHERE id=? AND secret_hash=? AND revoked_at IS NULL)
      AND (SELECT count(*) FROM mobile_gateway_nonces WHERE device_id=? AND seen_at>?)<45`)
      .bind(id, nonce, now, id, hash, id, now - 60),
  ]);
  if (!added.meta.changes) return response({ error: "Request repeated or device rate limit exceeded" }, 429);
  const body = parseJsonBody(bytes);
  if (operation === "heartbeat") {
    const safeValue = (value: unknown) => typeof value === "string" && /^[\w.-]{1,40}$/u.test(value) ? value : null;
    const health = {
      audioReady: body.audioReady === true,
      batteryOptimized: body.batteryOptimized === true,
      appVersion: safeValue(body.appVersion),
      shizuku: safeValue(body.shizuku),
      networkQuality: safeValue(body.networkQuality),
      androidSdk: Number.isInteger(body.androidSdk) ? body.androidSdk : null,
    };
    await db.prepare("UPDATE mobile_gateway_devices SET last_heartbeat=?,health_json=? WHERE id=? AND secret_hash=? AND revoked_at IS NULL")
      .bind(now, JSON.stringify(health), id, hash).run();
    return response({ tenantSlug: slug, heartbeatIntervalSeconds: 30, activeSessionId: await activeSession(db, id, slug, now) });
  }
  if (operation === "call") {
    const ticket = await reserveVoiceCall(db, slug, deviceKey(id), tenant.max_concurrent_sessions, url.origin, env.SESSION_SECRET, { id, version: device.credential_version });
    if (!ticket) return response({ error: "Call capacity or usage budget exceeded" }, 429);
    const query = new URLSearchParams({ session_id: ticket.sessionId, call_token: ticket.token });
    return response({ ...ticket, tenantSlug: slug, origin: url.origin, wsPath: `/agents/mizan-voice-agent/${slug}?${query}` });
  }
  const sessionId = body.sessionId ?? null;
  const localEvent = operation === "event" && (body.type === "gateway_fallback" || body.type === "call_missed") && sessionId === null;
  if (!localEvent && (typeof sessionId !== "string" || !UUID.test(sessionId) || !await db.prepare(
    "SELECT 1 FROM voice_admissions WHERE session_id=? AND tenant_slug=? AND ip_key=?",
  ).bind(sessionId, slug, deviceKey(id)).first())) return response({ error: "Session not found" }, 404);
  if (operation === "end") {
    // Claimed calls settle through the agent. This conditional update cannot close a claimed call.
    await releaseReservedVoiceCall(db, slug, sessionId as string);
    return response({ ok: true });
  }
  if (typeof body.eventId !== "string" || !/^[\w-]{1,96}$/u.test(body.eventId) ||
    !["handoff_requested", "provider_error", "call_outcome", "gateway_fallback", "call_missed"].includes(String(body.type))) {
    return response({ error: "Invalid event" }, 400);
  }
  const outcome = typeof body.outcome === "string" && [
    "gateway_stopped", "local_hangup", "socket_failure", "socket_closed_1000", "socket_send_failed",
    "agent_error", "agent readiness timeout", "invalid WebSocket URL",
  ].includes(body.outcome) ? body.outcome : null;
  await db.prepare(`INSERT OR IGNORE INTO mobile_gateway_events (device_id,event_id,session_id,kind,outcome,created_at)
    VALUES (?,?,?,?,?,?)`).bind(id, body.eventId, sessionId, body.type, outcome, now).run();
  return response({ ok: true });
}
