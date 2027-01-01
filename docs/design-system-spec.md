# Mizan Design System Spec

Version 1.0 · branch `work/design-system-spec` · companion to `docs/ui-inventory.md`.

This spec defines the single source of truth for colors, type, spacing, motion, RTL behavior, accessibility, performance, and component contracts across all 30 UI surfaces inventoried in `docs/ui-inventory.md`. It is written for a **dark navy theme**, **Arabic-first RTL product**, with English LTR supported via the same tokens. Where Arabic and Latin differ (line-height, numeral shaping, bidi), both are specified.

---

## 1. Token definitions

All tokens are CSS custom properties declared once on `:root` in a single `tokens.css` (see §9). Values are hex/rgba only — no computed color functions that could break older Safari in the embedded assets.

### 1.1 Core palette (dark navy theme)

```css
:root {
  /* Surfaces */
  --bg-canvas:   #0B0F1A;  /* page background — near-black navy */
  --bg-surface:  #101828;  /* cards, panels, table rows */
  --bg-elevated: #1A2233;  /* modals, drawers, dropdowns, toasts, popovers */
  --bg-inverse:  #F5F7FA;  /* light-on-dark inverse surfaces (selected nav pills, inverse banners) */

  /* Text */
  --text-primary:   #F5F7FA; /* headings, body copy */
  --text-secondary: #B8C4D4; /* supporting copy, table cells */
  --text-muted:     #8494A8; /* placeholders, timestamps, captions */
  --text-on-accent: #06283D; /* text/icons sitting ON accent fills (teal buttons) */

  /* Borders */
  --border-subtle: #22304A; /* hairlines, dividers, card outlines, table rules */
  --border-strong: #3A4A66; /* input borders, hover outlines, pressed dividers */

  /* Accent */
  --accent:        #1BA6B8; /* brand teal — primary actions, links, active nav, focusable affordances */
  --accent-soft:   rgba(27, 166, 184, 0.14); /* tinted backgrounds: selected rows, soft badges, hover washes */
  --accent-strong: #6C5CE7; /* emphasis accent — primary CTA fills, "live"/AI moments, active step indicators */

  /* Status (foreground/icon hues; each has a soft background twin) */
  --status-success: #2FBF71;  --status-success-soft: rgba(47, 191, 113, 0.14);
  --status-warning: #F5B942;  --status-warning-soft: rgba(245, 185, 66, 0.14);
  --status-danger:  #F2606B;  --status-danger-soft:  rgba(242, 96, 107, 0.14);
  --status-info:    #4C9EEB;  --status-info-soft:    rgba(76, 158, 235, 0.14);

  /* Focus */
  --focus-ring: #4C9EEB; /* 2px solid ring, offset 2px (see §6) */
}
```

### 1.2 Mapping the client-owned purple `#6C5CE7`

**Decision: `#6C5CE7` becomes `--accent-strong`.**

Justification:
- `--accent` (`#1BA6B8`, teal) remains the brand color — it already carries links, active states, and the majority of interactive affordances across `site.css`/`dashboard.css`. Repointing it to purple would re-skin every surface at once and break brand recognition on the marketing and call-lobby surfaces.
- The purple appears only in client-owned pages (`public/client-owned.html`, `client-owned/src/landing-page.ts`, client console accents) as a **higher-emphasis action color**: big CTAs, "AI/analysis in progress" moments, highlighted steps. That is exactly the semantic slot `--accent-strong` occupies. Naming it "strong" (not "purple") keeps the token abstract so a future rebrand swaps one value.
- Contrast checks pass on both: white text on `#6C5CE7` = **4.86:1** (AA for normal text), `#6C5CE7` on `--bg-surface` = **3.65:1** (AA for UI components), and `--text-on-accent` `#06283D` on teal `#1BA6B8` = **5.22:1**.

Rule: teal `--accent` = brand/interactive identity; purple `--accent-strong` = emphasis and primary conversion moments. Never introduce a raw purple or teal hex again — components read only from these tokens.

### 1.3 Derived (non-color) tokens, declared in the same file

```css
:root {
  --radius-sm: 4px;  --radius-md: 8px;  --radius-lg: 12px;  --radius-pill: 999px;
  --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px;
  --space-6: 24px; --space-8: 32px; --space-12: 48px; --space-16: 64px;
  --dur-micro: 150ms; --dur-transition: 250ms;
  --font-size-12: 0.75rem;  --font-size-13: 0.8125rem; --font-size-14: 0.875rem;
  --font-size-16: 1rem;     --font-size-18: 1.125rem;  --font-size-20: 1.25rem;
  --font-size-24: 1.5rem;   --font-size-32: 2rem;
  --z-base: 0; --z-overlay: 100; --z-modal: 200; --z-toast: 300;
}
```

---

## 2. Typography

### 2.1 Font stack — Arabic-first, zero new font files

```css
:root {
  --font-sans: "Segoe UI", Tahoma, "Noto Kufi Arabic", "Noto Sans Arabic",
               "Geeza Pro", "SF Arabic", system-ui, -apple-system,
               "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace;
}
```

- Arabic-capable fonts are listed **before** the generic Latin fallbacks so Arabic glyphs resolve to a consistent family across Windows (Segoe UI/Tahoma), macOS/iOS (Geeza Pro/SF Arabic), and Android/Linux (Noto Kufi/Sans Arabic). No `@font-face`, no webfont download (see §7).
- Numbers: use ASCII digits (`0-9`) everywhere for consistency; do not force Arabic-Indic numerals — the product's dashboards mix KPIs with phone numbers and IDs.

### 2.2 Scale

| Token | Size | Line-height (Latin) | Line-height (Arabic) | Weights | Use |
|---|---|---|---|---|---|
| `--font-size-12` | 12px | 16px (1.33) | 18px (1.5) | 400, 500 | captions, timestamps, table footnotes, badge text |
| `--font-size-13` | 13px | 18px (1.38) | 21px (1.6) | 400, 500, 600 | secondary body, table cells, helper text |
| `--font-size-14` | 14px | 20px (1.43) | 23px (1.65) | 400, 500, 600 | **default body**, inputs, buttons, nav items |
| `--font-size-16` | 16px | 24px (1.5) | 28px (1.75) | 400, 500, 600 | body-lg, form intro, empty-state copy |
| `--font-size-18` | 18px | 26px (1.44) | 30px (1.67) | 500, 600 | subheadings, card titles |
| `--font-size-20` | 20px | 28px (1.4) | 32px (1.6) | 600 | section headings |
| `--font-size-24` | 24px | 32px (1.33) | 37px (1.54) | 600, 700 | page titles |
| `--font-size-32` | 32px | 40px (1.25) | 46px (1.44) | 700 | hero / KPI numerals |

**Arabic line-height rule: +15% over Latin.** Arabic script has tall ascenders/descenders and diacritics that clip at Latin leading; e.g. 14px body → 20px (Latin) vs 23px (Arabic). Implement per-language rather than per-element:

```css
:root      { line-height: 1.45; }            /* Latin default */
html[lang="ar"] { line-height: 1.65; }       /* Arabic: +15% */
```

Weights: 400 regular, 500 medium (emphasized inline, table headers), 600 semibold (buttons, headings ≤24px, nav active), 700 bold (hero, page titles). Do not use 300 (thin) — it renders illegibly in Arabic system fonts.

---

## 3. Layout primitives

### 3.1 Spacing — 4px grid

Only these steps, as `--space-*`: **4, 8, 12, 16, 24, 32, 48, 64** px. No ad-hoc values (no `10px`, `18px`, `30px` margins). Guidelines: inside-component gaps use 4/8/12; between components 16/24; section rhythm 32/48; page gutters 16 (mobile) → 24 (tablet) → 32/48 (desktop).

### 3.2 Radius

| Token | Value | Use |
|---|---|---|
| `--radius-sm` | 4px | badges, inputs, small chips, table cells |
| `--radius-md` | 8px | buttons, cards, inputs, dropdowns |
| `--radius-lg` | 12px | modals, drawers, large panels, hero cards |
| `--radius-pill` | 999px | status pills, toggles, avatar rings |

### 3.3 Elevation

| Level | Definition | Use |
|---|---|---|
| `e1` | `0 1px 2px rgba(0,0,0,.3), 0 2px 8px rgba(0,0,0,.2)` on `--bg-surface` | cards, dropdowns, sticky headers |
| `e2` | `0 4px 12px rgba(0,0,0,.35), 0 8px 24px rgba(0,0,0,.25)` on `--bg-elevated` | modals, drawers, popovers |
| `e3` | `0 8px 32px rgba(0,0,0,.45)` + 1px `--border-strong` outline | toasts, command palette, top-most floating UI |

The dark theme leans on **surface lightness steps** (canvas → surface → elevated) more than shadow; shadows are a secondary cue and must never be the only depth signal.

### 3.4 Z-index scale

| Token | Value | Layer |
|---|---|---|
| `--z-base` | 0 | normal flow, sticky elements |
| `--z-overlay` | 100 | scrim/backdrop, drawer overlay |
| `--z-modal` | 200 | modals, drawers, dropdowns attached to chrome |
| `--z-toast` | 300 | toasts (always on top), focus-ring debug overlay |

No other z-index values are allowed; components must not invent local z-indexes.

### 3.5 Breakpoints

| Name | Width | Layout |
|---|---|---|
| `mobile` | ≤ 480px | single column, stacked nav, full-width buttons, drawers become sheets |
| `tablet` | 481–768px | two-column where content allows, collapsible sidebar |
| `desktop` | 769–1024px | full sidebar, multi-column tables |
| `wide` | > 1024px | max-width 1200px content, persistent sidebars |

Breakpoints are width-only (`min-width`/`max-width` media queries); no orientation or hover-capability queries for core layout.

---

## 4. Motion

| Token | Duration | Easing | Use |
|---|---|---|---|
| `--dur-micro` | 150ms | `ease-out` | hover/active state changes, checkbox/toggle, badge enter, tooltip |
| `--dur-transition` | 250ms | `ease-out` | drawer/modal open-close, accordion, tab panel swap, toast enter |

Rules:
- Only **opacity and transform** animate; never `width/height/top/left` (layout thrash).
- `cubic-bezier(0, 0, 0.2, 1)` is the concrete `ease-out` curve if a named keyword is insufficient.
- No entrance animations over 250ms; no looping animations except an explicit `loading` spinner.
- **Reduced motion (mandatory rule):**

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

Spinners under reduced motion swap to a static "…" text or non-animated indicator.

---

## 5. RTL rules

The product's default language is Arabic with `dir="rtl"` on `<html>`; English toggles `lang="en" dir="ltr"`. **Never hard-code left/right** — use CSS logical properties.

### 5.1 Logical properties

| Instead of | Use |
|---|---|
| `margin-left/right` | `margin-inline-start/end` |
| `padding-left/right` | `padding-inline-start/end` |
| `text-align: left/right` | `text-align: start/end` |
| `left/right` positioning | `inset-inline-start/end` |
| `border-left/right` | `border-inline-start/end` |
| `translateX(±n)` | `translate`: use `scaleX(-1)` mirroring for direction-dependent transforms |

Flexbox and grid flow automatically with `direction`; do not add `row-reverse` hacks.

### 5.2 Icon mirror list

**Mirrored in RTL** (`[dir="rtl"] .icon-mirror { transform: scaleX(-1); }`):
- All arrows (→, ←, arrow-right, arrow-left), "forward"/"next" chevrons
- Back chevrons and back buttons (‹ ›)
- "Open in new"/external-link icons
- List/indent, timeline-step, progress-direction icons
- Breadcrumb separators

**Never mirrored** (direction-neutral semantics):
- Logos and wordmarks
- Charts (axes, bars, sparklines) — time always flows left→right in Mizan dashboards
- Clocks, time/history icons
- Media play/pause, volume, phone, status (success/warning/danger) icons
- Checkmarks, close (×), plus (+), search

### 5.3 Bidi handling — code examples

**User-generated content** (names, messages, notes): let the browser detect direction per element:

```html
<!-- User-typed content: dir=auto inspects the first strong character -->
<p dir="auto">{{ user_note }}</p>
```

**Phone numbers** (always LTR, even in Arabic sentences): isolate so digits and `+` don't reorder:

```html
<span class="bidi-ltr">+966 55 123 4567</span>
```

```css
.bidi-ltr {
  direction: ltr;
  unicode-bidi: isolate; /* not embed: isolate keeps surrounding Arabic flow intact */
  display: inline-block;
}
```

**Mixed Arabic/English** (e.g. Arabic sentence containing "Glass Box" or a URL): wrap the Latin fragment so it doesn't break punctuation order:

```html
<!-- Arabic host sentence with an embedded English term -->
<p dir="rtl" lang="ar">
  تم تحليل المكالمة بواسطة <span dir="ltr" lang="en">Glass Box</span> بنجاح.
</p>
```

Server-side templates must never insert raw user strings adjacent to punctuation; wrap every interpolated external string (`slug`, `tenant name`, `phone`, `email`) in `dir="auto"` or `.bidi-ltr` as appropriate. Emails and slugs: `unicode-bidi: plaintext` on the container is acceptable when content mixes freely.

---

## 6. Accessibility contract

### 6.1 Contrast table (WCAG AA — measured, not estimated)

| Foreground | Background | Ratio | Requirement | Verdict |
|---|---|---|---|---|
| `--text-primary` #F5F7FA | `--bg-canvas` #0B0F1A | 17.83:1 | 4.5:1 | ✅ |
| `--text-primary` #F5F7FA | `--bg-surface` #101828 | 16.54:1 | 4.5:1 | ✅ |
| `--text-primary` #F5F7FA | `--bg-elevated` #1A2233 | 14.82:1 | 4.5:1 | ✅ |
| `--text-secondary` #B8C4D4 | `--bg-canvas` | 10.83:1 | 4.5:1 | ✅ |
| `--text-secondary` #B8C4D4 | `--bg-surface` | 10.04:1 | 4.5:1 | ✅ |
| `--text-muted` #8494A8 | `--bg-canvas` | 6.18:1 | 4.5:1 | ✅ |
| `--text-muted` #8494A8 | `--bg-surface` | 5.73:1 | 4.5:1 | ✅ |
| `--text-on-accent` #06283D | `--accent` #1BA6B8 (teal button fill) | 5.22:1 | 4.5:1 | ✅ |
| #FFFFFF (on purple) | `--accent-strong` #6C5CE7 | 4.86:1 | 4.5:1 | ✅ |
| #FFFFFF | `--bg-inverse` #F5F7FA — inverse surfaces use `--text-primary`-inverse = `#0B0F1A` | 17.83:1 | 4.5:1 | ✅ |
| `--accent` #1BA6B8 (links, icons) | `--bg-canvas` | 6.55:1 | 3:1 (UI) / 4.5:1 (link text) | ✅ both |
| `--accent-strong` #6C5CE7 | `--bg-surface` | 3.65:1 | 3:1 (UI) | ✅ (text on purple uses white, 4.86:1) |
| `--status-success` #2FBF71 | `--bg-canvas` / `--bg-surface` | 8.03 / 7.45:1 | 3:1 (UI), 4.5:1 (text) | ✅ |
| `--status-warning` #F5B942 | `--bg-canvas` / `--bg-surface` | 10.84 / 10.06:1 | 3:1 / 4.5:1 | ✅ |
| `--status-danger` #F2606B | `--bg-canvas` / `--bg-surface` | 6.07 / 5.63:1 | 3:1 / 4.5:1 | ✅ |
| `--status-info` #4C9EEB | `--bg-canvas` / `--bg-surface` | 6.74 / 6.25:1 | 3:1 / 4.5:1 | ✅ |
| `--border-strong` #3A4A66 | `--bg-canvas` | 2.14:1 | — | inputs/borders always pair with ≥3:1 text or icon inside; never the sole state signal |
| `--focus-ring` #4C9EEB | `--bg-canvas` | 6.74:1 | 3:1 (focus indicator) | ✅ |

Non-negotiables: status colors are **never** the only signal — pair color with an icon and text label. `--text-muted` is never used for anything a user must read to complete a task.

### 6.2 Focus

```css
:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
  border-radius: inherit; /* ring follows component shape */
}
:focus:not(:focus-visible) { outline: none; } /* mouse/touch users see no ring */
```

- 2px ring, 2px offset, on every interactive element — links, buttons, inputs, tabs, rows, custom widgets.
- Focus is never removed on blur of a container without relocation (no "focus black holes" when modals close — return focus to the trigger).
- Dark-on-dark: components sitting on `--bg-elevated` keep the same ring; it passes 3:1 against all three surface steps.

### 6.3 Keyboard navigation

- Full tab-order coverage: every action reachable via Tab / Shift+Tab; composite widgets (tabs, menus, tables) use roving tabindex per WAI-ARIA patterns.
- Esc closes modal/drawer/popover; Enter/Space activate buttons; Arrow keys move within tabs, menus, radio groups, and table rows.
- Skip link (`href="#main"`) as first focusable element on every page, visible on focus.
- No keyboard traps; iframes/embeds (call widget) announce entry and allow Escape out.

### 6.4 Icon-only buttons

Every icon-only button carries an **Arabic-first accessible name**; if a visible label exists it is not duplicated:

```html
<!-- Arabic UI (default) -->
<button aria-label="إغلاق" class="btn-icon">×</button>
<!-- English toggle -->
<button aria-label="Close" class="btn-icon">×</button>
<!-- Decorative icons: hide from AT entirely -->
<svg aria-hidden="true" focusable="false">…</svg>
```

Icons that convey state (call status, alert severity) pair the icon with a visually-hidden text node so screen readers get the state, not a blank.

---

## 7. Performance budget

| Budget | Limit | Notes |
|---|---|---|
| New runtime dependencies (JS/CSS/fonts) | **0** | Theming is pure CSS custom properties; no Tailwind/UI kit/polyfill introduced |
| New webfont files | **0** | System stack only (§2.1); any hypothetical future webfont must be ≤ **100KB** total (woff2, subset) — currently unused headroom |
| CSS per page | **≤ 80KB** (uncompressed, per served page) | Today's heaviest inline surfaces (client console fork chain) must be consolidated, not grown; `tokens.css` is counted in the budget and is expected ≤ 6KB |
| JS attributable to theming | **0 bytes** | Theme switching (ar/en, dir) is attribute flips in HTML/CSS; no JS theme engine |
| Embedded-asset duplication | converge to single sourced CSS | `src/lib/ui-assets.ts` embedded copies must reference the same tokens.css values during migration (§9) |

 Enforcement: a size check runs in the migration slice CI (count hex literals per file ≤ token count, CSS size gate).

---

## 8. Component contract list

Every component: variants, states (**hover / focus / active / disabled / loading / empty / error**), plus RTL and mobile notes. All colors/spacing/radius/motion come from tokens only.

### 8.1 Buttons
- **Variants:** primary (`--accent-strong` fill, white text), secondary (`--bg-surface` + `--border-strong`, `--text-primary`), teal accent (`--accent` fill, `--text-on-accent`), ghost (transparent, `--accent` text), danger (`--status-danger`), icon-only (square 32/40px, `aria-label` mandatory).
- **States:** hover = lighten fill 6% / border-strong; focus = ring; active = darken fill + 1px inner shift; disabled = 40% opacity + `aria-disabled`, cursor not-allowed; loading = inline spinner (150ms) replacing icon, label kept, button non-interactive; error = danger border + message below.
- **RTL:** icon on the inline-start side; `icon-mirror` for directional icons. **Mobile (≤480):** full-width primary CTAs, min touch target 44×44px.

### 8.2 Inputs (text)
- **Variants:** default, with label + helper, with leading icon, with inline error, readonly.
- **States:** hover = border-strong; focus = ring + border `--accent`; disabled = muted fill; error = `--status-danger` border + message with icon; empty placeholder `--text-muted`.
- **RTL:** `text-align: start`; leading icon flips to inline-start; digits inside Arabic labels stay LTR via §5.3. **Mobile:** font-size ≥16px (prevents iOS zoom), height 44px.

### 8.3 Select
- Native `<select>` styled with tokens (no custom dropdown JS on mobile); custom listbox (desktop) is `--bg-elevated`, e2 elevation, roving tabindex.
- **States:** as inputs + open/closed chevron rotation (chevron mirrors in RTL); loading options show skeleton rows; empty = "لا توجد خيارات / No options".
- **RTL/mA:** native picker inherits direction; keyboard: Enter opens, arrows navigate, Esc closes.

### 8.4 Textarea
- Same states as inputs; auto-grow up to 12 rows; char counter (`--text-muted`, warns at limit with `--status-warning`).
- **RTL:** resize handle on inline-end; Arabic placeholder examples.

### 8.5 Cards
- **Variants:** static (surface, e1), interactive (hover lifts border to accent-soft, 150ms), highlighted (accent-soft wash), danger/success tinted.
- **States:** hover/focus (as a link target: whole-card link with visible ring), disabled content dims, loading = skeleton shimmer, empty = centered icon + text, error = danger left-border (inline-start).
- **RTL:** padding via logical properties. **Mobile:** full-width, stacked action row.

### 8.6 Tables
- **Variants:** plain data, selectable rows, sortable headers, sticky header.
- **States:** row hover = accent-soft; selected = accent-soft + inline-start accent bar; loading = 3 skeleton rows; empty = full-width empty state; error = inline retry row.
- **RTL:** sort arrows mirror; numeric columns keep `direction: ltr` + `unicode-bidi: isolate`. **Mobile ≤768:** convert to stacked card rows (CSS only, same markup via `display` swap), or horizontal scroll with sticky first column.

### 8.7 Badges / status
- **Variants:** success / warning / danger / info — each = `--status-*-soft` bg + `--status-*` text, pill radius, 12px text, plus neutral (surface + border).
- **States:** static (no hover), loading variant = pulse 150ms; never interactive.
- **RTL:** icon before label, no mirror. Always includes text (color never alone — §6).

### 8.8 Alerts / toasts
- **Variants:** inline alert (banner, full-width, per-status soft bg) and toast (`--bg-elevated`, e3, `--z-toast`, auto-dismiss 5s with pause on hover).
- **States:** enter 250ms ease-out; success/error/warning/info variants with icon + title + optional action; dismiss button icon-only with `aria-label`.
- **RTL:** action button on inline-end; toasts stack bottom-inline-start. **Mobile:** toasts full-width bottom sheets. `role="status"` (toasts) / `role="alert"` (errors).

### 8.9 Modal / Drawer
- **Variants:** modal (centered, e2, radius-lg, scrim rgba(0,0,0,.55)), drawer (inline-start side sheet, 360–420px desktop / full-width mobile sheet bottom).
- **States:** open = overlay 100 → content 200, 250ms ease-out; focus trapped, returned to trigger on close; Esc + scrim click close (confirm-destructive dialogs ignore scrim click); loading content = skeleton; error submit keeps modal open with alert.
- **RTL:** drawers open from inline-start (right in Arabic, left in English). **Mobile:** drawers become bottom sheets.

### 8.10 Tabs
- **Variants:** underline tabs (primary), pill tabs (filters, `--bg-inverse` active).
- **States:** active = accent underline/pill; hover = text-secondary→primary; focus = ring on tab; disabled tab greyed; loading panel = skeleton; empty panel message.
- **Keyboard:** arrows move, Home/End jump, `role="tablist"` pattern. **RTL:** tab order flows right→left automatically; underline drawn on inline-start.

### 8.11 Sidebar / Navigation
- **Variants:** persistent (desktop ≥769), collapsible (tablet), bottom nav or hamburger drawer (mobile ≤480).
- **States:** item active = accent-soft bg + `--text-primary` + inline-start 2px accent bar; hover = subtle wash; focus ring; collapsed shows icon-only with `aria-label` + tooltip; loading user/tenant block = skeleton.
- **RTL:** sits on inline-start side; collapse chevron mirrors.

### 8.12 Tool cards (Glass Box / agent tool executions)
- **Variants:** collapsed (name + status badge + duration), expanded (args/result JSON in `--font-mono`, 13px), streaming (live pulse dot).
- **States:** idle/collapsed; loading = spinner + "جارٍ التنفيذ…"; success = `--status-success` badge; error = `--status-danger` badge + retry button; empty (no runs) = inline empty state.
- **RTL:** JSON/args block forced LTR (`.bidi-ltr`); header label stays RTL.

### 8.13 Call status
- **Variants:** connecting (pulsing `--status-info`), live (`--status-success` + duration timer, LTR digits), ended (neutral), failed (`--status-danger` + retry).
- **States:** timer uses tabular numerals; loading spinner for reconnect; empty (no active call) = CTA to start.
- **RTL:** timer/phone digits LTR-isolated; status icon not mirrored.

---

## 9. Token file placement & migration plan

**Placement:** a single `public/css/tokens.css` (~≤6KB), linked as the **first stylesheet** on every surface, and its exact contents embedded in `src/lib/ui-assets.ts` alongside the other embedded CSS (the embedded fork must carry the same file so embedded and static copies stay byte-identical). Client-owned surfaces import the same file rather than redeclaring hexes.

**Migration slice 1** (this spec's first implementation step):
1. Add `tokens.css` with §1/§3 values; link it on the top-priority surfaces from the inventory (#1 landing, #5 client console, #6 admin console, #8 login, #21 call lobby).
2. Grep-replace scattered hexes to `var(--token)` in the shared CSS files (`site.css`, `dashboard.css`, `workspace.css`, `call-lobby.css`), deleting per-page inline theme blocks in `login.html` and `dashboard/index.html` as they converge.
3. Add a CI check: (a) no new raw hex in component CSS outside `tokens.css` (allowlist: none), (b) CSS per page ≤80KB, (c) contrast table values unchanged.

**Parity rule (explicit, binding):**

> **Production is Client Zero.** The production copy of any shared surface or stylesheet is the canonical "Client Zero" version. The client-owned copy **derives** from it and must **never be more complete or more polished** than Client Zero: no extra features, components, tokens, animations, or refinements that production lacks. Any improvement lands in Client Zero first, then is ported down. A client-owned file found ahead of production is a defect to be reconciled by porting production forward, not by enriching the client fork.

This rule exists because the inventory (§1–§2) shows the client-owned surfaces already drifting (independent purple theming, inline style forks, dead renderer copies). The token migration collapses those forks: one `tokens.css`, one component contract, production-first.

**Later slices:** 2 — typography/spacing/radius adoption on remaining surfaces; 3 — component contract refactor (§8) surface by surface; 4 — delete dead forks (`src/lib/landing-page.ts`, `dashboard/index.html` inline theme) once parity is verified.

---

## Appendix A — Arabic/Latin quick reference

| Case | Rule |
|---|---|
| Arabic body text | line-height +15% (§2.2), `dir="rtl"` inherited from `<html lang="ar">` |
| Mixed Arabic sentence + English term | `<span dir="ltr" lang="en">Term</span>` |
| Phone numbers anywhere | `.bidi-ltr` (§5.3) |
| User notes/messages | `dir="auto"` |
| Numbers in dashboards | ASCII digits, `font-variant-numeric: tabular-nums`, container `direction: ltr` for pure-numeric cells |
| Buttons with icons | icon on inline-start, mirror directional icons only |
| Charts/clocks/logos | never mirrored |
