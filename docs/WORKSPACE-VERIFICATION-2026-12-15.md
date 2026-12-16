# Workspace application verification (2026-12-15)

Branch: `feat/workspace-hono-app` (from `origin/main` @ `2d66d9a`).
Environment: Android/PRoot workspace, Node 24.24.0, Wrangler 4.160.0. No
Cloudflare credentials, no live Zoho organization and no model provider key
were used. Nothing was deployed.

## What was actually run

| Check | Command | Result |
| --- | --- | --- |
| Worker build (release gate) | `npm run build` (`wrangler deploy --dry-run`) | **exit 0**, bundle built with the Hono app and dynamic imports |
| UI assets | `npm run assets:check` | **pass** (`public/` and embedded assets match) |
| Typecheck | `npx tsc --noEmit` | 1 **pre-existing** error in `src/lib/browser-node.ts:60` (`TextDecoder` options); no error in changed files |
| Full suite | `npm test` | **196 tests: 193 pass, 3 skipped, 0 fail** |
| Workspace suite | `node --import ./tests/ts-register.mjs --test tests/workspace-app.test.mjs` | **pass** |
| Prospect pipeline | `node --import ./tests/ts-register.mjs --test tests/prospect-questions.test.mjs` | **pass** |
| UI DOM smoke | jsdom executing `public/js/workspace-app.js` against the real Hono app over HTTP | **pass** for every view |

### Full-suite note

One earlier full run showed an `xpay` assertion failure
(`https://checkout.xpay.app/c/cs_test_2` vs `cs_test_1`). It did not reproduce:
`tests/xpay.test.mjs` passed 8/8 three times in isolation and the complete
suite passed on rerun. No xpay code was changed; that run is recorded as a
flake, not as a pass I inferred.

## What the workspace test verifies (`tests/workspace-app.test.mjs`)

Executed against the real `schema.sql` + migrations in in-memory SQLite and the
real TypeScript modules. The agent executor is the only injected dependency.

- Suspended tenant is refused; an active member is accepted.
- Tenant isolation and user isolation: another user in the same tenant and a
  user of another tenant both receive 404 for a conversation; lists are scoped.
- Idempotent submission: a repeated `client_message_id` returns the same
  message and run with `duplicate: true`; exactly one message row exists.
- Keyset pagination for messages (`next_before`, older page).
- SSE: persisted events replay in order with `id`/`event`/`data`; a terminal
  run closes with its state; `Last-Event-ID` resumes after the cursor; another
  user cannot tail the run.
- Executor claims exactly once: an orphan run fails with
  `member_unavailable`, records `run.started` + `run.failed`, and a second
  call writes nothing. A queued run cancelled by its owner becomes `cancelled`.
- Memory scopes: owner memory is never listed for a tenant admin; tenant memory
  never crosses tenants; global is read-only for tenants; employees cannot
  write tenant memory; customer memory requires a subject; task memory
  requires the conversation owner; owner-only sharing creates a global entry.
- The prompt memory block contains tenant/task memory and never owner memory,
  and is labelled as data, not instructions.
- Existing `mizan.workspace.v1` endpoints still answer through the Hono app.
- Input hardening: unknown query parameter 400, non-JSON 415, foreign Origin
  403, missing/invalid client id 400, invalid limit/cursor 400.
- Retention: old workspace messages, terminal runs, empty conversations and
  expired memory are deleted; young rows stay.

## Prospect pipeline test (`tests/prospect-questions.test.mjs`)

Runs against the real schema and migrations: the Cairo day boundary is today
in Cairo; call counts are tenant-scoped (a beta call never counts for alpha);
knowledge, Zoho, channel and Telegram state produce `answerable` or
`needs_data` truthfully; a visitor is never asked for internal call totals;
both languages are generated; ids are unique; limits and invalid options are
bounded (`ProspectInputError` -> 400); coverage totals and gaps match the
questions. Through the HTTP surface, an employee gets 403, and each tenant
admin's bank is built only from their own tenant facts.

## UI smoke

The real Hono app was served over local HTTP with SQLite; only the agent
executor was stubbed (fixed streamed text, no model). jsdom executed the actual
page script. Home, chat (empty and seeded), tasks, Glass Box, tools, skills,
agents, files, memory, voice and settings rendered without script errors; a
message submitted through the composer appeared in the thread; switching to
English changed the document to LTR and translated the navigation.

A device screenshot was not possible in this session: the AndCode Guest
Browser had no WebView page target and Wireless ADB was not connected. No
visual-quality claim is made beyond the DOM smoke test.

## Mocked or not verified

- **Live model streaming.** The executor uses the real AI SDK `streamText`
  path, but no provider key exists here, so token streaming from a model was
  not executed. Run storage, replay, idempotency, cancellation and claim-once
  behavior were executed.
- **Live CRM/Desk execution.** The owner-tool and approval code path is the
  existing production path, but no Zoho credentials or isolated test
  organization were available. No live provider write or receipt is claimed.
- **Cloudflare/D1 production behavior.** The Wrangler dry-run build succeeded;
  no deploy, migration application or production schema check was run.
- **Browser rendering/visual polish.** DOM-level only (see above).
