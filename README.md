# Mizan Voice Gateway

An Egyptian business assistant for **individuals, freelancers, sole proprietors and companies**,
with Egyptian Arabic voice conversations, a workspace, business tools and MCP access. The service
runs on Cloudflare Workers and Durable Objects, with tenant isolation enforced from signed sessions
or an explicitly configured MCP workspace, not from a URL or model-supplied tenant argument.

Live deployment: [www.mizanconsult.com](https://www.mizanconsult.com)

> Voice defaults to **Egyptian colloquial Arabic**, with English on request. Prompt and output
> guards support dialect behavior without hard-coding business scripts or mandatory stages.

---

## What it actually is

This is a **production multi-tenant application**, not a general-purpose SDK. Workspaces can be
created through self-serve account, paid-subscription or admin flows. The repository also packages a
**Claude plugin** (`claude-plugin/mizan/`) that connects to the public MCP calculators and, when
configured with a private bearer token, read-only workspace tools. The same public calculator tools
are available at `/mcp/public` and anonymously at `/mcp`; a valid credential adds private tools and
does not duplicate the public ones.

Inference and speech services are cloud provider paths (Workers AI, Deepgram, ElevenLabs/Google
TTS and optional providers). This repository does not implement a fully local or Android Auto
STT + LLM + TTS pipeline.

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
   ├─ Deepgram nova-3 streaming STT   (configured language, endpointing and utterance end)
   ├─ Conversation/runtime manager     (verified role, tools, memory and confirmation guards)
   ├─ Workers AI LLM                  (configured primary + fallback)
   └─ TTS provider resolver            (ElevenLabs primary by config, Google/Gemini fallback,
                                         optional Gradium and Chirp paths)
   │
   ▼
D1 (tenants, sessions, turns, CRM)  ·  KV (tenant config cache)
Queue (non-blocking turn writes)    ·  Analytics Engine (per-tenant latency)
```

**Turn lifecycle:** audio → Deepgram final transcript → conversation runtime → LLM reply →
output guard → configured TTS with provider fallback → browser playback.

Separate MCP Worker routes are configured in `wrangler.mcp.toml`: `/mcp/public` serves public
calculator tools, and `/mcp` serves the same public tools anonymously or private read-only workspace
tools with a valid bearer credential.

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
| `MIZAN_CONTACT_EMAIL` / `MIZAN_CONTACT_PHONE` / `MIZAN_CONTACT_PHONE_DISPLAY` | optional | Public contact email/phone injected at runtime into `/`, `/about`, `/c/mizan-hq`, and HQ facts (kept out of git) |

The complete variable inventory (required, optional, development, preview and production-only
names, without values) is in [docs/RUNTIME-CONFIG.md](docs/RUNTIME-CONFIG.md).

Live voice requires Deepgram and a configured TTS provider. Set `TTS_PROVIDER` to select the
primary provider explicitly; provider fallback order is resolved by the TTS runtime.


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

The owner retired the previous automated test suite as a release requirement on 2026-12-09. Existing files under `tests/` remain in the repository for reference and targeted checks, but they are not active CI/release gates. CI checks the production Wrangler bundle without deploying or contacting production during validation. The production release job retains the read-only schema readiness check and the actual Wrangler deployment. Cloudflare Workers Builds may also deploy directly through its existing integration.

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
  Subscription/payment adapters (`src/lib/subscriptions/`, Paymob and XPay webhooks) are wired in
  `src/index.ts` and are gated by runtime provider credentials rather than `release.config.json`.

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
- When a turn produces no audio, the worker sends the reply text as `localCue` on the
  `audio_unavailable` status. The server allows a cue up to roughly 280 characters; the browser
  speaks it with a device/network speech voice only when it is at most 120 characters and may
  select a same-language network voice. Longer cues are shown as text only. This is a fallback, not
  a guarantee that every turn is audible or local.
- Caller break-in is opt-in per visit with `?gate=1` on the call page (`&gateThr=1200` raises the
  loudness floor). While the agent speaks, microphone frames are deliberately not sent upstream,
  so a caller who starts talking loses their opening words. With the gate on, the page keeps the
  last ~512 ms in memory, and when loudness stays above the floor for three consecutive frames
  (~192 ms) it stops playback, tells the worker to abort the reply, and sends the kept frames so
  the first syllable is not lost. It is off by default: on a phone speaker the echo canceller can
  leak, and a leaking gate makes the agent interrupt itself.
- TTS provider selection is configurable. The tracked production configuration sets
  `TTS_PROVIDER = "elevenlabs"` and `ELEVENLABS_TTS_ENABLED = "true"`, while Google/Gemini remains
  the fallback path through the stateless
  [Google Interactions streaming API](https://aistudio.google.com/docs/speech-generation).
  Provider startup attempts share a bounded budget. An interrupted stream retains audio already
  delivered and shows a retry message. Evaluate provider latency and Egyptian Arabic pronunciation
  on your own deployment before enabling or changing providers.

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

PolyForm Noncommercial License 1.0.0 — see [LICENSE](LICENSE).

Free to use, modify, and share for **noncommercial purposes** only. Any
commercial use or resale requires a separate written license from Mizan Consult.
