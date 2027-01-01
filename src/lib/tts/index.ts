// ============================================================================
// Speech synthesis — provider selection and failover
// ============================================================================
// The agent calls synthesizeSpeech() and never names a vendor. Providers are
// tried in order; a failure on one falls through to the next, so a spent
// balance or a revoked key degrades the voice instead of silencing the call.
//
// Selection order:
//   1. TTS_PROVIDER              (optional env var, forces the first provider)
//   2. otherwise ElevenLabs, then Google, then Gradium
//   3. TTS_FALLBACK_PROVIDER     (optional env var, forces the second provider)
//   4. otherwise the next provider in priority order
//
// A provider with no configured key is skipped, so adding GOOGLE_TTS_API_KEY as
// a secret is enough to gain automatic failover — no config edit, no redeploy
// of application code.

import { synthesizeElevenLabsSpeech } from "./elevenlabs";
export { streamElevenLabsSpeech } from "./elevenlabs";
import { synthesizeGoogleSpeech } from "./google";
export { DEFAULT_GOOGLE_TTS_MODEL, FALLBACK_GOOGLE_TTS_MODEL, GOOGLE_CHIRP_TTS_MODEL, streamGoogleSpeech } from "./google";
import { fetchGradiumConnect, synthesizeGradiumSpeech } from "./gradium";
export { GRADIUM_DEFAULT_MODEL, GRADIUM_DEFAULT_OUTPUT_FORMAT, GRADIUM_PCM_SAMPLE_RATES, GRADIUM_TTS_URL, fetchGradiumConnect, nodeGradiumConnect, streamGradiumSpeech, synthesizeGradiumSpeech } from "./gradium";
import type { TtsAttempt, TtsEnv, TtsProviderId, TtsRequest, TtsResult } from "./types";

export type { TtsAttempt, TtsEnv, TtsProviderId, TtsRequest, TtsResult, TtsVoiceConfig } from "./types";
export { pcm16ToWav, parsePcmSampleRate } from "./wav";

const PROVIDERS: TtsProviderId[] = ["elevenlabs", "google", "gradium"];

function asProvider(value: string | undefined): TtsProviderId | null {
  const normalized = (value || "").trim().toLowerCase();
  if (!normalized) return null;
  return PROVIDERS.includes(normalized as TtsProviderId) ? (normalized as TtsProviderId) : null;
}

export function elevenLabsTtsKey(env: TtsEnv): string {
  if (env.ELEVENLABS_TTS_ENABLED?.trim().toLowerCase() === "false") return "";
  return env.ELEVENLABS_TTS_KEY?.trim() || env.ELEVENLABS_API_KEY?.trim() || "";
}

// One voice for the whole conversation: the Egyptian Arabic voice speaks
// English too when needed. Switching voices on a detected language change
// (Deepgram can misread a word) makes the same caller hear two speakers.
export function gradiumVoiceId(env: TtsEnv): string {
  return env.GRADIUM_VOICE_ID?.trim() || "";
}

function hasCredentials(provider: TtsProviderId, env: TtsEnv): boolean {
  if (provider === "elevenlabs") {
    return Boolean(elevenLabsTtsKey(env));
  }
  if (provider === "gradium") {
    return Boolean(env.GRADIUM_API_KEY?.trim() && gradiumVoiceId(env));
  }
  return Boolean((env.GOOGLE_TTS_API_KEY || "").trim());
}

export function isLibraryOnly(env: TtsEnv): boolean {
  return env.TTS_PROVIDER?.trim().toLowerCase() === "library" ||
    !PROVIDERS.some(provider => hasCredentials(provider, env));
}

/**
 * The provider order for this environment. Exported so tests and diagnostics can
 * show what would be tried without making a request.
 *
 * Default priority is ElevenLabs, then Google, then Gradium; TTS_PROVIDER and
 * TTS_FALLBACK_PROVIDER can move a provider to the front or second slot.
 */
export function resolveProviderOrder(env: TtsEnv): TtsProviderId[] {
  const allowed = env.ELEVENLABS_TTS_ENABLED?.trim().toLowerCase() === "false"
    ? PROVIDERS.filter(provider => provider !== "elevenlabs")
    : PROVIDERS;
  // Rank first among providers that actually have credentials, so an
  // unconfigured provider cannot silently demote the fallback into primary
  // (the regression: with only Google+Gradium keys and
  // TTS_FALLBACK_PROVIDER=gradium, dropping the keyless ElevenLabs from the
  // front made Gradium primary instead of secondary).
  const rankedAll = allowed.filter(provider => hasCredentials(provider, env));
  const ranked = rankedAll.length > 0 ? rankedAll : allowed;
  const forced = ranked.find(provider => provider === asProvider(env.TTS_PROVIDER));
  const primary = forced ?? ranked[0];
  const forcedFallback = ranked.find(provider => provider === asProvider(env.TTS_FALLBACK_PROVIDER));
  const secondary = forcedFallback && forcedFallback !== primary
    ? forcedFallback
    : ranked.find(provider => provider !== primary);

  const ordered = [primary, secondary, ...ranked].filter(
    (provider, index, list) => Boolean(provider) && ranked.includes(provider!) && list.indexOf(provider) === index
  ) as TtsProviderId[];

  // When nothing is configured, keep the order so the thrown error names a provider.
  return ordered;
}

/** Shorten a provider error to something safe to log: no keys, no bodies. */
function safeReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/[A-Za-z0-9_-]{32,}/gu, "[redacted]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 160);
}

async function callProvider(
  provider: TtsProviderId,
  env: TtsEnv,
  request: TtsRequest,
  fetcher: typeof fetch,
  timeoutMs?: number
): Promise<{ audio: ArrayBuffer; mimeType: string }> {
  if (provider === "elevenlabs") {
    const key = elevenLabsTtsKey(env);
    return await synthesizeElevenLabsSpeech(request.text, key, request.voice, request.language, fetcher, timeoutMs);
  }
  if (provider === "gradium") {
    return await synthesizeGradiumSpeech(
      request.text,
      env.GRADIUM_API_KEY || "",
      {
        voiceId: gradiumVoiceId(env),
        model: env.GRADIUM_MODEL,
        outputFormat: env.GRADIUM_OUTPUT_FORMAT,
        timeoutMs,
      },
      fetchGradiumConnect(fetcher)
    );
  }
  return await synthesizeGoogleSpeech(
    request.text,
    env.GOOGLE_TTS_API_KEY || "",
    { language: request.language, voiceName: env.GOOGLE_TTS_VOICE, timeoutMs },
    fetcher
  );
}

/**
 * Synthesise `request.text` using the first provider that succeeds.
 *
 * Always returns the attempt log alongside the audio, so the caller can record
 * which provider actually spoke and why the others did not.
 */
export async function synthesizeSpeech(
  env: TtsEnv,
  request: TtsRequest,
  deps: { fetcher?: typeof fetch; afterGoogleStream?: boolean; timeoutMs?: number } = {}
): Promise<TtsResult> {
  const fetcher = deps.fetcher ?? fetch;
  const text = (request.text || "").trim();
  if (!text) throw new Error("synthesizeSpeech received empty text");

  const order = resolveProviderOrder(env);
  // Try the independent provider first after a failed Google stream.
  if (deps.afterGoogleStream && order[0] === "google" && order.length > 1) {
    order.reverse();
  }
  const attempts: TtsAttempt[] = [];
  const deadline = deps.timeoutMs === undefined ? undefined : Date.now() + deps.timeoutMs;
  let lastError: unknown = null;

  for (const provider of order) {
    const remaining = deadline === undefined ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) break;
    const timeoutMs = remaining !== undefined && deps.afterGoogleStream && provider !== "google" && order.length > 1
      ? Math.min(3_000, remaining)
      : remaining;
    try {
      const startedAt = Date.now();
      const result = await callProvider(provider, env, { ...request, text }, fetcher, timeoutMs);
      attempts.push({ provider, ok: true });
      return { ...result, provider, attempts, providerMs: Date.now() - startedAt };
    } catch (error) {
      lastError = error;
      attempts.push({ provider, ok: false, reason: safeReason(error) });
    }
  }

  const summary = attempts.map((attempt) => `${attempt.provider}: ${attempt.reason}`).join(" | ");
  const failure = new Error("All TTS providers failed: " + summary);
  (failure as Error & { attempts?: TtsAttempt[] }).attempts = attempts;
  (failure as Error & { cause?: unknown }).cause = lastError;
  throw failure;
}
