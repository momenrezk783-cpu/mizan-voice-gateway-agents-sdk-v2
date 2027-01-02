# Mizan Design System — Spec v1.0 (DRAFT — awaiting Momen's approval)

Scope: `mizan-voice-gateway-agents-sdk-v2` only. Applies first to Momen's copy (Client Zero); the client copy is derived from the same system and may never exceed it.
Status: SPEC ONLY — no code applied, no commits. Specimen page drafted separately.

## 1. Semantic color tokens

No raw hex in page CSS. All pages consume tokens via CSS custom properties.

| Token | Dark | Light | Usage |
|---|---|---|---|
| `--mz-bg` | `#0b0f14` | `#f6f4ef` | page background |
| `--mz-surface` | `#121821` | `#ffffff` | cards, panels, sidebar |
| `--mz-surface-2` | `#171f2b` | `#f0ede6` | inputs, rows, wells |
| `--mz-line` | `#232d3c` | `#e3ded4` | borders, dividers |
| `--mz-line-strong` | `#2e3b4e` | `#d0c9ba` | emphasis borders |
| `--mz-ink` | `#e8edf4` | `#1c2430` | primary text |
| `--mz-ink-dim` | `#8a97a8` | `#5c6b7d` | secondary text |
| `--mz-ink-faint` | `#5b6879` | `#9aa5b1` | placeholders, meta |
| `--mz-accent` | `#3ddc97` | `#149e6a` | primary actions, active nav |
| `--mz-accent-ink` | `#04120b` | `#ffffff` | text on accent |
| `--mz-accent-soft` | `rgba(61,220,151,.12)` | `rgba(20,158,106,.10)` | active nav bg, selected |
| `--mz-info` | `#5aa7f0` | `#2b6cb0` | informational state |
| `--mz-warn` | `#f0b429` | `#b77b0a` | warning state |
| `--mz-bad` | `#f0526a` | `#d0334e` | error/destructive |
| `--mz-bad-soft` / `-warn-soft` / `-info-soft` | 14% alpha tints | 10–12% alpha tints | status pill backgrounds |

State rule: status colors are semantic only (success/warn/danger/info) — never decorative. Gradients allowed only on progress/volume bars (`--mz-accent` → deep green).

## 2. Typography

- Latin: `Inter, -apple-system, "Segoe UI", sans-serif`. Arabic: `"Noto Sans Arabic", "Segoe UI", Tahoma, Arial, sans-serif` (system-provided on Android; no webfont download — performance budget).
- Monospace (ids, timestamps, codes, phone numbers): `"JetBrains Mono", ui-monospace, Consolas, monospace`, `direction:ltr; unicode-bidi:isolate` even in RTL.
- Scale (4px-based, mobile-first): `12 / 13 / 14 (body) / 15 / 17 / 20 / 24 / 32` px. Weights: 400 body, 500 secondary-emphasis, 600 component titles, 700–800 page titles only.
- Line-height: 1.55 body, 1.25 ≤20px headings, 1.15 ≥24px. Arabic line-height +0.05 over Latin at the same size.
- Rule: one `<h1>` per view; section headers are 12px uppercase (Latin) letterspaced, Arabic section headers use 14px/600 without letter-spacing (letter-spacing breaks Arabic).

## 3. Spacing, radius, elevation, z-index, breakpoints

- Spacing scale: 4 / 8 / 12 / 16 / 20 / 24 / 32 / 44 px (4px grid, no odd values).
- Radius: 10px (inputs, small chips), 14px (cards, panels), 99px (pills, avatars).
- Elevation (2 levels only): `--mz-shadow-1: 0 1px 3px rgba(0,0,0,.25)` (cards, dark) / `rgba(30,40,60,.08)` (light); `--mz-shadow-2: 0 8px 24px rgba(0,0,0,.35)` (modals only). No decorative shadows.
- Z-index bands: content 0 / sticky topbar 10 / sidebar mobile 20 / dropdown 30 / toast 40 / modal 50 / tour-overlay 60.
- Breakpoints: `520px` (phone), `780px` (tablet / sidebar collapse), `1060px` (max content width, centered). Sidebar becomes horizontal scroll bar ≤780px.

## 4. Motion

- Durations: 150ms (hover, focus, toggles) / 200ms (dropdowns, toasts) / 250ms (view transitions, modals).
- Easing: `cubic-bezier(.2,.7,.3,1)` out; enter animations `translateY(4px)→0 + opacity`.
- `@media (prefers-reduced-motion: reduce)`: all transitions/animations ≤0ms; loading spinners become static indicators.
- No parallax, no autoplaying decorative animation. Wave/device animations run only while their feature is active.

## 5. RTL / direction rules

- Layout: logical properties everywhere (`margin-inline-*`, `padding-inline-*`, `inset-inline-*`, `border-inline-*`). Fallbacks for `left/right` only where WebView <87 is a target (toggle knobs use explicit `[dir="rtl"]` overrides).
- Icons: directional icons flip in RTL (arrows, chevrons, "back"); object icons never flip. Implemented via `[dir="rtl"] .i-flip { transform: scaleX(-1) }` class on directional icons only.
- Mixed text: phone numbers, IDs, URLs, versions, email → wrap in `.mz-bidi` (`direction:ltr; unicode-bidi:isolate; display:inline-block`).
- Arabic numerals: use Western digits (0-9) inside data/tables; Arabic-Indic digits only if the owner requests them for prose copy.
- Dates: `Intl.DateTimeFormat(activeLocale)` — `ar-EG` for Arabic UI, `en-GB` for English; never hand-formatted strings.
- Mixed ar/en sentences: Arabic phrases embedded in English copy get `unicode-bidi:plaintext` on their span.

## 6. Accessibility

- Contrast: AA minimum — `--mz-ink` on `--mz-bg` = 13.8:1 (dark) / 12.9:1 (light); `--mz-ink-dim` ≥ 4.6:1 both themes; `--mz-accent` as text ≥ 3:1 only at ≥18px bold, otherwise use `-dim` for text roles. Status pills use tinted backgrounds + dark-mode-tuned text colors (listed tokens pass AA).
- Focus: visible `:focus-visible` ring — `outline: 2px solid var(--mz-accent); outline-offset: 2px`, never `outline:none`. Keyboard order follows DOM; skip-to-content link on page shells.
- Hit targets ≥ 40×40px (mobile). Tables on mobile get row tap targets or card fallback.
- Aria: status pills carry `role="status"`; toasts `aria-live="polite"`; modals `role="dialog" aria-modal="true"` + focus trap + Esc close; icon-only buttons require `aria-label` in the active language; tables get `<caption>` or `aria-label`.
- Language: `html[lang]` + `dir` switch together; `lang` attributes on embedded foreign-language spans.

## 7. Performance budget (hard limits)

- Zero new runtime dependencies (no JS/CSS libraries, no webfonts, no analytics — analytics ban is permanent by product rule).
- CSS: ≤ 60KB gzip total per page (target: one shared tokens+components file ~12KB + one surface file). Current estate is 7041 lines across 10 files → consolidation planned in migration.
- JS: no new inline script >15KB per page; defer non-critical.
- Images: SVG inline only; no base64 >4KB; no external image hosts.
- First paint target: <1.0s on 3G-fast for dashboard (no blocking requests beyond own CSS).

## 8. Component contract (summary — full states in specimen)

Every component documents: variants / hover / focus-visible / active / disabled / loading / error / RTL / mobile / a11y.

- **Button**: primary (accent bg), secondary (surface + line border), ghost, danger. Loading = inline spinner + `aria-busy`. Disabled = 45% opacity, no pointer. RTL: icon order follows logical flow.
- **Input / Select / Textarea**: surface-2 bg, line border, radius 10px; focus ring on wrapper; error state = bad border + 13px message with `aria-describedby`; disabled styling; numeric/mono inputs get `.mz-bidi`.
- **Card**: surface bg, line border, radius 14px, shadow-1; header 13px uppercase (en) or 14px/600 (ar); hover lift only for clickable cards.
- **Table**: sticky header row, row hover surface-2, status column = pill; mobile: horizontal scroll with sticky first column OR card-list fallback; RTL: column order mirrors automatically via logical layout.
- **Badge/status pill**: 11px/600, pill radius, semantic tint backgrounds; carries `role="status"`.
- **Alert/Toast**: surface card with inline-start semantic border 3px; toast auto-dismiss 5s, `aria-live=polite`; alert dedupe rule (max 1 per key visible).
- **Modal/Drawer**: shadow-2, focus trap, Esc, backdrop rgba(0,0,0,.5); RTL: drawer opens from inline-start.
- **Tabs**: underline style (2px accent), keyboard arrow navigation, `role=tablist/tab/tabpanel`.
- **Sidebar/Nav**: active item = accent-soft bg + accent text + leading dot; collapsed (mobile) horizontal scroll; `aria-current="page"`.
- **Tool card** (tools/MCP): icon slot, title, description, connection state pill, primary action; not-connected state shows a muted "connect" CTA — never a fake connected state.
- **Call status**: pill per state (active·DO=info, waiting human=warn, resolved=ok, failed=bad, dedupe=bad) + mono id; live indicator = pulsing dot (disabled under reduced-motion).
- **Empty/loading/error/not-connected**: dedicated illustrated-lite blocks (emoji icon + 14px dim text + optional action button); loading = skeleton rows (surface-2 shimmer, static under reduced-motion); error states always offer a retry action wired to real behavior — no fake states anywhere.

## 9. Parity rule (locked)

Momen's copy = Client Zero = the source of truth. The client-facing copy inherits the same tokens/components and can only differ by (a) copy content, (b) removed owner-only surfaces. Client copy may never gain a component, state, or polish level absent from Client Zero. All shared UI ships from one tokens file + one components file; surface CSS only maps existing components.

## 10. Migration plan (proposed slices — for approval, nothing applied)

1. **Slice F (foundation)**: one `tokens.css` + `components.css` (from this spec), loaded first on pilot surface only.
2. **Slice C (components)**: button/input/card/table/badge/alert/modal contracts land in components.css with all states.
3. **Slice P (pilot)**: ONE surface — recommended: Calls view (already closest to the system) — screenshot before/after, owner approval gate.
4. **Slice 1..n**: remaining surfaces in inventory-priority order (inventory doc in progress), one per slice, each with before/after screenshots and owner sign-off.
5. **Fork unification**: client-theme.css / client-call.css / dashboard.css / workspace.css overlaps collapse into the token system per the inventory's fork list; client copy derives, never forked further.

Every slice: visual-only (bug findings logged separately), no deps, no production/DNS/channel changes, no commit/push without explicit owner approval.
