# Mizan Workspace application

Status: implemented on branch `feat/workspace-hono-app` as a Hono application
mounted inside the existing `mizan-voice-gateway` Worker. No production deploy
was made and none is authorized by this document.

## What this is

The Workspace is the authenticated business surface for owners and teams: it
holds persistent conversations with Mizan, streams the agent's real execution,
exposes the executions/Glass Box/artifacts that already exist, and manages
scoped memory. It is not a second agent runtime. Chat runs use the same Mizan
identity, the same runtime context, the same authorized owner tools and the
same task/approval contract as the existing support conversation.

## Architecture

- **HTTP framework:** [Hono](https://hono.dev) 5 (`src/lib/workspace-app.ts`).
  The Worker entry (`src/index.ts`) is unchanged apart from routing
  `/api/client/workspace*` into the Hono app. Replacing the whole 2,000-line
  entry with Hono would have been an unrelated, high-risk rewrite of working
  voice and webhook routing, so the application this mission builds is the
  Hono surface and the existing runtime is preserved.
- **Agent runtime:** the existing `prepareSupportTurn` in `src/lib/support.ts`
  (MIZAN identity, runtime context, `ownerTools`, task proposals, approvals).
  It was extracted from `generateSupportReply` so the stored reply and the
  streaming run share one prompt source. The streaming executor uses
  `streamText` from the AI SDK already used by the voice agent.
- **Persistence:** D1 (`migration-034.sql`). No new KV, queue or R2 resource.
- **Voice, Glass Box, artifacts, Zoho:** pre-existing modules, reused through
  their existing APIs; nothing was rebuilt.

```
Browser (/workspace)
   │  JSON + SSE (session cookie)
   ▼
Worker entry ──► Hono Workspace app (workspace-app.ts)
                    ├── conversations/runs (workspace-conversations.ts)
                    │      └── prepareSupportTurn ──► ownerTools ──► existing services
                    ├── memory (workspace-memory.ts)
                    ├── catalog (workspace-catalog.ts)
                    └── legacy workspace contract (workspace.ts)
```

## API

All routes are under `/api/client/workspace` and require the signed portal
session. Tenant and user always come from that session. Membership, role and
tenant status are re-read from D1 on every request.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/home` | Counts and links for the workspace home |
| GET | `/catalog` | Registered tools, skills, agents and integrations |
| POST | `/prospect-questions` | Generate a persona question bank (admin only) |
| POST | `/conversations` | Create a private conversation |
| GET | `/conversations?before=&limit=&q=` | List/search, keyset pagination |
| GET | `/conversations/:id` | Conversation + latest run (resume) |
| PATCH | `/conversations/:id` | Rename / archive |
| GET | `/conversations/:id/messages?before=&limit=` | Cursor-paginated history |
| POST | `/conversations/:id/messages` | Submit `{body, client_message_id}` idempotently |
| GET | `/runs/:id` | Run state |
| GET | `/runs/:id/events` | SSE stream with `Last-Event-ID` replay |
| POST | `/runs/:id/cancel` | Cooperative cancellation |
| GET/POST | `/memory` | List/create scoped memory |
| POST | `/memory/share` | Owner-only sanitized promotion to global |
| DELETE | `/memory/:id` | Delete where the actor could create it |
| GET | `/`, `/contract`, `/executions…` | Existing `mizan.workspace.v1` endpoints, unchanged |

### Run lifecycle

1. `POST messages` inserts the user message and the run. The unique index on
   `(conversation_id, client_message_id)` and on `(conversation_id,
   idempotency_key)` make a retried POST return the first message and run
   (`duplicate: true`), never a second one.
2. The executor claims the run with `UPDATE … WHERE state='queued'`; a second
   executor loses the claim and does nothing.
3. The turn streams into an assistant message. Every event (`message.delta`,
   `tool.started`, `tool.completed`, `tool.failed`, `task.proposed`,
   `outbound.proposed`, `messenger.proposed`, `task.observed`, `report.ready`,
   `approval.requested`, `run.completed|failed|cancelled`) is written to
   `workspace_run_events` before it can be read.
4. SSE only tails stored events. Reconnecting with `Last-Event-ID` replays the
   missing ones: no re-execution, no duplicate message.
5. Cancellation stores `cancel_requested`, aborts the in-isolate stream, and is
   finalized as `cancelled` at the next checkpoint (partial text is kept with an
   explicit cancelled state). A run in another isolate stops at that checkpoint.
6. Tool inputs are never stored in run events. Tool results are reduced to a
   whitelist of scalar evidence fields; the canonical sanitized records remain
   in Glass Box.

Timeouts: 45 s per run, 120 s per SSE connection (the browser reconnects).

## Memory

`workspace_memory` rows belong to exactly one scope. Access is decided
server-side from the session and rechecked membership:

| Scope | Read | Write |
| --- | --- | --- |
| `global` | any active member | platform owner only |
| `owner` | the owner user who owns the row | same |
| `tenant` | admins of that tenant | admins of that tenant |
| `customer` | admins of that tenant (subject required) | same |
| `task` | the conversation's owner | same |

Owner-private memory is never returned to a tenant. One tenant's memory is
never returned to another. The agent prompt receives a bounded JSON block of
only readable scopes (global, owner for the owner, tenant, task), labelled as
data and not instructions. Sharing to global is an explicit owner action that
stores newly supplied sanitized text only; the source row is not copied.

## Prospect-question pipeline

`src/lib/prospect-questions.ts` runs five stages over real D1 facts:

1. **collect_facts** - tenant profile, knowledge entries, calls since Cairo
   midnight, open requests, task states, confirmed bookings, pending
   approvals, Zoho/channel/Telegram configuration and Glass Box volume. Each
   source independently reports `available` or `unavailable`; none can fail
   the pipeline or leak another tenant's rows.
2. **generate** - bilingual (ar/en) templates for six personas: page visitor,
   existing customer, tenant administrator, platform owner, employee and
   developer/integrator. Only the tenant's own business name is interpolated.
3. **classify** - every question names its expected source (knowledge, calls,
   integrations, workspace API, policy…) and an expectation:
   `answerable` (the source exists now), `needs_data` (setup or identity is
   missing, so Mizan must ask or say it cannot verify) or `outside_scope`.
4. **dedupe** - stable ids `<persona>.<topic>.<language>`.
5. **summarize_coverage** - per-persona totals and the non-answerable gaps.

The owner persona is platform-owner only; tenant admins can request the other
personas. It is exposed at `POST /api/client/workspace/prospect-questions`
(tenant admins and the platform owner) and in the `/workspace` "Prospect
questions" view with a JSON export. No model is called, so no question is
presented as an answer Mizan already gave.

## Identity

One identity is used everywhere: Mizan, Egyptian Arabic by default with full
English, controlled centrally (`MIZAN_IDENTITY` / `mizan-persona.ts`). Tenants
cannot override it. Specialized agent profiles in the catalog differ in
responsibility only and run on the same runtime; delegation uses
`company_tasks.parent_id`.

## Frontend

`/workspace` (`public/workspace.html`, `public/js/workspace-app.js`,
`public/css/workspace-app.css`) is a no-build vanilla application consistent
with the existing UI system (`workspace.css` tokens, no React/Vite pipeline in
this Worker repository). It supports Arabic RTL and English LTR, responsive
sidebar, persistent conversations with search, SSE streaming with cancel and
reconnect, older-message pagination, executions, Glass Box evidence, artifacts,
tools/skills/agents, memory and settings. Every panel reads a real endpoint;
unavailable sources are shown as unavailable rather than as empty data.

## Security

- Tenant and user from the signed session; no tenant field is accepted.
- Membership/role/status rechecked per request; conversations are private to
  their owner.
- CSRF origin check and JSON content-type on mutations; 8 KB request cap comes
  from the existing Worker entry.
- 200 user messages per user per 24 h (the per-conversation limit still applies
  inside the agent).
- All dynamic text is escaped; artifact previews are sandboxed iframes.
- No credentials, raw provider payloads or caller data in events.

## Not implemented / requires a later migration

- Token-level streaming was implemented against the AI SDK `streamText`
  interface, but was not executed against a live model in this environment
  (no provider credentials). Storage, replay, idempotency, cancellation of
  queued runs and executor claim-once behavior were executed.
- Live Zoho CRM/Desk acceptance requires provider credentials and an isolated
  test organization; no live provider write was performed or claimed.
- Customer-scope memory exists in storage/API but is not auto-injected into a
  conversation because conversations have no customer subject link yet.
- Memory without an explicit expiry has no automatic retention window; this
  needs an owner policy decision. Expired memory and conversation records are
  cleaned by the existing scheduled retention job.
- Cross-repository shared contracts (`Mizan-unified`) were not imported; this
  repo's versioned contracts are reused without a new cross-repo dependency.

## Local checks

```sh
npm run typecheck            # one pre-existing browser-node.ts error remains
npm run assets:check
node --import ./tests/ts-register.mjs --test tests/workspace-app.test.mjs
npm test
```
