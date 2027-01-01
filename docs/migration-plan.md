# Migration Plan (visual only — no functional changes)

Parity rule: production copy is Client Zero. The client copy derives from the same system and must never be more complete or more polished.

## Slices (ordered by risk, one pilot first)
1. **Slice M1 — foundation tokens (no visual change):** add `public/css/tokens.css` with the semantic token map from design-system-spec.md; link it from every static page; NO component changes. Token values chosen to match each page's current dominant values (see ui-inventory.md hex vocabulary) so the change is a no-op visually.
2. **Slice M2 — shared components:** extract button/badge/alert/input styles used by multiple pages into `public/css/components.css` fed by tokens.css; remove duplicated inline blocks in login.html / checkout / return pages (they re-declare the token set instead of linking it).
3. **Slice M3 — PILOT on one surface only:** the client console (`dashboard/index.html` + its `public/dashboard.html` twin). Consolidate the 26-hex inline theme onto tokens; keep both files in lockstep or collapse the twin into one source. Before/after screenshots (ar/en, desktop/mobile) for owner approval. Alternative pilot if preferred: the calls page (`public/client.html`).
4. **Slice M4 — landing family:** unify `public/index.html`, `landing/index.html` (LTR-English) and the client-owned landing trio onto tokens; decide ONE canonical landing for client-owned and delete/redirect the fork.
5. **Slice M5 — TS-embedded pages:** call lobby, Glass Box panels, report HTML, checkout/verify inline pages consume the same tokens (string templates — edit carefully, zero JS behavior change).
6. **Slice M6 — the big fork:** `src/lib/ui-assets.ts` (~1.2MB) inlines every public/*.html + css as TS strings. Replace the hand-maintained embed with a build step that reads the real files at deploy time (or generates the file). Root-cause fix; do AFTER visual parity is proven on live pages.
7. **Slice M7 — remaining surfaces + error pages** (`offline.html` etc.) + dead code removal (`src/lib/landing-page.ts` renderLandingPage is unreferenced — delete in its own commit after owner approval).

## Forks / duplicates to unify (from ui-inventory.md)
| Fork | Severity | Plan |
|---|---|---|
| ui-assets.ts embeds all public assets as strings | HIGH (root cause of divergence) | M6 build-step replacement |
| dashboard/index.html vs public/dashboard.html — two consoles | HIGH | M3 collapse to one source |
| client-owned/src/landing-page.ts vs client-owned/public/landing.html | MEDIUM | keep public as source, generate the TS |
| landing trio (public/index, landing/index, client-owned) | MEDIUM | M4 canonical decision |
| login/checkout inline token re-declarations | LOW | M2 link tokens.css |
| src/lib/landing-page.ts dead renderer | LOW | delete after approval |

## What was NOT touched
- No source file modified: only new docs (ui-inventory.md, design-system-spec.md, specimen.html, screenshots/, this plan).
- `client-owned/` runtime code: untouched (owner freeze respected).
- No commit/push: everything is uncommitted in the worktree `/workspace/mizan-design-spec`, branch `work/design-system-spec`, until the owner approves the spec + specimen.
- Functional bugs noticed during inventory are listed in docs/ui-inventory.md and deliberately NOT fixed in this effort.

## Pending owner decisions
1. Approve the token values (dark navy theme; purple #6C5CE7 mapped to --accent-strong, teal stays --accent).
2. Choose the pilot surface: client console OR calls page.
3. Choose the canonical client-owned landing (current worker-served /landing page vs the merged PR #225 page vs PR #226) so the other two can be retired.
