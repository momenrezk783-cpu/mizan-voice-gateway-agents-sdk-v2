// ============================================================================
// Mizan client-owned deployment — slice 2 setup/admin routes
// ============================================================================
// Wizard, AI configuration, channel connection (Messenger + WhatsApp), launch
// gate, kill switch and escalation. All routes run inside the client's own
// installation and session-authenticated where they touch configuration.

import {
  WIZARD_STEPS, getWizardState, completeAccountChecklist, saveBusinessProfile,
  type AccountChecklist, type BusinessProfile,
} from "./wizard";
import {
  configureAiProvider, testAiProvider, getAiTestResult, getCaps, getSelectedProvider,
  spendSummary, AI_PROVIDERS,
} from "./ai-provider";
import {
  CHANNELS, generateVerifyToken, connectChannel, rotateChannelToken, getChannelConnection,
  readChannelSecrets, verifyHubChallenge, verifyWebhookSignature, recordChannelTest,
  setKillSwitch, killSwitchOn, autoRepliesEnabled, escalateConversation, resolveEscalation,
  setAutoRepliesEnabled, type ChannelEnv,
} from "./channels";
import { MESSENGER_INFO, parseMessengerWebhook, sendMessengerMessage } from "./messenger";
import { WHATSAPP_INFO, parseWhatsAppWebhook, sendWhatsAppMessage } from "./whatsapp";
import { evaluateLaunchGate, enableAutomaticReplies, recordGateCheck } from "./launch-gate";
import { ensureInstallation } from "./claim";
import { LANDING_PAGE_HTML } from "./landing-page";

/** Static landing page: what this installation is and how the client uses it. */
export function serveLanding(url: URL): Response | null {
  if (url.pathname === "/landing") {
    return new Response(LANDING_PAGE_HTML, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (url.pathname === "/") return Response.redirect(`${url.origin}/landing`, 302);
  return null;
}

export type RouteEnv = ChannelEnv & { MIZAN_QUEUE: Queue };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

function channelInfo(channel: "messenger" | "whatsapp", origin: string) {
  const info = channel === "messenger" ? MESSENGER_INFO : WHATSAPP_INFO;
  return {
    channel: info.channel,
    displayName: info.displayName,
    webhookUrl: `${origin}${info.webhookPath}`,
    subscriptionFields: info.subscriptionFields,
    unverifiedSubscriptionFields: info.unverifiedSubscriptionFields,
    fieldsToCopy: info.fieldsToCopy,
  };
}

/** Session gate helper shared by admin routes. */
function unauthorized(): Response {
  return json({ error: "unauthorized" }, 401);
}

export async function handleSetupRoutes(request: Request, env: RouteEnv, url: URL, verifyAdmin: (request: Request) => Promise<boolean>): Promise<Response> {
  void verifyAdmin;
  const installation = await ensureInstallation(env);

  if (url.pathname === "/setup/wizard" && request.method === "GET") {
    const state = await getWizardState(env.DB);
    return json({
      steps: WIZARD_STEPS,
      completed: state.completed,
      checklist: state.checklist ?? null,
      businessProfile: state.businessProfile ?? null,
      installationId: installation.installation_id,
    });
  }
  if (url.pathname === "/setup/checklist" && request.method === "POST") {
    const body = (await request.json().catch(() => ({}))) as Partial<AccountChecklist>;
    try {
      const state = await completeAccountChecklist(env.DB, body);
      return json({ completed: state.completed });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "invalid checklist" }, 400);
    }
  }
  if (url.pathname === "/setup/business-profile" && request.method === "POST") {
    const body = (await request.json().catch(() => ({}))) as Partial<BusinessProfile>;
    try {
      const state = await saveBusinessProfile(env.DB, body);
      return json({ completed: state.completed });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "invalid business profile" }, 400);
    }
  }
  return json({ error: "not found" }, 404);
}

export async function handleAdminRoutes(request: Request, env: RouteEnv, url: URL, verifyAdmin: (request: Request) => Promise<boolean>): Promise<Response> {
  const installation = await ensureInstallation(env);

  // --- AI configuration -----------------------------------------------------
  if (url.pathname === "/admin/ai/config" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const body = (await request.json().catch(() => ({}))) as { provider?: string; apiKey?: string; dailyCap?: number; perConversationCap?: number; baseUrl?: string };
    try {
      const result = await configureAiProvider(env, installation.installation_id, {
        provider: body.provider as never,
        apiKey: body.apiKey ?? "",
        dailyCap: body.dailyCap ?? 0,
        perConversationCap: body.perConversationCap ?? 0,
        baseUrl: body.baseUrl,
      });
      return json({ stored: true, provider: result.provider, caps: result.caps }, 201);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "invalid AI configuration" }, 400);
    }
  }
  if (url.pathname === "/admin/ai/test" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    try {
      const result = await testAiProvider(env, installation.installation_id);
      return json({ ok: result.ok, at: result.at, detail: result.detail });
    } catch (error) {
      return json({ ok: false, detail: error instanceof Error ? error.message : "test failed" }, 400);
    }
  }
  if (url.pathname === "/admin/ai/status" && request.method === "GET") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const caps = await getCaps(env.DB);
    const test = await getAiTestResult(env.DB);
    return json({ providers: AI_PROVIDERS, selectedProvider: await getSelectedProvider(env.DB), caps, lastTest: test });
  }

  // --- Channels ---------------------------------------------------------------
  const channelMatch = /^\/admin\/channels\/(messenger|whatsapp)(\/[a-z-]+)?$/u.exec(url.pathname);
  if (channelMatch) {
    if (!(await verifyAdmin(request))) return unauthorized();
    const channel = channelMatch[1] as "messenger" | "whatsapp";
    const action = channelMatch[2] ?? "";

    if (request.method === "GET" && action === "") {
      return json({
        ...(await getChannelConnection(env.DB, channel)),
        info: channelInfo(channel, url.origin),
      });
    }
    if (request.method === "POST" && action === "/verify-token") {
      const token = await generateVerifyToken(env.DB, channel);
      // Plaintext shown exactly once; only the hash is stored.
      return json({ verifyToken: token.token, hint: token.hint }, 201);
    }
    if (request.method === "POST" && action === "/connect") {
      const body = (await request.json().catch(() => ({}))) as { accessToken?: string; appSecret?: string; accountId?: string; verifyToken?: string };
      try {
        await connectChannel(env, channel, {
          accessToken: body.accessToken ?? "",
          appSecret: body.appSecret ?? "",
          accountId: body.accountId ?? "",
          verifyToken: body.verifyToken ?? "",
        });
        return json({ connected: true }, 201);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : "connection failed" }, 400);
      }
    }
    if (request.method === "POST" && action === "/rotate-token") {
      const body = (await request.json().catch(() => ({}))) as { accessToken?: string };
      try {
        const result = await rotateChannelToken(env, channel, body.accessToken ?? "");
        return json(result, 200);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : "rotation failed" }, 400);
      }
    }
    if (request.method === "POST" && action === "/send-test") {
      // Real outbound test via the client's own credentials.
      const body = (await request.json().catch(() => ({}))) as { recipientId?: string; fetchImpl?: never };
      const secrets = await readChannelSecrets(env, channel);
      if (!secrets) return json({ error: "channel not connected" }, 400);
      const recipient = (body.recipientId ?? "").trim();
      if (!recipient) return json({ error: "recipientId required" }, 400);
      const result = channel === "messenger"
        ? await sendMessengerMessage(secrets, recipient, "Mizan setup test message")
        : await sendWhatsAppMessage(secrets, recipient, "Mizan setup test message");
      await recordChannelTest(env, channel, result.sent, result.sent ? "outbound_test_sent" : "outbound send failed");
      return json(result, result.sent ? 200 : 502);
    }
  }

  // --- Launch gate ------------------------------------------------------------
  if (url.pathname === "/admin/launch-gate" && request.method === "GET") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const state = await evaluateLaunchGate(env.DB);
    return json({ ...state, autoRepliesEnabled: await autoRepliesEnabled(env.DB), killSwitch: await killSwitchOn(env.DB) });
  }
  if (url.pathname === "/admin/launch-gate/drive" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const body = (await request.json().catch(() => ({}))) as { channel?: string; recipientId?: string; fetchImpl?: never };
    const channel = (body.channel === "whatsapp" ? "whatsapp" : "messenger") as "messenger" | "whatsapp";
    const secrets = await readChannelSecrets(env, channel);
    if (!secrets) return json({ error: `${channel} not connected` }, 400);
    const results: Record<string, boolean> = {};

    // Real crypto checks with a sample body — no vendor, no network.
    const sampleBody = JSON.stringify({ gate: "signature-self-test", channel });
    const good = await verifyWebhookSignature(secrets.appSecret, sampleBody, await signatureFor(secrets.appSecret, sampleBody));
    const bad = await verifyWebhookSignature(secrets.appSecret, sampleBody, "sha256=" + "0".repeat(64));
    results["webhook_signature_accepted"] = good.valid === true;
    results["webhook_signature_rejected"] = bad.valid === false;

    // Duplicate suppression on an isolated gate-test conversation.
    const storage = memoryStorage();
    const externalId = `gate-${crypto.randomUUID()}`;
    const send = async () => ({ sent: false });
    const { handleInboundMessage } = await import("./channels");
    const gateEnv = { ...env, INSTALLATION_ID: installation.installation_id };
    const first = await handleInboundMessage(gateEnv, { channel, conversationId: `gate:test:${channel}`, externalId, senderId: "gate", body: "gate duplicate test", occurredAt: Math.floor(Date.now() / 1000) }, { storage, send });
    const second = await handleInboundMessage(gateEnv, { channel, conversationId: `gate:test:${channel}`, externalId, senderId: "gate", body: "gate duplicate test", occurredAt: Math.floor(Date.now() / 1000) }, { storage, send });
    results["duplicate_suppressed"] = first.persisted === true && second.duplicate === true;

    // Escalation: create and resolve on the gate-test conversation.
    const escalation = await escalateConversation(env.DB, channel, `gate:test:${channel}`, "launch gate self-test");
    const escalated = escalation.escalated === true;
    const resolved = (await env.DB.prepare(`SELECT id FROM escalations WHERE conversation_id = ? AND status = 'open'`).bind(`gate:test:${channel}`).first<{ id: string }>())?.id;
    results["human_escalation_works"] = escalated && Boolean(resolved);
    if (resolved) await resolveEscalation(env.DB, resolved);

    // Kill switch: toggle on, verify off-state, restore.
    const before = await killSwitchOn(env.DB);
    await setKillSwitch(env.DB, true);
    const blockedWhileOn = !(await autoRepliesEnabled(env.DB));
    await setKillSwitch(env.DB, before);
    results["kill_switch_works"] = blockedWhileOn;

    // Inbound test: recorded by the webhook handler when a real test message
    // arrives; outbound test here if the client supplied a recipient.
    if (body.recipientId) {
      const sent = channel === "messenger"
        ? await sendMessengerMessage(secrets, body.recipientId.trim(), "Mizan launch-gate test message")
        : await sendWhatsAppMessage(secrets, body.recipientId.trim(), "Mizan launch-gate test message");
      results["outbound_test_sent"] = sent.sent;
    }

    // Only record checks that were actually exercised this drive.
    for (const [check, passed] of Object.entries(results)) {
      await recordGateCheck(env.DB, check as never, passed, passed ? `verified on ${channel}` : `failed on ${channel}`);
    }
    await recordChannelTest(env, channel, Object.values(results).every(Boolean), JSON.stringify(results));
    return json({ channel, results }, 200);
  }
  if (url.pathname === "/admin/launch-gate/enable-auto-replies" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const result = await enableAutomaticReplies(env.DB, (enabled) => setAutoRepliesEnabled(env.DB, enabled));
    if (!result.enabled) return json({ error: "launch gate has failing checks", failing: result.failing }, 403);
    return json({ enabled: true }, 200);
  }

  // --- Kill switch & escalation ------------------------------------------------
  if (url.pathname === "/admin/kill-switch" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const body = (await request.json().catch(() => ({}))) as { on?: boolean };
    await setKillSwitch(env.DB, body.on === true);
    return json({ killSwitch: body.on === true });
  }
  if (url.pathname === "/admin/escalate" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const body = (await request.json().catch(() => ({}))) as { channel?: string; conversationId?: string; reason?: string };
    if (body.channel !== "messenger" && body.channel !== "whatsapp") return json({ error: "invalid channel" }, 400);
    if (!body.conversationId) return json({ error: "conversationId required" }, 400);
    const result = await escalateConversation(env.DB, body.channel, body.conversationId, body.reason ?? "manual escalation");
    return json(result, 201);
  }

  // --- Client-configured alerts --------------------------------------------------
  if (url.pathname === "/admin/alerts" && request.method === "PUT") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const body = (await request.json().catch(() => ({}))) as { target?: string; url?: string };
    if (!body.target || (body.target === "webhook" && !body.url)) return json({ error: "alert target required" }, 400);
    await env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('alerts', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(JSON.stringify({ target: body.target, url: body.url ?? null, lastTestOk: false, lastTestAt: null }), Math.floor(Date.now() / 1000))
      .run();
    return json({ configured: true }, 201);
  }
  if (url.pathname === "/admin/alerts/test" && request.method === "POST") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'alerts'`).first<{ value: string }>();
    if (!row) return json({ error: "alerts not configured" }, 400);
    const alerts = JSON.parse(row.value) as { target?: string; url?: string | null };
    let ok = false;
    if (alerts.target === "webhook" && alerts.url) {
      try {
        const response = await fetch(alerts.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "mizan_alert_test", at: Date.now() }) });
        ok = response.ok;
      } catch {
        ok = false;
      }
    } else if (alerts.target === "log") {
      ok = true; // local audit-log target: always deliverable
    }
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `UPDATE settings SET value = ?, updated_at = ? WHERE key = 'alerts'`,
    )
      .bind(JSON.stringify({ ...alerts, lastTestOk: ok, lastTestAt: now }), now)
      .run();
    return json({ tested: true, ok });
  }

  // --- Spend summary -----------------------------------------------------------
  if (url.pathname === "/admin/ai/spend" && request.method === "GET") {
    if (!(await verifyAdmin(request))) return unauthorized();
    const url2 = new URL(request.url);
    return json(await spendSummary(env.DB, url2.searchParams.get("conversationId")));
  }

  return json({ error: "not found" }, 404);
}

async function signatureFor(appSecret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return "sha256=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function memoryStorage() {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string): Promise<T | undefined> { return Promise.resolve(map.get(key) as T | undefined); },
    put<T>(key: string, value: T): Promise<void> { map.set(key, value); return Promise.resolve(); },
  };
}

// ---------------------------------------------------------------------------
// Webhook intake for both channels: GET verification + POST signature check +
// immediate queue handoff. No plaintext secrets, tokens or full bodies logged.
// ---------------------------------------------------------------------------

export async function handleChannelWebhook(request: Request, env: RouteEnv, url: URL, channel: "messenger" | "whatsapp"): Promise<Response> {
  if (request.method === "GET") {
    const verification = await verifyHubChallenge(env.DB, channel, url.searchParams);
    if (!verification.ok) return new Response(null, { status: 403 });
    return new Response(verification.challenge, { status: 200 });
  }
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);

  const rawBody = await request.text();
  const secrets = await readChannelSecrets(env, channel);
  if (!secrets) return json({ error: "channel not configured" }, 404);
  const signature = await verifyWebhookSignature(secrets.appSecret, rawBody, request.headers.get("x-hub-signature-256"));
  if (!signature.valid) return json({ error: "invalid signature" }, 403);

  const parsed = (await request.json().catch(() => null)) as unknown;
  const message = channel === "messenger" ? parseMessengerWebhook(parsed) : parseWhatsAppWebhook(parsed);
  if (!message) return json({ received: true, processed: false }, 200); // receipts, reads, statuses

  const installation = await ensureInstallation(env);
  await env.MIZAN_QUEUE.send({
    type: "process_message",
    channel,
    conversationId: `${channel}:${message.senderId}`,
    externalId: message.externalId,
    body: message.text,
    occurredAt: Math.floor(Date.now() / 1000),
  });
  void installation;
  // Acknowledge immediately; processing happens on the queue.
  return json({ received: true, queued: true }, 202);
}
