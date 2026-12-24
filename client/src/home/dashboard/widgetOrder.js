// v4: home keeps only Live updates, Delayed operations, and Weekly deliveries.
const STORAGE_KEY = 'das-admin-dashboard-widget-order-v4';

export const SIZE_OPTIONS = [
  { id: 'quarter', label: 'Small', hint: 'Quarter width', span: 3, title: 'Small · 1/4 width' },
  { id: 'third', label: 'Wide', hint: 'Third width · 3 per row', span: 4, title: 'Wide · 1/3 width' },
  { id: 'half', label: 'Medium', hint: 'Half width', span: 6, title: 'Medium · 1/2 width' },
  { id: 'full', label: 'Large', hint: 'Full width', span: 12, title: 'Large · full width' },
];

export const SIZE_SPAN = Object.fromEntries(SIZE_OPTIONS.map((s) => [s.id, s.span]));

const ALLOWED_SIZES = {
  activity: ['third', 'half', 'full'],
  delivery: ['third', 'half', 'full'],
  delayed_ops: ['half', 'full'],
};

const DEFAULT_SIZES = {
  activity: 'full',
  delayed_ops: 'full',
  delivery: 'full',
};

export const DEFAULT_WIDGET_ORDER = ['activity', 'delayed_ops', 'delivery'];

export function defaultLayout() {
  return DEFAULT_WIDGET_ORDER.map((id) => ({
    id,
    size: normalizeSize(DEFAULT_SIZES[id], id),
  }));
}

function normalizeSize(size, widgetId) {
  const allowed = allowedSizesFor(widgetId);
  if (allowed.includes(size)) return size;
  return allowed.includes('third') ? 'third' : allowed[0] || 'third';
}

export function allowedSizesFor(widgetId) {
  return ALLOWED_SIZES[widgetId] || ['quarter', 'third', 'half', 'full'];
}

function normalizeLayout(raw) {
  if (!Array.isArray(raw) || !raw.every((x) => x && typeof x === 'object' && x.id)) {
    return defaultLayout();
  }

  const known = new Set(DEFAULT_WIDGET_ORDER);
  const seen = new Set();
  const next = [];
  for (const item of raw) {
    if (!known.has(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    next.push({ id: item.id, size: normalizeSize(item.size, item.id) });
  }
  for (const id of DEFAULT_WIDGET_ORDER) {
    if (seen.has(id)) continue;
    next.push({ id, size: normalizeSize(DEFAULT_SIZES[id], id) });
  }
  return next;
}

export function readLayout() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultLayout();
    return normalizeLayout(JSON.parse(raw));
  } catch {
    return defaultLayout();
  }
}

export function saveLayout(layout) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  } catch {
    /* ignore */
  }
}

export function resetLayout() {
  const layout = defaultLayout();
  saveLayout(layout);
  return layout;
}

export function spanForSize(size) {
  return SIZE_SPAN[size] || SIZE_SPAN.third;
}
