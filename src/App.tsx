import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import {
  LayoutDashboard,
  Boxes,
  Package,
  ShoppingCart,
  Users,
  BookOpen,
  Bell,
  Truck,
  Building2,
  Receipt,
  BarChart3,
  Settings,
  LogOut,
  Menu,
  X,
  Store,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import {
  auth,
  authFetch,
  firebaseConfigError,
  isFirebaseConfigured,
  logOut,
  refreshIdToken,
} from './lib/firebase.ts';
import type {
  NavSection,
  ScheduledBackupAlert,
  ShopSettings,
  ShopUser,
} from './types/shop.ts';
import {
  NAV_ROUTE_RULES,
  canAccessNavItem,
  canAccessSection,
  hasUserPermission,
} from './utils/rbac.ts';
import { parseApiError } from './utils/http.ts';
import { RoutePermissionGuard } from './components/RoutePermissionGuard.tsx';
import { LoginScreen } from './components/LoginScreen.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import { InventoryPage } from './pages/InventoryPage.tsx';
import { ProductsPage } from './pages/ProductsPage.tsx';
import { SalesPosPage } from './pages/SalesPosPage.tsx';
import { CustomersPage } from './pages/CustomersPage.tsx';
import { UdhaarLedgerPage } from './pages/UdhaarLedgerPage.tsx';
import { RemindersPage } from './pages/RemindersPage.tsx';
import { PurchasesPage } from './pages/PurchasesPage.tsx';
import { SuppliersPage } from './pages/SuppliersPage.tsx';
import { ExpensesPage } from './pages/ExpensesPage.tsx';
import { ReportsPage } from './pages/ReportsPage.tsx';
import { ScheduledBackupWarningBanner } from './components/ScheduledBackupWarningBanner.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';

export { canAccessNavItem, canAccessSection, hasUserPermission };

const NAV_ICONS: Record<NavSection, typeof LayoutDashboard> = {
  dashboard: LayoutDashboard,
  inventory: Boxes,
  products: Package,
  sales: ShoppingCart,
  customers: Users,
  udhaar: BookOpen,
  reminders: Bell,
  purchases: Truck,
  suppliers: Building2,
  expenses: Receipt,
  reports: BarChart3,
  settings: Settings,
};

const NAV_ITEMS = NAV_ROUTE_RULES.map((rule) => ({
  ...rule,
  icon: NAV_ICONS[rule.id],
}));

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [syncingProfile, setSyncingProfile] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [dbUser, setDbUser] = useState<ShopUser | null>(null);
  const [shopSettings, setShopSettings] = useState<ShopSettings | null>(null);
  const [authError, setAuthError] = useState('');
  const [authCode, setAuthCode] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<number | null>(null);
  const syncSeqRef = useRef(0);

  // One-time admin bootstrap state
  const [bootstrapShopName, setBootstrapShopName] = useState('Coco Smart Store');
  const [bootstrapOwnerName, setBootstrapOwnerName] = useState('');
  const [bootstrapCode, setBootstrapCode] = useState('');
  const [bootstrapping, setBootstrapping] = useState(false);

  const [section, setSection] = useState<NavSection>('dashboard');
  const [ledgerCustomerId, setLedgerCustomerId] = useState<number | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [scheduledBackupAlert, setScheduledBackupAlert] = useState<ScheduledBackupAlert | null>(
    null
  );
  const [retryingScheduledBackup, setRetryingScheduledBackup] = useState(false);
  const [backupRetryError, setBackupRetryError] = useState('');

  const refreshAdminBackupAlert = useCallback(async (role?: string) => {
    if (role !== 'admin') {
      setScheduledBackupAlert(null);
      return;
    }
    try {
      const res = await authFetch('/api/health/db');
      if (!res.ok) return;
      const json = await res.json().catch(() => ({}));
      setScheduledBackupAlert(json.scheduledBackupAlert ?? null);
    } catch {
      // Ignore transient network errors for background health indicator
    }
  }, []);

  const loadProfile = useCallback(async (opts?: { forceTokenRefresh?: boolean; resetNav?: boolean }) => {
    const seq = ++syncSeqRef.current;
    setSyncingProfile(true);
    setAuthError('');
    setAuthCode(null);
    setAuthStatus(null);
    try {
      if (opts?.forceTokenRefresh) {
        await refreshIdToken();
      }
      const res = await authFetch('/api/me');
      const json = await res.json().catch(() => ({}));
      if (seq !== syncSeqRef.current) return;

      if (!res.ok) {
        setDbUser(null);
        setShopSettings(null);
        setAuthStatus(res.status);
        setAuthCode(typeof json.code === 'string' ? json.code : null);
        setAuthError(
          typeof json.error === 'string' && json.error
            ? json.error
            : 'Could not verify shop account'
        );
        return;
      }

      setDbUser(json.user);
      setShopSettings(json.shopSettings);
      if (opts?.resetNav) {
        setSection('dashboard');
      }
    } catch (err) {
      if (seq !== syncSeqRef.current) return;
      setDbUser(null);
      setShopSettings(null);
      setAuthStatus(null);
      setAuthCode('NETWORK_OR_AUTH_ERROR');
      setAuthError(err instanceof Error ? err.message : 'Authentication check failed');
    } finally {
      if (seq === syncSeqRef.current) {
        setSyncingProfile(false);
        setAuthReady(true);
      }
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    syncSeqRef.current += 1;
    setDbUser(null);
    setShopSettings(null);
    setAuthError('');
    setAuthCode(null);
    setAuthStatus(null);
    setSyncingProfile(false);
    await logOut();
  }, []);

  useEffect(() => {
    void refreshAdminBackupAlert(dbUser?.role);
  }, [dbUser?.role, refreshAdminBackupAlert]);

  async function handleRetryBackupFromBanner() {
    if (dbUser?.role !== 'admin') return;
    setRetryingScheduledBackup(true);
    setBackupRetryError('');
    try {
      const res = await authFetch('/api/backups/run', { method: 'POST' });
      if (!res.ok) {
        throw new Error(await parseApiError(res, 'Backup retry failed'));
      }
    } catch (err) {
      setBackupRetryError(err instanceof Error ? err.message : 'Backup retry failed');
    } finally {
      await refreshAdminBackupAlert('admin');
      setRetryingScheduledBackup(false);
    }
  }

  useEffect(() => {
    if (!isFirebaseConfigured || !auth) {
      setAuthError(firebaseConfigError);
      setAuthCode('FIREBASE_CONFIG_ERROR');
      setAuthReady(true);
      return;
    }

    const unsub = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      setAuthError('');
      setAuthCode(null);
      setAuthStatus(null);
      if (!user) {
        syncSeqRef.current += 1;
        setDbUser(null);
        setShopSettings(null);
        setSyncingProfile(false);
        setAuthReady(true);
        return;
      }
      setBootstrapOwnerName(user.displayName ?? '');
      await loadProfile({ resetNav: true });
    });
    return () => unsub();
  }, [loadProfile]);

  async function handleBootstrapAdmin(e: FormEvent) {
    e.preventDefault();
    setBootstrapping(true);
    setAuthError('');
    try {
      const res = await authFetch('/api/bootstrap-admin', {
        method: 'POST',
        body: JSON.stringify({
          shopName: bootstrapShopName,
          ownerName: bootstrapOwnerName,
          bootstrapCode: bootstrapCode || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || 'Admin setup failed');
      }
      setDbUser(json.user);
      setShopSettings(json.shopSettings);
      setAuthCode(null);
      setSection('dashboard');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Admin setup failed');
    } finally {
      setBootstrapping(false);
    }
  }

  function navigateTo(next: NavSection, customerId?: number) {
    if (dbUser && !canAccessSection(dbUser, next)) {
      return;
    }
    if (customerId !== undefined) {
      setLedgerCustomerId(customerId);
    }
    setSection(next);
    setMobileMenuOpen(false);
  }

  if (!authReady || syncingProfile) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Verifying your Coco Smart Store session...
      </div>
    );
  }

  if (!firebaseUser) {
    return <LoginScreen errorMessage={authError} />;
  }

  if (firebaseUser && !dbUser && authCode === 'BOOTSTRAP_REQUIRED') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-7 shadow-sm space-y-5">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-lg bg-blue-900 text-white flex items-center justify-center shrink-0">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-slate-900">One-Time Shop Admin Setup</h1>
              <p className="text-xs text-slate-500">
                Signed in as {firebaseUser.email}
              </p>
            </div>
          </div>

          <p className="text-sm text-slate-600">
            No shop owner account exists yet. Complete this one-time setup to claim the Shop Admin role. All subsequent family/staff accounts must be explicitly invited by the Admin.
          </p>

          {authError && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700">
              {authError}
            </div>
          )}

          <form onSubmit={handleBootstrapAdmin} className="space-y-3.5">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Shop Name</label>
              <input
                required
                value={bootstrapShopName}
                onChange={(e) => setBootstrapShopName(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Owner Name</label>
              <input
                required
                value={bootstrapOwnerName}
                onChange={(e) => setBootstrapOwnerName(e.target.value)}
                placeholder="e.g. Rajesh Sharma"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Admin Bootstrap Code (Required from server configuration) *
              </label>
              <input
                required
                type="password"
                value={bootstrapCode}
                onChange={(e) => setBootstrapCode(e.target.value)}
                placeholder="Enter ADMIN_BOOTSTRAP_CODE"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
              >
                Sign Out
              </button>
              <button
                type="submit"
                disabled={bootstrapping}
                className="flex-1 py-2.5 text-sm font-medium bg-blue-900 hover:bg-blue-800 disabled:opacity-60 text-white rounded-lg cursor-pointer"
              >
                {bootstrapping ? 'Setting up...' : 'Initialize Shop Admin'}
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  if (!dbUser) {
    const isSessionError =
      authStatus === 401 ||
      authCode === 'TOKEN_EXPIRED' ||
      authCode === 'INVALID_TOKEN' ||
      authCode === 'MISSING_TOKEN';
    const isServiceOrConfigError =
      authStatus === 500 ||
      authStatus === 503 ||
      authCode === 'FIREBASE_CONFIG_ERROR' ||
      authCode === 'FIREBASE_AUTH_UNAVAILABLE' ||
      authCode === 'AUTH_BACKEND_ERROR' ||
      authCode === 'NETWORK_OR_AUTH_ERROR';
    const isDeactivated = authCode === 'ACCOUNT_DEACTIVATED';
    const isUnverifiedEmail = authCode === 'EMAIL_NOT_VERIFIED';
    const isLinkConflict = authCode === 'ACCOUNT_LINK_CONFLICT' || authCode === 'EMAIL_MISMATCH';

    const title = isSessionError
      ? 'Session Expired or Invalid'
      : isServiceOrConfigError
        ? 'Authentication Verification Error'
        : isDeactivated
          ? 'Account Deactivated'
          : isUnverifiedEmail
            ? 'Email Verification Required'
            : isLinkConflict
              ? 'Account Identity Conflict'
              : 'Access Restricted';

    const helperText = isSessionError
      ? 'Your Google sign-in token expired or could not be validated. Click Refresh Session or sign out and sign back in.'
      : isServiceOrConfigError
        ? 'Your Google login succeeded, but the backend could not verify authentication right now (Firebase configuration or server connectivity issue). Please retry shortly.'
        : isDeactivated
          ? 'Your family/staff account was deactivated by the Shop Admin. Contact the Shop Admin to re-enable access.'
          : isUnverifiedEmail
            ? 'Verify your Google account email address, then click Retry Check.'
            : isLinkConflict
              ? 'This email address is already linked to another login identity. Ask the Shop Admin to review your account under Settings.'
              : 'Ask the Shop Admin to add your Google email address under Settings → Shop Users & Permissions, or sign out to switch to an authorized family account.';

    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-md bg-white border border-rose-200 rounded-xl p-7 shadow-sm space-y-4">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-lg bg-rose-100 text-rose-700 flex items-center justify-center shrink-0">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-slate-900">{title}</h1>
              <p className="text-xs text-slate-500">{firebaseUser.email}</p>
            </div>
          </div>
          <p className="text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-3">
            {authError || 'Could not verify your access to Coco Smart Store.'}
          </p>
          <p className="text-xs text-slate-500">{helperText}</p>
          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onClick={() => void loadProfile({ forceTokenRefresh: true })}
              className="flex-1 py-2 text-sm font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              {isSessionError ? 'Refresh Session' : 'Retry Check'}
            </button>
            <button
              type="button"
              onClick={() => void handleSignOut()}
              className="flex-1 py-2 text-sm font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer"
            >
              Sign Out & Switch Account
            </button>
          </div>
        </div>
      </div>
    );
  }

  const visibleNavItems = NAV_ITEMS.filter((item) => canAccessNavItem(dbUser, item));
  const activeNav = visibleNavItems.find((n) => n.id === section);
  const canBill = hasUserPermission(dbUser, 'canBill');

  return (
    <div className="min-h-screen bg-slate-50 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 bg-white border-r border-slate-200 no-print">
        <div className="h-16 px-5 flex items-center gap-3 border-b border-slate-200 shrink-0">
          <div className="h-9 w-9 rounded-lg bg-blue-900 text-white flex items-center justify-center shrink-0">
            <Store className="h-5 w-5" />
          </div>
          <span className="font-display font-bold text-base text-slate-900 truncate">
            {shopSettings?.shopName || 'Coco Smart Store'}
          </span>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTo(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-blue-900 text-white'
                    : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-2.5 shrink-0">
          <div className="text-xs">
            <div className="font-semibold text-slate-900 truncate">{dbUser.name}</div>
            <div className="text-slate-500 truncate">
              {dbUser.email} · <span className="uppercase font-medium">{dbUser.role}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleSignOut()}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex no-print">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative w-72 max-w-[85vw] bg-white h-full flex flex-col border-r border-slate-200 z-10">
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-200">
              <span className="font-display font-bold text-base text-slate-900">
                {shopSettings?.shopName || 'Coco Smart Store'}
              </span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 text-slate-500 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto p-3 space-y-1">
              {visibleNavItems.map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigateTo(item.id)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-lg cursor-pointer ${
                      active ? 'bg-blue-900 text-white' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200">
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Sign Out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        <header className="h-14 lg:h-16 bg-white border-b border-slate-200 px-4 lg:px-8 flex items-center justify-between gap-4 sticky top-0 z-30 no-print">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900 cursor-pointer"
              aria-label="Open menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="text-sm font-medium text-slate-500 truncate">
              <span>{shopSettings?.shopName || 'Coco Smart Store'}</span>
              <span className="mx-2 text-slate-300">/</span>
              <span className="text-slate-900 font-semibold">
                {activeNav?.label ?? 'Permission Denied'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {section !== 'sales' && canBill && (
              <button
                type="button"
                onClick={() => navigateTo('sales')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg cursor-pointer whitespace-nowrap"
              >
                <ShoppingCart className="h-3.5 w-3.5" />
                <span>POS Billing</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto">
          {dbUser.role === 'admin' && section !== 'settings' && (scheduledBackupAlert?.hasActiveFailure || backupRetryError) && (
            <div className="mb-4 space-y-2 no-print">
              {scheduledBackupAlert?.hasActiveFailure && (
                <ScheduledBackupWarningBanner
                  alert={scheduledBackupAlert}
                  isAdmin={dbUser.role === 'admin'}
                  runningBackup={retryingScheduledBackup}
                  onOpenSettings={() => navigateTo('settings')}
                  onRetryBackup={() => void handleRetryBackupFromBanner()}
                />
              )}
              {backupRetryError && (
                <div
                  role="alert"
                  className="flex items-start justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
                >
                  <span>{backupRetryError}</span>
                  <button
                    type="button"
                    onClick={() => setBackupRetryError('')}
                    className="shrink-0 text-xs font-medium text-rose-700 hover:text-rose-900 underline cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              )}
            </div>
          )}
          <RoutePermissionGuard
            user={dbUser}
            section={section}
            onReturnToDashboard={() => navigateTo('dashboard')}
          >
            {section === 'dashboard' && (
              <DashboardPage
                onNavigate={navigateTo}
                userRole={dbUser.role}
                currentUser={dbUser}
              />
            )}
            {section === 'inventory' && <InventoryPage />}
            {section === 'products' && <ProductsPage userRole={dbUser.role} />}
            {section === 'sales' && (
              <SalesPosPage shopSettings={shopSettings} currentUser={dbUser} />
            )}
            {section === 'customers' && (
              <CustomersPage onOpenLedger={(cid) => navigateTo('udhaar', cid)} />
            )}
            {section === 'udhaar' && (
              <UdhaarLedgerPage
                initialCustomerId={ledgerCustomerId}
                shopSettings={shopSettings}
                currentUser={dbUser}
              />
            )}
            {section === 'reminders' && <RemindersPage userRole={dbUser.role} />}
            {section === 'purchases' && <PurchasesPage />}
            {section === 'suppliers' && <SuppliersPage />}
            {section === 'expenses' && <ExpensesPage userRole={dbUser.role} />}
            {section === 'reports' && <ReportsPage userRole={dbUser.role} />}
            {section === 'settings' && (
              <SettingsPage
                currentUser={dbUser}
                onSettingsUpdated={setShopSettings}
                onBackupAlertChanged={setScheduledBackupAlert}
              />
            )}
          </RoutePermissionGuard>
        </main>
      </div>
    </div>
  );
}
