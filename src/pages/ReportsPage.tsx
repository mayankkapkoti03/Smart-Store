import { useEffect, useState, type FormEvent } from 'react';
import { Download, Printer, Wallet } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { DailyCashClosing } from '../types/shop.ts';
import {
  addDaysToIsoDate,
  downloadCsv,
  formatDate,
  formatDateTime,
  formatINR,
  formatQty,
  todayDateInput,
} from '../utils/format.ts';

type ReportTab =
  | 'financial'
  | 'cash_closing'
  | 'sales'
  | 'products_rank'
  | 'stock'
  | 'udhaar'
  | 'purchases_expenses';

interface ReportPayload {
  range: { from: string; to: string };
  financial: {
    totalGrossSales: number;
    netSales: number;
    cashSales: number;
    upiSales: number;
    creditSales: number;
    cashRefunds: number;
    upiRefunds: number;
    totalRefunds: number;
    udhaarPaymentsCash: number;
    udhaarPaymentsUpi: number;
    totalCustomerPaymentsReceived: number;
    totalCashReceived: number;
    totalUpiReceived: number;
    totalActualPaymentsReceived: number;
    costOfGoodsSold: number;
    estimatedGrossProfit: number;
    totalExpenses: number;
    netProfitEstimate: number;
    inventoryPurchasesTotal: number;
    supplierPaymentsMade: number;
    outstandingSupplierPayments: number;
    outstandingCustomerUdhaar: number;
  };
  dailySales: Array<{
    date: string;
    cash: number;
    upi: number;
    credit: number;
    total: number;
    count: number;
  }>;
  monthlySales: Array<{
    month: string;
    sales: number;
    cashUpiReceived: number;
    creditGiven: number;
    expenses: number;
  }>;
  bestSellingProducts: Array<{
    productId: number;
    name: string;
    unit: string;
    qtySold: number;
    revenue: number;
    profit: number;
  }>;
  slowMovingProducts: Array<{
    productId: number;
    name: string;
    category: string;
    unit: string;
    stockQuantity: number;
    qtySold: number;
    revenue: number;
  }>;
  stockReport: Array<{
    id: number;
    name: string;
    category: string;
    unit: string;
    stockQuantity: number;
    minStockThreshold: number;
    purchasePrice: number;
    sellingPrice: number;
    stockValue: number;
    supplierName: string;
    expiryDate: string | null;
  }>;
  lowStockReport: Array<{ id: number; name: string; stockQuantity: number; minStockThreshold: number; unit: string }>;
  outOfStockReport: Array<{ id: number; name: string; unit: string }>;
  expiringReport: Array<{ id: number; name: string; expiryDate: string | null; stockQuantity: number; unit: string }>;
  customerUdhaarReport: Array<{
    id: number;
    fullName: string;
    mobile: string;
    openingBalance: number;
    totalCredit: number;
    totalPaid: number;
    outstandingBalance: number;
  }>;
  customerPaymentHistory: Array<{
    id: number;
    customerName: string;
    customerMobile: string;
    amount: number;
    paymentMode: string;
    date: string;
  }>;
  supplierPurchasesReport: Array<{
    id: number;
    purchaseNumber: string;
    supplierName: string;
    totalAmount: number;
    amountPaid: number;
    balanceDue: number;
    paymentStatus: string;
    purchaseDate: string;
  }>;
  supplierPaymentsReport: Array<{
    id: number;
    supplierName: string;
    purchaseNumber: string;
    amount: number;
    paymentMethod: string;
    reference: string;
    paymentDate: string;
  }>;
  refundsReport?: Array<{
    id: number;
    saleId: number;
    invoiceNumber: string;
    amount: number;
    paymentMethod: 'cash' | 'upi';
    reference: string;
    reason: string;
    refundDate: string;
  }>;
  expensesReport: Array<{
    id: number;
    category: string;
    amount: number;
    paymentMode: string;
    description: string;
    expenseDate: string;
  }>;
}

export interface CashClosingResponse {
  closingDate: string;
  summary: {
    cashSales: number;
    udhaarCashCollected: number;
    cashRefunds: number;
    upiRefunds: number;
    cashExpenses: number;
    cashSupplierPayments: number;
    expectedCash: number;
    expectedUpi: number;
  };
  existingClosing: DailyCashClosing | null;
  history: DailyCashClosing[];
}

export function FinancialSummaryPanel({ data }: { data: ReportPayload }) {
  return (
    <>
      {/* Cashflow Separation Banner */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-emerald-200 rounded-xl p-5">
          <div className="text-xs font-medium text-emerald-800">
            Net Cash & UPI Collected (Less Refunds)
          </div>
          <div className="text-2xl font-bold font-mono-num text-emerald-700 mt-2">
            {formatINR(data.financial.totalActualPaymentsReceived)}
          </div>
          <div className="text-xs text-slate-500 mt-2 space-y-1 font-mono-num">
            <div>Net Cash Collected: {formatINR(data.financial.totalCashReceived)}</div>
            <div>Net UPI Collected: {formatINR(data.financial.totalUpiReceived)}</div>
            <div>
              (Includes Udhaar Collected: {formatINR(data.financial.totalCustomerPaymentsReceived)})
            </div>
          </div>
        </div>

        <div className="bg-white border border-amber-200 rounded-xl p-5">
          <div className="text-xs font-medium text-amber-800">
            Credit Given (Not Counted as Cash)
          </div>
          <div className="text-2xl font-bold font-mono-num text-amber-700 mt-2">
            {formatINR(data.financial.creditSales)}
          </div>
          <div className="text-xs text-slate-500 mt-2 space-y-1 font-mono-num">
            <div>
              Total Shop Udhaar Pending: {formatINR(data.financial.outstandingCustomerUdhaar)}
            </div>
            <div>Total Gross Billed Sales: {formatINR(data.financial.totalGrossSales)}</div>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs font-medium text-slate-500">
            Operational Profit Estimate (Non-Definitive)
          </div>
          <div
            className={`text-2xl font-bold font-mono-num mt-2 ${
              data.financial.netProfitEstimate >= 0 ? 'text-blue-900' : 'text-rose-700'
            }`}
          >
            {formatINR(data.financial.netProfitEstimate)}
          </div>
          <div className="text-xs text-slate-500 mt-2 space-y-1 font-mono-num">
            <div>Est. Gross Profit (Unadjusted COGS): {formatINR(data.financial.estimatedGrossProfit)}</div>
            <div>Total Expenses: -{formatINR(data.financial.totalExpenses)}</div>
          </div>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <h2 className="text-base font-semibold text-slate-900">
          Financial Statement ({data.range.from} to {data.range.to})
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-sm">
          <div className="divide-y divide-slate-100">
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Cash Sales (by Sale Date)</span>
              <span className="font-mono-num font-medium">{formatINR(data.financial.cashSales)}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">UPI Sales (by Sale Date)</span>
              <span className="font-mono-num font-medium">{formatINR(data.financial.upiSales)}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Credit (Udhaar) Sales Given (by Sale Date)</span>
              <span className="font-mono-num font-medium text-amber-700">
                {formatINR(data.financial.creditSales)}
              </span>
            </div>
            <div className="py-2 flex justify-between font-semibold">
              <span>Total Gross Billed Sales</span>
              <span className="font-mono-num">{formatINR(data.financial.totalGrossSales)}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Cash Refunds Processed (by Refund Date)</span>
              <span className="font-mono-num text-rose-700">
                -{formatINR(data.financial.cashRefunds)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">UPI Refunds Processed (by Refund Date)</span>
              <span className="font-mono-num text-rose-700">
                -{formatINR(data.financial.upiRefunds)}
              </span>
            </div>
            <div className="py-2 flex justify-between font-semibold text-slate-900">
              <span>Net Sales (Gross Sales − Refunds Processed)</span>
              <span className={`font-mono-num ${data.financial.netSales < 0 ? 'text-rose-700' : ''}`}>
                {formatINR(data.financial.netSales)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Udhaar Payments Received (Cash)</span>
              <span className="font-mono-num text-emerald-700">
                {formatINR(data.financial.udhaarPaymentsCash)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Udhaar Payments Received (UPI)</span>
              <span className="font-mono-num text-emerald-700">
                {formatINR(data.financial.udhaarPaymentsUpi)}
              </span>
            </div>
          </div>

          <div className="divide-y divide-slate-100">
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Cost of Goods Sold (Sold Items, Unadjusted)</span>
              <span className="font-mono-num">{formatINR(data.financial.costOfGoodsSold)}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Estimated Gross Profit (Non-Definitive)</span>
              <span className="font-mono-num font-medium">
                {formatINR(data.financial.estimatedGrossProfit)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Inventory Purchases (Period)</span>
              <span className="font-mono-num">{formatINR(data.financial.inventoryPurchasesTotal)}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Supplier Payments Made (Period)</span>
              <span className="font-mono-num">{formatINR(data.financial.supplierPaymentsMade)}</span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Total Shop Expenses</span>
              <span className="font-mono-num text-rose-700">
                {formatINR(data.financial.totalExpenses)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Outstanding Supplier Payables (All Time)</span>
              <span className="font-mono-num text-rose-700">
                {formatINR(data.financial.outstandingSupplierPayments)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">Outstanding Customer Udhaar (All Time)</span>
              <span className="font-mono-num text-amber-700">
                {formatINR(data.financial.outstandingCustomerUdhaar)}
              </span>
            </div>
            <div className="py-2 flex justify-between font-bold text-slate-900">
              <span>Estimated Net Profit (Operational Estimate)</span>
              <span className="font-mono-num">{formatINR(data.financial.netProfitEstimate)}</span>
            </div>
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600 space-y-1">
          <p>
            <span className="font-semibold text-slate-700">Event-date attribution:</span> Sales are counted on their sale date and refunds on the date the refund was processed. If refunds processed in this period exceed period sales (e.g. returns for prior-month bills), Net Sales can be negative.
          </p>
          <p>
            <span className="font-semibold text-slate-700">Estimated Gross Profit caveat:</span> Period refunds are deducted from revenue while Cost of Goods Sold (COGS) reflects sold items without COGS reversal for restocked or damaged returns, because return write-off/disposition quantities are not tracked separately for COGS adjustment.
          </p>
        </div>
      </div>
    </>
  );
}

export function DailyCashClosingPanel({
  closingDate,
  onChangeClosingDate,
  closingData,
  countedCash,
  onChangeCountedCash,
  closingNotes,
  onChangeClosingNotes,
  savingClosing,
  closingMsg,
  onSaveClosing,
  userRole,
}: {
  closingDate: string;
  onChangeClosingDate: (val: string) => void;
  closingData: CashClosingResponse;
  countedCash: string;
  onChangeCountedCash: (val: string) => void;
  closingNotes: string;
  onChangeClosingNotes: (val: string) => void;
  savingClosing: boolean;
  closingMsg: string;
  onSaveClosing: (e: FormEvent) => void;
  userRole?: string;
}) {
  const lockedForNonAdmin = Boolean(closingData.existingClosing) && userRole === 'staff';
  return (
    <div className="space-y-6">
      {closingMsg && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {closingMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-slate-900">
              <Wallet className="h-4 w-4 text-blue-800" />
              <span>Daily Cash Reconciliation (Net Cash Movement)</span>
            </div>
            <input
              type="date"
              value={closingDate}
              onChange={(e) => onChangeClosingDate(e.target.value)}
              className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
            />
          </div>

          <div className="divide-y divide-slate-100 text-sm">
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">+ Cash Sales</span>
              <span className="font-mono-num text-emerald-700">
                {formatINR(closingData.summary.cashSales)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">+ Udhaar Cash Collected</span>
              <span className="font-mono-num text-emerald-700">
                {formatINR(closingData.summary.udhaarCashCollected)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">- Cash Refunds Processed</span>
              <span className="font-mono-num text-rose-700">
                -{formatINR(closingData.summary.cashRefunds)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">- Cash Expenses</span>
              <span className="font-mono-num text-rose-700">
                -{formatINR(closingData.summary.cashExpenses)}
              </span>
            </div>
            <div className="py-2 flex justify-between">
              <span className="text-slate-600">- Cash Supplier Payments</span>
              <span className="font-mono-num text-rose-700">
                -{formatINR(closingData.summary.cashSupplierPayments)}
              </span>
            </div>
            <div className="py-2.5 flex justify-between font-bold text-slate-900">
              <span>Expected Daily Net Cash Movement</span>
              <span className="font-mono-num">
                {formatINR(closingData.summary.expectedCash)}
              </span>
            </div>
            <div className="py-2 flex justify-between text-xs text-slate-500">
              <span>
                Expected Daily Net UPI Movement
                {closingData.summary.upiRefunds > 0
                  ? ` (-${formatINR(closingData.summary.upiRefunds)} UPI refunds)`
                  : ''}
              </span>
              <span className="font-mono-num font-semibold text-slate-700">
                {formatINR(closingData.summary.expectedUpi)}
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
            Daily reconciliation measures net cash movement for this IST date only and does not include any opening drawer float or carried-forward balance from prior days—so it does not equal total physical cash in the drawer. Cash or UPI refunds processed today reduce today&apos;s net movement and may make it negative.
          </div>

          <form onSubmit={onSaveClosing} className="space-y-3 pt-2 border-t border-slate-100">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Counted Net Cash for Daily Reconciliation (₹) *
              </label>
              <input
                required
                type="number"
                min="0"
                step="0.01"
                value={countedCash}
                onChange={(e) => onChangeCountedCash(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
              />
            </div>
            <div className="flex justify-between text-xs bg-slate-50 rounded-lg px-3 py-2">
              <span className="text-slate-600">Reconciliation Variance (Counted − Expected Net)</span>
              <span
                className={`font-mono-num font-bold ${
                  Math.abs(Number(countedCash || 0) - closingData.summary.expectedCash) < 0.01
                    ? 'text-emerald-700'
                    : Number(countedCash || 0) >= closingData.summary.expectedCash
                      ? 'text-blue-800'
                      : 'text-rose-700'
                }`}
              >
                {formatINR(Number(countedCash || 0) - closingData.summary.expectedCash)}
              </span>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Reconciliation Note (Optional)
              </label>
              <input
                value={closingNotes}
                onChange={(e) => onChangeClosingNotes(e.target.value)}
                placeholder="e.g. Verified daily cash receipts & UPI settlement"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
            {lockedForNonAdmin && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                This date is already closed. Only a Shop Admin can update a closed day&apos;s cash count and variance.
              </div>
            )}
            <button
              type="submit"
              disabled={savingClosing || lockedForNonAdmin}
              className="w-full py-2.5 text-sm font-medium bg-blue-900 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-600 disabled:cursor-not-allowed text-white rounded-lg cursor-pointer"
            >
              {savingClosing
                ? 'Saving...'
                : lockedForNonAdmin
                  ? 'Day Already Closed (Admin Only)'
                  : closingData.existingClosing
                    ? 'Update Cash Reconciliation'
                    : 'Save Daily Cash Reconciliation'}
            </button>
          </form>
        </div>

        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
            Recent Daily Cash Reconciliation History
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="py-2.5 px-3 text-left">Date</th>
                  <th className="py-2.5 px-3 text-right">Expected Net Cash</th>
                  <th className="py-2.5 px-3 text-right">Counted</th>
                  <th className="py-2.5 px-3 text-right">Variance</th>
                  <th className="py-2.5 px-3 text-right">Net UPI</th>
                  <th className="py-2.5 px-3 text-left">Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {closingData.history.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-500">
                      No daily cash reconciliations recorded yet.
                    </td>
                  </tr>
                ) : (
                  closingData.history.map((h) => (
                    <tr key={h.id}>
                      <td className="py-2 px-3 font-mono-num whitespace-nowrap">
                        {h.closingDate}
                      </td>
                      <td className="py-2 px-3 text-right font-mono-num">
                        {formatINR(h.expectedCash)}
                      </td>
                      <td className="py-2 px-3 text-right font-mono-num font-semibold">
                        {formatINR(h.countedCash)}
                      </td>
                      <td
                        className={`py-2 px-3 text-right font-mono-num font-semibold ${
                          Math.abs(h.variance) < 0.01
                            ? 'text-emerald-700'
                            : h.variance > 0
                              ? 'text-blue-800'
                              : 'text-rose-700'
                        }`}
                      >
                        {formatINR(h.variance)}
                      </td>
                      <td className="py-2 px-3 text-right font-mono-num text-slate-600">
                        {formatINR(h.expectedUpi)}
                      </td>
                      <td className="py-2 px-3 text-slate-500 max-w-[180px] truncate">
                        {h.notes || '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ReportsPage({ userRole }: { userRole?: string } = {}) {
  const today = todayDateInput();
  const thirtyDaysAgo = addDaysToIsoDate(today, -29);

  const [from, setFrom] = useState(thirtyDaysAgo);
  const [to, setTo] = useState(today);
  const [tab, setTab] = useState<ReportTab>('financial');
  const [data, setData] = useState<ReportPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Cash closing state
  const [closingDate, setClosingDate] = useState(today);
  const [closingData, setClosingData] = useState<CashClosingResponse | null>(null);
  const [countedCash, setCountedCash] = useState('');
  const [closingNotes, setClosingNotes] = useState('');
  const [savingClosing, setSavingClosing] = useState(false);
  const [closingMsg, setClosingMsg] = useState('');

  async function loadReports() {
    setLoading(true);
    setError('');
    try {
      const res = await authFetch(`/api/reports/overview?from=${from}&to=${to}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load reports');
      setData(json as ReportPayload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load reports');
    } finally {
      setLoading(false);
    }
  }

  async function loadCashClosing(targetDate = closingDate) {
    setError('');
    try {
      const res = await authFetch(`/api/reports/cash-closing?date=${targetDate}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load daily cash closing');
      const payload = json as CashClosingResponse;
      setClosingData(payload);
      if (payload.existingClosing) {
        setCountedCash(String(payload.existingClosing.countedCash));
        setClosingNotes(payload.existingClosing.notes || '');
      } else {
        setCountedCash(String(payload.summary.expectedCash));
        setClosingNotes('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load daily cash closing');
    }
  }

  useEffect(() => {
    void loadReports();
  }, [from, to]);

  useEffect(() => {
    if (tab === 'cash_closing') {
      void loadCashClosing(closingDate);
    }
  }, [tab, closingDate]);

  async function handleSaveClosing(e: FormEvent) {
    e.preventDefault();
    setSavingClosing(true);
    setError('');
    setClosingMsg('');
    try {
      const res = await authFetch('/api/reports/cash-closing', {
        method: 'POST',
        body: JSON.stringify({
          closingDate,
          countedCash: Number(countedCash),
          notes: closingNotes,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to save daily cash closing');
      setClosingMsg(`Cash closing saved for ${closingDate}.`);
      await loadCashClosing(closingDate);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save daily cash closing');
    } finally {
      setSavingClosing(false);
    }
  }

  function handleExportCsv() {
    if (tab === 'cash_closing' && closingData) {
      downloadCsv(
        `coco-cash-closing-${closingDate}.csv`,
        ['Date', 'Cash Sales', 'Udhaar Cash', 'Cash Refunds', 'UPI Refunds', 'Cash Expenses', 'Cash Supplier Pay', 'Expected Cash', 'Counted Cash', 'Variance', 'Expected UPI', 'Notes'],
        closingData.history.map((h) => [
          h.closingDate,
          h.cashSales,
          h.udhaarCashCollected,
          h.cashRefunds ?? 0,
          h.upiRefunds ?? 0,
          h.cashExpenses,
          h.cashSupplierPayments,
          h.expectedCash,
          h.countedCash,
          h.variance,
          h.expectedUpi,
          h.notes,
        ])
      );
      return;
    }
    if (!data) return;
    if (tab === 'financial' || tab === 'sales') {
      downloadCsv(
        `coco-daily-sales-${from}-to-${to}.csv`,
        ['Date', 'Bills', 'Cash Sales (INR)', 'UPI Sales (INR)', 'Credit Udhaar Sales (INR)', 'Total Sales (INR)'],
        data.dailySales.map((d) => [d.date, d.count, d.cash, d.upi, d.credit, d.total])
      );
    } else if (tab === 'products_rank') {
      downloadCsv(
        `coco-best-selling-${from}-to-${to}.csv`,
        ['Product', 'Unit', 'Qty Sold', 'Revenue (INR)', 'Gross Profit (INR)'],
        data.bestSellingProducts.map((p) => [p.name, p.unit, p.qtySold, p.revenue, p.profit])
      );
    } else if (tab === 'stock') {
      downloadCsv(
        `coco-stock-report-${today}.csv`,
        ['Product', 'Category', 'Stock', 'Min Threshold', 'Unit', 'Purchase Price', 'Selling Price', 'Stock Value', 'Expiry'],
        data.stockReport.map((s) => [
          s.name,
          s.category,
          s.stockQuantity,
          s.minStockThreshold,
          s.unit,
          s.purchasePrice,
          s.sellingPrice,
          s.stockValue,
          s.expiryDate ?? '',
        ])
      );
    } else if (tab === 'udhaar') {
      downloadCsv(
        `coco-customer-udhaar-${today}.csv`,
        ['Customer', 'Mobile', 'Opening Balance', 'Total Credit', 'Total Paid', 'Remaining Balance'],
        data.customerUdhaarReport.map((c) => [
          c.fullName,
          c.mobile,
          c.openingBalance,
          c.totalCredit,
          c.totalPaid,
          c.outstandingBalance,
        ])
      );
    } else {
      downloadCsv(
        `coco-expenses-${from}-to-${to}.csv`,
        ['Date', 'Category', 'Mode', 'Amount (INR)', 'Description'],
        data.expensesReport.map((e) => [e.expenseDate, e.category, e.paymentMode, e.amount, e.description])
      );
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 no-print">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">
            Financials & Reports
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Cash & UPI received separated from unpaid credit sales, plus stock, udhaar, and profit reports.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <input
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
          />
          <span className="text-xs text-slate-400">to</span>
          <input
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
          />
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={!data}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg cursor-pointer whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 rounded-lg cursor-pointer whitespace-nowrap"
          >
            <Printer className="h-3.5 w-3.5" />
            <span>Print / PDF</span>
          </button>
        </div>
      </div>

      {/* Report Tabs */}
      <div className="flex flex-wrap gap-1 p-1 bg-slate-200/70 rounded-lg w-fit no-print">
        {(
          [
            ['financial', 'Financial & Profit'],
            ['cash_closing', 'Daily Cash Reconciliation'],
            ['sales', 'Daily & Monthly Sales'],
            ['products_rank', 'Best & Slow Products'],
            ['stock', 'Stock, Low & Expiry'],
            ['udhaar', 'Customer Udhaar & Payments'],
            ['purchases_expenses', 'Purchases, Payments & Expenses'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer whitespace-nowrap ${
              tab === key ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {loading || !data ? (
        <div className="p-8 text-center text-sm text-slate-500 bg-white border border-slate-200 rounded-xl">
          Generating reports...
        </div>
      ) : (
        <div className="space-y-6">
          {tab === 'financial' && <FinancialSummaryPanel data={data} />}

          {tab === 'cash_closing' && closingData && (
            <DailyCashClosingPanel
              closingDate={closingDate}
              onChangeClosingDate={setClosingDate}
              closingData={closingData}
              countedCash={countedCash}
              onChangeCountedCash={setCountedCash}
              closingNotes={closingNotes}
              onChangeClosingNotes={setClosingNotes}
              savingClosing={savingClosing}
              closingMsg={closingMsg}
              onSaveClosing={handleSaveClosing}
              userRole={userRole}
            />
          )}

          {tab === 'sales' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                  Daily Sales Breakdown
                </div>
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3 text-left">Date</th>
                      <th className="py-2.5 px-3 text-right">Cash</th>
                      <th className="py-2.5 px-3 text-right">UPI</th>
                      <th className="py-2.5 px-3 text-right">Credit</th>
                      <th className="py-2.5 px-3 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.dailySales.map((d) => (
                      <tr key={d.date}>
                        <td className="py-2 px-3 font-mono-num">{d.date}</td>
                        <td className="py-2 px-3 text-right font-mono-num">{formatINR(d.cash, 0)}</td>
                        <td className="py-2 px-3 text-right font-mono-num">{formatINR(d.upi, 0)}</td>
                        <td className="py-2 px-3 text-right font-mono-num text-amber-700">
                          {formatINR(d.credit, 0)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num font-semibold">
                          {formatINR(d.total, 0)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200">
                  <div className="font-semibold text-slate-900">Monthly Net Sales & Expenses (IST)</div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    Reflects gross sales minus refunds processed in each IST month (can be negative in refund-only months).
                  </div>
                </div>
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3 text-left">Month</th>
                      <th className="py-2.5 px-3 text-right">Net Cash/UPI</th>
                      <th className="py-2.5 px-3 text-right">Credit</th>
                      <th className="py-2.5 px-3 text-right">Net Sales</th>
                      <th className="py-2.5 px-3 text-right">Expenses</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.monthlySales.map((m) => (
                      <tr key={m.month}>
                        <td className="py-2 px-3 font-mono-num">{m.month}</td>
                        <td className="py-2 px-3 text-right font-mono-num">
                          {formatINR(m.cashUpiReceived, 0)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num text-amber-700">
                          {formatINR(m.creditGiven, 0)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num font-semibold">
                          {formatINR(m.sales, 0)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num text-rose-700">
                          {formatINR(m.expenses, 0)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>
            </div>
          )}

          {tab === 'products_rank' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                  Best-Selling Products
                </div>
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3 text-left">Product</th>
                      <th className="py-2.5 px-3 text-right">Qty Sold</th>
                      <th className="py-2.5 px-3 text-right">Revenue</th>
                      <th className="py-2.5 px-3 text-right">Profit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.bestSellingProducts.map((p) => (
                      <tr key={p.productId}>
                        <td className="py-2 px-3 font-medium text-slate-900">{p.name}</td>
                        <td className="py-2 px-3 text-right font-mono-num">
                          {formatQty(p.qtySold)} {p.unit}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num">{formatINR(p.revenue)}</td>
                        <td className="py-2 px-3 text-right font-mono-num text-emerald-700">
                          {formatINR(p.profit)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                  Slow-Moving Products
                </div>
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3 text-left">Product</th>
                      <th className="py-2.5 px-3 text-right">Stock Left</th>
                      <th className="py-2.5 px-3 text-right">Sold in Period</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.slowMovingProducts.map((p) => (
                      <tr key={p.productId}>
                        <td className="py-2 px-3 font-medium text-slate-900">{p.name}</td>
                        <td className="py-2 px-3 text-right font-mono-num">
                          {formatQty(p.stockQuantity)} {p.unit}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num text-slate-500">
                          {formatQty(p.qtySold)} {p.unit}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>
            </div>
          )}

          {tab === 'stock' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="bg-white border border-slate-200 rounded-xl p-4">
                  <div className="text-xs text-slate-500">Low Stock Items</div>
                  <div className="text-xl font-bold font-mono-num text-amber-700 mt-1">
                    {data.lowStockReport.length}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-xl p-4">
                  <div className="text-xs text-slate-500">Out-of-Stock Items</div>
                  <div className="text-xl font-bold font-mono-num text-rose-700 mt-1">
                    {data.outOfStockReport.length}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-xl p-4">
                  <div className="text-xs text-slate-500">Expiring Within 30 Days</div>
                  <div className="text-xl font-bold font-mono-num text-slate-900 mt-1">
                    {data.expiringReport.length}
                  </div>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                  Current Stock Valuation Report
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="py-2.5 px-3 text-left">Product</th>
                        <th className="py-2.5 px-3 text-left">Category</th>
                        <th className="py-2.5 px-3 text-right">Stock</th>
                        <th className="py-2.5 px-3 text-right">Cost Price</th>
                        <th className="py-2.5 px-3 text-right">Selling Price</th>
                        <th className="py-2.5 px-3 text-right">Stock Value</th>
                        <th className="py-2.5 px-3 text-left">Expiry</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.stockReport.map((s) => (
                        <tr key={s.id}>
                          <td className="py-2 px-3 font-medium text-slate-900">{s.name}</td>
                          <td className="py-2 px-3 text-slate-500">{s.category}</td>
                          <td className="py-2 px-3 text-right font-mono-num">
                            {formatQty(s.stockQuantity)} {s.unit}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num">
                            {formatINR(s.purchasePrice)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num">
                            {formatINR(s.sellingPrice)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num font-semibold">
                            {formatINR(s.stockValue)}
                          </td>
                          <td className="py-2 px-3 text-slate-500">{s.expiryDate || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {tab === 'udhaar' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                  Customer Udhaar Report
                </div>
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3 text-left">Customer</th>
                      <th className="py-2.5 px-3 text-right">Total Credit</th>
                      <th className="py-2.5 px-3 text-right">Paid</th>
                      <th className="py-2.5 px-3 text-right">Remaining</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.customerUdhaarReport.map((c) => (
                      <tr key={c.id}>
                        <td className="py-2 px-3">
                          <div className="font-medium text-slate-900">{c.fullName}</div>
                          <div className="text-slate-400 font-mono-num">{c.mobile}</div>
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num">
                          {formatINR(c.openingBalance + c.totalCredit)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num text-emerald-700">
                          {formatINR(c.totalPaid)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num font-bold text-amber-700">
                          {formatINR(c.outstandingBalance)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                  Customer Payment History
                </div>
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3 text-left">Date</th>
                      <th className="py-2.5 px-3 text-left">Customer</th>
                      <th className="py-2.5 px-3 text-left">Mode</th>
                      <th className="py-2.5 px-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.customerPaymentHistory.map((p) => (
                      <tr key={p.id}>
                        <td className="py-2 px-3 text-slate-500 whitespace-nowrap">
                          {formatDateTime(p.date)}
                        </td>
                        <td className="py-2 px-3 font-medium text-slate-900">{p.customerName}</td>
                        <td className="py-2 px-3 uppercase text-slate-500">{p.paymentMode}</td>
                        <td className="py-2 px-3 text-right font-mono-num font-semibold text-emerald-700">
                          {formatINR(p.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>
            </div>
          )}

          {tab === 'purchases_expenses' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                    Supplier Purchases Report
                  </div>
                  <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="py-2.5 px-3 text-left">PO #</th>
                        <th className="py-2.5 px-3 text-left">Supplier</th>
                        <th className="py-2.5 px-3 text-right">Total</th>
                        <th className="py-2.5 px-3 text-right">Balance</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.supplierPurchasesReport.map((p) => (
                        <tr key={p.id}>
                          <td className="py-2 px-3 font-mono-num">{p.purchaseNumber}</td>
                          <td className="py-2 px-3 font-medium">{p.supplierName}</td>
                          <td className="py-2 px-3 text-right font-mono-num">
                            {formatINR(p.totalAmount)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num text-rose-700">
                            {formatINR(p.balanceDue)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                    Supplier Payments Ledger (by Payment Date)
                  </div>
                  <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="py-2.5 px-3 text-left">Payment Date</th>
                        <th className="py-2.5 px-3 text-left">Supplier · PO</th>
                        <th className="py-2.5 px-3 text-left">Method</th>
                        <th className="py-2.5 px-3 text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(data.supplierPaymentsReport ?? []).length === 0 ? (
                        <tr>
                          <td colSpan={4} className="py-6 text-center text-slate-500">
                            No supplier payments recorded in this period.
                          </td>
                        </tr>
                      ) : (
                        data.supplierPaymentsReport.map((sp) => (
                          <tr key={sp.id}>
                            <td className="py-2 px-3 text-slate-500 whitespace-nowrap">
                              {formatDate(sp.paymentDate)}
                            </td>
                            <td className="py-2 px-3">
                              <div className="font-medium text-slate-900">{sp.supplierName}</div>
                              <div className="text-slate-400 font-mono-num">{sp.purchaseNumber}</div>
                            </td>
                            <td className="py-2 px-3 uppercase text-slate-600">
                              {sp.paymentMethod}
                              {sp.reference ? ` · ${sp.reference}` : ''}
                            </td>
                            <td className="py-2 px-3 text-right font-mono-num font-semibold text-emerald-700">
                              {formatINR(sp.amount)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                  </div>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200 font-semibold text-slate-900">
                  Expenses Report
                </div>
                <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3 text-left">Date</th>
                      <th className="py-2.5 px-3 text-left">Category</th>
                      <th className="py-2.5 px-3 text-left">Mode</th>
                      <th className="py-2.5 px-3 text-left">Description</th>
                      <th className="py-2.5 px-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.expensesReport.map((e) => (
                      <tr key={e.id}>
                        <td className="py-2 px-3 font-mono-num">{formatDate(e.expenseDate)}</td>
                        <td className="py-2 px-3 font-medium">{e.category}</td>
                        <td className="py-2 px-3 uppercase text-slate-500">{e.paymentMode}</td>
                        <td className="py-2 px-3 text-slate-500">{e.description || '—'}</td>
                        <td className="py-2 px-3 text-right font-mono-num text-rose-700">
                          {formatINR(e.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
