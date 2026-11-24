# Icebox — Valuable, non-essential future opportunities

Parking lot for work that is real but not on the shortest path to the first paying customer.
Items move out only via the decision process in `DECISIONS.md`, with an owner-approved
priority change recorded in `business/EXECUTION-PLAN.md` and `business/PROGRESS.md`.

## Product & platform

- **Additional Industry Packs** beyond the first 2–3 (law firms, clinics, retail/e-commerce,
  real estate, professional services, accounting, logistics, education, SMEs) — mission §3
  lists nine; only the first pack is on the critical path.
- **BYON phone bridge (P2)** — existing backlog: authenticated PBX/media bridge with permitted
  carrier, transfer/hangup and codec tests. Gated on carrier/telecom authorization (D-005,
  D-006, D-011). Kept lab-only.
- **Payments provider selection and activation** — forbidden until D-010 is superseded by the
  owner; needs Egyptian merchant onboarding, currency and refunds due diligence.
- **Additional provider connectors** — Zoho Desk, Zoho Flow / n8n adapters, further calendar
  providers; per `docs/PRODUCT_EXPANSION_2026-11-21.md`, only after the integration outbox (C2)
  lands.
- **Optional Chirp 3 TTS service** — `services/chirp-tts` exists; enabling on production
  requires Egyptian-Arabic pronunciation and time-to-first-audio evaluation on real calls.

## Experiments (from docs/PRODUCT_EXPANSION_2026-11-21.md, ordered by its own guidance)

- Recover unfinished requests (opt-in follow-up) and cancelled-appointment waitlist — the
  waitlist follows verified booking synchronization.
- Campaign attribution — after task receipts and operator inbox land.
- Conversation release lab — replay synthetic Egyptian scenarios against candidate prompts and
  voices.
- Knowledge drafts with owner approval gates; employee assistance mode.
- Employee handoff brief (curated summary rather than raw transcripts).

## Commercial expansion

- White-label / reseller program, enterprise dedicated deployments, international expansion
  beyond Egypt, annual-contract tiering — all after first paying customer and repeatable
  delivery (mission Phases 4–5).
- Paid advertising — only after low-cost organic channels are exercised (mission §9 priority).
- Additional AI-native modules (document analysis, internal research, decision support,
  employee assistants) — evaluate against measured operator demand before building.

## Deferred platform work

- Langfuse turn tracing rollout (optional binding already stubbed).
- Load testing beyond the concurrent-call smoke test; independent penetration test (tracked as
  K3, parked until staging exists).
