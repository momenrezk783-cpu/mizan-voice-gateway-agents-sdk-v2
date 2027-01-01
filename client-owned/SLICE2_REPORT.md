# Client-Owned Deployment — Slice 2 Report (2026-12-31)

Setup wizard, AI provider with spend caps, Messenger/WhatsApp channel
connections, launch gate, kill switch and human escalation. Written after the
fact from the audited code and passing tests; nothing committed or pushed.

## Files created (all inside client-owned/ and tests/)

- `client-owned/src/wizard.ts` — 6-step first-run wizard (`account_checklist`,
  `business_profile`, `ai_provider`, `channel_messenger`, `channel_whatsapp`,
  `launch_gate`); strict sequence enforcement (a step cannot complete before
  the previous one), state persisted in `settings`.
- `client-owned/src/ai-provider.ts` — provider configuration, provider test
  call, per-day/per-conversation spend caps (`ai_caps` setting), reply
  generation gated by caps, spend ledger writer (`ai_spend_ledger` rows carry
  `usage_precision`: `provider_reported` | `estimated` | `unavailable` — cost
  is never invented).
- `client-owned/src/channels.ts` — channel connections for `messenger` and
  `whatsapp`: verify-token generation (SHA-256 + display hint only),
  `connectChannel` (token stored encrypted via `credentials.ts`, never
  plaintext), token rotation with `config_version` bump, webhook verify-token
  hub challenge, constant-time `X-Hub-Signature-256` verification,
  kill-switch state, auto-reply enablement (refuses unless launch gate fully
  passed), escalation state, inbound handling → dedupe → AI reply or queue.
- `client-owned/src/messenger.ts` / `client-owned/src/whatsapp.ts` — payload
  parsing and outbound send per channel (client-owned tokens only; Graph API
  is the client's OWN channel endpoint, not a vendor destination).
- `client-owned/src/launch-gate.ts` — 11 required checks:
  `webhook_signature_accepted`, `webhook_signature_rejected`,
  `inbound_test_received`, `outbound_test_sent`, `duplicate_suppressed`,
  `human_escalation_works`, `kill_switch_works`, `ai_test_succeeds`,
  `spend_caps_active`, `client_alerts_tested`, `no_permanent_vendor_access`.
  Results in `launch_gate_checks`; automatic replies cannot be enabled while
  any required check fails.
- `client-owned/src/slice2-routes.ts` — `/setup/wizard` (GET),
  `/setup/checklist`, `/setup/business-profile`,
  `/admin/ai/config|test|status|spend`, `/admin/launch-gate`
  (GET/`drive`/`enable-auto-replies`), `/admin/kill-switch`, `/admin/escalate`,
  `/admin/alerts` (PUT) + `/admin/alerts/test`. Admin routes gated by the
  slice-1 admin session helper.
- `client-owned/src/client-queue.ts` — queue message → inbound handling →
  outbound send pipeline wiring.
- `client-owned/migration-slice2.sql` — additive: `channel_connections` (hash
  + hint only, never the token), `ai_spend_ledger`, `launch_gate_checks`,
  `escalations`.
- `tests/slice2-client-owned.test.mjs` — 10 network-free acceptance tests
  (mock transports injected, real Web Crypto).

## Run command (getcha documented)

The slice-2 suite imports the TypeScript sources directly and needs the
loader; running it bare fails with ERR_MODULE_NOT_FOUND:

```
node --import ./tests/ts-register.mjs --test tests/slice2-client-owned.test.mjs
```

Verified 2026-12-31: **10/10 pass** (854 ms). Slice-1 and slice-3 suites use
`bundleModule` and pass without the loader; all 25 pass.

## Security decisions

- Channel access tokens / app secrets live only encrypted in
  `encrypted_credentials` (AAD-bound AES-256-GCM); D1 keeps SHA-256 hash +
  4-char hint.
- Webhook signature verification uses constant-time compare of the
  `X-Hub-Signature-256` HMAC; failures are recorded so the launch gate can
  test rejection, not just acceptance.
- Spend caps block AI replies (never silently degrade); the ledger labels
  imprecise cost figures explicitly instead of inventing numbers.
- Auto-replies refuse to enable unless all 11 launch-gate checks currently
  pass; kill switch and escalation work regardless of gate state.
- Alerts deliver only to client-configured destinations.

## Scope note

Voice (STT/TTS) is intentionally out of slice 2 — messaging only. This is a
decision for the Client Zero delta audit to confirm, not silently reversed.
