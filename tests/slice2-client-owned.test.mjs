// Slice 2 acceptance tests: setup wizard, AI caps, Messenger/WhatsApp channels,
// launch gate. Network-free: mock transports injected, real Web Crypto used.
// Run: node --import ./tests/ts-register.mjs --test tests/slice2-client-owned.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, d1Adapter, SESSION_SECRET } from './reliability-helpers.mjs';
import { encryptCredential, decryptCredential } from '../client-owned/src/credentials.ts';
import {
  WIZARD_STEPS, completeAccountChecklist, saveBusinessProfile, getWizardState,
} from '../client-owned/src/wizard.ts';
import {
  configureAiProvider, testAiProvider, checkCaps, aiReply, spendSummary,
} from '../client-owned/src/ai-provider.ts';
import {
  generateVerifyToken, connectChannel, rotateChannelToken, readChannelSecrets,
  verifyHubChallenge, verifyWebhookSignature, setKillSwitch, autoRepliesEnabled,
  escalateConversation, conversationEscalated, handleInboundMessage,
} from '../client-owned/src/channels.ts';
import { parseMessengerWebhook, sendMessengerMessage } from '../client-owned/src/messenger.ts';
import { parseWhatsAppWebhook, sendWhatsAppMessage } from '../client-owned/src/whatsapp.ts';
import { evaluateLaunchGate, enableAutomaticReplies, recordGateCheck } from '../client-owned/src/launch-gate.ts';
import { setAutoRepliesEnabled } from '../client-owned/src/channels.ts';
import { ensureInstallation } from '../client-owned/src/claim.ts';

const MASTER_KEY = 'ab'.repeat(32);

function makeEnv(extra = {}) {
  const raw = openDatabase({ extras: ['client-owned/schema.sql', 'client-owned/migration-slice2.sql'] });
  return { raw, db: d1Adapter(raw), ...extra };
}

async function channelEnv(db) {
  const installation = await ensureInstallation({ DB: db, SESSION_SECRET });
  return { DB: db, MASTER_KEY, INSTALLATION_ID: installation.installation_id, SESSION_SECRET };
}

function memoryStorage() {
  const map = new Map();
  return {
    get: (k) => Promise.resolve(map.get(k)),
    put: (k, v) => { map.set(k, v); return Promise.resolve(); },
  };
}

function mockAiFetch(response) {
  return async () => new Response(JSON.stringify(response), { status: 200 });
}

// ---------------------------------------------------------------------------
// Wizard
// ---------------------------------------------------------------------------
test('wizard: steps are sequential and gated', async () => {
  const { db } = makeEnv();
  await assert.rejects(() => saveBusinessProfile(db, { businessName: 'x', agentPersona: 'y', knowledgeBase: 'z', actionBoundaries: ['a'], escalationRules: ['escalate to human staff'] }), /account_checklist/);
  const state1 = await completeAccountChecklist(db, { hostingAccount: true, businessAndMessagingAssets: true, aiProviderAccount: true, paymentMethodsClientBilled: true });
  assert.deepEqual(state1.completed, ['account_checklist']);
  await assert.rejects(() => completeAccountChecklist(db, { hostingAccount: true }), /not confirmed/);
  await assert.rejects(() => saveBusinessProfile(db, { businessName: '', agentPersona: 'y', knowledgeBase: 'z', actionBoundaries: ['a'], escalationRules: ['b'] }), /businessName/);
  await assert.rejects(() => saveBusinessProfile(db, { businessName: 'x', agentPersona: 'y', knowledgeBase: 'z', actionBoundaries: ['a'], escalationRules: ['be polite'] }), /human-handoff/);
  const state2 = await saveBusinessProfile(db, { businessName: 'Clinic', agentPersona: 'friendly', knowledgeBase: 'faq', actionBoundaries: ['no medical advice'], escalationRules: ['hand off to a human staff member'] });
  assert.deepEqual(state2.completed, ['account_checklist', 'business_profile']);
  assert.equal(WIZARD_STEPS.length, 6);
});

// ---------------------------------------------------------------------------
// AI provider: success, failure, caps
// ---------------------------------------------------------------------------
test('ai: mock success/failure, caps enforcement, honest usage precision', async () => {
  const { db } = makeEnv();
  const env = await channelEnv(db);

  // Fail-closed: no caps configured -> no AI calls.
  const blocked = await aiReply(env, env.INSTALLATION_ID, { conversationId: 'c1', systemPrompt: 's', userMessage: 'hi' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'not_configured');

  await configureAiProvider({ DB: db, MASTER_KEY }, env.INSTALLATION_ID, { provider: 'mock', apiKey: 'sk-test-123', dailyCap: 10, perConversationCap: 1 });
  const stored = await db.prepare(`SELECT ciphertext FROM encrypted_credentials WHERE credential_type = 'ai:mock'`).first();
  assert.ok(!JSON.stringify(stored).includes('sk-test-123')); // never plaintext
  assert.equal(await decryptCredential(stored.ciphertext, MASTER_KEY, env.INSTALLATION_ID, 'ai:mock'), 'sk-test-123');

  const good = await aiReply(env, env.INSTALLATION_ID, { conversationId: 'c1', systemPrompt: 's', userMessage: 'hi', fetchImpl: mockAiFetch({ text: 'hello', usage: { prompt_tokens: 100, completion_tokens: 10 } }), costEstimator: (u) => (u.promptTokens + u.completionTokens) / 1000 });
  assert.equal(good.ok, true);
  assert.equal(good.usage.usagePrecision, 'provider_reported');
  assert.equal(good.usage.costEstimate, 0.11);

  // Per-conversation cap: 0.11 spent, cap 1.00 -> more calls until over.
  let last;
  for (let i = 0; i < 20; i++) {
    last = await aiReply(env, env.INSTALLATION_ID, { conversationId: 'c1', systemPrompt: 's', userMessage: 'hi', fetchImpl: mockAiFetch({ text: 'hello', usage: { prompt_tokens: 100, completion_tokens: 10 } }), costEstimator: () => 0.11 });
    if (!last.ok) break;
  }
  assert.equal(last.ok, false);
  assert.equal(last.capReason, 'conversation_cap_reached');

  // Daily cap reached blocks other conversations too.
  for (let i = 0; i < 80 && (await checkCaps(db, `other-${i}`)).allowed; i++) {
    await aiReply(env, env.INSTALLATION_ID, { conversationId: `other-${i}`, systemPrompt: 's', userMessage: 'hi', fetchImpl: mockAiFetch({ text: 'x', usage: { prompt_tokens: 900, completion_tokens: 100 } }), costEstimator: () => 1 });
  }
  const daily = await checkCaps(db, 'another-one');
  assert.equal(daily.allowed, false);
  assert.equal(daily.reason, 'daily_cap_reached');

  const summary = await spendSummary(db, 'c1');
  assert.match(summary.precisionNote, /provider-reported usage|estimated|unavailable/);
});

test('ai: provider failure recorded without secrets; usage unavailable stated honestly', async () => {
  const { db } = makeEnv();
  const env = await channelEnv(db);
  await configureAiProvider({ DB: db, MASTER_KEY }, env.INSTALLATION_ID, { provider: 'openai-compatible', apiKey: 'sk-real-key', dailyCap: 5, perConversationCap: 5 });
  const failing = await testAiProvider(env, env.INSTALLATION_ID, { provider: 'openai-compatible', fetchImpl: async () => new Response('{"error":"key sk-real-key invalid"}', { status: 401 }) });
  assert.equal(failing.ok, false);
  assert.equal(failing.detail, 'provider returned status 401'); // status only, body not stored
  const settingsRows = await db.prepare(`SELECT value FROM settings`).all();
  assert.ok(!JSON.stringify(settingsRows).includes('sk-real-key'));

  const noUsage = await aiReply(env, env.INSTALLATION_ID, { conversationId: 'c9', systemPrompt: 's', userMessage: 'hi', fetchImpl: mockAiFetch({ choices: [{ message: { content: 'ok' } }] }) });
  assert.equal(noUsage.ok, true);
  assert.equal(noUsage.usage.usagePrecision, 'unavailable');
  assert.equal(noUsage.usage.costEstimate, 0);
});

// ---------------------------------------------------------------------------
// Channels: verify token, connect, signature, rotation
// ---------------------------------------------------------------------------
test('messenger+whatsapp: connect, hub verification, signatures, rotation without redeploy', async () => {
  for (const channel of ['messenger', 'whatsapp']) {
    const { db, raw } = makeEnv();
    const env = await channelEnv(db);

    const { token } = await generateVerifyToken(db, channel);
    const connRow = await db.prepare(`SELECT verify_token_hash, verify_token_hint FROM channel_connections WHERE channel = ?`).bind(channel).first();
    assert.equal(connRow.verify_token_hint, token.slice(0, 4));
    assert.ok(!JSON.stringify(connRow).includes(token)); // hash only

    const challenge = await verifyHubChallenge(db, channel, new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': 'CH-42' }));
    assert.equal(challenge.ok, true);
    assert.equal(challenge.challenge, 'CH-42');
    const badToken = await verifyHubChallenge(db, channel, new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': 'x' }));
    assert.equal(badToken.ok, false);

    await connectChannel(env, channel, { accessToken: `EAAG-${channel}-token`, appSecret: 'appsecret-xyz', accountId: 'ACC-1', verifyToken: token });
    const secrets = await readChannelSecrets(env, channel);
    assert.equal(secrets.accountId, 'ACC-1');
    const rows = await raw.prepare(`SELECT ciphertext FROM encrypted_credentials`).all();
    assert.ok(!JSON.stringify(rows).includes(`EAAG-${channel}-token`));
    assert.ok(!JSON.stringify(rows).includes('appsecret-xyz'));

    // Valid signature accepted, invalid rejected.
    const body = JSON.stringify({ object: channel === 'messenger' ? 'page' : 'whatsapp_business_account' });
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('appsecret-xyz'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
    const sig = 'sha256=' + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
    assert.deepEqual(await verifyWebhookSignature('appsecret-xyz', body, sig), { valid: true });
    assert.equal((await verifyWebhookSignature('appsecret-xyz', body, 'sha256=' + '0'.repeat(64))).valid, false);
    assert.equal((await verifyWebhookSignature('appsecret-xyz', body, null)).valid, false);

    // Token rotation: new encrypted value, config_version bump, audit row.
    const before = await db.prepare(`SELECT config_version FROM channel_connections WHERE channel = ?`).bind(channel).first();
    const rotated = await rotateChannelToken(env, channel, `EAAG-${channel}-token-v2`);
    assert.equal(rotated.configVersion, before.config_version + 1);
    const secrets2 = await readChannelSecrets(env, channel);
    assert.equal(secrets2.accessToken, `EAAG-${channel}-token-v2`);
    const audits = await db.prepare(`SELECT action FROM audit_events WHERE action = 'channel_token_rotated'`).all();
    assert.ok(audits.results.length >= 1);
  }
});

test('parsing: messenger and whatsapp payloads', () => {
  const m = parseMessengerWebhook({ object: 'page', entry: [{ messaging: [{ sender: { id: 'S1' }, message: { mid: 'm.1', text: 'hello' } }, { sender: { id: 'S1' }, message: { mid: 'm.2', is_echo: true, text: 'echo' } }] }] });
  assert.deepEqual(m, { senderId: 'S1', externalId: 'm.1', text: 'hello' });
  assert.equal(parseMessengerWebhook({ object: 'other' }), null);
  const w = parseWhatsAppWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ id: 'wamid.1', from: '20100', type: 'text', text: { body: 'salam' } }] } }] }] });
  assert.deepEqual(w, { senderId: '20100', externalId: 'wamid.1', text: 'salam' });
  assert.equal(parseWhatsAppWebhook({ object: 'page' }), null);
});

test('send helpers hit the client account endpoints with client tokens (injected fetch)', async () => {
  const calls = [];
  const fetchStub = async (url, init) => { calls.push({ url, auth: init.headers.Authorization }); return new Response(JSON.stringify({ message_id: 'mid-1' }), { status: 200 }); };
  const secrets = { accessToken: 'tok', appSecret: 'sec', accountId: 'PAGE1' };
  const m = await sendMessengerMessage(secrets, 'R1', 'hi', fetchStub);
  assert.equal(m.sent, true);
  assert.match(calls[0].url, /graph\.facebook\.com\/v21\.0\/PAGE1\/messages/);
  assert.equal(calls[0].auth, 'Bearer tok');
  const w = await sendWhatsAppMessage(secrets, 'R2', 'hi', fetchStub);
  assert.equal(w.sent, true);
  assert.match(calls[1].url, /graph\.facebook\.com\/v21\.0\/PAGE1\/messages/);
});

// ---------------------------------------------------------------------------
// Pipeline: dedupe, escalation, kill switch, gate gating
// ---------------------------------------------------------------------------
function setupConnectedChannel(raw, channel) {
  raw.prepare(
    `INSERT OR IGNORE INTO channel_connections (channel, status, verify_token_hash, verify_token_hint, config_version, connected_at, updated_at)
     VALUES (?, 'connected', 'h', 'hint', 1, 1, 1)`,
  ).run(channel);
}

test('pipeline: duplicate delivery never produces a duplicate reply', async () => {
  const { db, raw } = makeEnv();
  const env = await channelEnv(db);
  setupConnectedChannel(raw, 'messenger');
  await configureAiProvider({ DB: db, MASTER_KEY }, env.INSTALLATION_ID, { provider: 'mock', apiKey: 'k', dailyCap: 100, perConversationCap: 100 });
  // Gate not passed yet -> no replies even on first delivery.
  const sends = [];
  const deps = { storage: memoryStorage(), send: async (ch, to, text) => { sends.push({ ch, to, text }); return { sent: true, providerMessageId: 'p' }; }, aiFetch: mockAiFetch({ text: 'auto reply', usage: { prompt_tokens: 1, completion_tokens: 1 } }) };
  const msg = { channel: 'messenger', conversationId: 'messenger:S1', externalId: 'm.100', senderId: 'S1', body: 'hello', occurredAt: 1 };
  const first = await handleInboundMessage(env, msg, deps);
  assert.equal(first.persisted, true);
  assert.equal(first.replied, false);
  assert.equal(first.replyReason, 'auto_replies_disabled');
  const second = await handleInboundMessage(env, msg, deps);
  assert.equal(second.duplicate, true);
  const count = raw.prepare(`SELECT COUNT(*) AS n FROM messages WHERE external_id = 'm.100'`).get();
  assert.equal(count.n, 1);
});

test('pipeline: escalation and kill switch stop automatic replies; gate is the only enabler', async () => {
  const { raw, db } = makeEnv();
  const env = await channelEnv(db);
  // Connect the channel for real (encrypted credentials), not just a row.
  const { token } = await generateVerifyToken(db, 'whatsapp');
  await connectChannel(env, 'whatsapp', { accessToken: 'wa-token', appSecret: 'wa-secret', accountId: 'WA-PHONE-1', verifyToken: token });
  await configureAiProvider({ DB: db, MASTER_KEY }, env.INSTALLATION_ID, { provider: 'mock', apiKey: 'k', dailyCap: 100, perConversationCap: 100 });
  const sends = [];
  const deps = { storage: memoryStorage(), send: async (ch, to, text) => { sends.push({ ch, to, text }); return { sent: true, providerMessageId: 'p' }; }, aiFetch: mockAiFetch({ text: 'auto', usage: null }) };

  // Failing gate -> enabling refused with the failing list.
  const refused = await enableAutomaticReplies(db, (enabled) => setAutoRepliesEnabled(db, enabled));
  assert.equal(refused.enabled, false);
  assert.ok(refused.failing.length > 0);
  assert.equal(await autoRepliesEnabled(db), false);

  await escalateConversation(db, 'whatsapp', 'whatsapp:20100', 'customer asked for a human');
  assert.equal(await conversationEscalated(db, 'whatsapp:20100'), true);
  const escalatedResult = await handleInboundMessage(env, { channel: 'whatsapp', conversationId: 'whatsapp:20100', externalId: 'w.1', senderId: '20100', body: 'hi', occurredAt: 1 }, deps);
  assert.equal(escalatedResult.replied, false);
  assert.equal(escalatedResult.escalated, true);
  await raw.prepare(`UPDATE escalations SET status = 'resolved'`).run();

  // Kill switch blocks everything even after the gate passes.
  await setKillSwitch(db, true);
  const live = await makeGatePass(raw, db);
  assert.equal(live.allPassed, true);
  await enableAutomaticReplies(db, (enabled) => setAutoRepliesEnabled(db, enabled));
  assert.equal(await autoRepliesEnabled(db), false);
  const duringKill = await handleInboundMessage(env, { channel: 'whatsapp', conversationId: 'whatsapp:20100', externalId: 'w.2', senderId: '20100', body: 'hi', occurredAt: 2 }, deps);
  assert.equal(duringKill.replyReason, 'kill_switch');
  await setKillSwitch(db, false);

  // Gate passed + kill switch off -> exactly one automatic reply per message.
  const ok = await handleInboundMessage(env, { channel: 'whatsapp', conversationId: 'whatsapp:20100', externalId: 'w.3', senderId: '20100', body: 'hi', occurredAt: 3 }, deps);
  assert.equal(ok.replied, true);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].text, 'auto');
  const outbound = raw.prepare(`SELECT direction FROM messages WHERE conversation_id = 'whatsapp:20100' AND direction = 'outbound'`).all();
  assert.equal(outbound.length, 1);
});

async function makeGatePass(raw, db) {
  // Both channels connected with all channel flags verified.
  for (const channel of ['messenger', 'whatsapp']) {
    setupConnectedChannel(raw, channel);
  }
  for (const channel of ['messenger', 'whatsapp']) {
    raw.prepare(`UPDATE channel_connections SET status = 'connected', last_test_detail = ? WHERE channel = ?`)
      .run(JSON.stringify({ webhook_signature_accepted: true, webhook_signature_rejected: true, inbound_test_received: true, outbound_test_sent: true, duplicate_suppressed: true }), channel);
  }
  // AI caps + successful test.
  db.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('ai_caps', '{"dailyCap":1,"perConversationCap":1}', 1)`).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('ai_test', '{"ok":true,"at":1,"detail":"ok"}', 1)`).run();
  // Alerts configured and tested.
  db.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('alerts', '{"target":"log","lastTestOk":true,"lastTestAt":1}', 1)`).run();
  await recordGateCheck(db, 'human_escalation_works', true, 'drive');
  await recordGateCheck(db, 'kill_switch_works', true, 'drive');
  return evaluateLaunchGate(db);
}

test('launch gate: passes only when every required check passes, then enables auto replies', async () => {
  const { db, raw } = makeEnv();
  const state = await makeGatePass(raw, db);
  assert.deepEqual(state.failing, []);
  assert.equal(state.allPassed, true);
  const enabled = await enableAutomaticReplies(db, (enabled2) => setAutoRepliesEnabled(db, enabled2));
  assert.equal(enabled.enabled, true);
  assert.equal(await autoRepliesEnabled(db), true);

  // Breaking one check re-disables: the gate is evaluated live, not stored.
  raw.prepare(`UPDATE channel_connections SET status = 'disconnected' WHERE channel = 'whatsapp'`).run();
  const after = await evaluateLaunchGate(db);
  assert.equal(after.allPassed, false);
  assert.equal(await autoRepliesEnabled(db), false);
});

test('static audit: client-owned outbound destinations stay inside the allowed boundary', async () => {
  const { raw } = makeEnv();
  const fs = await import('node:fs');
  const srcDir = new URL('../client-owned/src/', import.meta.url).pathname;
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts'));
  const allowedHosts = [/graph\.facebook\.com/, /api\.openai\.com/, /openrouter\.ai/, /mock:\/\//, /license|update/i, /localhost|example\./, /workers\.dev/, /cloudflare/];
  const offenders = [];
  for (const file of files) {
    const text = fs.readFileSync(srcDir + file, 'utf8');
    const urls = [...text.matchAll(/https:\/\/([a-z0-9.-]+)/giu)].map((m) => m[1]);
    for (const url of urls) {
      const host = url.replace(/\/.*$/, '');
      if (!allowedHosts.some((re) => re.test(host))) offenders.push(`${file}: ${host}`);
    }
  }
  assert.deepEqual(offenders, []);
  void raw;
});
