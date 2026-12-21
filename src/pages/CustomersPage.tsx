import { useEffect, useState, type FormEvent } from 'react';
import { Plus, Search, BookOpen, Edit3 } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { Customer, CustomerSummary, PaginationMeta } from '../types/shop.ts';
import { formatDate, formatINR } from '../utils/format.ts';

export function CustomersPage({ onOpenLedger }: { onOpenLedger: (customerId: number) => void }) {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [summary, setSummary] = useState<CustomerSummary>({
    totalCustomers: 0,
    totalOutstandingUdhaar: 0,
  });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'due' | 'settled'>('all');
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState<PaginationMeta>({
    page: 1,
    pageSize: 25,
    total: 0,
    totalPages: 1,
  });
  const [error, setError] = useState('');

  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Customer | null>(null);
  const [fullName, setFullName] = useState('');
  const [mobile, setMobile] = useState('');
  const [address, setAddress] = useState('');
  const [openingBalance, setOpeningBalance] = useState('0');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  async function loadCustomers(targetPage = page) {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({
        q: search,
        filter,
        page: String(targetPage),
        pageSize: '25',
      });
      const res = await authFetch(`/api/customers?${params.toString()}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load customers');
      setCustomers(json.customers ?? []);
      if (json.pagination) setPagination(json.pagination);
      if (json.summary) {
        setSummary(json.summary as CustomerSummary);
      } else if (json.pagination) {
        setSummary({
          totalCustomers: Number(json.pagination.total ?? 0),
          totalOutstandingUdhaar: (json.customers ?? []).reduce(
            (acc: number, c: Customer) => acc + Math.max(0, c.outstandingBalance),
            0
          ),
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load customers');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadCustomers(page);
  }, [filter, page]);

  function openAdd() {
    setEditing(null);
    setFullName('');
    setMobile('');
    setAddress('');
    setOpeningBalance('0');
    setNotes('');
    setShowForm(true);
  }

  function openEdit(c: Customer) {
    setEditing(c);
    setFullName(c.fullName);
    setMobile(c.mobile);
    setAddress(c.address);
    setOpeningBalance(String(c.openingBalance));
    setNotes(c.notes);
    setShowForm(true);
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const payload = {
        fullName,
        mobile,
        address,
        openingBalance: Number(openingBalance || 0),
        notes,
      };
      const res = await authFetch(editing ? `/api/customers/${editing.id}` : '/api/customers', {
        method: editing ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to save customer');
      setShowForm(false);
      await loadCustomers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save customer');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Customers</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            {summary.totalCustomers} customers · Total Receivable Udhaar:{' '}
            <span className="font-mono-num font-semibold text-amber-700">
              {formatINR(summary.totalOutstandingUdhaar)}
            </span>
          </p>
        </div>
        <button
          type="button"
          onClick={openAdd}
          className="inline-flex items-center gap-2 px-4 py-2.5 bg-blue-900 hover:bg-blue-800 text-white text-sm font-medium rounded-lg cursor-pointer whitespace-nowrap shrink-0"
        >
          <Plus className="h-4 w-4" />
          <span>Add Customer</span>
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setPage(1);
            void loadCustomers(1);
          }}
          className="relative flex-1 max-w-md"
        >
          <Search className="h-4 w-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search customer name, mobile, or address..."
            className="w-full pl-9 pr-3 py-2 text-sm border border-slate-200 rounded-lg"
          />
        </form>

        <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
          {(
            [
              ['all', 'All'],
              ['due', 'With Due'],
              ['settled', 'Settled'],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => {
                setPage(1);
                setFilter(val);
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                filter === val ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading customers...</div>
        ) : customers.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm text-slate-600">No customers found.</p>
            <button
              type="button"
              onClick={openAdd}
              className="mt-3 px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
            >
              Add First Customer
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                <tr>
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Mobile</th>
                  <th className="py-3 px-4 text-right">Total Credit</th>
                  <th className="py-3 px-4 text-right">Total Paid</th>
                  <th className="py-3 px-4 text-right">Remaining Balance</th>
                  <th className="py-3 px-4">Last Payment</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {customers.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-50">
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900">{c.fullName}</div>
                      {c.address && <div className="text-xs text-slate-500">{c.address}</div>}
                    </td>
                    <td className="py-3 px-4 font-mono-num text-slate-700">{c.mobile}</td>
                    <td className="py-3 px-4 text-right font-mono-num text-slate-700">
                      {formatINR(c.openingBalance + c.totalCredit)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono-num text-emerald-700">
                      {formatINR(c.totalPaid)}
                    </td>
                    <td
                      className={`py-3 px-4 text-right font-mono-num font-bold ${
                        c.outstandingBalance > 0 ? 'text-amber-700' : 'text-emerald-700'
                      }`}
                    >
                      {formatINR(c.outstandingBalance)}
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-500">
                      {formatDate(c.lastPaymentDate)}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                      <button
                        type="button"
                        onClick={() => onOpenLedger(c.id)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer"
                      >
                        <BookOpen className="h-3.5 w-3.5" />
                        <span>Udhaar Ledger</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openEdit(c)}
                        className="p-1.5 text-slate-500 hover:text-blue-800 cursor-pointer"
                        title="Edit Customer"
                      >
                        <Edit3 className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pagination.total > 0 && (
          <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between text-xs text-slate-600">
            <span className="font-mono-num">
              Page {pagination.page} of {pagination.totalPages} · {pagination.total} customers
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={pagination.page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 border border-slate-200 bg-white rounded hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={pagination.page >= pagination.totalPages}
                onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                className="px-3 py-1 border border-slate-200 bg-white rounded hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {showForm && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg">
            <h2 className="text-lg font-bold text-slate-900 mb-4">
              {editing ? `Edit: ${editing.fullName}` : 'Add New Customer'}
            </h2>
            <form onSubmit={handleSave} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Full Name *</label>
                <input
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="e.g. Rahul Sharma"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Mobile Number (10-digit Indian mobile) *
                </label>
                <input
                  required
                  value={mobile}
                  onChange={(e) => setMobile(e.target.value)}
                  placeholder="9898765432"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Address (Optional)
                </label>
                <input
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="House / Street / Colony"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              {!editing && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Opening Balance (₹)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={openingBalance}
                    onChange={(e) => setOpeningBalance(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                  />
                </div>
              )}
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
                  {saving ? 'Saving...' : 'Save Customer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
