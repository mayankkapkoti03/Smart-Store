import { useEffect, useState } from 'react';
import { MessageCircle, CheckCircle2, Calendar } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import { buildWhatsAppUrl, formatDateTime, formatINR, todayWeekdayIst } from '../utils/format.ts';
import { parseApiError, readResponseJsonSafe } from '../utils/http.ts';

interface DueCustomer {
  id: number;
  fullName: string;
  mobile: string;
  outstandingBalance: number;
  lastPaymentDate: string | null;
  lastReminderSentAt: string | null;
  messageText: string;
}

interface ReminderHistoryItem {
  id: number;
  customerId: number;
  customerName: string;
  customerMobile: string;
  amountDue: number;
  messageText: string;
  sentAt: string;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function RemindersPage({ userRole }: { userRole: string }) {
  const [preferredDay, setPreferredDay] = useState('Sunday');
  const [dueCustomers, setDueCustomers] = useState<DueCustomer[]>([]);
  const [history, setHistory] = useState<ReminderHistoryItem[]>([]);
  const [customMessages, setCustomMessages] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  async function loadReminders() {
    setLoading(true);
    setError('');
    try {
      const res = await authFetch('/api/reminders');
      if (!res.ok) throw new Error(await parseApiError(res, 'Failed to load payment reminders'));
      const json = await readResponseJsonSafe<{
        preferredReminderDay?: string;
        dueCustomers?: DueCustomer[];
        history?: ReminderHistoryItem[];
      }>(res, 'Failed to load payment reminders');
      setPreferredDay(json.preferredReminderDay ?? 'Sunday');
      setDueCustomers(json.dueCustomers ?? []);
      setHistory(json.history ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load reminders');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadReminders();
  }, []);

  async function handleChangeDay(day: string) {
    const previousDay = preferredDay;
    setError('');
    setPreferredDay(day);
    try {
      const res = await authFetch('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ preferredReminderDay: day }),
      });
      if (!res.ok) {
        setPreferredDay(previousDay);
        setError(await parseApiError(res, 'Failed to save reminder day'));
        return;
      }
      const json = await readResponseJsonSafe<{
        settings?: { preferredReminderDay?: string };
      }>(res, 'Failed to save reminder day');
      if (json.settings?.preferredReminderDay) {
        setPreferredDay(json.settings.preferredReminderDay);
      }
    } catch (err) {
      setPreferredDay(previousDay);
      setError(err instanceof Error ? err.message : 'Failed to save reminder day');
    }
  }

  async function handleMarkSent(customer: DueCustomer) {
    setError('');
    const msg = customMessages[customer.id] ?? customer.messageText;
    try {
      const res = await authFetch('/api/reminders/mark-sent', {
        method: 'POST',
        body: JSON.stringify({ customerId: customer.id, messageText: msg }),
      });
      if (!res.ok) throw new Error(await parseApiError(res, 'Failed to log reminder'));
      await loadReminders();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark reminder as sent');
    }
  }

  const todayWeekday = todayWeekdayIst();

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">
            Weekly Payment Reminders
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Send personalized WhatsApp reminders (click-to-chat) and track reminder history.
          </p>
        </div>

        <div className="flex items-center gap-2.5 bg-white border border-slate-200 rounded-lg px-3 py-2">
          <Calendar className="h-4 w-4 text-blue-800" />
          <span className="text-xs font-medium text-slate-600">Reminder Day:</span>
          <select
            disabled={userRole !== 'admin'}
            value={preferredDay}
            onChange={(e) => void handleChangeDay(e.target.value)}
            className="text-xs font-semibold text-slate-900 bg-transparent focus:outline-none"
          >
            {WEEKDAYS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>
      </div>

      {todayWeekday === preferredDay && dueCustomers.length > 0 && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          Today is <span className="font-semibold">{preferredDay}</span> (your scheduled reminder day).{' '}
          {dueCustomers.length} customers have pending udhaar balances.
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {loading ? (
        <div className="p-8 text-center text-sm text-slate-500 bg-white border border-slate-200 rounded-xl">
          Loading due customers...
        </div>
      ) : (
        <div className="space-y-6">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h2 className="text-base font-semibold text-slate-900">
              Customers with Pending Payments ({dueCustomers.length})
            </h2>

            {dueCustomers.length === 0 ? (
              <p className="text-sm text-slate-500 py-6 text-center">
                No customers have pending balances right now.
              </p>
            ) : (
              <div className="divide-y divide-slate-100">
                {dueCustomers.map((c) => {
                  const message = customMessages[c.id] ?? c.messageText;
                  return (
                    <div key={c.id} className="py-4 space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                        <div>
                          <div className="font-semibold text-slate-900">{c.fullName}</div>
                          <div className="text-xs text-slate-500 flex items-center gap-2 mt-0.5">
                            <span className="font-mono-num">{c.mobile}</span>
                            <span>·</span>
                            <span>
                              Last reminded:{' '}
                              {c.lastReminderSentAt ? formatDateTime(c.lastReminderSentAt) : 'Never'}
                            </span>
                          </div>
                        </div>
                        <div className="text-lg font-bold text-amber-700 font-mono-num">
                          {formatINR(c.outstandingBalance)}
                        </div>
                      </div>

                      <div className="flex flex-col md:flex-row gap-3">
                        <textarea
                          rows={2}
                          value={message}
                          onChange={(e) =>
                            setCustomMessages((prev) => ({ ...prev, [c.id]: e.target.value }))
                          }
                          className="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-lg text-slate-700"
                        />
                        <div className="flex sm:flex-row md:flex-col gap-2 shrink-0">
                          <a
                            href={buildWhatsAppUrl(c.mobile, message)}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg whitespace-nowrap"
                          >
                            <MessageCircle className="h-4 w-4" />
                            <span>Open WhatsApp</span>
                          </a>
                          <button
                            type="button"
                            onClick={() => void handleMarkSent(c)}
                            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            <CheckCircle2 className="h-4 w-4 text-emerald-700" />
                            <span>Mark as Sent</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Reminder History */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200">
              <h2 className="text-base font-semibold text-slate-900">Reminder History</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                  <tr>
                    <th className="py-2.5 px-4">Sent At</th>
                    <th className="py-2.5 px-4">Customer</th>
                    <th className="py-2.5 px-4 text-right">Due Amount</th>
                    <th className="py-2.5 px-4">Message</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {history.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-500">
                        No reminders logged yet.
                      </td>
                    </tr>
                  ) : (
                    history.map((h) => (
                      <tr key={h.id}>
                        <td className="py-2.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                          {formatDateTime(h.sentAt)}
                        </td>
                        <td className="py-2.5 px-4 font-medium text-slate-900 whitespace-nowrap">
                          {h.customerName}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono-num font-semibold text-amber-700">
                          {formatINR(h.amountDue)}
                        </td>
                        <td className="py-2.5 px-4 text-xs text-slate-600 max-w-md truncate">
                          {h.messageText}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
