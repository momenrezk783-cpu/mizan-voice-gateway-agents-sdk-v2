// ============================================================================
// ElevenLabs TTS adapter
// ============================================================================
// Behaviour is unchanged from the original in-agent implementation: the
// text-to-dialogue WebSocket for eleven_v4_turbo, the streaming HTTP endpoint
// for everything else, three retries on retryable status codes, and a hard
// twelve second ceiling per attempt.

import { receiveDialogueAudio, receiveHttpStreamAudio, synthesizeDialogueAudio } from "../elevenlabs-tts";
import type { TtsVoiceConfig } from "./types";
import { pcm16ToWav } from "./wav";

export interface ElevenLabsResult {
  audio: ArrayBuffer;
  mimeType: string;
}

export async function streamElevenLabsSpeech(
  text: string,
  apiKey: string,
  config: TtsVoiceConfig,
  language: "ar" | "en",
  firstAudioTimeoutMs: number,
  onAudio: (audio: ArrayBuffer) => void,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ bytes: number; chunks: number }> {
  const sampleRate = 24_000;
  const packetBytes = sampleRate * 2 / 5;
  let chunks = 0;
  let carry: number | undefined;
  const forwardPcm = (pcm: Uint8Array) => {
    if (carry !== undefined) {
      const aligned = new Uint8Array(pcm.length + 1);
      aligned[0] = carry;
      aligned.set(pcm, 1);
      pcm = aligned;
    }
    const alignedLength = pcm.length - pcm.length % 2;
    carry = alignedLength === pcm.length ? undefined : pcm[alignedLength];
    for (let offset = 0; offset < alignedLength; offset += packetBytes) {
      onAudio(pcm16ToWav(pcm.subarray(offset, Math.min(offset + packetBytes, alignedLength)), sampleRate));
      chunks++;
    }
  };
  const options = {
    outputFormat: "pcm_24000" as const,
    timeoutMs: 30_000,
    firstAudioTimeoutMs,
    signal,
    onChunk: forwardPcm,
  };
  // The dialogue WebSocket serves eleven_v4_turbo only; every other model
  // streams from the HTTP endpoint with the same PCM packetisation.
  const bytes = config.model_id === "eleven_v4_turbo"
    ? await receiveDialogueAudio(text, apiKey, config, language, options, fetcher)
    : await receiveHttpStreamAudio(text, apiKey, config, language, options, fetcher);
  if (carry !== undefined) throw new Error("ElevenLabs stream ended with an incomplete PCM sample");
  return { bytes, chunks };
}

export async function synthesizeElevenLabsSpeech(
  text: string,
  apiKey: string,
  config: TtsVoiceConfig,
  language: "ar" | "en",
  fetcher: typeof fetch = fetch,
  timeoutMs?: number
): Promise<ElevenLabsResult> {
  const key = (apiKey || "").trim();
  if (!key) throw new Error("ELEVENLABS_TTS_KEY is not configured");
  if (!config?.voice_id) throw new Error("ElevenLabs voice config is unavailable");

  if (config.model_id === "eleven_v4_turbo") {
    const audio = await synthesizeDialogueAudio(
      text,
      key,
      { voice_id: config.voice_id, model_id: config.model_id, stability: config.stability },
      language,
      fetcher,
      timeoutMs
    );
    return { audio, mimeType: "audio/mpeg" };
  }

  const endpoint = new URL(
    "https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(config.voice_id)
  );
  endpoint.searchParams.set("output_format", "mp3_44100_128");
  let lastError = "ElevenLabs request failed";

  const maxAttempts = timeoutMs === undefined ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs ?? 12000);
    let response: Response;
    try {
      response = await fetcher(endpoint.toString(), {
        method: "POST",
        headers: {
          "xi-api-key": key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text,
          model_id: config.model_id,
          language_code: language === "en" ? "en" : "ar",
          voice_settings: {
            stability: config.stability,
            similarity_boost: config.similarity_boost,
            speed: config.speed,
            use_speaker_boost: true,
          },
        }),
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timeout);
      lastError = "network request failed";
      if (attempt === maxAttempts) throw new Error("ElevenLabs network/timeout error: " + lastError);
      await new Promise((resolve) => setTimeout(resolve, attempt * 300));
      continue;
    }

    try {
      if (response.ok) {
        const contentType = response.headers.get("content-type") || "";
        if (contentType && !contentType.startsWith("audio/") && !contentType.includes("octet-stream")) {
          throw new Error("ElevenLabs returned unexpected content type");
        }
        const audio = await response.arrayBuffer();
        if (audio.byteLength < 100) throw new Error("ElevenLabs returned empty or incomplete MP3 audio");
        return { audio, mimeType: "audio/mpeg" };
      }
      await response.body?.cancel();
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
    lastError = "ElevenLabs HTTP " + response.status;
    const retryable =
      response.status === 429 ||
      response.status === 500 ||
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504;
    if (!retryable || attempt === maxAttempts) throw new Error(lastError);
    const retryAfter = Number(response.headers.get("retry-after") || 0);
    const delayMs = retryAfter > 0 ? Math.min(3000, Math.max(250, retryAfter * 1000)) : attempt * 400;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(lastError);
}
