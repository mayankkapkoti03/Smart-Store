import { AlertTriangle, RefreshCw } from 'lucide-react';
import type { ScheduledBackupAlert } from '../types/shop.ts';
import { formatDateTime } from '../utils/format.ts';

export function ScheduledBackupWarningBanner({
  alert,
  isAdmin,
  runningBackup = false,
  onRetryBackup,
  onOpenSettings,
}: {
  alert: ScheduledBackupAlert | null | undefined;
  isAdmin: boolean;
  runningBackup?: boolean;
  onRetryBackup?: () => void;
  onOpenSettings?: () => void;
}) {
  if (!isAdmin || !alert?.hasActiveFailure) {
    return null;
  }

  return (
    <div
      role="alert"
      data-testid="scheduled-backup-failure-banner"
      className="rounded-lg bg-rose-50 border border-rose-200 p-3.5 text-xs text-rose-900 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="h-4 w-4 text-rose-700 shrink-0 mt-0.5" />
        <div className="space-y-0.5">
          <div className="font-semibold text-rose-950">
            Latest Scheduled Backup Failed
            {alert.localBackupRetained ? ' (Local Copy Retained)' : ''}
          </div>
          {alert.failedAt && (
            <div className="text-[11px] text-rose-800 font-mono-num">
              Failed at: {formatDateTime(alert.failedAt)}
            </div>
          )}
          {alert.reason && <div className="text-rose-800">{alert.reason}</div>}
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {onOpenSettings && (
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-rose-300 bg-white hover:bg-rose-100 text-rose-900 rounded-lg cursor-pointer whitespace-nowrap"
          >
            <span>Open Backups</span>
          </button>
        )}
        {onRetryBackup && (
          <button
            type="button"
            disabled={runningBackup}
            onClick={onRetryBackup}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-rose-700 hover:bg-rose-800 disabled:opacity-60 text-white rounded-lg cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${runningBackup ? 'animate-spin' : ''}`} />
            <span>{runningBackup ? 'Retrying Backup...' : 'Retry Backup Now'}</span>
          </button>
        )}
      </div>
    </div>
  );
}
