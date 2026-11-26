# Mizan — Commercialization Execution Plan (Coordination Layer)

Status: **Proposed plan, committed for owner review. Nothing here authorizes deployment,
spending, publishing, or customer contact.** Produced by the Coordination specialist on
2026-11-25 from the owner's Productization & Commercialization mission brief.

Baseline: `main@93aae73f859206451f1802aa8d06f07e4b8295e6`.
This plan obeys the standing decisions in `DECISIONS.md` (D-002, D-003, D-008, D-009, D-010,
D-011) and reuses the existing evidence conventions (`SPRINT_LOG.md`, `docs/TEST_EVIDENCE.md`).

---

## 1. Ground truth this plan is built on

Verified from the repository itself, not from chat claims:

**Product definition (corrected 2026-11-25 after owner review):** the commercial product is a
**multi-tenant AI business operating system** — each tenant (منشأة) is a real business run by
an autonomous role-based agent team with human approval gates. The Egyptian-Arabic voice agent
is one channel/capability of this platform, not the whole product. Both components below are
verified in the repo.

- **AI company OS** (`src/lib/company.ts`, `src/company-worker.ts`, tested by
  `tests/company.test.mjs` + `company-browser.test.mjs`): per-tenant task pipeline with roles
  orchestrator → spec → build → test → release cascading on approval, plus quality, reception,
  growth, content, billing. Executors: `COMPANY_THINK` (orchestrator/spec/quality),
  `COMPANY_CODE` (build/test/release, an OpenCode agent via MCP prompt), `COMPANY_PI`
  (reception/growth/content/billing). Facebook publishing with encrypted page tokens, key
  ownership verification, human approval before any post, delivery verification without
  auto-retry of unconfirmed posts. Scheduled Cairo-time cycles (content 09:00, nightly report
  23:00, Friday proposals), per-tenant rate limits, versioned operating manuals, PII redaction,
  tenant isolation. This is the general-purpose business management OS the mission describes.
- **Voice agent** (the platform's voice channel): Egyptian-Arabic conversational agent on
  Cloudflare Workers + Durable Objects + D1 + KV + Queues + Analytics Engine. Tenant scoping
  from signed sessions; admin-API tenant onboarding; booking/CRM adapters (Zoho, Cal.com).
- `README.md` states plainly what is **not** included: telephony/SIP (lab-only BYON adapter),
  payments/billing (estimated usage only, `release.config.json` keeps `billing: false`).
- `npm test` suites run with **mocked providers**; passing them does not prove live voice
  quality. Only real calls do (README: "What the tests do and do not prove").
- `docs/PRODUCT_EXPANSION_2026-11-21.md` already sets commercial direction: own the Egyptian
  conversation, confirmed actions, operator experience and outcome evidence; connect
  replaceable providers. **First vertical: dental clinics.** First commercial proof: a consented
  conversation producing a provider-confirmed appointment with an external reference.
- Release is **NO-GO** (D-009) until isolated staging, real-voice evidence, dependency build
  and payment/privacy gates have auditable evidence.
- Known gaps (README security posture): no independent penetration test, no measured
  concurrent-call load test, no per-tenant rate limit on the LLM path.

**Decision-model note (operator brief):** a structured decision model (**Clef**, Workers AI)
was connected and evaluated on 2026-11-25. It answers typed questions (choice/score/bool with
probabilities) and is therefore integrated **for structured decision selection, task
prioritization, risk scoring and conflict resolution only** — not for general-purpose
reasoning, conversation, or as a source of market facts. Its outputs are decision support, not
evidence, and are recorded in `business/PROGRESS.md` as such.

---

## 2. Roles (owners) and mapping rule

Roles are functional. The owner has confirmed the delivery-flow roster
(Coordination, Specification, Engineering, Testing, Release, Operations, Quality, Intake,
Growth, Content, Billing); the concrete role→agent assignments are in
`business/TEAM-ASSIGNMENTS.md`. Where a role has no rostered agent, it is performed by
assistant sessions in this workspace, one workstream at a time, coordinated by this plan.

| Role | Responsibility |
|---|---|
| COORD | Task splitting, assignment, dependency order, evidence recording, blocker escalation. Owns this plan and `business/PROGRESS.md`. |
| AUDIT | Read-only repository intelligence. Never edits `src/`. |
| CORE | Core platform: tenancy, auth, provisioning, migrations, APIs, integrations. |
| VOICE | Agent runtime: STT/LLM/TTS, conversation manager, latency, call evidence. |
| OPS-UI | Portal and public-facing product experience (RTL, Arabic/English, states). |
| BIZ | Evidence-based market research, unit economics, pricing. Uses web search; cites sources. |
| GTM | Marketing and sales assets (Arabic/English). Writes copy, never publishes. |
| LEGAL | Legal research and draft templates. All outputs marked "requires professional legal review". |
| VERIFY | Independent verification. Must be a **different agent (or session) than the implementer** for critical outputs. Runs tests, re-checks evidence. |
| OWNER | The human owner. Only the OWNER approves §7 gates. |

Rules: one implementer + one independent verifier per critical task; a task may be reassigned
at most once and never back to a previous owner (no circular delegation); max 2 retries per
task per agent, then COORD logs the blocker in `business/PROGRESS.md` and escalates if needed.

## 3. Conflict prevention and branch discipline

- **One writer per file.** Workstream file ownership (append-only logs excepted, which only
  COORD appends to):

| Owner | Paths |
|---|---|
| AUDIT | `business/CURRENT-STATE.md`, `business/READINESS-GAPS.md` |
| CORE | `src/lib/tenant*`, `src/lib/auth*`, `src/lib/crm*`, `src/lib/zoho/`, `src/lib/calendar-providers.ts`, `migrations`, provisioning APIs |
| VOICE | `src/agent.ts`, `src/lib/conversation-manager/`, `src/lib/deepgram-stt.ts`, `src/lib/tts/`, `src/lib/elevenlabs-tts.ts`, latency docs |
| OPS-UI | `public/`, `src/lib/ui-assets.ts`, `src/lib/public-pages.ts` |
| BIZ | `business/MARKET-RESEARCH.md`, `business/UNIT-ECONOMICS.md`, `business/PRICING.md`, `business/INDUSTRY-PACKS.md` |
| GTM | `business/MARKETING-ASSETS.md`, `business/SALES-PLAYBOOK.md`, `business/DELIVERY-PLAYBOOK.md`, `business/templates/` |
| LEGAL | `business/LEGAL-AND-COMPLIANCE.md`, `business/templates/legal/` |
| COORD | this plan, `business/PROGRESS.md`, `business/ICEBOX.md`, append-only edits to `DECISIONS.md` |

- All work happens on branches named `work/<workstream>-<taskid>-<yyyymmdd>`. Never commit
  directly to `main` (auto-deploys via `.github/workflows/deploy.yml`).
- Cross-workstream code merges go through COORD in dependency order; the second writer rebases.
- Docs-only business work can proceed in parallel with code work; shared files are only the
  append-only logs.

## 4. Workstreams, tasks and acceptance criteria

Each task: **input → output → dependencies → acceptance criteria → verification**. Verification
is always objective evidence (test exit codes, cited sources, commit IDs), per D-003.

### WS-A — Repository intelligence & current-state assessment (Phase 1, blocking)

**A1. Verified capability inventory** — Owner AUDIT, verify VERIFY
- Input: repo at baseline; `README.md`, `PROJECT_STATE.md`, `DECISIONS.md`, `docs/`, tests.
- Output: `business/CURRENT-STATE.md` classifying every capability as *verified-working*,
  *incomplete*, *broken*, or *commercially valuable*, each claim citing a file path, test, or
  commit. Includes technical-debt, security-risk and cost-driver lists.
- Deps: none. Parallel with G1.
- Acceptance: zero uncited claims; VERIFY independently reproduces ≥3 claims; README "known
  gaps" all appear in the risk section.
- Verification: evidence citations checked by VERIFY; recorded in `business/PROGRESS.md`.

**A2. Cost and usage baseline** — Owner BIZ
- Input: A1; `src/lib/billing.ts`, `docs/OPERATIONS_UPGRADE.md`, Analytics Engine schema in
  `wrangler.toml`, provider pricing pages.
- Output: `business/UNIT-ECONOMICS.md` §costs — cost drivers per call/tenant, each line marked
  **measured** (from deployment data) or **estimate** (with source URL). No invented figures.
- Deps: A1.
- Acceptance: every figure tagged measured/estimate with a source; per-conversation cost model
  derivable.

**A3. Release-gate gap re-run** — Owner VERIFY
- Input: baseline checkout.
- Output: `business/READINESS-GAPS.md`: fresh exit codes for `npm ci && npx wrangler types`,
  `npm run typecheck`, `npm test`, `npm run bundle:check`, `npm run staging:check` plus the
  documented blockers each addresses.
- Deps: A1 (order only).
- Acceptance: real exit codes and log excerpts (not summaries) recorded, matching
  `docs/RELEASE_GO_NO_GO.md` format.

### WS-G — Market research & vertical selection (Phase 1)

**G1. Egyptian market evidence for the first verticals** — Owner BIZ
- Input: A1; web search; `docs/PRODUCT_EXPANSION_2026-11-21.md` (dental clinics direction).
- Output: `business/MARKET-RESEARCH.md`: ideal customer profiles, decision makers, pain points,
  alternatives/competitors, underserved segments, purchasing objections for dental clinics plus
  2 candidate verticals, with per-fact source citations.
- Deps: none (parallel with A1). **No customer contact.**
- Acceptance: every claim has a cited source; no fabricated traction; explicitly separates
  evidence from hypothesis.

**B2. Vertical selection decision** — Owner BIZ, approve OWNER
- Input: G1 + A2.
- Output: `business/INDUSTRY-PACKS.md` naming 2–3 initial verticals with selection criteria
  (opportunity, effort, time to first revenue); dental clinics retained unless evidence
  contradicts. Appended as a proposed decision to `DECISIONS.md`.
- Deps: G1, A2.

### WS-B — Commercial product architecture (Phase 2)

**B1. Industry Pack specification v0** — Owner CORE, verify VERIFY
- Input: A1; existing tenant config + KV cache + admin onboarding API.
- Output: design doc `business/INDUSTRY-PACK-SPEC.md`: configuration schema (terminology,
  prompts, modules, permissions, integrations, compliance flags, reporting), versioning, and how
  it loads without source changes. Explicit non-goal: no per-customer codebases or forks.
- Deps: A1. Acceptance: schema covers the mission §3 list; VERIFY confirms every field is
  config-only (no codegen, no forks); backward-compatible with existing tenants.

**B3. First Industry Pack implementation (dental)** — Owner CORE, verify VERIFY
- Input: B1, B2 (approved).
- Output: branch `work/industry-pack-dental-…` with config schema, pack loader, admin API
  extension, migrations if needed, tests. Behind a feature flag; no production deploy.
- Acceptance: `npm test` + new pack tests green; existing tenant behaviour unchanged
  (regression suite); VERIFY runs the suite independently.

### WS-C — AI-native operations value (Phase 2)

Sequenced from the existing backlog priorities (P1 operator workspace, P1 outbox, P1 booking
lifecycle, P1 one CRM connector). Each is a branch with tests; each accepts the evidence
column of `docs/PRODUCT_EXPANSION_2026-11-21.md` as its acceptance bar.

**C1. Operator workspace** — Owner OPS-UI + VOICE: tenant-scoped requests, reports, usage,
pause/resume with honest pending/confirmed/failed states. Deps: A1.
**C2. Integration outbox** — Owner CORE: durable tenant/operation key, duplicate prevention,
backoff, dead-letter review, reconciliation. Deps: A1. (Blocking for booking/CRM tasks.)
**C3. Complete booking lifecycle** — Owner CORE: availability, chosen-slot reconfirmation,
external reference, reschedule/cancel sync; real sandbox test. Deps: C2.
**C4. One CRM connector (Zoho)** — Owner CORE: tenant opt-in, encrypted OAuth credentials,
refresh/revocation, duplicate-safe write. Deps: C2. (Account/API verification requires OWNER.)

### WS-D — Product experience (Phase 2)

**D1. UX audit** — Owner OPS-UI: `public/` and portal audited against mission §5 (navigation,
hierarchy, states, accessibility, RTL, mobile, onboarding). Output: `business/UX-AUDIT.md`
with prioritized fixes and measurable criteria. Deps: A1.
**D2. Top UX fixes** — Owner OPS-UI, verify VERIFY: implement audit's P0/P1 on a branch;
Playwright tests extended. Deps: D1, C1 (where surfaces overlap).

### WS-E — Provisioning & delivery system (Phase 2→4)

**E1. Document current provisioning as a repeatable checklist** — Owner CORE: from the admin
API + onboarding flow, produce `business/CUSTOMER-ONBOARDING.md`: the Lead→…→Renewal lifecycle
with every step marked *automated*, *manual*, or *missing*. Deps: A1.
**E2. Close provisioning gaps (config-only onboarding)** — Owner CORE: workspace creation,
pack selection, branding, module activation, admin accounts, data import, acceptance test
invocation — target: a new tenant onboarded without engineering involvement. Deps: E1, B3.

### WS-F — Business model & pricing (Phase 1 — shortest path to revenue)

**F1. Pricing & unit economics** — Owner BIZ, approve OWNER
- Input: A2, G1.
- Output: `business/PRICING.md` + `business/BUSINESS-MODEL.md`: subscription + implementation
  fee + usage-based AI billing model for the Egyptian market; gross margin, break-even count,
  CAC/LTV **as labelled assumptions**, scenario table. Delivery-model recommendation
  (multi-tenant SaaS vs dedicated vs hybrid) with reasoning.
- Acceptance: no figure presented as verified data; simplest profitable offer named.

**F2. First sellable offer (pilot package)** — Owner BIZ, approve OWNER
- Output: one concrete pilot offer (scope, price, duration, success criteria) ready for the
  first dental-clinic conversation. Deps: F1, G1.

### WS-H — Marketing system (Phase 3)

**H1. Marketing assets** — Owner GTM: `business/MARKETING-ASSETS.md` (AR+EN): company and
product descriptions, landing-page copy, social posts, ad copy, FAQ, demo-video script,
industry value propositions. No AI hype; measurable outcomes only. Deps: F2, G1, C1.
**Publishing anything is an OWNER gate.**
**H2. Demonstration environment** — Owner VOICE + OPS-UI: repeatable demo on **staging** with
synthetic data presenting realistic clinic scenarios. Deps: K1 (staging), C1, D2.

### WS-I — Sales & revenue operations (Phase 3)

**I1. Sales playbook** — Owner GTM: `business/SALES-PLAYBOOK.md`: qualification criteria,
discovery/demo scripts, objection handling, proposal template, pilot-offer conversion path,
pipeline stages and metrics. Deps: F2, H2.
**I2. First-customer acquisition path** — Owner GTM: a concrete, ranked list of channels to
reach the first paying customer using existing low-cost channels. Deps: I1. Execution is an
OWNER gate (customer contact).

### WS-J — Contracts & compliance (Phase 3)

**J1. Egypt compliance inventory + draft templates** — Owner LEGAL, verify VERIFY
- Input: Egypt PDPL No. 151/2020 and regulations (cited), provider data-handling docs.
- Output: `business/LEGAL-AND-COMPLIANCE.md` + `business/templates/legal/*.md` drafts
  (proposal, subscription agreement, SOW, SLA, DPA, privacy policy, acceptance document), all
  watermarked *DRAFT — requires professional legal review*; a data-flow review of caller PII
  handling against `src/lib/private-contact.ts` and the README security posture.
- Acceptance: every legal claim cites its source; **no compliance is claimed as achieved**.
- Deps: A1. Engaging counsel is an OWNER gate.

### WS-K — Technical production readiness (Phase 2→4, per D-009)

**K1. Isolated staging environment** — Owner VOICE + CORE. **OWNER approval gate (D-002,
D-008):** creating Cloudflare resources. Fully isolated resource IDs/domains/secrets; verified
reversible. Acceptance: `npm run staging:check` exit 0; no production resource referenced.
**K2. Real-voice baseline evidence** — Owner VOICE, verify VERIFY: staging calls (desktop +
Android) with measured p50/p95 time-to-first-audio, stage timings, error rates, cost per
completed conversation; results in `business/PROGRESS.md` + `docs/TEST_EVIDENCE.md`. Deps: K1.
No latency/quality claims beyond measurements.
**K3. Security & load gaps** — Owner VERIFY + CORE: independent pen-test scoping, measured
concurrent-call load test, per-tenant LLM rate limit. Deps: K1, K2. Deploys remain NO-GO
until D-009 gates close.
**K4. Billing activation** — Owner OWNER only: currently forbidden (D-010). Requires F1
approved, provider due diligence and explicit authorization.

### WS-L — Operating model (Phase 4)

**L1. Operating model & SOPs** — Owner COORD + BIZ: `business/SUPPORT-OPERATIONS.md` and
`business/DELIVERY-PLAYBOOK.md`: responsibilities, agent-vs-human approval boundaries,
escalation policy, incident management, release management, KPIs. Deps: E1, I1, K2.

### WS-M — Coordination & shared memory (continuous, started in this commit)

**M1. business/ knowledge base + logs** — Owner COORD: this plan, `business/PROGRESS.md`
(evidence log), `business/ICEBOX.md` (deferred opportunities). Appends to `DECISIONS.md`
follow its stated change process. All agents record completion evidence here; per D-003 chat
summaries are not evidence.

## 5. Dependency graph and execution waves

```
Wave 1 (parallel):  A1 ─┬─ A2 ──┐        G1 ────┐
                      ├─ A3     │               │
                      └─ D1     │               │
Wave 2 (parallel):  B1  E1  J1  C1  C2  D2      │  K1 [OWNER gate]
                   A2+G1 → B2 [OWNER]           │
Wave 3:            B3 (after B1+B2)  C3, C4 (after C2)  F1 (after A2, G1)
Wave 4:            E2 (after B3)   H2 (after K1, C1, D2)   F2 (after F1)
Wave 5:            H1, I1 (after F2, G1, H2)   K2 (after K1)   L1 (after E1, I1, K2)
Wave 6:            K3 (after K2)   I2   → Phase 5 scale items from ICEBOX
```

Critical path to first revenue: **A1 → A2 → G1 → B2/F1 → F2 → I1 → (OWNER approves outreach) →
H2 demo ready**. The demo environment (H2) needs staging approval early — K1 is the gating
external action, so it is surfaced first to the OWNER.

## 6. Handoffs

| From → To | Artifact | Definition of ready |
|---|---|---|
| AUDIT → all | `business/CURRENT-STATE.md` | All claims cited; VERIFY spot-check done |
| BIZ → GTM | `business/MARKET-RESEARCH.md`, `PRICING.md` | Figures tagged; OWNER approved pricing direction |
| CORE → VOICE | Industry Pack loader (B3) | Tests green on branch; flag off by default |
| CORE → OPS-UI | Outbox API (C2) | Tests green; dead-letter review interface documented |
| VOICE → VERIFY | Real-voice evidence (K2) | Raw measurements, not summaries |
| GTM → OWNER | Marketing/sales assets | Arabic + English; no compliance or revenue claims beyond evidence |
| LEGAL → OWNER | Draft templates | Watermarked DRAFT; citations verified |
| COORD → OWNER | `business/PROGRESS.md` updates after each completed task | Commit ID + objective evidence attached |

## 7. Approval gates (external / irreversible — OWNER only)

1. Any push to `main` or merge that triggers deploy (auto-deployment workflow exists).
2. Creating/altering Cloudflare staging or production resources (D-002, D-008) — incl. K1.
3. Any paid service, provider account change, or new recurring cost.
4. Publishing marketing content, contacting prospects/customers, accepting payment (D-010).
5. Final legal documents (requires human counsel after J1 drafts).
6. Changes to accepted decisions in `DECISIONS.md` (its own change process applies).

Everything else in this plan is reversible, branch-based work that agents may proceed on
independently.

## 8. Definition of success (per mission §17, made measurable)

1. `business/CURRENT-STATE.md` accepted by VERIFY — repository claims are evidence-backed.
2. First Industry Pack loads by configuration, proven by tests, for 2–3 verticals (B2, B3).
3. A new tenant can be onboarded via `business/CUSTOMER-ONBOARDING.md` without engineering
   involvement (E2).
4. Unit economics: every cost figure tagged measured/estimate; break-even stated (A2, F1).
5. Marketing and sales assets ready in Arabic and English, unpublished until approved (H1, I1).
6. Staging demo functional with synthetic clinic scenarios (H2).
7. Security/operational risks documented with owners and mitigations (A1, K3).
8. A concrete pilot offer + first-customer acquisition path ready for OWNER approval (F2, I2).
9. Growth without proportional engineering: config-only onboarding (E2) is the measurable.
10. Every completion claim in `business/PROGRESS.md` cites a commit and evidence (D-003).
