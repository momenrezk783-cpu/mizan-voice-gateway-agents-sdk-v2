import { personalMessengerApi, recoverPersonalMessenger } from './lib/messenger-personal';
import { personalWhatsAppApi, recoverPersonalWhatsApp } from './lib/whatsapp-personal';
import { personalTelegramApi, recoverPersonalTelegram } from './lib/telegram-personal';
import { expireTtsClips } from './lib/glassbox-tts';
import { glassboxApi } from './lib/glassbox';
import { createWorkspaceApp } from './lib/workspace-app';
import { expireGlassboxEvents } from './lib/glassbox-events';
import { analyticsApi, type AnalyticsEnv } from './lib/analytics';
import { createZohoMailApiMailer, type ZohoMailApiEnv } from "./lib/mail/zoho-api";
// ============================================================================
// Mizan Voice Gateway — Worker Entry Point (Agents SDK v2)
// ============================================================================
// Single unified worker handling:
//   - Voice agent WebSocket routing (via routeAgentRequest)
//   - Public patient voice page (/c/:slug)
//   - Clinic portal API (/api/client/*)
//   - Admin dashboard API (/api/admin/*)
//   - Background queue consumer (D1 recording, session finalization)
//   - Scheduled tasks (pilot expiry, stale session cleanup)
//   - Static assets (SPA fallback)
// ============================================================================

import { MizanVoiceAgent, routeAgentRequest, type BackgroundMessage } from "./agent";
import { resolveTenant, resolveTenantByDomain, getTenantKnowledge, invalidateTenantCache, invalidateGlobalCache } from "./lib/tenant";
import { createTenant, knowledgeStatement } from "./lib/tenant-creation";
import { getSessionUser, createSessionResponse, clearSessionCookie, canAccessTenant, hashPassword, verifyPassword } from "./lib/auth";
import { ensureSupportSchema, listSupportMessages, addSupportMessage, ensureChatSchema, listChatMessages, addChatMessage, chatDailyCount, listSupportThreads, validateSupportBody, generateSupportReply } from "./lib/support";
import { confirmOutbound, type OutboundEnv } from "./lib/owner-outbound";
import { storedReportResponse } from "./lib/report-files";
import { artifactsApi } from "./lib/artifacts/api";
import { browserNodeApi, type BrowserNodeEnv } from "./lib/browser-node";
import { listChatTasks, ownerTaskAllowed, startOwnerTask, retryOwnerTask, formatOwnerTask, acknowledgeOwnerTask } from "./lib/owner-tasks";
import { ensureTelegramSchema, telegramSecretOk, readTelegramUpdate, tenantForChat, telegramOperator, linkChat, sendTelegramMessage, setTelegramWebhook } from "./lib/telegram";
import { encryptPII, decryptPII, redactPII } from "./lib/crypto";
import { EMBEDDED_UI_ASSETS } from "./lib/ui-assets";
import { parseSearchInput, searchClientData, searchAdminData } from "./lib/search";
import { loginRateKey, loginThrottleCheck, recordFailedLogin } from "./lib/login-throttle";
import { summarizeLatency } from "./lib/operational-metrics";
import { Observability, type ObservabilitySnapshot } from "./lib/observability";
import { evaluateAlerts, type Alert } from "./lib/alerts";
import { TenantRateLimiter } from "./lib/rate-limit";
import {operationsApi,runOperationsCron} from './lib/operations';
import {zohoApi} from './lib/zoho/api';
import { isRequestStatus, listTenantRequests, updateTenantRequestStatus } from "./lib/crm";
import { businessSummary, createOpportunity, getBusinessReceipt, getCustomerProfile, listOpportunities, listTasks, scheduleTask, updateOpportunity, updateTaskStatus } from "./lib/business-core";
import {MIZAN_PROFILE} from "./lib/mizan-profile";
import {CENTRAL_LEGAL, centralLegalTarget} from "./lib/central-legal";
import { widgetScript } from "./lib/widget-script";
import { centralAuthStart, centralAuthCallback } from "./lib/central-auth";
import { httpsOnlyResponse } from "./lib/https-only";
import {submitQuote,listQuotes,updateQuote,syncQuoteOpportunity,listClientQuotes} from "./lib/quote-requests";
import {readCallContact} from "./lib/private-contact";
import { processBackgroundMessage } from "./lib/background";
import { isCallJob, stageCallJob, finishCallJob, recoverCallJobs } from "./lib/background-outbox";
import { recoverExternalActions } from "./lib/integrations/durable";
import { recoverLearningObservations } from "./lib/learning-observation";
import { learningReviewApi, learningReviewKeyPath } from "./lib/learning-review";
import { getTenantMonthlyUsage, getUtcMonthBounds } from "./lib/billing";
import { zohoMailer } from './lib/mail/zoho';
import { cleanAccountLinks } from './lib/subscriptions/accounts';
import { cleanRegistrations } from './lib/registration';
import { paymobWebhook, publicAccountApi, subscriptionApi, type CommerceEnv } from './lib/subscriptions/api';
import { reconcileCommerce } from './lib/subscriptions/ledger';
import { runXPayRenewals, xpayWebhook } from './lib/subscriptions/xpay';
import { customerMessagingApi, customerTelegramWebhook } from './lib/customer-messaging/api';
import { processCustomerMessage, receiveMetaCustomerMessage, recoverCustomerMessages, type CustomerEnv } from './lib/customer-messaging/messages';
import { enabledChannel } from './lib/customer-messaging/providers';
import { integrationsApi, integrationsAdminApi, type IntegrationsApiEnv } from './lib/integrations/api';

// Re-export the Agent class so Wrangler can find it
export { MizanVoiceAgent };
import { UUID, privateVoiceKey, reserveVoiceCall, voiceAdmissionDiagnostics, readCallTicket, verifyEndTicket, claimVoiceCall, releaseVoiceCall, releaseReservedVoiceCall, cleanupVoiceCalls } from "./lib/voice-access";
import { reportTelephonyCapabilities } from "./lib/telephony/capabilities";
import { recordVoiceConsent, listVoiceConsentReceipts, getVoiceConsentReceipt } from "./lib/voice-consent";
import { deviceApi, cleanupVoiceDevices, enrollDevice, rotateDeviceSecret, revokeDevice, listDevices, gatewayStatus, allowedDeviceTenants, reviewDeviceCallback } from "./lib/voice-devices";
import { InputError, readJsonBody, validateFields, text, integer, oneOf, domain, logo } from "./lib/request-validation";
import { migrateLegacyCrmContacts } from "./lib/secure-crm";
import { redactedEnvKeys, runtimeDiagnostics } from "./lib/runtime-config";
import { cleanupMessageRetention } from "./lib/retention";

import {messengerWebhook} from './lib/messenger';
import {whatsappWebhook} from './lib/whatsapp';
import {recoverMetaOutbound} from './lib/meta-outbound';
import {companyApi,runCompany,runQueuedCompanyTask,type FleetBindings} from './lib/company';

import { crmOAuth, crmOAuthPath, zohoOAuthCallbackPage, type ZohoOAuthEnv } from "./lib/zoho/oauth";

interface Env extends BrowserNodeEnv, OutboundEnv, AnalyticsEnv, FleetBindings, ZohoMailApiEnv, ZohoOAuthEnv, CommerceEnv, CustomerEnv, IntegrationsApiEnv {
  META_VERIFY_TOKEN?: string;
  META_GRAPH_VERSION?:string;
  COMPANY_OPERATIONS?:string;
  CENTRAL_AUTH_ENABLED?:string;
  ENTITLEMENTS_ENFORCED?:string;
  MIZAN_HUB_ORIGIN?:string;
  MIZAN_HUB_CLIENT_ID?:string;
  MIZAN_HUB_CLIENT_SECRET?:string;
  MIZAN_HUB_TENANT_MAP?:string;
  LEARNING_OBSERVATION_TENANT?: string;
  DB: D1Database;
  TENANT_CONFIG: KVNamespace;
  AUDIO_BUCKET?: R2Bucket;
  AI: Ai;
  VOICE_METRICS?: AnalyticsEngineDataset;
  BACKGROUND_QUEUE: Queue<BackgroundMessage>;
  ASSETS: Fetcher;
  SESSION_SECRET: string;
  CONTACT_ENC_KEY: string;
  ADMIN_PASSKEY_HASH: string;
  DEEPGRAM_API_KEY?: string;
  ELEVENLABS_TTS_KEY?: string;
  MIZAN_VOICE_ID?: string;
  VOICE_WS_BASE: string;
  PRIMARY_LLM: string;
  FALLBACK_LLM: string;
  VOICE_LLM_PROVIDER?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_BASE_URL?: string;
  COMPOSIO_API_KEY?: string;
  COMPOSIO_ALLOWED_TOOLS?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  ENVIRONMENT: string;
  VOICE_DEVICE_TENANTS?: string;
  MESSAGE_RETENTION_DAYS?: string;
  MESSENGER_CONVERSATION_DAILY_LIMIT?: string;
  MESSENGER_TENANT_DAILY_LIMIT?: string;
}

const tenantLearningRoute = new RegExp(`^/api/client/learning${learningReviewKeyPath}$`, 'u');
const adminLearningRoute = new RegExp(`^/api/admin/tenants/([a-z0-9][a-z0-9-]{1,62})/learning${learningReviewKeyPath}$`, 'u');

const PCM_PROCESSOR_WORKLET_JS = "// PCM Processor — AudioWorkletNode\n// Converts Float32 audio (16,000 Hz mono) to 16-bit signed little-endian PCM (linear16)\n// and batches 1024 samples (2048 bytes / 64ms) per frame to minimize WebSocket event overhead.\n// Keep equal to the inline worklet's CHUNK_SAMPLES on the /c/* page; this file is only the fallback.\n// Loaded via: audioCtx.audioWorklet.addModule('/pcm-processor.js')\n\nconst CHUNK_SAMPLES = 1024;\n\nclass PCMProcessor extends AudioWorkletProcessor {\n  constructor() {\n    super();\n    this._buffer = new Int16Array(CHUNK_SAMPLES);\n    this._offset = 0;\n    this.port.onmessage = (event) => {\n      if (event.data && event.data.type === 'flush') {\n        this._flushPartial();\n      }\n    };\n  }\n\n  _flushPartial() {\n    if (this._offset > 0) {\n      const slice = this._buffer.slice(0, this._offset);\n      this.port.postMessage(slice.buffer, [slice.buffer]);\n      this._offset = 0;\n    }\n  }\n\n  process(inputs) {\n    const input = inputs[0];\n    if (input && input[0]) {\n      const float32 = input[0];\n      for (let i = 0; i < float32.length; i++) {\n        const raw = float32[i];\n        const s = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;\n        this._buffer[this._offset++] = s < 0 ? s * 0x8000 : s * 0x7FFF;\n        if (this._offset >= CHUNK_SAMPLES) {\n          const out = this._buffer.slice(0, CHUNK_SAMPLES);\n          this.port.postMessage(out.buffer, [out.buffer]);\n          this._offset = 0;\n        }\n      }\n    }\n    return true;\n  }\n}\n\nregisterProcessor('pcm-processor', PCMProcessor);\n";

const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "microphone=(self), camera=()",
  "Content-Security-Policy": "base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
  // Only honoured over https; it makes browsers refuse a later plain-http hop.
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains"
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://mizanconsult.com",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Credentials": "true",
};

const accountMailer = (env: Env) => env.ENVIRONMENT === 'production' && env.MIZAN_ACCOUNT_MAIL_TRANSPORT === 'zoho_api'
  ? createZohoMailApiMailer(env, fetch, true) : zohoMailer(env);

// ---------------------------------------------------------------------------
// Main Entry Point
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Keys and customer data never travel over plain http.
    const insecure = httpsOnlyResponse(request, url, securityHeaders);
    if (insecure) return insecure;

    // The canonical legal documents live on AI Hub. Old links keep working through a
    // permanent redirect instead of a second copy that drifts from the central text.
    const centralLegal = centralLegalTarget(url.pathname);
    if (centralLegal && (request.method === "GET" || request.method === "HEAD")) {
      const target = new URL(centralLegal);
      if (url.search) target.search = url.search;
      return Response.redirect(target.href, 301);
    }

    if (url.pathname === crmOAuthPath + '/callback' && request.method === 'GET') return zohoOAuthCallbackPage(url);

    const paymentHook = url.pathname.match(/^\/webhooks\/paymob\/(sandbox|live)\/(transaction|subscription)$/u);
    if (paymentHook) return paymobWebhook(request, env, paymentHook[1] === 'live' ? 'live' : 'sandbox', paymentHook[2]);
    if (url.pathname === '/webhooks/xpay') return xpayWebhook(request, env);

    const customerTelegram = url.pathname.match(/^\/webhooks\/customer\/telegram\/([^/]+)$/u);
    if (customerTelegram) return customerTelegramWebhook(request, env, customerTelegram[1]);
    if (url.pathname === '/webhooks/telegram') return handleTelegramWebhook(request, env);
    const legacyMeta = env.COMPANY_OPERATIONS === 'enabled';
    if (url.pathname === '/webhooks/meta/whatsapp') {
      const customer = enabledChannel(env, 'whatsapp');
      if (customer || legacyMeta) return whatsappWebhook(request, env,
        customer ? event => receiveMetaCustomerMessage(env, 'whatsapp', event) : undefined, legacyMeta);
    }
    if (url.pathname === '/webhooks/meta/messenger') {
      const customer = enabledChannel(env, 'messenger');
      if (customer || legacyMeta) return messengerWebhook(request, env, ctx,
        customer ? event => receiveMetaCustomerMessage(env, 'messenger', event) : undefined, legacyMeta);
    }

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // AudioWorklet PCM processor (serves latest linear16 processor directly)
    if (url.pathname === "/pcm-processor.js") {
      return new Response(PCM_PROCESSOR_WORKLET_JS, {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-cache"
        }
      });
    }

    // WebSocket upgrade → route to voice Agent via Agents SDK
    if (request.headers.get("Upgrade") === "websocket") {
      return handleVoiceWebSocket(request, env, url);
    }

    // Signed cellular-gateway control requests need the exact raw body for HMAC.
    const browserResponse = await browserNodeApi(request,env,url,async id=>{
      const result=await env.DB.prepare("UPDATE customer_messages SET state='queued',work_id=NULL,updated_at=unixepoch() WHERE tenant_slug='mizan-hq' AND id=? AND state='drafting'").bind(id).run();
      if(result.meta.changes===1)await env.BACKGROUND_QUEUE.send({type:"customer_message",tenantSlug:"mizan-hq",messageId:id});
    });
    if(browserResponse)return browserResponse;
    const deviceResponse = await deviceApi(request, env, url);
    if (deviceResponse) return deviceResponse;

    // Central Mizan sign-in: AI Hub runs Google OAuth, Voice redeems its code.
    if (url.pathname === "/auth/central/start" && request.method === "GET") return centralAuthStart(env, request);
    if (url.pathname === "/auth/central/callback" && request.method === "GET") return centralAuthCallback(env, request);

    // API routes
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url, ctx);
    }

    // Embeddable call widget: /widget/:slug.js is the script a tenant pastes
    // on its website; /widget/:slug opens the call page in widget mode.
    // /embed/:slug.js stays as the older alias.
    const widgetMatch = url.pathname.match(/^\/widget\/([\w-]+)(\.js)?$/);
    if (widgetMatch) {
      if (widgetMatch[2]) return handleEmbedWidget(request, env, widgetMatch[1]);
      return Response.redirect(new URL(`/c/${widgetMatch[1]}/embed`, url).href, 302);
    }
    const embedMatch = url.pathname.match(/^\/embed\/([\w-]+)\.js$/);
    if (embedMatch) {
      return handleEmbedWidget(request, env, embedMatch[1]);
    }

    // Public patient voice page: /c/:slug
    const manifestMatch = url.pathname.match(/^\/c\/([\w-]+)\/manifest\.webmanifest$/);
    if (manifestMatch) return handleTenantManifest(env, manifestMatch[1]);
    const publicMatch = url.pathname.match(/^\/c\/([\w-]+)(\/embed)?\/?$/);
    if (publicMatch) {
      return handlePublicVoicePage(request, env, publicMatch[1], Boolean(publicMatch[2]));
    }

    // Serve updated Mizan Enterprise AI SaaS UI routes directly with no-cache headers
    const normalizedPath = url.pathname.length > 1 && url.pathname.endsWith("/")
      ? url.pathname.slice(0, -1)
      : url.pathname;
    const embeddedAsset = EMBEDDED_UI_ASSETS[normalizedPath];
    if (embeddedAsset && (request.method === "GET" || request.method === "HEAD")) {
      const glassboxPortal = ["/client","/client.html"].includes(normalizedPath) ? "client" : ["/dashboard","/dashboard.html"].includes(normalizedPath) ? "admin" : null;
      const body = glassboxPortal ? embeddedAsset.body.replace('</nav>', '<a class="nv" href="/api/' + glassboxPortal + '/glassbox/workspace">سجل عمل ميزان · Glass Box</a></nav>') : embeddedAsset.body;
      return new Response(request.method === "HEAD" ? null : body, {
        status: 200,
        headers: {
          "Content-Type": embeddedAsset.contentType,
          "Cache-Control": ["/client", "/client.html", "/dashboard", "/dashboard.html", "/login", "/login.html", "/search", "/search.html", "/support", "/support.html", "/signup", "/register", "/checkout/return", "/reset-password", "/workspace", "/workspace.html"].includes(normalizedPath) ? "no-store" : "no-cache, must-revalidate",
          ...securityHeaders
        }
      });
    }

    // Everything else → static assets or a 404
    return env.ASSETS.fetch(request);
  },

  // -------------------------------------------------------------------------
  // Queue consumer — background D1 writes (non-blocking for voice turns)
  // -------------------------------------------------------------------------

  async queue(batch: MessageBatch<BackgroundMessage>, env: Env): Promise<void> {
    // Keep call and inbox persistence ahead of potentially slow draft generation.
    for (const message of [...batch.messages].sort((a,b)=>Number(a.body?.type==='company_task')-Number(b.body?.type==='company_task'))) {
      try {
        if (message.body.type === 'customer_message') await processCustomerMessage(env, message.body);
        else if (message.body.type === 'company_task') {
          if(env.COMPANY_OPERATIONS==='enabled') await runQueuedCompanyTask(env,message.body.tenantSlug,message.body.taskId);
        } else await processBackgroundMessage(message.body, env);
        if (isCallJob(message.body)) await finishCallJob(env,message.body);
        message.ack();
      } catch {
        // Also stage failed legacy deliveries; the existing inbox/learning ledgers own their own recovery.
        if (message.body && isCallJob(message.body)) {
          try { await stageCallJob(env,message.body); }
          catch { console.error("voice_outbox_retry_stage_failed",{type:message.body.type}); }
        }
        console.error("Background task failed",{messageId:message.id,type:message.body?.type});
        // Emit retry observability event (best-effort).
        try {
          const obs = new Observability({ DB: env.DB });
          const tenant = message.body && typeof message.body === 'object' && 'tenantSlug' in message.body
            ? String(message.body.tenantSlug) : 'unknown';
          await obs.retryEvent({
            tenantSlug: tenant,
            jobType: message.body?.type ?? 'unknown',
            attempt: 1, // Cloudflare does not expose retry count; treated as one retry event
            maxAttempts: 3,
            exhausted: false,
            errorCode: 'queue_retry',
          });
        } catch { /* observability is best-effort */ }
        message.retry({ delaySeconds: 30 });
      }
    }
  },

  // -------------------------------------------------------------------------
  // Scheduled — every 5 min: expire pilots, clean stale sessions
  // -------------------------------------------------------------------------

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(Promise.all([
      cleanupVoiceCalls(env.DB).then(()=>runOperationsCron(env,_event.cron === '0 6 * * 1')),
      expireGlassboxEvents(env.DB).catch(()=>console.warn("Glass Box event retention unavailable")),
      expireTtsClips(env).catch(()=>console.warn("TTS output retention unavailable")),
      cleanupMessageRetention(env).then(r=>{if(Object.values(r.deleted).some(Boolean))console.log("message retention cleanup", r.deleted)}).catch(()=>console.warn("Message retention cleanup unavailable")),
      cleanupVoiceDevices(env.DB),
      expirePilots(env),
      recoverLearningObservations(env, messages => env.BACKGROUND_QUEUE.sendBatch(messages)).catch(() => {
        console.error("Could not recover pending learning observations");
      }),
      ...(env.COMPANY_OPERATIONS === 'enabled' ? [runCompany(env,new Date(_event.scheduledTime))] : []),
      ...(env.MIZAN_ACCOUNT_ORIGIN ? [cleanAccountLinks(env.DB), cleanRegistrations(env.DB), reconcileCommerce(env),
        runXPayRenewals(env, accountMailer(env))] : []),
      recoverCustomerMessages(env).catch(() => console.error("customer_message_recovery_failed")),
      recoverMetaOutbound(env.DB).catch(() => console.warn("Meta outbound recovery unavailable")),
      recoverPersonalMessenger(env).catch(()=>console.warn("Personal Messenger recovery unavailable")),
      recoverPersonalWhatsApp(env).catch(()=>console.warn("Personal WhatsApp recovery unavailable")),
      recoverPersonalTelegram(env).catch(()=>console.warn("Personal Telegram recovery unavailable")),
      recoverCallJobs(env).catch(()=>console.error("voice_outbox_scan_failed")),
      // Interrupted external-action claims become uncertain; nothing is re-sent.
      recoverExternalActions(env).then(r=>{if(r.integrations||r.bookings)console.log("external_action_recovery",r)}).catch(()=>console.error("external_action_recovery_failed")),
      env.DB.prepare(`DELETE FROM quote_intake_limits WHERE reset_at < unixepoch() - 86400`).run(),
      // Observability: evaluate alerts on every 5-minute cron and purge old events weekly.
      (async()=>{
        try {
          const obs = new Observability({ DB: env.DB });
          const snapshot = await obs.snapshot();
          const alerts = evaluateAlerts(snapshot);
          if (alerts.length) console.log("observability_alerts", { count: alerts.length, critical: alerts.filter(a=>a.severity==='critical').length });
          if (_event.cron === '0 6 * * 1') await obs.purgeOlderThan(90);
        } catch { console.warn("observability_alert_eval_failed"); }
      })(),
    ]));
  },
};

// ---------------------------------------------------------------------------
// Voice WebSocket — route to per-tenant Agent instance
// ---------------------------------------------------------------------------

async function handleVoiceWebSocket(
  request: Request,
  env: Env,
  url: URL
): Promise<Response> {
  // Expected: /agents/mizan-voice-agent/:slug?session_id=<uuid>
  // Or: /agents/mizan-voice-agent/:slug (session ID generated by client)
  const match = url.pathname.match(/^\/agents\/mizan-voice-agent\/([\w-]+)\/?$/);
  if (!match) {
    return new Response("Invalid WebSocket path", { status: 400 });
  }

  const slug = match[1];
  const requestedSessionId = url.searchParams.get("session_id");
  if (requestedSessionId && !UUID.test(requestedSessionId)) {
    return new Response("Invalid voice session identifier", { status: 400, headers: securityHeaders });
  }
  const sessionId = requestedSessionId ?? crypto.randomUUID();

  // Validate tenant exists and is active before routing
  const tenant = await resolveTenant(slug, env);
  if (!tenant) {
    return new Response("Tenant not found or suspended", { status: 404 });
  }

  // Origin is required and bound to a single-use signed call ticket.
  const callerOrigin = request.headers.get("Origin");
  if (callerOrigin) {
    const trustedOrigins = new Set([url.origin, "https://mizanconsult.com", "https://www.mizanconsult.com"]);
    if (tenant.domain) {
      try { trustedOrigins.add(new URL(`https://${tenant.domain}`).origin); } catch { /* Invalid tenant domain is never trusted. */ }
    }
    if (!trustedOrigins.has(callerOrigin)) {
      return new Response("Untrusted voice request origin", { status: 403, headers: securityHeaders });
    }
  }

  const token = url.searchParams.get("call_token") || "";
  const ticket = requestedSessionId && callerOrigin ? await readCallTicket(token, env.SESSION_SECRET, slug, sessionId, callerOrigin) : null;
  if (!ticket || (ticket.device && !allowedDeviceTenants(env).includes(slug))) {
    return new Response("Invalid or expired call ticket", {status:403, headers:securityHeaders});
  }
  if (!await claimVoiceCall(env.DB, slug, sessionId, ticket.device, tenant.plan_tier === 'self_serve')) {
    return new Response("Call ticket already used or expired", {status:409, headers:securityHeaders});
  }

  // Rewrite the URL so routeAgentRequest sees the instance name as "slug:sessionId"
  const agentUrl = new URL(request.url);
  agentUrl.searchParams.delete("call_token");
  agentUrl.pathname = `/agents/mizan-voice-agent/${slug}:${sessionId}`;

  const agentRequest = new Request(agentUrl, {
    method: request.method,
    headers: request.headers,
  });

  // routeAgentRequest handles DO instantiation + WebSocket upgrade
  // It auto-maps the MIZAN_VOICE_AGENT binding to /agents/mizan-voice-agent/{name}
  try {
    const response = await routeAgentRequest(agentRequest, env);
    if (response?.status === 101) return response;
    await releaseVoiceCall(env.DB,slug,sessionId);
    return response ?? new Response("Agent not found", {status:404});
  } catch (error) {
    await releaseVoiceCall(env.DB,slug,sessionId);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// API Router
// ---------------------------------------------------------------------------

async function handleApi(
  request: Request,
  env: Env,
  url: URL,
  ctx: ExecutionContext
): Promise<Response> {
  const path = url.pathname;

  try {
    // Cookie-authenticated state changes must originate from this exact origin (CSRF defense).
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const origin = request.headers.get("Origin");
      if (origin !== url.origin) return json({ error: "Invalid request origin" }, 403);
      const size = Number(request.headers.get("Content-Length") || 0);
      if (size > 64 * 1024) return json({ error: "Request body too large" }, 413);
    }
    // Bound actual streamed bytes, including bodies without Content-Length.
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && path !== "/api/client/auth/logout") {
      const body = await readJsonBody(request);
      request = new Request(request, {body: JSON.stringify(body)});
    }
    if (path === "/api/voice/token" && request.method === "POST") {
      const body = await request.json<{slug?: unknown;privacy_ack?: unknown;locale?: unknown;source?: unknown}>();
      if (typeof body.slug !== "string" || !/^[a-z0-9][a-z0-9-]{1,62}$/u.test(body.slug)) return json({error:"Invalid tenant"},400);
      // An explicit refusal is never admitted. A missing field is a legacy
      // client: it keeps working but no consent receipt is claimed for it.
      if (body.privacy_ack === false) return json({error:"Privacy notice acknowledgement is required"},400);
      const tenant = await resolveTenant(body.slug,env);
      if (!tenant) return json({error:"Tenant not found"},404);
      const ipKey = await privateVoiceKey(env.SESSION_SECRET,request.headers.get("CF-Connecting-IP") || "unknown");
      // The entitlement check runs inside the atomic reservation statement, so a
      // concurrent call cannot slip between the check and the reservation.
      const ticket = await reserveVoiceCall(env.DB,tenant.slug,ipKey,tenant.max_concurrent_sessions,url.origin,env.SESSION_SECRET,
        10, undefined, tenant.plan_tier === 'self_serve', 20, env.ENTITLEMENTS_ENFORCED === 'true');
      if (ticket) {
        if (body.privacy_ack !== true) return json(ticket);
        try {
          const receipt = await recordVoiceConsent(env.DB, {
            tenantSlug: tenant.slug, sessionId: ticket.sessionId,
            locale: typeof body.locale === "string" ? body.locale : null,
            source: typeof body.source === "string" ? body.source : null,
          });
          return json({...ticket, consentReceiptId: receipt.id, noticeVersion: receipt.notice_version});
        } catch (error) {
          // No receipt, no call: release the just-made reservation and say so
          // instead of admitting a call whose consent was not recorded.
          await releaseReservedVoiceCall(env.DB, tenant.slug, ticket.sessionId);
          // The reason (usually a missing migration-040 table or index) must be
          // visible in `wrangler tail`; the client still gets no detail.
          console.error("Voice consent receipt failed", { reason: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
          return json({error:"Consent receipt could not be recorded"},503);
        }
      }
      const detail = await voiceAdmissionDiagnostics(env.DB, tenant.slug, ipKey, new Date().toISOString().slice(0,7));
      return json({error:"Call capacity or usage budget exceeded", detail},429,{"Retry-After":"60"});
    }
    if(path==='/api/voice/end' && request.method==='POST') {
      const body=await request.json<{slug?:unknown;sessionId?:unknown;endToken?:unknown}>();
      if(typeof body.slug!=='string'||!/^[a-z0-9][a-z0-9-]{1,62}$/u.test(body.slug)||typeof body.sessionId!=='string'||!UUID.test(body.sessionId)||typeof body.endToken!=='string')return json({error:'Invalid call release'},400);
      if(!await verifyEndTicket(body.endToken,env.SESSION_SECRET,body.slug,body.sessionId,url.origin))return json({error:'Invalid call release'},403);
      await releaseVoiceCall(env.DB,body.slug,body.sessionId);
      return json({ok:true});
    }
    if (path === "/api/public/quote-requests" && request.method === "POST") {
      return json(await submitQuote(await request.json<Record<string,unknown>>(),request.headers.get("CF-Connecting-IP") || "unknown",env),202);
    }
    const accountResponse = await publicAccountApi(request, env, url, () => accountMailer(env));
    if (accountResponse) return accountResponse;
    // Portal auth
    if (path === "/api/client/auth/login" && request.method === "POST")
      return await portalLogin(request, env);
    if (path === "/api/client/auth/logout" && request.method === "POST")
      return portalLogout();
    if (path === "/api/client/auth/me" && request.method === "GET")
      return await portalMe(request, env);

    // Portal API (requires session)
    if (path.startsWith("/api/client/"))
      return await portalApi(request, env, url, ctx);

    // Admin API (requires super_admin)
    if (path.startsWith("/api/admin/"))
      return await adminApi(request, env, url);

    return json({ error: "Not found" }, 404);
  } catch (err) {
    if (err instanceof InputError) return json({error:err.message},err.status,err.status===429 ? {"Retry-After":"900"} : {});
    if (err instanceof SyntaxError) return json({ error: "Malformed JSON" }, 400);
    // Never dump a raw error object: its message, cause or custom fields can
    // carry request content. Only a bounded, redacted summary is logged.
    console.error("API error:", err instanceof Error
      ? { name: err.name, message: redactPII(err.message).slice(0, 200) }
      : { name: typeof err });
    return json({ error: "Internal server error" }, 500);
  }
}

// ---------------------------------------------------------------------------
// Portal Auth
// ---------------------------------------------------------------------------

async function portalLogin(request: Request, env: Env): Promise<Response> {
  const input = await request.json<{ email?: unknown; password?: unknown }>();
  if (!input || typeof input.email !== "string" || typeof input.password !== "string" ||
      input.email.length > 254 || !input.email.trim() ||
      input.password.length < 1 || input.password.length > 1024) {
    return json({ error: "Invalid login input" }, 400);
  }
  const email = input.email.trim().toLowerCase();
  const password = input.password;
  const now = Math.floor(Date.now() / 1000);
  const rateKeys = [
    { key: await loginRateKey("account", email), limit: 8 },
    { key: await loginRateKey("ip", request.headers.get("CF-Connecting-IP") || "unknown"), limit: 30 }
  ];
  const retryAfter = await loginThrottleCheck(env, rateKeys, now);
  if (retryAfter > 0) {
    return json({ error: "محاولات كثيرة. حاول لاحقاً." }, 429, { "Retry-After": String(retryAfter) });
  }

  const revision = env.MIZAN_ACCOUNT_ORIGIN
    ? ', (SELECT revision FROM account_session_revisions WHERE user_id=u.id) AS revision' : '';
  const user = await env.DB.prepare(
    `SELECT u.id, u.tenant_slug, u.email, u.password_hash, u.role,
       (SELECT t.status FROM tenants t WHERE t.slug=u.tenant_slug) AS tenant_status${revision}
     FROM portal_users u WHERE u.email = ?`
  )
    .bind(email)
    .first<{ id: string; tenant_slug: string; email: string; password_hash: string; role: string; tenant_status?: string | null; revision?: string | null }>();

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    await recordFailedLogin(env, rateKeys, now);
    return json({ error: "بيانات الدخول غير صحيحة" }, 401);
  }
  // A suspended tenant gets no new session; every later request would reject it anyway.
  if (user.tenant_status === "suspended") {
    return json({ error: "حساب المنشأة موقوف مؤقتًا", code: "tenant_inactive" }, 403);
  }
  await env.DB.prepare(`DELETE FROM auth_login_attempts WHERE attempt_key = ?`).bind(rateKeys[0].key).run();

  const sessionUser = {
    id: user.id,
    email: user.email,
    role: user.role as "super_admin" | "clinic_admin" | "employee",
    tenantSlug: user.tenant_slug,
  };

  const setCookie = await createSessionResponse(sessionUser, env, user.revision);
  return json({ user: sessionUser }, 200, { "Set-Cookie": setCookie });
}

function portalLogout(): Response {
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
}

async function portalMe(request: Request, env: Env): Promise<Response> {
  const user = await getSessionUser(request, env);
  if (!user) return json({ error: "Not authenticated" }, 401);
  return json({ user });
}

// ---------------------------------------------------------------------------
// Portal API (tenant-scoped — tenant from session cookie, never from client)
// ---------------------------------------------------------------------------

async function portalApi(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const user = await getSessionUser(request, env);
  if (!user) return json({ error: "Not authenticated" }, 401);

  const slug = user.tenantSlug;
  const path = url.pathname;
  if (path === "/api/client/messenger-personal") return personalMessengerApi(request, env, user);
  if (path === "/api/client/whatsapp-personal") return personalWhatsAppApi(request, env, user);
  if (path === "/api/client/telegram-personal") return personalTelegramApi(request, env, user);
  if (user.role === "employee" && path !== "/api/client/support" && !path.startsWith("/api/client/artifacts")) return json({ error: "Forbidden" }, 403);
  const artifactResponse = await artifactsApi(request, env, url, user, () => zohoMailer(env));
  if (artifactResponse) return artifactResponse;
  if (path === "/api/client/glassbox" || path.startsWith("/api/client/glassbox/")) return glassboxApi(request,env,user,false);
  if (path === "/api/client/workspace" || path.startsWith("/api/client/workspace/")) return createWorkspaceApp(user).fetch(request, env, ctx);
  if (path === "/api/client/analytics") return analyticsApi(request, env, user, "client");
  if (path === '/api/client/subscription' || path.startsWith('/api/client/subscription/')) {
    return subscriptionApi(request, env, url, user);
  }
  const messaging = await customerMessagingApi(request, env, url, user);
  if (messaging) return messaging;
  if (path === "/api/client/call-feedback" && request.method === "GET") {
    const headers = {"Cache-Control":"no-store"};
    try {
      const member = await env.DB.prepare(`SELECT 1 FROM portal_users u JOIN tenants t ON t.slug=u.tenant_slug
        WHERE u.id=? AND u.tenant_slug=? AND u.role IN ('clinic_admin','super_admin') AND t.status <> 'suspended'`)
        .bind(user.id,slug).first();
      if (!member) return json({error:"Forbidden"},403,headers);
      const {results} = await env.DB.prepare(`SELECT
        CASE e.service WHEN 'crm' THEN 'CRM' WHEN 'desk' THEN 'Desk' ELSE 'call' END AS action,
        CASE WHEN e.status='confirmed' AND length(trim(e.external_id))>0 THEN 'confirmed'
             WHEN e.status IS NOT NULL THEN 'pending' ELSE 'no_receipt' END AS status,
        coalesce(e.updated_at,c.ended_at,c.started_at) AS time
        FROM call_sessions c LEFT JOIN zoho_exports e ON e.tenant_slug=c.tenant_slug AND e.session_id=c.id
        WHERE c.tenant_slug=? ORDER BY time DESC,c.id,e.service LIMIT 50`).bind(slug).all();
      return json({events:results},200,headers);
    } catch { return json({error:"Feedback unavailable"},503,headers); }
  }
  if (path === "/api/client/telephony/capabilities" && request.method === "GET") {
    // Read-only, tenant-scoped (auth via session), provider-independent status
    // report: no carrier connectivity is claimed here.
    return json({ capabilities: reportTelephonyCapabilities() }, 200, { "Cache-Control": "no-store" });
  }
  const learning = path.match(tenantLearningRoute);
  if (learning) return learningReviewApi(request,env.DB,slug,user,
    learning[1] ? {version:learning[1],fingerprint:learning[2]} : null);
  if (path === crmOAuthPath + "/start" || path === crmOAuthPath + "/complete" || path === crmOAuthPath + "/status") return crmOAuth(request,env,user);
  const zoho=await zohoApi(request,env,slug,user.role,fetch,user.id);
  if(zoho)return zoho;
  const operation=await operationsApi(request,env,slug,user.role);
  if(operation)return operation;
  const integration=await integrationsApi(request,env,slug,user.role,fetch,user.id);
  if(integration)return integration;

  // Consent receipts are audit evidence: tenant admins read their own tenant,
  // the platform owner may name another tenant. Employees get nothing.
  if (path === "/api/client/voice/consent-receipts" && request.method === "GET") {
    if (user.role !== "super_admin" && user.role !== "clinic_admin") return json({ error: "Forbidden" }, 403);
    const requested = url.searchParams.get("tenant");
    const target = user.role === "super_admin" && requested ? requested : slug;
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/u.test(target)) return json({ error: "Invalid tenant" }, 400);
    return json({ receipts: await listVoiceConsentReceipts(env.DB, target, Number(url.searchParams.get("limit") || 25)) },
      200, { "Cache-Control": "no-store" });
  }
  const consentMatch = path.match(/^\/api\/client\/voice\/consent-receipts\/([^/]+)$/u);
  if (consentMatch && request.method === "GET") {
    if (user.role !== "super_admin" && user.role !== "clinic_admin") return json({ error: "Forbidden" }, 403);
    const requested = url.searchParams.get("tenant");
    const target = user.role === "super_admin" && requested ? requested : slug;
    const receipt = await getVoiceConsentReceipt(env.DB, target, consentMatch[1]);
    return receipt
      ? json(receipt, 200, { "Cache-Control": "no-store" })
      : json({ error: "Not found" }, 404);
  }

  if (path === "/api/client/support") {
    const member = await env.DB.prepare(`SELECT u.role FROM portal_users u JOIN tenants t ON t.slug = u.tenant_slug
      WHERE u.id = ? AND u.tenant_slug = ? AND t.status <> 'suspended'`).bind(user.id, slug).first<{ role: string }>();
    if (!member || !["super_admin", "clinic_admin", "employee"].includes(member.role)) return json({ error: "Forbidden" }, 403);
    const actor = {
      channel: "dashboard", sender: user.id,
      role: member.role === "super_admin" ? "platform_owner" as const : member.role === "clinic_admin" ? "tenant_admin" as const : "employee" as const,
      conversationId: member.role === "employee" ? "employee:" + user.id : "owner:" + user.id,
    };
    await ensureChatSchema(env.DB);
    const supportState = async () => ({
      messages: await listChatMessages(env.DB, slug, actor.conversationId),
      tasks: await listChatTasks(env, slug, actor).catch(() => null),
      personalMessengerAvailable: env.MIZAN_MESSENGER_PERSONAL === "enabled" || env.MIZAN_MESSENGER_PERSONAL === "paused",
      personalWhatsappAvailable: env.MIZAN_WHATSAPP_PERSONAL === "enabled" || env.MIZAN_WHATSAPP_PERSONAL === "paused",
      personalTelegramAvailable: env.MIZAN_TELEGRAM_PERSONAL === "enabled" || env.MIZAN_TELEGRAM_PERSONAL === "paused",
    });
    if (request.method === "GET" && url.searchParams.has("artifact")) {
      if (!await ownerTaskAllowed(env,slug,actor)) return json({error:"Forbidden"},403,{"Cache-Control":"no-store"});
      const kind=url.searchParams.get("artifact"),id=url.searchParams.get("id")??"";
      if (kind==="task" && /^owner-[a-f0-9]{64}$/i.test(id)) {
        const task=(await listChatTasks(env,slug,actor)).find(t=>t.id===id);
        if(task?.result)return storedReportResponse({title:task.label,result:task.result,recordId:task.id,createdAt:task.touched});
      } else if(kind==="message" && /^\d{1,15}$/.test(id)) {
        const report=await env.DB.prepare("SELECT id,body,created_at AS createdAt FROM voice_chat_messages WHERE tenant_slug=? AND conversation_id=? AND role='mizan' AND id=?")
          .bind(slug,actor.conversationId,Number(id)).first<{id:number;body:string;createdAt:number}>();
        if(report?.body.startsWith("## "))return storedReportResponse({title:report.body.split("\n")[0].slice(3).trim(),result:report.body,recordId:String(report.id),createdAt:report.createdAt});
      }
      return json({error:"Report unavailable"},404,{"Cache-Control":"no-store"});
    }
    if (request.method === "GET") return json(await supportState(),200,{"Cache-Control":"no-store"});
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const payload = await request.json<{ body?: unknown; outbound?: {id?: unknown}; task?: { action?: unknown; skill?: unknown; brief?: unknown; id?: unknown } }>().catch(() => null);
    if (payload?.outbound) {
      if (request.headers.get("Origin") !== url.origin || actor.role !== "platform_owner" || slug !== "mizan-hq") return json({error:"Forbidden"},403);
      if (typeof payload.outbound.id !== "string" || !UUID.test(payload.outbound.id)) return json({error:"معرف الرسالة غير صالح."},400);
      try {
        const result=await confirmOutbound(env,slug,actor,payload.outbound.id);
        const detail=result.state==="accepted"?"مزود الخدمة قبل الرسالة":result.state==="rejected"?"المزود رفض الرسالة":result.state==="sending"?"الإرسال قيد التحقق":"الإرسال غير مؤكد؛ لا تعد المحاولة قبل المراجعة";
        await addChatMessage(env.DB,slug,actor,"mizan",detail+" — "+result.id+(result.providerReceipt?" — إيصال: "+result.providerReceipt:""));
        return json({...await supportState(),outboundResult:result},200,{"Cache-Control":"no-store"});
      } catch {return json({error:"تعذر الإرسال أو انتهت أهلية المستلم؛ راجع حالة العملية قبل المحاولة."},409);}
    }
    if (payload?.task?.action === "acknowledge") {
      if (request.headers.get("Origin") !== url.origin) return json({error:"Forbidden"},403);
      if (!await acknowledgeOwnerTask(env, slug, actor, payload.task.id)) return json({error:"لا توجد نتيجة مهمة قابلة لتأكيد الاستلام."},409);
      return json(await supportState(),200,{"Cache-Control":"no-store"});
    }
    if (payload?.task) {
      if (!await ownerTaskAllowed(env, slug, actor)) return json({ error: "Forbidden" }, 403);
      if (!(slug === "mizan-hq" && actor.role === "platform_owner") && await chatDailyCount(env.DB, slug, actor.conversationId) >= 20) return json({ error: "وصلت لحد الرسائل النهارده. جرّب بكره." }, 429);
      const action = payload.task;
      try {
        const receipt = action.action === "start" ? await startOwnerTask(env, slug, actor, action.skill, action.brief)
          : action.action === "retry" && typeof action.id === "string" ? await retryOwnerTask(env, slug, actor, action.id) : null;
        if (!receipt) return json({ error: "طلب المهمة غير متاح." }, 400);
        if(receipt.state==="queued") {
          try { await env.BACKGROUND_QUEUE.send({type:"company_task",tenantSlug:slug,taskId:receipt.id}); }
          catch { console.warn("company task awaits cron recovery"); }
        }
        await addChatMessage(env.DB, slug, actor, "tenant", (action.action === "retry" ? "إعادة محاولة: " : "بدء مهمة: ") + receipt.label);
        await addChatMessage(env.DB, slug, actor, "mizan", formatOwnerTask(receipt));
        return json({ ...await supportState(), taskId: receipt.id, escalated: false });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        if (reason === "forbidden") return json({ error: "Forbidden" }, 403);
        if (reason === "invalid_task" || reason === "invalid_task_id") return json({ error: "نوع المهمة غير متاح أو بيانات الطلب ناقصة." }, 400);
        if (reason === "retry_not_allowed") return json({ error: "المهمة لا تسمح بإعادة المحاولة." }, 409);
        return json({ error: "تعذر تسجيل المهمة أو التحقق من حالتها. راجع سجل المهام." }, 409);
      }
    }
    const checked = validateSupportBody(payload?.body);
    if (!checked.body) return json({ error: checked.error }, 400);
    if (!(slug === "mizan-hq" && actor.role === "platform_owner") && await chatDailyCount(env.DB, slug, actor.conversationId) >= 20) return json({ error: "وصلت لحد الرسائل النهارده. جرّب بكره." }, 429);
    const history = await listChatMessages(env.DB, slug, actor.conversationId);
    await addChatMessage(env.DB, slug, actor, "tenant", checked.body);
    const reply = await generateSupportReply(env, slug, [...history, { id: 0, role: "tenant", body: checked.body, createdAt: Date.now() / 1000 }], actor);
    await addChatMessage(env.DB, slug, actor, "mizan", reply.body);
    return json({ ...await supportState(), taskProposal: reply.taskProposal, messengerProposal: reply.messengerProposal, outboundProposal:reply.outboundProposal, escalated: reply.escalate });
  }

  // Search is scoped exclusively to the tenant from the signed session.
  if (path === "/api/client/search" && request.method === "GET") {
    const params = parseSearchInput(url, ["all", "knowledge", "calls"]);
    if ("error" in params) return json({ error: params.error }, params.status);
    return json({ results: await searchClientData(env.DB, slug, params.q, params.scope), mode: "text" });
  }

  // Current tenant administrators manage their own devices; reuse the existing registry.
  const clientDevice = path === '/api/client/voice-devices' ? [path]
    : path.match(/^\/api\/client\/voice-devices\/(dv_[0-9a-f-]{36})\/(rotate|revoke)$/u);
  const callbackReview = path.match(/^\/api\/client\/voice-devices\/callbacks\/([^/]+)\/review$/u);
  if (clientDevice || callbackReview) {
    const member = await env.DB.prepare(`SELECT 1 AS ok FROM portal_users u JOIN tenants t ON t.slug = u.tenant_slug
      WHERE u.id = ? AND u.tenant_slug = ? AND u.role IN ('super_admin','clinic_admin') AND t.status <> 'suspended'`).bind(user.id, slug).first<{ok:number}>();
    const noStore = {"Cache-Control":"no-store"};
    if (!member || !allowedDeviceTenants(env).includes(slug)) return json({error:"Forbidden"},403,noStore);
    if (clientDevice && !clientDevice[1] && request.method === "GET") return json(await gatewayStatus(env.DB,slug),200,noStore);
    if (request.method !== "POST") return json({error:"Method not allowed"},405,noStore);
    if (request.headers.get("Origin") !== url.origin) return json({error:"Forbidden"},403,noStore);
    if (callbackReview) {
      if (!UUID.test(callbackReview[1])) return json({error:"Callback request not found"},404,noStore);
      const reviewedAt = await reviewDeviceCallback(env.DB, slug, callbackReview[1]);
      return reviewedAt === null ? json({error:"Callback request not found"},404,noStore) : json({reviewedAt},200,noStore);
    }
    if (!clientDevice) return json({error:"Not found"},404,noStore);
    if (!clientDevice[1]) {
      const body = await readJsonBody(request,4096);
      if (Object.keys(body).some(k=>k!=="label") || typeof body.label !== "string" || !body.label.trim() || body.label.length > 80) return json({error:"Invalid device label"},400,noStore);
      const result = await enrollDevice(env.DB,slug,body.label,allowedDeviceTenants(env));
      if ("error" in result) return json({error:result.error},result.status,noStore);
      return json({serverUrl:url.origin,deviceId:result.device?.id,secret:result.secret},201,noStore);
    }
    if (clientDevice[2] === "rotate") {
      const result = await rotateDeviceSecret(env.DB,slug,clientDevice[1]);
      return result ? json({serverUrl:url.origin,deviceId:clientDevice[1],secret:result.secret},200,noStore) : json({error:"Device not active"},404,noStore);
    }
    return await revokeDevice(env.DB,slug,clientDevice[1]) ? json({ok:true},200,noStore) : json({error:"Device not active"},404,noStore);
  }

  // Read-only usage reporting. No invoicing, charging, or payment side effects.
  if (path === "/api/client/billing/usage" && request.method === "GET") {
    const month = url.searchParams.get("month") || new Date().toISOString().slice(0,7);
    if (!getUtcMonthBounds(month)) return json({ error: "Invalid billing month" }, 400);
    const [usage, tenant] = await Promise.all([
      getTenantMonthlyUsage(env.DB, slug, month),
      env.DB.prepare(`SELECT plan_tier FROM tenants WHERE slug = ?`).bind(slug).first<{ plan_tier: string }>()
    ]);
    return json({usage, planTier: tenant?.plan_tier ?? null, note: "استهلاك تقريبي — ليست فاتورة أو مطالبة دفع"});
  }

  // CRM follow-up: only records created by this signed-in tenant's voice workflow.
  if (path === "/api/client/requests" && request.method === "GET") {
    const filter = url.searchParams.get("status");
    if (filter && !isRequestStatus(filter)) return json({ error: "Invalid request status" }, 400);
    return json({ requests: await listTenantRequests(env.DB, slug, isRequestStatus(filter) ? filter : undefined) });
  }

  const requestStatusMatch = path.match(/^\/api\/client\/requests\/([a-zA-Z0-9_-]{1,96})\/status$/);
  if (requestStatusMatch && request.method === "PATCH") {
    const body = await request.json<{ status?: unknown }>();
    if (!body || !isRequestStatus(body.status)) return json({ error: "Invalid request status" }, 400);
    const found = await updateTenantRequestStatus(env.DB, slug, requestStatusMatch[1], body.status);
    return found ? json({ ok: true }) : json({ error: "Request not found" }, 404);
  }

  // Owner tracking for website quote requests linked by the account email.
  if (path === "/api/client/quote-requests" && request.method === "GET") {
    return json({requests:await listClientQuotes(env,user.email)});
  }

  // Native business management (migration 025): customers, pipeline, tasks.
  // All tenant-scoped; local records are authoritative even when Zoho sync is
  // unavailable — sync state is never presented as local persistence state.
  if (path.startsWith("/api/client/business/")) {
    const bizEnv = { DB: env.DB, CONTACT_ENC_KEY: env.CONTACT_ENC_KEY };
    if (path === "/api/client/business/summary" && request.method === "GET") {
      return json(await businessSummary(bizEnv, slug));
    }
    if (path === "/api/client/business/customers" && request.method === "GET") {
      const phone = url.searchParams.get("phone") ?? "";
      if (!/^01[0125]\d{8}$/.test(phone)) return json({ error: "Valid Egyptian mobile required" }, 400);
      try { return json(await getCustomerProfile(bizEnv, slug, phone)); }
      catch { return json({ error: "Customer lookup unavailable" }, 503); }
    }
    if (path === "/api/client/business/opportunities" && request.method === "GET") {
      return json(await listOpportunities(bizEnv, slug, url.searchParams.get("stage") ?? undefined));
    }
    if (path === "/api/client/business/opportunities" && request.method === "POST") {
      const body = await request.json<Record<string, unknown>>();
      const r = await createOpportunity(bizEnv, slug, {
        phone: typeof body.phone === "string" ? body.phone : undefined,
        title: String(body.title ?? ""), stage: typeof body.stage === "string" ? body.stage : undefined,
        valueEgp: typeof body.value_egp === "number" ? body.value_egp : undefined,
        sourceKind: typeof body.source_kind === "string" ? body.source_kind : undefined,
        sourceId: typeof body.source_id === "string" ? body.source_id : undefined,
        sessionId: typeof body.session_id === "string" ? body.session_id : undefined,
        idempotencyKey: request.headers.get("Idempotency-Key") ?? (typeof body.idempotency_key === "string" ? body.idempotency_key : undefined),
      });
      return json(r, r.ok ? 201 : r.available ? 400 : 503);
    }
    const oppMatch = path.match(/^\/api\/client\/business\/opportunities\/([a-zA-Z0-9_-]{1,96})\/stage$/);
    if (oppMatch && request.method === "PATCH") {
      const body = await request.json<{ stage?: unknown; title?: unknown; value_egp?: unknown }>();
      const patch = {
        stage: typeof body.stage === "string" ? body.stage : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        valueEgp: typeof body.value_egp === "number" ? body.value_egp : undefined,
      };
      if (patch.stage === undefined && patch.title === undefined && patch.valueEgp === undefined) return json({ error: "Nothing to update" }, 400);
      const r = await updateOpportunity(bizEnv, slug, oppMatch[1], patch);
      return json(r, r.ok ? 200 : r.available ? 404 : 503);
    }
    if (path === "/api/client/business/tasks" && request.method === "GET") {
      return json(await listTasks(bizEnv, slug, url.searchParams.get("status") ?? undefined));
    }
    if (path === "/api/client/business/tasks" && request.method === "POST") {
      const body = await request.json<Record<string, unknown>>();
      const r = await scheduleTask(bizEnv, slug, {
        phone: typeof body.phone === "string" ? body.phone : undefined,
        title: String(body.title ?? ""), details: typeof body.details === "string" ? body.details : undefined,
        dueAt: typeof body.due_at === "number" ? body.due_at : undefined,
        assignee: typeof body.assignee === "string" ? body.assignee : undefined,
        sourceKind: typeof body.source_kind === "string" ? body.source_kind : undefined,
        sourceId: typeof body.source_id === "string" ? body.source_id : undefined,
        sessionId: typeof body.session_id === "string" ? body.session_id : undefined,
        idempotencyKey: request.headers.get("Idempotency-Key") ?? (typeof body.idempotency_key === "string" ? body.idempotency_key : undefined),
      });
      return json(r, r.ok ? 201 : r.available ? 400 : 503);
    }
    const taskMatch = path.match(/^\/api\/client\/business\/tasks\/([a-zA-Z0-9_-]{1,96})\/status$/);
    if (taskMatch && request.method === "PATCH") {
      const body = await request.json<{ status?: unknown }>();
      if (typeof body.status !== "string") return json({ error: "Invalid status" }, 400);
      const r = await updateTaskStatus(bizEnv, slug, taskMatch[1], body.status);
      return json(r, r.ok ? 200 : r.available ? 404 : 503);
    }
    const receiptMatch = path.match(/^\/api\/client\/business\/receipts\/(request|opportunity|task|document)\/([a-zA-Z0-9_-]{1,96})$/);
    if (receiptMatch && request.method === "GET") {
      const r = await getBusinessReceipt(bizEnv, slug, receiptMatch[1], receiptMatch[2]);
      return json(r, r.found ? 200 : r.available ? 404 : 503);
    }
    return json({ error: "Not found" }, 404);
  }

  // GET /api/client/contacts — tenant-scoped secure CRM contacts
  if (path === "/api/client/contacts" && request.method === "GET") {
    if (!await env.DB.prepare(`SELECT 1 FROM portal_users u JOIN tenants t ON t.slug = u.tenant_slug
      WHERE u.id = ? AND u.tenant_slug = ? AND u.role IN ('super_admin', 'clinic_admin') AND t.status <> 'suspended'`).bind(user.id, slug).first()) {
      return json({ error: "Forbidden" }, 403);
    }
    const { results } = await env.DB.prepare(
      `SELECT contact_enc, total_calls, last_call_at FROM crm_contacts_secure WHERE tenant_id = ? ORDER BY last_call_at DESC LIMIT 100`
    ).bind(slug).all<{ contact_enc: string; total_calls: number; last_call_at: number | null }>();
    const contacts = await Promise.all(results.map(async row => {
      const contact = JSON.parse(await decryptPII(row.contact_enc, env));
      if (contact.tenant_id !== slug) throw new Error("CRM contact scope mismatch");
      return {
        phone: typeof contact.phone === "string" ? "••••" + contact.phone.slice(-4) : null,
        name: typeof contact.name === "string" ? contact.name : null,
        total_calls: row.total_calls,
        last_call_at: row.last_call_at,
      };
    }));
    const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM crm_contacts_secure WHERE tenant_id = ?").bind(slug).first<{ n: number }>();
    return json({ contacts, total: total?.n ?? 0 });
  }

  // GET /api/client/sessions — list call sessions
  if (path === "/api/client/sessions" && request.method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT id, direction, call_status, selected_doctor, selected_slot,
              booking_confirmed, started_at, ended_at, intent_id, intent_resolved
       FROM call_sessions WHERE tenant_slug = ?
       ORDER BY started_at DESC, id DESC LIMIT 100`
    ).bind(slug).all();
    return json({ sessions: rows.results });
  }

  // GET /api/client/sessions/:id — session detail with turns
  const sessionMatch = path.match(/^\/api\/client\/sessions\/([\w-]+)$/);
  if (sessionMatch && request.method === "GET") {
    const sessionId = sessionMatch[1];
    const session = await env.DB.prepare(
      `SELECT s.*,coalesce(o.ai_paused,0) AS ai_paused,o.escalation_target,o.evaluation_json
       FROM call_sessions s LEFT JOIN call_operations o ON o.session_id=s.id AND o.tenant_slug=s.tenant_slug
       WHERE s.id = ? AND s.tenant_slug = ?`
    ).bind(sessionId, slug).first();

    if (!session) return json({ error: "Session not found" }, 404);

    const privateContact=await readCallContact(env.DB,slug,sessionId,env.CONTACT_ENC_KEY);
    let callerName: string|null = privateContact?.name ?? null, callerPhone: string|null = privateContact?.phone ?? null;
    if (!privateContact && session.caller_name_enc) callerName = await decryptPII(session.caller_name_enc as string, env);
    if (!privateContact && session.caller_phone_enc) callerPhone = await decryptPII(session.caller_phone_enc as string, env);

    const turns = await env.DB.prepare(
      `SELECT t.turn_index,t.speaker,t.transcript_redacted,t.latency_ms,t.created_at,s.evaluation_score,o.evaluation_json
       FROM call_turns t JOIN call_sessions s ON s.id=t.session_id AND s.tenant_slug=t.tenant_slug
       LEFT JOIN call_operations o ON o.session_id=t.session_id AND o.tenant_slug=t.tenant_slug
       WHERE t.session_id = ? AND t.tenant_slug = ? ORDER BY t.turn_index ASC`
    ).bind(sessionId, slug).all();

    return json({
      session: { id: session.id, call_status: session.call_status,
        selected_doctor: session.selected_doctor, selected_slot: session.selected_slot,
        booking_confirmed: session.booking_confirmed, started_at: session.started_at,
        direction:session.direction, intent_id:session.intent_id, intent_resolved:session.intent_resolved,
        ended_at: session.ended_at, ai_paused:session.ai_paused,escalation_target:session.escalation_target,
        evaluation_score:session.evaluation_score,evaluation_json:session.evaluation_json,
        caller_name: callerName, caller_phone: callerPhone, caller_email: privateContact?.email ?? null },
      turns: turns.results,
    });
  }

  // GET /api/client/knowledge
  if (path === "/api/client/knowledge" && request.method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT id, category, faq_text, updated_at FROM tenant_knowledge WHERE tenant_slug = ?`
    ).bind(slug).all();
    return json({ entries: rows.results });
  }

  // POST /api/client/knowledge
  if (path === "/api/client/knowledge" && request.method === "POST") {
    const { faq_text, category } = await request.json<{ faq_text: string; category: string }>();
    if (typeof faq_text !== "string" || !faq_text.trim() || faq_text.length > 10000 ||
        (category !== undefined && (typeof category !== "string" || category.length > 50))) {
      return json({ error: "Invalid knowledge entry" }, 400);
    }
    const id = crypto.randomUUID();
    const statement = knowledgeStatement(id, slug, category || "general", faq_text);
    await env.DB.prepare(statement.sql).bind(...statement.args).run();
    await invalidateTenantCache(slug, null, env);
    return json({ ok: true, id }, 201);
  }

  // PUT /api/client/knowledge/:id
  const knowledgeMatch = path.match(/^\/api\/client\/knowledge\/([\w-]+)$/);
  if (knowledgeMatch && request.method === "PUT") {
    const { faq_text, category } = await request.json<{ faq_text: string; category: string }>();
    if (typeof faq_text !== "string" || !faq_text.trim() || faq_text.length > 10000 ||
        typeof category !== "string" || category.length > 50) {
      return json({ error: "Invalid knowledge entry" }, 400);
    }
    const change = await env.DB.prepare(
      `UPDATE tenant_knowledge SET faq_text = ?, category = ?, updated_at = unixepoch()
       WHERE id = ? AND tenant_slug = ?`
    ).bind(faq_text, category, knowledgeMatch[1], slug).run();
    if (change.meta.changes < 1) return json({ error: "Knowledge entry not found" }, 404);
    await invalidateTenantCache(slug, null, env);
    return json({ ok: true });
  }

  // GET /api/client/voice-config
  if (path === "/api/client/voice-config" && request.method === "GET") {
    const config = await env.DB.prepare(
      `SELECT system_prompt, tenant_customization, voice_id, allow_medical_advice, escalation_phone, ttl_seconds
       FROM tenant_voice_config WHERE tenant_slug = ?`
    ).bind(slug).first();
    return json({ config });
  }

  // PUT /api/client/voice-config
  if (path === "/api/client/voice-config" && request.method === "PUT") {
    const body = await request.json<{
      voice_id?: string;
      escalation_phone?: string; ttl_seconds?: number;
    }>();
    validateFields(body, {voice_id:v => typeof v === "string" && /^[A-Za-z0-9_-]{8,128}$/u.test(v),
      escalation_phone:text(40), ttl_seconds:integer(60,3600)});
    const change = await env.DB.prepare(
      `UPDATE tenant_voice_config
       SET voice_id = COALESCE(?, voice_id),
           escalation_phone = COALESCE(?, escalation_phone),
           ttl_seconds = COALESCE(?, ttl_seconds),
           updated_at = unixepoch()
       WHERE tenant_slug = ?`
    ).bind(
      body.voice_id ?? null, body.escalation_phone ?? null,
      body.ttl_seconds ?? null, slug
    ).run();
    if (change.meta.changes < 1) return json({error:"Tenant voice configuration not found"},404);
    await invalidateTenantCache(slug, null, env);
    return json({ ok: true });
  }

  // PUT /api/client/customization — tenant can ONLY edit customization + escalation
  if (path === "/api/client/customization" && request.method === "PUT") {
    const body = await request.json<{ tenant_customization?: string; escalation_phone?: string }>();
    validateFields(body,{tenant_customization:text(8000),escalation_phone:text(40)});
    if ((body.tenant_customization !== undefined && (typeof body.tenant_customization !== "string" || body.tenant_customization.length > 8000)) ||
        (body.escalation_phone !== undefined && (typeof body.escalation_phone !== "string" || body.escalation_phone.length > 40))) {
      return json({ error: "Invalid customization" }, 400);
    }
    const change = await env.DB.prepare(
      `UPDATE tenant_voice_config
       SET tenant_customization = COALESCE(?, tenant_customization),
           escalation_phone = COALESCE(?, escalation_phone),
           updated_at = unixepoch()
       WHERE tenant_slug = ?`
    ).bind(body.tenant_customization ?? null, body.escalation_phone ?? null, slug).run();
    if (change.meta.changes < 1) return json({ error: "Tenant voice configuration not found" }, 404);
    await invalidateTenantCache(slug, null, env);
    return json({ ok: true });
  }

  // GET /api/client/assistant-status
  if (path === "/api/client/assistant-status" && request.method === "GET") {
    const knowledgeCount = await env.DB.prepare(
      `SELECT COUNT(*) as count FROM tenant_knowledge WHERE tenant_slug = ?`
    ).bind(slug).first<{ count: number }>();
    const recentTurnLatencies = await env.DB.prepare(
      `SELECT latency_ms FROM voice_audio_measurements WHERE tenant_slug = ? AND created_at >= unixepoch() - 86400
       ORDER BY created_at DESC LIMIT 500`
    ).bind(slug).all<{ latency_ms: number }>().catch(() => null);
    const samples = recentTurnLatencies?.results.map(row => row.latency_ms) ?? [];
    const latency = summarizeLatency(samples);
    const calls = await env.DB.prepare(
      `SELECT COUNT(*) AS total, SUM(call_status = 'completed') AS completed, SUM(call_status = 'abandoned') AS abandoned,
        SUM(booking_confirmed) AS bookings, AVG(CASE WHEN ended_at >= started_at THEN ended_at - started_at END) AS mean_seconds,
        MAX(started_at) AS last_call_at FROM call_sessions WHERE tenant_slug = ?`
    ).bind(slug).first();
    const days = await env.DB.prepare(`SELECT date(started_at, 'unixepoch') AS day, COUNT(*) AS count
      FROM call_sessions WHERE tenant_slug = ? AND started_at >= unixepoch(date('now', '-6 days'))
      GROUP BY day ORDER BY day`).bind(slug).all();
    return json({
      status: "حالة اتصال مزود الصوت غير مفحوصة",
      knowledge_count: knowledgeCount?.count ?? 0,
      avg_latency: samples.length ? Math.round(samples.reduce((total, value) => total + value, 0) / samples.length) : null,
      recent_p95_latency_ms: latency.p95,
      recent_latency_sample_count: latency.samples,
      measurement_window_hours: 24,
      uptime: null,
      calls,
      daily_calls: days.results,
    });
  }

  // GET /api/client/share-links — all share links for this tenant
  if (path === "/api/client/share-links" && request.method === "GET") {
    const tenant = await env.DB.prepare(
      `SELECT slug, name, theme_color, logo_url FROM tenants WHERE slug = ?`
    ).bind(slug).first<{ slug: string; name: string; theme_color: string; logo_url: string | null }>();

    if (!tenant) return json({ error: "Tenant not found" }, 404);

    const callUrl = `${MIZAN_PROFILE.website}/c/${tenant.slug}`;
    // The widget script is served on the public voice host: www sits behind a
    // Cloudflare Access application, so a widget loaded from there answers 401
    // to a tenant's website visitors. VOICE_WS_BASE is that host.
    let widgetOrigin = MIZAN_PROFILE.website;
    try { const voiceHost = env.VOICE_WS_BASE ? new URL(env.VOICE_WS_BASE).hostname : ""; if (voiceHost) widgetOrigin = "https://" + voiceHost; } catch { /* keep the website */ }
    const embedUrl = `${widgetOrigin}/widget/${tenant.slug}.js`;
    const encodedUrl = encodeURIComponent(callUrl);
    const encodedText = encodeURIComponent(`تحدث مع المساعد الصوتي لـ ${tenant.name}`);

    return json({
      call_url: callUrl,
      embed_code: `<script src="${embedUrl}"></script>`,
      embed_url: embedUrl,
      widget_url: embedUrl,
      widget_code: `<script src="${embedUrl}"></script>`,
      social: {
        facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`,
        whatsapp: `https://wa.me/?text=${encodedText}%20${encodedUrl}`,
        telegram: `https://t.me/share/url?url=${encodedUrl}&text=${encodedText}`,
        twitter: `https://twitter.com/intent/tweet?text=${encodedText}&url=${encodedUrl}`,
        linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`,
      },
      qr_url: `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodedUrl}`,
      tenant_name: tenant.name,
      theme_color: tenant.theme_color || "#1BA6B8",
    });
  }

  return json({ error: "Not found" }, 404);
}

// ---------------------------------------------------------------------------
// Admin API (super_admin only — cross-tenant)
// ---------------------------------------------------------------------------

async function adminApi(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await getSessionUser(request, env);
  if (!user) return json({ error: "Not authenticated" }, 401);
  if (user.role !== "super_admin") return json({ error: "Forbidden" }, 403);

  const path = url.pathname;
  // Sanitized runtime configuration states: names and states only, never secret values.
  if (path === "/api/admin/runtime-config") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return json({ features: runtimeDiagnostics(env), configuredSecrets: redactedEnvKeys(env) }, 200, { "Cache-Control": "no-store" });
  }
  if (path === "/api/admin/glassbox" || path.startsWith("/api/admin/glassbox/")) return glassboxApi(request,env,user,true);
  if (path === "/api/admin/analytics") return analyticsApi(request, env, user, "admin");
  if (path === "/api/admin/preview/zoho-mail/test") {
    if (!["preview", "staging"].includes(env.ENVIRONMENT ?? "") || env.ZOHO_MAIL_TRANSPORT !== "api") {
      return json({ error: "Not found" }, 404);
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (request.headers.get("Origin") !== url.origin) return json({ error: "Forbidden" }, 403);
    const result = await createZohoMailApiMailer(env).send({
      to: env.ZOHO_MAIL_API_TEST_RECIPIENT ?? "",
      subject: "Mizan Voice Preview — Zoho Mail test",
      text: "This synthetic message verifies the Zoho Mail API transport in Mizan Preview.",
    });
    return json(result, result.ok ? 200 : result.code === "not_configured" ? 503 : 502);
  }
  if (path === "/api/admin/voice-devices") {
    if (request.method === "GET") {
      const tenant = url.searchParams.get("tenant") || undefined;
      if (tenant && !/^[a-z0-9][a-z0-9-]{1,62}$/u.test(tenant)) return json({error:"Invalid tenant"},400);
      return json({devices: await listDevices(env.DB, tenant), allowedTenants: allowedDeviceTenants(env)});
    }
    if (request.method !== "POST") return json({error:"Method not allowed"},405);
    const body = await request.json<{tenantSlug?:unknown;label?:unknown}>().catch(() => null);
    if (!body || typeof body.tenantSlug !== "string") return json({error:"tenantSlug is required"},400);
    const result = await enrollDevice(env.DB, body.tenantSlug, typeof body.label === "string" ? body.label : "", allowedDeviceTenants(env));
    if ("error" in result) return json({error: result.error}, result.status);
    return json(result, 201);
  }
  const deviceMatch = path.match(/^\/api\/admin\/voice-devices\/(dv_[0-9a-f-]{36})\/(rotate|revoke)$/u);
  if (deviceMatch) {
    if (request.method !== "POST") return json({error:"Method not allowed"},405);
    const row = await env.DB.prepare(`SELECT tenant_slug FROM voice_devices WHERE id = ?`).bind(deviceMatch[1])
      .first<{tenant_slug:string}>();
    if (!row) return json({error:"Device not found"},404);
    if (deviceMatch[2] === "rotate") {
      const rotated = await rotateDeviceSecret(env.DB, row.tenant_slug, deviceMatch[1]);
      return rotated ? json({id: deviceMatch[1], secret: rotated.secret}) : json({error:"Device is not active"},409);
    }
    const revoked = await revokeDevice(env.DB, row.tenant_slug, deviceMatch[1]);
    return revoked ? json({ok:true}) : json({error:"Device is not active"},409);
  }
  const learning = path.match(adminLearningRoute);
  if (learning) {
    if (!await env.DB.prepare('SELECT 1 FROM tenants WHERE slug=?').bind(learning[1]).first()) {
      return json({error:'المنشأة غير موجودة'},404);
    }
    return learningReviewApi(request,env.DB,learning[1],user,
      learning[2] ? {version:learning[2],fingerprint:learning[3]} : null);
  }
  const company = path.match(/^\/api\/admin\/tenants\/([a-z0-9][a-z0-9-]{1,62})\/company(?:\/([a-z]+))?$/u);
  if (company) {
    if(env.COMPANY_OPERATIONS !== 'enabled') return json({error:'تشغيل الفريق غير مفعّل في البيئة دي',code:'company_disabled'},503);
    try {
      return await companyApi(request,env,company[1],company[2] || '',user.id);
    } catch (error) {
      if (error instanceof Error && /no such (?:table|column): (?:company_\w+|failure_code)\b/i.test(error.message)) {
        console.error('Company schema unavailable');
        return json({error:'جداول تشغيل الفريق محتاجة ترقية قاعدة البيانات',code:'company_schema_unavailable'},503);
      }
      throw error;
    }
  }
  const opsMatch=path.match(/^\/api\/admin\/tenants\/([a-z0-9][a-z0-9-]{1,62})\/(billing|usage|metrics|reports\/weekly)$/u);
  const zohoMatch=path.match(/^\/api\/admin\/tenants\/([a-z0-9][a-z0-9-]{1,62})\/(integrations\/zoho\/(?:crm|desk|bookings|billing)(?:\/(?:verify|availability|scope))?|integrations\/zoho\/exports|sessions\/[\w-]{1,128}\/zoho\/(?:crm|desk|billing)(?:\/(?:reconcile|review|approve|reject))?)$/u);
  if(zohoMatch){
    if(!await env.DB.prepare('SELECT 1 FROM tenants WHERE slug=?').bind(zohoMatch[1]).first())return json({error:'Tenant not found'},404);
    const mapped=new URL(request.url);mapped.pathname='/api/client/'+zohoMatch[2];
    return await zohoApi(new Request(mapped,request),env,zohoMatch[1],user.role,fetch,user.id) ?? json({error:'Not found'},404);
  }
  if(opsMatch){
    if(!await env.DB.prepare('SELECT 1 FROM tenants WHERE slug=?').bind(opsMatch[1]).first())return json({error:'Tenant not found'},404);
    const mapped=new URL(request.url);mapped.pathname='/api/client/'+opsMatch[2];
    return await operationsApi(new Request(mapped,request),env,opsMatch[1],user.role) ?? json({error:'Not found'},404);
  }
  const integrationAdmin=await integrationsAdminApi(request,env,user.role,fetch,user.id);
  if(integrationAdmin)return integrationAdmin;

  // Telegram: link a chat to a tenant, and register the webhook.
  if (path === "/api/admin/telegram/link" && request.method === "POST") {
    if (!await env.DB.prepare("SELECT 1 FROM portal_users WHERE id = ? AND tenant_slug = ? AND role = 'super_admin'").bind(user.id, user.tenantSlug).first()) {
      return json({ error: "Forbidden" }, 403);
    }
    await ensureTelegramSchema(env.DB);
    let payload: any = null;
    try { payload = await request.json(); } catch { return json({ error: "طلب غير صالح." }, 400); }
    const chatId = payload && typeof payload.chatId === "string" ? payload.chatId.trim() : "";
    const slug = payload && typeof payload.slug === "string" ? payload.slug.trim() : "";
    if (!/^-?[0-9]{3,20}$/.test(chatId)) return json({ error: "chatId غير صالح." }, 400);
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) return json({ error: "slug غير صالح." }, 400);
    if (!await env.DB.prepare("SELECT 1 FROM tenants WHERE slug = ?").bind(slug).first()) return json({ error: "Tenant not found" }, 404);
    const portalUserId = typeof payload?.portalUserId === "string" ? payload.portalUserId.trim() : "";
    if (portalUserId && (!/^[0-9]+$/.test(chatId) || !await env.DB.prepare(
      "SELECT 1 FROM portal_users WHERE id = ? AND tenant_slug = ? AND role IN ('clinic_admin', 'super_admin')"
    ).bind(portalUserId, slug).first())) return json({ error: "Invalid operator grant" }, 400);
    await linkChat(env.DB, chatId, slug, portalUserId);
    return json({ ok: true, chatId, slug });
  }
  if (path === "/api/admin/telegram/set-webhook" && request.method === "POST") {
    if (!await env.DB.prepare("SELECT 1 FROM portal_users WHERE id = ? AND tenant_slug = ? AND role = 'super_admin'").bind(user.id, user.tenantSlug).first()) {
      return json({ error: "Forbidden" }, 403);
    }
    let payload: any = null;
    try { payload = await request.json(); } catch { return json({ error: "طلب غير صالح." }, 400); }
    const url = payload && typeof payload.url === "string" ? payload.url.trim() : "";
    if (!/^https:\/\/[a-z0-9.-]+\//i.test(url)) return json({ error: "العنوان لازم يبقى https." }, 400);
    const result = await setTelegramWebhook(env, url);
    return json(result, result.ok ? 200 : 502);
  }

  // Support moderation requires current platform authorization.
  if (path === "/api/admin/support" && !await env.DB.prepare(
    "SELECT 1 FROM portal_users WHERE id = ? AND tenant_slug = ? AND role = 'super_admin'"
  ).bind(user.id, user.tenantSlug).first()) return json({ error: "Forbidden" }, 403);

  if (path === "/api/admin/support" && request.method === "GET") {
    await ensureSupportSchema(env.DB);
    const wanted = (url.searchParams.get("slug") || "").trim();
    if (wanted) {
      if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(wanted)) return json({ error: "slug غير صالح." }, 400);
      const portalUserId = url.searchParams.get("portalUserId");
      if (portalUserId) {
        if (!await env.DB.prepare("SELECT 1 FROM portal_users WHERE id = ? AND tenant_slug = ? AND role IN ('clinic_admin','super_admin')")
          .bind(portalUserId, wanted).first()) return json({ error: "Owner conversation not found" }, 404);
        await ensureChatSchema(env.DB);
        return json({ slug: wanted, messages: await listChatMessages(env.DB, wanted, "owner:" + portalUserId) });
      }
      return json({ slug: wanted, messages: await listSupportMessages(env.DB, wanted) });
    }
    return json({ threads: await listSupportThreads(env.DB) });
  }
  if (path === "/api/admin/support" && request.method === "POST") {
    await ensureSupportSchema(env.DB);
    let payload: any = null;
    try { payload = await request.json(); } catch { return json({ error: "طلب غير صالح." }, 400); }
    const target = payload && typeof payload.slug === "string" ? payload.slug.trim() : "";
    const checked = validateSupportBody(payload && payload.body);
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(target)) return json({ error: "slug غير صالح." }, 400);
    if (checked.error) return json({ error: checked.error }, 400);
    const portalUserId = typeof payload?.portalUserId === "string" ? payload.portalUserId : "";
    if (portalUserId) {
      if (!await env.DB.prepare("SELECT 1 FROM portal_users WHERE id = ? AND tenant_slug = ? AND role IN ('clinic_admin','super_admin')")
        .bind(portalUserId, target).first()) return json({ error: "Owner conversation not found" }, 404);
      const actor = { channel: "dashboard", sender: user.id, role: "platform_owner" as const, conversationId: "owner:" + portalUserId };
      await ensureChatSchema(env.DB);
      await addChatMessage(env.DB, target, actor, "mizan", checked.body as string);
      return json({ messages: await listChatMessages(env.DB, target, actor.conversationId) });
    }
    await addSupportMessage(env.DB, target, "mizan", checked.body as string);
    return json({ messages: await listSupportMessages(env.DB, target) });
  }

  if (path === "/api/admin/quote-requests" && request.method === "GET") return json({requests:await listQuotes(env,url.searchParams.get("status") || undefined)});
  const quoteMatch=path.match(/^\/api\/admin\/quote-requests\/([a-f0-9-]{36})$/u);
  if (quoteMatch && request.method === "PATCH") {
    const body=await request.json<{status?:unknown;opportunityStage?:unknown}>();
    if (!await updateQuote(env.DB,quoteMatch[1],body.status)) return json({error:"Request not found"},404);
    // Mirror the operator-visible status on the linked opportunity. Closing a
    // quote has no automatic won/lost meaning; pass opportunityStage explicitly.
    const opportunity=await syncQuoteOpportunity(env,quoteMatch[1],String(body.status),typeof body.opportunityStage==='string'?body.opportunityStage:undefined);
    return json({ok:true,opportunity});
  }
  if (path === "/api/admin/search" && request.method === "GET") {
    const params = parseSearchInput(url, ["all"]);
    if ("error" in params) return json({ error: params.error }, params.status);
    return json({ results: await searchAdminData(env.DB, params.q), mode: "text" });
  }

  // GET /api/admin/tenants
  if (path === "/api/admin/tenants" && request.method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT id, slug, name, domain, status, plan_tier, max_concurrent_sessions, theme_color, logo_url, industry, created_at
       FROM tenants ORDER BY created_at DESC`
    ).all();
    return json({ tenants: rows.results });
  }

  // POST /api/admin/tenants — create new tenant (onboarding playbook, all industries)
  if (path === "/api/admin/tenants" && request.method === "POST") {
    const body = await request.json<{
      slug: string; name: string; industry?: string; domain?: string; plan_tier?: string;
      max_concurrent_sessions?: number; theme_color?: string; logo_url?: string;
      system_prompt: string; voice_id?: string;
    }>();

    if (!body || typeof body.slug !== "string" || !/^[a-z0-9][a-z0-9-]{1,62}$/u.test(body.slug) ||
        typeof body.name !== "string" || body.name.trim().length < 2 || body.name.length > 120 ||
        typeof body.system_prompt !== "string" || body.system_prompt.length > 8000 ||
        (body.industry !== undefined && (typeof body.industry !== "string" || body.industry.length > 64))) {
      return json({ error: "Invalid tenant input" }, 400);
    }
    validateFields(body, {slug:v=>typeof v === "string" && /^[a-z0-9][a-z0-9-]{1,62}$/u.test(v), name:text(120,2),
      industry:text(64,1),domain,plan_tier:oneOf("pilot_14d","production_pbx"),max_concurrent_sessions:integer(1,100),
      theme_color:v=>typeof v === "string" && /^#[0-9a-f]{6}$/iu.test(v),logo_url:logo,system_prompt:text(8000),
      voice_id:v=>typeof v === "string" && /^[A-Za-z0-9_-]{8,128}$/u.test(v)});
    const tenantId = await createTenant(env.DB, {
      slug: body.slug, name: body.name, industry: body.industry ?? "general", domain: body.domain ?? null,
      plan_tier: body.plan_tier ?? "pilot_14d", max_concurrent_sessions: body.max_concurrent_sessions ?? 1,
      theme_color: body.theme_color ?? "#1BA6B8", logo_url: body.logo_url ?? null,
      system_prompt: body.system_prompt, voice_id: body.voice_id,
    });

    return json({ ok: true, tenantId }, 201);
  }

  // GET /api/admin/tenants/:slug
  const tenantMatch = path.match(/^\/api\/admin\/tenants\/([\w-]+)$/);
  if (tenantMatch && request.method === "GET") {
    const slug = tenantMatch[1];
    const tenant = await env.DB.prepare(`SELECT * FROM tenants WHERE slug = ?`).bind(slug).first();
    if (!tenant) return json({ error: "Tenant not found" }, 404);

    const voiceConfig = await env.DB.prepare(
      `SELECT * FROM tenant_voice_config WHERE tenant_slug = ?`
    ).bind(slug).first();

    const stats = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM call_sessions WHERE tenant_slug = ?) AS calls,
              (SELECT COUNT(*) FROM call_sessions WHERE tenant_slug = ? AND booking_confirmed = 1) AS bookings,
              (SELECT AVG(latency_ms) FROM call_turns WHERE tenant_slug = ? AND latency_ms IS NOT NULL) AS avg_latency`
    ).bind(slug, slug, slug).first();

    return json({ tenant, voiceConfig, stats });
  }

  // PUT /api/admin/tenants/:slug
  if (tenantMatch && request.method === "PUT") {
    const slug = tenantMatch![1];
    const body = await request.json<{
      name?: string; domain?: string; status?: string; plan_tier?: string;
      max_concurrent_sessions?: number; theme_color?: string; logo_url?: string;
    }>();
    validateFields(body, {name:text(120,2),domain,status:oneOf("active","suspended","trial"),plan_tier:oneOf("pilot_14d","production_pbx"),
      max_concurrent_sessions:integer(1,100),theme_color:v=>typeof v === "string" && /^#[0-9a-f]{6}$/iu.test(v),logo_url:logo});
    const previous = await env.DB.prepare(`SELECT domain FROM tenants WHERE slug = ?`).bind(slug).first<{domain:string|null}>();
    if (!previous) return json({error:"Tenant not found"},404);
    const change = await env.DB.prepare(
      `UPDATE tenants
       SET name = COALESCE(?, name), domain = COALESCE(?, domain),
           status = COALESCE(?, status), plan_tier = COALESCE(?, plan_tier),
           max_concurrent_sessions = COALESCE(?, max_concurrent_sessions),
           theme_color = COALESCE(?, theme_color), logo_url = COALESCE(?, logo_url),
           updated_at = unixepoch()
       WHERE slug = ?`
    ).bind(
      body.name ?? null, body.domain ?? null, body.status ?? null,
      body.plan_tier ?? null, body.max_concurrent_sessions ?? null,
      body.theme_color ?? null, body.logo_url ?? null, slug
    ).run();

    if (change.meta.changes < 1) return json({error:"Tenant not found"},404);
    await invalidateTenantCache(slug,previous.domain,env);
    const tenant = await env.DB.prepare(`SELECT domain FROM tenants WHERE slug = ?`).bind(slug).first<{ domain: string | null }>();
    await invalidateTenantCache(slug, tenant?.domain ?? null, env);
    return json({ ok: true });
  }

  // GET /api/admin/metrics — cross-tenant dashboard
  if (path === "/api/admin/metrics" && request.method === "GET") {
    const metrics = await env.DB.prepare(
      `SELECT t.slug, t.name, t.status, t.plan_tier,
              COALESCE(s.total_calls, 0) AS total_calls,
              COALESCE(s.completed, 0) AS completed,
              COALESCE(s.bookings, 0) AS bookings,
              l.avg_latency AS avg_latency
       FROM tenants t
       LEFT JOIN (SELECT tenant_slug, COUNT(*) AS total_calls,
          SUM(CASE WHEN call_status = 'completed' THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN booking_confirmed = 1 THEN 1 ELSE 0 END) AS bookings
          FROM call_sessions GROUP BY tenant_slug) s ON s.tenant_slug = t.slug
       LEFT JOIN (SELECT tenant_slug, AVG(latency_ms) AS avg_latency
          FROM call_turns WHERE latency_ms IS NOT NULL GROUP BY tenant_slug) l ON l.tenant_slug = t.slug
       ORDER BY total_calls DESC`
    ).all();
    return json({ metrics: metrics.results });
  }

  // GET /api/admin/recent-calls — recent calls across all tenants
  if (path === "/api/admin/recent-calls" && request.method === "GET") {
    const calls = await env.DB.prepare(
      `SELECT cs.id, cs.tenant_slug, t.name as tenant_name,
              cs.call_status, cs.selected_doctor, cs.booking_confirmed,
              cs.started_at, cs.ended_at
       FROM call_sessions cs
       LEFT JOIN tenants t ON t.slug = cs.tenant_slug
       ORDER BY cs.started_at DESC LIMIT 20`
    ).all();
    return json({ calls: calls.results });
  }

  // GET /api/admin/assistant-status — global assistant status
  if (path === "/api/admin/assistant-status" && request.method === "GET") {
    const tenantCount = await env.DB.prepare(
      `SELECT COUNT(*) as count FROM tenants WHERE status = 'active'`
    ).first<{ count: number }>();
    const knowledgeCount = await env.DB.prepare(
      `SELECT COUNT(*) as count FROM tenant_knowledge`
    ).first<{ count: number }>();
    const recentTurnLatencies = await env.DB.prepare(
      `SELECT latency_ms FROM voice_audio_measurements WHERE created_at >= unixepoch() - 86400
        ORDER BY created_at DESC LIMIT 500`
    ).all<{ latency_ms: number }>().catch(() => null);
    const samples = recentTurnLatencies?.results.map(row => row.latency_ms) ?? [];
    const latency = summarizeLatency(samples);
    const calls = await env.DB.prepare(
      `SELECT COUNT(*) AS total, SUM(call_status = 'completed') AS completed, SUM(call_status = 'abandoned') AS abandoned,
        SUM(booking_confirmed) AS bookings, AVG(CASE WHEN ended_at >= started_at THEN ended_at - started_at END) AS mean_seconds,
        MAX(started_at) AS last_call_at FROM call_sessions`
    ).first();
    return json({
      status: "حالة اتصال مزود الصوت غير مفحوصة",
      active_tenants: tenantCount?.count ?? 0,
      knowledge_count: knowledgeCount?.count ?? 0,
      avg_latency: samples.length ? Math.round(samples.reduce((total, value) => total + value, 0) / samples.length) : null,
      recent_p95_latency_ms: latency.p95,
      recent_latency_sample_count: latency.samples,
      measurement_window_hours: 24,
      uptime: null,
      calls,
    });
  }

  // GET /api/admin/observability/snapshot — observability metrics snapshot
  if (path === "/api/admin/observability/snapshot" && request.method === "GET") {
    const tenant = url.searchParams.get("tenant") || undefined;
    const obs = new Observability({ DB: env.DB });
    const snapshot = await obs.snapshot(tenant);
    return json({ snapshot }, 200, { "Cache-Control": "private, no-store" });
  }

  // GET /api/admin/alerts — evaluate and return active alerts
  if (path === "/api/admin/alerts" && request.method === "GET") {
    const tenant = url.searchParams.get("tenant") || undefined;
    const obs = new Observability({ DB: env.DB });
    const snapshot = await obs.snapshot(tenant);
    const alerts = evaluateAlerts(snapshot);
    return json({ alerts, evaluatedAt: snapshot.generatedAt }, 200, { "Cache-Control": "private, no-store" });
  }

  // GET /api/admin/health — service health summary
  if (path === "/api/admin/health" && request.method === "GET") {
    const obs = new Observability({ DB: env.DB });
    const snapshot = await obs.snapshot();
    const alerts = evaluateAlerts(snapshot);
    const critical = alerts.filter(a => a.severity === 'critical').length;
    const warning = alerts.filter(a => a.severity === 'warning').length;
    const providerFailures = snapshot.providerHealth.filter(h => h.total >= 3 && h.failed > h.succeeded).length;
    return json({
      status: critical > 0 ? 'degraded' : warning > 0 ? 'degraded' : 'ok',
      criticalAlerts: critical,
      warningAlerts: warning,
      providerFailures,
      evaluatedAt: snapshot.generatedAt,
    }, 200, { "Cache-Control": "private, no-store" });
  }

  // POST /api/admin/observability/purge — purge old observability events
  if (path === "/api/admin/observability/purge" && request.method === "POST") {
    const days = Number(url.searchParams.get("days") || "90");
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      return json({ error: "Invalid retention days" }, 400);
    }
    const obs = new Observability({ DB: env.DB });
    const result = await obs.purgeOlderThan(days);
    return json({ purged: result.deleted, retentionDays: days }, 200, { "Cache-Control": "private, no-store" });
  }


  // GET /api/admin/global-voice-config — Mizan identity (super_admin only)
  if (path === "/api/admin/global-voice-config" && request.method === "GET") {
    const config = await env.DB.prepare(
      `SELECT system_prompt, voice_id FROM global_voice_config WHERE id = 1`
    ).first();
    return json({ config });
  }

  // PUT /api/admin/global-voice-config — voice selection only; persona is code-owned
  if (path === "/api/admin/global-voice-config" && request.method === "PUT") {
    const body = await request.json<{ system_prompt?: string; voice_id?: string }>();
    validateFields(body, {voice_id:v=>typeof v === "string" && /^[A-Za-z0-9_-]{8,128}$/u.test(v)});
    const change = await env.DB.prepare(
      `UPDATE global_voice_config
       SET voice_id = COALESCE(?, voice_id),
           updated_at = unixepoch()
       WHERE id = 1`
    ).bind(body.voice_id ?? null).run();
    if (change.meta.changes < 1) return json({error:"Global voice configuration not found"},404);
    await invalidateGlobalCache(env);
    return json({ ok: true });
  }

  // GET /api/admin/industry-guards — list all guards
  if (path === "/api/admin/industry-guards" && request.method === "GET") {
    const guards = await env.DB.prepare(
      `SELECT industry, guard_text, enabled FROM industry_guards ORDER BY industry`
    ).all();
    return json({ guards: guards.results });
  }

  // PUT /api/admin/industry-guards/:industry — update guard
  const guardMatch = path.match(/^\/api\/admin\/industry-guards\/([\w-]+)$/);
  if (guardMatch && request.method === "PUT") {
    const industry = guardMatch[1];
    const body = await request.json<{ guard_text?: string; enabled?: number }>();
    validateFields(body, {guard_text:text(8000),enabled:oneOf(0,1)});
    const change = await env.DB.prepare(
      `UPDATE industry_guards
       SET guard_text = COALESCE(?, guard_text),
           enabled = COALESCE(?, enabled)
       WHERE industry = ?`
    ).bind(body.guard_text ?? null, body.enabled ?? null, industry).run();
    if (change.meta.changes < 1) return json({error:"Industry guard not found"},404);
    await env.TENANT_CONFIG.delete(`industry_guard:${industry}`);
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

// ---------------------------------------------------------------------------
// Background Queue Processor
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Scheduled Tasks
// ---------------------------------------------------------------------------

async function expirePilots(env: Env): Promise<void> {
  // Suspend tenants whose 14-day pilot has expired, then drop their cached
  // config so a suspended tenant is not served from KV until the TTL lapses.
  const expired = await env.DB.prepare(
    `UPDATE tenants SET status = 'suspended', updated_at = unixepoch()
     WHERE plan_tier = 'pilot_14d' AND status = 'active'
       AND created_at < unixepoch() - (14 * 24 * 60 * 60)
     RETURNING slug, domain`
  ).all<{ slug: string; domain: string | null }>();
  for (const tenant of expired.results) {
    await invalidateTenantCache(tenant.slug, tenant.domain, env);
  }
}

// ---------------------------------------------------------------------------
// Embeddable Widget: /embed/:slug.js
// ---------------------------------------------------------------------------

async function handleEmbedWidget(request: Request, env: Env, slug: string): Promise<Response> {
  const tenant = await resolveTenant(slug, env);
  if (!tenant) {
    return new Response("// Tenant not found", { status: 404, headers: { "Content-Type": "application/javascript" } });
  }

  const accent = safeAccent(tenant.theme_color);
  const callUrl = `${MIZAN_PROFILE.website}/c/${slug}`;

  const allowedOrigins=[new URL(request.url).origin];
  if(tenant.domain){try{const origin=new URL("https://"+tenant.domain);if(origin.hostname===tenant.domain)allowedOrigins.push(origin.origin);}catch{}}
  const embedPage=new URL("/c/"+slug+"/embed",request.url).href;
  const js = widgetScript({
    slug,
    tenantName: tenant.name,
    accent,
    embedPageUrl: embedPage,
    callUrl,
    allowedOrigins,
  });

  return new Response(js, {
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
      ...securityHeaders
    },
  });
}

// ---------------------------------------------------------------------------
// Public Voice Page: /c/:slug
// ---------------------------------------------------------------------------

const DEFAULT_THEME = { accent: "#1BA6B8", accent2: "#2BB8C7", glow: "rgba(27, 166, 184, 0.34)" };
function safeAccent(value: string | null | undefined): string {
  return value && /^#[0-9a-fA-F]{6}$/u.test(value) ? value : DEFAULT_THEME.accent;
}
function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/gu, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[c]!));
}
function safeLogoUrl(raw: string | null | undefined, base: string): string | null {
  if (!raw) return null;
  try { const u = new URL(raw, base); return u.protocol === "https:" ? u.toString() : null; }
  catch { return null; }
}

async function handleTelegramWebhook(request: Request, env: any): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!telegramSecretOk(request, env)) return new Response("Unauthorized", { status: 401 });
  let update: Awaited<ReturnType<typeof readTelegramUpdate>>;
  try { update = await readTelegramUpdate(request); }
  catch (error) { return new Response(null, { status: error instanceof InputError ? error.status : 400 }); }

  if (!update?.privateSender) return new Response("ok", { status: 200 });

  await ensureTelegramSchema(env.DB);
  const slug = await tenantForChat(env.DB, update.chatId);
  if (!slug) {
    await sendTelegramMessage(env, update.chatId, "الشات ده مش مربوط بحساب.\nمعرّف الشات: " + update.chatId + "\nابعت الرقم ده لميزان عشان يربطه.");
    return new Response("ok", { status: 200 });
  }

  const operator = await telegramOperator(env.DB, slug, update.privateSender);
  const actor = {
    channel: "telegram", sender: update.privateSender,
    role: operator ? "tenant_admin" as const : "public_customer" as const,
    conversationId: operator ? "owner:" + operator.id : "telegram-public:" + update.privateSender,
  };
  await ensureChatSchema(env.DB);
  if (await chatDailyCount(env.DB, slug, actor.conversationId) >= 20) return new Response("ok");
  const history = await listChatMessages(env.DB, slug, actor.conversationId);
  const bodyText = update.text.slice(0, 2000);
  await addChatMessage(env.DB, slug, actor, "tenant", bodyText);
  const reply = await generateSupportReply(env, slug, [...history, { id: 0, role: "tenant", body: bodyText, createdAt: Date.now() / 1000 }], actor);
  if (await sendTelegramMessage(env, update.chatId, reply.body)) {
    await addChatMessage(env.DB, slug, actor, "mizan", reply.body);
  } else {
    console.warn("Telegram delivery unavailable");
  }
  return new Response("ok", { status: 200 });
}

function handleTenantManifest(env: Env, slug: string) {
  const body = {
    name: "ميزان — المساعد الصوتي",
    short_name: "ميزان",
    description: "مساعد صوتي عربي بيجاوب من كلام النشاط.",
    lang: "ar",
    dir: "rtl",
    start_url: "/c/" + slug,
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#0B2D4B",
    theme_color: "#0B2D4B",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" }
    ]
  };
  return new Response(JSON.stringify(body), {
    headers: {
      "Content-Type": "application/manifest+json; charset=utf-8",
      "Cache-Control": "public, max-age=300"
    }
  });
}

async function handlePublicVoicePage(request: Request, env: Env, slug: string, embedded=false): Promise<Response> {
  const tenant = await resolveTenant(slug, env);
  if (!tenant) {
    return new Response(`<!doctype html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>رابط المكالمة غير متاح — ميزان</title><link rel="stylesheet" href="/css/site.css"></head>
<body><main class="legal"><h1>رابط المكالمة غير متاح</h1>
<p>راجع الرابط أو اطلب رابطًا جديدًا من المنشأة.</p>
<a class="btn" href="/">الصفحة الرئيسية</a></main></body></html>`, {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...securityHeaders }
    });
  }

  const wsBase = env.VOICE_WS_BASE || "wss://voice.mizanconsult.com";
  const sessionId = crypto.randomUUID();
  const accent = safeAccent(tenant.theme_color);
  const safeName = escapeHtml(tenant.name);
  const theme = {
    accent,
    accent2: shadeColor(accent, 40),
    glow: hexToRgba(accent, 0.3),
  };
  const logoUrl = safeLogoUrl(tenant.logo_url, request.url);
  const safeLogo = logoUrl ? escapeHtml(logoUrl) : null;
  const avatarContent = logoUrl
    ? `<img src="${safeLogo}" alt="${safeName}">`
    : `<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M5 7h14M5 7l-3 7a3 3 0 0 0 6 0zM19 7l-3 7a3 3 0 0 0 6 0zM8 21h8"></path></svg>`;

  const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="theme-color" content="#0B2D4B">
  <title>${safeName} — المساعد الصوتي المباشر</title>
  <meta property="og:title" content="${safeName} — مساعد صوتي">
  <meta property="og:description" content="تحدث الآن مع المساعد الصوتي لـ ${safeName}. احجز موعدك أو استفسر عن خدماتنا فوراً.">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${MIZAN_PROFILE.website}/c/${tenant.slug}">
  <meta property="og:locale" content="ar_EG">
  <meta property="og:site_name" content="Mizan HQ">
  ${logoUrl ? `<meta property="og:image" content="${safeLogo}">` : ''}
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${safeName} — مساعد صوتي">
  <meta name="twitter:description" content="تحدث الآن مع المساعد الصوتي لـ ${safeName}.">
  <link rel="manifest" href="/c/${tenant.slug}/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/icons/icon-192.png">
  <link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">
  <link rel="stylesheet" href="/css/voice.css">
  <link rel="stylesheet" href="/css/call-button.css">
  <style>
    :root {
      --mz-accent: ${theme.accent};
      --mz-accent-2: ${theme.accent2};
      --mz-accent-glow: ${theme.glow};
    }
  </style>
</head>
<body data-tour-context="call">
  <div class="vp" id="orbWrapper">
    <div class="top-row">
      <a href="/" class="lg">
        <div class="lm" aria-hidden="true"><span style="font-size:24px">م</span></div>
        ميزان هيد كوارتر
      </a>
      <button type="button" class="mz-tour-trigger-btn" onclick="MizanOnboarding.start('call')">🎯 جولة تعريفية</button>
    </div>
    <div class="av">${avatarContent}</div>
    <h1>${safeName}</h1>
    <details class="privacy-disclosure" id="privacy-notice" open><summary>خصوصية المكالمة</summary><p>${escapeHtml(MIZAN_PROFILE.privacyNotice)}</p><label><input type="checkbox" id="voice-privacy-ack"> فهمت التنبيه وأرغب في بدء المكالمة.</label><p><a href="${CENTRAL_LEGAL.privacy}" target="_blank" rel="noopener">سياسة الخصوصية</a> · <a href="${CENTRAL_LEGAL.terms}" target="_blank" rel="noopener">شروط الاستخدام</a></p></details>
    <p id="privacy-call-status" role="status" aria-live="polite"></p>
    <button type="button" class="voice-call-button call-action" id="callBtn" onclick="toggleCall()" aria-describedby="status" aria-busy="false">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3a4 4 0 0 0-4 4v4a4 4 0 0 0 8 0V7a4 4 0 0 0-4-4zM5 11a7 7 0 0 0 14 0M12 18v3"></path>
      </svg>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>
      <span id="callLabel">ابدأ المكالمة</span>
    </button>
    <button type="button" class="mute-button" id="continueTextBtn" hidden onclick="startCall(true)">متابعة بالكتابة بدون ميكروفون</button>
    <span class="call-feedback-phase" id="call-phase" aria-live="polite"></span>
    <span class="call-feedback-result" id="call-result" role="status"></span>
    <span class="st idle" id="status" role="status">جاهز لبدء المكالمة</span>
    <div class="wave idle" id="wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
    <div class="call-controls" id="callControls" role="group" aria-label="أدوات المكالمة">
      <button type="button" class="mute-button" id="interruptBtn" onclick="interruptAssistant()" aria-keyshortcuts="Escape" hidden>مقاطعة المساعد</button>
      <div class="call-timer" id="timer" role="timer" aria-live="off" aria-label="مدة المكالمة">00:00</div>
      <button type="button" class="mute-button" id="muteBtn" onclick="toggleMute()" aria-pressed="false">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>
        <span id="muteLabel">كتم</span>
      </button>
    </div>
    <button type="button" class="mute-button" id="retryBtn" hidden onclick="retryCall()">بدء مكالمة جديدة</button>
    <section class="call-transcript" id="transcriptPanel" aria-labelledby="transcriptTitle" hidden>
      <div class="transcript-head"><h2 id="transcriptTitle">نص المكالمة</h2><button type="button" class="mute-button" id="transcriptToggle" aria-expanded="true" aria-controls="transcriptLog" onclick="toggleTranscript()">إخفاء النص</button></div>
      <ol class="transcript-log" id="transcriptLog" role="log" aria-live="polite" aria-relevant="additions text"></ol>
    </section>
    <details class="text-fallback" id="textFallback" hidden>
      <summary>اكتب بدل الكلام</summary>
      <form id="textTurnForm">
        <label for="textTurn">رسالتك كتابةً</label>
        <div class="text-turn-row"><input id="textTurn" name="text" maxlength="600" autocomplete="off" enterkeyhint="send"><button type="submit" id="textTurnSend">إرسال</button></div>
        <p class="sub" id="textTurnStatus" role="status" aria-live="polite"></p>
      </form>
    </details>
    <details class="audio-diagnostics" id="audioDiagnostics" hidden>
      <summary>قياس سرعة الرد الصوتي</summary>
      <output class="runtime-telemetry" id="latencyMetric" aria-label="قياسات الصوت">اتكلّم واستنى أول رد صوتي عشان تظهر القياسات.</output>
    </details>
    <button type="button" class="mute-button" id="open-contact" hidden onclick="requestPrivateContact()">إدخال بيانات الطلب كتابة</button>
    <dialog id="private-contact" aria-labelledby="private-contact-title"><h2 id="private-contact-title">بيانات التواصل الآمنة</h2><p class="privacy-notice">الميكروفون متوقف مؤقتًا. ميزان مش هيسمعك وإنت بتملا الاستمارة.</p><form id="private-contact-form"><label>الاسم<input name="name" autocomplete="name" required minlength="2" maxlength="80"></label><label>رقم الموبايل المصري<input name="phone" type="tel" autocomplete="tel" dir="ltr" required maxlength="30"></label><label>البريد الإلكتروني (اختياري)<input name="email" type="email" autocomplete="email" dir="ltr" maxlength="254"></label><label class="privacy-confirm"><input name="confirmed" type="checkbox" required> راجعت البيانات وأؤكد استخدامها لاستكمال طلبي.</label><p>تُحفظ الحقول مشفّرة ولا تُرسل كنص إلى نموذج المحادثة أو مولّد الصوت. <a href="${CENTRAL_LEGAL.privacy}" target="_blank" rel="noopener">التفاصيل</a></p><p id="contact-feedback" role="status" aria-live="polite"></p><div class="privacy-actions"><button type="submit" id="contact-submit">حفظ واستكمال المكالمة</button><button type="button" id="contact-cancel">إلغاء واستكمال الاستفسارات</button></div></form></dialog>
    ${tenant.slug === "mizan-hq" ? `<section class="privacy-disclosure" aria-label="التواصل مع فريق ميزان"><p>تفضل تتكلم مع شخص من الفريق؟ الاتصال ده منفصل عن مكالمة المساعد.</p><p><a id="human-call-link" href="tel:${escapeHtml(MIZAN_PROFILE.phone)}" onclick="if(calling||connecting)endCall()">اتصل بفريق ميزان</a> · <a href="mailto:${escapeHtml(MIZAN_PROFILE.email)}">ابعت رسالة بالبريد</a></p></section>` : ""}
    <div class="ft">بدعم من <a href="${MIZAN_PROFILE.website}">ميزان هيد كوارتر</a></div>
  </div>
  <script src="/js/onboarding.js"></script>
  <script src="/js/call-client.js"></script>
  <script src="/js/private-contact-ui.js"></script>
  <script>
    const TENANT_SLUG=${JSON.stringify(tenant.slug)},SESSION_ID=${JSON.stringify(sessionId)},WS_BASE=${JSON.stringify(wsBase)},CALL_SOURCE=${JSON.stringify(embedded?"embed":"web_call")};
    const audioDiagnostics=document.getElementById('audioDiagnostics');
    audioDiagnostics.open=new URLSearchParams(location.search).get('debug')==='latency';
    let firstAudioTiming=null,discardReplyAudio=false,replyStreaming=false,lastVoiceAt=-Infinity;
    const playbackSources=new Set();let playbackEpoch=0;let humanPaused=false;let playbackBusy=false,playbackPending=0,playbackResumeAt=0,playbackDecodeQueue=Promise.resolve();
    // Playback health: an underrun is an audible gap when decode or scheduling
    // fell behind; a backlog past the threshold is drained at a slightly faster
    // rate instead of letting the delay between speech and hearing it grow.
    const PLAYBACK_BACKLOG_S=0.8,PLAYBACK_MAX_RATE=1.08;
    let playbackUnderruns=0;
    let localSpeech=null,localSpeechTimer=null;
    // Device voices are only listed after the first getVoices() call on some
    // mobile browsers (iOS in particular), so warm the list at page load.
    try{if(window.speechSynthesis)window.speechSynthesis.getVoices()}catch{}
    // Caller break-in gate. On by default; disable per visit with ?gate=0.
    // While the agent is talking the microphone is already not being sent up, so
    // today a caller who starts speaking loses their opening words. The gate
    // keeps the last half second in memory on the phone and, on confirmed loud
    // speech, stops playback and sends that half second up so nothing is lost.
    // A 500 ms grace period plus AGC off keep a leaking echo canceller from
    // making the agent interrupt itself.
    const GATE_ENABLED=new URLSearchParams(location.search).get('gate')!=='0';
    const GATE_THRESHOLD=Math.max(400,Number(new URLSearchParams(location.search).get('gateThr'))||1000);
    const GATE_BUFFER_FRAMES=8;   // 8 x 64 ms = ~512 ms kept for the flush
    const GATE_ARM_MS=500;        // grace period: the first half second of playback is not interruptible
    const GATE_CONFIRM_FRAMES=4;  // ~256 ms of sustained speech before cutting
    let gateBuffer=[],gateLoudFrames=0,gateArmedAt=0,gateWasGated=false;
    // A phone hands the audio session to the device voice when it speaks, and on
    // iOS our AudioContext is interrupted and does not resume by itself. That
    // leaves the microphone silent for the rest of the call, which looks exactly
    // like the agent having stopped listening. lastFrameAt lets a watchdog notice.
    let lastFrameAt=0,micWatchInt=null;
    let ws=null,audioCtx=null,stream=null,audioSource=null,audioNode=null,calling=false,connecting=false,muted=false,audioSink=null,timerInt=null,startT=null,callAttempt=0,connectTimer=null,playbackTime=0,endTicket=null;
    let droppedFrames=0,slowNoticeAt=0;
    function notifyCallEnd(ticket=endTicket){
      if(!ticket)return;if(ticket===endTicket)endTicket=null;
      const body=JSON.stringify(ticket);
      try{if(navigator.sendBeacon&&navigator.sendBeacon('/api/voice/end',new Blob([body],{type:'application/json'})))return}catch{}
      fetch('/api/voice/end',{method:'POST',credentials:'same-origin',keepalive:true,headers:{'Content-Type':'application/json'},body}).catch(()=>{});
    }
    window.addEventListener('pagehide',()=>endCall());
    const privateContact=MizanPrivateContact.mount({
      send:message=>{if(ws&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(message))},
      pause:pauseMicrophone,
      resume:()=>{discardReplyAudio=true;replyStreaming=false;stopPlayback();return resumeMicrophone()},
      isActive:()=>calling,
      hasMicrophone:()=>Boolean(stream)
    });
    function appendTranscript(speaker,text){
      const clean=String(text||'').replace(/\s+/g,' ').trim();
      if(!clean)return;
      const log=document.getElementById('transcriptLog');
      const item=document.createElement('li');
      item.className='transcript-entry '+(speaker==='agent'?'agent':'caller');
      const who=document.createElement('span');who.className='transcript-who';who.textContent=speaker==='agent'?'ميزان':'أنت';
      const body=document.createElement('span');body.className='transcript-text';body.textContent=clean.slice(0,1200);
      item.append(who,body);log.append(item);
      // Bound the log: a long call must not grow the page without limit.
      while(log.children.length>60)log.firstElementChild.remove();
      document.getElementById('transcriptPanel').hidden=false;
      log.scrollTop=log.scrollHeight;
    }
    function toggleTranscript(){
      const log=document.getElementById('transcriptLog'),button=document.getElementById('transcriptToggle');
      const hide=!log.hidden;log.hidden=hide;
      button.setAttribute('aria-expanded',String(!hide));
      button.textContent=hide?'عرض النص':'إخفاء النص';
    }
    function handleDisconnect(kind){
      if(!calling&&!connecting)return;
      endCall(MizanCallClient.connectionNotice(kind).text,kind);
    }
    function retryCall(){
      document.getElementById('retryBtn').hidden=true;
      document.getElementById('call-result').textContent='';
      startCall(false);
    }
    document.getElementById('textTurnForm').addEventListener('submit',event=>{
      event.preventDefault();
      const input=document.getElementById('textTurn'),status=document.getElementById('textTurnStatus');
      const text=input.value.replace(/\s+/g,' ').trim();
      if(!text)return;
      if(!calling||!ws||ws.readyState!==WebSocket.OPEN){status.textContent='المكالمة غير متصلة. ابدأ المكالمة أولاً.';return}
      interruptAssistant();
      ws.send(JSON.stringify({type:'text',text}));
      appendTranscript('caller',text);
      input.value='';
      status.textContent='تم إرسال النص. في انتظار رد ميزان.';
      input.focus();
    });
    document.addEventListener('keydown',event=>{
      if(event.key!=='Escape')return;
      if(document.getElementById('private-contact').open)return;
      const tag=document.activeElement&&document.activeElement.tagName;
      if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT')return;
      if(replyStreaming||playbackBusy||localSpeech){interruptAssistant();event.preventDefault()}
    });
    window.addEventListener('offline',()=>{
      if(calling||connecting){handleDisconnect('offline');return}
      const s=document.getElementById('status');
      s.textContent=MizanCallClient.connectionNotice('offline').text;s.className='st error';
    });
    window.addEventListener('online',()=>{
      if(document.getElementById('retryBtn').hidden)return;
      const s=document.getElementById('status');
      s.textContent=MizanCallClient.connectionNotice('online').text;s.className='st';
    });
    function resumeAudioOnReturn(){
      if(document.visibilityState==='visible'&&calling){ensureAudioRunning();lastFrameAt=performance.now()}
    }
    document.addEventListener('visibilitychange',resumeAudioOnReturn);
    window.addEventListener('pageshow',resumeAudioOnReturn);
    window.addEventListener('pointerdown',()=>{if(calling)ensureAudioRunning()},{passive:true});
    function pauseMicrophone(){document.getElementById('wave').classList.add('idle');if(stream)stream.getAudioTracks().forEach(track=>{track.enabled=false});if(audioSource)audioSource.disconnect();if(audioNode){audioNode.port.onmessage=null;audioNode.disconnect();audioNode=null}if(audioSink){audioSink.disconnect();audioSink=null}}
    function resumeMicrophone(){if(!calling||humanPaused||privateContact.paused)return false;if(!stream)return true;stream.getAudioTracks().forEach(track=>{track.enabled=!muted});connectMicrophone();document.getElementById('status').textContent='متصل — تحدث الآن';return true}
    // Puts the audio pipeline back the way it should be. Cheap to call often: it
    // does nothing when the context is already running and the worklet is alive.
    function ensureAudioRunning(){
      if(!audioCtx||!calling)return;
      if(audioCtx.state!=='running')audioCtx.resume().catch(()=>{});
      if(!audioNode&&!privateContact.paused&&!humanPaused)connectMicrophone();
      if(stream){const track=stream.getAudioTracks()[0];if(track&&!track.enabled&&!muted&&!privateContact.paused&&!humanPaused)track.enabled=true}
    }
    function requestPrivateContact(){if(privateContact.paused){privateContact.retry();return}if(ws&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'contact_request'}))}
    function connectMicrophone(){
      if(!audioCtx||!audioSource||audioNode||privateContact.paused||humanPaused)return;
      const fresh=audioNode=new AudioWorkletNode(audioCtx,'pcm-processor');
      audioSource.connect(fresh);
      audioSink=audioCtx.createGain();audioSink.gain.value=0;fresh.connect(audioSink);audioSink.connect(audioCtx.destination);
      fresh.port.onmessage=e=>{
        if(audioNode!==fresh||privateContact.paused||!calling||!ws||ws.readyState!==WebSocket.OPEN||muted||humanPaused)return;
        const samples=new Int16Array(e.data);
        let energy=0;
        for(let i=0;i<samples.length;i++)energy+=samples[i]*samples[i];
        const now=performance.now();
        lastFrameAt=now;
        const level=samples.length?Math.sqrt(energy/samples.length):0;
        const agentTalking=replyStreaming||playbackBusy||now<playbackResumeAt;
        if(GATE_ENABLED){
          if(agentTalking){
            if(!gateWasGated){gateWasGated=true;gateArmedAt=now;gateLoudFrames=0;gateBuffer=[]}
            gateBuffer.push(e.data);
            if(gateBuffer.length>GATE_BUFFER_FRAMES)gateBuffer.shift();
            gateLoudFrames=(now-gateArmedAt>GATE_ARM_MS&&level>GATE_THRESHOLD)?gateLoudFrames+1:0;
            if(gateLoudFrames>=GATE_CONFIRM_FRAMES){
              const pending=gateBuffer;gateBuffer=[];gateLoudFrames=0;gateWasGated=false;
              console.info('Caller break-in',{level:Math.round(level),frames:pending.length});
              interruptAssistant();
              if(ws&&ws.readyState===WebSocket.OPEN)for(const frame of pending)ws.send(frame);
            }
            return;
          }
          gateWasGated=false;gateBuffer.length=0;gateLoudFrames=0;
        }else if(agentTalking)return;
        if(level>420)lastVoiceAt=now;
        document.getElementById('wave').classList.toggle('idle',now-lastVoiceAt>180);
        // Slow uplink: drop frames instead of queueing stale speech. The caller
        // is told once, and told again when sending recovers.
        if(!MizanCallClient.shouldSendAudioFrame(ws.bufferedAmount)){
          droppedFrames++;
          if(now-slowNoticeAt>5000){
            slowNoticeAt=now;
            const st=document.getElementById('status');
            if(!st.classList.contains('error')){st.textContent=MizanCallClient.connectionNotice('slow').text;st.className='st voice-notice'}
          }
          return;
        }
        if(droppedFrames){
          droppedFrames=0;
          if(now-slowNoticeAt>5000){
            slowNoticeAt=now;
            const st=document.getElementById('status');
            if(!st.classList.contains('error')){st.textContent=MizanCallClient.connectionNotice('recovered').text;st.className='st voice-notice'}
          }
        }
        ws.send(e.data);
      };
    }
    function setCallState(state){
      document.getElementById('orbWrapper').dataset.callState=state;
      if(state==='active')document.getElementById('privacy-notice').open=false;
      const button=document.getElementById('callBtn');
      button.classList.toggle('active',state==='active');
      button.classList.toggle('connecting',state==='connecting');
      button.setAttribute('aria-busy',state==='connecting'?'true':'false');
      document.getElementById('callLabel').textContent=state==='active'?'إنهاء المكالمة':state==='connecting'?'إلغاء الاتصال':'ابدأ المكالمة';
    }
    async function toggleCall(){calling||connecting?endCall():startCall(false)}
    async function startCall(textOnly){
      if(!document.getElementById('voice-privacy-ack').checked){
        const status=document.getElementById('status');
        status.textContent='اقرأ تنبيه الخصوصية وأكد الموافقة قبل تشغيل الميكروفون.';
        status.className='st action-needed';
        document.getElementById('privacy-notice').open=true;
        document.getElementById('voice-privacy-ack').focus();
        return;
      }
      if(navigator.onLine===false){
        const offline=document.getElementById('status');
        offline.textContent=MizanCallClient.connectionNotice('offline').text;offline.className='st error';
        return;
      }
      const useText=textOnly===true;
      document.getElementById('call-phase').textContent='';
      document.getElementById('call-result').textContent='';
      document.getElementById('retryBtn').hidden=true;
      document.getElementById('continueTextBtn').hidden=true;
      document.getElementById('transcriptLog').replaceChildren();
      document.getElementById('transcriptPanel').hidden=true;
      document.getElementById('textTurnStatus').textContent='';
      const attempt=++callAttempt;
      const s=document.getElementById('status'),c=document.getElementById('callControls'),w=document.getElementById('wave');
      connecting=true;setCallState('connecting');s.textContent=useText?'جاري الاتصال بالمساعد (وضع الكتابة)…':'يرجى السماح باستخدام الميكروفون…';s.className='st connecting';
      try{
        let workletReady=Promise.resolve();
        if(!useText){
        if(!navigator.mediaDevices?.getUserMedia)throw Object.assign(new Error('المتصفح لا يدعم الوصول إلى الميكروفون أو أن الصفحة ليست عبر HTTPS'),{name:'NotSupportedError'});
        const acquiredStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:false,sampleRate:16000,channelCount:1}});
        if(attempt!==callAttempt){acquiredStream.getTracks().forEach(t=>t.stop());return}
        stream=acquiredStream;
        const micSettings=stream.getAudioTracks()[0]?.getSettings?.()||{};
        console.info('Microphone AEC settings:',{echoCancellation:micSettings.echoCancellation,noiseSuppression:micSettings.noiseSuppression,autoGainControl:micSettings.autoGainControl,sampleRate:micSettings.sampleRate});
        if(micSettings.echoCancellation===false)console.warn('Browser did not enable acoustic echo cancellation; full-duplex playback may leak into STT.');
        const AudioContextClass=window.AudioContext||window.webkitAudioContext;
        if(!AudioContextClass)throw Object.assign(new Error('المتصفح لا يدعم Web Audio API'),{name:'NotSupportedError'});
        const context=audioCtx=new AudioContextClass({sampleRate:16000});
        // STT, the gate timings and every frame-count constant assume 16 kHz. A
        // browser that silently ignores the requested rate would corrupt speech and
        // every timing by the same factor, so refuse with a clear message instead.
        if(Math.round(context.sampleRate)!==16000)throw Object.assign(new Error('المتصفح لا يدعم تسجيل الصوت بالمعدل المطلوب. جرّب متصفح آخر أو أكمل بالكتابة.'),{name:'NotSupportedError'});
        context.onstatechange=()=>{if(audioCtx===context&&calling&&context.state!=='running')context.resume().catch(()=>{})};
        if(!context.audioWorklet)throw Object.assign(new Error('المتصفح لا يدعم معالجة الصوت المطلوبة'),{name:'NotSupportedError'});
        const loadWorklet=async()=>{
          await context.resume();
          if(attempt!==callAttempt)return;
          const workletCode="const CHUNK_SAMPLES=1024;class PCMProcessor extends AudioWorkletProcessor{constructor(){super();this._buffer=new Int16Array(CHUNK_SAMPLES);this._offset=0;this.port.onmessage=e=>{if(e.data&&e.data.type===\x27flush\x27&&this._offset>0){const s=this._buffer.slice(0,this._offset);this.port.postMessage(s.buffer,[s.buffer]);this._offset=0}}}process(inputs){const input=inputs[0];if(input&&input[0]){const f=input[0];for(let i=0;i<f.length;i++){const r=f[i],s=Number.isFinite(r)?Math.max(-1,Math.min(1,r)):0;this._buffer[this._offset++]=s<0?s*0x8000:s*0x7FFF;if(this._offset>=CHUNK_SAMPLES){const o=this._buffer.slice(0,CHUNK_SAMPLES);this.port.postMessage(o.buffer,[o.buffer]);this._offset=0}}}return true}}registerProcessor(\x27pcm-processor\x27,PCMProcessor);";const wbUrl=URL.createObjectURL(new Blob([workletCode],{type:'application/javascript'}));try{await context.audioWorklet.addModule(wbUrl)}catch{if(attempt===callAttempt)await context.audioWorklet.addModule('/pcm-processor.js')}finally{URL.revokeObjectURL(wbUrl)}
        };
        workletReady=loadWorklet();
        }
        connectTimer=setTimeout(()=>{if(attempt===callAttempt)endCall('الاتصال أخد وقت أطول من المتوقع. حاول تاني.','server')},12000);
        const reserveCall=async()=>{
          const response=await fetch('/api/voice/token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({slug:TENANT_SLUG,privacy_ack:document.getElementById('voice-privacy-ack').checked,locale:document.documentElement.lang||'ar',source:CALL_SOURCE})});
          if(!response.ok){
            let detail='';
            try{const data=await response.json();detail=typeof data.error==='string'?data.error:''}catch{}
            throw new Error(response.status===429?'سعة المكالمات ممتلئة، حاول لاحقاً':detail==='Consent receipt could not be recorded'?'تعذر تسجيل إقرار الخصوصية. أعد المحاولة.':'تعذر السماح بالمكالمة');
          }
          const ticket=await response.json();
          if(ticket.consentReceiptId)document.getElementById('privacy-call-status').textContent='تم تسجيل إقرارك على تنبيه الخصوصية.';
          if(ticket.endToken){
            const closeTicket={slug:TENANT_SLUG,sessionId:ticket.sessionId,endToken:ticket.endToken};
            if(attempt!==callAttempt)notifyCallEnd(closeTicket);
            else endTicket=closeTicket;
          }
          return ticket;
        };
        s.textContent='جاري الاتصال بالمساعد...';
        const [ticket]=await Promise.all([reserveCall(),workletReady]);
        if(attempt!==callAttempt)return;
        if(!useText){audioSource=audioCtx.createMediaStreamSource(stream);connectMicrophone()}
        const socket=new WebSocket(WS_BASE+'/agents/mizan-voice-agent/'+TENANT_SLUG+'?session_id='+encodeURIComponent(ticket.sessionId)+'&call_token='+encodeURIComponent(ticket.token));
        ws=socket;
        socket.binaryType='arraybuffer';
        socket.onopen=()=>{
          if(attempt!==callAttempt){socket.close();return}
          clearTimeout(connectTimer);connectTimer=null;connecting=false;calling=true;setCallState('active');
          document.getElementById('open-contact').hidden=false;
          document.getElementById('textFallback').hidden=false;
          if(useText){document.getElementById('textFallback').open=true;document.getElementById('muteBtn').hidden=true}
          s.textContent=useText?'متصل — اكتب رسالتك':'متصل — تحدث الآن';s.className='st';c.classList.add('visible');audioDiagnostics.hidden=useText;
          startT=Date.now();timerInt=setInterval(()=>{const e=Math.floor((Date.now()-startT)/1000);document.getElementById('timer').textContent=String(Math.floor(e/60)).padStart(2,'0')+':'+String(e%60).padStart(2,'0')},1000);
          lastFrameAt=performance.now();
          if(useText)return;
          micWatchInt=setInterval(()=>{
            if(!stream||!calling||muted||humanPaused||privateContact.paused)return;
            if(replyStreaming||playbackBusy||localSpeech)return;
            if(performance.now()-lastFrameAt>2500){console.warn('Microphone stalled; restarting audio pipeline');ensureAudioRunning();lastFrameAt=performance.now()}
          },2000);
        };
        socket.onmessage=e=>{
          if(attempt!==callAttempt||!calling)return;
          if(e.data instanceof ArrayBuffer){
            const timing=firstAudioTiming;
            firstAudioTiming=null;
            if(!discardReplyAudio)play(e.data,timing);
            return;
          }
          try{
            const m=JSON.parse(e.data);
            const phase=document.getElementById('call-phase'), result=document.getElementById('call-result');
            if(privateContact.handle(m)){phase.textContent='';return;}
            // Text alternative to the spoken conversation: caller and agent
            // turns as they happen, in a bounded live log.
            if(m.type==='transcript'){appendTranscript(m.speaker,m.text);return;}
            if(m.type==='action_feedback'){
              if(m.status==='executing'){phase.textContent='ميزان بينفّذ الطلب';result.textContent='';}
              if(m.status==='recorded'){phase.textContent='';result.textContent='طلبك اتسجّل.';}
              if(m.status==='failed'){phase.textContent='';result.textContent='تعذّر تأكيد تنفيذ الطلب.';}
              return;
            }
            if(m.type==='error'||m.type==='handoff')phase.textContent='';
            if(m.type==='status'&&!humanPaused&&!privateContact.paused){
              if(['stt_connected','listening'].includes(m.status)&&!playbackBusy&&!muted)phase.textContent='ميزان بيسمع';
              if(m.status==='processing')phase.textContent='ميزان بيجهّز الرد';
              if(['audio_unavailable','audio_incomplete','stt_unavailable','stt_reconnecting'].includes(m.status))phase.textContent='';
            }
            if(m.type==='handoff'){
              humanPaused=m.status==='human_required';
              if(humanPaused){replyStreaming=false;if(m.target!=='123')stopPlayback();pauseMicrophone();s.className='st action-needed';s.textContent=m.target==='123'?'حالة طارئة: اتصل بالإسعاف 123 فورًا.':(TENANT_SLUG==='mizan-hq'?'المساعد متوقف. استخدم رابط اتصل بفريق ميزان أسفل الصفحة للتواصل المباشر.':'المساعد متوقف لطلب تدخل بشري.');}
              else {if(!privateContact.paused)resumeMicrophone();s.className='st';s.textContent='تم استئناف المساعد';}
              return;
            }
            if(m.type==='control'&&m.command==='barge_in'){return;} // Unconfirmed VAD can be the assistant's own echo.
            if(m.type==='status'&&m.status==='processing'&&!privateContact.paused&&!humanPaused){
              s.textContent='بنجهّز الرد…';s.className='st';
              w.classList.add('idle');
            }
            if(m.type==='error'){
              replyStreaming=false;finishPlayback();
              console.error('Voice agent error');
              s.textContent=m.message||'حدث خطأ في المساعد الصوتي';
              s.className='st error';
            }
            if(!privateContact.paused&&!humanPaused&&m.type==='status'&&m.status==='stt_reconnecting'){
              s.textContent='نعيد الاتصال بخدمة التعرف الصوتي...';s.className='st connecting';
            }
            if(!privateContact.paused&&!humanPaused&&m.type==='status'&&m.status==='stt_unavailable'){
              s.textContent='خدمة التعرف الصوتي غير متاحة حالياً. يمكنك متابعة المكالمة بالكتابة أو إنهائها والمحاولة لاحقاً.';s.className='st error';
              document.getElementById('textFallback').open=true;
            }
            if(!privateContact.paused&&!humanPaused&&m.type==='status'&&m.status==='stt_connected'){
              s.textContent='متصل — تحدث الآن';s.className='st';
            }
            if(!privateContact.paused&&!humanPaused&&!playbackBusy&&!s.classList.contains('error')&&!s.classList.contains('voice-notice')&&m.type==='status'&&m.status==='listening'){
              s.textContent='متصل — تحدث الآن';
              s.className='st';
            }
            if(m.type==='status'&&m.status==='speaking'){
              replyStreaming=true;document.getElementById('interruptBtn').hidden=false;
              discardReplyAudio=false;firstAudioTiming=null;
            }
            if(m.type==='status'&&m.status==='audio_first_chunk'&&Number.isFinite(m.turnToFirstAudioMs)){
              firstAudioTiming=m;
            }
            if(m.type==='status'&&['audio_sent','audio_incomplete','audio_unavailable','listening'].includes(m.status)&&replyStreaming){
              replyStreaming=false;finishPlayback();
            }
            if(!privateContact.paused&&!humanPaused&&m.type==='status'&&m.status==='audio_incomplete'){
              s.textContent='جزء من الرد الصوتي اتقطع. المكالمة لسه مفتوحة.';s.className='st voice-notice';
            }
            if(!privateContact.paused&&!humanPaused&&m.type==='status'&&m.status==='audio_unavailable'){
              const cueText=m.localCue&&String(m.localCue.text||'');
              // The phone's own voice is only for short lines. A whole answer read
              // through it sounds wrong, so anything longer is shown as text on
              // screen and never spoken aloud.
              s.textContent=cueText||'تعذّر تشغيل الرد الصوتي مؤقتًا. المكالمة لسه مفتوحة.';
              s.className='st voice-notice';
              document.getElementById('textFallback').open=true;
              if(!discardReplyAudio&&m.localCue&&cueText.length<=120)playLocalCue(m.localCue);
            }
          }catch(err){console.warn('Unrecognized voice message:',err)}
        };
        // A normal close (1000) is the server ending the call on purpose, so it
        // is reported as ended, not as a drop. Anything else (1006 network
        // loss, 1011 server fault) is a truthful interruption with a retry.
        socket.onclose=event=>{
          if(attempt!==callAttempt)return;
          if(event&&event.code===1000)endCall(undefined,'ended');
          else handleDisconnect(calling?'dropped':'server');
        };
        socket.onerror=()=>{if(attempt===callAttempt)handleDisconnect(calling?'dropped':'server')};
      }catch(err){
        console.error('Call initialization failed:',err);
        if(attempt!==callAttempt)return;
        const guidance=MizanCallClient.micErrorGuidance(err);
        if(guidance.known&&!useText){
          // The microphone failed, but the call can still run as text. Offer
          // that explicitly rather than ending with only an error.
          endCall(guidance.message,'mic');
          document.getElementById('continueTextBtn').hidden=false;
        }else{
          endCall((err&&err.message)||'تعذر تهيئة الصوت','server');
        }
      }
    }
    function endCall(errorText,reason){
      const wasCalling=calling||connecting;
      const result=document.getElementById('call-result');
      document.getElementById('call-phase').textContent='';
      if(!result.textContent){
        if(reason==='dropped')result.textContent='المكالمة انتهت قبل اكتمالها.';
        else if(reason==='offline')result.textContent='انقطعت الشبكة قبل نهاية المكالمة.';
        else if(reason==='server')result.textContent='تعذر بدء المكالمة.';
        else if(wasCalling)result.textContent='المكالمة انتهت.';
      }
      notifyCallEnd();humanPaused=false;replyStreaming=false;stopPlayback();
      callAttempt++;calling=false;connecting=false;
      clearTimeout(connectTimer);connectTimer=null;
      firstAudioTiming=null;discardReplyAudio=false;lastVoiceAt=-Infinity;
      privateContact.end();
      document.getElementById('open-contact').hidden=true;
      document.getElementById('textFallback').hidden=true;
      document.getElementById('continueTextBtn').hidden=true;
      const s=document.getElementById('status'),c=document.getElementById('callControls'),w=document.getElementById('wave');
      setCallState('idle');
      const retry=reason==='dropped'||reason==='server'||reason==='offline';
      document.getElementById('retryBtn').hidden=!retry;
      if(errorText){s.textContent=errorText;s.className='st error'}
      else if(retry){s.textContent=MizanCallClient.connectionNotice(reason).text;s.className='st error'}
      else {s.textContent='جاهز لبدء مكالمة جديدة';s.className='st idle'}
      c.classList.remove('visible');w.classList.add('idle');playbackTime=0;
      document.getElementById('timer').textContent='00:00';
      audioDiagnostics.hidden=true;
      document.getElementById('latencyMetric').textContent='اتكلّم واستنى أول رد صوتي عشان تظهر القياسات.';
      muted=false;
      const muteBtn=document.getElementById('muteBtn');
      muteBtn.hidden=false;muteBtn.classList.remove('muted');muteBtn.setAttribute('aria-pressed','false');
      document.getElementById('muteLabel').textContent='كتم';
      if(timerInt){clearInterval(timerInt);timerInt=null}
      if(micWatchInt){clearInterval(micWatchInt);micWatchInt=null}
      if(ws){const oldWs=ws;ws=null;if(oldWs.readyState===WebSocket.CONNECTING||oldWs.readyState===WebSocket.OPEN)oldWs.close()}
      if(audioNode){audioNode.disconnect();audioNode=null}
      if(audioSink){audioSink.disconnect();audioSink=null}
      if(audioSource){audioSource.disconnect();audioSource=null}
      if(stream){stream.getTracks().forEach(t=>t.stop());stream=null}
      if(audioCtx){const oldCtx=audioCtx;audioCtx=null;oldCtx.close().catch(()=>{})}
    }
    function toggleMute(){if(!stream)return;muted=!muted;if(muted&&document.getElementById('call-phase').textContent==='ميزان بيسمع')document.getElementById('call-phase').textContent='الميكروفون مكتوم';stream.getAudioTracks().forEach(track=>{track.enabled=!muted&&!privateContact.paused&&!humanPaused});if(muted)document.getElementById('wave').classList.add('idle');const b=document.getElementById('muteBtn');b.classList.toggle('muted',muted);b.setAttribute('aria-pressed',String(muted));document.getElementById('muteLabel').textContent=muted?'مكتوم':'كتم'}
    function finishPlayback(){
      if(replyStreaming||playbackSources.size||playbackPending)return;
      // Must be the same clock the microphone frame handler compares against.
      // performance.now() is milliseconds since the page loaded; Date.now() is
      // a wall-clock epoch about 1.7e12 ms larger, so a Date.now() value here
      // makes every later frame look like it arrived mid-playback and the
      // microphone silently stops sending for the rest of the page's life.
      playbackBusy=false;playbackResumeAt=performance.now()+150;
      if(playbackUnderruns){console.info('Playback underruns this reply:',playbackUnderruns);playbackUnderruns=0}
      document.getElementById('interruptBtn').hidden=true;
      if(document.getElementById('call-phase').textContent==='ميزان بيرد')document.getElementById('call-phase').textContent='';
      if(calling&&!humanPaused&&!privateContact.paused&&document.getElementById('status').textContent==='المساعد بيتكلم...')document.getElementById('status').textContent='متصل — تحدث الآن';
      ensureAudioRunning();
    }
    function interruptAssistant(){discardReplyAudio=true;replyStreaming=false;stopPlayback();if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'interrupt_audio'}));if(calling&&!humanPaused&&!privateContact.paused)document.getElementById('status').textContent=stream?'اتفضل، قولّي طلبك':'اتفضل، اكتب طلبك';}
    function stopPlayback(){
      playbackEpoch++;playbackPending=0;playbackUnderruns=0;
      if(localSpeech){localSpeech=null;clearTimeout(localSpeechTimer);window.speechSynthesis.cancel()}
      for(const source of playbackSources){try{source.stop()}catch(err){}}
      playbackSources.clear();
      playbackDecodeQueue=Promise.resolve();
      finishPlayback();
      playbackTime=audioCtx?audioCtx.currentTime:0;
    }
    function playLocalCue(cue){
      const synth=window.speechSynthesis;
      if(!calling||!synth||!window.SpeechSynthesisUtterance||localSpeech||!cue||!cue.text)return;
      // The device voice is the last resort when Google's voice is unavailable.
      // Prefer an on-device voice in the caller's language; accept a network
      // voice in the same language if that is all the phone has. A voice in the
      // wrong language would read Arabic as gibberish, so never fall back to it.
      const lang=String(cue.language||'ar').toLowerCase().split('-')[0];
      const voices=synth.getVoices()||[];
      const voice=voices.find(v=>v.localService&&String(v.lang||'').toLowerCase().split('-')[0]===lang)
        ||voices.find(v=>String(v.lang||'').toLowerCase().split('-')[0]===lang);
      if(!voice)return;
      const utterance=new SpeechSynthesisUtterance(cue.text);
      utterance.voice=voice;utterance.lang=voice.lang;
      const finish=()=>{
        if(localSpeech!==utterance)return;
        localSpeech=null;clearTimeout(localSpeechTimer);playbackPending--;finishPlayback();
        ensureAudioRunning();
      };
      utterance.onend=utterance.onerror=finish;
      localSpeech=utterance;playbackBusy=true;playbackPending++;
      document.getElementById('interruptBtn').hidden=false;
      // Hard cap, deliberately short: while this timer runs the microphone is not
      // being sent, so a device voice that never reports its end must not be able
      // to hold the call silent. Better to cut a long answer short than to look
      // like the agent stopped listening.
      localSpeechTimer=setTimeout(()=>{if(localSpeech===utterance){finish();synth.cancel()}},Math.min(20000,6000+String(cue.text).length*90));
      try{synth.speak(utterance)}catch{finish()}
    }
    function showAudioTiming(timing,receivedAt,startAt){
      const timestamp=audioCtx.getOutputTimestamp?.();
      const scheduledAt=timestamp?.performanceTime>0
        ? timestamp.performanceTime+(startAt-timestamp.contextTime)*1000
        : performance.now()+(startAt-audioCtx.currentTime+(audioCtx.baseLatency||0)+(audioCtx.outputLatency||0))*1000;
      const browserPlaybackMs=Math.max(0,Math.round(scheduledAt-receivedAt));
      const values=[
        [timing.turnToFirstAudioMs,'إرسال أول صوت'],
        [timing.llmMs,'توليد النص'],
        [timing.googleFirstAudioMs,timing.ttsMode==='buffered'?'اكتمال صوت Google':'أول صوت من Google'],
        [timing.googleAttemptMs,'محاولة بث Google'],
        [timing.ttsToFirstAudioMs,'طلب الصوت حتى استلامه'],
        [browserPlaybackMs,'تشغيل المتصفح (تقديري)']
      ];
      const metric=document.getElementById('latencyMetric');
      metric.textContent=values.filter(([ms])=>Number.isFinite(ms)&&ms>=0).map(([ms,label])=>label+' '+Math.round(ms)+' مللي ثانية').join(' · ');
      console.info('Voice latency',{...timing,browserPlaybackMs});
    }
    function play(blob,timing){
      if(!audioCtx)return;
      const receivedAt=performance.now();
      const epoch=playbackEpoch;
      document.getElementById('wave').classList.add('idle');
      playbackBusy=true;playbackPending++;document.getElementById('interruptBtn').hidden=false;
      // Serialize decode and scheduling so network packets never play out of order.
      playbackDecodeQueue=playbackDecodeQueue.catch(()=>{}).then(async()=>{
        try{
          if(epoch!==playbackEpoch||!calling||!audioCtx)return;
          if(audioCtx.state==='suspended')await audioCtx.resume();
          const buf=await audioCtx.decodeAudioData(blob);
          if(epoch!==playbackEpoch||!calling||!audioCtx)return;
          const source=audioCtx.createBufferSource();
          source.buffer=buf;
          source.connect(audioCtx.destination);
          const now=audioCtx.currentTime;
          // A gap means the next packet was scheduled after the previous one
          // already ended: audible stutter, worth counting.
          if(playbackTime>0&&now-playbackTime>0.05)playbackUnderruns++;
          const startAt=playbackTime>now?playbackTime:now+0.025;
          const rate=startAt-now>PLAYBACK_BACKLOG_S?PLAYBACK_MAX_RATE:1;
          if(rate!==1){source.playbackRate.value=rate;if('preservesPitch' in source)source.preservesPitch=true;}
          playbackSources.add(source);
          source.onended=()=>{playbackSources.delete(source);finishPlayback()};
          try{source.start(startAt)}catch(err){
            // A source that never started would never fire onended, leaving the
            // microphone gated for the rest of the call: drop it and continue.
            playbackSources.delete(source);try{source.disconnect()}catch{}
            console.warn('Audio packet dropped:',err);
          }
          if(timing)showAudioTiming(timing,receivedAt,startAt);
          playbackTime=startAt+buf.duration/rate;
          const s=document.getElementById('status');
          if(!humanPaused&&!privateContact.paused)document.getElementById('call-phase').textContent='ميزان بيرد';
          if(!humanPaused&&!s.classList.contains('error')){s.textContent=privateContact.paused?'الميكروفون متوقف أثناء النموذج':'المساعد بيتكلم...';s.className='st'}
        }catch(err){
          if(epoch!==playbackEpoch)return;
          console.error('Agent audio playback failed:',err);
          const s=document.getElementById('status');
          s.textContent='تعذر تشغيل الصوت. راجع إعدادات الصوت أو أعد المحاولة.';
          s.className='st error';
        }finally{if(epoch===playbackEpoch){playbackPending--;finishPlayback()}}
      });
    }
  </script>
  <script>if("serviceWorker" in navigator){addEventListener("load",function(){navigator.serviceWorker.register("/sw.js").catch(function(){})})}</script>
</body></html>`;

  const headers: Record<string,string>={"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store",...securityHeaders};
  if(embedded){
    delete headers["X-Frame-Options"];
    const origins=[new URL(request.url).origin];
    if(tenant.domain){try{const origin=new URL("https://"+tenant.domain);if(origin.hostname===tenant.domain)origins.push(origin.origin);}catch{}}
    headers["Content-Security-Policy"]="base-uri 'self'; object-src 'none'; form-action 'self'; frame-ancestors "+origins.join(" ");
  }
  return new Response(html,{headers});
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...securityHeaders, ...corsHeaders, ...extra },
  });
}

function shadeColor(hex: string, percent: number): string {
  const num = parseInt(hex.replace("#", ""), 16);
  const amt = Math.round(2.55 * percent);
  const r = Math.max(0, Math.min(255, (num >> 16) + amt));
  const g = Math.max(0, Math.min(255, ((num >> 8) & 0xff) + amt));
  const b = Math.max(0, Math.min(255, (num & 0xff) + amt));
  return "#" + ((r << 16) | (g << 8) | b).toString(16).padStart(6, "0");
}

function hexToRgba(hex: string, alpha: number): string {
  const num = parseInt(hex.replace("#", ""), 16);
  return `rgba(${(num >> 16) & 0xff}, ${(num >> 8) & 0xff}, ${num & 0xff}, ${alpha})`;
}
