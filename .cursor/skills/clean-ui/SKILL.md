---
name: clean-ui
description: Designs and refactors web UI to be modern, minimal, and clutter-free using a strict token system (color, type, spacing, radius, elevation), consistent components, and calm data-dense layouts. Use when building or restyling pages, components, forms, tables, dashboards, or CSS; when the user asks for a cleaner, modern, polished, consistent, or less cluttered UI; or when reviewing UI/design quality.
---

# Clean UI

Produce interfaces that feel quiet, precise, and obvious. Every pixel must earn its place: fewer colors, fewer sizes, fewer borders, fewer words, more whitespace and alignment.

## Core principles

1. **Hierarchy over decoration.** Communicate importance with size, weight, and position — not color, borders, shadows, or icons.
2. **One of each.** One primary action per view. One accent color. One font family (plus mono for numbers/codes). One card style.
3. **Tokens only.** Never hard-code a color, font size, radius, shadow, or spacing value in a component. If a needed token is missing, add it to the token file — don't inline it.
4. **Whitespace is structure.** Group with spacing first, subtle background second, borders last. Never nest bordered cards inside bordered cards.
5. **Neutral by default, color for meaning.** ~90% of the screen is neutral grays. Color is reserved for the primary action, links/focus, and status (success / warning / danger / info).
6. **Content first.** Remove labels that restate the obvious, decorative icons, redundant subtitles, and helper text nobody reads. A heading or title stands alone unless the text under it tells the user something they can't see (see "Text under headings").
7. **Consistent rhythm.** All spacing snaps to a 4px grid; all layout gaps use the same few steps.

## Workflow

Copy this checklist when building or refactoring a screen:

```
Clean UI Progress:
- [ ] 1. Locate the project's token file and shared components (see "Project mapping")
- [ ] 2. Identify the single primary task/action of the screen
- [ ] 3. Lay out: page header → (filters/toolbar) → main content → secondary content
- [ ] 4. Build with existing shared components; extend them rather than one-offs
- [ ] 5. Replace any inline styles / raw hex / ad-hoc sizes with tokens + classes
- [ ] 6. Add loading (skeleton), empty, and error states
- [ ] 7. Run the "Clutter audit" below and fix every hit — including the "Text under headings" and "No blue hover on tiles/cards" checks
- [ ] 8. Check responsive (≤640px) and keyboard focus
```

## Design tokens (canonical scale)

Use the project's existing token names when they exist; otherwise create these. Full values and CSS in [reference.md](reference.md).

| Category | Allowed values |
|---|---|
| Spacing | 4, 8, 12, 16, 24, 32, 48, 64 px |
| Font size | 12, 13, 14 (body), 16, 20, 24, 32 px |
| Font weight | 400, 500, 600 (700 only for big numbers) |
| Radius | 6 (inputs, buttons), 10 (cards), 999 (pills/badges) |
| Elevation | none (default), `shadow-sm` (cards, optional), `shadow-lg` (menus, dialogs, popovers only) |
| Color | neutrals (bg-page, bg-surface, bg-subtle, border, text-primary/secondary/tertiary), 1 brand, 4 status (bg + text pairs) |

Rules:
- Body text 14px / line-height 1.5. Tables and dense lists 13px. Never below 12px.
- Page title 24px/600, section title 16px/600, labels 13px/500. Uppercase eyebrows: 11–12px, letter-spacing 0.06em, sparingly.
- Numbers in tables/metrics: `font-variant-numeric: tabular-nums`; right-align numeric columns.
- Text contrast ≥ 4.5:1. `text-tertiary` only for meta info, never for actionable or essential text.

## Layout

- Page container: max-width 1280px (1440px for wide data views), horizontal padding 24px (16px mobile).
- Vertical rhythm: 24px between page sections, 16px inside cards, 8–12px between related controls.
- Page header: title (+ optional one-line subtitle) on the left, actions on the right. Max 1 primary + 2 secondary buttons; put the rest in an overflow (⋯) menu.
- Use CSS grid with `repeat(auto-fit, minmax(…, 1fr))` for metric/card grids. Align everything to shared edges.
- Detail pages: two columns on desktop (main 2/3, meta 1/3), single column on mobile.
- Forms: single column, max-width ~640px, label above input, group related fields under a 16px section title.

## Components

Detailed specs and examples in [reference.md](reference.md). Summary:

- **Buttons**: variants `primary` (solid brand), `secondary` (surface + border), `ghost` (text only), `danger` (red, only for destructive confirmations). Sizes `sm` (32px) and `md` (36–40px). Icon + label gap 8px; icons 16px. Never more than one primary per region.
- **Inputs**: 36–40px tall, 6px radius, 1px border, no background tint. Focus = brand border + 3px soft ring. Errors shown below the field in 12px danger text.
- **Cards**: surface bg, 1px subtle border, 10px radius, 16–24px padding. Either border *or* shadow-sm, not heavy both. No cards inside cards — use dividers or spacing.
- **Tables**: no vertical borders, no zebra stripes; 1px horizontal dividers; header 12px/500 secondary text, sticky; row height 40–44px; row hover = bg-subtle; actions appear on row hover or in a trailing ⋯ menu.
- **Badges**: pill, 12px/500, tinted bg + colored text, no border. Map statuses to exactly 4 tones + neutral.
- **Metrics/KPIs**: label (12–13px secondary) → value (24–32px, 600–700, tabular) → optional delta/hint. Color the value only when it conveys status.
- **Empty states**: one muted icon, one sentence, one action. No illustrations unless brand requires.
- **Loading**: skeletons matching final layout; never full-page spinners for partial loads.
- **Dialogs/menus**: the only places that use `shadow-lg`; 10–14px radius; backdrop rgba(15,23,42,0.4).
- **Icons**: one library (e.g. lucide), stroke 1.75, sizes 16 (inline) / 20 (nav). Icons support labels; don't use them as decoration.

## Text under headings (mandatory)

Whenever a page is built or rebuilt, check every page title, section heading, card title, panel head, and dialog title for a subtitle, description paragraph, or instruction line beneath it. Delete it unless it adds information the user needs and can't get from the UI itself.

Remove:
- Subtitles that restate the title ("Employees — Manage your employees").
- Instructions for obvious interactions ("Click a row to open it", "Use the search to find records", "Select a step to see its details").
- Explanations of how the system works internally or why the page exists.
- Multi-sentence intro paragraphs; long notes under section heads.
- Commented-out subtitle blocks left in JSX.

Keep (one short line, ≤ ~80 characters, secondary text):
- A rule that changes what the user will do ("Ready for Dispatch only after all route ops are done").
- Live context not shown elsewhere (record id, date range, owning entity, counts).
- A warning or consequence ("Deleting removes all linked lots").

If useful guidance is still needed, move it into a tooltip, an empty state, or inline field help next to the control it explains — not under the heading.

## No blue hover on tiles/cards (mandatory)

Whenever a page is built or rebuilt, check every tile, card, metric, list item, and clickable panel for a blue (brand/info) background on `:hover`, `:focus`, or `.active`/`.selected` states. If found, remove it immediately.

- Search the page's CSS and JSX for hover rules on cards/tiles that set `background`/`background-color` to `--brand-*`, `--blue-*`, `--info-*`, `--bg-brand`, or any blue hex/rgba (e.g. `#1d4ed8`, `#2563eb`, `#3b82f6`, `#eff6ff`, `#dbeafe`, `rgba(29,78,216,…)`, `rgba(37,99,235,…)`), including inline `onMouseEnter` style changes.
- Replace with a neutral hover: `background: var(--bg-hover)` (or `--bg-subtle`) and/or `border-color: var(--border-strong)`. Never tint the whole surface blue.
- Selected state: neutral background + a subtle `border-color: var(--border-strong)` or a 2px brand left/bottom indicator — not a blue fill.
- Blue fills on hover are allowed only on `primary` buttons.

## Motion

- 150ms ease-out for hover/focus/color; 200ms for menus/dialogs. Animate `opacity`/`transform` only.
- No bouncing, pulsing, or looping animations except live-status indicators.
- Respect `prefers-reduced-motion`.

## Clutter audit (run before finishing)

Fix every item that applies:

- [ ] More than one primary button visible in a region
- [ ] Raw hex / rgb / px font sizes in components or inline `style={{…}}` for visual styling
- [ ] Font size, radius, or shadow not from the token scale
- [ ] Bordered card nested inside a bordered card
- [ ] Borders + shadow + background tint all on the same element
- [ ] Color used decoratively (colored headings, rainbow icons, gradient backgrounds)
- [ ] Icons on every label/heading
- [ ] Subtitle that repeats the title, or helper text stating the obvious
- [ ] **Instruction line or sub-paragraph under a page title, section heading, or card title that doesn't add needed information** → delete it (or move real guidance to a tooltip / empty state)
- [ ] Inconsistent gaps between sibling elements
- [ ] Table with vertical borders, zebra stripes, or >8 visible columns (offer a column picker)
- [ ] Missing empty / loading / error state
- [ ] `!important` added to win a specificity war
- [ ] Hover state that reduces contrast or changes layout
- [ ] **Blue background on hover/selected for any tile, card, or panel** → remove immediately, use neutral `--bg-hover`
- [ ] Missing visible `:focus-visible` style

## Anti-patterns

- Gradients and radial glows on page backgrounds.
- Oversized page titles (>32px) in apps/dashboards.
- Ad-hoc per-page class prefixes duplicating shared components (`.foo-btn`, `.bar-card`) — extend the shared component instead.
- Global element selectors (`button {}`, `input {}`) that impose a visual style; base resets only.
- Duplicate `:root` token blocks overriding each other.

## Project mapping

Before coding, read the project-specific file if one exists. For this repository (DAS CNC — React + Vite, plain CSS in `client/src/index.css`, `mes-*` component classes), see [das-cnc.md](das-cnc.md) for the token names, shared components, audit findings, and migration priorities.
