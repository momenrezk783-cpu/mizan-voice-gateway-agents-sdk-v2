# Mizan Voice Gateway

A multi-tenant voice agent for **Egyptian Arabic** phone-style conversations, running entirely on
Cloudflare Workers and Durable Objects. Each call is a stateful agent that listens, understands,
books or escalates, and speaks back — with tenant isolation enforced from a signed session, not
from a URL parameter.

Live deployment: [www.mizanconsult.com](https://www.mizanconsult.com)

> The agent speaks **Egyptian colloquial Arabic**, not Modern Standard Arabic. That constraint is
> enforced in code (dialect guards, honorific stripping, MSA detection), not just in the prompt.

---

## What it actually is

This is a **production application**, not a general-purpose SDK. It runs one business
(Mizan Consult) and onboards additional tenants through its own admin API. There is no
plugin system, no npm package, and no drop-in library.

If you are looking for a reusable voice-agent toolkit, this repo is a worked example of one
approach — read it, borrow from it, but expect to change the Arabic-specific layers.

---

## Architecture

```
Browser (AudioWorklet, 16 kHz mono linear16 PCM)
   │  WebSocket  /agents/mizan-voice-agent/:slug?session_id=…
   ▼
Worker (src/index.ts)  ── validates single-use signed call ticket
   │
   ▼
MizanVoiceAgent  (Durable Object, one instance per call: "<slug>:<sessionId>")
   │
   ├─ Deepgram nova-3 streaming STT   (ar, endpointing 300 ms, utterance end 1000 ms)
   ├─ Conversation Manager            (state machine, slot filling, confirmation guards)
   ├─ Workers AI LLM                  (primary + fallback, non-streaming generateText)
   └─ Google TTS                      (streaming PCM → WAV packets, with buffered fallback)
   │
   ▼
D1 (tenants, sessions, turns, CRM)  ·  KV (tenant config cache)
Queue (non-blocking turn writes)    ·  Analytics Engine (per-tenant latency)
```

**Turn lifecycle:** audio → Deepgram final transcript → conversation manager ingestion →
LLM reply → output guard (dialect, honorifics, false-claim blocking) → TTS → browser playback.

---

## Requirements

| Resource | Purpose |
|---|---|
| D1 `mizan-portal-db` | tenants, call sessions, turns, CRM, usage |
| KV `TENANT_CONFIG` | tenant configuration cache |
| Durable Object `MizanVoiceAgent` (SQLite) | one instance per call |
| Queue `mizan-background` | async turn recording, session finalisation |
| Analytics Engine `mizan_voice_latency` | optional per-tenant latency metrics; unbound in production (no entitlement), latency analytics fall back to `voice_audio_measurements` |
| Workers AI binding `AI` | LLM inference |

Local tooling runs on **Node.js 24** (the version this repository is developed and tested with).
The focused tests use `node:sqlite`, which needs Node >= 22.5, and Node's built-in TypeScript
type stripping.

### Secrets

| Secret | Required | Purpose |
|---|---|---|
| `SESSION_SECRET` | ✅ | HMAC-SHA256 session tokens + signed call tickets |
| `CONTACT_ENC_KEY` | ✅ | AES-GCM encryption for caller PII |
| `ADMIN_PASSKEY_HASH` | documented | Super-admin passkey; not currently enforced by application code (super-admin authorization is the database-backed session role) |
| `DEEPGRAM_API_KEY` | ✅ | Streaming speech recognition |
| `GOOGLE_TTS_API_KEY` | Google path | Gemini speech synthesis |
| `ELEVENLABS_TTS_KEY` | ElevenLabs path | Alternative speech synthesis |
| `LANGFUSE_PUBLIC_KEY` / `_SECRET_KEY` / `_BASE_URL` | optional | Turn tracing (disabled until all three are set) |

The complete variable inventory (required, optional, development, preview and production-only
names, without values) is in [docs/RUNTIME-CONFIG.md](docs/RUNTIME-CONFIG.md).

Live voice requires Deepgram and a configured TTS provider. Set `TTS_PROVIDER` to select the
primary provider explicitly. By default, Google is preferred when its key is present.


### Optional Google Cloud Chirp 3 service

The production configuration uses Gemini Flash-Lite and gives it up to two seconds to deliver its first audio before trying Gemini Flash. Set `ELEVENLABS_TTS_ENABLED` to `"true"` in an environment with an active ElevenLabs account to include it in failover.

The optional Python 3.11+ service in `services/chirp-tts` runs on Uvicorn and converts Google Cloud Chirp 3 HD's gRPC stream to 24 kHz mono PCM over HTTPS. Deploy it as a separate ASGI service with Google Application Default Credentials for a project with the Cloud Text-to-Speech API enabled.

```bash
cd services/chirp-tts
python -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Set `MIZAN_CHIRP_TOKEN` in the Python service environment before starting Uvicorn. Use an independently generated secret of at least 32 ASCII characters. Configure the Worker with the same `MIZAN_CHIRP_TOKEN` secret and set `GOOGLE_CHIRP_URL` to the full HTTPS endpoint ending in `/v1/speech`. With both bindings present in streaming-only mode, the Worker tries Chirp first and uses the usual Gemini and ElevenLabs fallback if Chirp fails before sending audio. The separate service has a `GET /healthz` endpoint. Keep the Uvicorn listener behind the hosting service's HTTPS ingress.

Set `GOOGLE_TTS_ENDPOINT` to test a supported Google Cloud regional endpoint. The optional `GOOGLE_CHIRP_AR_VOICE` and `GOOGLE_CHIRP_EN_VOICE` override the default Kore voices for generic Arabic and US English. Evaluate Egyptian Arabic pronunciation and time to first audio on representative calls before enabling Chirp on the production Worker. The existing Gemini path applies explicit Cairo Egyptian styling.

---

## Setup

```bash
npm ci
npx wrangler types

# create resources (names in wrangler.toml must match)
npx wrangler d1 create mizan-portal-db
npx wrangler kv namespace create TENANT_CONFIG
npx wrangler queues create mizan-background

# schema + additive migrations, in order (guarded runner; local by default)
node scripts/db.mjs apply-all --local
# a remote/production target additionally requires --remote --production
# and MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1; see docs/DATABASE.md

# secrets
npx wrangler secret put SESSION_SECRET
npx wrangler secret put CONTACT_ENC_KEY
npx wrangler secret put ADMIN_PASSKEY_HASH
npx wrangler secret put DEEPGRAM_API_KEY
npx wrangler secret put ELEVENLABS_TTS_KEY
npx wrangler secret put ZOHO_SMTP_PASSWORD
```

`wrangler.toml` in this repo contains the **live production bindings**. Treat it as the deployed
configuration, not as a template. For a separate environment, copy
`wrangler.staging.example.toml` → `wrangler.staging.toml` (git-ignored) and fill in isolated
resource IDs.

---

## Local development

```bash
npm run dev          # wrangler dev
npm run typecheck    # tsc --noEmit
npm run build        # Wrangler dry-run against the real production config
npm run assets:check # optional public/embedded asset consistency check
```

### Release validation

The owner retired the previous automated test suite on 2026-12-09. Git history retains the old files; they are not active requirements. CI checks the production Wrangler bundle without deploying or contacting production during validation. The production release job retains the read-only schema readiness check and the actual Wrangler deployment. Cloudflare Workers Builds may also deploy directly through its existing integration.

A successful build is not proof of a working call, integration, payment or customer journey. Verify actual functionality with authorized accounts and measured outcomes. New targeted tests should address concrete defects or measurable product requirements, rather than exact dialogue or marketing text. Do not make new tests deployment blockers without owner approval.

---

## Security posture

- **Tenant scoping from the session.** `/api/client/*` derives the tenant from the signed session
  cookie. No tenant identifier is ever read from a query string.
- **Single-use signed call tickets.** A voice WebSocket requires a ticket minted by
  `POST /api/voice/token`, bound to slug + session + origin, claimed once before the upgrade.
- **CSRF defence.** Cookie-authenticated writes must carry `Origin` equal to the request origin.
- **Sessions.** `__Host-` cookie, HttpOnly, Secure, SameSite=Strict, HMAC-SHA256, claim validation
  (issued-at, expiry, role, tenant).
- **Passwords.** PBKDF2-SHA256, 100 000 iterations.
- **Caller PII.** AES-GCM encrypted at rest; redacted before queue writes; masked before any
  provider request.
- **Abuse limits.** Login throttling, per-IP voice reservation keys, `max_concurrent_sessions`,
  and monthly usage reservations per tenant.

Known gaps, stated plainly: no independent penetration test, no measured concurrent-call load
test, and no per-tenant rate limit on the LLM path.

---

## Not included

- **Telephony / SIP.** `src/lib/telephony/` is a lab-only BYON adapter. It is not a working SIP
  trunk, and `release.config.json` keeps `sip: false`.
- **Payments and invoicing.** `/api/client/billing/usage` reports estimated consumption only.
  `release.config.json` keeps `billing: false`; no charge is ever created.

## Voice latency

- Open a call link with `?debug=latency` to see server time to first audio, total LLM generation
  time, first Google audio, elapsed synthesis time, and estimated browser playback delay.
  Server turn timing begins when the final transcript is handled. Browser delay starts
  when the first binary packet arrives.
- In Analytics Engine, `mizan_voice_latency` rows with `blob3 = 'turn_to_audio'` store milliseconds
  in `double1` through `double5` in this order: server time to first audio, LLM generation, synthesis
  including failover, first Google audio, and failed Google stream attempt. A value of `-1`
  means the stage was absent. New rows include the successful provider in `blob4` and the
  synthesis mode in `blob5` (`streaming`, `buffered`, or `library`).
- Production sets `TTS_STREAM_ONLY = "true"`. Streaming audio starts playing from the first
  WAV packet and the call page keeps routine activity in its microphone visualizer. If the
  stream is unavailable or incomplete, the caller sees a retry message. Diagnostic deployments
  may omit this flag to use the clip and buffered-provider fallbacks.
- A turn that produces no audio at all is never left silent. The worker sends the reply text as
  `localCue` on the `audio_unavailable` status and the call page speaks it with the phone's own
  voice, preferring an on-device voice in the caller's language. The cue is trimmed to one short
  answer (~280 characters), because a device voice reading a long paragraph is worse than a short
  one. This is the free-tier safety net: when Google refuses the request, the caller still hears
  an answer instead of silence.
- Caller break-in is opt-in per visit with `?gate=1` on the call page (`&gateThr=1200` raises the
  loudness floor). While the agent speaks, microphone frames are deliberately not sent upstream,
  so a caller who starts talking loses their opening words. With the gate on, the page keeps the
  last ~512 ms in memory, and when loudness stays above the floor for three consecutive frames
  (~192 ms) it stops playback, tells the worker to abort the reply, and sends the kept frames so
  the first syllable is not lost. It is off by default: on a phone speaker the echo canceller can
  leak, and a leaking gate makes the agent interrupt itself.
- Production prefers `gemini-3.8-flash-lite-tts` through the stateless
  [Google Interactions streaming API](https://aistudio.google.com/docs/speech-generation).
  If the stream fails before audio begins, Gemini 3.8 Flash can stream the approved reply.
  The current production configuration sets `ELEVENLABS_TTS_ENABLED = "false"`. Startup attempts share a 12-second
  budget. An interrupted stream retains the audio already delivered and shows a retry message.

---

## Repository layout

```
src/
  index.ts                     Worker entry: routing, portal API, admin API, queue, cron
  agent.ts                     MizanVoiceAgent — STT → manager → LLM → TTS
  lib/
    conversation-manager/      state machine, guards, prompt, evaluator, DB writes
    deepgram-stt.ts            streaming recognition
    elevenlabs-tts.ts          speech synthesis
    tenant.ts  auth.ts  crypto.ts  private-contact.ts  voice-access.ts
public/                        static pages, portal UI, voice page assets
docs/                          internal engineering notes and history
```

Operational references: [docs/OPERATIONS.md](docs/OPERATIONS.md) (checks, migration status,
service availability, authorization), [docs/DATABASE.md](docs/DATABASE.md) (authoritative
migration sequence), [docs/RUNTIME-CONFIG.md](docs/RUNTIME-CONFIG.md) (bindings),
[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) (external integrations setup/API) and
[docs/INTEGRATION-INTERFACES.md](docs/INTEGRATION-INTERFACES.md) (stable interfaces for other
workstreams).

`docs/` holds historical sprint logs, audit handoffs and upgrade notes written during
development. They are **not** a description of the current system — this README is. Several of
them describe states that have since been superseded; read them as a development diary, not as
documentation.

---

## License

MIT — see [LICENSE](LICENSE).
