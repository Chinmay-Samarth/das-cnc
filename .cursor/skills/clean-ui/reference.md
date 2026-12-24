# Clean UI — Reference

## Token set (light theme)

Drop-in CSS. Rename to match an existing token namespace if the project already has one.

```css
:root {
  color-scheme: light;

  /* Neutrals (slate) */
  --bg-page: #f6f7f9;
  --bg-surface: #ffffff;
  --bg-subtle: #f1f5f9;      /* hover rows, inset areas */
  --bg-muted: #e2e8f0;       /* skeletons, disabled */
  --border-subtle: #e5e7eb;
  --border-default: #d4d9e1;
  --border-strong: #94a3b8;
  --text-primary: #0f172a;
  --text-secondary: #475569;
  --text-tertiary: #64748b;
  --text-on-brand: #ffffff;

  /* Brand (single accent) */
  --brand-50: #eff4ff;
  --brand-500: #1d4ed8;
  --brand-600: #1e40af;
  --focus-ring: 0 0 0 3px rgb(29 78 216 / 0.18);

  /* Status — bg/text pairs, AA contrast on surface */
  --success-bg: #ecfdf5;  --success-text: #047857;
  --warning-bg: #fffbeb;  --warning-text: #b45309;
  --danger-bg:  #fef2f2;  --danger-text:  #b91c1c;
  --info-bg:    #eff6ff;  --info-text:    #1d4ed8;

  /* Spacing (4px grid) */
  --space-1: 4px;  --space-2: 8px;  --space-3: 12px; --space-4: 16px;
  --space-5: 24px; --space-6: 32px; --space-7: 48px; --space-8: 64px;

  /* Type */
  --font-sans: 'DM Sans', Inter, system-ui, -apple-system, 'Segoe UI', sans-serif;
  --font-mono: 'DM Mono', ui-monospace, monospace;
  --text-xs: 12px; --text-sm: 13px; --text-base: 14px; --text-md: 16px;
  --text-lg: 20px; --text-xl: 24px; --text-2xl: 32px;

  /* Shape & elevation */
  --radius-sm: 6px;  --radius-md: 10px; --radius-full: 999px;
  --shadow-sm: 0 1px 2px rgb(15 23 42 / 0.05);
  --shadow-lg: 0 12px 32px rgb(15 23 42 / 0.12), 0 2px 6px rgb(15 23 42 / 0.06);

  /* Motion */
  --ease: cubic-bezier(0.2, 0, 0, 1);
  --dur-fast: 150ms; --dur-base: 200ms;
}

body {
  background: var(--bg-page);
  color: var(--text-primary);
  font: 400 var(--text-base)/1.5 var(--font-sans);
  -webkit-font-smoothing: antialiased;
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0ms !important; animation-duration: 0ms !important; }
}
```

## Buttons

```css
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2);
  height: 36px; padding: 0 var(--space-4);
  border: 1px solid transparent; border-radius: var(--radius-sm);
  font: 500 var(--text-base)/1 var(--font-sans); white-space: nowrap; cursor: pointer;
  transition: background var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease);
}
.btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-sm { height: 32px; padding: 0 var(--space-3); font-size: var(--text-sm); }

.btn-primary   { background: var(--brand-500); color: var(--text-on-brand); }
.btn-primary:hover:not(:disabled) { background: var(--brand-600); }
.btn-secondary { background: var(--bg-surface); color: var(--text-primary); border-color: var(--border-default); }
.btn-secondary:hover:not(:disabled) { background: var(--bg-subtle); }
.btn-ghost     { background: transparent; color: var(--text-secondary); }
.btn-ghost:hover:not(:disabled) { background: var(--bg-subtle); color: var(--text-primary); }
.btn-danger    { background: var(--danger-text); color: #fff; }
.btn-icon      { width: 36px; padding: 0; }
```

## Inputs

```css
.input {
  width: 100%; height: 36px; padding: 0 var(--space-3);
  background: var(--bg-surface); color: var(--text-primary);
  border: 1px solid var(--border-default); border-radius: var(--radius-sm);
  font: inherit; font-size: var(--text-base);
  transition: border-color var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}
.input:hover { border-color: var(--border-strong); }
.input:focus-visible { outline: none; border-color: var(--brand-500); box-shadow: var(--focus-ring); }
.input[aria-invalid="true"] { border-color: var(--danger-text); }
.field { display: grid; gap: 6px; }
.field-label { font-size: var(--text-sm); font-weight: 500; color: var(--text-primary); }
.field-hint, .field-error { font-size: var(--text-xs); color: var(--text-tertiary); }
.field-error { color: var(--danger-text); }
```

## Cards, sections, dividers

```css
.card {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: var(--space-5);
}
.card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: var(--space-4); }
.card-title  { font-size: var(--text-md); font-weight: 600; }
.divider     { height: 1px; background: var(--border-subtle); margin: var(--space-4) 0; }
```

## Table

```css
.table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.table th {
  position: sticky; top: 0; background: var(--bg-surface);
  text-align: left; font-weight: 500; font-size: var(--text-xs); color: var(--text-secondary);
  padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--border-default);
}
.table td { padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--border-subtle); }
.table tr:hover td { background: var(--bg-subtle); }
.table .num { text-align: right; font-variant-numeric: tabular-nums; }
```

## Badge

```css
.badge {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 2px 8px; border-radius: var(--radius-full);
  font-size: var(--text-xs); font-weight: 500; white-space: nowrap;
}
.badge-success { background: var(--success-bg); color: var(--success-text); }
.badge-warning { background: var(--warning-bg); color: var(--warning-text); }
.badge-danger  { background: var(--danger-bg);  color: var(--danger-text); }
.badge-info    { background: var(--info-bg);    color: var(--info-text); }
.badge-neutral { background: var(--bg-subtle);  color: var(--text-secondary); }
```

## Page skeleton (React)

```jsx
<main className="page">
  <header className="page-header">
    <div>
      <h1 className="page-title">Purchase orders</h1>
      <p className="page-subtitle">Track open orders and deliveries.</p>
    </div>
    <div className="page-actions">
      <button className="btn btn-secondary">Export</button>
      <button className="btn btn-primary"><Plus size={16} />New order</button>
    </div>
  </header>

  <section className="card card-flush">
    <div className="toolbar">{/* search + 1–3 filters, right-aligned column picker */}</div>
    {loading ? <SkeletonTable /> : rows.length ? <Table rows={rows} /> : <EmptyState />}
  </section>
</main>
```

```css
.page { max-width: 1280px; margin: 0 auto; padding: var(--space-5) var(--space-5) var(--space-7); }
.page-header { display: flex; justify-content: space-between; align-items: flex-end; gap: var(--space-4); flex-wrap: wrap; margin-bottom: var(--space-5); }
.page-title { font-size: var(--text-xl); font-weight: 600; letter-spacing: -0.01em; line-height: 1.2; }
.page-subtitle { margin-top: var(--space-1); color: var(--text-secondary); }
.page-actions { display: flex; gap: var(--space-2); }
.toolbar { display: flex; gap: var(--space-2); align-items: center; padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--border-subtle); }
.card-flush { padding: 0; overflow: hidden; }
@media (max-width: 640px) { .page { padding: var(--space-4); } }
```

## Before → after examples

**Inline styling → class + tokens**
```jsx
// Before
<div style={{ display: 'flex', gap: '25px', alignItems: 'center', color: '#6b7280', fontSize: '11px' }}>
// After
<div className="meta-row">   /* .meta-row { display:flex; gap:var(--space-5); align-items:center; color:var(--text-tertiary); font-size:var(--text-xs); } */
```

**Header with too many actions**
```jsx
// Before: Edit, Print, Download, Duplicate, Archive, Delete — all visible buttons
// After:  [Edit (primary)] [Print (secondary)] [⋯ menu: Download, Duplicate, Archive, Delete]
```

**Nested cards → sections**
```jsx
// Before: <Card><Card title="Details">…</Card><Card title="Items">…</Card></Card>
// After:  <Card><Section title="Details">…</Section><Divider /><Section title="Items">…</Section></Card>
```
