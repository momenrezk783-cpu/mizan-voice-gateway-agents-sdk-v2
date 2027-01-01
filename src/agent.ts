import { TtsOutputCapture } from './lib/glassbox-tts';
import {describeEnvironment, limitedEnvironment, loadVoiceEnvironment, voiceTools} from "./agent-env";
import { settleCallContact } from "./lib/private-contact";
// ============================================================================
// Mizan Voice Agent — explicit WebSocket, Deepgram STT, Conversation Manager,
//                     Workers AI LLM, and ElevenLabs TTS
// ============================================================================

import { Agent, routeAgentRequest, type Connection } from "agents";
import * as ai from "ai";
import { wrapAISDK } from "agents/observability/ai";
import {calendarBooking,captureKnowledgeGap} from "./lib/operations";
import { VoiceTrace, generationUsage, type TracingEnv } from "./lib/tracing";
import { DEFAULT_GOOGLE_TTS_MODEL, FALLBACK_GOOGLE_TTS_MODEL, GOOGLE_CHIRP_TTS_MODEL, GRADIUM_DEFAULT_MODEL, elevenLabsTtsKey, gradiumVoiceId, isLibraryOnly, resolveProviderOrder, streamElevenLabsSpeech, streamGradiumSpeech, streamGoogleSpeech, synthesizeSpeech, type TtsProviderId } from "./lib/tts/index";
import { libraryClipForSpeech } from "./lib/clips/index";
import { createLlmModel, resolveLlmProvider } from "./lib/llm-model";
import {
  resolveTenant,
  getGlobalVoiceConfig,
  getTenantVoiceConfig,
  getTenantKnowledge,
  getHQElevenLabsConfig,
  type HQElevenLabsConfig
} from "./lib/tenant";
import {
  detectNonEgyptian,
  extractCallerTitleAndName,
  guardUnconfirmedActionClaim,
  guardUnconfirmedBookingClaim,
  requestedVoiceLanguage,
  type ConversationState,
  type PersonTitleContext
} from "./lib/conversation-manager/guard";
import {
  DEFAULT_INTENTS,
  executeTool,
  getAwaitingConfirmSlots,
  getMissingRequiredSlots,
  observeCoreTurn,
  coreToolInput,
  newSession,
  snapshotSession,
  autoAdvance,
  type CallContext,
  type CallMetrics,
  type IntentSpec,
  type Session,
  type ToolDeps
} from "./lib/conversation-manager/manager";
import {
  buildClock,
  buildCoreVoicePrompt
} from "./lib/conversation-manager/prompt";
import { evaluateCall, type ConversationEvaluation } from "./lib/conversation-manager/evaluator";
import { readReviewedGuidance, stageLearningObservation, type LearningObservationMessage } from "./lib/learning-observation";
import { resolveLearningPolicy } from "./lib/learning-policy";
import { SMART_TURN_MODEL, SmartTurnDetector, smartTurnMode } from "./lib/smart-turn";
import {
  executeTenantBusinessAction,
  lookupCaller,
  persistCallEvaluationAndLearnings,
  updateCallSessionOutcome,
  type CallOutcome
} from "./lib/conversation-manager/db";
import { MAX_CALL_SECONDS, releaseVoiceCall } from "./lib/voice-access";
import { recordHandoffEvent, type HandoffStage } from "./lib/telephony/handoff";
import { enqueueCallJob } from "./lib/background-outbox";
import { MIZAN_PROFILE, buildMizanHqFacts, resolveMizanContact, type MizanContactEnv } from "./lib/mizan-profile";
import {validatePrivateContact,saveCallContact,maskContactText,type PrivateContact} from "./lib/private-contact";
import { redactPII } from "./lib/crypto";
import { Observability, countPiiRedactions, type PiiRedactionInput } from "./lib/observability";
import {
  DeepgramStreamingSession,
  computePcm16Rms,
  normalizeToLinear16Pcm,
  type DeepgramStreamConfig
} from "./lib/deepgram-stt";
import { FinalTranscriptQueue } from "./lib/final-transcript-queue";

export interface Env extends TracingEnv, MizanContactEnv {
  INTEGRATION_ALLOWED_HOSTS?:string;
  ASSETS?: Fetcher;
  DB: D1Database;
  TENANT_CONFIG: KVNamespace;
  AUDIO_BUCKET?: R2Bucket;
  AI: Ai;
  VOICE_METRICS?: AnalyticsEngineDataset;
  BACKGROUND_QUEUE: Queue<BackgroundMessage>;
  SESSION_SECRET: string;
  CONTACT_ENC_KEY: string;
  ADMIN_PASSKEY_HASH: string;
  PRIMARY_LLM: string;
  FALLBACK_LLM: string;
  VOICE_LLM_PROVIDER?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_BASE_URL?: string;
  DEEPGRAM_API_KEY?: string;
  DEEPGRAM_MODEL?: string;
  DEEPGRAM_LANGUAGE?: string;
  ELEVENLABS_TTS_ENABLED?: string;
  ELEVENLABS_TTS_KEY?: string;
  ELEVENLABS_API_KEY?: string;
  ELEVENLABS_MODEL?: string;
  GOOGLE_TTS_API_KEY?: string;
  GRADIUM_API_KEY?: string;
  GRADIUM_VOICE_ID?: string;
  GRADIUM_MODEL?: string;
  GRADIUM_OUTPUT_FORMAT?: string;
  GOOGLE_TTS_VOICE?: string;
  GOOGLE_TTS_STREAM_MODEL?: string;
  GOOGLE_CHIRP_URL?: string;
  MIZAN_CHIRP_TOKEN?: string;
  TTS_PROVIDER?: string;
  TTS_FALLBACK_PROVIDER?: string;
  TTS_STREAM_ONLY?: string;
  VOICE_STREAM_FIRST_SENTENCE?: string;
  LEARNING_OBSERVATION_TENANT?: string;
  LEARNING_APPLICATION_TENANT?: string;
  SMART_TURN_TENANT?: string;
  SMART_TURN_MODE?: string;
  MIZAN_VOICE_ID?: string;
  ENVIRONMENT: string;
}

// Cloudflare Agent Tracing instruments model/tool spans without recording payloads by default.
const tracedAI = wrapAISDK(ai, {
  storeMessages: false,
  storeTools: false
});

export type BackgroundMessage = CallBackgroundMessage | LearningObservationMessage |
  import('./lib/customer-messaging/messages').CustomerMessageJob | { type: 'company_task'; tenantSlug: string; taskId: string };

interface CallBackgroundMessage {
  type: "record_turn" | "end_session" | "record_usage";
  eventId?: string;
  occurredAt?: number;
  tenantSlug: string;
  sessionId: string;
  speaker?: string;
  transcript?: string;
  latencyMs?: number;
  firstAudioMs?: number;
  outcome?: CallOutcome;
  turnIndex?: number;
}

type ChatMessage = { role: "user" | "assistant"; content: string };
type VoicePlayback = {
  turnToFirstAudioMs?: number;
  controller: AbortController;
  bytes: number;
  chunks: number;
  provider?: TtsProviderId;
  rateLimitedPreviewModel?: string;
  durationMs?: number;
};
type VoicePlaybackResult = "complete" | "partial" | "unavailable" | "interrupted";

const MAX_TOOL_ROUNDS = 3;
const PRIMARY_LLM_TIMEOUT_MS = 5_000;
const FALLBACK_LLM_TIMEOUT_MS = 4_000;
const TURN_GENERATION_BUDGET_MS = 11_000;
const DEEPSEEK_VOICE_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const GOOGLE_FIRST_AUDIO_TIMEOUT_MS = 4_000;
const PRIMARY_STREAM_TIMEOUT_MS = 2_000;
const GOOGLE_RATE_LIMIT_COOLDOWN_MS = 30_000;
const ELEVENLABS_FIRST_AUDIO_TIMEOUT_MS = 4_000;
const GRADIUM_FIRST_AUDIO_TIMEOUT_MS = 4_000;
const GRADIUM_COMPLETION_TIMEOUT_MS = 30_000;
const GRADIUM_IDLE_TIMEOUT_MS = 10_000;
const STREAM_RECOVERY_BUDGET_MS = 12_000;
const TOOL_EXECUTION_TIMEOUT_MS = 10_000;
const BUFFERED_TTS_TIMEOUT_MS = 5_500;
const ENGLISH_NAME_WORD = "(?!(?:and|from|but|can|could|please|what|how|may|i|we)\\b)[\\p{Script=Latin}][\\p{Script=Latin}'’-]*";
const ENGLISH_SELF_INTRODUCTION = new RegExp(`\\bmy name(?: is|['’]s) (${ENGLISH_NAME_WORD}(?: +${ENGLISH_NAME_WORD}){0,2})`, "iu");

async function generateBeforeDeadline<T>(
  deadline: number, generate: (signal: AbortSignal) => Promise<T>, continuationDeadline?: () => number
): Promise<T> {
  const remaining = deadline - Date.now();
  const timeoutError = new DOMException("Voice generation deadline reached", "TimeoutError");
  if (remaining <= 0) throw timeoutError;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      const expire = () => {
        const continuationMs = (continuationDeadline?.() ?? 0) - Date.now();
        if (continuationMs > 0) {
          timer = setTimeout(expire, continuationMs);
          return;
        }
        reject(timeoutError);
        controller.abort(timeoutError);
      };
      timer = setTimeout(expire, remaining);
    });
    // Some inference transports only notice cancellation after their response arrives.
    return await Promise.race([generate(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// A tool that never returns must not leave the caller in silence: the turn
// still gets an outcome, and the model can apologise or retry. Any side effect
// the tool already committed stays guarded by its idempotency keys.
async function executeToolWithinDeadline<T>(work: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), TOOL_EXECUTION_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Wait for a natural sentence boundary and the first word of a continuation.
// Contact details, markup, and action claims go through whole-reply handling.
function firstInformationalSentence(text: string): string | undefined {
  const sentence = text.trimStart().match(/^[^.!؟?\n]*[.!؟?](?=\s+\S)/u)?.[0];
  if (!sentence || !/^[\p{L}\p{M} ،,]{16,180}[.!]$/u.test(sentence)) return;
  if (guardUnconfirmedActionClaim(sentence, { actionConfirmed: false, hasValidPhone: false }).blockedClaim ||
    guardUnconfirmedBookingClaim(sentence, false) !== sentence) return;
  return sentence;
}

export class MizanVoiceAgent extends Agent<Env> {
  // Current Agents SDK uses a keepAlive ref for live in-memory work; the old
  // `hibernate: false` option is no longer part of AgentStaticOptions.
  static options = { sendIdentityOnConnect: false };
  private releaseCallKeepAlive: (() => void) | null = null;

  private tenantSlug: string | null = null;
  private sessionId: string | null = null;
  private tenantName = "ميزان";
  private tenantIndustry = "general";
  private knowledgeContext = "";
  private voiceEnvironment = limitedEnvironment();
  private businessHours: string | null = null;
  private escalationPhone: string | null = null;
  private callDeadline = 0;
  private callTimer: ReturnType<typeof setTimeout> | null = null;
  private privateContact: PrivateContact | null = null;
  private spokenNames: string[] = [];
  private contactPaused = false;
  private contactPending: {id:string;expires:number;intent:string;phase:"editing"|"saving"|"saved"|"resuming";cancelled?:boolean} | null = null;
  private lastResumedContactId: string | null = null;
  private deferredContact: {intent: string; slots: Session["slots"]} | null = null;
  private contactDeclined = false;
  private cellularGateway = false;
  private cellularReady = false;
  private turnCount = 0;
  // Single monotonic sequence shared by caller and agent turns. Caller and
  // agent turns of one exchange must never share an index (that collision is
  // what fragmented the dashboard transcript).
  private turnSequence = 0;
  private callStartTime = 0;
  private initialized = false;
  private aiPaused=false;
  private hadHumanHandoff=false;
  private operationsRevision=0;
  private operationsEpoch=0;
  private handoffHoldRevision:number|null=null;
  private operationsTimer:ReturnType<typeof setInterval>|null=null;
  private sessionClosed = false;
  private metricsObs: Observability | undefined = undefined;
  private activeConnection: Connection | null = null;
  private deepgramSession: DeepgramStreamingSession | null = null;
  private smartTurn: SmartTurnDetector | null = null;
  // Bounded whole-session restarts after Deepgram exhausts its own reconnects.
  private sttRestarts = 0;
  private clientAudioFormat: "linear16" | "float32" = "linear16";
  private conversation: ChatMessage[] = [];
  private readonly playedVoiceClips = new Set<string>();
  private processingTurn = false;
  // Final caller speech heard while the previous turn is still being answered.
  private readonly pendingFinals = new FinalTranscriptQueue();
  private drainingFinals = false;
  private speechAbort: AbortController | null = null;
  private googleRetryAt = 0;
  private lastProcessedTranscript = "";
  private lastProcessedAt = 0;
  private responseLanguage: "ar" | "en" = "ar";
  private elevenLabsConfig: HQElevenLabsConfig | null = null;
  private personTitleContext: PersonTitleContext = { role: "caller" };
  private deepgramConfigOverride?: DeepgramStreamConfig;

  // Guarded Conversation Manager state
  private cmSession: Session = newSession();
  private callContext: CallContext | null = null;
  // Legacy MVP 'doctor' slot filtered out of intents (de-verticalization). The filter
  // stays defensively in case DEFAULT_INTENTS ever reintroduces the slot.
  private intents: IntentSpec[] = DEFAULT_INTENTS.map(intent => ({...intent,slots:intent.slots.filter(slot => slot.name !== 'doctor')}));
  private metrics: CallMetrics = {
    honorificHits: 0,
    msaHits: 0,
    llmErrors: 0,
    llmConsecutive: 0,
    slotRejections: 0,
    bargeIns: 0
  };

  async onStart() {
    this.callStartTime = Date.now();
    this.sessionClosed = false;
    this.playedVoiceClips.clear();
    this.pendingFinals.clear();
    this.drainingFinals = false;
    this.sttRestarts = 0;
    const parts = this.name.split(":");
    this.tenantSlug = parts[0] || null;
    this.sessionId = parts[1] || crypto.randomUUID();

    if (!this.tenantSlug) {
      console.error("Agent started without tenant slug");
      return;
    }

    const tenant = await resolveTenant(this.tenantSlug, this.env);
    if (!tenant) {
      console.error("Tenant not found: " + this.tenantSlug);
      return;
    }

    this.tenantName = this.tenantSlug === "mizan-hq" ? MIZAN_PROFILE.status : tenant.name || this.tenantSlug;
    this.tenantIndustry = this.tenantSlug === "mizan-hq" ? "general" : (tenant.industry || "general");
    // Same legacy 'doctor' slot filter (see note on field initializer above).
    this.intents=structuredClone(DEFAULT_INTENTS).map(intent => ({...intent,slots:intent.slots.filter(slot => slot.name !== 'doctor')}));
    this.voiceEnvironment = await loadVoiceEnvironment(this.env.DB,this.tenantSlug);
    this.reviewedGuidance = await readReviewedGuidance(this.env, this.tenantSlug, await resolveLearningPolicy(this.env, this.tenantSlug));
    if(this.voiceEnvironment.calendar==='calcom')for(const intent of this.intents)if(intent.action==='book_appointment'){
      const email=intent.slots.find(slot=>slot.name==='email');if(email){email.required=true;email.label='attendee email (private form)';}
    }

    const globalConfig = await getGlobalVoiceConfig(this.env);
    this.elevenLabsConfig = this.tenantSlug === "mizan-hq"
      ? await getHQElevenLabsConfig(this.env)
      : {
          voice_id: globalConfig.voice_id,
          model_id: "eleven_v4_turbo",
          stability: 0.5,
          similarity_boost: 0.75,
          speed: 1.0
        };
    if (this.tenantSlug === "mizan-hq" && !this.elevenLabsConfig) {
      console.error("HQ ElevenLabs config is missing; public-page voice settings are intentionally ignored");
    }


    const voiceConfig = await getTenantVoiceConfig(this.tenantSlug, this.env);
    this.escalationPhone = voiceConfig?.escalation_phone ?? null;
    if (this.tenantSlug !== "mizan-hq" && this.elevenLabsConfig && voiceConfig?.voice_id && /^[A-Za-z0-9_-]{8,128}$/u.test(voiceConfig.voice_id)) {
      this.elevenLabsConfig.voice_id = voiceConfig.voice_id;
    }

    const knowledge = await getTenantKnowledge(this.tenantSlug, this.env);
    this.businessHours = knowledge.schedules ?? knowledge.hours ?? null;
    this.knowledgeContext = this.tenantSlug === "mizan-hq" ? buildMizanHqFacts(this.env) : Object.entries(knowledge)
      .map(([category, value]) => "[" + category + "]: " + value)
      .join("\n");
    if(this.tenantSlug === "mizan-hq") this.businessHours=null;

    this.cmSession = newSession();
    this.callContext = {
      callId: this.sessionId,
      tenantId: this.tenantSlug,
      direction: "inbound",
      callerPhone: null,
      callerType: "unknown",
      caller: {
        firstName: null,
        title: null,
        gender: "unknown",
        lastSummary: null,
        lastCallAt: null,
        email: null
      },
      business: {
        name: this.tenantName,
        agentName: "ميزان",
        agentGender: "male",
        hours: this.businessHours,
        knowledge: this.knowledgeContext || null,
        handoffNumber: this.escalationPhone,
        industry: this.tenantIndustry
      },
      clock: buildClock("Africa/Cairo")
    };

    await this.env.DB.prepare(
      "INSERT OR IGNORE INTO call_sessions (id, tenant_slug, direction, call_status, started_at) VALUES (?, ?, 'inbound', 'active', unixepoch())"
    ).bind(this.sessionId, this.tenantSlug).run();

    this.initialized = true;
    this.metricsObs = new Observability({ DB: this.env.DB });
    console.log("Voice session initialized", {
      tenantSlug: this.tenantSlug,
      sessionId: this.sessionId,
      state: this.cmSession.state
    });
  }

  async onConnect(connection: Connection) {
    if (!this.initialized) {
      connection.send(JSON.stringify({ type: "error", message: "تعذر تهيئة المساعد الصوتي." }));
      connection.close(1011, "Agent initialization failed");
      return;
    }

    const deepgramKey = (this.env.DEEPGRAM_API_KEY || "").trim();
    if (!deepgramKey) {
      console.error("DEEPGRAM_API_KEY secret is not configured on mizan-voice-gateway");
      connection.send(
        JSON.stringify({
          type: "error",
          message: "مفتاح خدمة التعرف الصوتي (DEEPGRAM_API_KEY) غير مُعد في الخادم."
        })
      );
      connection.close(1011, "Missing DEEPGRAM_API_KEY secret");
      return;
    }

    if (this.activeConnection || this.sessionClosed) {
      connection.close(1008,"Call already connected or ended");
      return;
    }
    const admission = await this.env.DB.prepare(`SELECT expires_at, ip_key FROM voice_admissions
      WHERE session_id = ? AND tenant_slug = ? AND state = 'connected'`).bind(this.sessionId,this.tenantSlug).first<{expires_at:number;ip_key?:string}>();
    if (!admission || admission.expires_at * 1000 <= Date.now()) {
      connection.close(1008,"Call reservation expired");
      return;
    }
    this.cellularGateway = admission.ip_key?.startsWith("device:") === true;
    if (this.cellularGateway) this.contactDeclined = true;
    this.callDeadline = admission.expires_at * 1000;
    this.callTimer = setTimeout(() => {
      connection.close(1000,"Maximum call duration reached");
      void this.onClose(connection,1000,"Maximum call duration reached",true);
    }, Math.min(MAX_CALL_SECONDS * 1000,this.callDeadline - Date.now()));

    // Close any pre-existing STT session to guarantee a single active Deepgram session per call
    this.stopStt();

    this.sessionClosed = false;
    this.activeConnection = connection;
    this.releaseCallKeepAlive?.();
    this.releaseCallKeepAlive = await this.keepAlive();

    // Emit concurrency sample for observability.
    if (this.metricsObs && this.tenantSlug) {
      this.ctx.waitUntil((async () => {
        try {
          const row = await this.env.DB.prepare(
            `SELECT COUNT(*) AS active FROM voice_admissions
             WHERE tenant_slug = ? AND expires_at > ? AND state IN ('reserved','connected')`
          ).bind(this.tenantSlug, Math.floor(Date.now()/1000)).first<{active:number}>();
          const limit = Number((await this.env.DB.prepare(
            `SELECT json_extract(limits_json,'$.concurrent_calls') AS cc FROM tenant_entitlements
             WHERE tenant_slug = ? AND product = 'voice' ORDER BY revision DESC LIMIT 1`
          ).bind(this.tenantSlug).first<{cc:number|null}>())?.cc) ?? 1;
          const concurrent = Number(row?.active ?? 0);
          const limitCalls = limit > 0 ? limit : 1;
          await this.metricsObs!.concurrency({
            tenantSlug: this.tenantSlug!,
            concurrentCalls: concurrent,
            limitCalls,
            saturated: concurrent >= limitCalls,
          });
        } catch { /* observability is best-effort */ }
      })());
    }

    await this.syncOperations(connection);
    if(this.sessionClosed)return;
    if(!this.aiPaused)this.startStt(connection);
    this.operationsTimer=setInterval(()=>{void this.syncOperations(connection).catch(()=>{
      this.aiPaused=true;this.stopStt();
      connection.send(JSON.stringify({type:'handoff',status:'human_required',auto_dial:false}));
    });},2000);
    if (!this.cellularGateway) this.sendReady(connection);
  }

  private sendReady(connection: Connection) {
    connection.send(
      JSON.stringify({
        type: "status",
        status: "ready",
        sampleRate: 16000,
        encoding: "linear16",
        format: "mp3",
        conversationState: this.cmSession.state
      })
    );
  }

  private startStt(connection: Connection) {
    this.stopStt();
    const config: DeepgramStreamConfig = {
      model: this.env.DEEPGRAM_MODEL || "nova-3",
      encoding: "linear16",
      sampleRate: 16000,
      channels: 1,
      // Silence Deepgram waits for before it calls the caller's turn finished.
      // Every millisecond here is paid on every single turn, so this is the
      // cheapest latency knob in the pipeline. 200 ms is a normal value and
      // still tolerates the short breath pauses of Egyptian Arabic; below that
      // the recogniser starts closing turns mid-thought. If callers report the
      // agent answering half a question, this is the first number to put back.
      endpointingMs: 200,
      utteranceEndMs: 1000,
      language: this.env.DEEPGRAM_LANGUAGE?.trim() || "ar",
      ...this.deepgramConfigOverride
    };
    const mode = smartTurnMode(this.env, this.tenantSlug ?? "");
    const detector: SmartTurnDetector | null = mode && config.encoding === "linear16" && config.sampleRate === 16000 && config.channels === 1
      ? new SmartTurnDetector(
        mode,
        audio => this.env.AI.run(SMART_TURN_MODEL, {audio}),
        () => this.canDetectTurn(session) && session.finalizeUtterance(),
        result => console.info("smart_turn", {mode, ...result})
      )
      : null;
    const session: DeepgramStreamingSession = new DeepgramStreamingSession(
      (this.env.DEEPGRAM_API_KEY || "").trim(),
      {
        onInterimTranscript: (interimText) => {
          if (this.sessionClosed || this.contactPaused || this.aiPaused || this.processingTurn || this.deepgramSession !== session) return;
          // Interim transcripts are never forwarded to the LLM conversation engine.
          // Send lightweight status indicator only.
          if (interimText) {
            try {
              connection.send(JSON.stringify({ type: "status", status: "transcribing" }));
            } catch {
              // Ignore if socket closed
            }
          }
        },
        onSpeechStarted: () => {
          if(this.sessionClosed || this.contactPaused || this.aiPaused || this.deepgramSession !== session)return;
          // Raw VAD may be loudspeaker echo. Interruption requires the caller's explicit browser control; never cut TTS on SpeechStarted alone.
        },
        onFinalTranscript: async (finalText, _confidence, detectedLanguage) => {
          detector?.reset();
          if (this.deepgramSession === session && !this.contactPaused && !this.aiPaused) await this.handleFinalTranscript(connection, finalText, detectedLanguage);
        },
        onAudioSent: detector ? (pcm, rms) => {
          if (!this.canDetectTurn(session)) return;
          const prediction = detector.accept(pcm, rms);
          if (prediction) this.ctx.waitUntil(prediction);
        } : undefined,
        onError: (error) => {
          console.error("Deepgram STT stream error");
        },
        onStatus: (status) => {
          if (status !== "connected") detector?.reset();
          if (this.sessionClosed || this.deepgramSession !== session) return;
          if (this.cellularGateway && !this.cellularReady) {
            if (status === "connected") {
              this.cellularReady = true;
              this.sendReady(connection);
            } else if (status === "unavailable") {
              connection.send(JSON.stringify({ type: "error", code: "stt_unavailable" }));
              connection.close(1011, "Speech recognition unavailable");
            }
          }
          if (status === "connected" && this.contactPending?.phase === "resuming") {
            const id=this.contactPending.id; this.contactPending=null; this.contactPaused=false;
            this.lastResumedContactId=id;
            connection.send(JSON.stringify({type:"contact_resumed",requestId:id}));
            return;
          }
          if (status === "unavailable" && this.contactPending?.phase === "resuming") { this.stopStt(); return; }
          try { connection.send(JSON.stringify({ type: "status", status: `stt_${status}` })); }
          catch { /* caller disconnected */ }
          // A browser call must never stay apparently live while its
          // recognizer is dead: restart the whole STT session once or twice,
          // then end the call explicitly instead of leaving it silent.
          if (status === "unavailable" && !this.cellularGateway && !this.aiPaused && !this.contactPaused) {
            if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
              tenantSlug: this.tenantSlug!, provider: 'deepgram', operation: 'stt',
              success: false, latencyMs: null, errorCode: 'stt_unavailable' }));
            if (this.sttRestarts < 2) {
              this.sttRestarts++;
              console.warn("stt_unavailable_restarting", {sessionId: this.sessionId, restart: this.sttRestarts});
              setTimeout(() => {
                if (!this.sessionClosed && !this.aiPaused && !this.contactPaused && this.deepgramSession === session) {
                  this.startStt(connection);
                }
              }, 250);
            } else {
              console.error("stt_unavailable_terminating_call", {sessionId: this.sessionId});
              try {
                connection.send(JSON.stringify({ type: "error", code: "stt_unavailable",
                  message: "تعذّر استقبال صوتك. المكالمة هتنتهي، ويمكنك الاتصال مرة تانية." }));
              } catch { /* caller disconnected */ }
              void this.onClose(connection, 1011, "stt_unavailable", false);
              connection.close(1011, "Speech recognition unavailable");
            }
          }
        }
      },
      config
    );

    this.deepgramSession = session;
    this.smartTurn = detector;
    this.ctx.waitUntil(session.connect().then(() => {
      if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
        tenantSlug: this.tenantSlug!, provider: 'deepgram', operation: 'stt',
        success: true, latencyMs: null, errorCode: null }));
    }).catch(() => {
      if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
        tenantSlug: this.tenantSlug!, provider: 'deepgram', operation: 'stt',
        success: false, latencyMs: null, errorCode: 'stt_connect_failed' }));
    }));
  }

  private stopStt(): void {
    this.smartTurn?.reset();
    this.smartTurn = null;
    this.deepgramSession?.close();
    this.deepgramSession = null;
  }

  private canDetectTurn(session: DeepgramStreamingSession): boolean {
    return this.deepgramSession === session && !this.sessionClosed && !this.contactPaused &&
      !this.aiPaused && !this.processingTurn;
  }

  private protect(text:string):string {
    // These are approved public business contacts, not caller-provided secrets.
    const contact = resolveMizanContact(this.env);
    const publicContacts = this.tenantSlug === "mizan-hq"
      ? [contact.email, contact.phone, contact.phoneDisplay].filter(Boolean)
      : [];
    let safe=text;
    publicContacts.forEach((value,index)=>{safe=safe.split(value).join(`PUBLICCONTACTTOKEN${index}END`)});
    safe=maskContactText(safe,this.privateContact ?? {},this.spokenNames);
    publicContacts.forEach((value,index)=>{safe=safe.split(`PUBLICCONTACTTOKEN${index}END`).join(value)});
    return safe;
  }

  private noteSpokenName(text:string) {
    const englishName = ENGLISH_SELF_INTRODUCTION.exec(text)?.[1];
    const name=englishName || extractCallerTitleAndName(text,{},false).name;
    if(name && !this.spokenNames.includes(name)) {this.spokenNames.push(name);if(this.spokenNames.length>32)this.spokenNames.shift();}
  }

  private requestContact(connection:Connection, purpose:string = this.cmSession.intent ?? "inquiry") {
    if(this.contactPending || this.sessionClosed) return;
    const spec=this.intents.find(i=>i.id===purpose);
    // The form is only for actionable intents, or an explicit model-invoked
    // general request (purpose recorded on the pending form). Never open it
    // when the caller already declined or already supplied private contact.
    if(!spec?.action && purpose!=="general") return;
    if(this.cmSession.actionResult?.ok) return;
    this.contactPending={id:crypto.randomUUID(),expires:Date.now()+300000,intent:purpose,phase:"editing"};
    this.contactDeclined=false;
    this.contactPaused=true;
    this.speechAbort?.abort();
    this.stopStt();
    connection.send(JSON.stringify({type:"contact_required",requestId:this.contactPending.id,fields:["name","phone",...(spec?.slots.some(s=>s.name==="email")?["email"]:[])],requiredFields:spec?.slots.filter(s=>s.required).map(s=>s.name) ?? ["name","phone"]}));
  }

  /**
   * Model-invoked capability: open the existing secure on-screen form when the
   * caller's actual request needs private contact details. Returns receipt
   * semantics only — the form is "opened" once the client confirms it; the
   * runtime never claims the caller submitted anything. Cellular calls have
   * no form and must not request contact details by microphone (privacy).
   */
  private openContactFormForModel(connection:Connection|null):{ok:boolean;detail:string} {
    if(this.cellularGateway) return {ok:false,detail:"No on-screen form is available on this channel; do not request private details by voice."};
    if(this.sessionClosed) return {ok:false,detail:"The call has ended."};
    if(this.privateContact) return {ok:true,detail:"Private contact details are already saved for this call."};
    if(this.contactDeclined) return {ok:false,detail:"The caller declined contact collection. Respect that and continue the conversation."};
    if(this.contactPaused || this.contactPending) return {ok:true,detail:"The private form is already open."};
    if(!connection) return {ok:false,detail:"No active display channel."};
    const purpose = this.cmSession.intent && this.intents.some(i=>i.id===this.cmSession.intent && i.action)
      ? this.cmSession.intent : "general";
    this.requestContact(connection, purpose);
    return this.contactPending
      ? {ok:true,detail:"Private form opened. The caller's microphone is paused; do not claim submission until contact_saved."}
      : {ok:false,detail:"The form could not be opened."};
  }

  private async handleContactControl(connection:Connection,control:Record<string,unknown>) {
    if(control.type==="contact_request") {
      const deferred = this.deferredContact;
      if (!this.contactPending && deferred &&
          !this.intents.some(intent => intent.id === this.cmSession.intent && intent.action)) {
        await executeTool(this.createToolDeps(), this.cmSession, "update_slots", {intent:deferred.intent});
        if (this.cmSession.intent === deferred.intent) {
          Object.assign(this.cmSession.slots, deferred.slots);
          autoAdvance(this.cmSession, this.intents);
        }
      }
      this.requestContact(connection);
      return;
    }
    const pending=this.contactPending;
    if (!pending) {
      if (control.type === "contact_resume" && this.lastResumedContactId && control.requestId === this.lastResumedContactId) {
        connection.send(JSON.stringify({type:"contact_resumed",requestId:this.lastResumedContactId}));
      }
      return;
    }
    if (control.requestId !== pending.id) return;
    if (control.type === "contact_resume" && (pending.phase === "saved" || pending.phase === "resuming")) {
      pending.phase = "resuming";
      if (!this.aiPaused && !this.deepgramSession) this.startStt(connection);
      return;
    }
    if (control.type === "contact_cancel") {
      if (pending.phase === "editing") {
        pending.phase = "saved";
        pending.cancelled = true;
        this.contactDeclined = true;
        const sameIntent = this.cmSession.intent === pending.intent;
        const slots = sameIntent
          ? Object.fromEntries(Object.entries(this.cmSession.slots).filter(([key]) => !["name","phone","email"].includes(key)))
          : {};
        this.deferredContact = {intent:pending.intent,slots};
        this.speechAbort?.abort();
        if (sameIntent && !this.cmSession.actionResult?.ok) {
          await executeTool(this.createToolDeps(), this.cmSession, "update_slots", {intent:"inquiry"});
        }
      }
      if (pending.cancelled) connection.send(JSON.stringify({type:"contact_result",requestId:pending.id,ok:true,cancelled:true}));
      return;
    }
    if(control.type!=="contact_submit" || pending.phase!=="editing") return;
    // A model-opened general form has no fixed intent to match; an actionable
    // form still requires the intent it was opened for.
    if (pending.intent !== "general" && pending.intent !== this.cmSession.intent) {
      connection.send(JSON.stringify({type:"contact_result",requestId:pending.id,ok:false,message:"موضوع الطلب اتغيّر. اقفل الاستمارة وكمل المكالمة."}));
      return;
    }
    if(Date.now()>pending.expires || control.confirmed!==true) {
      connection.send(JSON.stringify({type:"contact_result",requestId:pending.id,ok:false,message:"راجع تأكيد البيانات أو ألغِ النموذج لطلب نموذج جديد."})); return;
    }
    pending.phase="saving";
    try {
      const contact=validatePrivateContact(control.contact);
      if(this.intents.find(i=>i.id===pending.intent)?.slots.some(s=>s.name==='email'&&s.required) && !contact.email)throw new Error('Attendee email required');
      await saveCallContact(this.env.DB,this.tenantSlug!,this.sessionId!,contact,this.env.CONTACT_ENC_KEY);
      if(this.sessionClosed || this.contactPending!==pending) return;
      this.privateContact=contact;
      for(const field of ["name","phone","email"] as const) {
        if(contact[field]) this.cmSession.slots[field]={value:contact[field]!,confirmed:true,source:"caller",setAtTurn:this.cmSession.totalTurns};
        else delete this.cmSession.slots[field];
      }
      this.contactDeclined=false; autoAdvance(this.cmSession,this.intents);
      this.deferredContact=null;
      pending.phase="saved";
      this.speechAbort?.abort();
      // Remove earlier incidental contact occurrences before any later provider request.
      this.conversation=this.conversation.map(turn=>({...turn,content:this.protect(turn.content)}));
      connection.send(JSON.stringify({type:"contact_result",requestId:pending.id,ok:true}));
    } catch {
      pending.phase="editing";
      connection.send(JSON.stringify({type:"contact_result",requestId:pending.id,ok:false,message:"تعذر حفظ البيانات. راجع الاسم ورقم الموبايل والبريد ثم حاول مجددًا، أو ألغِ النموذج."}));
    }
  }

  async onMessage(connection: Connection, message: string | ArrayBuffer | ArrayBufferView) {
    if (this.sessionClosed || this.activeConnection !== connection) return;
    if (this.callDeadline && Date.now() >= this.callDeadline) {
      connection.close(1000,"Maximum call duration reached");
      await this.onClose(connection,1000,"Maximum call duration reached",true);
      return;
    }
    if (!this.initialized || !this.tenantSlug || !this.sessionId) {
      connection.send(JSON.stringify({ type: "error", message: "المساعد الصوتي غير جاهز." }));
      return;
    }

    if (typeof message === "string") {
      if(message.length>4096) { connection.close(1009,"Control message too large"); return; }
      let control: Record<string,unknown>;
      try {
        control = JSON.parse(message) as { type?: string; encoding?: string };
      } catch {
        return;
      }

      if (String(control.type).startsWith("contact_")) {
        if (!this.cellularGateway) await this.handleContactControl(connection,control);
        return;
      }
      if (this.contactPaused || this.aiPaused) return;
      if (control.type === "audio_format") {
        this.clientAudioFormat = control.encoding === "float32" ? "float32" : "linear16";
        return;
      }

      if (control.type === "interrupt_audio") {
        this.lastProcessedAt = 0;
        this.speechAbort?.abort();
        return;
      }

      if (control.type === "audio_end") {
        this.smartTurn?.reset();
        this.deepgramSession?.finalizeUtterance();
      }

      // Text fallback: the caller typed a turn instead of speaking (no
      // microphone, a denied permission, or a quiet place). It enters the same
      // pipeline as a final transcript, so storage, retention and the privacy
      // notice apply exactly as they do to speech. Any speech still playing is
      // interrupted first; the size is bounded well below the control limit.
      if (control.type === "text") {
        const text = typeof control.text === "string" ? control.text.trim().slice(0, 600) : "";
        if (!text || this.cellularGateway) return;
        this.speechAbort?.abort();
        this.lastProcessedAt = 0;
        // Do not hold the message queue for a whole turn: run it like a final
        // transcript and keep the socket responsive to later controls.
        this.ctx.waitUntil(this.handleFinalTranscript(connection, text, "ar").catch(() => {}));
      }
      return;
    }

    if (this.contactPaused || this.aiPaused) return;
    // Do not accept audio before `onConnect` initializes the Deepgram session or after close
    if (!this.deepgramSession || this.activeConnection !== connection) {
      return;
    }

    this.deepgramSession.sendAudio(message, this.clientAudioFormat);
  }

  private async handleFinalTranscript(
    connection: Connection,
    transcript: string,
    _detectedLanguage: "ar" | "en"
  ) {
    const turnStart = Date.now();
    if (this.sessionClosed || this.contactPaused || !this.initialized || !this.tenantSlug || !this.sessionId) {
      return;
    }

    if (!this.cellularGateway) this.noteSpokenName(transcript);
    if(this.activeConnection){await this.syncOperationsBounded(connection);if(this.aiPaused)return;}
    const cleaned = this.protect(transcript.trim());
    if (!cleaned) return;

    // Prevent concurrent or duplicate back-to-back turns for the exact same utterance
    const now = Date.now();
    if (this.processingTurn) {
      // The caller kept talking while Mizan was answering. Buffer the final
      // transcript (ordered, bounded) and process it after this turn instead
      // of silently discarding it.
      if (this.pendingFinals.push(cleaned, _detectedLanguage)) {
        console.info("Voice final buffered during turn", {queued: this.pendingFinals.size});
      }
      return;
    }
    if (cleaned === this.lastProcessedTranscript && now - this.lastProcessedAt < 2000) {
      return;
    }

    this.processingTurn = true;
    this.lastProcessedTranscript = cleaned;
    this.lastProcessedAt = now;

    const voiceTrace = VoiceTrace.start(this.env, this.sessionId || "unknown", this.tenantSlug || "unknown");
    try {
      connection.send(JSON.stringify({ type: "status", status: "processing" }));
      // The call page shows a live transcript as the text alternative to
      // speech. `cleaned` is already redacted by protect(), never raw audio.
      if (!this.cellularGateway) {
        connection.send(JSON.stringify({ type: "transcript", speaker: "caller", text: cleaned }));
      }
      await this.respondToTranscript(connection, cleaned, voiceTrace, turnStart);
    } catch (error) {
      voiceTrace.fail();
      console.error("Voice pipeline failed");
      if (!this.sessionClosed) {
        try {
          connection.send(
            JSON.stringify({
              type: "error",
              message: "حصلت مشكلة أثناء معالجة الصوت. اتكلم مرة تانية من فضلك."
            })
          );
        } catch {
          // Client may have disconnected
        }
      }
    } finally {
      this.speechAbort?.abort();
      this.speechAbort = null;
      this.ctx.waitUntil(voiceTrace.finish());
      this.processingTurn = false;
      if (!this.sessionClosed) {
        try {
          connection.send(JSON.stringify({ type: "status", status: "listening" }));
        } catch {
          // Client may have disconnected
        }
      }
      // Serialized: one buffered turn at a time, in arrival order.
      this.drainFinalTranscripts(connection);
    }
  }

  private drainFinalTranscripts(connection: Connection) {
    if (this.drainingFinals) return;
    this.drainingFinals = true;
    this.ctx.waitUntil((async () => {
      try {
        while (!this.sessionClosed && !this.contactPaused && !this.aiPaused && !this.processingTurn) {
          const next = this.pendingFinals.shift();
          if (!next) break;
          await this.handleFinalTranscript(connection, next.text, next.language);
        }
      } catch {
        console.error("Voice queued turn failed");
      } finally {
        this.drainingFinals = false;
      }
    })());
  }

  private sessionTools() {
    return voiceTools(this.voiceEnvironment, this.cellularGateway ? 'phone' : 'browser', this.intents, Boolean(this.escalationPhone));
  }

  private createToolDeps(): ToolDeps {
    if (!this.callContext) {
      this.callContext = {
        callId: this.sessionId || crypto.randomUUID(),
        tenantId: this.tenantSlug || "default",
        direction: "inbound",
        callerPhone: null,
        callerType: "unknown",
        caller: {
          firstName: this.personTitleContext.callerName ?? null,
          title: this.personTitleContext.callerTitle ?? null,
          gender: this.personTitleContext.callerGender ?? "unknown",
          lastSummary: null,
          lastCallAt: null,
          email: null
        },
        business: {
          name: this.tenantName,
          agentName: "ميزان",
          agentGender: "male",
          hours: this.businessHours,
          knowledge: this.knowledgeContext || null,
          handoffNumber: this.escalationPhone,
          industry: this.tenantIndustry
        },
        clock: buildClock("Africa/Cairo")
      };
    }

    const allowedTools = new Set(this.sessionTools().map(tool=>tool.name));
    return {
      allowedTools,
      secureContact:true,
      ctx: this.callContext,
      intents: this.intents,
      runAction: async (action, slots, idempotencyKey) => {
        if (!allowedTools.has("perform_action")) return {ok:false, detail:"Action unavailable for this call."};
        if(this.activeConnection)await this.syncOperations(this.activeConnection);
        if(this.aiPaused || this.sessionClosed)return {ok:false,detail:'Session paused or ended'};
        if (this.contactPaused || this.contactDeclined || !this.privateContact) {
          return {ok:false,detail:"Complete the private on-screen contact form before executing this request."};
        }
        const notify = (status:string) => {
          try { this.activeConnection?.send(JSON.stringify({type:'action_feedback',status})); } catch { /* disconnected */ }
        };
        notify('executing');
        try {
          const privateSlots={...slots,...this.privateContact};
          const calendar=action==='book_appointment' ? await calendarBooking(this.env,this.tenantSlug!,this.sessionId!,idempotencyKey,privateSlots) : null;
          if(calendar && !calendar.ok){notify('failed'); return calendar;}
          const receipt = await executeTenantBusinessAction({
            db: this.env.DB,
            sessionId: this.sessionId!,
            tenantSlug: this.tenantSlug!,
            action,
            slots: privateSlots,
            verifiedCalendarBooking:calendar?.ok===true,
            idempotencyKey,
            contactEncKey: this.env.CONTACT_ENC_KEY
          });
          notify(receipt.ok ? 'recorded' : 'failed');
          return receipt;
        } catch {
          notify('failed');
          return {ok:false,detail:'Could not confirm the request.'};
        }
      },
      canTransfer: () => allowedTools.has("transfer_to_human"),
      openContactForm: () => allowedTools.has("open_contact_form")
        ? this.openContactFormForModel(this.activeConnection)
        : {ok:false,detail:"Secure contact form is unavailable for this call."}
    };
  }

  private async respondToTranscript(connection: Connection, transcript: string, voiceTrace: VoiceTrace = VoiceTrace.start({}, "test", "test"), turnStart = Date.now()) {
    if (this.sessionClosed || !this.tenantSlug || !this.sessionId) return;
    const operationsEpoch=this.operationsEpoch;
    this.turnCount++;

    this.noteSpokenName(transcript);
    transcript=this.protect(transcript);
    const languageRequest = requestedVoiceLanguage(transcript);
    this.responseLanguage = languageRequest?.language ?? this.responseLanguage;
    const toolDeps = this.createToolDeps();
    toolDeps.ctx.clock = buildClock("Africa/Cairo");
    // 1. Run Conversation Manager turn ingestion (state transitions, slot validation, confirmation guards, actions)
    const outcomes = await voiceTrace.step("observe-explicit-consent", "tool", () => observeCoreTurn(toolDeps, this.cmSession, transcript));
    for (const outcome of outcomes) {
      if (outcome.rejected) {
        this.metrics.slotRejections += outcome.rejected;
      }
      if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.toolExecution({
        tenantSlug: this.tenantSlug!, toolName: outcome.isError ? 'tool_error' : 'tool_success',
        success: !outcome.isError,
        errorCode: outcome.isError ? 'tool_error' : null,
      }));
    }

    // A supplied phone is not identity verification: never load another caller's history.
    // Turns belong to this one call record; they are never independent inquiries.
    const callerTurnIndex = ++this.turnSequence;
    if (!this.cellularGateway) {
      const pii = countPiiRedactions(transcript);
      if (this.metricsObs && Object.values(pii.counts).some(c => c > 0)) {
        for (const [category, count] of Object.entries(pii.counts)) {
          this.ctx.waitUntil(this.metricsObs.piiRedaction({
            tenantSlug: this.tenantSlug!, category, count, context: 'call_transcript'
          }));
        }
      }
      this.ctx.waitUntil(enqueueCallJob(this.env,{
        type: "record_turn",
        tenantSlug: this.tenantSlug,
        sessionId: this.sessionId,
        speaker: "caller",
        transcript: pii.redacted,
        occurredAt: Math.floor(turnStart / 1000),
        turnIndex: callerTurnIndex
      }));
    }

    const actionSpec=this.intents.find(i=>i.id===this.cmSession.intent);
    const needsContact=Boolean(outcomes.some(outcome => !outcome.isError) && toolDeps.allowedTools?.has("perform_action") && actionSpec?.action && !this.privateContact && !this.contactDeclined && !this.cmSession.emergencyDetected && !this.cmSession.endRequest && !this.cmSession.handoff);
    let reply = "";
    let llmMs: number | null = null;
    let formInstructionId: string | undefined;
    const streamOnly = this.env.TTS_STREAM_ONLY === "true";
    const primaryStreamProvider = resolveProviderOrder(this.env)[0];
    const canStreamReply = streamOnly && this.env.VOICE_STREAM_FIRST_SENTENCE === "true" &&
      !isLibraryOnly(this.env) &&
      !(primaryStreamProvider === "google" && Date.now() < this.googleRetryAt) &&
      this.tenantIndustry === "general" &&
      (!this.cmSession.intent || this.cmSession.intent === "inquiry") && !actionSpec?.action && !this.contactPending &&
      !this.cmSession.endRequest && !this.cmSession.handoff && !this.cmSession.emergencyDetected;
    const audio: VoicePlayback = { controller: new AbortController(), bytes: 0, chunks: 0 };
    let early: { text: string; playback: Promise<VoicePlaybackResult> } | undefined;
    let incompleteGeneration = false;

    // 3. Hard emergency override (REG-06): immediate ambulance 123 directive without asking for booking slots
    if (this.cmSession.emergencyDetected) {
      const escalationHint = this.escalationPhone ? ` أو تواصل فوراً مع طوارئ المكان على ${this.escalationPhone}` : "";
      reply = this.responseLanguage === "en"
        ? "These symptoms need immediate medical attention. Please call an ambulance on 123 now or go to the nearest emergency department."
        : `سلامتك، الأعراض دي محتاجة تدخل طبي فوري. من فضلك اتصل بالإسعاف حالاً على رقم 123 أو توجه لأقرب مستشفى طوارئ${escalationHint}.`;
    } else if(needsContact) {
      this.requestContact(connection);
      formInstructionId=this.contactPending?.id;
      reply=this.responseLanguage === "en"
        ? "The private form is open and your microphone is paused. You can fill it in now or close it and keep talking."
        : "الاستمارة ظهرت والمايك متوقف. ممكن تملاها دلوقتي، أو تقفلها وتكمل كلامك.";
    } else {
      const buildPrompt = (_stream: boolean) => ({text:this.buildSystemPrompt(this.responseLanguage), attributes:{"langfuse.observation.metadata.voice_runtime":"core"}});

      // Preserve early identity, rejected examples and follow-up context for the
      // active call instead of silently dropping everything before five exchanges.
      const messages: ChatMessage[] = [...this.conversation, { role: "user", content: transcript }];
      const deadline = Date.now() + TURN_GENERATION_BUDGET_MS;
      const llmProvider = resolveLlmProvider(this.env);

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const streaming = canStreamReply && round === 0;
        const primaryPrompt = await buildPrompt(streaming);
        if (this.sessionClosed || this.aiPaused || operationsEpoch !== this.operationsEpoch) return;
        const generationStart = Date.now();
        const generate = (model: string, temperature: number, timeoutMs: number, system: string, stream = false) =>
          generateBeforeDeadline(Math.min(deadline, Date.now() + timeoutMs), async abortSignal => {
            const signal = stream ? AbortSignal.any([abortSignal, audio.controller.signal]) : abortSignal;
            const options = {
              model: createLlmModel(this.env, model === this.env.FALLBACK_LLM ? "fallback" : "primary", this.sessionId ?? undefined),
              system,
              messages,
              temperature,
              reasoning: llmProvider === "workers-ai" && model === DEEPSEEK_VOICE_MODEL && (!actionSpec?.action || this.contactDeclined) ? "none" as const : undefined,
              // Gemma on Workers AI enables hidden reasoning by default and can spend
              // hundreds of tokens before the first spoken sentence. The chat template
              // switch keeps the visible answer while removing that wait.
              providerOptions: llmProvider === "workers-ai" && /gemma/iu.test(model)
                ? { cloudflare: { chatTemplateKwargs: { enable_thinking: false } } }
                : undefined,
              abortSignal: signal,
              maxRetries: 0
            };
            const traceContext = {
              runtimeContext: {
                agentId: this.env.ENVIRONMENT === "production"
                  ? "mizan-voice-agent-production"
                  : "mizan-voice-agent-nonproduction",
                conversationId: this.sessionId ?? "unknown-session"
              },
              telemetry: {
                functionId: "mizan-voice-agent",
                includeRuntimeContext: {
                  agentId: true,
                  conversationId: true
                }
              }
            };
            if (!stream) return tracedAI.generateText({ ...options, ...traceContext });

            const result = tracedAI.streamText({ ...options, ...traceContext, onError: () => {} });
            let text = "";
            let checkedFirstSentence = false;
            for await (const delta of result.textStream) {
              signal.throwIfAborted();
              text += delta;
              if (checkedFirstSentence || !/[.!؟?]\s+\S/u.test(text)) continue;
              checkedFirstSentence = true;
              const raw = firstInformationalSentence(text);
              if (!raw) continue;
              // If any rule rewrites this sentence, evaluate the complete response before speaking.
              if (this.guardSpokenReply(raw, false) !== raw) continue;
              early = { text: raw, playback: this.playVoicePart(connection, raw, voiceTrace, audio,
                turnStart, Date.now() - generationStart, operationsEpoch, streamOnly, true) };
            }
            const finishReason = await result.finishReason;
            if (finishReason === "error" || !text.trim()) throw new Error("Voice generation stream failed");
            return { text, finishReason, usage: await result.totalUsage };
          }, stream ? () => (audio.chunks > 0 ? deadline : 0) : undefined);
        try {
          const result = await voiceTrace.step("generate-response", "generation",
            () => generate(this.env.PRIMARY_LLM, 0, PRIMARY_LLM_TIMEOUT_MS, primaryPrompt.text, streaming),
            {"langfuse.observation.model.name":this.env.PRIMARY_LLM, ...primaryPrompt.attributes}, generationUsage);
          reply = result.text.trim();
          console.info("LLM response metadata", { model: this.env.PRIMARY_LLM, finishReason: result.finishReason,
            inputTokens: result.usage?.inputTokens, outputTokens: result.usage?.outputTokens });
          this.metrics.llmConsecutive = 0;
          if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
            tenantSlug: this.tenantSlug!, provider: resolveLlmProvider(this.env), operation: 'llm',
            success: true, latencyMs: llmMs ?? null, errorCode: null }));
        } catch (primaryError) {
          if (audio.controller.signal.aborted) {
            await early?.playback;
            return;
          }
          if (early && await early.playback !== "unavailable") {
            // A fallback model could repeat speech the caller already heard.
            reply = early.text;
            incompleteGeneration = true;
            this.metrics.llmErrors++;
            this.metrics.llmConsecutive++;
            if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
              tenantSlug: this.tenantSlug!, provider: resolveLlmProvider(this.env), operation: 'llm',
              success: false, latencyMs: llmMs ?? null, errorCode: 'partial_generation' }));
            console.warn("Voice generation ended after speech was started");
            break;
          }
          if (this.sessionClosed || this.aiPaused || operationsEpoch !== this.operationsEpoch) return;
          console.error("Primary LLM failed", {timeout: primaryError instanceof DOMException && primaryError.name === "TimeoutError"});
          if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
            tenantSlug: this.tenantSlug!, provider: resolveLlmProvider(this.env), operation: 'llm',
            success: false, latencyMs: llmMs ?? null,
            errorCode: primaryError instanceof DOMException && primaryError.name === 'TimeoutError' ? 'llm_timeout' : 'llm_error' }));
          try {
            const fallbackPrompt = streaming ? await buildPrompt(false) : primaryPrompt;
            const result = await voiceTrace.step("generate-fallback-response", "generation",
              () => generate(this.env.FALLBACK_LLM, 0.4, FALLBACK_LLM_TIMEOUT_MS, fallbackPrompt.text),
              {"langfuse.observation.model.name":this.env.FALLBACK_LLM, ...fallbackPrompt.attributes}, generationUsage);
            reply = result.text.trim();
            console.info("LLM response metadata", { model: this.env.FALLBACK_LLM, finishReason: result.finishReason,
              inputTokens: result.usage?.inputTokens, outputTokens: result.usage?.outputTokens });
            this.metrics.llmConsecutive = 0;
            if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
              tenantSlug: this.tenantSlug!, provider: resolveLlmProvider(this.env), operation: 'llm',
              success: true, latencyMs: llmMs ?? null, errorCode: null }));
          } catch (fallbackError) {
            console.error("Fallback LLM failed", {timeout: fallbackError instanceof DOMException && fallbackError.name === "TimeoutError"});
            this.metrics.llmErrors++;
            this.metrics.llmConsecutive++;
            if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
              tenantSlug: this.tenantSlug!, provider: resolveLlmProvider(this.env), operation: 'llm',
              success: false, latencyMs: llmMs ?? null,
              errorCode: fallbackError instanceof DOMException && fallbackError.name === 'TimeoutError' ? 'llm_timeout' : 'llm_error' }));
            reply =
              this.responseLanguage === "en"
                ? "Sorry, I'm having a temporary technical issue. Could you please try again?"
                : "عذراً، حصلت مشكلة تقنية مؤقتة. ممكن تحاول تاني؟";
          }
        } finally {
          llmMs = (llmMs ?? 0) + Date.now() - generationStart;
        }
        if (this.sessionClosed || this.aiPaused || operationsEpoch !== this.operationsEpoch) {
          audio.controller.abort();
          await early?.playback;
          return;
        }

        // Support optional structured `<tool_call>{"name":...,"input":...}</tool_call>` blocks if emitted by the model
        // The live inquiry path only speaks text. Defer tool-bearing output to the
        // buffered path if no speech has been sent, or discard the late tool block.
        const toolMatch = reply.match(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/u);
        if (!toolMatch) break;
        if (early && await early.playback !== "unavailable") {
          reply = reply.slice(0, toolMatch.index).trim();
          break;
        }

        const toolReply = reply;
        reply = reply.replace(toolMatch[0], "").trim();
        try {
          const parsedTool = JSON.parse(toolMatch[1]) as {
            name?: string;
            input?: Record<string, unknown>;
          };
          if (parsedTool.name) {
            const outcome = await voiceTrace.step("execute-conversation-tool", "tool", () => executeToolWithinDeadline(
              executeTool(
                toolDeps,
                this.cmSession,
                parsedTool.name!,
                coreToolInput(parsedTool.name!, parsedTool.input ?? {}, transcript)
              ),
              { content: JSON.stringify({ ok: false, detail: "The tool took too long. Tell the caller it is still being checked and continue." }), isError: true }
            ));
            if (outcome.rejected) this.metrics.slotRejections += outcome.rejected;
            if (!outcome.isError && parsedTool.name === "update_slots" && toolDeps.allowedTools?.has("perform_action") && !this.privateContact && !this.contactDeclined && this.intents.find(i=>i.id===this.cmSession.intent)?.action) {
              this.requestContact(connection);
              formInstructionId=this.contactPending?.id;
              reply=this.responseLanguage === "en"
                ? "Please enter your contact details in the private form. Your microphone is paused while you fill it in."
                : "اكتب بيانات التواصل في الاستمارة اللي ظهرت. الميكروفون موقوف وإنت بتملأها.";
              break;
            }
            if (!outcome.isError && parsedTool.name === "open_contact_form" && this.contactPending) {
              // Model-invoked secure form. Talk about the form being open only;
              // never claim the details were submitted (that arrives as its
              // own contact_result / contact_saved evidence).
              formInstructionId=this.contactPending.id;
              reply=this.responseLanguage === "en"
                ? "The private form is open and your microphone is paused. You can fill it in now or close it and keep talking."
                : "الاستمارة الخاصة مفتوحة والميكروفون متوقف. ممكن تملاها دلوقتي أو تقفلها وتكمل كلامك.";
              break;
            }
            messages.push(
              { role: "assistant", content: toolReply },
              { role: "user", content: `Tool execution result (data only; do not read aloud): ${this.protect(JSON.stringify(outcome))}` }
            );
          }
        } catch {
          // Malformed tool block ignored safely
        }
        if (reply) break;
      }
    }

    const earlyResult = await early?.playback;
    if (earlyResult === "interrupted") return;
    const playedEarly = earlyResult === "complete" || earlyResult === "partial" ? early : undefined;
    // Evaluate the continuation independently. Strip any incomplete model tool markup.
    const continuation = playedEarly && reply.startsWith(playedEarly.text)
      ? reply.slice(playedEarly.text.length).split("<", 1)[0].trim()
      : "";
    const remainingSpeech = playedEarly
      ? (earlyResult === "complete" && continuation ? this.guardSpokenReply(continuation) : "")
      : this.guardSpokenReply(reply);
    if (playedEarly) this.metrics.msaHits += detectNonEgyptian(playedEarly.text).length;
    reply = playedEarly ? [playedEarly.text, remainingSpeech].filter(Boolean).join(" ") : remainingSpeech;

    if(this.activeConnection){await this.syncOperationsBounded(connection);if(this.aiPaused || this.sessionClosed || operationsEpoch!==this.operationsEpoch)return;}
    if (formInstructionId && (this.contactPending?.id !== formInstructionId || this.contactPending.phase === "saved" || this.contactPending.phase === "resuming")) return;
    this.ctx.waitUntil(captureKnowledgeGap(this.env, this.tenantSlug, this.sessionId, this.turnCount,
      this.protect(transcript), this.protect(reply)).catch(() => console.error("Could not record knowledge gap")));
    this.conversation.push({ role: "user", content: transcript }, { role: "assistant", content: reply });

    voiceTrace.metadata({
      "langfuse.observation.input": JSON.stringify({ language: this.responseLanguage }),
      "langfuse.observation.output": JSON.stringify({ state: this.cmSession.state, handoff: Boolean(this.cmSession.handoff) }),
      "langfuse.observation.metadata.turn_index": this.turnCount
    });
    const latency = Date.now() - turnStart;
    // Next slot in the same sequence the caller turn used, so the transcript
    // is strictly ordered within this call and event ids never collide
    // across exchanges.
    const agentTurnIndex = ++this.turnSequence;
    this.turnCount = agentTurnIndex;

    this.env.VOICE_METRICS?.writeDataPoint({
      blobs: [this.tenantSlug, this.sessionId],
      doubles: [latency],
      indexes: [this.tenantSlug]
    });

    if (this.sessionClosed) return;

    if (!streamOnly && !this.cellularGateway) {
      connection.send(JSON.stringify({ type: "transcript", speaker: "agent", text: reply }));
      connection.send(
        this.protect(JSON.stringify({
          type: "conversation_state",
          ...snapshotSession(this.cmSession, this.intents),
          actionResult: this.cmSession.actionResult
        }))
      );
    }
    const playbackResult = remainingSpeech
      ? await this.playVoicePart(connection, remainingSpeech, voiceTrace, audio, turnStart, llmMs, operationsEpoch, streamOnly)
      : earlyResult;
    if (!this.cellularGateway) {
      const pii = countPiiRedactions(reply);
      if (this.metricsObs && Object.values(pii.counts).some(c => c > 0)) {
        for (const [category, count] of Object.entries(pii.counts)) {
          this.ctx.waitUntil(this.metricsObs.piiRedaction({
            tenantSlug: this.tenantSlug!, category, count, context: 'agent_reply'
          }));
        }
      }
      this.ctx.waitUntil(enqueueCallJob(this.env,{
        type: "record_turn",
        tenantSlug: this.tenantSlug,
        sessionId: this.sessionId,
        speaker: "agent",
        transcript: pii.redacted,
        latencyMs: latency,
        firstAudioMs: audio.turnToFirstAudioMs,
        occurredAt: Math.floor(turnStart / 1000),
        turnIndex: agentTurnIndex
      }));
    }

    if (!this.sessionClosed && !this.aiPaused && operationsEpoch === this.operationsEpoch && !audio.controller.signal.aborted) {
        connection.send(JSON.stringify({type: "status", status: "audio_incomplete"}));
      } else if (audio.chunks) {
        connection.send(JSON.stringify({type: "status", status: "audio_sent",
          bytes: audio.bytes, chunks: audio.chunks, ttsProvider: audio.provider}));
      } else {
        // No audio came back for this turn. Rather than leave the caller in
        // silence — which sounds exactly like a dropped call — hand the page the
        // words so the phone's own voice can say them. Only the text already
        // shown on screen is passed; nothing about the caller is added.
        const cueText = this.deviceVoiceCue(reply);
        const localCue = cueText ? { text: cueText, language: this.responseLanguage } : undefined;
        connection.send(JSON.stringify({type: "status", status: "audio_unavailable", localCue}));
      }

    if((this.cmSession.handoff || this.cmSession.emergencyDetected) && !this.sessionClosed){
      const target=this.cmSession.emergencyDetected?'123':this.escalationPhone ?? '';
      const reason=this.cmSession.handoff?.reason ?? (this.cmSession.emergencyDetected?'emergency_override':'unspecified');
      this.hadHumanHandoff=true;this.aiPaused=true;this.handoffHoldRevision=this.operationsRevision;this.operationsEpoch++;
      this.stopStt();
      connection.send(JSON.stringify({type:'handoff',status:'human_required',stage:'transfer_initiated',target,reason,auto_dial:false}));
      await this.env.DB.batch([
        this.env.DB.prepare(`INSERT INTO call_operations(session_id,tenant_slug,ai_paused,escalation_target,revision) VALUES(?,?,1,?,1)
          ON CONFLICT(session_id,tenant_slug) DO UPDATE SET ai_paused=1,escalation_target=excluded.escalation_target,revision=call_operations.revision+1`).bind(this.sessionId,this.tenantSlug,target),
        this.env.DB.prepare('UPDATE call_sessions SET handed_off=1 WHERE id=? AND tenant_slug=?').bind(this.sessionId,this.tenantSlug)
      ]);
      await recordHandoffEvent({db:this.env.DB,tenantSlug:this.tenantSlug,sessionId:this.sessionId,stage:'transfer_initiated' as HandoffStage,reason,target});
      await this.syncOperations(connection);
    } else if (this.cmSession.state === "ENDED" && !this.sessionClosed) {
      try {
        connection.send(
          JSON.stringify({
            type: "control",
            command: this.cmSession.handoff ? "transfer" : "end_call",
            reason: this.cmSession.handoff?.reason ?? this.cmSession.endRequest?.reason ?? "agent_end"
          })
        );
      } catch {
        // Ignore if client already closed
      }
    }
  }

  private guardSpokenReply(reply: string, recordMetrics = true): string {
    if (!reply) {
      reply =
        this.responseLanguage === "en"
          ? "Could you please clarify what you need?"
          : "ممكن توضح لي طلبك أكتر؟";
    }

    if(this.tenantSlug === "mizan-hq" && /(?:شركة\s+مسجلة|ذات مسؤولية محدودة|منشأة فردية مقيدة|امتثال كامل|معتمدون رسميًا)/u.test(reply)) {
      reply = this.responseLanguage === "en"
        ? "Mizan Consult is being established in Alexandria, Egypt. We define data protection controls for each project. You can review our About, Privacy, and Terms pages for details."
        : "Mizan Consult مؤسسة ميزان (تحت التأسيس) في الإسكندرية - المنتزه ثالث، مصر. بنحدد ضوابط حماية البيانات حسب كل مشروع، ومش بندّعي تسجيل شركة أو امتثال قانوني كامل. تقدر تراجع صفحات التعريف والخصوصية والشروط على الموقع.";
    }
    // Language and natural phrasing belong to the model; do not rewrite ordinary speech.
    reply=this.protect(reply).replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/giu,"").trim();
    if (recordMetrics) this.metrics.msaHits += detectNonEgyptian(reply).length;

    const currentIntentSpec = this.intents.find((i) => i.id === this.cmSession.intent) ?? null;
    const missingLabels = currentIntentSpec
      ? getMissingRequiredSlots(this.cmSession, currentIntentSpec).map((s) => s.label)
      : [];
    const awaitingLabels = currentIntentSpec
      ? getAwaitingConfirmSlots(this.cmSession, currentIntentSpec).map((s) => s.label)
      : [];

    const actionGuarded = guardUnconfirmedActionClaim(reply, {
      actionConfirmed: Boolean(this.cmSession.actionResult?.ok),
      hasValidPhone: Boolean(this.cmSession.slots.phone?.value),
      awaitingConfirmationLabels: awaitingLabels,
      missingSlotLabels: missingLabels,
      informational: !currentIntentSpec?.action,
      language: this.responseLanguage
    });

    const bookingSafeText = this.cmSession.intent === "book_appointment"
      ? guardUnconfirmedBookingClaim(actionGuarded.text, this.cmSession.actionResult?.bookingConfirmed === true, this.responseLanguage, this.cmSession.actionResult?.ok === true)
      : actionGuarded.text;
    reply = this.protect(bookingSafeText).trim();
    if (!reply) reply = this.responseLanguage === "en" ? "Could you please clarify what you need?" : "ممكن توضح لي طلبك أكتر؟";
    return reply;
  }

  // Trims a reply down to something a phone's built-in voice can say in one go.
  // A device voice reading a long paragraph sounds worse than a short answer, so
  // this keeps the opening sentences and stops on a sentence boundary.
  private deviceVoiceCue(reply: string): string {
    const text = (reply || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    if (text.length <= 280) return text;
    const clipped = text.slice(0, 280);
    const boundary = Math.max(
      clipped.lastIndexOf("."),
      clipped.lastIndexOf("?"),
      clipped.lastIndexOf("!"),
      clipped.lastIndexOf("؟"),
      clipped.lastIndexOf("।"),
    );
    if (boundary > 80) return clipped.slice(0, boundary + 1);
    const space = clipped.lastIndexOf(" ");
    return space > 80 ? `${clipped.slice(0, space)}…` : `${clipped}…`;
  }

  private async playVoicePart(
    connection: Connection, reply: string, voiceTrace: VoiceTrace, audio: VoicePlayback,
    turnStart: number, llmMs: number | null, operationsEpoch: number, streamOnly: boolean, preview = false
  ): Promise<VoicePlaybackResult> {
    const speechAbort = audio.controller;
    const canSendAudio = () => !speechAbort.signal.aborted && !this.sessionClosed && !this.aiPaused &&
      operationsEpoch === this.operationsEpoch;
    if (!canSendAudio()) return "interrupted";
    // The clip reservation is a D1 insert: run it alongside speech instead of
    // blocking the first frame on it, and queue frames until it lands. Turns are
    // serialized, so the reservation order still matches the speech order.
    let ttsCapture: TtsOutputCapture | null = null;
    const pendingCaptureFrames: Array<{ frame: ArrayBuffer; provider: TtsProviderId }> = [];
    const captureReady = this.env.AUDIO_BUCKET && this.tenantSlug && this.sessionId
      ? TtsOutputCapture.start(this.env, this.tenantSlug, this.sessionId).then(capture => {
          ttsCapture = capture;
          if (capture) for (const { frame, provider } of pendingCaptureFrames) capture.add(frame, provider);
          pendingCaptureFrames.length = 0;
        }).catch(() => {})
      : Promise.resolve();
    const captureFrame = (frame: ArrayBuffer, provider: TtsProviderId) => {
      if (ttsCapture) ttsCapture.add(frame, provider);
      else if (pendingCaptureFrames.length < 128) pendingCaptureFrames.push({ frame, provider });
    };
    const ttsStart = Date.now();
    let googleAttemptMs: number | null = null;
    // Glass Box execution evidence for this turn: which providers were tried,
    // in order, and their outcome. Never holds text, audio or credentials.
    const attemptLog: string[] = [];
    const forwardAudio = (frame: ArrayBuffer, provider: TtsProviderId, mode: "streaming" | "buffered" | "library",
      audioReadyAt: number, googleFirstAudioMs: number | null, model?: string) => {
      if (audio.chunks++) {
        connection.send(frame);
        try{captureFrame(frame,provider);}catch{/* capture cannot interrupt voice */}
        return;
      }
      audio.provider = provider;
      attemptLog.push(provider + ":ok");
      if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
        tenantSlug: this.tenantSlug!, provider, operation: 'tts',
        success: true, latencyMs: null, errorCode: null }));
      const turnToFirstAudioMs = Date.now() - turnStart;
      audio.turnToFirstAudioMs = turnToFirstAudioMs;
      const ttsToFirstAudioMs = audioReadyAt - ttsStart;
      connection.send(JSON.stringify({
        type: "status", status: "audio_first_chunk", ttsProvider: provider, ttsMode: mode, ttsModel: model,
        ttsVoice: this.ttsVoiceLabel(provider), ttsExecution: "cloud", ttsExecutionMode: "cloud", ttsAttempts: [...attemptLog],
        turnToFirstAudioMs, llmMs, ttsToFirstAudioMs, googleFirstAudioMs, googleAttemptMs, llmStreaming: preview
      }));
      connection.send(frame);
      try{ttsCapture?.add(frame,provider);}catch{/* capture cannot interrupt voice */}
      this.env.VOICE_METRICS?.writeDataPoint({
        blobs: [this.tenantSlug, this.sessionId, "turn_to_audio", provider, mode, model ?? "", preview ? "early" : "full"],
        doubles: [turnToFirstAudioMs, llmMs ?? -1, ttsToFirstAudioMs, googleFirstAudioMs ?? -1, googleAttemptMs ?? -1],
        indexes: [this.tenantSlug]
      });
    };

    try {
      if (!canSendAudio()) return "interrupted";
      if (this.speechAbort !== speechAbort) {
        this.speechAbort = speechAbort;
        connection.send(JSON.stringify({ type: "status", status: "speaking" }));
      }
      const googleKey = this.env.GOOGLE_TTS_API_KEY?.trim() ?? "";
      const elevenKey = elevenLabsTtsKey(this.env);
      const providerOrder = resolveProviderOrder(this.env);
      const googleFirst = Boolean(googleKey) &&
        (streamOnly || (!isLibraryOnly(this.env) && providerOrder[0] === "google"));
      const preferredModel = this.env.GOOGLE_TTS_STREAM_MODEL?.trim() || DEFAULT_GOOGLE_TTS_MODEL;
      const elevenConfig = streamOnly && elevenKey && this.elevenLabsConfig?.voice_id
        ? { ...this.elevenLabsConfig, model_id: this.env.ELEVENLABS_MODEL?.trim() || "eleven_v4" }
        : null;
      const chirpUrl = this.env.GOOGLE_CHIRP_URL?.trim();
      const chirpToken = this.env.MIZAN_CHIRP_TOKEN?.trim();
      const chirp = chirpUrl && chirpToken ? { url: chirpUrl, token: chirpToken } : undefined;
      const attempts: Array<{ provider: "google" | "elevenlabs" | "gradium"; model: string; startupMs: number }> = [];
      const gradiumKey = this.env.GRADIUM_API_KEY?.trim() ?? "";
      const gradiumVoice = gradiumVoiceId(this.env);
      const gradiumModel = this.env.GRADIUM_MODEL?.trim() || GRADIUM_DEFAULT_MODEL;
      // Follow the configured provider priority (ElevenLabs, then Google, then
      // Gradium by default). Keep Google's alternate model adjacent so it is
      // tried before moving on to the next provider.
      for (const provider of providerOrder) {
        if (provider === "elevenlabs") {
          if (elevenConfig) {
            attempts.push({ provider, model: elevenConfig.model_id, startupMs: ELEVENLABS_FIRST_AUDIO_TIMEOUT_MS });
          }
        } else if (provider === "google") {
          if (!googleFirst) continue;
          if (streamOnly && chirp) {
            attempts.push({ provider, model: GOOGLE_CHIRP_TTS_MODEL, startupMs: PRIMARY_STREAM_TIMEOUT_MS });
          }
          if (Date.now() >= this.googleRetryAt) {
            attempts.push({ provider, model: preferredModel,
              startupMs: streamOnly ? PRIMARY_STREAM_TIMEOUT_MS : GOOGLE_FIRST_AUDIO_TIMEOUT_MS });
          }
          if (streamOnly) {
            const model = preferredModel === FALLBACK_GOOGLE_TTS_MODEL ? DEFAULT_GOOGLE_TTS_MODEL : FALLBACK_GOOGLE_TTS_MODEL;
            attempts.push({ provider, model, startupMs: GOOGLE_FIRST_AUDIO_TIMEOUT_MS });
          }
        } else if (provider === "gradium") {
          if (streamOnly && gradiumKey && gradiumVoice) {
            attempts.push({ provider, model: gradiumModel, startupMs: GRADIUM_FIRST_AUDIO_TIMEOUT_MS });
          }
        }
      }

      let sentChunks = 0;
      const deadline = Date.now() + STREAM_RECOVERY_BUDGET_MS;
      // Limit the speculative first sentence to one TTS request. If it fails
      // without audio, the complete reply uses the ordinary recovery path.
      for (const {provider, model, startupMs} of preview ? attempts.slice(0, 1) : attempts) {
        if (provider === "google" && model === audio.rateLimitedPreviewModel) continue;
        const startedAt = Date.now();
        const remaining = deadline - startedAt;
        if (remaining <= 0 || !canSendAudio()) break;
        const firstAudioTimeoutMs = Math.min(remaining, startupMs);
        const forward = (audio: ArrayBuffer) => {
          if (!canSendAudio() || this.activeConnection !== connection) throw new Error("Voice session no longer active");
          sentChunks++;
          const audioReadyAt = Date.now();
          forwardAudio(audio, provider, "streaming", audioReadyAt,
            provider === "google" ? audioReadyAt - startedAt : null, model);
        };

        try {
          const stats = await voiceTrace.step("stream-speech", "span", () =>
            provider === "gradium"
              ? streamGradiumSpeech(reply, gradiumKey, {voiceId: gradiumVoice, model: gradiumModel, outputFormat: this.env.GRADIUM_OUTPUT_FORMAT, firstAudioTimeoutMs, timeoutMs: GRADIUM_COMPLETION_TIMEOUT_MS, idleTimeoutMs: GRADIUM_IDLE_TIMEOUT_MS, signal: speechAbort.signal}, forward)
              : provider === "elevenlabs" && elevenConfig
              ? streamElevenLabsSpeech(reply, elevenKey, elevenConfig, this.responseLanguage, firstAudioTimeoutMs, forward, fetch, speechAbort.signal)
              : streamGoogleSpeech(reply, googleKey, {
                  language: this.responseLanguage,
                  voiceName: this.env.GOOGLE_TTS_VOICE,
                  model,
                  chirp: model === GOOGLE_CHIRP_TTS_MODEL ? chirp : undefined,
                  firstAudioTimeoutMs,
                  signal: speechAbort.signal,
                }, forward),
            {"langfuse.observation.metadata.tts_model": model, "langfuse.observation.metadata.tts_provider": provider},
            result => ({"langfuse.observation.metadata.audio_bytes": result.bytes}));
          audio.bytes += stats.bytes;
          if ("durationMs" in stats && typeof stats.durationMs === "number") audio.durationMs = stats.durationMs;
          if (!canSendAudio()) return "interrupted";
          this.sendAudioComplete(connection, audio, attemptLog);
          return "complete";
        } catch (error) {
          attemptLog.push(provider + ":failed");
          if (this.metricsObs !== undefined) this.ctx.waitUntil(this.metricsObs.providerHealth({
            tenantSlug: this.tenantSlug!, provider, operation: 'tts',
            success: false, latencyMs: null, errorCode: error instanceof Error ? error.message.slice(0, 120) : 'tts_error' }));
          if (!canSendAudio()) break;
          if (provider === "google") {
            googleAttemptMs = (googleAttemptMs ?? 0) + Date.now() - startedAt;
            if (error instanceof Error && error.message === "Google streaming TTS HTTP 429") {
              if (preview) audio.rateLimitedPreviewModel = model;
              this.googleRetryAt = Date.now() + GOOGLE_RATE_LIMIT_COOLDOWN_MS;
            }
          }
          console.warn(provider + " streaming unavailable", {
            model,
            partial: sentChunks > 0,
            reason: error instanceof Error ? error.message.slice(0, 100) : "unknown"
          });
          // After the first frame, another provider would repeat part of the reply.
          if (sentChunks > 0) return "partial";
        }
      }
      if (!canSendAudio()) return "interrupted";
      if (!streamOnly) {
        const speech = await voiceTrace.step("synthesize-speech", "span",
          () => this.synthesizeAgentSpeech(reply, googleFirst), {},
          result => ({ "langfuse.observation.metadata.audio_bytes": result?.audio.byteLength ?? 0,
            "langfuse.observation.metadata.tts_provider": result?.provider ?? "unavailable" }));
        const audioReadyAt = Date.now();
        if (this.activeConnection) await this.syncOperations(connection);
        if (!canSendAudio()) return "interrupted";
        if (speech) {
          forwardAudio(speech.audio, speech.provider, speech.provider === "library" ? "library" : "buffered",
            audioReadyAt, speech.provider === "google" ? speech.providerMs ?? null : null);
          audio.bytes += speech.audio.byteLength;
          this.sendAudioComplete(connection, audio, attemptLog);
          return "complete";
        }
      }
      return "unavailable";
    } catch {
      console.error("Voice TTS failed");
      return !canSendAudio() ? "interrupted" : audio.chunks ? "partial" : "unavailable";
    } finally {
      this.ctx.waitUntil(captureReady.then(() =>
        ttsCapture ? ttsCapture.persist().catch(()=>console.warn("TTS output archive unavailable")) : undefined));
    }
  }

  // Voice identity for the execution event, per provider. Never a credential.
  private ttsVoiceLabel(provider: TtsProviderId): string {
    if (provider === "gradium") return gradiumVoiceId(this.env);
    if (provider === "elevenlabs") return this.elevenLabsConfig?.voice_id ?? "";
    if (provider === "library") return "library";
    return this.env.GOOGLE_TTS_VOICE ?? "";
  }

  // The turn's audio outcome for Glass Box: provider, voice, execution mode,
  // duration from the provider's own timestamps when it reports them, and the
  // attempt trail. Holds no text, audio or credentials.
  private sendAudioComplete(connection: Connection, audio: VoicePlayback, attemptLog: string[]) {
    try {
      connection.send(JSON.stringify({
        type: "status", status: "audio_complete", ttsProvider: audio.provider ?? null,
        ttsVoice: audio.provider ? this.ttsVoiceLabel(audio.provider) : null,
        ttsExecution: "cloud", ttsExecutionMode: "cloud", ttsAttempts: [...attemptLog],
        ttsAudioMs: audio.durationMs ?? null
      }));
    } catch { /* the socket may have closed meanwhile; the call record keeps the outcome */ }
  }

  private async syncOperations(connection:Connection) {
    if(this.sessionClosed || !this.sessionId || !this.tenantSlug)return;
    const row=await this.env.DB.prepare(`SELECT coalesce(o.ai_paused,0) AS ai_paused,o.escalation_target,coalesce(o.revision,0) AS revision,a.expires_at
      FROM call_sessions s JOIN voice_admissions a ON a.session_id=s.id AND a.tenant_slug=s.tenant_slug
      LEFT JOIN call_operations o ON o.session_id=s.id AND o.tenant_slug=s.tenant_slug
      WHERE s.id=? AND s.tenant_slug=? AND a.state='connected'`).bind(this.sessionId,this.tenantSlug).first<{ai_paused:number;escalation_target:string|null;revision:number;expires_at:number}>();
    if(this.sessionClosed || this.activeConnection!==connection)return;
    if(!row || row.expires_at*1000<=Date.now()){
      this.aiPaused=true;connection.close(1000,'Call lease expired');await this.onClose(connection,1000,'usage_limit',true);return;
    }
    if(row.revision!==this.operationsRevision){this.operationsRevision=row.revision;this.operationsEpoch++;}
    if(this.handoffHoldRevision!==null && !row.ai_paused && row.revision>this.handoffHoldRevision)this.handoffHoldRevision=null;
    const next=Boolean(row.ai_paused) || this.handoffHoldRevision!==null;
    if(next)this.hadHumanHandoff=true;
    if(next===this.aiPaused)return;
    this.aiPaused=next;
    if(next){this.speechAbort?.abort();this.stopStt();}
    else {
      this.cmSession.handoff=null;this.cmSession.emergencyDetected=false;this.cmSession.endRequest=null;
      if(this.cmSession.state==='ENDED')this.cmSession.state='DATA_COLLECTION';
      await recordHandoffEvent({db:this.env.DB,tenantSlug:this.tenantSlug,sessionId:this.sessionId,stage:'returned_to_ai' as HandoffStage});
    }
    connection.send(JSON.stringify({type:'handoff',status:next?'human_required':'ai_resumed',target:next?row.escalation_target:null,auto_dial:false}));
    if(!next && (!this.contactPaused || this.contactPending?.phase==='resuming'))this.startStt(connection);
  }

  // The two-second poller refreshes operations anyway; a turn must not wait on
  // a slow D1 read for freshness it already has.
  private async syncOperationsBounded(connection: Connection): Promise<void> {
    await Promise.race([
      this.syncOperations(connection),
      new Promise<void>(resolve => setTimeout(resolve, 250)),
    ]);
  }

  private async synthesizeAgentSpeech(text: string, afterGoogleStream = false) {
    const cloudPrimary = !isLibraryOnly(this.env);
    // Library clips are not allowed to preempt the configured cloud provider.
    if (!cloudPrimary || afterGoogleStream) {
      const libraryClip = await libraryClipForSpeech(this.env, this.tenantSlug ?? "", this.sessionId ?? "", text, this.playedVoiceClips);
      if (libraryClip) {
        console.info("TTS provider result", {
          provider: libraryClip.provider,
          mimeType: libraryClip.mimeType,
          bytes: libraryClip.audio.byteLength,
          attempts: libraryClip.attempts
        });
        return { ...libraryClip, providerMs: null };
      }
    }
    if (isLibraryOnly(this.env)) return null;
    const config = this.elevenLabsConfig;
    const elevenLabsReady = Boolean(elevenLabsTtsKey(this.env) && config?.voice_id);
    const otherCloudReady = Boolean(this.env.GOOGLE_TTS_API_KEY?.trim()) ||
      Boolean(this.env.GRADIUM_API_KEY?.trim() && gradiumVoiceId(this.env));
    if (!elevenLabsReady && !otherCloudReady) throw new Error("HQ voice config is unavailable");
    const result = await synthesizeSpeech(
      {
        ELEVENLABS_TTS_ENABLED: elevenLabsReady ? this.env.ELEVENLABS_TTS_ENABLED : "false",
        ELEVENLABS_TTS_KEY: this.env.ELEVENLABS_TTS_KEY,
        ELEVENLABS_API_KEY: this.env.ELEVENLABS_API_KEY,
        GOOGLE_TTS_API_KEY: this.env.GOOGLE_TTS_API_KEY,
        GOOGLE_TTS_VOICE: this.env.GOOGLE_TTS_VOICE,
        GRADIUM_API_KEY: this.env.GRADIUM_API_KEY,
        GRADIUM_VOICE_ID: this.env.GRADIUM_VOICE_ID,
        GRADIUM_MODEL: this.env.GRADIUM_MODEL,
        GRADIUM_OUTPUT_FORMAT: this.env.GRADIUM_OUTPUT_FORMAT,
        TTS_PROVIDER: this.env.TTS_PROVIDER,
        TTS_FALLBACK_PROVIDER: this.env.TTS_FALLBACK_PROVIDER
      },
      { text, language: this.responseLanguage, voice: config ?? { voice_id: "", model_id: "", stability: 0.5, similarity_boost: 0.75, speed: 1 } },
      afterGoogleStream ? { afterGoogleStream, timeoutMs: BUFFERED_TTS_TIMEOUT_MS } : undefined
    );
    // Which provider actually spoke, and what the others said. Safe to log.
    console.info("TTS provider result", {
      provider: result.provider,
      mimeType: result.mimeType,
      bytes: result.audio.byteLength,
      attempts: result.attempts
    });
    return result;
  }

  private reviewedGuidance: string[] = [];

  private buildSystemPrompt(language: "ar" | "en") {
    const toolDeps = this.createToolDeps();
    const safeContext={...toolDeps.ctx,business:{...toolDeps.ctx.business,knowledge:this.tenantSlug === "mizan-hq" ? buildMizanHqFacts(this.env) : this.protect(toolDeps.ctx.business.knowledge ?? ""),hours:this.protect(toolDeps.ctx.business.hours ?? "")},callerPhone:null,caller:{firstName:null,title:null,gender:"unknown" as const,lastSummary:null,lastCallAt:null,email:null}};
    const active = this.intents.find(intent => intent.id === this.cmSession.intent);
    const known = Object.fromEntries(Object.entries(this.cmSession.slots).map(([key,slot]) => [key,{value:["name","phone","email"].includes(key) ? "[provided privately]" : this.protect(slot.value),confirmed:slot.confirmed}]));
    const actionContext = JSON.stringify({intent:this.cmSession.intent,known,
      missing:active?.action ? getMissingRequiredSlots(this.cmSession,active).map(slot=>({name:slot.name,label:slot.label})) : [],
      awaitingConfirmation:active?.action ? getAwaitingConfirmSlots(this.cmSession,active).map(slot=>slot.name) : [],
      actionStatus:this.cmSession.actionResult ? {recorded:this.cmSession.actionResult.ok,bookingConfirmed:this.cmSession.actionResult.bookingConfirmed===true} : null});
    const tools = this.sessionTools();
    const available = describeEnvironment(this.voiceEnvironment,tools);
    // The live protocol sends tool calls alone. Do not inject legacy descriptions that require scripted speech or personal slots.
    const schemas = JSON.stringify(tools.map(tool=>({name:tool.name,input:tool.input_schema})));
    const intentCatalog = JSON.stringify(this.intents.map(({id,label,action,slots})=>({id,label,action,fields:slots.filter(slot=>!["name","phone","email"].includes(slot.name)).map(({name,label,required})=>({name,label,required}))})));
    const restrictions = this.cellularGateway
      ? "This is a telephone call. No private form is available; do not request personal contact details or claim an operation was performed."
      : this.contactDeclined
      ? "Contact collection was deferred by the caller. Answer their questions; they can reopen the form themselves later."
      : "";
    return buildCoreVoicePrompt(safeContext, ["Transaction facts (not dialogue instructions): "+actionContext,available,"Supported intent meanings and non-private fields: "+intentCatalog,"Available tool schemas: "+schemas,restrictions,...(this.reviewedGuidance.length ? ["Reviewed operating guidance (owner-approved, applies to this business): "+this.reviewedGuidance.join(" | ")] : [])].join("\n"),language);
  }

  async onClose(_connection: Connection, _code: number, _reason: string, _wasClean: boolean) {
    if (this.activeConnection && this.activeConnection !== _connection) return;
    if (this.sessionClosed) return;
    this.sessionClosed = true;
    this.speechAbort?.abort();
    this.contactPending=null; this.contactPaused=true;
    if(this.operationsTimer)clearInterval(this.operationsTimer);this.operationsTimer=null;
    if (this.callTimer) clearTimeout(this.callTimer);
    this.callTimer = null;
    this.activeConnection = null;
    this.releaseCallKeepAlive?.();
    this.releaseCallKeepAlive = null;

    this.stopStt();

    if (!this.tenantSlug || !this.sessionId) return;

    // Speech accepted by STT but not yet answered when the call closed is
    // still part of the transcript: persist it as caller turns before the
    // session is finalized, in arrival order.
    for (const pending of this.pendingFinals.drain()) {
      if (this.cellularGateway) break;
      this.ctx.waitUntil(enqueueCallJob(this.env, {
        type: "record_turn",
        tenantSlug: this.tenantSlug,
        sessionId: this.sessionId,
        speaker: "caller",
        transcript: redactPII(pending.text),
        occurredAt: Math.floor(Date.now() / 1000),
        turnIndex: ++this.turnSequence
      }));
    }
    this.pendingFinals.clear();

    const endedAt = Math.floor(Date.now()/1000);
    const result = this.cmSession.actionResult;
    const intentResolved = result?.ok === true &&
      (this.cmSession.intent !== "book_appointment" || result.bookingConfirmed === true);
    const handedOff = this.hadHumanHandoff || Boolean(this.cmSession.handoff);
    const outcome: ConversationState["outcome"] = handedOff ? "handoff" :
      result?.ok || this.cmSession.endRequest ? "completed" : "caller_hung_up";
    const hasAssistantTurn = this.conversation.some(turn => turn.role === "assistant");
    const outcomeRecord: CallOutcome | undefined = hasAssistantTurn || this.cmSession.intent ? {
      intentId: this.cmSession.intent,
      intentResolved,
      handedOff,
      endReason: this.cellularGateway ? outcome : this.protect(this.cmSession.handoff?.reason ?? this.cmSession.endRequest?.reason ?? outcome),
      totalTurns: this.cmSession.totalTurns,
      honorificHits: this.metrics.honorificHits,
      msaHits: this.metrics.msaHits,
      llmErrors: this.metrics.llmErrors,
    } : undefined;
    const closeMessages: CallBackgroundMessage[] = [
      { type: "end_session", occurredAt: endedAt, tenantSlug: this.tenantSlug, sessionId: this.sessionId, outcome: outcomeRecord },
      { type: "record_usage", occurredAt: endedAt, tenantSlug: this.tenantSlug, sessionId: this.sessionId },
    ];
    // Begin durable staging before local settlement; a stalled DB settlement must not
    // prevent us from attempting the independent queue fallback.
    const pendingClose = Promise.all(closeMessages.map(message => enqueueCallJob(this.env,message)));
    this.ctx.waitUntil(pendingClose);
    try {
      await releaseVoiceCall(this.env.DB, this.tenantSlug, this.sessionId, endedAt);
      if (outcomeRecord) await updateCallSessionOutcome(this.env.DB, this.sessionId, this.tenantSlug, outcomeRecord, true);
      await settleCallContact(this.env.DB, this.tenantSlug, this.sessionId, this.env.CONTACT_ENC_KEY, endedAt);
    } catch {
      console.warn("Direct call settlement failed; attempting durable queue recovery");
    }
    const learningPolicy = await resolveLearningPolicy(this.env, this.tenantSlug);
    const observeLearning = learningPolicy.observation;
    await pendingClose;

    if (hasAssistantTurn && !this.cellularGateway) {
      const evalState: ConversationState = {
        callId: this.sessionId,
        tenantId: this.tenantSlug,
        caller: {
          phone: "",
          name: undefined,
          title: undefined,
          gender: this.personTitleContext.callerGender ?? "unknown",
          isReturning: this.callContext?.callerType === "returning_customer"
        },
        transcript: this.conversation.map((turn, idx) => ({
          idx,
          role: turn.role,
          content: this.protect(turn.content)
            .replace(/\b\d{14}\b/gu, "[رقم قومي]")
            .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[بريد إلكتروني]"),
          ts: this.callStartTime + idx * 1000
        })),
        outcome,
        intentId: this.cmSession.intent,
        intentResolved,
        handedOff,
        honorificHits: this.metrics.honorificHits,
        msaHits: this.metrics.msaHits,
        llmErrors: this.metrics.llmErrors
      };

      try {
        const evaluationTrace=VoiceTrace.start(this.env,this.sessionId,this.tenantSlug,"evaluate-call");
        let evaluation: ConversationEvaluation;
        try {evaluation=JSON.parse(this.protect(JSON.stringify(await evaluateCall(this.env.AI,this.env.PRIMARY_LLM,evalState,evaluationTrace,this.env))));}
        finally {await evaluationTrace.finish();}
        const storedEvaluation = observeLearning ? {...evaluation,candidate_learnings:[]} : evaluation;
        const evaluationWrite = this.env.DB.prepare(`INSERT INTO call_operations(session_id,tenant_slug,evaluation_json)
          VALUES(?,?,?) ON CONFLICT(session_id,tenant_slug) DO UPDATE SET evaluation_json=excluded.evaluation_json`)
          .bind(this.sessionId,this.tenantSlug,JSON.stringify(storedEvaluation));
        if (observeLearning) {
          try {
            const job = await stageLearningObservation(this.env,evaluationWrite,this.tenantSlug,this.sessionId,evaluation,learningPolicy);
            if (job) this.ctx.waitUntil(this.env.BACKGROUND_QUEUE.send(job).catch(() => {
              console.warn("Learning job pending scheduled recovery");
            }));
          } catch {
            console.error("Could not stage learning observation");
            await evaluationWrite.run();
          }
        } else {
          await evaluationWrite.run();
          await persistCallEvaluationAndLearnings(this.env.DB,this.sessionId,this.tenantSlug,evaluation);
        }
        await updateCallSessionOutcome(this.env.DB, this.sessionId, this.tenantSlug, {
          evaluationScore: evaluation.score_overall,
          summaryAr: evaluation.call_summary_ar ?? null,
        });
        console.info("Conversation evaluation saved", {
          sessionId: this.sessionId,
          state: this.cmSession.state,
          intent: this.cmSession.intent,
          score: evaluation.score_overall,
          learningCount: evaluation.candidate_learnings.length
        });
      } catch (error) {
        console.error("Conversation learning persistence failed");
      }
    }
  }
}

export { routeAgentRequest };
