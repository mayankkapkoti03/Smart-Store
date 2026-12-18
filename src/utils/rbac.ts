import type { NavSection, PermissionKey, ShopUser } from '../types/shop.ts';

export interface NavRouteRule {
  id: NavSection;
  label: string;
  requiredPerm?: PermissionKey;
  requiredAnyPerms?: PermissionKey[];
}

export const NAV_ROUTE_RULES: NavRouteRule[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'inventory', label: 'Inventory', requiredPerm: 'canManageInventory' },
  {
    id: 'products',
    label: 'Products',
    requiredAnyPerms: ['canManageInventory', 'canBill'],
  },
  { id: 'sales', label: 'Sales & Billing', requiredPerm: 'canBill' },
  {
    id: 'customers',
    label: 'Customers',
    requiredAnyPerms: ['canViewCustomers', 'canManageCustomers'],
  },
  {
    id: 'udhaar',
    label: 'Udhaar / Credit Ledger',
    requiredAnyPerms: ['canViewCustomers', 'canManageCustomers'],
  },
  {
    id: 'reminders',
    label: 'Payment Reminders',
    requiredAnyPerms: ['canViewCustomers', 'canManageCustomers'],
  },
  {
    id: 'purchases',
    label: 'Purchases',
    requiredAnyPerms: ['canViewPurchases', 'canManagePurchases'],
  },
  {
    id: 'suppliers',
    label: 'Suppliers',
    requiredAnyPerms: ['canViewPurchases', 'canManagePurchases'],
  },
  {
    id: 'expenses',
    label: 'Expenses',
    requiredAnyPerms: ['canViewExpenses', 'canManageExpenses'],
  },
  { id: 'reports', label: 'Reports', requiredPerm: 'canViewReports' },
  { id: 'settings', label: 'Settings' },
];

export function hasUserPermission(user: ShopUser | null | undefined, perm?: PermissionKey): boolean {
  if (!user) return false;
  if (!perm) return true;
  if (user.role === 'admin') return true;
  return user.permissions?.[perm] === true;
}

export function canAccessNavItem(
  user: ShopUser | null | undefined,
  item: { requiredPerm?: PermissionKey; requiredAnyPerms?: PermissionKey[] }
): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (item.requiredPerm) return user.permissions?.[item.requiredPerm] === true;
  if (item.requiredAnyPerms && item.requiredAnyPerms.length > 0) {
    return item.requiredAnyPerms.some((p) => user.permissions?.[p] === true);
  }
  return true;
}

export function canAccessSection(
  user: ShopUser | null | undefined,
  section: NavSection
): boolean {
  const rule = NAV_ROUTE_RULES.find((r) => r.id === section);
  if (!rule) return false;
  return canAccessNavItem(user, rule);
}

export function getDashboardActionPermissions(
  currentUser?: ShopUser | null,
  fallbackRole?: string
) {
  const effectiveRole = currentUser?.role ?? fallbackRole ?? 'staff';
  const isAdmin = effectiveRole === 'admin';

  if (!currentUser) {
    return {
      canBill: isAdmin,
      canAccessProducts: isAdmin,
      canManageInventory: isAdmin,
      canAccessCustomers: isAdmin,
      canManageCustomers: isAdmin,
      canViewReports: isAdmin,
      canSeedSample: isAdmin,
    };
  }

  return {
    canBill: hasUserPermission(currentUser, 'canBill'),
    canAccessProducts:
      hasUserPermission(currentUser, 'canManageInventory') ||
      hasUserPermission(currentUser, 'canBill'),
    canManageInventory: hasUserPermission(currentUser, 'canManageInventory'),
    canAccessCustomers:
      hasUserPermission(currentUser, 'canViewCustomers') ||
      hasUserPermission(currentUser, 'canManageCustomers'),
    canManageCustomers: hasUserPermission(currentUser, 'canManageCustomers'),
    canViewReports: hasUserPermission(currentUser, 'canViewReports'),
    canSeedSample: isAdmin,
  };
}
