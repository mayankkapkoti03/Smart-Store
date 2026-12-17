import { useEffect, useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { Expense } from '../types/shop.ts';
import { formatDate, formatINR, todayDateInput } from '../utils/format.ts';

const EXPENSE_CATEGORIES = [
  'Electricity',
  'Rent',
  'Transport',
  'Packaging',
  'Salary',
  'Maintenance',
  'Tea & Hospitality',
  'Other',
];

export function ExpensesPage({ userRole }: { userRole: string }) {
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [byCategory, setByCategory] = useState<Array<{ category: string; amount: number }>>([]);
  const [totalAmount, setTotalAmount] = useState(0);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Form
  const [category, setCategory] = useState('Electricity');
  const [amount, setAmount] = useState('');
  const [paymentMode, setPaymentMode] = useState<'cash' | 'upi'>('cash');
  const [expenseDate, setExpenseDate] = useState(todayDateInput());
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);

  async function loadExpenses() {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ category: categoryFilter });
      const res = await authFetch(`/api/expenses?${params.toString()}`);
      if (!res.ok) throw new Error('Failed to load expenses');
      const json = await res.json();
      setExpenses(json.expenses ?? []);
      setByCategory(json.byCategory ?? []);
      setTotalAmount(json.totalAmount ?? 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load expenses');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadExpenses();
  }, [categoryFilter]);

  async function handleAddExpense(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const res = await authFetch('/api/expenses', {
        method: 'POST',
        body: JSON.stringify({
          category,
          amount: Number(amount),
          paymentMode,
          expenseDate,
          description,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to record expense');
      setAmount('');
      setDescription('');
      await loadExpenses();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record expense');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id: number) {
    try {
      const res = await authFetch(`/api/expenses/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete expense');
      await loadExpenses();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete expense');
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Shop Expenses</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Track electricity, rent, transport, packaging, and day-to-day operational costs.
          </p>
        </div>
        <div className="text-left sm:text-right">
          <div className="text-xs text-slate-500">Filtered Total</div>
          <div className="text-xl font-bold font-mono-num text-rose-700">
            {formatINR(totalAmount)}
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Add Expense Form */}
        <div className="lg:col-span-4 bg-white border border-slate-200 rounded-xl p-5 space-y-4 self-start">
          <h2 className="text-base font-semibold text-slate-900">Record New Expense</h2>
          <form onSubmit={handleAddExpense} className="space-y-3.5">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Category</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
              >
                {EXPENSE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Amount (₹) *</label>
              <input
                required
                type="number"
                step="0.01"
                min="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="500"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Mode</label>
                <select
                  value={paymentMode}
                  onChange={(e) => setPaymentMode(e.target.value as 'cash' | 'upi')}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="cash">Cash</option>
                  <option value="upi">UPI</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Date</label>
                <input
                  type="date"
                  value={expenseDate}
                  onChange={(e) => setExpenseDate(e.target.value)}
                  className="w-full px-2.5 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Description</label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="e.g. Monthly shop electricity bill"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
              />
            </div>
            <button
              type="submit"
              disabled={saving}
              className="w-full inline-flex items-center justify-center gap-2 py-2.5 bg-blue-900 hover:bg-blue-800 text-white text-sm font-medium rounded-lg cursor-pointer"
            >
              <Plus className="h-4 w-4" />
              <span>{saving ? 'Saving...' : 'Add Expense'}</span>
            </button>
          </form>

          {byCategory.length > 0 && (
            <div className="pt-4 border-t border-slate-100 space-y-2">
              <div className="text-xs font-semibold text-slate-500">Breakdown by Category</div>
              {byCategory.map((b) => (
                <div key={b.category} className="flex justify-between text-xs">
                  <span className="text-slate-600">{b.category}</span>
                  <span className="font-mono-num font-semibold text-slate-900">
                    {formatINR(b.amount)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Expense Table */}
        <div className="lg:col-span-8 bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-slate-900">Expense Register</h2>
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
            >
              <option value="all">All Categories</option>
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          {loading ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading expenses...</div>
          ) : expenses.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              No expenses recorded yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                  <tr>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Category</th>
                    <th className="py-3 px-4">Description</th>
                    <th className="py-3 px-4">Mode</th>
                    <th className="py-3 px-4 text-right">Amount</th>
                    {userRole === 'admin' && <th className="py-3 px-4 text-right">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {expenses.map((e) => (
                    <tr key={e.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                        {formatDate(e.expenseDate)}
                      </td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{e.category}</td>
                      <td className="py-2.5 px-4 text-slate-600">{e.description || '—'}</td>
                      <td className="py-2.5 px-4 uppercase text-xs text-slate-500">
                        {e.paymentMode}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono-num font-semibold text-rose-700">
                        {formatINR(e.amount)}
                      </td>
                      {userRole === 'admin' && (
                        <td className="py-2.5 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => void handleDelete(e.id)}
                            className="p-1 text-slate-400 hover:text-rose-700 cursor-pointer"
                            title="Delete Expense"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
