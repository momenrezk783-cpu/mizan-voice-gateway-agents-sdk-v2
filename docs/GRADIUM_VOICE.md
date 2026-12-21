# Gradium voice integration

Gradium is a voice infrastructure provider for Mizan: cloud TTS (and STT) over
`wss://api.gradium.ai/api/speech/tts`. Mizan stays the product; Gradium only
speaks. This document records what was integrated, how it is configured, what
was actually measured, and what is still blocked.

Official references: <https://docs.gradium.ai/guides/text-to-speech>,
<https://docs.gradium.ai/api-reference/endpoint/tts-websocket>,
<https://github.com/gradium-ai/xn-ptts>.

## Architecture map (as found)

- **TTS contract**: `src/lib/tts/types.ts` (`TtsProviderId`, `TtsEnv`,
  `TtsRequest`, `TtsResult`). Providers are function modules, not classes.
- **Selection and failover**: `src/lib/tts/index.ts` (`resolveProviderOrder`,
  `synthesizeSpeech`). `TTS_PROVIDER` / `TTS_FALLBACK_PROVIDER` override the
  order; providers without credentials are skipped.
- **Adapters**: ElevenLabs (`src/lib/tts/elevenlabs.ts`), Google
  (`src/lib/tts/google.ts`), library
  clips (`src/lib/clips/`).
- **Streaming playback**: `src/agent.ts` `playVoicePart`, which tries
  providers in order under a recovery budget and forwards WAV packets to the
  caller through the voice WebSocket.
- **STT**: Deepgram only (`src/lib/deepgram-stt.ts`).
- **Session runtime**: the Agents SDK Durable Object `MizanVoiceAgent`
  (`src/agent.ts`), routed from `src/index.ts`.
- **Secrets**: Worker secrets (`wrangler.toml` inventory comment), read as
  `env.*` in `src/agent.ts`.
- **Glass Box**: `src/lib/glassbox*.ts` plus the `status` events sent on the
  voice socket and the `VOICE_METRICS` Analytics Engine datapoints.
- **Mobile gateway**: `/workspace/mizan-mobile-gateway` connects to the Worker
  over WebSocket; it holds no third-party voice keys and plays every WAV packet
  it receives (`AudioPacketDecoder` → resampler → call audio).

## What was added

| File | Change |
| --- | --- |
| `src/lib/tts/gradium.ts` | Gradium TTS adapter: streaming WAV packets, timestamps, timeouts, abort, multiplex-ready |
| `src/lib/tts/types.ts` | `gradium` provider id and `GRADIUM_*` env fields |
| `src/lib/tts/index.ts` | Gradium in the provider order and the buffered dispatch |
| `src/agent.ts` | Gradium streaming attempt, Glass Box voice/execution/attempt fields, audio-complete event |
| `src/lib/runtime-config.ts` | `GRADIUM_API_KEY` redaction |
| `tests/gradium-provider.test.mjs` | Focused unit tests (protocol, ordering, secret hygiene) |
| `tests/gradium-live.test.mjs` | Live tests, skipped without a key |
| `scripts/eval-gradium-arabic.mjs` | Egyptian Arabic evaluation suite |

The Gradium adapter accepts only mono 16-bit PCM output formats
(`pcm_8000`…`pcm_48000`, default `pcm_24000`) because each chunk is handed to
the caller as an independent WAV packet that the browser and the Android
gateway decode one by one. `opus`, `wav` and telephony formats are refused
with a clear error rather than played wrong.

## Configuration

`provider: gradium`, `voice_id` configurable, Arabic by default, streaming on,
fallback to an existing provider:

```
TTS_PROVIDER=gradium
TTS_FALLBACK_PROVIDER=google   # or elevenlabs, whichever is configured
GRADIUM_VOICE_ID=<ar-eg voice id>   # one voice for Arabic and English
GRADIUM_MODEL=default
GRADIUM_OUTPUT_FORMAT=pcm_24000
```

Without `TTS_PROVIDER`, the order stays exactly what it was before Gradium
existed (Google first when its key is present, else ElevenLabs), with Gradium
appended as an extra fallback when configured.

### Voices

No voice ID is hardcoded. The Egyptian Arabic voices were verified live
against `GET /voices?include_catalog=true&language=ar` on 2026-12-13
(90 Arabic catalog voices; 33 with locale `ar-eg`), for example Amr
`OBGuDWadgJGq6KaG`, Marwa `g8r0HkpL7kOaZAU8`, Salma `oa0IHfPThIZ18V6z`, Habiba
`hSN9qdGxmFAJqxi6`. The catalog is the source of truth; pick from it in Studio
or with the API and put the ID in `GRADIUM_VOICE_ID`.

One voice is used for the whole conversation, English included: the Egyptian
Arabic voice speaks English when needed. There is deliberately no second
English voice, because a language misdetection (for example Deepgram reading
one English-looking word inside Arabic speech) would otherwise switch voices
mid-call and sound like a different speaker.

## Cloudflare secret names

Set with `wrangler secret put`, on the Worker (never in `wrangler.toml`,
Android, the browser or an agent prompt):

- `GRADIUM_API_KEY` (required)
- `GRADIUM_VOICE_ID` (or a `[vars]` entry: it is not a credential)

`TTS_PROVIDER`, `TTS_FALLBACK_PROVIDER`, `GRADIUM_MODEL` and
`GRADIUM_OUTPUT_FORMAT` are ordinary variables.

The Android gateway never receives the key: it talks to the Worker, which
talks to Gradium. Short-lived direct client connections (Gradium's browser
token flow) are not used; nothing in Mizan needs them today.

## Privacy

- Caller microphone audio is not stored: it is streamed to STT and dropped.
- Generated audio is not archived by default: the existing Glass Box TTS clip
  capture only runs when `AUDIO_BUCKET` is bound, and it is policy-controlled.
- Glass Box execution events carry provider, voice, mode, timing and outcome
  only: no text, no audio, no credentials.
- Provider errors are sanitized: the API key and long tokens are redacted.

## Verification (actual results)

Environment: Android/PRoot Alpine aarch64, Node 24, 2026-12-13.

- `npm run test:gradium` (unit, no network): 15/15 passed.
- Live tests with a real key and the ar-eg voice Amr:
  authentication 200, Egyptian Arabic TTS streamed audio with timestamps,
  interruption stopped the stream: 3/3 passed.
- `eval:gradium:ar` (live, voice picked from the catalog): 9/9 checks passed.
  TTFA 282–571 ms; audio 0.55–27.8 s; timestamp word coverage 1.0 for every
  prompt, including mixed Arabic/English, names, phone numbers, addresses,
  prices, dates and a long response.

Dialect quality is **not** graded by these numbers. The suite reports what is
measurable and writes audio for a human listener; Egyptian naturalness must be
judged by listening, not by the fact that Arabic is supported.

## Mobile gateway compatibility

No Android change was needed. The gateway decodes each WAV packet
independently (`WavDecoder` in `AudioPacketDecoder.kt`), resamples to the call
rate and plays it; Gradium packets are exactly that shape (mono PCM16 WAV,
24 kHz by default). The key stays on the Worker, and the existing call
lifecycle, reconnection and handoff code is untouched. The Android module is
present but not yet wired into `GatewayRuntime` in the app (pre-existing).
