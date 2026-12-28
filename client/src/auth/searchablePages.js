/**
 * Static page catalog for Global Search (merged with API entity results).
 * Filter with canAccessPath so restricted roles only see allowed pages.
 */
export const SEARCHABLE_PAGES = [
  {
    id: 'page-account-settings',
    title: 'Account Settings',
    subtitle: 'Change your password',
    path: '/account/settings',
    keywords: ['account', 'settings', 'password', 'change password', 'security'],
  },
  {
    id: 'page-girn',
    title: 'GIRN',
    subtitle: 'Goods inward receipts',
    path: '/girn',
    keywords: ['girn', 'goods inward', 'receipt'],
  },
  {
    id: 'page-stock',
    title: 'Stock',
    subtitle: 'Inventory balances',
    path: '/stock',
    keywords: ['stock', 'inventory'],
  },
  {
    id: 'page-outsource',
    title: 'Outsourcing',
    subtitle: 'Outsource shipments',
    path: '/production/outsource',
    keywords: ['outsourcing', 'outsource'],
  },
  {
    id: 'page-dispatch',
    title: 'Ready for Dispatch',
    subtitle: 'Dispatch queue',
    path: '/production/dispatch',
    keywords: ['dispatch', 'ready for dispatch'],
  },
  {
    id: 'page-production',
    title: 'Production',
    subtitle: 'Produced lot cards',
    path: '/production',
    keywords: ['production', 'shop floor', 'lots produced', 'lot cards'],
  },
  {
    id: 'page-customers',
    title: 'Customers',
    path: '/customers',
    keywords: ['customers', 'customer'],
  },
  {
    id: 'page-suppliers',
    title: 'Suppliers',
    path: '/suppliers',
    keywords: ['suppliers', 'supplier', 'vendor'],
  },
  {
    id: 'page-images',
    title: 'Images',
    subtitle: 'Search stored invoices, orders, employee and master files',
    path: '/images',
    keywords: ['images', 'image', 'photos', 'files', 'documents', 'pdf'],
  },
  {
    id: 'page-invoices',
    title: 'Purchase Invoices',
    path: '/invoices',
    keywords: ['purchase invoices', 'invoices', 'invoice'],
  },
  {
    id: 'page-raw-material-rates',
    title: 'RM rate tracking',
    subtitle: 'Supplier rates and price history for raw materials',
    path: '/raw-material-rates',
    keywords: ['raw material', 'rate', 'price', 'supplier rate', 'rm rate'],
  },
  {
    id: 'page-sales-invoices',
    title: 'Sales Invoices',
    path: '/sales-invoices',
    keywords: ['sales invoices', 'sales'],
  },
  {
    id: 'page-sales-payments',
    title: 'Sales Payments',
    path: '/sales-payments',
    keywords: ['sales payments', 'payments', 'receipt'],
  },
  {
    id: 'page-purchase-payments',
    title: 'Purchase Payments',
    path: '/purchase-payments',
    keywords: ['purchase payments', 'payments'],
  },
  {
    id: 'page-blanket-pos',
    title: 'Blanket POs',
    path: '/blanket-pos',
    keywords: ['blanket', 'po', 'purchase order'],
  },
  {
    id: 'page-delivery-schedules',
    title: 'Delivery Schedules',
    path: '/delivery-schedules',
    keywords: ['delivery', 'schedules'],
  },
  {
    id: 'page-employees',
    title: 'Employees',
    path: '/employees',
    keywords: ['employees', 'people', 'staff'],
  },
  {
    id: 'page-attendance',
    title: 'Attendance',
    path: '/attendance',
    keywords: ['attendance', 'punch'],
  },
  {
    id: 'page-leave',
    title: 'Leave Requests',
    path: '/leave-requests',
    keywords: ['leave', 'leave requests'],
  },
  {
    id: 'page-payroll',
    title: 'Payroll',
    path: '/payroll',
    keywords: ['payroll', 'salary'],
  },
  {
    id: 'page-approvals',
    title: 'Approvals',
    path: '/approvals',
    keywords: ['approvals', 'approve'],
  },
  {
    id: 'page-home',
    title: 'Home',
    path: '/home',
    keywords: ['home', 'dashboard'],
  },
  {
    id: 'page-work-centers',
    title: 'Work Centers',
    subtitle: 'Machines, operators and rosters',
    path: '/work-centers',
    keywords: ['work centers', 'work centre', 'wc', 'machines', 'roster', 'operators'],
  },
  {
    id: 'page-purchase-orders',
    title: 'Purchase Orders',
    path: '/purchase-orders',
    keywords: ['purchase orders', 'po', 'raw material order'],
  },
  {
    id: 'page-shop-floor',
    title: 'Shop Floor',
    path: '/production/shop-floor',
    keywords: ['shop floor', 'floor layout', 'work center board'],
  },
  {
    id: 'page-horizon-planner',
    title: 'Horizon Planner',
    path: '/production/horizon-planner',
    keywords: ['horizon', 'planner', 'planning', 'gantt'],
  },
  {
    id: 'page-campaigns',
    title: 'Campaigns',
    path: '/production/campaigns',
    keywords: ['campaigns', 'campaign review'],
  },
  {
    id: 'page-notifications',
    title: 'Notifications',
    path: '/notifications',
    keywords: ['notifications', 'alerts'],
  },
  {
    id: 'page-my-today',
    title: 'My Today',
    path: '/production/today',
    keywords: ['my today', 'today'],
  },
];

/**
 * Static catalog merged with live pages (sidebar tabs, master pages), so any page
 * added to the sidebar is searchable without touching this file.
 */
export function buildPageCatalog(extraPages = []) {
  const byPath = new Map(SEARCHABLE_PAGES.map((page) => [page.path, { ...page }]));
  for (const page of extraPages) {
    if (!page?.path) continue;
    const existing = byPath.get(page.path);
    if (existing) {
      existing.keywords = [...(existing.keywords || []), page.title, ...(page.keywords || [])];
    } else {
      byPath.set(page.path, { id: `page-${page.path}`, ...page });
    }
  }
  return [...byPath.values()];
}

export function searchPages(query, canAccessPath, catalog = SEARCHABLE_PAGES) {
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (q.length < 2) return [];

  return catalog.filter((page) => {
    if (typeof canAccessPath === 'function' && !canAccessPath(page.path)) return false;
    const haystack = [page.title, page.subtitle, ...(page.keywords || [])]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  }).map((page) => ({
    type: 'page',
    typeLabel: 'Page',
    id: page.id,
    title: page.title,
    subtitle: page.subtitle || '',
    path: page.path,
  }));
}
