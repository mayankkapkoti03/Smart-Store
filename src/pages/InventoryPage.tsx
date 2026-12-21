import { useEffect, useState } from 'react';
import { MessageCircle, Plus, Trash2, CheckCircle2 } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { StockMovement } from '../types/shop.ts';
import { buildWhatsAppUrl, formatDateTime, formatINR, formatQty } from '../utils/format.ts';
import { parseApiError, readResponseJsonSafe } from '../utils/http.ts';

interface ReorderCandidate {
  productId: number;
  name: string;
  category: string;
  unit: string;
  availableStock: number;
  minStockThreshold: number;
  recommendedOrderQty: number;
  purchasePrice: number;
  supplierId: number | null;
  supplierName: string;
  supplierPhone: string;
  status: string;
  inReorderList: boolean;
  orderQty: number;
}

interface DraftReorderItem {
  id: number;
  productId: number;
  productName: string;
  unit: string;
  purchasePrice: number;
  availableStock: number;
  suggestedQty: number;
  orderQty: number;
  supplierId: number | null;
  supplierName: string;
  supplierPhone: string;
  status: string;
}

export function InventoryPage() {
  const [tab, setTab] = useState<'reorder' | 'movements'>('reorder');
  const [candidates, setCandidates] = useState<ReorderCandidate[]>([]);
  const [draftList, setDraftList] = useState<DraftReorderItem[]>([]);
  const [movements, setMovements] = useState<StockMovement[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [customQtys, setCustomQtys] = useState<Record<number, string>>({});

  async function loadInventory() {
    setLoading(true);
    setError('');
    try {
      const [reorderRes, movRes] = await Promise.all([
        authFetch('/api/reorder'),
        authFetch('/api/inventory/movements'),
      ]);
      if (!reorderRes.ok) {
        throw new Error(await parseApiError(reorderRes, 'Failed to load reorder list'));
      }
      if (!movRes.ok) {
        throw new Error(await parseApiError(movRes, 'Failed to load stock movements'));
      }
      const reorderJson = await readResponseJsonSafe<{
        needingReorder?: ReorderCandidate[];
        draftList?: DraftReorderItem[];
      }>(reorderRes, 'Failed to load reorder list');
      const movJson = await readResponseJsonSafe<{
        movements?: StockMovement[];
      }>(movRes, 'Failed to load stock movements');
      setCandidates(reorderJson.needingReorder ?? []);
      setDraftList(reorderJson.draftList ?? []);
      setMovements(movJson.movements ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load inventory');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadInventory();
  }, []);

  async function handleAddToReorder(c: ReorderCandidate) {
    setError('');
    const qty = Number(customQtys[c.productId] ?? c.recommendedOrderQty);
    try {
      const res = await authFetch('/api/reorder', {
        method: 'POST',
        body: JSON.stringify({
          productId: c.productId,
          orderQty: qty > 0 ? qty : c.recommendedOrderQty,
          supplierId: c.supplierId,
        }),
      });
      if (!res.ok) throw new Error(await parseApiError(res, 'Failed to add to reorder list'));
      await loadInventory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update reorder list');
    }
  }

  async function handleRemoveReorder(productId: number) {
    setError('');
    try {
      const res = await authFetch(`/api/reorder/${productId}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(await parseApiError(res, 'Failed to remove item'));
      await loadInventory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove item');
    }
  }

  // Group draft reorder items by supplier for WhatsApp PO sharing
  const groupedBySupplier = new Map<
    string,
    { supplierName: string; supplierPhone: string; items: DraftReorderItem[] }
  >();
  for (const item of draftList) {
    const key = `${item.supplierId ?? 0}:${item.supplierName}`;
    const existing = groupedBySupplier.get(key) ?? {
      supplierName: item.supplierName,
      supplierPhone: item.supplierPhone,
      items: [],
    };
    existing.items.push(item);
    groupedBySupplier.set(key, existing);
  }

  async function handleMarkPoShared(items: DraftReorderItem[]) {
    setError('');
    try {
      const res = await authFetch('/api/reorder/mark-shared', {
        method: 'POST',
        body: JSON.stringify({ productIds: items.map((i) => i.productId) }),
      });
      if (!res.ok) throw new Error(await parseApiError(res, 'Failed to mark PO shared'));
      await loadInventory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark PO shared');
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">
            Inventory & Smart Reorder
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Monitor low-stock alerts, prepare supplier purchase lists, and audit stock movements.
          </p>
        </div>

        <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg self-start">
          <button
            type="button"
            onClick={() => setTab('reorder')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md cursor-pointer whitespace-nowrap ${
              tab === 'reorder' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            Smart Reorder ({candidates.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('movements')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md cursor-pointer whitespace-nowrap ${
              tab === 'movements' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            Stock Movement Ledger
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {loading ? (
        <div className="p-8 text-center text-sm text-slate-500 bg-white border border-slate-200 rounded-xl">
          Loading inventory...
        </div>
      ) : tab === 'reorder' ? (
        <div className="space-y-6">
          {/* Low & Out of Stock Alerts */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200">
              <h2 className="text-base font-semibold text-slate-900">
                Low Stock & Out-of-Stock Products
              </h2>
              <p className="text-xs text-slate-500">
                Review available stock and confirm quantities to add to your supplier purchase list.
              </p>
            </div>
            {candidates.length === 0 ? (
              <p className="p-8 text-sm text-slate-500 text-center">
                No products are currently at or below their minimum stock threshold.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                    <tr>
                      <th className="py-3 px-4">Product</th>
                      <th className="py-3 px-4">Supplier</th>
                      <th className="py-3 px-4 text-right">Available</th>
                      <th className="py-3 px-4 text-right">Min Stock</th>
                      <th className="py-3 px-4 text-right">Rec. Order</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4 text-right">Order Qty & Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {candidates.map((c) => (
                      <tr key={c.productId} className="hover:bg-slate-50">
                        <td className="py-3 px-4 font-medium text-slate-900">{c.name}</td>
                        <td className="py-3 px-4 text-xs text-slate-600">{c.supplierName}</td>
                        <td className="py-3 px-4 text-right font-mono-num font-semibold">
                          {formatQty(c.availableStock)} {c.unit}
                        </td>
                        <td className="py-3 px-4 text-right font-mono-num text-slate-500">
                          {formatQty(c.minStockThreshold)} {c.unit}
                        </td>
                        <td className="py-3 px-4 text-right font-mono-num text-blue-800 font-medium">
                          {formatQty(c.recommendedOrderQty)} {c.unit}
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`text-xs font-semibold ${
                              c.status === 'Out of Stock' ? 'text-rose-700' : 'text-amber-700'
                            }`}
                          >
                            {c.status}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            <input
                              type="number"
                              min="1"
                              value={customQtys[c.productId] ?? String(c.orderQty)}
                              onChange={(e) =>
                                setCustomQtys((prev) => ({
                                  ...prev,
                                  [c.productId]: e.target.value,
                                }))
                              }
                              className="w-20 px-2 py-1 text-xs border border-slate-200 rounded font-mono-num text-right"
                            />
                            <button
                              type="button"
                              onClick={() => void handleAddToReorder(c)}
                              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer"
                            >
                              <Plus className="h-3.5 w-3.5" />
                              <span>{c.inReorderList ? 'Update List' : 'Add to PO'}</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Supplier Purchase Order Drafts (WhatsApp Share) */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Purchase Order List by Supplier
              </h2>
              <p className="text-xs text-slate-500">
                Share confirmed purchase order lists with suppliers on WhatsApp. Orders are never sent automatically.
              </p>
            </div>

            {draftList.length === 0 ? (
              <p className="text-sm text-slate-500 py-4">
                Your reorder list is empty. Add low-stock items above to prepare a supplier order list.
              </p>
            ) : (
              <div className="space-y-4">
                {Array.from(groupedBySupplier.values()).map((group) => {
                  const lines = group.items.map(
                    (i, idx) =>
                      `${idx + 1}. ${i.productName} - ${formatQty(i.orderQty)} ${i.unit}`
                  );
                  const poMessage = `Namaste ${group.supplierName} ji,\nCoco Smart Store ke liye yeh order list chahiye:\n\n${lines.join('\n')}\n\nKripya availability aur rate confirm kar dein. Dhanyavaad!`;
                  const estTotal = group.items.reduce(
                    (acc, i) => acc + i.orderQty * i.purchasePrice,
                    0
                  );

                  return (
                    <div
                      key={group.supplierName}
                      className="border border-slate-200 rounded-xl p-4 space-y-3"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                        <div>
                          <div className="font-semibold text-slate-900">{group.supplierName}</div>
                          <div className="text-xs text-slate-500 font-mono-num">
                            {group.supplierPhone || 'No phone saved'} · Est. Bill:{' '}
                            {formatINR(estTotal)}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <a
                            href={buildWhatsAppUrl(group.supplierPhone, poMessage)}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg whitespace-nowrap"
                          >
                            <MessageCircle className="h-4 w-4" />
                            <span>Share via WhatsApp</span>
                          </a>
                          <button
                            type="button"
                            onClick={() => void handleMarkPoShared(group.items)}
                            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            <CheckCircle2 className="h-4 w-4 text-emerald-700" />
                            <span>Mark Sent</span>
                          </button>
                        </div>
                      </div>

                      <div className="divide-y divide-slate-100 text-sm">
                        {group.items.map((item) => (
                          <div
                            key={item.productId}
                            className="py-2 flex items-center justify-between gap-3"
                          >
                            <div>
                              <span className="font-medium text-slate-800">{item.productName}</span>
                              <span className="text-xs text-slate-500 ml-2">
                                ({item.status === 'shared' ? 'Shared with supplier' : 'Pending'})
                              </span>
                            </div>
                            <div className="flex items-center gap-3">
                              <span className="font-mono-num font-semibold text-slate-900">
                                {formatQty(item.orderQty)} {item.unit}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleRemoveReorder(item.productId)}
                                className="text-slate-400 hover:text-rose-700 cursor-pointer"
                                title="Remove from list"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Stock Movement Ledger */
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                <tr>
                  <th className="py-3 px-4">Date & Time</th>
                  <th className="py-3 px-4">Product</th>
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4 text-right">Prev Stock</th>
                  <th className="py-3 px-4 text-right">Change</th>
                  <th className="py-3 px-4 text-right">New Stock</th>
                  <th className="py-3 px-4">Notes · By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {movements.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      No stock movements recorded yet.
                    </td>
                  </tr>
                ) : (
                  movements.map((m) => (
                    <tr key={m.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                        {formatDateTime(m.createdAt)}
                      </td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{m.productName}</td>
                      <td className="py-2.5 px-4 text-xs capitalize text-slate-700">
                        {m.movementType.replaceAll('_', ' ')}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono-num text-slate-500">
                        {formatQty(m.previousStock)} {m.unit}
                      </td>
                      <td
                        className={`py-2.5 px-4 text-right font-mono-num font-semibold ${
                          m.quantityChange >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {m.quantityChange >= 0 ? '+' : ''}
                        {formatQty(m.quantityChange)}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono-num font-semibold text-slate-900">
                        {formatQty(m.newStock)} {m.unit}
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-600">
                        {m.notes} <span className="text-slate-400">· {m.userEmail}</span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
