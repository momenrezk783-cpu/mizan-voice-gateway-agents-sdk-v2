# Compliance lifecycle: notices, consent, retention, deletion, regions

Review date: 2026-12-19. This is an engineering review of implemented controls
and open requirements. It is not legal advice and does **not** claim compliance
with Egyptian Personal Data Protection Law 151/2020 or any other law. A legal
review by qualified counsel is still required (see the checklist below).

The authoritative privacy policy and terms of use live once, on AI Hub
(`https://ai.mizanconsult.com/privacy`, `/terms`; `src/lib/central-legal.ts`).
Every Mizan product links there; `/privacy` and `/terms` on the voice gateway
redirect there with a 301 rather than keeping a second copy.

## 1. Data map

The store-by-store inventory, what is never stored, and the retention windows
are in [`PRIVACY-RETENTION.md`](PRIVACY-RETENTION.md). In short:

- Caller microphone audio is not recorded or stored.
- Call text turns, contact fields (encrypted), customer messages, workspace
  conversations and workspace memory are stored in D1, scoped by tenant.
- Optional TTS output archive lives in R2 with a 7-day expiry.
- Consent receipts (migration-040) hold no caller content.

## 2. Notices and consent

### Web voice calls (implemented)

Before a microphone is requested or a call ticket is issued, `/c/<slug>` shows
the privacy notice, links to the central policy and terms, and requires an
explicit checkbox. When accepted, `POST /api/voice/token` records a receipt and
the call page shows that the acknowledgement was recorded.

- Notice text: `MIZAN_PROFILE.privacyNotice` (`src/lib/mizan-profile.ts`).
- Version: `VOICE_NOTICE_VERSION` (`src/lib/voice-consent.ts`). Bump it when the
  notice or flow materially changes.
- Receipt fields: tenant, call session, notice version, SHA-256 of the exact
  notice, locale, channel, time, central policy links. No IP address, phone
  number, user agent or transcript.
- A request that explicitly refuses the notice is refused (400).
- A request that asks for a receipt but cannot store one releases its
  reservation and fails with 503: no receipt, no call. Legacy clients that do
  not send the field keep working but get no receipt.
- Reading: `GET /api/client/voice/consent-receipts` and
  `/api/client/voice/consent-receipts/<id>` for tenant admins; the platform
  owner may pass `?tenant=<slug>`. Employees get 403.

### Telephone / cellular calls (gap, not implemented)

The cellular gateway path is audio-only and has no spoken recording or
transcription notice. Do not route PSTN traffic into transcription for a
jurisdiction that requires a notice until the notice is approved and
implemented in the call flow. This is a product/legal decision, not something
to invent in code.

### Messaging channels

WhatsApp, Messenger and Telegram conversations run under the central AI Hub
policy and each provider's terms. There is no per-message consent prompt in
this repository; the tenant's use of those channels is the controller's
responsibility.

## 3. Retention

Implemented by the five-minute scheduled handler
(`cleanupMessageRetention` in `src/lib/retention.ts`):

| Data | Window |
| --- | --- |
| Support, dashboard, Telegram and legacy Messenger text, terminal customer messages | `MESSAGE_RETENTION_DAYS`, default 180 (7-3650) |
| Unresolved customer messages (`queued`, `drafting`, `review`, `sending`) | kept until an operator resolves them |
| Workspace messages, terminal runs and run events | same `MESSAGE_RETENTION_DAYS` |
| Workspace memory | class window (1/7/30/365/730 days), explicit expiry wins, managed classes until their owner deletes them |
| Optional TTS archive (R2) | 7 days, `expireTtsClips` |
| D1 point-in-time backups | 7 days on Workers Free, 30 on Workers Paid (receipts record the 30-day maximum) |
| Consent receipts | kept as evidence; no content to delete, offboarding review decides when they are no longer needed |
| Glass Box events | their own documented expiry |

## 4. Deletion and verification

- **Workspace memory**: `purgeMemory` deletes the row, writes hash-only
  revision metadata and a deletion receipt in one D1 batch.
  `GET /api/client/workspace/memory/receipts/<id>/verify` re-checks the receipt
  read-only: no live row may remain, the revision log must hold only 64-hex
  content hashes, and backups are reported as pending until their expiry.
  `verified` never includes backups or provider copies.
- **TTS archive**: expired clips are deleted from R2 and their index rows from
  D1; a failed delete is retried on the next run and logged.
- **Message content**: the retention job deletes whole rows. It does not touch
  rows that still need a human decision.
- **Backups**: D1 Time Travel copies expire on the backup schedule. There is no
  restore-from-backup procedure implemented in this repository; see
  [`DISASTER-RECOVERY.md`](DISASTER-RECOVERY.md).
- **Provider-side copies**: Meta, Telegram, Deepgram, Google, Gradium,
  ElevenLabs, OpenRouter, Zoho, Langfuse and Cloudflare each follow their own
  agreement. Requesting their deletion is an external action, not a D1 change.

Deleting memory does not delete call transcripts, CRM contacts, learnings or
tenant knowledge. Each store has its own retention; no single endpoint erases a
person from every store yet.

## 5. Regional data handling

- The Worker runs on Cloudflare's global network. D1 has one primary location
  chosen by the account; `wrangler.toml` sets no jurisdiction. R2 has no
  jurisdiction configured either.
- Calls are processed where the Worker and the providers process them. Several
  providers (Deepgram, Google, OpenRouter, Meta, Telegram, Zoho, Langfuse) are
  outside Egypt and may process in the United States or the EU.
- Cross-border transfer conditions under PDPL and customer contracts are an
  open legal question. No code-level regional routing or data-residency
  guarantee exists; do not advertise one.

## 6. Provider processing

| Provider | Purpose | Data seen |
| --- | --- | --- |
| Cloudflare (Workers, D1, KV, R2, Queues, Durable Objects, Workers AI) | runtime, storage, queue, LLM and smart-turn | everything the service stores or processes |
| Deepgram | streaming speech to text | caller audio stream |
| Google (Gemini TTS via AI Studio key) | primary speech synthesis | reply text |
| Gradium | speech synthesis fallback | reply text |
| ElevenLabs | speech synthesis when enabled | reply text |
| OpenRouter | optional LLM provider | prompt text |
| Meta (WhatsApp, Messenger) | customer messaging | message content |
| Telegram | operator and customer messaging | message content |
| Zoho (CRM, Desk, Bookings, Billing, Books, Mail) | business integrations | contact and business records the tenant sends |
| Google Drive / Sheets, GitHub, Composio | tenant-connected integrations | whatever the connected tool reads or writes |
| Paymob / XPay | subscriptions and payments | payment metadata |
| Langfuse | tracing | spans; payload recording is disabled in the voice SDK wrapper |
| AI Hub | central sign-in and canonical legal documents | account identity |

Each of these needs a current data-processing agreement and a retention review
before a compliance claim is made. This table is an inventory, not evidence of
an agreement.

## 7. Egypt PDPL 151/2020: review checklist

For counsel: each row lists what the code does today and what is still open.
Article-level interpretation is deliberately left to the legal reviewer.

| Requirement area | Current control | Open item |
| --- | --- | --- |
| Lawful basis and purpose | Purposes documented per store; tenant-scoped processing | Record the basis per processing activity and per tenant |
| Notice | Web call notice with links; central policy on AI Hub | Spoken notice for telephone calls; channel-specific notices |
| Consent | Explicit web-call checkbox, versioned receipt | Telephony consent; how withdrawal is requested and honoured |
| Sensitive data | Contact fields encrypted; the caller is told not to speak sensitive data | A licensed basis if health or other sensitive data is ever processed |
| Data subject rights (access, correction, deletion) | Memory deletion with receipts; retention; tenant admins can read consent receipts | One subject-level export/erasure across all stores |
| Retention limits | Implemented per store (above) | Confirm windows with the controller; legal hold |
| Security | Tenant isolation, encryption of contact fields, origin checks, session revalidation | Independent audit; the dashboard text stores are not encrypted at rest |
| Breach handling | Not implemented here | Incident plan, notification duties, contact with the regulator |
| Cross-border transfer | No regional guarantee; providers listed above | Assess transfer conditions; contractual safeguards |
| Controller registration / records | Not in this repository | Register and keep processing records as counsel advises |
| Children and special categories | No age gate in the voice page | Decide whether an age or sensitive-data control is required |
| Accountability | Receipts, revision logs, audit evidence | Written DPIA and legal sign-off |

## 8. Verified in this change

- `tests/voice-consent.test.mjs`: receipt records the exact notice hash,
  a retry returns the same receipt, tenants cannot read each other's receipts,
  an invalid locale/channel is not stored, and no caller-identifying column is
  written.
- `tests/memory-deletion-verification.test.mjs`: verification is read-only,
  tenant-scoped, and fails if the audit log holds a raw value instead of a hash.
- `tests/security-retention.test.mjs` (existing): retention windows and
  preservation of unresolved rows.

These are focused regression checks, not an audit. The deployment has not been
inspected and no provider agreement has been reviewed here.
