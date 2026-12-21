// Eleven v4 Turbo uses Text to Dialogue WebSocket, not the HTTP TTS API.
// https://elevenlabs.io/docs/api-reference/text-to-dialogue/ttd-websocket
// Every other model streams from the plain HTTP endpoint:
// https://elevenlabs.io/docs/api-reference/text-to-speech/convert-as-stream
export interface DialogueVoiceConfig {
  voice_id: string;
  model_id: string;
  stability: number;
}

export interface StreamAudioOptions {
  outputFormat: "mp3_44100_128" | "pcm_24000";
  timeoutMs: number;
  firstAudioTimeoutMs?: number;
  signal?: AbortSignal;
  onChunk: (chunk: Uint8Array) => void;
}

// language_code is only accepted by the models that support it; the others
// auto-detect and a stray parameter is refused by the API.
const SUPPORTS_LANGUAGE_CODE = /^(eleven_(flash|turbo)_v2|eleven_v4)/u;

/**
 * Streams speech from POST /v1/text-to-speech/{voice_id}/stream and forwards
 * the body chunk by chunk. Same abort and timeout contract as the dialogue
 * WebSocket: an aborted signal rejects with the abort reason, and the
 * first-audio deadline clears once audio starts.
 */
export async function receiveHttpStreamAudio(
  text: string,
  apiKey: string,
  config: DialogueVoiceConfig & { similarity_boost?: number; speed?: number },
  language: "ar" | "en",
  options: StreamAudioOptions,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  if (!apiKey.trim()) throw new Error("ELEVENLABS_TTS_KEY secret is not configured");
  const endpoint = new URL("https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(config.voice_id) + "/stream");
  endpoint.searchParams.set("output_format", options.outputFormat);
  if (SUPPORTS_LANGUAGE_CODE.test(config.model_id)) endpoint.searchParams.set("language_code", language);
  const controller = new AbortController();
  const abort = (message: string) => controller.abort(new Error(message));
  const cancel = () => abort("ElevenLabs speech synthesis cancelled");
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const timeout = setTimeout(() => abort("ElevenLabs speech synthesis timed out"), options.timeoutMs);
  const firstAudioTimeout = options.firstAudioTimeoutMs === undefined ? undefined
    : setTimeout(() => abort("ElevenLabs stream timed out before first audio"), options.firstAudioTimeoutMs);

  try {
    const response = await fetcher(endpoint.toString(), {
      method: "POST",
      headers: { "xi-api-key": apiKey.trim(), "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        model_id: config.model_id,
        voice_settings: {
          stability: config.stability,
          similarity_boost: config.similarity_boost,
          speed: config.speed,
          use_speaker_boost: true,
        },
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      // Provider bodies can contain text or credentials: do not expose them.
      throw new Error(`ElevenLabs streaming TTS HTTP ${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("ElevenLabs returned no audio stream");
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        bytes += value.byteLength;
        if (bytes > 8 * 1024 * 1024) throw new Error("Audio limit exceeded");
        clearTimeout(firstAudioTimeout);
        options.onChunk(value);
      }
    } finally {
      try { await reader.cancel(); } catch { /* Already closed or aborted. */ }
    }
    if (bytes < 100) throw new Error("Incomplete audio");
    return bytes;
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    clearTimeout(firstAudioTimeout);
    clearTimeout(timeout);
  }
}

export async function synthesizeDialogueAudio(
  text: string,
  apiKey: string,
  config: DialogueVoiceConfig,
  language: "ar" | "en",
  fetcher: typeof fetch = fetch,
  timeoutMs = 12000
): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  const bytes = await receiveDialogueAudio(text, apiKey, config, language, {
    outputFormat: "mp3_44100_128",
    timeoutMs,
    onChunk: chunk => chunks.push(chunk),
  }, fetcher);
  const audio = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    audio.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return audio.buffer;
}

export async function receiveDialogueAudio(
  text: string,
  apiKey: string,
  config: DialogueVoiceConfig,
  language: "ar" | "en",
  options: StreamAudioOptions,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  if (!apiKey.trim()) throw new Error("ELEVENLABS_TTS_KEY secret is not configured");
  const endpoint = new URL("https://api.elevenlabs.io/v1/text-to-dialogue/stream-input");
  endpoint.searchParams.set("model_id", config.model_id);
  endpoint.searchParams.set("output_format", options.outputFormat);
  endpoint.searchParams.set("language_code", language);
  const controller = new AbortController();
  let socket: WebSocket | undefined;
  let rejectPending: ((error: Error) => void) | undefined;
  const abort = (message: string) => {
    const error = new Error(message);
    controller.abort(error);
    rejectPending?.(error);
  };
  const cancel = () => abort("ElevenLabs speech synthesis cancelled");
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const timeout = setTimeout(() => abort("ElevenLabs speech synthesis timed out"), options.timeoutMs);
  const firstAudioTimeout = options.firstAudioTimeoutMs === undefined ? undefined
    : setTimeout(() => abort("ElevenLabs stream timed out before first audio"), options.firstAudioTimeoutMs);

  try {
    const response = await fetcher(endpoint.toString(), {
      headers: { Upgrade: "websocket", "xi-api-key": apiKey.trim() },
      signal: controller.signal
    });
    if (response.status !== 101 || !response.webSocket) {
      await response.body?.cancel();
      // Provider bodies can contain text or credentials: do not expose them.
      throw new Error(`ElevenLabs WebSocket upgrade failed (HTTP ${response.status})`);
    }
    socket = response.webSocket;
    if (controller.signal.aborted) throw controller.signal.reason;
    const ws = socket;
    return await new Promise<number>((resolve, reject) => {
      let bytes = 0;
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      rejectPending = fail;
      ws.addEventListener("message", (event) => {
        if (settled || typeof event.data !== "string") return;
        try {
          const message = JSON.parse(event.data) as { audio?: string; is_final?: boolean; error?: string };
          if (message.error) {
            fail(new Error("ElevenLabs speech generation failed"));
            return;
          }
          if (message.audio) {
            const decoded = Uint8Array.from(atob(message.audio), (char) => char.charCodeAt(0));
            bytes += decoded.byteLength;
            if (bytes > 8 * 1024 * 1024) throw new Error("Audio limit exceeded");
            if (decoded.byteLength) {
              clearTimeout(firstAudioTimeout);
              options.onChunk(decoded);
            }
          }
          // is_final_audio_for_turn is not the end of the socket's closing flush.
          if (message.is_final) {
            if (bytes < 100) throw new Error("Incomplete audio");
            settled = true;
            resolve(bytes);
          }
        } catch {
          fail(new Error("ElevenLabs returned invalid or incomplete audio"));
        }
      });
      ws.addEventListener("error", () => fail(new Error("ElevenLabs WebSocket error")));
      ws.addEventListener("close", () => fail(new Error("ElevenLabs closed before audio completed")));
      ws.accept();
      // The dialogue protocol accepts stability; legacy speed/speaker-boost
      // settings are not supported by this model and must not be forwarded.
      ws.send(JSON.stringify({ voices: [config.voice_id], voice_settings: { stability: config.stability } }));
      ws.send(JSON.stringify({ inputs: [{ text, voice_id: config.voice_id }], close_socket: true }));
    });
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    clearTimeout(firstAudioTimeout);
    clearTimeout(timeout);
    try { socket?.close(1000, "Synthesis finished"); } catch { /* Already closed. */ }
  }
}
