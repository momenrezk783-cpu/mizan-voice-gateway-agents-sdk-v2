# Runtime configuration and feature availability

`src/lib/runtime-config.ts` derives honest feature states from the bindings that
exist at runtime. `GET /api/admin/runtime-config` (super admin) returns the
sanitized summary with `configuredSecrets` booleans only: no secret values are
ever returned or logged. `npm run config:check` prints the same summary derived
from `wrangler.toml` (secrets are runtime-only and reported separately).

States: `available`, `configuration_required`, `disabled`, `unavailable`, `failed`.

## Required bindings

| Binding | Consumer | Missing behavior |
| --- | --- | --- |
| `DB` | all persistence | unavailable |
| `AI` | voice LLM | voice unavailable |
| `ASSETS` | public pages | static pages unavailable |
| `TENANT_CONFIG` | tenant cache | falls back to DB |
| `BACKGROUND_QUEUE` | queue producer/consumer | background work unavailable |
| `MIZAN_VOICE_AGENT` | Durable Object | voice sessions unavailable |
| `SESSION_SECRET` | sessions, personal Messenger pseudonyms | sessions/personal unavailable |
| `CONTACT_ENC_KEY` | PII encryption | encryption features unavailable |
| `ADMIN_PASSKEY_HASH` | documented super-admin gate | reported unavailable |

`ADMIN_PASSKEY_HASH` is documented in `wrangler.toml` but the current super-admin
authorization is the database-backed session role (`portal_users.role`); the
passkey is not enforced by application code today. This is reported honestly as
`available` only when configured, and remains an open finding.

## Optional bindings

| Binding | Consumer | Missing behavior |
| --- | --- | --- |
| `VOICE_METRICS` | Analytics Engine latency points | `configuration_required`; metrics skipped |
| `AUDIO_BUCKET` | R2 archive of Mizan TTS output | `configuration_required`; nothing stored |
| `COMPANY_THINK` / `COMPANY_PI` / `COMPANY_CODE` | company fleet executors | role tasks blocked with `executor_unconfigured` |
| `VOICE_DEVICE_TENANTS` | cellular gateway enrollment | defaults to `mizan-hq` only |

`COMPANY_OPERATIONS = "enabled"` without executor Durable Object bindings is not
treated as fully available: the fleet reports `configuration_required` and each
unbound role is blocked instead of silently failing.

## Intentionally not enabled

The `VOICE_METRICS` Analytics Engine block in `wrangler.toml` stays commented out
until the account entitlement exists; the application treats it as optional.
`ELEVENLABS_TTS_ENABLED = "false"` and `SMART_TURN_MODE = "off"` are deliberate.

## Complete environment inventory

Names referenced by actual code (`src/**`). No values belong in this repository. States:
**required** (core runtime), **optional** (feature degrades honestly when absent),
**preview/dev** (only meaningful outside production) or **production** (set in the deployed
configuration).

### Core runtime and model

| Name | State | Purpose |
| --- | --- | --- |
| `DB`, `AI`, `ASSETS`, `TENANT_CONFIG`, `BACKGROUND_QUEUE`, `MIZAN_VOICE_AGENT` | required | D1, Workers AI, static assets, tenant cache, queue, Durable Object |
| `ENVIRONMENT` | required | `production` / `preview` / `staging` behavior switch |
| `SESSION_SECRET` | required secret | session tokens, call tickets, personal Messenger pseudonyms |
| `CONTACT_ENC_KEY` | required secret | AES-GCM encryption of caller/contact PII |
| `ADMIN_PASSKEY_HASH` | documented secret | passkey gate; not currently enforced (session role is authoritative) |
| `VOICE_WS_BASE` | required | WebSocket host for the public call page |
| `PRIMARY_LLM`, `FALLBACK_LLM` | required | Workers AI model ids |
| `VOICE_LLM_PROVIDER` | optional | `workers-ai` (default) or `openrouter` |
| `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_BASE_URL` | optional | OpenRouter path |
| `COMPANY_MODEL` | optional | model for company fleet drafts |
| `COMPANY_OPERATIONS` | optional | enables the company fleet when `"enabled"` |
| `MIZAN_VOICE_ID` | optional | default TTS voice id override |
| `SMART_TURN_MODE`, `SMART_TURN_TENANT` | optional | smart-turn (`off` by default) |
| `MIZAN_ACCOUNT_ORIGIN` | production | account origin for session revisions and links |

### Voice providers

| Name | State | Purpose |
| --- | --- | --- |
| `DEEPGRAM_API_KEY` | required for voice | streaming STT |
| `DEEPGRAM_LANGUAGE`, `DEEPGRAM_MODEL` | optional | STT language/model overrides |
| `GOOGLE_TTS_API_KEY` | Google TTS path | Gemini speech synthesis |
| `GOOGLE_TTS_VOICE`, `GOOGLE_TTS_STREAM_MODEL` | optional | voice/model overrides |
| `ELEVENLABS_TTS_KEY` / `ELEVENLABS_API_KEY`, `ELEVENLABS_TTS_ENABLED`, `ELEVENLABS_MODEL` | optional | ElevenLabs path (disabled in production); `ELEVENLABS_MODEL` picks the streaming model (default `eleven_flash_v2_5`, `eleven_v4_turbo` for the dialogue WebSocket) |
| `TTS_PROVIDER`, `TTS_FALLBACK_PROVIDER`, `TTS_STREAM_ONLY`, `VOICE_STREAM_FIRST_SENTENCE` | optional | TTS selection and streaming behavior |
| `GOOGLE_CHIRP_URL`, `MIZAN_CHIRP_TOKEN` | optional | separate Chirp 3 service |
| `KEMETONE_API_KEY` | optional | Kemetone voice provider |

### Channels and inbox

| Name | State | Purpose |
| --- | --- | --- |
| `META_APP_SECRET`, `META_VERIFY_TOKEN`, `META_GRAPH_VERSION`, `MIZAN_META_APP_ID` | optional | Meta webhook verification and Graph calls |
| `MIZAN_META_CHANNELS`, `MIZAN_CUSTOMER_MESSAGING`, `MIZAN_CUSTOMER_MESSENGER` | optional | customer-channel feature switches |
| `MIZAN_MESSENGER_PERSONAL` | optional | personal Messenger routing (`enabled` requires `SESSION_SECRET` + `CONTACT_ENC_KEY`) |
| `WHATSAPP_TENANT`, `WHATSAPP_PHONE_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN` | optional | legacy company WhatsApp |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` / `TELEGRAM_VERIFY_TOKEN` | optional | Telegram bot and webhook secret |
| `MESSENGER_CONVERSATION_DAILY_LIMIT`, `MESSENGER_TENANT_DAILY_LIMIT` | optional | auto-reply quotas (20 / 100 defaults) |
| `MESSAGE_RETENTION_DAYS` | optional | message retention window (180 default, 7–3650) |

### Mail and Zoho

| Name | State | Purpose |
| --- | --- | --- |
| `ZOHO_CRM_OAUTH_CLIENT_ID`, `ZOHO_CRM_OAUTH_CLIENT_SECRET`, `ZOHO_CRM_OAUTH_REDIRECT_URI` | optional | Zoho CRM/Desk/Bookings OAuth |
| `ZOHO_MAIL_API_CLIENT_ID`, `ZOHO_MAIL_API_CLIENT_SECRET`, `ZOHO_MAIL_API_REFRESH_TOKEN`, `ZOHO_MAIL_API_REGION` | optional | Zoho Mail API transport |
| `ZOHO_MAIL_TRANSPORT`, `MIZAN_ACCOUNT_MAIL_TRANSPORT` | optional | `smtp` (default) or `api` |
| `ZOHO_MAIL_FROM`, `ZOHO_MAIL_FROM_NAME`, `ZOHO_SMTP_HOST`, `ZOHO_SMTP_PORT`, `ZOHO_SMTP_USER`, `ZOHO_SMTP_PASSWORD` | optional | SMTP sender |
| `ZOHO_BUSINESS_MAIL_CLIENT_ID`, `ZOHO_BUSINESS_MAIL_CLIENT_SECRET`, `ZOHO_BUSINESS_MAIL_REFRESH_TOKEN`, `ZOHO_BUSINESS_MAIL_FROM`, `ZOHO_BUSINESS_MAIL_REGION`, `MIZAN_BUSINESS_MAIL_ENABLED` | optional | owner business mail (requires production + `enabled`) |
| `ZOHO_MAIL_API_TEST_RECIPIENT` | preview/dev | Zoho Mail API test recipient |

### External integrations

| Name | State | Purpose |
| --- | --- | --- |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | optional secrets | Fallback Google OAuth app for Drive/Sheets tenant connections |
| `COMPOSIO_API_KEY` | optional secret | Composio platform API key; tenant connected account ids are stored encrypted in D1 |
| `COMPOSIO_ALLOWED_TOOLS` | optional | Comma-separated allowlist of Composio tool slugs allowed for `tool.execute` |

Provider connection data (not env variables) lives in D1 `integration_connections`
and the durable write ledger lives in `integration_actions`; see
[`docs/INTEGRATIONS.md`](INTEGRATIONS.md) and `migration-035.sql`. No values for
the secrets above belong in this repository.

### Subscription, observability, learning, browser node

| Name | State | Purpose |
| --- | --- | --- |
| `MIZAN_PLAN_AMOUNT_PIASTERS`, `MIZAN_PLAN_CONCURRENT_CALLS`, `MIZAN_PLAN_MESSAGES`, `MIZAN_PLAN_VOICE_MINUTES` | optional | displayed self-serve plan limits |
| `MIZAN_SIGNUP_MODE`, `MIZAN_SIGNUP_TEST_EMAIL` | optional | signup mode and test account |
| `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_MANAGED_PROMPTS` | optional | tracing and managed prompts (`MANAGED_PROMPTS` preview-only) |
| `ANALYTICS_ACCOUNT_ID`, `ANALYTICS_READ_TOKEN` | optional | Cloudflare analytics API reads |
| `LEARNING_APPLICATION_TENANT`, `LEARNING_OBSERVATION_TENANT` | optional | learning observation scope |
| `MIZAN_BROWSER_NODE_SHA256` | production | HQ browser node key verifier; the node's heartbeat is its on/off switch, access no longer expires by date |
| `INTEGRATION_ALLOWED_HOSTS` | optional | exact HTTPS host allowlist for calendar webhooks |

Variables that only appear in the retired test suite or historical docs are not part of the
runtime contract.
