// local_mizan_server.mjs — LOCAL TEST HARNESS ONLY for the ADK mirror.
// Builds the same in-memory harness the client-owned tests use (schema.sql +
// migrations + slice2/4 migrations, mock AI provider, mock outbound send) and
// exposes POST /send so the ADK agent's send_to_mizan tool can drive Mizan.
//
// HARD RULES HONORED:
// - No Meta network calls (send is a mock; AI provider is the built-in 'mock').
// - No real customer data; synthetic messages only.
// - Launch-gate evidence is NOT written to staging/production — the only gate
//   rows live in this disposable in-memory DB (disclosed in the report).
// - Zero modifications to client-owned source; Mizan behavior untouched.
// - No secrets: harness keys are throwaway test-only values below, never used
//   outside this process.
//
// Run:  node local_mizan_server.mjs   (env MIZAN_TRACE=1 to emit events)
// Port: 8788

import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..'); // repo root
const TRACE_ENABLED = process.env.MIZAN_TRACE === '1';

// --- reuse the test harness helpers verbatim --------------------------------
const helpers = await import(pathToFileURL(path.join(ROOT, 'tests/reliability-helpers.mjs')));
const { openDatabase, d1Adapter, SESSION_SECRET, CONTACT_ENC_KEY } = helpers;
const MASTER_KEY = 'ab'.repeat(32); // test-only, same harness as slice-4 tests

const { handleInboundMessage, setAutoRepliesEnabled, generateVerifyToken, connectChannel } =
  await import(pathToFileURL(path.join(ROOT, 'client-owned/src/channels.ts')));
const { configureAiProvider } = await import(pathToFileURL(path.join(ROOT, 'client-owned/src/ai-provider.ts')));
const { recordGateCheck, enableAutomaticReplies } =
  await import(pathToFileURL(path.join(ROOT, 'client-owned/src/launch-gate.ts')));
const { ensureInstallation } = await import(pathToFileURL(path.join(ROOT, 'client-owned/src/claim.ts')));
const { saveBusinessProfile, completeAccountChecklist } =
  await import(pathToFileURL(path.join(ROOT, 'client-owned/src/wizard.ts')));

// failure-injection modes for the 4 test cases: normal | ai_fail | timeout | invalid_reply
let mode = 'normal';

async function makeEnv() {
  // NOTE: build explicitly from client-owned/schema.sql (the helpers' default
  // loads the repo-root vendor schema, which lacks installation_state).
  const raw = new DatabaseSync(':memory:');
  for (const f of ['client-owned/schema.sql', 'client-owned/migration-slice2.sql', 'client-owned/migration-slice4.sql']) {
    raw.exec(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  }
  return { raw, db: d1Adapter(raw) };
}

function memoryStorage() {
  const map = new Map();
  return {
    get: (k) => Promise.resolve(map.get(k)),
    put: (k, v) => { map.set(k, v); return Promise.resolve(); },
  };
}

const sendOk = async () => ({ sent: true, providerMessageId: `wamid.MIRROR-${crypto.randomUUID()}` });

function aiFetchFor(mode) {
  return async () => {
    if (mode === 'ai_fail') return new Response(JSON.stringify({ error: { message: 'mock provider down' } }), { status: 500 });
    if (mode === 'invalid_reply') return new Response('not-json-at-all', { status: 200 });
    if (mode === 'timeout') return new Promise(() => {}); // never resolves
    return new Response(JSON.stringify({
      // mock provider contract: { text, usage: { prompt_tokens, completion_tokens } }
      text: 'أهلاً بيك في ميزان — أقدر أساعدك في الاستشارات المالية والضرائب. تحب تفاصيل الخدمات؟',
      usage: { prompt_tokens: 12, completion_tokens: 18 },
    }), { status: 200 });
  };
}

async function buildEnv() {
  const { raw, db } = await makeEnv();
  const installation = await ensureInstallation({ DB: db, SESSION_SECRET });
  await completeAccountChecklist(db, { hostingAccount: true, businessAndMessagingAssets: true, aiProviderAccount: true, paymentMethodsClientBilled: true });
  await saveBusinessProfile(db, {
    businessName: 'Mizan Mirror Test', agentPersona: 'polite Arabic assistant',
    knowledgeBase: 'synthetic test knowledge only',
    actionBoundaries: ['never share customer data'],
    escalationRules: ['escalate to human staff on legal questions'],
  });
  const env = { DB: db, MASTER_KEY, INSTALLATION_ID: installation.installation_id, SESSION_SECRET, CONTACT_ENC_KEY };
  for (const channel of ['whatsapp', 'messenger']) {
    const { token } = await generateVerifyToken(db, channel);
    await connectChannel(env, channel, { accessToken: `mock-${channel}`, appSecret: `mock-${channel}-secret`, accountId: channel === 'whatsapp' ? 'MOCK-PHONE-1' : 'MOCK-PAGE-1', verifyToken: token });
  }
  await configureAiProvider(env, env.INSTALLATION_ID, { provider: 'mock', apiKey: 'mock-key-not-real', dailyCap: 100, perConversationCap: 100 });
  for (const channel of ['whatsapp', 'messenger']) {
    raw.prepare(
      `INSERT OR IGNORE INTO channel_connections (channel, status, verify_token_hash, verify_token_hint, config_version, connected_at, updated_at)
       VALUES (?, 'connected', 'h', 'hint', 1, 1, 1)`,
    ).run(channel);
    raw.prepare(`UPDATE channel_connections SET status = 'connected', last_test_detail = ? WHERE channel = ?`)
      .run(JSON.stringify({ webhook_signature_accepted: true, webhook_signature_rejected: true, inbound_test_received: true, outbound_test_sent: true, duplicate_suppressed: true }), channel);
  }
  raw.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('ai_caps', '{"dailyCap":100,"perConversationCap":100}', 1)`).run();
  raw.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('ai_test', '{"ok":true,"at":1,"detail":"ok"}', 1)`).run();
  raw.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('alerts', '{"target":"log","lastTestOk":true,"lastTestAt":1}', 1)`).run();
  await recordGateCheck(db, 'human_escalation_works', true, 'mirror-local-harness');
  await recordGateCheck(db, 'kill_switch_works', true, 'mirror-local-harness');
  const enabled = await enableAutomaticReplies(db, (e) => setAutoRepliesEnabled(db, e));
  if (!enabled.enabled) {
    // slice-4 semantics: the gate requires REAL evidence recorded through the
    // signature-verified path (evidence:true). In this disposable in-memory
    // harness we drive one real pipeline pass exactly like the tests do —
    // this NEVER touches staging or production D1.
    const boot = await handleInboundMessage(env, {
      channel: 'whatsapp', conversationId: 'gate:bootstrap:whatsapp', externalId: `boot-${crypto.randomUUID()}`,
      senderId: 'gate', body: 'gate bootstrap', occurredAt: Math.floor(Date.now() / 1000),
    }, { storage: memoryStorage(), send: sendOk, aiFetch: aiFetchFor('normal'), evidence: true });
    console.error('BOOTSTRAP:', JSON.stringify(boot));
    const retry = await enableAutomaticReplies(db, (e) => setAutoRepliesEnabled(db, e));
    if (!retry.enabled) throw new Error('harness gate setup failed: ' + JSON.stringify(retry.failing));
  }
  return { raw, env };
}

const { raw, env } = await buildEnv();
const send = sendOk;

function ev(traceId, name, t0, status = 'ok', error = null, source = 'mirror_harness') {
  if (!TRACE_ENABLED) return null;
  return { source, event: name, trace_id: traceId, ts_start: t0, duration_ms: Math.round(performance.now() - t0), status, ...(error ? { error } : {}) };
}

async function handleSend(message, sessionId) {
  const traceId = 'trc-' + crypto.randomUUID().slice(0, 12);
  const events = [];
  let t0 = performance.now();
  const push = (e) => { if (e) events.push(e); };

  push(ev(traceId, 'message_received', t0));
  t0 = performance.now();
  push(ev(traceId, 'session_loaded', t0, 'ok', null, 'mizan_internal_placeholder'));
  // NOTE: Mizan has no structured internal trace API — session/pipeline events
  // from inside the pipeline are NOT emitted by the product; only harness-level
  // events around the real call are recorded here (disclosed in the report).

  const t1 = performance.now();
  const pipeline = handleInboundMessage(env, {
    channel: 'whatsapp',
    conversationId: `mirror:${sessionId}`,
    externalId: `mirror-${crypto.randomUUID()}`,
    senderId: 'mirror-test-sender',
    body: message,
    occurredAt: Math.floor(Date.now() / 1000),
  }, { storage: memoryStorage(), send, aiFetch: aiFetchFor(mode) });
  // 8s cap so an unresponsive AI call (timeout mode) surfaces as status=timeout
  const persisted = await Promise.race([
    pipeline,
    new Promise((r) => setTimeout(() => r({ replied: false, replyReason: 'mirror_timeout', persisted: false, duplicate: false }), 8000)),
  ]);
  const dur = Math.round(performance.now() - t1);

  let status = 'ok';
  let error = null;
  let reply = null;
  if (persisted.replied) {
    // PipelineResult does not carry the reply text; the outbound row is stored
    // in `messages` — read the latest outbound row for this conversation.
    const row = await env.DB.prepare(
      `SELECT body FROM messages WHERE conversation_id = ? AND direction = 'outbound' ORDER BY created_at DESC LIMIT 1`,
    ).bind(`mirror:${sessionId}`).first();
    reply = row?.body ?? null;
  }
  if (persisted.replyReason === 'mirror_timeout') { status = 'timeout'; error = { type: 'ai_timeout', message: 'no response from AI call within 8s' }; }
  else if (persisted.replyReason && !persisted.replied) { status = 'suppressed'; error = { type: 'reply_suppressed', message: `replyReason=${persisted.replyReason}` }; }
  else if (persisted.error) { status = 'failed'; error = { type: persisted.error.type ?? 'pipeline_error', message: String(persisted.error.message ?? persisted.error).slice(0, 200) }; }
  else if (!reply && !persisted.replied) { status = 'no_reply'; error = { type: 'no_reply', message: 'pipeline returned no reply (escalated/suppressed)' }; }

  const t2 = performance.now();
  push(ev(traceId, status === 'ok' ? 'reply_generated' : 'external_call_failed', t2, status, error));
  push(ev(traceId, 'reply_mock_sent', performance.now(), status === 'ok' ? 'ok' : status, null, 'mirror_harness'));

  return {
    reply: status === 'ok' ? reply : null,
    trace_id: traceId,
    status,
    duration_ms: dur,
    pipeline_meta: { persisted: persisted.persisted === true, duplicate: persisted.duplicate === true, escalated: persisted.escalated === true, reply_reason: persisted.replyReason ?? null, replied: persisted.replied === true },
    trace_events: TRACE_ENABLED ? events : null,
    error,
  };
}

createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/send') {
    const body = await new Promise((r) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => r(JSON.parse(d || '{}'))); });
    try {
      const out = await handleSend(String(body.message ?? ''), String(body.session_id ?? 'default'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ reply: null, status: 'failed', trace_id: 'trc-exception', error: { type: e.constructor.name, message: String(e.message).slice(0, 200) }, trace_events: null, duration_ms: null }));
    }
    return;
  }
  if (req.method === 'POST' && req.url === '/mode') {
    const body = await new Promise((r) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => r(JSON.parse(d || '{}'))); });
    mode = String(body.mode ?? 'normal');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ mode }));
    return;
  }
  if (req.url === '/healthz') { res.writeHead(200); res.end(JSON.stringify({ ok: true, mode, trace: TRACE_ENABLED })); return; }
  res.writeHead(404); res.end();
}).listen(8788, '127.0.0.1', () => console.log('local mizan harness on 127.0.0.1:8788 — mode:', mode, 'trace:', TRACE_ENABLED));
