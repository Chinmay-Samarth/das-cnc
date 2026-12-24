# DAS CNC — Project Mapping & Audit

Stack: React 18 + Vite, plain CSS in `client/src/index.css` (~21k lines), lucide-react icons, recharts. Tailwind v4 is imported but effectively unused — don't introduce Tailwind utility classes; use the `mes-*` system.

## Use these (the canonical system)

| Need | Use | Location |
|---|---|---|
| Page wrapper | `<main className="mes-shell">` (`mes-shell-wide` for data-heavy) | index.css |
| Page header | `PageHeader` (`eyebrow`, `title`, `subtitle`, `actions`) | `client/src/components/mes/PageHeader.jsx` |
| List page | `ListPage` (header + error + card + filters + skeleton) | `components/mes/ListPage.jsx` |
| Form page | `FormPage` | `components/mes/FormPage.jsx` |
| Card | `.mes-card` | index.css |
| Buttons | `.mes-btn` + `.mes-btn-primary` / `.mes-btn-secondary` / `.mes-btn-sm` | index.css |
| Status | `StatusBadge` (tones: success, amber, danger, info, neutral) | `components/mes/StatusBadge.jsx` |
| KPI | `MetricCard` inside `.mes-metric-grid` | `components/mes/MetricCard.jsx` |
| Empty | `EmptyState` | `components/mes/EmptyState.jsx` |
| Loading | `Skeleton`, `SkeletonLayouts` | `components/mes/` |
| Alerts | `AlertBanner` | `components/mes/AlertBanner.jsx` |
| Dates | `DateInput` / `input.date-bar` | `components/mes/DateInput.jsx` |
| Confirm/prompt | `DialogProvider` | `components/dialog/DialogProvider.jsx` |
| Table columns | `TableColumnPicker` | `components/shared/TableColumnPicker.jsx` |

Token names actually in effect (light theme): `--brand-400/500/600`, `--bg-page`, `--bg-surface`, `--bg-raised`, `--bg-overlay`, `--bg-hover`, `--border-subtle/default/strong`, `--text-primary/secondary/tertiary`, `--green|amber|red|blue-bg/-text`, `--radius-sm|md|lg|xl`, `--mes-space-1..6` (4–32px), `--font-body` (DM Sans), `--font-display` (Sora), `--font-mono` (DM Mono).

## Don't use (legacy — migrate when touching a file)

- `.primary-button`, `.neutral-button`, `.secondary-button`, `.cancel-button` → `.mes-btn` variants
- `.card` (legacy, 6px radius, heavy 40px shadow) → `.mes-card`
- Per-feature button/card classes (`md-edit-btn`, `cr-icon-btn`, `mf-icon-btn`, `insp-icon-btn`, …) → `.mes-btn` + a modifier
- Inline `style={{…}}` for color, spacing, radius, font size, borders
- Raw hex in JSX (`#6b7280`, `#d1d5db`, `#e5e7eb`, …) → `var(--text-tertiary)`, `var(--border-default)`, `var(--bg-raised)`

## Audit findings (Dec 2026)

Measured across `client/src`:

| Issue | Measurement |
|---|---|
| Inline `style={{…}}` in JSX | **597** (top: `EmployeeDetailsPage` 78, `SalesInvoiceDetailsPage` 42, `PurchaseOrderDetailPage` 33, `BlanketPoDetailsPage` 31, `WorkCenterDetailsPage` 29) |
| Hard-coded hex colors in JSX | **223** |
| Unique hex colors in index.css | **183** (+150 unique rgba) |
| `!important` in index.css | **182** |
| Distinct font sizes | **~25** (11, 12, 12.5, 13, 13.5, 14, 15px, 0.7–1.35rem, `x-large`, `8pt`…) |
| Distinct border radii | **~15** (2, 4, 6, 7, 8, 10, 12, 14, 16px, 999px…) despite `--radius-*` tokens |
| Box-shadow declarations | **187** |
| Button class families | 4 legacy + `mes-btn` + ~15 one-off icon/btn classes |

Concrete bugs / inconsistencies:

1. **Duplicate, contradictory `:root` blocks.** Line ~342 defines a dark indigo theme (`--bg-page: #0F0F12`, brand `#6366F1`); line ~852 "FINAL LIGHT THEME OVERRIDES" re-defines only some tokens to light/blue. Un-overridden tokens (`--border-subtle`/`--border-strong` = white alpha, `--text-tertiary: #606070`, `--text-brand: #818CF8`, `--brand-50..200`, `--brand-600/700` indigo) still leak dark/indigo values into the light UI. Status tokens are re-defined a third time at ~10273.
2. **Three `body` / `:root` font declarations** (Inter at top, DM Sans in design system, gradients in overrides). First `:root` also says `color-scheme: dark`.
3. **Global `button:hover` sets `background: #f1f5f9`** while the global `button` is blue with white text → any un-classed button becomes white-on-near-white on hover.
4. **Global `button`/`input` radius 14px** vs `.mes-btn` 10px vs `.primary-button` 6px vs `.secondary-button` 13px.
5. **`--outline-variant: 737686`** is missing `#` (invalid).
6. **`.cancel-button`** = solid red with a gray border.
7. **Page title** `clamp(2rem, 3vw, 2.75rem)` at weight 500 — oversized for a data-dense ERP; wastes the first screen.
8. **Decorative radial-gradient body background** competes with content.
9. **Card shadow** `0 8px 20px` on every `.mes-card` and `.mes-metric` plus a border — double-weight edges; use border + `shadow-sm` or border only.
10. **Spacing scale exists** (`--mes-space-*`) but most rules use raw px (e.g. `gap: 25px`, `28px`).

## Migration priorities

Do these in order; each step is independently shippable.

1. **Tokens:** merge the three `:root` blocks into one light-theme block at the top of `index.css` using the values in [reference.md](reference.md) mapped to existing names (keep `--green-*`, `--mes-space-*` etc. so nothing breaks). Fix `--outline-variant`. Remove `color-scheme: dark` and the Inter `:root`.
2. **Global element styles:** reduce `button`, `input`, `select`, `label` globals to resets (font inherit, box-sizing). Visual styles live only in `.mes-btn` / `.mes-input` classes. This fixes the hover-contrast bug.
3. **Typography:** `.mes-page-title` → 24px/600; snap all font sizes to 12/13/14/16/20/24/32.
4. **Radii & shadows:** snap to `--radius-sm` (6), `--radius-md` (10), 999; cards = border + `--shadow-sm`; `--shadow-lg` for menus/dialogs only.
5. **Buttons:** replace legacy button classes with `.mes-btn` variants; add `.mes-btn-ghost`, `.mes-btn-danger`, `.mes-btn-icon` to cover one-off icon buttons.
6. **Inline styles:** start with the top-5 detail pages listed above; extract repeated patterns (`meta-row`, `thumb-120`, `section-header`) into classes.
7. **Body background:** flat `var(--bg-page)`, drop radial gradients.
8. **Split index.css** by area (`tokens.css`, `base.css`, `components/mes.css`, `pages/*.css`) once tokens are unified — reduces specificity fights and `!important`.

## Shop-floor / kiosk exception

`client/src/production/kiosk/` targets touch screens on the floor: keep larger hit targets (≥48px), larger type (16–20px body), and higher contrast. Same tokens and colors, larger size steps — don't apply desktop density there.
