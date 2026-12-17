import { formatINR } from '../utils/format.ts';

interface WeeklyPoint {
  date: string;
  label: string;
  cashUpi: number;
  credit: number;
  total: number;
}

interface MonthlyPoint {
  month: string;
  label: string;
  sales: number;
  expenses: number;
}

export function WeeklySalesChart({ data }: { data: WeeklyPoint[] }) {
  const maxVal = Math.max(100, ...data.map((d) => d.total));

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-xs text-slate-500">
        <span>Last 7 days revenue breakdown</span>
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-emerald-600 inline-block" />
            Cash & UPI
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-amber-500 inline-block" />
            Credit (Udhaar)
          </span>
        </div>
      </div>
      <div className="grid grid-cols-7 gap-2 pt-2 items-end h-48 border-b border-slate-200 pb-2">
        {data.map((d) => {
          const totalPct = Math.round((d.total / maxVal) * 100);
          const cashPct = d.total > 0 ? (d.cashUpi / d.total) * totalPct : 0;
          const creditPct = d.total > 0 ? (d.credit / d.total) * totalPct : 0;
          return (
            <div key={d.date} className="flex flex-col items-center justify-end h-full group relative">
              <div className="text-[11px] font-mono-num text-slate-600 mb-1 opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap">
                {formatINR(d.total, 0)}
              </div>
              <div className="w-full max-w-[34px] flex flex-col justify-end h-36 bg-slate-100 rounded-t-md overflow-hidden">
                {creditPct > 0 && (
                  <div
                    style={{ height: `${creditPct}%` }}
                    className="w-full bg-amber-500 transition-all"
                    title={`Credit: ${formatINR(d.credit, 0)}`}
                  />
                )}
                {cashPct > 0 && (
                  <div
                    style={{ height: `${cashPct}%` }}
                    className="w-full bg-emerald-600 transition-all"
                    title={`Cash/UPI: ${formatINR(d.cashUpi, 0)}`}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-7 gap-2 text-center">
        {data.map((d) => (
          <div key={d.date} className="text-[11px] text-slate-600 truncate">
            {d.label}
          </div>
        ))}
      </div>
    </div>
  );
}

export function MonthlySalesChart({ data }: { data: MonthlyPoint[] }) {
  const maxVal = Math.max(100, ...data.map((d) => Math.max(d.sales, d.expenses)));

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-xs text-slate-500">
        <span>6-month sales vs expenses</span>
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-blue-800 inline-block" />
            Sales
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-rose-500 inline-block" />
            Expenses
          </span>
        </div>
      </div>
      <div className="grid grid-cols-6 gap-3 pt-2 items-end h-48 border-b border-slate-200 pb-2">
        {data.map((m) => {
          const salesPct = Math.round((m.sales / maxVal) * 100);
          const expPct = Math.round((m.expenses / maxVal) * 100);
          return (
            <div key={m.month} className="flex flex-col items-center justify-end h-full group">
              <div className="text-[11px] font-mono-num text-slate-600 mb-1 opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap">
                {formatINR(m.sales, 0)}
              </div>
              <div className="flex items-end gap-1 h-36 w-full justify-center">
                <div
                  style={{ height: `${Math.max(salesPct, m.sales > 0 ? 4 : 0)}%` }}
                  className="w-4 bg-blue-800 rounded-t-sm transition-all"
                  title={`Sales: ${formatINR(m.sales, 0)}`}
                />
                <div
                  style={{ height: `${Math.max(expPct, m.expenses > 0 ? 4 : 0)}%` }}
                  className="w-4 bg-rose-500 rounded-t-sm transition-all"
                  title={`Expenses: ${formatINR(m.expenses, 0)}`}
                />
              </div>
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-6 gap-3 text-center">
        {data.map((m) => (
          <div key={m.month} className="text-[11px] text-slate-600 truncate">
            {m.label}
          </div>
        ))}
      </div>
    </div>
  );
}
