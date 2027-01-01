# Mizan Design System Spec (v1 — awaiting approval)

> Status: **DRAFT for owner approval.** No page has been restyled yet. This spec describes
> the target system; migration happens slice-by-slice after sign-off (see MIGRATION PLAN below).
> Rule of parity: **the owner's copy is Client Zero and the origin.** The client copy is
> derived from the same system and must never be richer or prettier than it.
> Baseline audit date: 2026-12-31 · repo `mizan-voice-gateway-agents-sdk-v2` @ `b04040e` (origin/main).

## 0. Why this exists (current state, measured)

- 10 CSS files, 7,041 lines total; 5 pages carry their own inline `<style>` blocks
  (`login.html`, `company.html`, `offline.html`, `preview-improvement.html`, `client-owned.html`).
- Raw hex colors dominate: **100+ distinct hex values** across CSS; the top 20 values account
  for ~290 uses (`#fff`/`#ffffff` used 125× as two spellings of the same white).
- Semantic token systems are forked: base tokens (`--bg --ink --border --surface --red …`)
  are **redefined in 7 files**, and a parallel prefixed system `--ws-*` (30+ tokens)
  is redefined in 6 files. Two themes (Mizan blue/teal + "Moss & Paper" green client theme)
  coexist without a shared layer.
- Arabic-first RTL is handled per-file, not centrally (icon mirroring and number direction
  are ad-hoc).

## 1. Semantic color tokens

Single source: `public/css/tokens.css` (new, ~120 lines, no dependencies). No raw hex outside
this file once a surface migrates. Naming: `--mz-<role>` (dark-theme-aware via
`color-scheme` + one `[data-theme="dark"]` override block).

| Token | Light | Dark | Role |
|---|---|---|---|
| `--mz-bg` | `#f4f6f9` | `#10161c` | page background |
| `--mz-surface` | `#ffffff` | `#18222b` | cards, panels |
| `--mz-surface-2` | `#f7f9fc` | `#1e2a34` | sunken areas, table stripes |
| `--mz-ink` | `#1b2733` | `#e8eef4` | primary text (AA on bg/surface) |
| `--mz-muted` | `#627d98` | `#9fb3c8` | secondary text (AA on surface) |
| `--mz-border` | `#dfe6ee` | `#2a3a46` | hairlines, card borders |
| `--mz-border-strong` | `#b9c8d8` | `#3a5062` | input borders, dividers |
| `--mz-accent` | `#0f6e84` | `#5fc4d6` | links, primary buttons |
| `--mz-accent-soft` | `#e8f7f9` | `#1d3a44` | selected backgrounds, chips |
| `--mz-ok` | `#2f9e77` | `#6fd3a9` | success / resolved |
| `--mz-ok-soft` | `#e7f7f1` | `#1d3d33` | success chip bg |
| `--mz-warn` | `#b7791f` | `#ffda98` | waiting / attention |
| `--mz-warn-soft` | `#fdf3e0` | `#3d2f14` | warn chip bg |
| `--mz-danger` | `#c05656` | `#ff8a8a` | errors, destructive |
| `--mz-danger-soft` | `#fdeeee` | `#3d2323` | danger chip bg |
| `--mz-focus` | `#245edb` | `#7ce8f3` | focus ring only |

Legacy mapping (compat shim inside `tokens.css`, deleted per migrated slice):
`--bg→--mz-bg`, `--ink→--mz-ink`, `--border→--mz-border`, `--surface→--mz-surface`,
`--red→--mz-danger`, `--ws-*` → nearest `--mz-*` (table in appendix of the specimen page).

**No other hex literals** in migrated files. Gradients allowed only via
`--mz-gradient-hero` (defined once).

## 2. Typography

- Arabic+Latin stack (no webfont download; system stack only — performance rule):
  `"Segoe UI", Tahoma, system-ui, -apple-system, "Noto Sans Arabic", sans-serif`.
- Sizes on a 4px-friendly scale (`--mz-fs-*`): `12 / 13 / 14 / 15 / 17 / 20 / 24 / 32 / 44`.
  Body = 15/1.7 Arabic (1.6 Latin). Headings line-height ≤ 1.35.
- Weights: 400 / 600 / 700 / 800 only (800 for brand+KPI numerals).
- Arabic adjusts: `letter-spacing: 0` always in Arabic; Arabic headings may raise
  line-height to 1.45. Latin embeds keep `letter-spacing` ≥ 0.01em only for uppercase labels.
- Numerals: Latin digits (`font-variant-numeric: tabular-nums`) inside tables/KPIs;
  Arabic-Indic digits never mixed inside one number.

## 3. Spacing, radius, elevation, z-index, breakpoints

- Space scale (`--mz-s-*`): `2 4 8 12 16 20 24 32 48 64` (4px grid; odd values forbidden
  in new CSS).
- Radius: `--mz-r-sm:8px --mz-r:14px --mz-r-lg:20px --mz-r-pill:999px`.
- Elevation (3 levels, defined once): `--mz-e1` (card), `--mz-e2` (dropdown/popover),
  `--mz-e3` (modal). Dark theme = border-lightening instead of heavy shadow.
- z-index scale: `0 base / 10 sticky / 20 overlay / 30 drawer / 40 modal / 50 toast`.
  No bare `z-index: 9999`.
- Breakpoints: `sm 480 / md 768 / lg 1024 / xl 1280`. Mobile-first.
- Container: max-width `980px` (marketing) / fluid (app shell).

## 4. Motion

- Durations: `--mz-t-fast:150ms --mz-t:220ms --mz-t-slow:320ms`.
- Easing: `--mz-ease: cubic-bezier(.2,.7,.3,1)`; linear only for progress bars.
- Animated properties limited to `opacity, transform, color, background-color, border-color`.
- Respect `@media (prefers-reduced-motion: reduce)`: transitions/animations ≤ 1ms,
  no autoplaying carousels.

## 5. RTL / direction rules

- The document sets direction (`dir` attribute); components never hard-code `direction`.
- **Icons:** directional icons (arrows, chevrons, back/forward, send, external-link) flip
  via `[dir="rtl"] .mz-icon-flip { transform: scaleX(-1) }`. Non-directional icons
  (phone, mic, check, warning) never flip.
- Mixed Arabic/Latin text: wrap Latin/numeric fragments in `<bdi>` or `dir="auto"` when
  user-generated; CSS `unicode-bidi: plaintext` for message bodies.
- Phones/emails/IDs: always `dir="ltr"` inline containers, `tabular-nums`.
- Dates: Arabic UI uses `ar-EG` formatting via `Intl.DateTimeFormat` (one helper, not
  per-page `toLocaleString` variants); Gregorian calendar unless marked otherwise.

## 6. Accessibility

- Contrast: body text ≥ 4.5:1, large text/UI ≥ 3:1 (tokens above are pre-verified; any
  new color must pass before merge).
- Focus: `:focus-visible { outline: 2px solid var(--mz-focus); outline-offset: 2px }` —
  visible on every interactive element; `:focus` fallback for non-supporting engines.
- Keyboard: all actions reachable by Tab in DOM order; modals trap focus and restore it
  on close; drawers close on Escape.
- ARIA: icon-only buttons need `aria-label`; status changes use `role="status"`;
  navigation landmarks labelled in the page language; tables get `<th scope>`.

## 7. Performance budget (hard limits)

- No new runtime dependencies (JS or CSS frameworks). Zero webfont downloads.
- `tokens.css` ≤ 6 KB. Any single migrated page's CSS ≤ 40 KB (today's worst:
  workspace.css 2,504 lines). JS per page ≤ 120 KB before migration work begins.
- First paint of marketing pages: no blocking third-party requests at all.

## 8. Component contract (variants + states)

Documented exhaustively in `public/specimen.html` (staging-only until approval).
Every component below implements: `default / hover / focus-visible / active / disabled /
loading / error / empty / not-connected`, in **both** RTL (ar) and LTR (en), desktop + mobile.

| Component | Variants | Notes |
|---|---|---|
| Button | primary / outline / ghost / danger; sm/md/lg; icon-only | spinner replaces label on loading (width preserved) |
| Input / Select / Textarea | default, with label+hint, error, disabled, readonly | error text in `--mz-danger`, never color-only (icon+text) |
| Card | flat / elevated / interactive | interactive = focusable, Enter/Space activate |
| Table | sticky header variant, row states (selected, muted, deleted) | RTL: first column stays start-aligned |
| Badge/status | ok, warn, danger, info, neutral | dot+text, never color-only |
| Alert / Toast | info, ok, warn, danger; toast auto-dismiss ≥ 5s + close button | `role="status"`/`role="alert"` |
| Modal / Drawer | modal (focus trap), drawer (Escape, overlay click) | rtl side = inline-start |
| Tabs | underline variant | arrow-key navigation, `aria-selected` |
| Sidebar / Nav | app sidebar, mobile drawer, breadcrumb | active state = accent-soft bg + 3px accent edge |
| Tool card | icon, title, description, status footer | used in tools/MCP grid |
| Call status | idle / connecting / live / ended / error | live = pulsing dot (disabled under reduced-motion) |
| Empty / Loading / Error / Not-connected | skeletons for loading; retry button on error | empty states offer the next action, never dead ends |

## 9. Migration plan (slices, risk-ordered)

1. **S0 foundation** — add `tokens.css` + legacy var shim; zero visual change (shim maps
   old names to new values). Verify: all pages pixel-identical.
2. **S1 shared components** — buttons, inputs, badges, alerts restyled from tokens;
   inline `<style>` pages (login/company/offline) absorb the shim first.
3. **S2 pilot surface** — **one** surface only: the Client Console (`client.html`) OR the
   calls page (owner picks). Before/after screenshots at ar/en × desktop/mobile for approval.
4. **S3 parity gate** — derive the client-owned console from the approved system; the
   derived copy must be a subset (parity rule above). Unify forks: delete `--ws-*`
   duplication and client-theme fork by pointing both at tokens.
5. **S4+ remaining surfaces** one slice each (workspace → dashboard → auth pages),
   each with before/after screenshots and its own approval.

### Approved decision (owner, 2026-12-31): ONE landing page, no client landing

- The product has **a single landing surface** (`/` → `public/index.html`).
- **No landing page for the client copy** — `public/client-owned.html` is scheduled for
  **deletion in S3** (it is committed code today; deletion happens as its own reviewed
  change, not silently).
- Other duplicate marketing surfaces fold into the one landing or get deleted:
  `preview-improvement.html` (366-ln duplicate prototype) → **delete in S4**;
  `dashboard/index.html` prototype stays reference-only until S3 deletes it after parity.

## 10. Forks / duplication found (unify, don't decorate)

| Fork | Evidence | Unify plan |
|---|---|---|
| Base tokens ×7 files | `--bg/--ink/--border` redefined in 7 CSS files | S0 shim → S4 deletes per-file definitions |
| `--ws-*` system ×6 files | 30+ tokens redefined in 6 files | map in S0 shim, remove in S3 |
| Client theme fork | `client-theme.css` (367 lines) vs dashboard.css green/blue split | S3: one theme layer, two palettes via `[data-theme]` |
| Inline `<style>` pages ×5 | login/company/offline/preview-improvement/client-owned | absorb shim S1; inline blocks shrink to layout-only |
| Dashboard prototype | `dashboard/index.html` (424-line standalone prototype with its own styles) | treat as reference-only; not a migration source |
| Legacy client-owned landing | `public/client-owned.html` inline styles (mine, self-contained by design) | rebase onto tokens in S3 parity step |

## 11. Not touched (explicitly out of this step)

- No page restyled; no JS behavior changed; `src/` untouched; no commit/push/deploy.
- Bugs discovered during audit are logged separately in `docs/UI_AUDIT_2026-12-31.md`,
  not fixed in this step.
- `client-owned/` is frozen per owner instruction (2026-12-31) — its parity derivation
  waits for explicit approval of this spec.
