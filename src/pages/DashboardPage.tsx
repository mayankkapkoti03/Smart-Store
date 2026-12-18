import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  IndianRupee,
  Package,
  ShoppingCart,
  Users,
  Wallet,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { NavSection, ShopUser } from '../types/shop.ts';
import { getDashboardActionPermissions } from '../utils/rbac.ts';
import { formatDateTime, formatINR, formatQty } from '../utils/format.ts';
import { MonthlySalesChart, WeeklySalesChart } from '../components/Charts.tsx';

export interface DashboardData {
  kpis: {
    totalActiveProducts: number;
    totalUnitsInStock: number;
    totalInventoryValue: number;
    totalInventoryRetailValue: number;
    lowStockCount: number;
    outOfStockCount: number;
    expiringCount: number;
    todaySalesTotal: number;
    todaySalesCount: number;
    todayCashSales: number;
    todayUpiSales: number;
    todayCreditSales: number;
    todayRefundsTotal?: number;
    todayExpensesTotal: number;
    todayProfitEstimate: number;
    totalCustomerUdhaar: number;
    paymentsReceivedToday: number;
    pendingCustomersCount: number;
  };
  lowStockProducts: Array<{
    id: number;
    name: string;
    unit: string;
    stockQuantity: number;
    minStockThreshold: number;
    recommendedReorderQty: number;
    supplierName: string;
  }>;
  outOfStockProducts: Array<{
    id: number;
    name: string;
    unit: string;
    stockQuantity: number;
    recommendedReorderQty: number;
    supplierName: string;
  }>;
  expiringProducts: Array<{
    id: number;
    name: string;
    stockQuantity: number;
    unit: string;
    expiryDate: string;
    isExpired: boolean;
  }>;
  reorderProducts: Array<{
    id: number;
    name: string;
    unit: string;
    stockQuantity: number;
    minStockThreshold: number;
    recommendedReorderQty: number;
    supplierName: string;
    status: string;
    inReorderList: boolean;
  }>;
  pendingCustomerPayments: Array<{
    id: number;
    fullName: string;
    mobile: string;
    outstandingBalance: number;
    lastPaymentDate: string | null;
  }>;
  recentTransactions: Array<{
    id: string;
    type: string;
    title: string;
    amount: number;
    status: string;
    date: string;
    direction: 'in' | 'out';
  }>;
  weeklySalesChart: Array<{
    date: string;
    label: string;
    cashUpi: number;
    credit: number;
    total: number;
  }>;
  monthlySalesChart: Array<{
    month: string;
    label: string;
    sales: number;
    expenses: number;
  }>;
}

export function DashboardPage({
  onNavigate,
  userRole,
  currentUser,
}: {
  onNavigate: (section: NavSection, customerId?: number) => void;
  userRole: string;
  currentUser?: ShopUser | null;
}) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [seeding, setSeeding] = useState(false);

  async function loadDashboard() {
    setLoading(true);
    setError('');
    try {
      const res = await authFetch('/api/dashboard');
      if (!res.ok) throw new Error('Unable to load dashboard summary');
      const json = (await res.json()) as DashboardData;
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load dashboard');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadDashboard();
  }, []);

  async function handleSeedSample() {
    setSeeding(true);
    setError('');
    try {
      const res = await authFetch('/api/seed-sample-data', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load sample data');
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load sample data');
    } finally {
      setSeeding(false);
    }
  }

  async function handleQuickAddReorder(productId: number, orderQty: number) {
    try {
      await authFetch('/api/reorder', {
        method: 'POST',
        body: JSON.stringify({ productId, orderQty }),
      });
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update reorder list');
    }
  }

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
            <div key={n} className="h-28 bg-white border border-slate-200 rounded-xl animate-pulse" />
          ))}
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="bg-white border border-rose-200 rounded-xl p-6 text-rose-700">
        <p className="font-medium">{error || 'Dashboard unavailable'}</p>
        <button
          type="button"
          onClick={() => void loadDashboard()}
          className="mt-3 px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <DashboardView
      data={data}
      userRole={userRole}
      currentUser={currentUser}
      seeding={seeding}
      onNavigate={onNavigate}
      onSeedSample={() => void handleSeedSample()}
      onQuickAddReorder={(productId, orderQty) => void handleQuickAddReorder(productId, orderQty)}
    />
  );
}

export function DashboardView({
  data,
  userRole,
  currentUser,
  seeding = false,
  onNavigate,
  onSeedSample,
  onQuickAddReorder,
}: {
  data: DashboardData;
  userRole: string;
  currentUser?: ShopUser | null;
  seeding?: boolean;
  onNavigate: (section: NavSection, customerId?: number) => void;
  onSeedSample: () => void;
  onQuickAddReorder: (productId: number, orderQty: number) => void;
}) {
  const { kpis } = data;
  const isEmptyShop = kpis.totalActiveProducts === 0;
  const perms = getDashboardActionPermissions(currentUser, userRole);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Shop Overview</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Live stock, daily cashflow, profit estimate, and customer udhaar at a glance.
          </p>
        </div>
        {(perms.canBill || perms.canAccessCustomers) && (
          <div className="flex flex-wrap items-center gap-2.5">
            {perms.canBill && (
              <button
                type="button"
                onClick={() => onNavigate('sales')}
                className="inline-flex items-center gap-2 px-4 py-2.5 bg-blue-900 hover:bg-blue-800 text-white text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <ShoppingCart className="h-4 w-4" />
                <span>New Sale Bill</span>
              </button>
            )}
            {perms.canAccessCustomers && (
              <button
                type="button"
                onClick={() => onNavigate('udhaar')}
                className="inline-flex items-center gap-2 px-4 py-2.5 bg-emerald-700 hover:bg-emerald-600 text-white text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Wallet className="h-4 w-4" />
                <span>Record Udhaar / Payment</span>
              </button>
            )}
          </div>
        )}
      </div>

      {isEmptyShop && (
        <div className="bg-white border border-blue-200 rounded-xl p-6 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Welcome to Coco Smart Store
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              Your database is ready. Add your first products manually or load sample Indian retail shop items (Maggi, Tata Salt, Amul Butter, sample customers & udhaar) to test all workflows right away.
            </p>
          </div>
          {(perms.canAccessProducts || perms.canSeedSample) && (
            <div className="flex items-center gap-3 shrink-0">
              {perms.canAccessProducts && (
                <button
                  type="button"
                  onClick={() => onNavigate('products')}
                  className="px-4 py-2 text-sm font-medium border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
                >
                  Add Product
                </button>
              )}
              {perms.canSeedSample && (
                <button
                  type="button"
                  onClick={onSeedSample}
                  disabled={seeding}
                  className="px-4 py-2 text-sm font-medium bg-blue-900 hover:bg-blue-800 disabled:opacity-60 text-white rounded-lg cursor-pointer whitespace-nowrap"
                >
                  {seeding ? 'Loading Sample Data...' : 'Load Sample Store Data'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Primary KPI Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Today&apos;s Sales</span>
            <IndianRupee className="h-4 w-4 text-blue-800" />
          </div>
          <div className="text-2xl font-bold text-slate-900 font-mono-num mt-2">
            {formatINR(kpis.todaySalesTotal)}
          </div>
          <div className="text-xs text-slate-500 mt-2 flex items-center gap-1.5 flex-wrap">
            <span>{kpis.todaySalesCount} bills</span>
            <span>·</span>
            <span>Cash {formatINR(kpis.todayCashSales, 0)}</span>
            <span>·</span>
            <span>UPI {formatINR(kpis.todayUpiSales, 0)}</span>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Payments Received Today</span>
            <Wallet className="h-4 w-4 text-emerald-700" />
          </div>
          <div className="text-2xl font-bold text-emerald-700 font-mono-num mt-2">
            {formatINR(kpis.paymentsReceivedToday)}
          </div>
          <div className="text-xs text-slate-500 mt-2">
            Cash + UPI sales + udhaar collected (net of {formatINR(kpis.todayRefundsTotal ?? 0)} refunds)
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Today&apos;s Expenses & Profit Est.</span>
            <ArrowUpRight className="h-4 w-4 text-slate-600" />
          </div>
          <div
            className={`text-2xl font-bold font-mono-num mt-2 ${
              kpis.todayProfitEstimate >= 0 ? 'text-slate-900' : 'text-rose-700'
            }`}
          >
            {formatINR(kpis.todayProfitEstimate)}
          </div>
          <div className="text-xs text-slate-500 mt-2 flex items-center gap-1.5">
            <span>Expenses today: {formatINR(kpis.todayExpensesTotal)}</span>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Total Customer Udhaar</span>
            <Users className="h-4 w-4 text-amber-600" />
          </div>
          <div className="text-2xl font-bold text-amber-700 font-mono-num mt-2">
            {formatINR(kpis.totalCustomerUdhaar)}
          </div>
          <div className="text-xs text-slate-500 mt-2 flex items-center gap-1.5">
            <span>{kpis.pendingCustomersCount} customers with pending dues</span>
          </div>
        </div>
      </div>

      {/* Inventory Snapshot Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-500">Products in Stock</div>
            <div className="text-xl font-bold font-mono-num text-slate-900 mt-1">
              {kpis.totalActiveProducts} SKUs
            </div>
            <div className="text-xs text-slate-500 mt-0.5 font-mono-num">
              {formatQty(kpis.totalUnitsInStock)} total units
            </div>
          </div>
          <Package className="h-5 w-5 text-blue-800" />
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-500">Inventory Cost Value</div>
            <div className="text-xl font-bold font-mono-num text-slate-900 mt-1">
              {formatINR(kpis.totalInventoryValue)}
            </div>
            <div className="text-xs text-slate-500 mt-0.5 font-mono-num">
              Retail: {formatINR(kpis.totalInventoryRetailValue, 0)}
            </div>
          </div>
          <IndianRupee className="h-5 w-5 text-emerald-700" />
        </div>

        {perms.canManageInventory ? (
          <button
            type="button"
            onClick={() => onNavigate('inventory')}
            className="bg-white border border-amber-200 hover:border-amber-300 rounded-xl p-4 flex items-center justify-between text-left cursor-pointer transition-colors"
          >
            <div>
              <div className="text-xs text-amber-700 font-medium">Products Running Low</div>
              <div className="text-xl font-bold font-mono-num text-amber-800 mt-1">
                {kpis.lowStockCount} items
              </div>
              <div className="text-xs text-slate-500 mt-0.5">Click to review reorder list</div>
            </div>
            <AlertTriangle className="h-5 w-5 text-amber-600" />
          </button>
        ) : (
          <div className="bg-white border border-amber-200 rounded-xl p-4 flex items-center justify-between">
            <div>
              <div className="text-xs text-amber-700 font-medium">Products Running Low</div>
              <div className="text-xl font-bold font-mono-num text-amber-800 mt-1">
                {kpis.lowStockCount} items
              </div>
              <div className="text-xs text-slate-500 mt-0.5">Low stock threshold alert</div>
            </div>
            <AlertTriangle className="h-5 w-5 text-amber-600" />
          </div>
        )}

        {perms.canManageInventory ? (
          <button
            type="button"
            onClick={() => onNavigate('inventory')}
            className="bg-white border border-rose-200 hover:border-rose-300 rounded-xl p-4 flex items-center justify-between text-left cursor-pointer transition-colors"
          >
            <div>
              <div className="text-xs text-rose-700 font-medium">Out-of-Stock Products</div>
              <div className="text-xl font-bold font-mono-num text-rose-800 mt-1">
                {kpis.outOfStockCount} items
              </div>
              <div className="text-xs text-slate-500 mt-0.5">
                {kpis.expiringCount} expiring within 30d
              </div>
            </div>
            <AlertTriangle className="h-5 w-5 text-rose-600" />
          </button>
        ) : (
          <div className="bg-white border border-rose-200 rounded-xl p-4 flex items-center justify-between">
            <div>
              <div className="text-xs text-rose-700 font-medium">Out-of-Stock Products</div>
              <div className="text-xl font-bold font-mono-num text-rose-800 mt-1">
                {kpis.outOfStockCount} items
              </div>
              <div className="text-xs text-slate-500 mt-0.5">
                {kpis.expiringCount} expiring within 30d
              </div>
            </div>
            <AlertTriangle className="h-5 w-5 text-rose-600" />
          </div>
        )}
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <h2 className="text-base font-semibold text-slate-900 mb-3">Weekly Sales</h2>
          <WeeklySalesChart data={data.weeklySalesChart} />
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <h2 className="text-base font-semibold text-slate-900 mb-3">Monthly Sales & Expenses</h2>
          <MonthlySalesChart data={data.monthlySalesChart} />
        </div>
      </div>

      {/* Actionable Operational Lists */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Products Needing Reordering */}
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Products Needing Reorder
              </h2>
              <p className="text-xs text-slate-500">
                At or below minimum stock threshold — confirm before ordering
              </p>
            </div>
            {perms.canManageInventory && (
              <button
                type="button"
                onClick={() => onNavigate('inventory')}
                className="text-xs font-medium text-blue-800 hover:underline cursor-pointer whitespace-nowrap"
              >
                Open Reorder List
              </button>
            )}
          </div>

          {data.reorderProducts.length === 0 ? (
            <p className="text-sm text-slate-500 py-6 text-center">
              All active products are well-stocked.
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {data.reorderProducts.slice(0, 6).map((item) => (
                <div key={item.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 truncate">{item.name}</div>
                    <div className="text-xs text-slate-500 flex items-center gap-1.5 flex-wrap mt-0.5">
                      <span
                        className={
                          item.status === 'Out of Stock'
                            ? 'text-rose-700 font-medium'
                            : 'text-amber-700 font-medium'
                        }
                      >
                        {item.status}
                      </span>
                      <span>·</span>
                      <span className="font-mono-num">
                        Left: {formatQty(item.stockQuantity)} {item.unit}
                      </span>
                      <span>·</span>
                      <span className="font-mono-num">
                        Rec: {formatQty(item.recommendedReorderQty)} {item.unit}
                      </span>
                    </div>
                  </div>
                  {perms.canManageInventory ? (
                    <button
                      type="button"
                      onClick={() => onQuickAddReorder(item.id, item.recommendedReorderQty)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 cursor-pointer ${
                        item.inReorderList
                          ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                          : 'bg-slate-900 text-white hover:bg-slate-800'
                      }`}
                    >
                      {item.inReorderList ? 'In Reorder List' : 'Add to Reorder'}
                    </button>
                  ) : (
                    <span className="text-xs font-medium text-slate-500 whitespace-nowrap shrink-0">
                      {item.inReorderList ? 'In Reorder List' : 'View Only'}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Pending Customer Payments */}
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Pending Customer Udhaar</h2>
              <p className="text-xs text-slate-500">Highest outstanding customer balances</p>
            </div>
            {perms.canAccessCustomers && (
              <button
                type="button"
                onClick={() => onNavigate('reminders')}
                className="text-xs font-medium text-blue-800 hover:underline cursor-pointer whitespace-nowrap"
              >
                Send Reminders
              </button>
            )}
          </div>

          {data.pendingCustomerPayments.length === 0 ? (
            <p className="text-sm text-slate-500 py-6 text-center">
              No pending customer credit balances right now.
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {data.pendingCustomerPayments.map((cust) => (
                <div key={cust.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 truncate">
                      {cust.fullName}
                    </div>
                    <div className="text-xs text-slate-500 mt-0.5 font-mono-num">
                      {cust.mobile}
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="text-sm font-semibold text-amber-700 font-mono-num">
                      {formatINR(cust.outstandingBalance)}
                    </span>
                    {perms.canAccessCustomers && (
                      <button
                        type="button"
                        onClick={() => onNavigate('udhaar', cust.id)}
                        className="px-3 py-1.5 text-xs font-medium border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-lg cursor-pointer whitespace-nowrap"
                      >
                        Open Ledger
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Recent Transactions + Expiring Alerts */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white border border-slate-200 rounded-xl p-5">
          <h2 className="text-base font-semibold text-slate-900 mb-3">Recent Transactions</h2>
          {data.recentTransactions.length === 0 ? (
            <p className="text-sm text-slate-500 py-6 text-center">No transactions recorded yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                    <th className="py-2 pr-3">Type</th>
                    <th className="py-2 pr-3">Details</th>
                    <th className="py-2 pr-3">Date</th>
                    <th className="py-2 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.recentTransactions.map((tx) => (
                    <tr key={tx.id} className="hover:bg-slate-50">
                      <td className="py-2.5 pr-3 font-medium text-slate-800 whitespace-nowrap">
                        {tx.type}
                      </td>
                      <td className="py-2.5 pr-3 text-slate-600 truncate max-w-[260px]">
                        {tx.title}
                      </td>
                      <td className="py-2.5 pr-3 text-xs text-slate-500 whitespace-nowrap">
                        {formatDateTime(tx.date)}
                      </td>
                      <td
                        className={`py-2.5 text-right font-mono-num font-medium whitespace-nowrap ${
                          tx.direction === 'in' ? 'text-emerald-700' : 'text-slate-700'
                        }`}
                      >
                        {tx.direction === 'in' ? '+' : '-'}
                        {formatINR(tx.amount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <h2 className="text-base font-semibold text-slate-900 mb-3">Expiring Soon (30 days)</h2>
          {data.expiringProducts.length === 0 ? (
            <p className="text-sm text-slate-500 py-6 text-center">
              No products approaching expiry.
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {data.expiringProducts.map((p) => (
                <div key={p.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 truncate">{p.name}</div>
                    <div className="text-xs text-slate-500 font-mono-num">
                      Stock: {formatQty(p.stockQuantity)} {p.unit}
                    </div>
                  </div>
                  <span
                    className={`text-xs font-mono-num font-medium whitespace-nowrap ${
                      p.isExpired ? 'text-rose-700' : 'text-amber-700'
                    }`}
                  >
                    {p.isExpired ? `Expired ${p.expiryDate}` : p.expiryDate}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
