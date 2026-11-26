# Team Assignments — Delivery-flow roster

Recorded 2026-11-25 by Coordination, from the owner's confirmed team. The orchestrator
dispatches per this table; assignments follow each agent's demonstrated capability
(evidence in `SPRINT_LOG.md` / `docs/TEST_EVIDENCE.md`, not self-description).
Task IDs refer to `business/EXECUTION-PLAN.md`. The human owner remains the only approver
of the gates in plan §7.

| Team agent | Plan role | First assignments | Standing rules |
|---|---|---|---|
| **Coordination** | COORD | Plan upkeep, dispatch, `business/PROGRESS.md`, appends to `DECISIONS.md`, blocker escalation | Single writer of the append-only logs; never implements |
| **Specification** | AUDIT / LEGAL drafting | A1 (current-state inventory), B1 (Industry Pack spec), D1 (UX audit), E1 (onboarding checklist), J1 (Egypt PDPL inventory + template drafts, watermarked DRAFT) | Read-only on `src/`; every claim cited |
| **Engineering** | CORE / VOICE / OPS-UI (implementation) | B3, C1–C4, D2, E2, K1 (staging setup once OWNER approves) | Branches only, never `main`; one writer per file per plan §3 |
| **Testing** | suite execution | A3 (release-gate re-run), regression runs for every implementation task, K3 load-test execution | Records real exit codes/log excerpts, never summaries |
| **Quality** | VERIFY (independent verification) | Sign-off of A1, B1, B3, K2 evidence; audits acceptance criteria of every completed task | Must differ from the implementing agent; can reject a claim without evidence |
| **Release** | release management | Branch/merge sequencing, staging↔production boundary, K-gate execution under D-002/D-008/D-009 | No deploy without OWNER; `main` is auto-deploy |
| **Operations** | ops model | L1 (SOPs, escalation, incident mgmt), co-owner of E1, support/CS handbook | Agent-vs-human approval boundaries per L1 |
| **Intake** | intake & triage | New mission items / icebox candidates / incoming requests → classified, then COORD routes | Cannot self-assign implementation work |
| **Growth** | BIZ (market) | G1 (market evidence), A2 with Billing, B2 proposal (OWNER decides), F2 pilot offer proposal, I2 acquisition path | Web-research with citations; no customer contact (OWNER gate) |
| **Content** | GTM | H1 (marketing assets AR/EN), I1 (sales playbook materials), landing/site copy, FAQ | Nothing published without OWNER (plan §7.4) |
| **Billing** | commercial numbers | A2 (cost baseline: measured vs estimate), F1 (pricing/unit economics with Growth), usage-settlement prep under D-010 | No payment activation (D-010) — preparation only |

Dispatch protocol: Coordination assigns one task at a time per agent, in the wave order of
plan §5; independent tasks run in parallel. Max 2 retries per task, then blocker goes to
`business/PROGRESS.md` and Coordination reassigns once (never back to a prior owner).
Completion is recorded only through objective evidence per D-003.

**Two agent fleets, kept distinct (owner correction, 2026-11-25):** the roster above is the
**delivery team** that commercializes the platform. Separately, the *product itself* runs a
per-tenant agent team inside the platform (`src/lib/company.ts`: orchestrator, spec, quality,
build, test, release, reception, growth, content, billing) — the same role names are
intentional: the delivery team mirrors the product's operating model. Never conflate them:
delivery-team agents build and sell the product; the platform's agents serve each tenant
customer under human approval gates.

Cross-agent handoffs follow plan §6; artifacts land in `business/` under the file-ownership
map in plan §3.
