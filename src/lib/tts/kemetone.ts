import { pcm16ToWav } from "./wav";
import { shapeKemetoneText } from "./kemetone-text";

export const KEMETONE_MODEL = "kemetone-onnx-int8-v1";
export const KEMETONE_BASE_URL = "https://mizan-egyptian-tts-10139126775.development.catalystappsail.com";
const MAX_BYTES = 8 * 1024 * 1024;
const workerFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

function resolveBaseUrl(baseUrl?: string): string {
  return (baseUrl?.trim() || KEMETONE_BASE_URL).replace(/\/+$/u, "");
}

// KemeTone has no Latin or numeric phoneme support. Preserve the existing
// multilingual provider for these replies rather than silently dropping words.
export function kemetoneCanSpeak(text: string, language: "ar" | "en"): boolean {
  const shaped = shapeKemetoneText(text);
  return language === "ar" && shaped.length <= 1200 &&
    /\p{Script=Arabic}/u.test(shaped) &&
    !/[\p{Script=Latin}\p{N}]/u.test(shaped) &&
    shaped.split(/(?<=[.!؟،؛\n])\s*/u).every(part => part.trim().replace(/[.!؟،؛]+$/u, "").length <= 180);
}

// A single request per admitted call: no perpetual keep-warm traffic.
export async function warmKemetone(
  fetcherOrOptions: typeof fetch | { fetcher?: typeof fetch; baseUrl?: string } = workerFetch,
  baseUrl?: string
): Promise<void> {
  const fetcher = typeof fetcherOrOptions === "function" ? fetcherOrOptions : (fetcherOrOptions.fetcher ?? workerFetch);
  const resolvedBase = typeof fetcherOrOptions === "function" ? baseUrl : fetcherOrOptions.baseUrl;
  try {
    const res = await fetcher(resolveBaseUrl(resolvedBase) + "/health", { signal: AbortSignal.timeout(8000), redirect: "error" });
    await res.body?.cancel();
  } catch { /* cold start is best-effort */ }
}

export async function streamKemetoneSpeech(
  text: string,
  apiKey: string,
  options: { firstAudioTimeoutMs: number; timeoutMs: number; idleTimeoutMs?: number; signal?: AbortSignal; baseUrl?: string },
  onAudio: (wav: ArrayBuffer) => void | Promise<void>,
  fetcher: typeof fetch = workerFetch
): Promise<{bytes: number; chunks: number}> {
  const shaped = shapeKemetoneText(text);
  if (!apiKey.trim() || !kemetoneCanSpeak(shaped,"ar")) throw new Error("KemeTone unavailable for this text");
  const base = resolveBaseUrl(options.baseUrl);
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal,controller.signal]) : controller.signal;
  const totalTimer = setTimeout(() => controller.abort(), options.timeoutMs);
  let timeoutPhase = "first audio";
  const firstTimer = setTimeout(() => controller.abort(), options.firstAudioTimeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { timeoutPhase = "audio stalled"; controller.abort(); }, options.idleTimeoutMs ?? 15000);
  };
  let bytes = 0, chunks = 0, carry: number | undefined;
  try {
    const requestAudio = () => fetcher(base + "/v1/tts", {
      method:"POST", redirect:"error", signal,
      headers: {"Content-Type":"application/json","Accept":"application/octet-stream","Authorization":"Bearer "+apiKey.trim()},
      body:JSON.stringify({text: shaped,stream:true})
    });
    let res = await requestAudio();
    // AppSail can answer 503 while loading weights. Retry only before any PCM
    // is emitted, with the original first-audio deadline still in force.
    for (let retry = 0; res.status === 503 && retry < 3; retry++) {
      await res.body?.cancel();
      if (signal.aborted) throw new Error("KemeTone interrupted");
      await new Promise<void>((resolve, reject) => {
        const aborted = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", aborted); resolve(); }, 1000 * (retry + 1));
        signal.addEventListener("abort", aborted, {once:true});
        if (signal.aborted) aborted();
      });
      res = await requestAudio();
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error("KemeTone HTTP "+res.status);
    }
    if (res.headers.get("content-type")?.split(";")[0] !== "application/octet-stream" ||
      res.headers.get("x-audio-sample-rate") !== "24000" ||
      res.headers.get("x-audio-channels") !== "1" ||
      res.headers.get("x-audio-format") !== "pcm_s16le") {
      await res.body.cancel();
      throw new Error("KemeTone invalid audio format");
    }
    const reader = res.body.getReader();
    try {
      while (true) {
        const {value,done} = await reader.read();
        if (done) break;
        if (signal.aborted) throw new Error("KemeTone interrupted");
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) throw new Error("KemeTone audio limit exceeded");
        let data = value;
        if (carry !== undefined) {
          data = new Uint8Array(value.byteLength+1);
          data[0]=carry;
          data.set(value,1);
          carry=undefined;
        }
        if (data.length % 2) {
          carry=data[data.length-1];
          data=data.subarray(0,data.length-1);
        }
        if (!data.length) continue;
        clearTimeout(firstTimer);
        timeoutPhase = "completion";
        resetIdle();
        for (let offset=0;offset<data.length;offset+=9600) {
          if (signal.aborted) throw new Error("KemeTone interrupted");
          await onAudio(pcm16ToWav(data.subarray(offset,offset+9600),24000));
          chunks++;
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (carry !== undefined || !chunks) throw new Error("KemeTone incomplete audio");
    return {bytes,chunks};
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (signal.aborted) throw new Error("KemeTone timed out (" + timeoutPhase + ")");
    if (error instanceof Error && error.message.startsWith("KemeTone ")) throw error;
    throw new Error("KemeTone network or audio error");
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(firstTimer);
    clearTimeout(idleTimer);
    controller.abort();
  }
}
