# Mizan UI Inventory + Visual-Fork Audit

Repo: `/workspace/mizan-design-spec` (branch `work/design-system-spec`, HEAD `b04040e` = `origin/main`).
Scope: every HTML surface — static files (`public/**`, `dashboard/**`, `client-owned/public/**`, `landing/**`), TypeScript modules emitting HTML (`src/lib/*.ts`, `src/index.ts`, `client-owned/src/landing-page.ts`), and the route dispatch in `src/index.ts` (company-worker.ts contains no HTML routes; it is an agent harness).

## 1. Serving architecture (src/index.ts dispatch)

- `EMBEDDED_UI_ASSETS` (`src/lib/ui-assets.ts`, ~1.2 MB of inlined HTML/CSS/JS strings) serves these normalized paths **before** static assets are consulted: `/`, `/index.html`, `/about`, `/login`, `/signup`, `/checkout/return`, `/reset-password`, `/client`, `/support`, `/dashboard`, `/search`, `/workspace`, `/learning`, `/company.html`, plus CSS (`/css/site.css`, `landing.css`, `call-lobby.css`, `dashboard.css`, `workspace.css`, `workspace-app.css`, `voice.css`, `call-button.css`) and JS. **These embedded bodies duplicate the files in `public/` and `public/css/`.**
- Dynamic HTML: `/call/:slug` → `renderCallLobbyPage` (`src/lib/call-lobby-page.ts`); `/c/:slug(/embed)` and `/widget/:slug` → tenant call surfaces; `/api/{client,admin}/glassbox/workspace` → Glass Box panel (`src/lib/glassbox.ts`); `/api/{client,admin}/glassbox/executions/...` → execution panel (`src/lib/glassbox-execution-panel.ts`); stored reports → `storedReportHtml` (`src/lib/report-files.ts`).
- `src/index.ts` also contains inline HTML: an error/verify page and the `injectPublicContact` patcher (`src/lib/public-pages.ts`).
- Everything else falls through to `env.ASSETS.fetch` (static `public/`).
- `renderLandingPage()` (`src/lib/landing-page.ts`, 62 KB full page) and `renderPublicPage()` (`src/lib/public-pages.ts`) are **exported but not referenced by the dispatch grep** — dead/near-dead forks of the landing page.

## 2. Surface table

| # | Name | Route | Files | Ownership | CSS source | RTL? | Duplication | Priority | Static-renderable |
|---|------|-------|-------|-----------|-----------|------|-------------|----------|-------------------|
| 1 | Public landing | `/`, `/index.html` | `public/index.html` + **exact fork** embedded in `src/lib/ui-assets.ts` | shared | linked `site.css`, `call-button.css`, `landing.css` | RTL `lang=ar` (lang toggle) | exact fork (static vs embedded copy) | 1 | yes |
| 2 | Landing renderer (TS) | (unused / dead) | `src/lib/landing-page.ts` | shared | inline `<style>` in TS + same linked CSS | RTL, lang toggle | partial fork of surface 1 | 4 | yes |
| 3 | English marketing landing | `/landing/index.html` (static asset path) | `landing/index.html` | shared | inline `<style>` in page | **LTR `lang=en`** | independent styling (EN fork of landing) | 3 | yes |
| 4 | About | `/about`, `/about.html` | `public/about.html` + embedded copy | shared | `site.css` | RTL | exact fork | 4 | yes |
| 5 | Client console | `/client`, `/client.html` | `public/client.html` (100 KB) + embedded copy | shared | `dashboard.css`, `workspace.css`, `client-call.css`, `client-theme.css` | RTL, ar/en toggle | exact fork; plus Glass Box nav injection at serve time | 1 | yes |
| 6 | Admin console (vendor) | `/dashboard`, `/dashboard.html` | `public/dashboard.html` + embedded copy | shared | `dashboard.css`, `workspace.css` | RTL | exact fork | 1 | yes |
| 7 | Admin console (repo copy) | not served (dead) | `dashboard/index.html` | shared | inline `<style>` (26 hexes) | RTL, no lang attr | partial fork of surface 6 (second console implementation, inline CSS) | 3 | yes |
| 8 | Login | `/login`, `/login.html` | `public/login.html` + embedded copy | shared | inline `<style>` in page (19 hexes) | RTL | exact fork; inline theme duplicates `client-theme.css` tokens | 1 | yes |
| 9 | Signup | `/signup` | `public/signup.html` + embedded copy | shared | `site.css` | RTL | exact fork | 2 | yes |
| 10 | Register | `/register.html` (static only) | `public/register.html` | shared | `site.css` | RTL | partial fork of /signup | 3 | yes |
| 11 | Reset password | `/reset-password` | `public/reset-password.html` + embedded copy | shared | `site.css` | RTL | exact fork | 2 | yes |
| 12 | Checkout return | `/checkout/return` | embedded only (`ui-assets.ts`) | shared | inline | RTL | fork-of-login-style block | 3 | no (needs env) |
| 13 | Search page | `/search` | `public/search.html` + embedded copy | shared | `dashboard.css` | RTL | exact fork | 3 | yes |
| 14 | Support | `/support` | `public/support.html` + embedded copy | shared | `site.css`, `workspace.css` | RTL | exact fork | 3 | yes |
| 15 | Workspace app | `/workspace` | `public/workspace.html` + embedded copy | shared | `workspace.css`, `workspace-app.css` | RTL | exact fork | 2 | yes |
| 16 | Learning review | `/learning` | `public/learning.html` + embedded copy + `js/learning-review.js` | shared | `dashboard.css` | RTL | exact fork | 3 | yes |
| 17 | Company ops page | `/company.html` | `public/company.html` + embedded copy | shared | `dashboard.css` | RTL | exact fork | 3 | yes |
| 18 | Offline/error page | (SW fallback) | `public/offline.html` | shared | inline (2 hexes) | RTL | none | 4 | yes |
| 19 | Improvement preview | `/preview-improvement.html` (static) | `public/preview-improvement.html` | shared | inline (30 hexes) | RTL | independent styling | 5 | yes |
| 20 | Client-owned marketing page | `/client-owned.html` (static) | `public/client-owned.html` | shared (vendor copy of client-owned) | inline (20 hexes) | RTL | partial fork of client-owned surfaces | 3 | yes |
| 21 | Call lobby (tenant) | `/call/:slug` | `src/lib/call-lobby-page.ts` + `public/css/call-lobby.css` (+ embedded copy of CSS) | shared | linked `call-lobby.css` | RTL | none (unique TS render) | 1 | needs tenant env (fixture-able) |
| 22 | Tenant call page | `/c/:slug`, `/c/:slug/embed` | dispatch in `src/index.ts` → call surfaces | shared | `voice.css`, `call-button.css` | RTL | shares voice.css fork | 2 | needs env |
| 23 | Glass Box workspace panel | `/api/{client,admin}/glassbox/workspace` | `src/lib/glassbox.ts` | shared | inline in TS (7 hexes) | RTL | independent styling | 3 | needs auth env |
| 24 | Glass Box execution panel | `/api/{client,admin}/glassbox/executions/...` | `src/lib/glassbox-execution-panel.ts` | shared | inline in TS (7 hexes) | RTL | fork of surface 23 styling | 4 | needs auth env |
| 25 | Stored report HTML | report files API | `src/lib/report-files.ts` | shared | inline (7 hexes) | RTL | independent styling | 4 | no |
| 26 | Public contact injector | (patch of `/`, `/about`) | `src/lib/public-pages.ts` | shared | — | RTL | markup patch over 1/4 | 5 | yes |
| 27 | Verify/error page | inline in `src/index.ts` | `src/index.ts` | shared | inline `site.css`/`voice.css` refs | RTL | partial fork | 4 | partial |
| 28 | Client-owned landing | client-owned install root | `client-owned/public/landing.html` + `LANDING_PAGE_HTML` embedded in `client-owned/src/landing-page.ts` (served by `slice2-routes.ts`) | **client-owned** | inline `<style>` in TS (25 hexes) | RTL | exact fork (static vs TS copy) | 2 | yes |
| 29 | Client-owned "what" page | `client-owned/public/landing-what.html` | same | client-owned | inline (14 hexes) | RTL | partial fork of 28 (dark purple palette `#6C5CE7` — diverges from brand `#0B2D4B/#1BA6B8`) | 3 | yes |
| 30 | Client-owned "how" page | `client-owned/public/landing-how.html` | same | client-owned | inline (13 hexes) | RTL (no lang attr) | partial fork of 28 | 3 | yes |

Channel backends (`messenger-personal.ts`, `whatsapp-personal.ts`, `telegram-personal.ts`) matched the `<html` grep only via small inline error-fragment strings in API JSON responses — counted as fragments, not surfaces. `company-worker.ts` serves no HTML.

## 3. CSS color-hex vocabulary per surface/file (distinct raw hex count)

| File / CSS source | Distinct hex colors |
|---|---|
| `public/css/landing.css` | 89 |
| `public/css/site.css` | 74 |
| `public/css/voice.css` | 71 |
| `public/css/workspace.css` | 61 |
| `public/css/call-lobby.css` | 58 |
| `public/css/workspace-app.css` | 54 |
| `public/css/client-theme.css` | 45 |
| `public/css/dashboard.css` | 40 |
| `public/css/client-call.css` | 19 |
| `public/css/call-button.css` | 8 |
| `src/lib/ui-assets.ts` (all embedded copies) | 329 (superset of the above) |
| `src/lib/landing-page.ts` | 5 |
| `src/lib/glassbox.ts` + `glassbox-execution-panel.ts` | 7 each |
| `src/lib/report-files.ts` | 7 |
| `src/index.ts` (inline pages) | 3 |
| `public/login.html` (inline) | 19 |
| `public/client-owned.html` (inline) | 20 |
| `public/preview-improvement.html` (inline) | 30 |
| `public/client.html` (inline bits) | 8 |
| `public/index.html` (inline bits) | 5 |
| `dashboard/index.html` (inline) | 26 |
| `landing/index.html` (inline) | 18 |
| `client-owned/public/landing.html` | 25 |
| `client-owned/public/landing-how.html` | 13 |
| `client-owned/public/landing-what.html` | 14 |
| `client-owned/src/landing-page.ts` | 25 |
| `public/offline.html` | 2 |
| `public/search.html` / `support.html` / `dashboard.html` | 1–3 |

## 4. Duplication classification

**Exact forks**
- `EMBEDDED_UI_ASSETS` (ui-assets.ts) ⇄ `public/*.html` and `public/css/*.css`: the entire static UI is duplicated as inlined TS strings (≈1.2 MB). Any visual change must be made twice or it diverges. This is the single largest fork risk.
- `client-owned/src/landing-page.ts` (`LANDING_PAGE_HTML`) ⇄ `client-owned/public/landing.html`.

**Partial forks**
- `src/lib/landing-page.ts` (renderLandingPage, currently unreferenced) vs `public/index.html` — same brand palette, divergent markup.
- `dashboard/index.html` vs `public/dashboard.html` — second admin console implementation with its own 26-hex inline theme.
- `public/register.html` vs `public/signup.html` — two signup flows.
- `public/client-owned.html` vs the `client-owned/public/landing*.html` trio.
- Glass Box execution panel vs Glass Box workspace panel (shared 7-hex theme, duplicated blocks).
- Login/checkout-return inline theme blocks re-declare the `client-theme.css` token set (`--primary:#0B2D4B`, `--secondary:#087E8B`, `#1BA6B8` focus ring) instead of linking it.

**Independent styling**
- `landing/index.html` — English LTR landing with its own 18-hex vocabulary (no shared tokens).
- `public/preview-improvement.html` — 30-hex standalone theme.
- `client-owned/public/landing-how.html` / `landing-what.html` — dark `#0B0F1A`/`#6C5CE7` purple palette that diverges entirely from the Mizan navy/teal brand palette.
- Glass Box, report files, offline page — small self-contained themes (acceptable).

## 5. RTL / language observations

- All production surfaces are `lang="ar" dir="rtl"`; the workspace/client/dashboard consoles add an ar/en toggle (`setLang`/`applyLang`, `<html>` dir switched at runtime). `landing/index.html` is the only LTR-English-first surface; `landing-how.html` and `dashboard/index.html` set `dir=rtl` without `lang="ar"`.
- CSS files are not inherently RTL-aware; RTL is carried by the HTML. Logical-property usage (`padding-inline`, `margin-block`) is present in `workspace*.css`/`dashboard.css` but older files (`landing.css`, `site.css`) still use physical properties in places — flag for the design-system migration.

## 6. Baseline screenshot feasibility

Statically renderable by file:// or local HTTP without secrets: surfaces 1–20, 26, 28–30 (25 of 30). Surfaces 21–22 need a tenant fixture (slug + manifest), 23–25 need an authenticated session/D1 (feasible only with a seeded staging worker), 12/27 need env-dependent branches.

## 7. Recommended migration priorities (summary)

1. Deduplicate `EMBEDDED_UI_ASSETS` ⇄ `public/` (build-time generation from the static files) — affects 12 surfaces at once.
2. Consolidate client + dashboard consoles onto `client-theme.css` tokens; delete `dashboard/index.html` fork.
3. Retire dead `src/lib/landing-page.ts` / `renderPublicPage` and the stray `landing/index.html` EN fork (or fold it into the bilingual landing).
4. Re-theme client-owned landing trio onto the brand palette.
5. Extract inline themes from login / checkout-return / preview-improvement into the shared token sheet.
