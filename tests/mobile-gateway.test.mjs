import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac, createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { importTs } from "./helpers/runtime.mjs";

const { default: worker } = await importTs("src/index.ts");
const { createSessionResponse } = await importTs("src/lib/auth.ts");
const { releaseVoiceCall } = await importTs("src/lib/voice-access.ts");
const sqlite = new DatabaseSync(":memory:");
sqlite.exec("PRAGMA foreign_keys=ON");
for (const file of ["schema.sql", ...Array.from({ length: 7 }, (_, i) => `migration-00${i + 1}.sql`), "migration-015.sql"]) {
  sqlite.exec(readFileSync(file, "utf8"));
}
function statement(sql, args = []) {
  return {
    bind: (...args) => statement(sql, args),
    async first(column) {
      const row = sqlite.prepare(sql).get(...args);
      return (column ? row?.[column] : row) ?? null;
    },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }; },
  };
}
const db = { prepare: statement, async batch(statements) {
  sqlite.exec("BEGIN");
  try {
    const output = [];
    for (const stmt of statements) output.push(await stmt.run());
    sqlite.exec("COMMIT");
    return output;
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
}};
const origin = "https://example.test";
const env = {
  DB: db, TENANT_CONFIG: { get: async () => null, put: async () => {} },
  SESSION_SECRET: "mobile-fixture-secret-with-at-least-32-bytes", MOBILE_GATEWAY_TENANTS: "mizan-hq",
};
const portalPath = "/api/client/mobile-gateway";
const users = {};
for (const slug of ["mizan-hq", "other-tenant"]) {
  sqlite.prepare("INSERT INTO tenants(id,slug,name) VALUES(?,?,?)").run(slug, slug, slug);
  const user = { id: slug, tenantSlug: slug, email: slug + "@example.test", role: "clinic_admin" };
  sqlite.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES(?,?,?,?,?)")
    .run(user.id, slug, user.email, "unused", user.role);
  const session = await createSessionResponse(user, env);
  users[slug] = session.split(";")[0];
}
const send = (request) => worker.fetch(request, env, {});
function portal(suffix = "", data, slug = "mizan-hq", requestOrigin = origin) {
  return send(new Request(origin + portalPath + suffix, {
    method: data === undefined ? "GET" : "POST",
    headers: { Cookie: users[slug], Origin: requestOrigin, "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  }));
}
function signed(operation, credential, body = {}, options = {}) {
  const path = "/api/voice/device/" + operation;
  const json = JSON.stringify(body, null, 1);
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = options.nonce ?? randomBytes(16).toString("base64url");
  const hash = createHash("sha256").update(json).digest("hex");
  const signature = createHmac("sha256", credential.secret)
    .update(["mizan-device-v1", "POST", path, timestamp, nonce, hash].join("\n")).digest("base64url");
  return send(new Request(origin + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + credential.secret,
      "X-Mizan-Device-Id": credential.deviceId,
      "X-Mizan-Timestamp": timestamp, "X-Mizan-Nonce": nonce, "X-Mizan-Signature": signature,
    },
    body: options.wrongBody ? '{"changed":true}' : json,
  }));
}
assert.equal((await send(new Request(origin + portalPath))).status, 401);
assert.equal((await portal("", { label: "Other" }, "other-tenant")).status, 404);
assert.equal((await portal("", { label: "Forged" }, "mizan-hq", "https://other.test")).status, 403);
const enrollment = await portal("", { label: "HONOR test gateway" });
assert.equal(enrollment.status, 201);
const credential = await enrollment.json();
assert.equal(credential.tenantSlug, "mizan-hq");
assert.match(credential.secret, /^mzd_[a-f0-9]{64}$/);
assert.ok(!(await (await portal()).text()).includes(credential.secret));
const bad = { ...credential, secret: "mzd_" + "f".repeat(64) };
assert.equal((await signed("heartbeat", bad)).status, 401);
assert.equal((await signed("heartbeat", credential, {}, { timestamp: 1700000000 })).status, 401);
assert.equal((await signed("heartbeat", credential, {}, { wrongBody: true })).status, 401);
const nonce = randomBytes(16).toString("base64url");
const heartbeat = await signed("heartbeat", credential, {audioReady: true, tenantSlug: "other-tenant"}, { nonce });
assert.equal(heartbeat.status, 200);
assert.equal((await heartbeat.json()).tenantSlug, "mizan-hq");
assert.equal((await signed("heartbeat", credential, {}, { nonce })).status, 429);
assert.equal((await (await portal()).json()).devices[0].health.audioReady, true);
console.log("PASS one-time credential disclosure, tenant allowlist, CSRF, HMAC body, stale timestamp, replay and tenant scoping");

const reserve = await signed("call", credential, { tenantSlug: "other-tenant" });
assert.equal(reserve.status, 200);
const ticket = await reserve.json();
assert.equal(ticket.tenantSlug, "mizan-hq");
assert.equal((await signed("call", credential)).status, 429);
assert.equal((await signed("end", credential, { sessionId: crypto.randomUUID() })).status, 404);
const ws = () => send(new Request(origin + ticket.wsPath, { headers: { Upgrade: "websocket", Origin: origin } }));
globalThis.__routeVoice = async () => ({ status: 101 });
assert.equal((await ws()).status, 101);
assert.equal((await ws()).status, 409);
await signed("end", credential, { sessionId: ticket.sessionId });
assert.equal(sqlite.prepare("SELECT state FROM voice_admissions WHERE session_id=?").get(ticket.sessionId).state, "connected");
const handoff = { sessionId: ticket.sessionId, eventId: "handoff-test", type: "handoff_requested" };
assert.equal((await signed("event", credential, handoff)).status, 200);
assert.equal((await signed("event", credential, handoff)).status, 200);
const ack = `/${credential.deviceId}/callbacks/${handoff.eventId}/acknowledge`;
assert.equal((await portal(ack, {})).status, 200);
const events = (await (await portal()).json()).events;
assert.equal(events.length, 1);
assert.ok(events[0].callback_acknowledged_at);
await releaseVoiceCall(db, "mizan-hq", ticket.sessionId);
await releaseVoiceCall(db, "mizan-hq", ticket.sessionId);
assert.equal(sqlite.prepare("SELECT state FROM voice_admissions WHERE session_id=?").get(ticket.sessionId).state, "closed");
console.log("PASS one active session, single-use WebSocket admission, owner-only close, repeated settlement and callback acknowledgement");

const rotated = await (await portal("/" + credential.deviceId + "/rotate", {})).json();
assert.equal((await signed("heartbeat", credential)).status, 401);
assert.equal((await signed("heartbeat", rotated)).status, 200);
const pending = await (await signed("call", rotated)).json();
assert.equal((await portal("/" + credential.deviceId + "/revoke", {})).status, 200);
assert.equal((await signed("heartbeat", rotated)).status, 401);
assert.equal((await send(new Request(origin + pending.wsPath, {headers: {Upgrade: "websocket", Origin: origin}}))).status, 409);
console.log("PASS rotation, revocation and denial of a revoked device's pending WebSocket ticket");
sqlite.close();
