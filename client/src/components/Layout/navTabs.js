import { useEffect, useMemo, useState } from 'react';
import {
  Home,
  FileText,
  Truck,
  UserCheck,
  Factory,
  Users,
  CalendarCheck,
  CalendarOff,
  Banknote,
  Moon,
  Building2,
  Package,
  Warehouse,
  ClipboardList,
  Receipt,
  Wrench,
  PackageCheck,
  Send,
  Database,
  Layers,
  IndianRupee,
  ShoppingCart,
  Image,
  TrendingUp,
  Monitor,
} from 'lucide-react';
import api from '../../api/client';
import { useAuth } from '../../auth/authContext';
import { getRoleNavPaths, isRestrictedRole } from '../../auth/financeAccess';

export const HOME_TAB = { to: '/home', label: 'Home', icon: Home, end: true };

export const NAV_SECTIONS = [
  {
    id: 'sourcing',
    label: 'Sourcing',
    items: [
      { to: '/blanket-pos', label: 'Blanket POs', icon: FileText },
      { to: '/purchase-orders', label: 'Purchase Orders', icon: ShoppingCart, adminOnly: true },
      { to: '/delivery-schedules', label: 'Delivery Schedules', icon: Truck },
    ],
  },
  {
    id: 'shopfloor',
    label: 'Shop floor',
    items: [
      { to: '/production/horizon-planner', label: 'Horizon Planner', icon: Factory },
      { to: '/production/campaigns', label: 'Campaigns', icon: Layers },
      { to: '/production/today', label: 'My Today', icon: UserCheck, managerOnly: true },
      { to: '/production/kiosk', label: 'Lot Card Kiosk', icon: Monitor, kioskStaffOnly: true },
      { to: '/production', label: 'Production', icon: Factory, end: true },
      { to: '/production/shop-floor', label: 'Shop Floor', icon: Building2 },
      { to: '/production/outsource', label: 'Outsourcing', icon: Send },
      { to: '/production/dispatch', label: 'Ready for Dispatch', icon: PackageCheck },
      {
        to: '/approvals',
        label: 'Approvals',
        icon: ClipboardList,
        adminOrSupervisorOnly: true,
      },
    ],
  },
  {
    id: 'catalog',
    label: 'Catalog',
    items: [
      { to: '/work-centers', label: 'Work Centers', icon: Wrench },
      { to: '/customers', label: 'Customers', icon: Building2 },
      { to: '/suppliers', label: 'Suppliers', icon: Package },
      { to: '/stock', label: 'Stock', icon: Warehouse },
      { to: '/girn', label: 'GIRN', icon: ClipboardList },
      { to: '/images', label: 'Images', icon: Image },
      { to: '/invoices', label: 'Purchase Invoices', icon: Receipt },
      { to: '/raw-material-rates', label: 'RM rate tracking', icon: TrendingUp },
      { to: '/purchase-payments', label: 'Purchase Payments', icon: Banknote },
      { to: '/sales-invoices', label: 'Sales Invoices', icon: IndianRupee },
      { to: '/sales-payments', label: 'Sales Payments', icon: Banknote },
    ],
  },
  {
    id: 'people',
    label: 'People',
    items: [
      { to: '/attendance', label: 'Attendance', icon: CalendarCheck },
      { to: '/leave-requests', label: 'Leave Requests', icon: CalendarOff },
      { to: '/payroll', label: 'Payroll', icon: Banknote },
      { to: '/night-shift', label: 'Night Shift', icon: Moon },
      { to: '/employees', label: 'Employees', icon: Users },
    ],
  },
];

const FLOOR_SECTIONS = [
  {
    id: 'shopfloor',
    label: 'Shop floor',
    items: [
      { to: '/production/today', label: 'My Today', icon: UserCheck },
      { to: '/production/kiosk', label: 'Lot Card Kiosk', icon: Monitor },
      { to: '/leave-requests', label: 'Leave Request', icon: CalendarOff },
    ],
  },
];

const NON_KIOSK_LEVELS = new Set(['ADMIN', 'ACCOUNTING', 'FINANCE', 'QC']);

/** Lot card kiosk is for workers, work center managers and managers — not office roles. */
export function canUseKiosk(accessLevel) {
  return Boolean(accessLevel) && !NON_KIOSK_LEVELS.has(accessLevel);
}

const FLOOR_LEVELS = new Set(['MANAGER', 'OPERATOR']);

/** Operators and work center managers land on My Today; everyone else gets Home. */
export function canUseHome(accessLevel) {
  return Boolean(accessLevel) && !FLOOR_LEVELS.has(accessLevel);
}

export function landingPathFor(accessLevel) {
  return canUseHome(accessLevel) ? '/home' : '/production/today';
}

/**
 * Sidebar tabs the signed-in user can see (sections + master pages).
 * Shared by the sidebar and the Home quick-access picker.
 */
export function useNavTabs() {
  const { user, isFloorOnly, isAdmin } = useAuth();
  const [masters, setMasters] = useState([]);
  const [managesWorkCenter, setManagesWorkCenter] = useState(false);
  const floorOnly = isFloorOnly();
  const restrictedOnly = isRestrictedRole(user?.accessLevel);
  const restrictedNavPaths = getRoleNavPaths(user?.accessLevel);
  const admin = isAdmin();

  useEffect(() => {
    if (floorOnly || restrictedOnly) {
      setMasters([]);
      return undefined;
    }
    let cancelled = false;
    api
      .get('/masters/sidebar')
      .then((res) => {
        if (!cancelled) setMasters(res.data || []);
      })
      .catch(() => {
        if (!cancelled) setMasters([]);
      });
    return () => {
      cancelled = true;
    };
  }, [floorOnly, restrictedOnly]);

  useEffect(() => {
    if (restrictedOnly) {
      setManagesWorkCenter(false);
      return undefined;
    }
    let cancelled = false;
    api
      .get('/campaigns/managed-work-centers')
      .then(({ data }) => {
        if (!cancelled) setManagesWorkCenter((data.work_centers || []).length > 0);
      })
      .catch(() => {
        if (!cancelled) setManagesWorkCenter(false);
      });
    return () => {
      cancelled = true;
    };
  }, [restrictedOnly]);

  const sections = useMemo(() => {
    if (floorOnly) {
      return FLOOR_SECTIONS.map((section) => ({
        ...section,
        items: section.items.filter((item) => !item.managerOnly || managesWorkCenter),
      }));
    }
    const isReviewer =
      user?.accessLevel === 'ADMIN' || user?.accessLevel === 'SUPERVISOR';
    return NAV_SECTIONS.map((section) => ({
      ...section,
      items: section.items.filter((item) => {
        if (restrictedNavPaths && !restrictedNavPaths.has(item.to)) return false;
        if (item.managerOnly && !managesWorkCenter) return false;
        if (item.managerOrAdminOnly && !managesWorkCenter && !admin) return false;
        // Kiosk is shop-floor only: never for admins, accounting or QC.
        if (item.kioskStaffOnly && (!managesWorkCenter || !canUseKiosk(user?.accessLevel))) {
          return false;
        }
        if (item.adminOrSupervisorOnly && !isReviewer) return false;
        if (item.adminOnly && !admin) return false;
        return true;
      }),
    })).filter((section) => section.items.length > 0);
  }, [managesWorkCenter, floorOnly, restrictedNavPaths, user?.accessLevel, admin]);

  const masterItems = useMemo(
    () =>
      floorOnly || restrictedOnly
        ? []
        : masters.map((m) => ({
            to: `/masters/${m.slug}`,
            label: m.name.replace(/\s*Master$/i, ''),
            icon: Database,
          })),
    [masters, floorOnly, restrictedOnly]
  );

  return {
    sections,
    masterItems,
    floorOnly,
    restrictedOnly,
    showHome: canUseHome(user?.accessLevel),
  };
}
