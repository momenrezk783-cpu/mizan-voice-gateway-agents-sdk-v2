# Knowledge Center Mansoura — Mizan tenant

Status: **isolated-environment tenant provisioned and verified**. No production
D1 write, no live channel activation and no paid provider call was made.

The center is an independent Mizan tenant. It reuses Mizan's existing runtime,
voice infrastructure, authentication, persistence, integrations and Glass Box;
no new application or agent runtime was created.

## 1. Research

Direct access to the supplied Facebook page was attempted and **failed**
(`https://www.facebook.com/share/1A7DpmQini/` returns HTTP 400 to automated
fetches). Public directory pages that mirror the center's Facebook posts and
listing data were readable, and the owner supplied the name and address.

Sources used:

- `https://www.schoolandcollegelistings.com/EG/Mansoura/298504270611315/Knowledge-Center`
  (mirrored posts dated September 2026, address, phone)
- `https://dakahlawy.com/directory/4800` (directory description, address, phone,
  working days)
- Owner-provided project brief (name, location, Facebook reference)

Anything not stated in those sources is **not** in the knowledge base.

### Verified and stored

| Topic | Stored fact |
| --- | --- |
| Identity | Knowledge Center / سنتر نولدج, educational center in Mansoura |
| Location | شارع قناة السويس، المنصورة، أعلى كنتاكي |
| Phone | 01034273280 (WhatsApp/call, from posts) |
| Subjects | Arabic, Math, Science, English, French, Social Studies, German |
| Stages | Primary, preparatory, secondary; prep 1–3 groups, 1st/3rd secondary, baccalaureate groups |
| Service | All-subject courses with explanations, revision, follow-up and periodic tests |
| Teachers | أ/ محمد عبد المعطي (Math), mit Lujain (German) — public posts; full list unconfirmed |
| Days | Saturday–Thursday; detailed class times are not confirmed |
| Registration | Contact by WhatsApp/phone; no confirmed online form |
| Assistant | Mizan represents the center; ar-EG default, English supported, not a human |
| Privacy | Caller microphone audio is never stored; TTS archiving optional/off |
| Inquiry workflow | Requests get a reference and can be escalated; registration is never confirmed before the real operation |

Arabic text is preserved as published; no teacher, subject, price, schedule or
policy was invented.

### Requires confirmation from the center owner

Exact opening hours, prices, payment arrangements, group schedules, offers,
full teacher list, **official phone** (posts say 01034273280; a public directory
lists 01010889925), branches (a post mentions سبرباي), official Facebook page
authenticity, management escalation contact, registration requirements and CRM
authorization. This list is machine-readable in
`tenants/knowledge-center-mansoura/profile.json` under
`pending_owner_confirmation`.

## 2. Assistant identity

Assistant name: **Mizan**. The center's facts live only in tenant knowledge.
No tenant prompt override is written (`tenant_voice_config.system_prompt` stays
empty), and `src/lib/mizan-persona.ts` was not modified. Arabic is the default,
English is fully supported.

## 3. Provisioning

The existing platform path is the admin tenant API over `tenants`,
`tenant_voice_config` and `tenant_knowledge`. The tenant and voice rows are
built by `src/lib/tenant-creation.ts`, which the admin API, the client
knowledge API and the profile provisioning CLI (`src/lib/tenant-provisioning.ts`
+ `scripts/provision-tenant.mjs`) all call. There is no second tenant model and
no Knowledge-Center-specific SQL: provisioning is the normal creation path plus
idempotent knowledge import.

The earlier revision of this work duplicated the insert statements inside the
provisioning module instead of reusing the approved path; that copy omitted
`tenant_voice_config.voice_id` and used a different conflict policy. The
duplicate is removed: the admin API is now the shared implementation, and the
acceptance test compares a normally-created tenant with the center's rows.

Isolated run (SQLite development database, real schema and all migrations):

```sh
node scripts/provision-tenant.mjs tenants/knowledge-center-mansoura/profile.json \
  --sqlite /tmp/kc-mansoura.sqlite --init-schema
```

Result: tenant `c_knowledge-center-mansoura` created, legacy voice config
created with an empty prompt, **12 verified knowledge entries imported, 0
pending imported**, and 12 owner-confirmation fields reported. A second run
reported `tenant: existing`, `imported: 0`, `existing: 12`; an owner-edited entry
is preserved and reported as `drifted`.

Real D1 (after owner authorization):

```sh
# staging/local Wrangler
node scripts/provision-tenant.mjs tenants/knowledge-center-mansoura/profile.json --local
# production (guarded exactly like scripts/db.mjs)
MIZAN_ALLOW_PRODUCTION_MIGRATIONS=1 node scripts/provision-tenant.mjs \
  tenants/knowledge-center-mansoura/profile.json --remote --production
# preview the SQL only
node scripts/provision-tenant.mjs tenants/knowledge-center-mansoura/profile.json --dry-run
```

The tenant slug is `knowledge-center-mansoura`, the stable tenant/assistant
scope id is `c_knowledge-center-mansoura`, and the public voice page will be
`/c/knowledge-center-mansoura` once the tenant exists in the deployed D1/KV.
`tenant:${slug}` KV may need invalidation or TTL expiry after knowledge changes.

## 4. Channels and integrations

| Channel | State |
| --- | --- |
| Voice (public web call page) | Enabled by the tenant existing; existing voice runtime |
| Telegram / WhatsApp / Messenger | **Not enabled** — require owner-authorized credentials and links |
| Zoho CRM/Desk | **Not connected** — requires platform OAuth and owner approval |

Inquiries are captured natively in Mizan (`client_queries`) whether or not a CRM
is connected, so the center never loses a lead because a provider is down.

## 5. Lead capture, escalation and Glass Box

- `register_request` in the existing owner tools creates the inquiry with a
  durable reference. It now passes an idempotency key, so retrying the same
  logical request returns the first record instead of a duplicate
  (`inquiryId` in `src/lib/business-core.ts`).
- Each inquiry has a reference id, tenant scope, requested service, timestamp,
  status and follow-up state in `client_queries`; the Workspace executions API
  (`mizan.workspace.v1`, kind `request`) shows it to the center's team.
- CRM/Desk exports go through the existing owner-confirmation flow
  (`owner_business_actions` + `zoho_exports` receipts) and appear in Glass Box.
  A confirmation is only claimed from a matching provider receipt.
- Human escalation reuses the existing handoff/escalation contract and the
  support conversation; no new escalation runtime was added.
- Caller audio is never stored. The assistant cannot claim registration,
  reservation or payment before the actual operation succeeds.

## 6. Acceptance results

Executed: `tests/knowledge-center-mansoura.test.mjs` (in-memory SQLite with the
real schema and migrations, the real TypeScript modules) plus the provisioning
CLI run above. No model or voice provider was available in this environment.

| Scenario | Evidence | Status |
| --- | --- | --- |
| 1. Parent asks about a course | stages/subjects entries retrievable from the KB | Grounding verified; live voice answer not run |
| 2. Student asks about a teacher | public teacher entry retrievable | Grounding verified; live answer not run |
| 3. Prices | no price/offer is stored (`search` returns none); inquiry capture works | Deterministic; no fabrication possible from KB |
| 4. Registration request | idempotent `client_queries` record, same id on retry | Verified |
| 5. Call after closing | exact hours are not stored; only days are | Deterministic (assistant cannot claim hours); live behavior not run |
| 6. Human representative | existing handoff contract; no new runtime | Not live-tested |
| 7. Incomplete information | blank-subject inquiry is refused | Verified |
| 8. Repeat after failed CRM | same inquiry id on retry | Verified locally; Zoho failure path not run |
| 9. CRM unavailable | native inquiry works without Zoho | Verified; Zoho export unverified |
| 10. Not in knowledge base | price/offer/group-schedule searches return nothing | Verified |

Additional verified properties: the center's knowledge is not visible to
`mizan-hq` or `alpha` (and theirs is not visible to it) in both the prompt
loader and the tenant-scoped search; the assistant's account block contains only
the center's facts; provisioning never writes a tenant prompt override. A tenant
created through the normal path has the same tenant and voice columns
(including `voice_id`) as the center and appears in the same tenant list;
provisioning reruns preserve an owner-edited voice configuration.

Recorded results on branch `feat/knowledge-center-mansoura-tenant` (from
`main`): `npm test` → **197 tests, 194 pass, 3 skipped, 0 fail**;
`npm run build` (Wrangler dry-run) → **exit 0**; `tsc --noEmit` → only the
pre-existing `src/lib/browser-node.ts:60` error.

Not verified here: live Egyptian-Arabic voice conversations, STT/LLM/TTS
providers, Telegram/WhatsApp/Messenger delivery, Zoho writes and receipts, and
Wrangler/workerd local D1 (Wrangler D1 could not start in this PRoot
environment; the isolated SQLite path was used instead). No claim is made that
those live operations succeeded.

## 7. Verification commands

```sh
node --import ./tests/ts-register.mjs --test tests/knowledge-center-mansoura.test.mjs
npm test
npm run build
```
