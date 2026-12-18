import type { ReactNode } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { NavSection, ShopUser } from '../types/shop.ts';
import { NAV_ROUTE_RULES, canAccessSection } from '../utils/rbac.ts';

export function PermissionDeniedPanel({
  section,
  onReturnToDashboard,
}: {
  section: NavSection;
  onReturnToDashboard: () => void;
}) {
  const label = NAV_ROUTE_RULES.find((r) => r.id === section)?.label ?? section;

  return (
    <div
      data-testid="route-permission-denied"
      className="bg-white border border-rose-200 rounded-xl p-8 max-w-lg mx-auto my-8 text-center space-y-4 shadow-sm"
    >
      <div className="h-12 w-12 rounded-full bg-rose-50 text-rose-700 flex items-center justify-center mx-auto">
        <ShieldAlert className="h-6 w-6" />
      </div>
      <div className="space-y-1.5">
        <h2 className="text-lg font-bold text-slate-900">Permission Denied</h2>
        <p className="text-sm text-slate-600">
          Your account does not have permission to open <span className="font-semibold">{label}</span>.
          Ask the Shop Admin to update your access under Settings if needed.
        </p>
      </div>
      <button
        type="button"
        onClick={onReturnToDashboard}
        className="px-4 py-2 text-sm font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer"
      >
        Return to Dashboard
      </button>
    </div>
  );
}

export function RoutePermissionGuard({
  user,
  section,
  onReturnToDashboard,
  children,
}: {
  user: ShopUser;
  section: NavSection;
  onReturnToDashboard: () => void;
  children: ReactNode;
}) {
  if (!canAccessSection(user, section)) {
    return (
      <PermissionDeniedPanel
        section={section}
        onReturnToDashboard={onReturnToDashboard}
      />
    );
  }
  return <>{children}</>;
}
