import { useEffect, useState, type FormEvent } from 'react';
import { Plus, Edit3, Phone, MapPin } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { Supplier } from '../types/shop.ts';
import { formatDate, formatINR, formatQty } from '../utils/format.ts';

export function SuppliersPage() {
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Supplier | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  async function loadSuppliers() {
    setLoading(true);
    setError('');
    try {
      const res = await authFetch('/api/suppliers');
      if (!res.ok) throw new Error('Failed to load suppliers');
      const json = await res.json();
      setSuppliers(json.suppliers ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load suppliers');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadSuppliers();
  }, []);

  function openAdd() {
    setEditing(null);
    setName('');
    setPhone('');
    setAddress('');
    setNotes('');
    setShowForm(true);
  }

  function openEdit(s: Supplier) {
    setEditing(s);
    setName(s.name);
    setPhone(s.phone);
    setAddress(s.address);
    setNotes(s.notes);
    setShowForm(true);
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const res = await authFetch(editing ? `/api/suppliers/${editing.id}` : '/api/suppliers', {
        method: editing ? 'PUT' : 'POST',
        body: JSON.stringify({ name, phone, address, notes }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to save supplier');
      setShowForm(false);
      await loadSuppliers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save supplier');
    } finally {
      setSaving(false);
    }
  }

  const totalPayable = suppliers.reduce((acc, s) => acc + s.outstandingPayable, 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Suppliers</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            {suppliers.length} suppliers · Total Outstanding Payables:{' '}
            <span className="font-mono-num font-semibold text-rose-700">
              {formatINR(totalPayable)}
            </span>
          </p>
        </div>
        <button
          type="button"
          onClick={openAdd}
          className="inline-flex items-center gap-2 px-4 py-2.5 bg-blue-900 hover:bg-blue-800 text-white text-sm font-medium rounded-lg cursor-pointer whitespace-nowrap self-start"
        >
          <Plus className="h-4 w-4" />
          <span>Add Supplier</span>
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {loading ? (
        <div className="p-8 text-center text-sm text-slate-500 bg-white border border-slate-200 rounded-xl">
          Loading suppliers...
        </div>
      ) : suppliers.length === 0 ? (
        <div className="p-10 text-center bg-white border border-slate-200 rounded-xl">
          <p className="text-sm text-slate-600">No suppliers added yet.</p>
          <button
            type="button"
            onClick={openAdd}
            className="mt-3 px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
          >
            Add First Supplier
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {suppliers.map((s) => (
            <div key={s.id} className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-bold text-slate-900">{s.name}</h2>
                  <div className="text-xs text-slate-500 mt-1 space-y-0.5">
                    {s.phone && (
                      <div className="flex items-center gap-1.5 font-mono-num">
                        <Phone className="h-3.5 w-3.5" />
                        <span>{s.phone}</span>
                      </div>
                    )}
                    {s.address && (
                      <div className="flex items-center gap-1.5">
                        <MapPin className="h-3.5 w-3.5" />
                        <span>{s.address}</span>
                      </div>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openEdit(s)}
                  className="p-1.5 text-slate-400 hover:text-blue-800 cursor-pointer"
                  title="Edit Supplier"
                >
                  <Edit3 className="h-4 w-4" />
                </button>
              </div>

              <div className="grid grid-cols-3 gap-2 pt-3 border-t border-slate-100 text-xs">
                <div>
                  <div className="text-slate-500">Purchases</div>
                  <div className="font-mono-num font-semibold text-slate-900 mt-0.5">
                    {s.purchaseCount} ({formatINR(s.totalPurchased, 0)})
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Paid</div>
                  <div className="font-mono-num font-semibold text-emerald-700 mt-0.5">
                    {formatINR(s.totalPaid, 0)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Pending Due</div>
                  <div
                    className={`font-mono-num font-bold mt-0.5 ${
                      s.outstandingPayable > 0 ? 'text-rose-700' : 'text-emerald-700'
                    }`}
                  >
                    {formatINR(s.outstandingPayable)}
                  </div>
                </div>
              </div>

              {s.productsSupplied.length > 0 && (
                <div className="pt-3 border-t border-slate-100">
                  <div className="text-xs font-medium text-slate-500 mb-1">
                    Products Supplied ({s.productCount})
                  </div>
                  <div className="text-xs text-slate-700">
                    {s.productsSupplied
                      .slice(0, 5)
                      .map((p) => `${p.name} (${formatQty(p.stockQuantity)} ${p.unit})`)
                      .join(' · ')}
                  </div>
                </div>
              )}

              {s.payments && s.payments.length > 0 && (
                <div className="pt-3 border-t border-slate-100">
                  <div className="text-xs font-medium text-slate-500 mb-1">Recent Payments</div>
                  <div className="space-y-1 text-xs text-slate-600">
                    {s.payments.slice(0, 3).map((pay) => (
                      <div key={pay.id} className="flex justify-between font-mono-num">
                        <span>
                          {formatDate(pay.paymentDate)} · {pay.paymentMethod.toUpperCase()}
                          {pay.reference ? ` (${pay.reference})` : ''}
                        </span>
                        <span className="font-semibold text-emerald-700">
                          {formatINR(pay.amount)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {showForm && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg">
            <h2 className="text-lg font-bold text-slate-900 mb-4">
              {editing ? `Edit: ${editing.name}` : 'Add Supplier'}
            </h2>
            <form onSubmit={handleSave} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Supplier Name *
                </label>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Phone Number (10-digit Indian mobile, optional)
                </label>
                <input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="9876543210"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Address</label>
                <input
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Notes</label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowForm(false)}
                  className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save Supplier'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
