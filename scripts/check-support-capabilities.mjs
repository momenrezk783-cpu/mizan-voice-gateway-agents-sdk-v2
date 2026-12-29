// Focused offline verification of the actual /support and customer inbox Worker routes.
import assert from 'node:assert/strict';
import { createHmac, randomUUID, randomBytes, createCipheriv } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { build as bundleSource } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_readConfig, unstable_splitSqlQuery } from 'wrangler';

const directory = mkdtempSync(join(tmpdir(), 'mizan-support-fixture-'));
const origin = 'https://www.mizanconsult.com';
const sessionSecret = 'fixture-only-session-secret-012345678';
const contactKey = 'ab'.repeat(32);
const primaryToken = '123456:fixture_primary_abcdefghijklmnopqrstuvwxyz';
const modelCalls = [];
const telegramReplies = [];
const unexpected = [];
let db, mf, revokeOnModelCall = false, askIntegrations = false;

function cookie(id, slug, role) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ id, tenantSlug: slug, role,
    email: id + '@fixture.invalid', iat: now, exp: now + 600 }));
  return '__Host-mizan_session=' + payload.toString('base64url') + '.' +
    createHmac('sha256', sessionSecret).update(payload).digest('base64url');
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(contactKey, 'hex'), iv);
  return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

function completion(content, toolCalls) {
  return Response.json({ id: 'fixture-completion', object: 'chat.completion', created: 1, model: 'fixture-model',
    choices: [{ index: 0, finish_reason: toolCalls ? 'tool_calls' : 'stop',
      message: { role: 'assistant', content, ...(toolCalls && { tool_calls: toolCalls }) } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
}

try {
  const build = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
    '--config', 'wrangler.toml', '--outdir', directory], {
    encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  assert.equal(build.status, 0, 'Local Wrangler build failed');
  const { vars } = unstable_readConfig({ config: 'wrangler.toml' });
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, modulesRoot: directory, scriptPath: join(directory, 'index.js'),
    compatibilityDate: '2026-11-08', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'fixture-in-memory-database' },
    bindings: { ...vars, MIZAN_ACCOUNT_ORIGIN: origin,
      SESSION_SECRET: sessionSecret, CONTACT_ENC_KEY: contactKey,
      META_APP_SECRET: 'fixture-meta-secret', META_VERIFY_TOKEN: 'fixture-meta-verify',
      TELEGRAM_BOT_TOKEN: primaryToken, TELEGRAM_WEBHOOK_SECRET: 'fixture-primary-secret',
      VOICE_LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'fixture-model-key',
      OPENROUTER_BASE_URL: 'https://model.fixture.invalid/v1', OPENROUTER_MODEL: 'fixture-model',
    },
    outboundService: async request => {
      const target = new URL(request.url);
      if (target.origin === 'https://model.fixture.invalid' && target.pathname === '/v1/chat/completions') {
        const body = await request.json();
        modelCalls.push(body);
        if (askIntegrations || revokeOnModelCall) {
          if (revokeOnModelCall) {
            await db.prepare("UPDATE portal_users SET role='employee' WHERE id='owner'").run();
          }
          revokeOnModelCall = false;
          askIntegrations = false;
          return completion(null, [{ id: 'fixture-tool-1', type: 'function',
            function: { name: 'integrations', arguments: '{}' } }]);
        }
        return completion('Synthetic response');
      }
      if (target.origin === 'https://api.telegram.org' && target.pathname === '/bot' + primaryToken + '/sendMessage') {
        telegramReplies.push(await request.json());
        return Response.json({ ok: true, result: { message_id: 999 } });
      }
      unexpected.push(target.origin);
      return new Response('Unexpected fixture destination', { status: 500 });
    },
  }));
  db = await mf.getD1Database('DB');
  for (const file of ['schema.sql', 'migration-001.sql', 'migration-007.sql', 'migration-008.sql', 'migration-009.sql', 'migration-018.sql']) {
    const statements = unstable_splitSqlQuery(readFileSync(file, 'utf8'));
    await db.batch(statements.map(statement => db.prepare(statement)));
  }
  await db.batch([
    db.prepare("INSERT INTO tenants(id,slug,name,plan_tier) VALUES ('one','one','Fixture One','self_serve'),('two','two','Fixture Two','production_pbx')"),
    db.prepare("INSERT INTO portal_users(id,tenant_slug,email,password_hash,role) VALUES ('owner','one','owner@fixture.invalid','fixture','clinic_admin'),('employee','one','employee@fixture.invalid','fixture','employee'),('other','two','other@fixture.invalid','fixture','clinic_admin')"),
    db.prepare(`INSERT INTO subscription_checkouts(id,email,tenant_slug,organization,mode,plan_id,card_integration,recurring_integration,
      amount_piasters,voice_seconds,messages,concurrency,terms_version,state,expires_at)
      VALUES ('checkout','owner@fixture.invalid','one','Fixture One','sandbox','fixture','fixture','fixture',100,600,50,1,'fixture','paid',unixepoch()+3600)`),
    db.prepare("INSERT INTO tenant_subscriptions(tenant_slug,checkout_id,provider_id,paid_start,paid_until) VALUES ('one','checkout','fixture-sub',unixepoch()-60,unixepoch()+3600)"),
    db.prepare("CREATE TABLE telegram_links(chat_id TEXT PRIMARY KEY,tenant_slug TEXT NOT NULL,linked_at INTEGER)"),
    db.prepare("CREATE TABLE telegram_operator_grants(chat_id TEXT PRIMARY KEY,tenant_slug TEXT NOT NULL,portal_user_id TEXT NOT NULL)"),
    db.prepare("INSERT INTO telegram_links(chat_id,tenant_slug) VALUES ('10001','one'),('10002','one')"),
    db.prepare("INSERT INTO telegram_operator_grants VALUES ('10001','one','owner')"),
  ]);
  const messengerId = randomUUID(), telegramId = randomUUID();
  const thread = randomUUID(), acceptedId = randomUUID(), reviewId = randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO customer_channels(id,tenant_slug,provider,external_id,label,credential_enc,revision,state)
      VALUES (?,'one','messenger','12345','Fixture Page',?,'rev-meta','connected'),
      (?,'one','telegram','12346','Fixture Bot',?,'rev-telegram','connected')`)
      .bind(messengerId, encrypt(JSON.stringify({ token: 'fixture-meta-page-token' })), telegramId, encrypt('fixture-telegram-token')),
    db.prepare("INSERT INTO customer_threads(id,tenant_slug,channel_id) VALUES (?,'one',?)").bind(thread, messengerId),
    db.prepare(`INSERT INTO customer_messages(id,tenant_slug,channel_id,channel_revision,thread_id,event_id,body_enc,received_at,state,receipt_id)
      VALUES (?,'one',?,'rev-meta',?,'fixture-accepted',?,unixepoch(),'accepted','fixture-receipt'),
      (?,'one',?,'rev-meta',?,'fixture-review',?,unixepoch(),'review',NULL)`)
      .bind(acceptedId, messengerId, thread, encrypt(JSON.stringify({ sender: '12347', name: 'Fixture', text: 'Fixture question' })),
        reviewId, messengerId, thread, encrypt(JSON.stringify({ sender: '12347', name: 'Fixture', text: 'Fixture review' }))),
  ]);

  const ownerCookie = cookie('owner', 'one', 'clinic_admin');
  const employeeCookie = cookie('employee', 'one', 'employee');
  const otherCookie = cookie('other', 'two', 'clinic_admin');
  async function request(path, userCookie, body) {
    return mf.dispatchFetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(userCookie && { Cookie: userCookie }), ...(body !== undefined && { Origin: origin, 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
  }
  function runtime(call) {
    const system = call.messages.find(message => message.role === 'system').content;
    const facts = JSON.parse(system.match(/<runtime_data>\n([\s\S]*?)\n<\/runtime_data>/)[1]);
    const registered = (call.tools ?? []).map(tool => tool.function.name);
    assert.deepEqual(new Set(facts.availableTools), new Set(registered));
    return facts;
  }
  const cap = (facts, id) => facts.capabilities.find(capability => capability.id === id);
  async function support(userCookie) {
    const before = modelCalls.length;
    const res = await request('/api/client/support', userCookie, { body: 'Which tools are available?' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).escalated, false);
    assert.ok(modelCalls.length > before);
    return runtime(modelCalls[before]);
  }

  assert.equal((await request('/support')).status, 200);
  assert.equal((await request('/api/client/support', null, { body: 'fixture' })).status, 401);
  askIntegrations = true;
  const active = await support(ownerCookie);
  const integrationResult = modelCalls.at(-1).messages.find(message => message.role === 'tool');
  assert.ok(integrationResult);
  const integrationData = JSON.parse(integrationResult.content);
  assert.equal(integrationData.ok, true);
  assert.equal(cap(integrationData.data, 'messenger').customerInbox.connection, 'connected');
  assert.deepEqual(integrationData.data.subscription, active.subscription);
  assert.ok(!JSON.stringify(integrationData).includes('fixture-meta-page-token'));
  assert.equal(active.role, 'tenant_admin');
  assert.deepEqual(active.subscription, { paymentRequired: true, status: 'active', customerMessagingAllowed: true });
  assert.equal(cap(active, 'messenger').status, 'configured');
  assert.deepEqual(cap(active, 'messenger').customerInbox, {
    connection: 'connected', credentialStored: true, providerEnabled: true, dashboardInboxAvailable: true,
    dashboardReplyEligible: true, confirmedReplyForCurrentConnection: true, supportSend: false, voiceSend: false,
  });
  assert.equal(cap(active, 'facebook').status, 'unavailable');
  assert.equal(cap(active, 'telegram').primaryBot, 'configured');
  assert.equal(cap(active, 'telegram').primaryBotOwnerGrant, true);
  assert.equal(cap(active, 'telegram').customerInbox.connection, 'connected');
  assert.ok(active.availableTools.includes('integrations'));
  assert.ok(!active.availableTools.some(name => /messenger|mail|send_message|publish/.test(name)));
  const channelManifest = await (await request('/api/client/channels', ownerCookie)).json();
  assert.equal(channelManifest.channels.find(channel => channel.provider === 'messenger').tested, true);
  let inbox = await (await request('/api/client/inbox', ownerCookie)).json();
  assert.equal(inbox.messages.find(message => message.id === reviewId).canReply, true);

  const employee = await support(employeeCookie);
  assert.equal(employee.role, 'employee');
  assert.equal(employee.subscription, undefined);
  assert.equal(cap(employee, 'messenger'), undefined);
  assert.equal(employee.availableTools.includes('integrations'), false);
  assert.equal(employee.availableTools.includes('propose_provider_export'), false);
  assert.equal((await request('/api/client/channels', employeeCookie)).status, 403);
  const other = await support(otherCookie);
  assert.equal(cap(other, 'messenger').customerInbox.connection, 'disconnected');
  assert.equal(cap(other, 'telegram').primaryBotOwnerGrant, false);
  assert.equal(cap(other, 'messenger').customerInbox.dashboardReplyEligible, false);
  assert.deepEqual(other.subscription, { paymentRequired: false, status: 'unknown', customerMessagingAllowed: true });
  assert.equal((await request('/api/client/inbox/' + reviewId, otherCookie, { action: 'reply', text: 'fixture' })).status, 404);

  await db.prepare("UPDATE tenant_subscriptions SET paid_until=unixepoch()-1 WHERE tenant_slug='one'").run();
  const expired = await support(ownerCookie);
  assert.equal(expired.subscription.status, 'expired');
  assert.equal(cap(expired, 'messenger').customerInbox.connection, 'connected');
  assert.equal(cap(expired, 'messenger').customerInbox.dashboardReplyEligible, false);
  inbox = await (await request('/api/client/inbox', ownerCookie)).json();
  assert.equal(inbox.messages.find(message => message.id === reviewId).canReply, false);
  assert.equal((await request('/api/client/inbox/' + reviewId, ownerCookie, { action: 'reply', text: 'fixture' })).status, 409);
  assert.equal((await request('/api/client/channels/messenger/connect', ownerCookie, { consent: true })).status, 402);
  await db.prepare("DELETE FROM tenant_subscriptions WHERE tenant_slug='one'").run();
  const unknown = await support(ownerCookie);
  assert.deepEqual(unknown.subscription, { paymentRequired: true, status: 'unknown', customerMessagingAllowed: false });
  assert.equal(cap(unknown, 'messenger').customerInbox.dashboardReplyEligible, false);
  assert.equal((await request('/api/client/channels/messenger/connect', ownerCookie, { consent: true })).status, 402);

  // Existing authenticated primary Telegram operator and ordinary Telegram customer.
  async function telegram(chatId) {
    const before = modelCalls.length;
    const res = await mf.dispatchFetch(origin + '/webhooks/telegram', { method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'fixture-primary-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { chat: { id: chatId, type: 'private' }, from: { id: chatId }, text: 'Fixture question' } }),
    });
    assert.equal(res.status, 200);
    assert.ok(modelCalls.length > before);
    return runtime(modelCalls[before]);
  }
  const operator = await telegram(10001);
  assert.equal(operator.role, 'tenant_admin');
  assert.equal(operator.channel, 'telegram');
  assert.equal(cap(operator, 'messenger').customerInbox.connection, 'connected');
  assert.equal(cap(operator, 'telegram').primaryBotOwnerGrant, true);
  assert.ok(operator.availableTools.includes('integrations'));
  const customer = await telegram(10002);
  assert.equal(customer.role, 'public_customer');
  assert.deepEqual(customer.availableTools, []);
  assert.equal(cap(customer, 'messenger'), undefined);
  assert.equal(telegramReplies.length, 2);

  // Revoke the member after tools were registered; the execution-side role check must reject.
  revokeOnModelCall = true;
  await support(ownerCookie);
  const last = modelCalls.at(-1);
  const toolResult = last.messages.find(message => message.role === 'tool');
  assert.ok(toolResult, 'Model must receive the server-side tool result');
  assert.match(JSON.stringify(toolResult.content), /forbidden/);
  assert.equal((await request('/api/client/channels', ownerCookie)).status, 403);

  // Check the existing public voice registry directly. No owner or direct send
  // tool may be introduced by discovery of a connected customer channel.
  const voiceBundle = await bundleSource({ entryPoints: ['src/agent-env.ts'], bundle: true,
    platform: 'node', format: 'cjs', write: false });
  const voicePath = join(directory, 'voice-fixture.cjs');
  writeFileSync(voicePath, voiceBundle.outputFiles[0].contents);
  const { limitedEnvironment, voiceTools } = createRequire(import.meta.url)(voicePath);
  const publicVoice = limitedEnvironment();
  assert.deepEqual(voiceTools(publicVoice, 'browser', [], true), []);
  publicVoice.limited = false;
  for (const channel of ['browser', 'phone']) {
    const names = voiceTools(publicVoice, channel, [], true).map(tool => tool.name);
    assert.ok(names.includes('update_slots'));
    assert.ok(!names.includes('integrations'));
    assert.ok(!names.some(name => /messenger|telegram|mail|send_message|publish/.test(name)));
  }
  assert.deepEqual(unexpected, []);
  console.log('Support route, model registry, provider facts, role revocation, tenant isolation, subscription policy, Telegram paths passed');
} finally {
  await mf?.dispose();
  rmSync(directory, { recursive: true, force: true });
}
