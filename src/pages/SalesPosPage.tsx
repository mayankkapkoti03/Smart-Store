import { useEffect, useRef, useState } from 'react';
import {
  Search,
  Plus,
  Minus,
  Trash2,
  Printer,
  RotateCcw,
  ShoppingBag,
  Camera,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { Customer, Product, Sale, ShopSettings, ShopUser } from '../types/shop.ts';
import { formatDateTime, formatINR, formatQty, todayDateInput } from '../utils/format.ts';
import { parseApiError, readResponseJsonSafe } from '../utils/http.ts';
import { BarcodeScannerModal } from '../components/BarcodeScannerModal.tsx';

function generateCheckoutUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

interface CartLine {
  product: Product;
  quantity: number;
  unitPrice: number;
  overrideReason: string;
}

export function SalesPosPage({
  shopSettings,
  currentUser,
}: {
  shopSettings: ShopSettings | null;
  currentUser: ShopUser;
}) {
  const canOverridePrice =
    currentUser.role === 'admin' || currentUser.permissions?.canOverridePrice === true;
  const canViewSales =
    currentUser.role === 'admin' || currentUser.permissions?.canViewSales === true;
  const canViewCustomers =
    currentUser.role === 'admin' ||
    currentUser.permissions?.canViewCustomers === true ||
    currentUser.permissions?.canManageCustomers === true;

  const [tab, setTab] = useState<'pos' | 'history'>('pos');
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [search, setSearch] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);

  const [cart, setCart] = useState<CartLine[]>([]);
  const [discount, setDiscount] = useState('0');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'upi' | 'credit' | 'split'>('cash');
  const [upiReference, setUpiReference] = useState('');
  const [splitCash, setSplitCash] = useState('');
  const [splitUpi, setSplitUpi] = useState('');
  const [splitCredit, setSplitCredit] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const checkoutIdempotencyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const [error, setError] = useState('');
  const [receiptSale, setReceiptSale] = useState<Sale | null>(null);
  const [cancelTarget, setCancelTarget] = useState<Sale | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [refundTarget, setRefundTarget] = useState<Sale | null>(null);
  const [refundAmount, setRefundAmount] = useState('');
  const [refundMethod, setRefundMethod] = useState<'cash' | 'upi'>('cash');
  const [refundDate, setRefundDate] = useState(todayDateInput());
  const [refundReference, setRefundReference] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [refundIdempotencyKey, setRefundIdempotencyKey] = useState('');
  const [refundItemsState, setRefundItemsState] = useState<
    Record<number, { quantity: string; restockAccepted: boolean }>
  >({});

  async function loadPosData() {
    setError('');
    try {
      const [pRes, cRes, sRes] = await Promise.all([
        authFetch('/api/products'),
        canViewCustomers ? authFetch('/api/customers') : Promise.resolve(null),
        canViewSales ? authFetch('/api/sales') : Promise.resolve(null),
      ]);
      const loadErrors: string[] = [];

      if (!pRes.ok) {
        loadErrors.push(await parseApiError(pRes, 'Failed to load products'));
      } else {
        try {
          const pj = await readResponseJsonSafe<{ products?: Product[] }>(
            pRes,
            'Failed to load products'
          );
          setProducts(pj.products ?? []);
        } catch (err) {
          loadErrors.push(err instanceof Error ? err.message : 'Failed to load products');
        }
      }

      if (cRes) {
        if (!cRes.ok) {
          loadErrors.push(await parseApiError(cRes, 'Failed to load customers'));
        } else {
          try {
            const cj = await readResponseJsonSafe<{ customers?: Customer[] }>(
              cRes,
              'Failed to load customers'
            );
            setCustomers(cj.customers ?? []);
          } catch (err) {
            loadErrors.push(err instanceof Error ? err.message : 'Failed to load customers');
          }
        }
      }

      if (sRes) {
        if (!sRes.ok) {
          loadErrors.push(await parseApiError(sRes, 'Failed to load recent sales'));
        } else {
          try {
            const sj = await readResponseJsonSafe<{ sales?: Sale[] }>(
              sRes,
              'Failed to load recent sales'
            );
            setSales(sj.sales ?? []);
          } catch (err) {
            loadErrors.push(err instanceof Error ? err.message : 'Failed to load recent sales');
          }
        }
      }

      if (loadErrors.length > 0) {
        setError(loadErrors.join(' · '));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load POS data');
    }
  }

  useEffect(() => {
    void loadPosData();
  }, [canViewCustomers, canViewSales]);

  function addToCart(product: Product) {
    if (product.stockQuantity <= 0) {
      setError(`${product.name} is currently out of stock.`);
      return;
    }
    setError('');
    setCart((prev) => {
      const existing = prev.find((l) => l.product.id === product.id);
      if (existing) {
        if (existing.quantity + 1 > product.stockQuantity) {
          setError(`Only ${product.stockQuantity} ${product.unit} available in stock.`);
          return prev;
        }
        return prev.map((l) =>
          l.product.id === product.id ? { ...l, quantity: l.quantity + 1 } : l
        );
      }
      return [
        ...prev,
        { product, quantity: 1, unitPrice: product.sellingPrice, overrideReason: '' },
      ];
    });
  }

  function handleBarcodeDetected(code: string) {
    setScannerOpen(false);
    const cleaned = code.trim().toLowerCase();
    const match = products.find((p) => p.skuBarcode.trim().toLowerCase() === cleaned);
    if (match) {
      addToCart(match);
    } else {
      setSearch(code.trim());
      setError(`No product found matching barcode "${code.trim()}".`);
    }
  }

  function updateQty(productId: number, newQty: number) {
    if (newQty <= 0) {
      setCart((prev) => prev.filter((l) => l.product.id !== productId));
      return;
    }
    setCart((prev) =>
      prev.map((l) => {
        if (l.product.id !== productId) return l;
        if (newQty > l.product.stockQuantity) {
          setError(`Only ${l.product.stockQuantity} ${l.product.unit} available.`);
          return l;
        }
        setError('');
        return { ...l, quantity: newQty };
      })
    );
  }

  function updateLinePrice(productId: number, newPrice: number) {
    if (!canOverridePrice || Number.isNaN(newPrice) || newPrice < 0) return;
    setCart((prev) =>
      prev.map((l) => (l.product.id === productId ? { ...l, unitPrice: newPrice } : l))
    );
  }

  function updateLineReason(productId: number, reason: string) {
    setCart((prev) =>
      prev.map((l) => (l.product.id === productId ? { ...l, overrideReason: reason } : l))
    );
  }

  const subtotal = Math.round(cart.reduce((acc, l) => acc + l.quantity * l.unitPrice, 0) * 100) / 100;
  const discountVal = Math.max(0, Number(discount || 0));
  const finalAmount = Math.max(0, Math.round((subtotal - discountVal) * 100) / 100);

  const cashVal = Math.max(0, Number(splitCash || 0));
  const upiVal = Math.max(0, Number(splitUpi || 0));
  const creditVal = Math.max(0, Number(splitCredit || 0));
  const splitAllocated = Math.round((cashVal + upiVal + creditVal) * 100) / 100;
  const splitRemaining = Math.round((finalAmount - splitAllocated) * 100) / 100;

  const requiresCustomer =
    paymentMethod === 'credit' || (paymentMethod === 'split' && creditVal > 0);

  async function handleCheckout() {
    if (submittingRef.current) return;

    if (cart.length === 0) {
      setError('Add products to the billing cart first.');
      return;
    }
    if (discountVal > subtotal) {
      setError('Discount amount cannot exceed subtotal.');
      return;
    }

    for (const line of cart) {
      const overridden = Math.abs(line.unitPrice - line.product.sellingPrice) > 0.001;
      if (overridden && !line.overrideReason.trim()) {
        setError(`Enter a price override reason for "${line.product.name}".`);
        return;
      }
    }

    if (requiresCustomer && !selectedCustomerId) {
      setError('Please select a customer whenever any portion is on Credit (Udhaar).');
      return;
    }

    let paymentsPayload: Array<{ paymentMethod: 'cash' | 'upi' | 'credit'; amount: number; reference?: string }> = [];
    if (paymentMethod === 'split') {
      if (Math.abs(splitRemaining) > 0.01) {
        setError(
          `Split payment allocations (₹${splitAllocated.toFixed(2)}) must equal final bill amount (₹${finalAmount.toFixed(2)}).`
        );
        return;
      }
      if (cashVal > 0) paymentsPayload.push({ paymentMethod: 'cash', amount: cashVal });
      if (upiVal > 0) {
        paymentsPayload.push({
          paymentMethod: 'upi',
          amount: upiVal,
          reference: upiReference.trim() || undefined,
        });
      }
      if (creditVal > 0) paymentsPayload.push({ paymentMethod: 'credit', amount: creditVal });
      if (paymentsPayload.length === 0) {
        setError('Enter at least one split payment amount.');
        return;
      }
    } else {
      paymentsPayload = [
        {
          paymentMethod,
          amount: finalAmount,
          reference: paymentMethod === 'upi' ? upiReference.trim() || undefined : undefined,
        },
      ];
    }

    const basePayload = {
      items: cart.map((l) => {
        const overridden = Math.abs(l.unitPrice - l.product.sellingPrice) > 0.001;
        return {
          productId: l.product.id,
          quantity: l.quantity,
          ...(canOverridePrice && overridden
            ? { unitPrice: l.unitPrice, overrideReason: l.overrideReason.trim() }
            : {}),
        };
      }),
      discountAmount: discountVal,
      paymentMethod,
      payments: paymentsPayload,
      customerId: selectedCustomerId ? Number(selectedCustomerId) : null,
      notes: notes.trim(),
    };

    const fingerprint = JSON.stringify(basePayload);
    if (!checkoutIdempotencyRef.current || checkoutIdempotencyRef.current.fingerprint !== fingerprint) {
      checkoutIdempotencyRef.current = {
        fingerprint,
        key: generateCheckoutUuid(),
      };
    }
    const idempotencyKey = checkoutIdempotencyRef.current.key;

    submittingRef.current = true;
    setSubmitting(true);
    setError('');
    try {
      const res = await authFetch('/api/sales', {
        method: 'POST',
        body: JSON.stringify({
          ...basePayload,
          idempotencyKey,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        // Preserve idempotency key on transient/timeout/server errors (408, 429, 5xx) so retry sends the same UUID;
        // clear on permanent client errors (e.g. 400, 409) so corrected checkouts obtain a fresh key.
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          checkoutIdempotencyRef.current = null;
        }
        throw new Error(json.error || 'Failed to complete sale');
      }

      checkoutIdempotencyRef.current = null;

      const mappedItems = Array.isArray(json.items)
        ? json.items.map(
            (
              item: {
                productId: number;
                name?: string;
                productNameSnapshot?: string;
                unit?: string;
                unitSnapshot?: string;
                quantity: number;
                unitPrice: number;
                originalUnitPrice?: number;
                isPriceOverridden?: boolean;
                overrideReason?: string;
                lineTotal: number;
              },
              idx: number
            ) => ({
              id: idx + 1,
              saleId: json.sale.id,
              productId: item.productId,
              productNameSnapshot: item.productNameSnapshot ?? item.name ?? 'Item',
              unitSnapshot: item.unitSnapshot ?? item.unit ?? 'pcs',
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              originalUnitPrice: item.originalUnitPrice,
              isPriceOverridden: item.isPriceOverridden,
              overrideReason: item.overrideReason,
              lineTotal: item.lineTotal,
            })
          )
        : [];
      setReceiptSale({
        ...json.sale,
        items: mappedItems,
        payments: json.payments ?? [],
        refunds: json.refunds ?? [],
      });

      setCart([]);
      setDiscount('0');
      setSplitCash('');
      setSplitUpi('');
      setSplitCredit('');
      setUpiReference('');
      setNotes('');
      setSelectedCustomerId('');
      await loadPosData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout failed');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  function getCollectedCashUpi(sale: Sale): number {
    const payments = sale.payments ?? [];
    if (payments.length > 0) {
      return (
        Math.round(
          payments
            .filter((p) => !p.isReversed && (p.paymentMethod === 'cash' || p.paymentMethod === 'upi'))
            .reduce((acc, p) => acc + p.amount, 0) * 100
        ) / 100
      );
    }
    return sale.paymentMethod === 'cash' || sale.paymentMethod === 'upi' ? sale.totalAmount : 0;
  }

  function getEligibleRefundAmount(sale: Sale): number {
    const collected = getCollectedCashUpi(sale);
    const alreadyRefunded =
      sale.refundedAmount ??
      (sale.refunds ?? []).reduce((acc, r) => acc + r.amount, 0);
    return Math.max(0, Math.round((collected - alreadyRefunded) * 100) / 100);
  }

  function getAlreadyReturnedQty(sale: Sale, saleItemId: number): number {
    let returned = 0;
    for (const r of sale.refunds ?? []) {
      for (const ri of r.items ?? []) {
        if (ri.saleItemId === saleItemId) returned += ri.quantity;
      }
    }
    return Math.round(returned * 1000) / 1000;
  }

  function openRefundModal(sale: Sale) {
    const eligible = getEligibleRefundAmount(sale);
    setRefundTarget(sale);
    setRefundAmount(eligible > 0 ? String(eligible) : '');
    const hadUpi = (sale.payments ?? []).some((p) => !p.isReversed && p.paymentMethod === 'upi');
    setRefundMethod(hadUpi && sale.paymentMethod === 'upi' ? 'upi' : 'cash');
    setRefundDate(todayDateInput());
    setRefundReference('');
    setRefundReason('');
    setRefundIdempotencyKey(`refund-${sale.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const initItems: Record<number, { quantity: string; restockAccepted: boolean }> = {};
    for (const item of sale.items) {
      initItems[item.id] = { quantity: '', restockAccepted: true };
    }
    setRefundItemsState(initItems);
    setError('');
  }

  async function handleVoidSale() {
    if (!cancelTarget) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await authFetch(`/api/sales/${cancelTarget.id}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: cancelReason }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to cancel sale');
      setCancelTarget(null);
      setCancelReason('');
      await loadPosData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to void sale');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRecordRefund() {
    if (!refundTarget) return;
    const amt = Number(refundAmount);
    if (!amt || amt <= 0) {
      setError('Enter a positive refund amount.');
      return;
    }
    if (!refundReason.trim()) {
      setError('Please enter a reason for this refund.');
      return;
    }

    const returnedItems = refundTarget.items
      .map((item) => {
        const st = refundItemsState[item.id];
        const qty = Number(st?.quantity || 0);
        return {
          saleItemId: item.id,
          productId: item.productId,
          quantity: qty,
          restockAccepted: Boolean(st?.restockAccepted),
        };
      })
      .filter((i) => i.quantity > 0);

    setSubmitting(true);
    setError('');
    try {
      const res = await authFetch(`/api/sales/${refundTarget.id}/refund`, {
        method: 'POST',
        body: JSON.stringify({
          amount: amt,
          paymentMethod: refundMethod,
          refundDate,
          reference: refundReference.trim(),
          reason: refundReason.trim(),
          idempotencyKey: refundIdempotencyKey,
          returnedItems,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to record refund');
      setRefundTarget(null);
      setRefundReason('');
      setRefundReference('');
      await loadPosData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record refund');
    } finally {
      setSubmitting(false);
    }
  }

  const filteredProducts = products.filter((p) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      p.skuBarcode.toLowerCase().includes(q) ||
      p.category.toLowerCase().includes(q)
    );
  });

  function formatSalePaymentSummary(sale: Sale): string {
    const active = (sale.payments ?? []).filter((p) => !p.isReversed);
    if (active.length > 1) {
      return active.map((p) => `${p.paymentMethod.toUpperCase()} ${formatINR(p.amount, 0)}`).join(' + ');
    }
    return sale.paymentMethod.toUpperCase();
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 no-print">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Sales & POS Billing</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Fast counter billing with split Cash/UPI/Udhaar payments and atomic stock deduction.
          </p>
        </div>

        {canViewSales && (
          <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg self-start">
            <button
              type="button"
              onClick={() => setTab('pos')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md cursor-pointer whitespace-nowrap ${
                tab === 'pos' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              POS Counter
            </button>
            <button
              type="button"
              onClick={() => setTab('history')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md cursor-pointer whitespace-nowrap ${
                tab === 'history' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              Previous Sales ({sales.length})
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 no-print">
          {error}
        </div>
      )}

      {tab === 'pos' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 no-print">
          {/* Product Picker */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-4 space-y-4">
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search className="h-4 w-4 text-slate-400 absolute left-3 top-3" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && search.trim()) {
                      const exact = products.find(
                        (p) => p.skuBarcode.trim().toLowerCase() === search.trim().toLowerCase()
                      );
                      if (exact) {
                        e.preventDefault();
                        addToCart(exact);
                        setSearch('');
                      }
                    }
                  }}
                  placeholder="Search product by name, category, or barcode..."
                  className="w-full pl-9 pr-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <button
                type="button"
                onClick={() => setScannerOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-lg cursor-pointer whitespace-nowrap shrink-0"
              >
                <Camera className="h-4 w-4" />
                <span>Scan</span>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-[540px] overflow-y-auto pr-1">
              {filteredProducts.map((p) => {
                const out = p.stockQuantity <= 0;
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={out}
                    onClick={() => addToCart(p)}
                    className={`text-left p-3.5 rounded-xl border transition-colors ${
                      out
                        ? 'bg-slate-50 border-slate-200 opacity-60 cursor-not-allowed'
                        : 'bg-white border-slate-200 hover:border-blue-700 hover:bg-blue-50/30 cursor-pointer'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-medium text-sm text-slate-900 line-clamp-2">
                        {p.name}
                      </div>
                      <span className="font-mono-num text-sm font-bold text-blue-900 shrink-0">
                        {formatINR(p.sellingPrice)}
                      </span>
                    </div>
                    <div className="text-xs text-slate-500 mt-1.5 flex items-center justify-between">
                      <span>{p.category}</span>
                      <span
                        className={`font-mono-num font-medium ${
                          out
                            ? 'text-rose-700'
                            : p.stockStatus === 'low'
                              ? 'text-amber-700'
                              : 'text-emerald-700'
                        }`}
                      >
                        {out ? 'Out of stock' : `${formatQty(p.stockQuantity)} ${p.unit}`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Billing Cart */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div className="flex items-center gap-2 font-semibold text-slate-900">
                  <ShoppingBag className="h-4 w-4 text-blue-800" />
                  <span>Current Bill ({cart.length} items)</span>
                </div>
                {cart.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setCart([])}
                    className="text-xs text-rose-700 hover:underline cursor-pointer"
                  >
                    Clear Cart
                  </button>
                )}
              </div>

              {cart.length === 0 ? (
                <p className="text-sm text-slate-500 py-10 text-center">
                  Tap products on the left or scan a barcode to add items to this bill.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
                  {cart.map((line) => {
                    const priceOverridden =
                      Math.abs(line.unitPrice - line.product.sellingPrice) > 0.001;
                    return (
                      <div key={line.product.id} className="py-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-medium text-slate-900 truncate">
                              {line.product.name}
                            </div>
                            <div className="text-xs text-slate-500 font-mono-num flex items-center gap-1.5">
                              {canOverridePrice ? (
                                <>
                                  <span>₹</span>
                                  <input
                                    type="number"
                                    min="0"
                                    step="0.5"
                                    value={line.unitPrice}
                                    onChange={(e) =>
                                      updateLinePrice(line.product.id, Number(e.target.value))
                                    }
                                    className="w-16 px-1.5 py-0.5 text-xs border border-slate-200 rounded font-mono-num"
                                  />
                                  <span>/ {line.product.unit}</span>
                                </>
                              ) : (
                                <span>
                                  {formatINR(line.unitPrice)} / {line.product.unit}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => updateQty(line.product.id, line.quantity - 1)}
                              className="p-1 border border-slate-200 rounded hover:bg-slate-100 cursor-pointer"
                            >
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <input
                              type="number"
                              step="0.5"
                              min="0.1"
                              value={line.quantity}
                              onChange={(e) => updateQty(line.product.id, Number(e.target.value))}
                              className="w-12 text-center text-xs font-mono-num border border-slate-200 rounded py-1"
                            />
                            <button
                              type="button"
                              onClick={() => updateQty(line.product.id, line.quantity + 1)}
                              className="p-1 border border-slate-200 rounded hover:bg-slate-100 cursor-pointer"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                            <span className="w-20 text-right font-mono-num text-sm font-semibold text-slate-900">
                              {formatINR(line.quantity * line.unitPrice)}
                            </span>
                            <button
                              type="button"
                              onClick={() => updateQty(line.product.id, 0)}
                              className="p-1 text-slate-400 hover:text-rose-700 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {priceOverridden && (
                          <input
                            type="text"
                            value={line.overrideReason}
                            onChange={(e) => updateLineReason(line.product.id, e.target.value)}
                            placeholder={`Reason for price change (MRP ₹${line.product.sellingPrice}) *`}
                            className="w-full px-2.5 py-1 text-xs border border-amber-300 bg-amber-50 rounded"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="border-t border-slate-200 pt-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    Discount (₹)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={discount}
                    onChange={(e) => setDiscount(e.target.value)}
                    className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg font-mono-num"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    Customer {requiresCustomer ? '*' : '(Optional)'}
                  </label>
                  <select
                    value={selectedCustomerId}
                    onChange={(e) => setSelectedCustomerId(e.target.value)}
                    disabled={!canViewCustomers}
                    className="w-full px-2.5 py-1.5 text-sm border border-slate-200 rounded-lg bg-white disabled:bg-slate-50"
                  >
                    <option value="">
                      {canViewCustomers ? 'Walk-in Customer' : 'Walk-in Customer (Ledger restricted)'}
                    </option>
                    {customers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.fullName} ({c.mobile})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1.5">
                  Payment Method
                </label>
                <div className="grid grid-cols-4 gap-1.5">
                  {(
                    [
                      ['cash', 'Cash'],
                      ['upi', 'UPI'],
                      ['credit', 'Udhaar'],
                      ['split', 'Split'],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setPaymentMethod(m)}
                      className={`py-2 text-xs font-semibold rounded-lg border cursor-pointer whitespace-nowrap ${
                        paymentMethod === m
                          ? m === 'credit'
                            ? 'bg-amber-600 text-white border-amber-600'
                            : 'bg-blue-900 text-white border-blue-900'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {paymentMethod === 'split' && (
                <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-3 space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-800">Split Payment Allocation</span>
                    <span
                      className={`font-mono-num font-semibold ${
                        Math.abs(splitRemaining) <= 0.01 ? 'text-emerald-700' : 'text-amber-700'
                      }`}
                    >
                      {splitRemaining >= 0
                        ? `Remaining: ${formatINR(splitRemaining)}`
                        : `Over by ${formatINR(Math.abs(splitRemaining))}`}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-medium text-slate-700">Cash (₹)</label>
                        {splitRemaining > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setSplitCash(String(Math.round((cashVal + splitRemaining) * 100) / 100))
                            }
                            className="text-[10px] text-blue-800 hover:underline cursor-pointer"
                          >
                            Fill
                          </button>
                        )}
                      </div>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={splitCash}
                        onChange={(e) => setSplitCash(e.target.value)}
                        placeholder="0"
                        className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded bg-white font-mono-num"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-medium text-slate-700">UPI (₹)</label>
                        {splitRemaining > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setSplitUpi(String(Math.round((upiVal + splitRemaining) * 100) / 100))
                            }
                            className="text-[10px] text-blue-800 hover:underline cursor-pointer"
                          >
                            Fill
                          </button>
                        )}
                      </div>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={splitUpi}
                        onChange={(e) => setSplitUpi(e.target.value)}
                        placeholder="0"
                        className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded bg-white font-mono-num"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-medium text-slate-700">Udhaar (₹)</label>
                        {splitRemaining > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setSplitCredit(
                                String(Math.round((creditVal + splitRemaining) * 100) / 100)
                              )
                            }
                            className="text-[10px] text-blue-800 hover:underline cursor-pointer"
                          >
                            Fill
                          </button>
                        )}
                      </div>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={splitCredit}
                        onChange={(e) => setSplitCredit(e.target.value)}
                        placeholder="0"
                        className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded bg-white font-mono-num"
                      />
                    </div>
                  </div>
                </div>
              )}

              {(paymentMethod === 'upi' || (paymentMethod === 'split' && upiVal > 0)) && (
                <input
                  type="text"
                  value={upiReference}
                  onChange={(e) => setUpiReference(e.target.value)}
                  placeholder="Optional UPI Transaction Ref / UTR..."
                  className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-lg font-mono-num"
                />
              )}

              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional bill note..."
                className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
              />

              <div className="bg-slate-50 rounded-lg p-3 space-y-1 text-sm">
                <div className="flex justify-between text-slate-600">
                  <span>Subtotal</span>
                  <span className="font-mono-num">{formatINR(subtotal)}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Discount</span>
                  <span className="font-mono-num">-{formatINR(discountVal)}</span>
                </div>
                <div className="flex justify-between text-base font-bold text-slate-900 pt-1 border-t border-slate-200">
                  <span>Final Amount</span>
                  <span className="font-mono-num">{formatINR(finalAmount)}</span>
                </div>
              </div>

              <button
                type="button"
                disabled={submitting || cart.length === 0}
                onClick={() => void handleCheckout()}
                className="w-full py-3 bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-white text-sm font-semibold rounded-lg cursor-pointer transition-colors"
              >
                {submitting
                  ? 'Completing Sale...'
                  : paymentMethod === 'credit'
                    ? `Save Credit Bill · ${formatINR(finalAmount)}`
                    : paymentMethod === 'split'
                      ? `Complete Split Sale · ${formatINR(finalAmount)}`
                      : `Complete Sale · ${formatINR(finalAmount)}`}
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* Previous Sales Table */
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden no-print">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                <tr>
                  <th className="py-3 px-4">Invoice</th>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Payment</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Amount</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sales.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      No sales recorded yet.
                    </td>
                  </tr>
                ) : (
                  sales.map((s) => {
                    const eligibleRefund = getEligibleRefundAmount(s);
                    const hasRefunds = (s.refunds?.length ?? 0) > 0;
                    const canVoid = s.status === 'completed' && !hasRefunds;
                    const canRefund =
                      (s.status === 'completed' || s.status === 'partially_refunded') &&
                      eligibleRefund > 0.01;
                    return (
                      <tr key={s.id} className="hover:bg-slate-50">
                        <td className="py-3 px-4 font-mono-num font-medium text-slate-900">
                          {s.invoiceNumber}
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-500 whitespace-nowrap">
                          {formatDateTime(s.saleDate)}
                        </td>
                        <td className="py-3 px-4 text-slate-700">{s.customerName}</td>
                        <td className="py-3 px-4 text-xs font-medium text-slate-600 font-mono-num">
                          {formatSalePaymentSummary(s)}
                        </td>
                        <td className="py-3 px-4 text-xs font-semibold">
                          <span
                            className={
                              s.status === 'completed'
                                ? 'text-emerald-700'
                                : s.status === 'partially_refunded' || s.status === 'refunded'
                                  ? 'text-amber-700'
                                  : 'text-rose-700'
                            }
                          >
                            {s.status.replace('_', ' ').toUpperCase()}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right font-mono-num">
                          <div className="font-semibold text-slate-900">{formatINR(s.totalAmount)}</div>
                          {(s.refundedAmount ?? 0) > 0 && (
                            <div className="text-[11px] text-amber-700">
                              Refunded: -{formatINR(s.refundedAmount ?? 0)}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                          <button
                            type="button"
                            onClick={() => setReceiptSale(s)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-slate-200 rounded hover:bg-slate-100 cursor-pointer"
                          >
                            <Printer className="h-3.5 w-3.5" />
                            <span>Receipt</span>
                          </button>
                          {canRefund && (
                            <button
                              type="button"
                              onClick={() => openRefundModal(s)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-amber-300 text-amber-800 rounded hover:bg-amber-50 cursor-pointer"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              <span>Refund</span>
                            </button>
                          )}
                          {canVoid && (
                            <button
                              type="button"
                              onClick={() => {
                                setCancelTarget(s);
                                setCancelReason('');
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-rose-200 text-rose-700 rounded hover:bg-rose-50 cursor-pointer"
                            >
                              <span>Void</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Printable Receipt Modal */}
      {receiptSale && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg">
            <div className="text-center border-b border-dashed border-slate-300 pb-3">
              <h2 className="text-lg font-bold text-slate-900">
                {shopSettings?.shopName || 'Coco Smart Store'}
              </h2>
              {shopSettings?.address && (
                <p className="text-xs text-slate-500">{shopSettings.address}</p>
              )}
              {shopSettings?.phone && (
                <p className="text-xs text-slate-500 font-mono-num">Ph: {shopSettings.phone}</p>
              )}
              <div className="mt-2 text-xs text-slate-600 font-mono-num">
                {receiptSale.invoiceNumber} · {formatDateTime(receiptSale.saleDate)}
              </div>
              <div className="text-xs text-slate-600 mt-0.5">
                Customer: {receiptSale.customerName}
              </div>
            </div>

            <div className="py-3 border-b border-dashed border-slate-300 text-xs space-y-1.5">
              {receiptSale.items.map((item) => (
                <div key={item.id} className="flex justify-between gap-2">
                  <div>
                    <div className="font-medium text-slate-900">{item.productNameSnapshot}</div>
                    <div className="text-slate-500 font-mono-num">
                      {formatQty(item.quantity)} {item.unitSnapshot} × {formatINR(item.unitPrice)}
                    </div>
                  </div>
                  <div className="font-mono-num font-semibold text-slate-900">
                    {formatINR(item.lineTotal)}
                  </div>
                </div>
              ))}
            </div>

            <div className="py-3 space-y-1 text-sm">
              <div className="flex justify-between text-slate-600">
                <span>Subtotal</span>
                <span className="font-mono-num">{formatINR(receiptSale.subtotal)}</span>
              </div>
              {receiptSale.discountAmount > 0 && (
                <div className="flex justify-between text-slate-600">
                  <span>Discount</span>
                  <span className="font-mono-num">-{formatINR(receiptSale.discountAmount)}</span>
                </div>
              )}
              <div className="flex justify-between font-bold text-base text-slate-900 pt-1">
                <span>Total ({receiptSale.paymentMethod.toUpperCase()})</span>
                <span className="font-mono-num">{formatINR(receiptSale.totalAmount)}</span>
              </div>
              {receiptSale.payments && receiptSale.payments.length > 0 && (
                <div className="pt-2 border-t border-dashed border-slate-200 space-y-0.5 text-xs text-slate-600">
                  {receiptSale.payments.map((p) => (
                    <div key={p.id} className="flex justify-between font-mono-num">
                      <span>
                        {p.paymentMethod === 'credit'
                          ? 'Udhaar / Credit'
                          : p.paymentMethod.toUpperCase()}
                        {p.reference ? ` (${p.reference})` : ''}
                        {p.isReversed ? ' [Reversed]' : ''}
                      </span>
                      <span>{formatINR(p.amount)}</span>
                    </div>
                  ))}
                </div>
              )}
              {receiptSale.refunds && receiptSale.refunds.length > 0 && (
                <div className="pt-2 border-t border-dashed border-amber-200 space-y-0.5 text-xs text-amber-800">
                  <div className="font-semibold">Refunds Issued</div>
                  {receiptSale.refunds.map((r) => (
                    <div key={r.id} className="flex justify-between font-mono-num">
                      <span>
                        {r.paymentMethod.toUpperCase()}
                        {r.reference ? ` (${r.reference})` : ''} · {r.reason}
                      </span>
                      <span>-{formatINR(r.amount)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <p className="text-center text-xs text-slate-500 pt-2">
              Dhanyavaad! Visit Coco Smart Store again.
            </p>

            <div className="flex justify-end gap-2 mt-5 pt-3 border-t border-slate-100 no-print">
              <button
                type="button"
                onClick={() => setReceiptSale(null)}
                className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
              >
                <Printer className="h-4 w-4" />
                <span>Print Receipt</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Operation A: Sale Cancellation / Void Confirmation Modal */}
      {cancelTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 no-print">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg space-y-4">
            <h2 className="text-lg font-bold text-slate-900">
              Void / Cancel Bill {cancelTarget.invoiceNumber}
            </h2>
            <p className="text-sm text-slate-600">
              Voiding completely reverses this bill: all sold quantities are restored to inventory, payment allocations are marked reversed
              {(cancelTarget.paymentMethod === 'credit' ||
                (cancelTarget.payments ?? []).some((p) => p.paymentMethod === 'credit' && !p.isReversed))
                ? ', and the udhaar credit entry is reversed on the customer ledger.'
                : '.'}
            </p>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Reason for voiding bill
              </label>
              <input
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="e.g. Wrong bill entry, voided immediately"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCancelTarget(null)}
                className="px-3.5 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
              >
                Keep Bill
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleVoidSale()}
                className="px-3.5 py-2 text-sm font-medium bg-rose-700 hover:bg-rose-600 text-white rounded-lg cursor-pointer"
              >
                {submitting ? 'Voiding...' : 'Void & Reverse Bill'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Operation B: Actual Cash / UPI Refund Modal */}
      {refundTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 no-print">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-lg p-6 shadow-lg space-y-4 max-h-[90vh] overflow-y-auto">
            <div>
              <h2 className="text-lg font-bold text-slate-900">
                Record Refund · {refundTarget.invoiceNumber}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5 font-mono-num">
                Collected Cash/UPI: {formatINR(getCollectedCashUpi(refundTarget))} · Already Refunded:{' '}
                {formatINR(refundTarget.refundedAmount ?? 0)} · Eligible:{' '}
                <strong className="text-amber-800">{formatINR(getEligibleRefundAmount(refundTarget))}</strong>
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Refund Amount (₹) *
                </label>
                <input
                  type="number"
                  min="0.01"
                  max={getEligibleRefundAmount(refundTarget)}
                  step="0.01"
                  value={refundAmount}
                  onChange={(e) => setRefundAmount(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Refund Method *
                </label>
                <select
                  value={refundMethod}
                  onChange={(e) => setRefundMethod(e.target.value as 'cash' | 'upi')}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="cash">Cash Payout</option>
                  <option value="upi">UPI Refund</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Refund Date *
                </label>
                <input
                  type="date"
                  value={refundDate}
                  onChange={(e) => setRefundDate(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Reference / UTR (Optional)
                </label>
                <input
                  value={refundReference}
                  onChange={(e) => setRefundReference(e.target.value)}
                  placeholder="UTR or slip #"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Refund Reason *
              </label>
              <input
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="e.g. Damaged pack returned, partial item return"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>

            <div className="border border-slate-200 rounded-lg p-3 space-y-2">
              <div className="text-xs font-semibold text-slate-800">
                Returned Items & Inventory Restock (Optional)
              </div>
              <p className="text-[11px] text-slate-500">
                Enter returned quantity per item and tick &quot;Restock&quot; only if the returned goods are sellable.
              </p>
              <div className="divide-y divide-slate-100">
                {refundTarget.items.map((item) => {
                  const prevReturned = getAlreadyReturnedQty(refundTarget, item.id);
                  const remaining = Math.max(0, Math.round((item.quantity - prevReturned) * 1000) / 1000);
                  const st = refundItemsState[item.id] ?? { quantity: '', restockAccepted: true };
                  return (
                    <div key={item.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-slate-900 truncate">
                          {item.productNameSnapshot}
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono-num">
                          Sold {formatQty(item.quantity)} · Returnable {formatQty(remaining)} {item.unitSnapshot}
                        </div>
                      </div>
                      <input
                        type="number"
                        min="0"
                        max={remaining}
                        step="0.5"
                        disabled={remaining <= 0}
                        value={st.quantity}
                        onChange={(e) =>
                          setRefundItemsState((prev) => ({
                            ...prev,
                            [item.id]: { ...st, quantity: e.target.value },
                          }))
                        }
                        placeholder="0"
                        className="w-16 px-2 py-1 border border-slate-200 rounded font-mono-num text-right"
                      />
                      <label className="inline-flex items-center gap-1 text-[11px] text-slate-700 cursor-pointer shrink-0">
                        <input
                          type="checkbox"
                          checked={st.restockAccepted}
                          onChange={(e) =>
                            setRefundItemsState((prev) => ({
                              ...prev,
                              [item.id]: { ...st, restockAccepted: e.target.checked },
                            }))
                          }
                        />
                        <span>Restock</span>
                      </label>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setRefundTarget(null)}
                className="px-3.5 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleRecordRefund()}
                className="px-4 py-2 text-sm font-medium bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white rounded-lg cursor-pointer"
              >
                {submitting ? 'Processing Refund...' : 'Issue Refund'}
              </button>
            </div>
          </div>
        </div>
      )}

      {scannerOpen && (
        <BarcodeScannerModal
          title="Scan Item to Add to Bill"
          onDetected={handleBarcodeDetected}
          onClose={() => setScannerOpen(false)}
        />
      )}
    </div>
  );
}
