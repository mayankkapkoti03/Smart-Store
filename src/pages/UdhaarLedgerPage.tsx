import { useEffect, useState, type FormEvent } from 'react';
import { Printer, Edit3, PlusCircle, IndianRupee } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { CreditTransaction, Customer, ShopSettings, ShopUser } from '../types/shop.ts';
import { formatDate, formatDateTime, formatINR } from '../utils/format.ts';

export function UdhaarLedgerPage({
  initialCustomerId,
  shopSettings,
  currentUser,
}: {
  initialCustomerId?: number | null;
  shopSettings: ShopSettings | null;
  currentUser: ShopUser;
}) {
  const canEditTransactions =
    currentUser.role === 'admin' || currentUser.permissions?.canEditTransactions === true;
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(initialCustomerId ?? null);
  const [ledger, setLedger] = useState<{
    customer: Customer;
    transactions: CreditTransaction[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // New transaction form
  const [txType, setTxType] = useState<
    'credit_sale' | 'cash_loan' | 'payment_partial' | 'payment_full'
  >('payment_partial');
  const [amount, setAmount] = useState('');
  const [paymentMode, setPaymentMode] = useState<'cash' | 'upi'>('cash');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);

  // Edit transaction modal (audit-tracked)
  const [editTx, setEditTx] = useState<CreditTransaction | null>(null);
  const [editAmount, setEditAmount] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editReason, setEditReason] = useState('');

  async function loadCustomers(selectDefault = true) {
    setLoading(true);
    try {
      const res = await authFetch('/api/customers');
      if (!res.ok) throw new Error('Failed to load customers');
      const json = await res.json();
      const list: Customer[] = json.customers ?? [];
      setCustomers(list);
      if (selectDefault && list.length > 0) {
        const target = initialCustomerId ?? selectedId ?? list[0].id;
        setSelectedId(target);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load customers');
    } finally {
      setLoading(false);
    }
  }

  async function loadLedger(customerId: number) {
    setError('');
    try {
      const res = await authFetch(`/api/customers/${customerId}`);
      if (!res.ok) throw new Error('Failed to load customer ledger');
      const json = await res.json();
      setLedger({ customer: json.customer, transactions: json.transactions ?? [] });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load ledger');
    }
  }

  useEffect(() => {
    void loadCustomers(true);
  }, []);

  useEffect(() => {
    if (initialCustomerId) setSelectedId(initialCustomerId);
  }, [initialCustomerId]);

  useEffect(() => {
    if (selectedId) {
      void loadLedger(selectedId);
    }
  }, [selectedId]);

  async function handleRecordTransaction(e: FormEvent) {
    e.preventDefault();
    if (!selectedId || !ledger) return;
    setSaving(true);
    setError('');
    try {
      const effectiveAmount =
        txType === 'payment_full' ? ledger.customer.outstandingBalance : Number(amount);

      const res = await authFetch(`/api/customers/${selectedId}/transactions`, {
        method: 'POST',
        body: JSON.stringify({
          transactionType: txType,
          amount: effectiveAmount,
          paymentMode,
          description,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to record transaction');

      setAmount('');
      setDescription('');
      await Promise.all([loadLedger(selectedId), loadCustomers(false)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record transaction');
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveEditTx(e: FormEvent) {
    e.preventDefault();
    if (!selectedId || !editTx) return;
    const parsedAmount = Number(editAmount);
    if (!Number.isFinite(parsedAmount) || parsedAmount === 0) {
      setError('Amount must be a valid non-zero number.');
      return;
    }
    if (editTx.transactionType !== 'adjustment' && parsedAmount <= 0) {
      setError('Amount must be greater than zero.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await authFetch(`/api/customers/${selectedId}/transactions/${editTx.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          amount: parsedAmount,
          description: editDesc,
          editedReason: editReason,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to update transaction');

      setEditTx(null);
      setEditReason('');
      await Promise.all([loadLedger(selectedId), loadCustomers(false)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to edit transaction');
    } finally {
      setSaving(false);
    }
  }

  function txLabel(type: string) {
    switch (type) {
      case 'opening_balance':
        return 'Opening Balance';
      case 'credit_sale':
        return 'Credit Purchase';
      case 'cash_loan':
        return 'Cash Borrowed';
      case 'payment_partial':
        return 'Partial Payment';
      case 'payment_full':
        return 'Full Payment';
      case 'adjustment':
        return 'Reversal / Adjustment';
      default:
        return type;
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 no-print">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">
            Udhaar / Credit Ledger
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Track money borrowed, goods on credit, partial/full payments, and printable statements.
          </p>
        </div>
        {ledger && (
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-2 px-4 py-2 border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-sm font-medium rounded-lg cursor-pointer whitespace-nowrap self-start"
          >
            <Printer className="h-4 w-4" />
            <span>Print Customer Statement</span>
          </button>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 no-print">
          {error}
        </div>
      )}

      {loading ? (
        <div className="p-8 text-center text-sm text-slate-500 bg-white border border-slate-200 rounded-xl">
          Loading credit ledger...
        </div>
      ) : customers.length === 0 ? (
        <div className="p-8 text-center text-sm text-slate-500 bg-white border border-slate-200 rounded-xl">
          No customers yet. Add a customer in the Customers tab first.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Customer Selector List */}
          <div className="lg:col-span-4 bg-white border border-slate-200 rounded-xl p-3 space-y-1 max-h-[680px] overflow-y-auto no-print">
            <div className="px-2 py-1.5 text-xs font-semibold text-slate-500">
              Select Customer ({customers.length})
            </div>
            {customers.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setSelectedId(c.id)}
                className={`w-full text-left px-3 py-2.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                  selectedId === c.id
                    ? 'bg-blue-900 text-white'
                    : 'hover:bg-slate-50 text-slate-800'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-sm font-medium truncate">{c.fullName}</div>
                  <div
                    className={`text-xs font-mono-num ${
                      selectedId === c.id ? 'text-blue-200' : 'text-slate-500'
                    }`}
                  >
                    {c.mobile}
                  </div>
                </div>
                <span
                  className={`text-sm font-mono-num font-bold shrink-0 ${
                    selectedId === c.id
                      ? 'text-white'
                      : c.outstandingBalance > 0
                        ? 'text-amber-700'
                        : 'text-emerald-700'
                  }`}
                >
                  {formatINR(c.outstandingBalance, 0)}
                </span>
              </button>
            ))}
          </div>

          {/* Selected Customer Ledger & Transaction Recorder */}
          {ledger && (
            <div className="lg:col-span-8 space-y-6">
              {/* Printable Statement Header */}
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-100 pb-4">
                  <div>
                    <div className="text-xs text-slate-500">
                      {shopSettings?.shopName || 'Coco Smart Store'} · Customer Statement
                    </div>
                    <h2 className="text-xl font-bold text-slate-900 mt-0.5">
                      {ledger.customer.fullName}
                    </h2>
                    <div className="text-xs text-slate-500 mt-0.5 flex items-center gap-2 flex-wrap">
                      <span className="font-mono-num">{ledger.customer.mobile}</span>
                      {ledger.customer.address && (
                        <>
                          <span>·</span>
                          <span>{ledger.customer.address}</span>
                        </>
                      )}
                      <span>·</span>
                      <span>Last Payment: {formatDate(ledger.customer.lastPaymentDate)}</span>
                    </div>
                  </div>
                  <div className="text-left sm:text-right">
                    <div className="text-xs text-slate-500">Remaining Balance</div>
                    <div
                      className={`text-2xl font-bold font-mono-num ${
                        ledger.customer.outstandingBalance > 0
                          ? 'text-amber-700'
                          : 'text-emerald-700'
                      }`}
                    >
                      {formatINR(ledger.customer.outstandingBalance)}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-4 pt-4 text-sm">
                  <div>
                    <div className="text-xs text-slate-500">Opening Balance</div>
                    <div className="font-mono-num font-semibold text-slate-900 mt-0.5">
                      {formatINR(ledger.customer.openingBalance)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Total Credit / Borrowed</div>
                    <div className="font-mono-num font-semibold text-slate-900 mt-0.5">
                      {formatINR(ledger.customer.totalCredit)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Total Paid</div>
                    <div className="font-mono-num font-semibold text-emerald-700 mt-0.5">
                      {formatINR(ledger.customer.totalPaid)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Record Credit / Payment Form */}
              <div className="bg-white border border-slate-200 rounded-xl p-5 no-print">
                <h3 className="text-base font-semibold text-slate-900 mb-3 flex items-center gap-2">
                  <PlusCircle className="h-4 w-4 text-blue-800" />
                  <span>Record Udhaar or Payment</span>
                </h3>
                <form onSubmit={handleRecordTransaction} className="space-y-4">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {(
                      [
                        ['payment_partial', 'Partial Payment'],
                        ['payment_full', 'Full Payment'],
                        ['credit_sale', 'Credit Purchase'],
                        ['cash_loan', 'Money Borrowed'],
                      ] as const
                    ).map(([typeKey, label]) => (
                      <button
                        key={typeKey}
                        type="button"
                        onClick={() => {
                          setTxType(typeKey);
                          if (typeKey === 'payment_full') {
                            setAmount(String(ledger.customer.outstandingBalance));
                          }
                        }}
                        className={`py-2 px-2.5 text-xs font-medium rounded-lg border cursor-pointer ${
                          txType === typeKey
                            ? typeKey.startsWith('payment')
                              ? 'bg-emerald-700 text-white border-emerald-700'
                              : 'bg-amber-600 text-white border-amber-600'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Amount (₹) *
                      </label>
                      <input
                        required
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={
                          txType === 'payment_full'
                            ? String(ledger.customer.outstandingBalance)
                            : amount
                        }
                        readOnly={txType === 'payment_full'}
                        onChange={(e) => setAmount(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                      />
                    </div>

                    {(txType === 'payment_partial' || txType === 'payment_full') && (
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          Payment Mode
                        </label>
                        <select
                          value={paymentMode}
                          onChange={(e) => setPaymentMode(e.target.value as 'cash' | 'upi')}
                          className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                        >
                          <option value="cash">Cash</option>
                          <option value="upi">UPI</option>
                        </select>
                      </div>
                    )}

                    <div
                      className={
                        txType === 'payment_partial' || txType === 'payment_full'
                          ? ''
                          : 'sm:col-span-2'
                      }
                    >
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Description
                      </label>
                      <input
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder={
                          txType === 'cash_loan'
                            ? 'e.g. Cash borrowed for medical need'
                            : txType === 'credit_sale'
                              ? 'e.g. Grocery items on credit'
                              : 'e.g. Received via GPay'
                        }
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer"
                  >
                    <IndianRupee className="h-4 w-4" />
                    <span>{saving ? 'Recording...' : 'Save Ledger Entry'}</span>
                  </button>
                </form>
              </div>

              {/* Transaction History */}
              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200">
                  <h3 className="text-base font-semibold text-slate-900">Transaction History</h3>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                      <tr>
                        <th className="py-2.5 px-4">Date</th>
                        <th className="py-2.5 px-4">Type</th>
                        <th className="py-2.5 px-4">Description</th>
                        <th className="py-2.5 px-4 text-right">Amount</th>
                        {canEditTransactions && <th className="py-2.5 px-4 text-right no-print">Edit</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {ledger.transactions.length === 0 ? (
                        <tr>
                          <td colSpan={canEditTransactions ? 5 : 4} className="py-6 text-center text-slate-500">
                            No credit transactions recorded yet.
                          </td>
                        </tr>
                      ) : (
                        ledger.transactions.map((tx) => {
                          const isPayment =
                            tx.transactionType === 'payment_partial' ||
                            tx.transactionType === 'payment_full';
                          const isCreditReduction = isPayment || tx.amount < 0;
                          return (
                            <tr key={tx.id} className="hover:bg-slate-50">
                              <td className="py-2.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                                {formatDateTime(tx.transactionDate)}
                              </td>
                              <td className="py-2.5 px-4 text-xs font-medium text-slate-800 whitespace-nowrap">
                                {txLabel(tx.transactionType)}
                                {tx.paymentMode !== 'na' && (
                                  <span className="text-slate-400 uppercase ml-1">
                                    · {tx.paymentMode}
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 px-4 text-slate-600">
                                <div>{tx.description}</div>
                                {tx.isEdited && (
                                  <div className="text-[11px] text-amber-700 mt-0.5">
                                    Edited (was {formatINR(tx.previousAmount)}) · {tx.editedReason}
                                  </div>
                                )}
                              </td>
                              <td
                                className={`py-2.5 px-4 text-right font-mono-num font-semibold whitespace-nowrap ${
                                  isPayment
                                    ? 'text-emerald-700'
                                    : isCreditReduction
                                      ? 'text-sky-700'
                                      : 'text-amber-700'
                                }`}
                              >
                                {isCreditReduction ? '-' : '+'}
                                {formatINR(Math.abs(tx.amount))}
                              </td>
                              {canEditTransactions && (
                                <td className="py-2.5 px-4 text-right no-print">
                                  {tx.transactionType !== 'opening_balance' && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditTx(tx);
                                        setEditAmount(String(tx.amount));
                                        setEditDesc(tx.description);
                                        setEditReason('');
                                      }}
                                      className="p-1.5 text-slate-400 hover:text-blue-800 cursor-pointer"
                                      title="Edit with audit reason"
                                    >
                                      <Edit3 className="h-4 w-4" />
                                    </button>
                                  )}
                                </td>
                              )}
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Audit-Tracked Edit Transaction Modal */}
      {editTx && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 no-print">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg">
            <h2 className="text-lg font-bold text-slate-900">Edit Transaction (Audit Logged)</h2>
            <p className="text-xs text-slate-500 mt-1">
              Historical records are never deleted. Original amount ({formatINR(editTx.amount)}) and your reason will be preserved in the audit log.
            </p>
            <form onSubmit={handleSaveEditTx} className="space-y-4 mt-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Corrected Amount (₹) *
                </label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min={editTx.transactionType === 'adjustment' ? undefined : '0.01'}
                  value={editAmount}
                  onChange={(e) => setEditAmount(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                />
                {editTx.transactionType === 'adjustment' && (
                  <p className="text-[11px] text-slate-500 mt-1">
                    Negative values reduce Udhaar balance; positive values increase it.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Description
                </label>
                <input
                  value={editDesc}
                  onChange={(e) => setEditDesc(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Reason for Correction *
                </label>
                <input
                  required
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                  placeholder="e.g. Typing mistake ₹580 instead of ₹500"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditTx(null)}
                  className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
                >
                  {saving ? 'Updating...' : 'Save Correction'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
