import { useEffect, useState, type FormEvent } from 'react';
import { Plus, Trash2, CheckCircle2, IndianRupee } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { Product, Purchase, Supplier } from '../types/shop.ts';
import { formatDate, formatDateTime, formatINR, formatQty, todayDateInput } from '../utils/format.ts';

interface PurchaseDraftLine {
  productId: number;
  quantity: number;
  purchasePrice: number;
}

export async function fetchPurchasesWorkspaceData(
  fetcher: (input: string, init?: RequestInit) => Promise<Response>
): Promise<{ purchases: Purchase[]; suppliers: Supplier[]; products: Product[] }> {
  const [purRes, supRes, prodRes] = await Promise.all([
    fetcher('/api/purchases'),
    fetcher('/api/suppliers'),
    fetcher('/api/products'),
  ]);
  const [pj, sj, prj] = await Promise.all([
    purRes.json().catch(() => ({})),
    supRes.json().catch(() => ({})),
    prodRes.json().catch(() => ({})),
  ]);

  if (!purRes.ok) {
    throw new Error(
      typeof pj?.error === 'string' && pj.error
        ? pj.error
        : `Failed to load stock purchases (${purRes.status})`
    );
  }
  if (!supRes.ok) {
    throw new Error(
      typeof sj?.error === 'string' && sj.error
        ? sj.error
        : `Failed to load suppliers (${supRes.status})`
    );
  }
  if (!prodRes.ok && prodRes.status !== 403) {
    throw new Error(
      typeof prj?.error === 'string' && prj.error
        ? prj.error
        : `Failed to load products (${prodRes.status})`
    );
  }

  return {
    purchases: pj.purchases ?? [],
    suppliers: sj.suppliers ?? [],
    products: prodRes.ok ? (prj.products ?? []) : [],
  };
}

export function PurchasesPage() {
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [showNew, setShowNew] = useState(false);
  const [supplierId, setSupplierId] = useState('');
  const [lines, setLines] = useState<PurchaseDraftLine[]>([]);
  const [paymentStatus, setPaymentStatus] = useState<'paid' | 'partial' | 'unpaid'>('paid');
  const [amountPaid, setAmountPaid] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'upi' | 'bank_transfer' | 'cheque'>('cash');
  const [paymentReference, setPaymentReference] = useState('');
  const [paymentDate, setPaymentDate] = useState(todayDateInput());
  const [purchaseStatus, setPurchaseStatus] = useState<'confirmed' | 'draft'>('confirmed');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const [payTarget, setPayTarget] = useState<Purchase | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<Purchase | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<'cash' | 'upi' | 'bank_transfer' | 'cheque'>('cash');
  const [payReference, setPayReference] = useState('');
  const [payDate, setPayDate] = useState(todayDateInput());

  async function loadData() {
    setLoading(true);
    setError('');
    setLoadFailed(false);
    try {
      const data = await fetchPurchasesWorkspaceData(authFetch);
      setPurchases(data.purchases);
      setSuppliers(data.suppliers);
      setProducts(data.products);
    } catch (err) {
      setPurchases([]);
      setLoadFailed(true);
      setError(err instanceof Error ? err.message : 'Failed to load purchases');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadData();
  }, []);

  function openNewPurchase() {
    setSupplierId(suppliers[0] ? String(suppliers[0].id) : '');
    setLines(
      products[0]
        ? [{ productId: products[0].id, quantity: 10, purchasePrice: products[0].purchasePrice }]
        : []
    );
    setPaymentStatus('paid');
    setAmountPaid('');
    setPaymentMethod('cash');
    setPaymentReference('');
    setPaymentDate(todayDateInput());
    setPurchaseStatus('confirmed');
    setNotes('');
    setShowNew(true);
  }

  const totalBill = lines.reduce((acc, l) => acc + l.quantity * l.purchasePrice, 0);

  async function handleSavePurchase(e: FormEvent) {
    e.preventDefault();
    if (!supplierId || lines.length === 0) {
      setError('Select a supplier and add at least one product.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await authFetch('/api/purchases', {
        method: 'POST',
        body: JSON.stringify({
          supplierId: Number(supplierId),
          items: lines,
          paymentStatus: purchaseStatus === 'draft' ? 'unpaid' : paymentStatus,
          amountPaid:
            purchaseStatus === 'draft'
              ? 0
              : paymentStatus === 'paid'
                ? totalBill
                : paymentStatus === 'unpaid'
                  ? 0
                  : Number(amountPaid || 0),
          paymentMethod,
          paymentReference,
          paymentDate,
          status: purchaseStatus,
          notes,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to record purchase');
      setShowNew(false);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record purchase');
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmPurchase(id: number) {
    setConfirming(true);
    setError('');
    try {
      const res = await authFetch(`/api/purchases/${id}/confirm`, { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to confirm purchase');
      setConfirmTarget(null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to confirm purchase');
    } finally {
      setConfirming(false);
    }
  }

  async function handlePayDue(e: FormEvent) {
    e.preventDefault();
    if (!payTarget) return;
    setSaving(true);
    setError('');
    try {
      const res = await authFetch(`/api/purchases/${payTarget.id}/pay`, {
        method: 'POST',
        body: JSON.stringify({
          amount: Number(payAmount),
          paymentMethod: payMethod,
          reference: payReference,
          paymentDate: payDate,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to record payment');
      setPayTarget(null);
      setPayAmount('');
      setPayReference('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record payment');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Stock Purchases</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Record supplier bills, payment status, and automatically restock inventory.
          </p>
        </div>
        <button
          type="button"
          onClick={openNewPurchase}
          className="inline-flex items-center gap-2 px-4 py-2.5 bg-blue-900 hover:bg-blue-800 text-white text-sm font-medium rounded-lg cursor-pointer whitespace-nowrap self-start"
        >
          <Plus className="h-4 w-4" />
          <span>Record Purchase</span>
        </button>
      </div>

      {error && !loadFailed && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      <PurchasesTablePanel
        loading={loading}
        loadFailed={loadFailed}
        error={error}
        purchases={purchases}
        onRetry={() => void loadData()}
        onConfirmPrompt={(p) => setConfirmTarget(p)}
        onPayPrompt={(p) => {
          setPayTarget(p);
          setPayAmount(String(p.balanceDue));
          setPayMethod('cash');
          setPayReference('');
          setPayDate(todayDateInput());
        }}
      />


      {/* New Purchase Modal */}
      {showNew && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl p-6 shadow-lg my-8">
            <h2 className="text-lg font-bold text-slate-900 mb-4">Record Stock Purchase</h2>
            <form onSubmit={handleSavePurchase} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Supplier *
                  </label>
                  <select
                    required
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="">Select supplier...</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Stock Update Mode
                  </label>
                  <select
                    value={purchaseStatus}
                    onChange={(e) => {
                      const next = e.target.value as 'confirmed' | 'draft';
                      setPurchaseStatus(next);
                      if (next === 'draft') {
                        setPaymentStatus('unpaid');
                        setAmountPaid('');
                      }
                    }}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="confirmed">Confirmed (Increase Stock Now)</option>
                    <option value="draft">Draft (Confirm Later)</option>
                  </select>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-slate-700">Purchased Products</label>
                  <button
                    type="button"
                    onClick={() =>
                      products[0] &&
                      setLines((prev) => [
                        ...prev,
                        {
                          productId: products[0].id,
                          quantity: 10,
                          purchasePrice: products[0].purchasePrice,
                        },
                      ])
                    }
                    className="text-xs font-medium text-blue-800 hover:underline cursor-pointer"
                  >
                    + Add Product Row
                  </button>
                </div>

                {lines.map((line, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                    <select
                      value={line.productId}
                      onChange={(e) => {
                        const pid = Number(e.target.value);
                        const prod = products.find((x) => x.id === pid);
                        setLines((prev) =>
                          prev.map((l, i) =>
                            i === idx
                              ? {
                                  ...l,
                                  productId: pid,
                                  purchasePrice: prod?.purchasePrice ?? l.purchasePrice,
                                }
                              : l
                          )
                        );
                      }}
                      className="col-span-6 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                    >
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.unit})
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min="0.1"
                      step="0.1"
                      value={line.quantity}
                      onChange={(e) =>
                        setLines((prev) =>
                          prev.map((l, i) =>
                            i === idx ? { ...l, quantity: Number(e.target.value) } : l
                          )
                        )
                      }
                      placeholder="Qty"
                      className="col-span-2 px-2 py-1.5 text-xs border border-slate-200 rounded-lg font-mono-num"
                    />
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={line.purchasePrice}
                      onChange={(e) =>
                        setLines((prev) =>
                          prev.map((l, i) =>
                            i === idx ? { ...l, purchasePrice: Number(e.target.value) } : l
                          )
                        )
                      }
                      placeholder="Rate ₹"
                      className="col-span-3 px-2 py-1.5 text-xs border border-slate-200 rounded-lg font-mono-num"
                    />
                    <button
                      type="button"
                      onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                      className="col-span-1 p-1 text-slate-400 hover:text-rose-700 cursor-pointer"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-100">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Payment Status
                  </label>
                  <select
                    value={purchaseStatus === 'draft' ? 'unpaid' : paymentStatus}
                    disabled={purchaseStatus === 'draft'}
                    onChange={(e) =>
                      setPaymentStatus(e.target.value as 'paid' | 'partial' | 'unpaid')
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white disabled:bg-slate-50 disabled:text-slate-500"
                  >
                    <option value="paid">Paid in Full</option>
                    <option value="partial">Partially Paid</option>
                    <option value="unpaid">Unpaid (Credit)</option>
                  </select>
                  {purchaseStatus === 'draft' && (
                    <p className="text-[11px] text-slate-500 mt-1">
                      Draft POs stay unpaid until stock is confirmed.
                    </p>
                  )}
                </div>

                {purchaseStatus !== 'draft' && paymentStatus === 'partial' && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Amount Paid (₹)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={amountPaid}
                      onChange={(e) => setAmountPaid(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                    />
                  </div>
                )}

                {purchaseStatus !== 'draft' && paymentStatus !== 'unpaid' && (
                  <>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Payment Method
                      </label>
                      <select
                        value={paymentMethod}
                        onChange={(e) =>
                          setPaymentMethod(
                            e.target.value as 'cash' | 'upi' | 'bank_transfer' | 'cheque'
                          )
                        }
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                      >
                        <option value="cash">Cash</option>
                        <option value="upi">UPI</option>
                        <option value="bank_transfer">Bank Transfer</option>
                        <option value="cheque">Cheque</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Payment Date
                      </label>
                      <input
                        type="date"
                        value={paymentDate}
                        onChange={(e) => setPaymentDate(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Payment Reference
                      </label>
                      <input
                        value={paymentReference}
                        onChange={(e) => setPaymentReference(e.target.value)}
                        placeholder="UTR / Cheque / Receipt #"
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                      />
                    </div>
                  </>
                )}

                <div className={purchaseStatus === 'draft' || paymentStatus === 'unpaid' ? 'sm:col-span-2' : 'sm:col-span-2'}>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Notes</label>
                  <input
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Supplier bill / challan number"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between pt-3 border-t border-slate-100">
                <div className="text-sm font-semibold text-slate-900">
                  Total Bill:{' '}
                  <span className="font-mono-num text-blue-900">{formatINR(totalBill)}</span>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setShowNew(false)}
                    className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
                  >
                    {saving ? 'Saving...' : 'Save Purchase'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Pay Supplier Due Modal */}
      {payTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-sm p-6 shadow-lg">
            <h2 className="text-lg font-bold text-slate-900">Pay Supplier Balance</h2>
            <p className="text-xs text-slate-500 mt-1">
              {payTarget.purchaseNumber} · {payTarget.supplierName} · Due:{' '}
              {formatINR(payTarget.balanceDue)}
            </p>
            <form onSubmit={handlePayDue} className="space-y-3.5 mt-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Payment Amount (₹) *
                </label>
                <input
                  required
                  type="number"
                  min="0.01"
                  step="0.01"
                  max={payTarget.balanceDue}
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Method</label>
                  <select
                    value={payMethod}
                    onChange={(e) =>
                      setPayMethod(e.target.value as 'cash' | 'upi' | 'bank_transfer' | 'cheque')
                    }
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="cash">Cash</option>
                    <option value="upi">UPI</option>
                    <option value="bank_transfer">Bank Transfer</option>
                    <option value="cheque">Cheque</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Date</label>
                  <input
                    type="date"
                    value={payDate}
                    onChange={(e) => setPayDate(e.target.value)}
                    className="w-full px-2.5 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Reference (Optional)
                </label>
                <input
                  value={payReference}
                  onChange={(e) => setPayReference(e.target.value)}
                  placeholder="UTR / Cheque / Receipt #"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                />
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPayTarget(null)}
                  className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium bg-emerald-700 text-white rounded-lg cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Record Payment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirm Draft Stock Purchase Modal */}
      {confirmTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg space-y-4">
            <div className="space-y-1">
              <h2 className="text-lg font-bold text-slate-900">Confirm Draft Stock Purchase</h2>
              <p className="text-xs text-slate-500">
                PO <span className="font-mono-num font-semibold">{confirmTarget.purchaseNumber}</span> ·{' '}
                {confirmTarget.supplierName} · Total{' '}
                <span className="font-mono-num font-semibold text-slate-900">
                  {formatINR(confirmTarget.totalAmount)}
                </span>
              </p>
            </div>
            <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900 space-y-1">
              <p className="font-medium">
                Confirming this draft PO will immediately add these items into sellable inventory and
                record the supplier liability.
              </p>
              <p className="text-amber-800">
                Items:{' '}
                {confirmTarget.items
                  .map((i) => `${i.productNameSnapshot} (${formatQty(i.quantity)})`)
                  .join(', ')}
              </p>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={confirming}
                onClick={() => setConfirmTarget(null)}
                className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={confirming}
                onClick={() => void handleConfirmPurchase(confirmTarget.id)}
                className="px-4 py-2 text-sm font-medium bg-emerald-700 hover:bg-emerald-600 disabled:opacity-60 text-white rounded-lg cursor-pointer"
              >
                {confirming ? 'Confirming...' : 'Confirm Stock Entry'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function PurchasesTablePanel({
  loading,
  loadFailed,
  error,
  purchases,
  onRetry,
  onConfirmPrompt,
  onPayPrompt,
}: {
  loading: boolean;
  loadFailed: boolean;
  error: string;
  purchases: Purchase[];
  onRetry: () => void;
  onConfirmPrompt: (p: Purchase) => void;
  onPayPrompt: (p: Purchase) => void;
}) {
  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      {loading ? (
        <div className="p-8 text-center text-sm text-slate-500">Loading purchases...</div>
      ) : loadFailed ? (
        <div data-testid="purchases-load-error" className="p-8 text-center space-y-3">
          <p className="text-sm font-semibold text-rose-700">Unable to load stock purchases</p>
          <p className="text-xs text-rose-600">{error || 'Request failed'}</p>
          <button
            type="button"
            onClick={onRetry}
            className="px-4 py-2 text-xs font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer"
          >
            Retry
          </button>
        </div>
      ) : purchases.length === 0 ? (
        <div className="p-10 text-center">
          <p className="text-sm text-slate-600">No stock purchases recorded yet.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
              <tr>
                <th className="py-3 px-4">PO #</th>
                <th className="py-3 px-4">Date</th>
                <th className="py-3 px-4">Supplier</th>
                <th className="py-3 px-4">Items</th>
                <th className="py-3 px-4 text-right">Total Bill</th>
                <th className="py-3 px-4 text-right">Paid</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {purchases.map((p) => (
                <tr key={p.id} className="hover:bg-slate-50">
                  <td className="py-3 px-4 font-mono-num font-medium text-slate-900">
                    {p.purchaseNumber}
                  </td>
                  <td className="py-3 px-4 text-xs text-slate-500 whitespace-nowrap">
                    {formatDateTime(p.purchaseDate)}
                  </td>
                  <td className="py-3 px-4 font-medium text-slate-800">{p.supplierName}</td>
                  <td className="py-3 px-4 text-xs text-slate-600">
                    {p.items
                      .map((i) => `${i.productNameSnapshot} (${formatQty(i.quantity)})`)
                      .join(', ')}
                  </td>
                  <td className="py-3 px-4 text-right font-mono-num font-semibold text-slate-900">
                    {formatINR(p.totalAmount)}
                  </td>
                  <td className="py-3 px-4 text-right font-mono-num text-emerald-700">
                    <div>{formatINR(p.amountPaid)}</div>
                    {p.payments && p.payments.length > 0 && (
                      <div className="text-[11px] text-slate-400">
                        {p.payments
                          .slice(0, 2)
                          .map((pay) => `${pay.paymentMethod.toUpperCase()} ${formatDate(pay.paymentDate)}`)
                          .join(', ')}
                      </div>
                    )}
                  </td>
                  <td className="py-3 px-4 text-xs">
                    <span
                      className={`font-semibold capitalize ${
                        p.paymentStatus === 'paid'
                          ? 'text-emerald-700'
                          : p.paymentStatus === 'partial'
                            ? 'text-amber-700'
                            : 'text-rose-700'
                      }`}
                    >
                      {p.paymentStatus}
                    </span>
                    <span className="text-slate-400"> · {p.status}</span>
                  </td>
                  <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                    {p.status === 'draft' && (
                      <button
                        type="button"
                        onClick={() => onConfirmPrompt(p)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-emerald-700 text-white rounded cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Confirm Stock</span>
                      </button>
                    )}
                    {p.status === 'confirmed' && p.balanceDue > 0.01 && (
                      <button
                        type="button"
                        onClick={() => onPayPrompt(p)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium border border-slate-200 rounded hover:bg-slate-100 cursor-pointer"
                      >
                        <IndianRupee className="h-3.5 w-3.5" />
                        <span>Pay Due</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

