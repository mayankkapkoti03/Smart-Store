import { useEffect, useState, type FormEvent } from 'react';
import {
  Download,
  Save,
  UserPlus,
  Database,
  ShieldCheck,
  HardDrive,
  Activity,
  CheckCircle2,
  Cloud,
  RotateCcw,
  Trash2,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import { parseApiError, readResponseJsonSafe } from '../utils/http.ts';
import { ScheduledBackupWarningBanner } from '../components/ScheduledBackupWarningBanner.tsx';
import type {
  BackupLog,
  CloudBackupStatus,
  PermissionKey,
  ScheduledBackupAlert,
  ShopSettings,
  ShopUser,
  UserPermissions,
} from '../types/shop.ts';
import { formatDateTime, todayDateInput } from '../utils/format.ts';

export { ScheduledBackupWarningBanner };

interface AuditRow {
  id: number;
  userEmail: string;
  action: string;
  entityType: string;
  entityId: string;
  details: string;
  oldValues?: string | null;
  newValues?: string | null;
  reason?: string;
  createdAt: string;
}

interface DbHealthInfo {
  status: string;
  latencyMs?: number;
  counts?: {
    users: number;
    products: number;
    customers: number;
    sales: number;
  };
  latestBackup?: BackupLog | null;
  scheduledBackupAlert?: ScheduledBackupAlert | null;
}

const PERMISSION_LABELS: Array<{ key: PermissionKey; label: string }> = [
  { key: 'canBill', label: 'POS Billing' },
  { key: 'canViewSales', label: 'View Sales History' },
  { key: 'canManageInventory', label: 'Inventory & Stock' },
  { key: 'canViewCustomers', label: 'View Customers & Reminders' },
  { key: 'canManageCustomers', label: 'Manage Customers & Udhaar' },
  { key: 'canViewPurchases', label: 'View Purchases & Suppliers' },
  { key: 'canManagePurchases', label: 'Manage Purchases & Pay' },
  { key: 'canViewExpenses', label: 'View Expenses' },
  { key: 'canManageExpenses', label: 'Add Expenses' },
  { key: 'canViewReports', label: 'Financial Reports' },
  { key: 'canOverridePrice', label: 'Override POS Price' },
  { key: 'canEditTransactions', label: 'Edit Udhaar Entries' },
];

const DEFAULT_STAFF_PERMS: UserPermissions = {
  canBill: true,
  canViewSales: false,
  canManageInventory: true,
  canViewCustomers: false,
  canManageCustomers: false,
  canViewPurchases: false,
  canManagePurchases: false,
  canViewExpenses: false,
  canManageExpenses: false,
  canViewReports: false,
  canOverridePrice: false,
  canEditTransactions: false,
};

export function SettingsPage({
  currentUser,
  onSettingsUpdated,
  onBackupAlertChanged,
}: {
  currentUser: ShopUser;
  onSettingsUpdated: (s: ShopSettings) => void;
  onBackupAlertChanged?: (alert: ScheduledBackupAlert | null) => void;
}) {
  const [settings, setSettings] = useState<ShopSettings | null>(null);
  const [users, setUsers] = useState<ShopUser[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditRow[]>([]);
  const [backups, setBackups] = useState<BackupLog[]>([]);
  const [retentionDays, setRetentionDays] = useState(90);
  const [cloudStatus, setCloudStatus] = useState<CloudBackupStatus | null>(null);
  const [lastSuccessfulBackup, setLastSuccessfulBackup] = useState<BackupLog | null>(null);
  const [latestBackup, setLatestBackup] = useState<BackupLog | null>(null);
  const [scheduledBackupAlert, setScheduledBackupAlert] = useState<ScheduledBackupAlert | null>(
    null
  );
  const [backupStorageInfo, setBackupStorageInfo] = useState<{
    provider?: string;
    storageMode: string;
    isCustomPersistentDir: boolean;
    cloudBucketConfigured: boolean;
    cloudBucket?: string;
    warning: string | null;
  } | null>(null);
  const [dbHealth, setDbHealth] = useState<DbHealthInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  // Settings form
  const [shopName, setShopName] = useState('Coco Smart Store');
  const [ownerName, setOwnerName] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [gstin, setGstin] = useState('');
  const [preferredReminderDay, setPreferredReminderDay] = useState('Sunday');
  const [whatsappTemplate, setWhatsappTemplate] = useState('');

  // Invite staff form
  const [staffEmail, setStaffEmail] = useState('');
  const [staffName, setStaffName] = useState('');
  const [staffRole, setStaffRole] = useState<'staff' | 'admin'>('staff');
  const [staffPerms, setStaffPerms] = useState<UserPermissions>(DEFAULT_STAFF_PERMS);
  const [saving, setSaving] = useState(false);
  const [runningBackup, setRunningBackup] = useState(false);
  const [refreshingBackups, setRefreshingBackups] = useState(false);

  // Restore confirmation dialog state
  const [restoreTarget, setRestoreTarget] = useState<BackupLog | null>(null);
  const [restoreConfirmInput, setRestoreConfirmInput] = useState('');
  const [restoreAcknowledged, setRestoreAcknowledged] = useState(false);
  const [restoringBackup, setRestoringBackup] = useState(false);
  const [deletingBackupId, setDeletingBackupId] = useState<number | null>(null);
  const [deleteBackupTarget, setDeleteBackupTarget] = useState<BackupLog | null>(null);

  const isAdmin = currentUser.role === 'admin';

  async function loadSettings() {
    setLoading(true);
    setError('');
    try {
      const healthPromise = authFetch('/api/health/db');
      if (!isAdmin) {
        const healthRes = await healthPromise;
        if (healthRes.ok) setDbHealth(await healthRes.json());
        setLoading(false);
        return;
      }

      const [res, healthRes] = await Promise.all([authFetch('/api/settings'), healthPromise]);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load settings');
      const s: ShopSettings = json.settings;
      setSettings(s);
      setShopName(s.shopName);
      setOwnerName(s.ownerName);
      setPhone(s.phone);
      setAddress(s.address);
      setGstin(s.gstin);
      setPreferredReminderDay(s.preferredReminderDay);
      setWhatsappTemplate(s.whatsappTemplate);
      setUsers(json.users ?? []);
      setAuditLogs(json.auditLogs ?? []);
      setBackups(json.backups ?? []);
      setCloudStatus(json.cloudStatus ?? null);
      setLastSuccessfulBackup(json.lastSuccessfulBackup ?? null);
      setLatestBackup(json.latestBackup ?? null);
      const nextAlert: ScheduledBackupAlert | null = json.scheduledBackupAlert ?? null;
      setScheduledBackupAlert(nextAlert);
      onBackupAlertChanged?.(nextAlert);
      if (json.backupRetentionDays) setRetentionDays(json.backupRetentionDays);
      if (json.backupStorageInfo) setBackupStorageInfo(json.backupStorageInfo);

      if (healthRes.ok) {
        const healthJson: DbHealthInfo = await healthRes.json();
        setDbHealth(healthJson);
        if (!json.scheduledBackupAlert && healthJson.scheduledBackupAlert) {
          setScheduledBackupAlert(healthJson.scheduledBackupAlert);
          onBackupAlertChanged?.(healthJson.scheduledBackupAlert);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load settings');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadSettings();
  }, []);

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const res = await authFetch('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          shopName,
          ownerName,
          phone,
          address,
          gstin,
          preferredReminderDay,
          whatsappTemplate,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to save settings');
      setSettings(json.settings);
      onSettingsUpdated(json.settings);
      setMessage('Shop settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  }

  async function handleInviteUser(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const res = await authFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          email: staffEmail,
          name: staffName,
          role: staffRole,
          permissions: staffRole === 'admin' ? undefined : staffPerms,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to add user');
      setStaffEmail('');
      setStaffName('');
      setStaffPerms(DEFAULT_STAFF_PERMS);
      setMessage('Family / staff member invited successfully.');
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add user');
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdateUser(
    u: ShopUser,
    patch: { role?: string; isActive?: boolean; permissions?: UserPermissions }
  ) {
    setError('');
    setMessage('');
    try {
      const res = await authFetch(`/api/users/${u.id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to update user');
      setMessage(`Updated access for ${u.email}.`);
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update user');
    }
  }

  async function handleRefreshBackupStatus() {
    setRefreshingBackups(true);
    setError('');
    try {
      const res = await authFetch('/api/backups');
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to check backup status');
      setBackups(json.backups ?? []);
      setCloudStatus(json.cloudStatus ?? null);
      setLastSuccessfulBackup(json.lastSuccessfulBackup ?? null);
      setLatestBackup(json.latestBackup ?? null);
      const refreshedAlert: ScheduledBackupAlert | null = json.scheduledBackupAlert ?? null;
      setScheduledBackupAlert(refreshedAlert);
      onBackupAlertChanged?.(refreshedAlert);
      if (json.retentionDays) setRetentionDays(json.retentionDays);
      if (json.backupStorageInfo) setBackupStorageInfo(json.backupStorageInfo);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh backup status');
    } finally {
      setRefreshingBackups(false);
    }
  }

  async function handleRunServerBackup() {
    setRunningBackup(true);
    setError('');
    setMessage('');
    try {
      const res = await authFetch('/api/backups/run', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) {
        await handleRefreshBackupStatus();
        throw new Error(json.error || 'Failed to run database backup');
      }
      const cloudNote = json.backup?.cloud?.verified
        ? ` and uploaded to Supabase Storage (${json.backup.cloud.bucket})`
        : ' (local copy verified)';
      setMessage(
        `Backup ${json.backup?.fileName || ''} created with SHA-256 verification${cloudNote}.`
      );
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup failed');
    } finally {
      setRunningBackup(false);
    }
  }

  async function handleDownloadStoredBackup(backup: BackupLog) {
    setError('');
    try {
      const res = await authFetch(`/api/backups/${backup.id}/download`);
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || 'Failed to download backup file');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = backup.fileName || `coco-backup-${backup.id}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setMessage(`Downloaded ${backup.fileName}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup download failed');
    }
  }

  async function handleVerifyBackup(backupId: number) {
    setError('');
    setMessage('');
    try {
      const res = await authFetch(`/api/backups/${backupId}/verify-restore`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Verification failed');
      if (json.checksumValid && json.integrityValid) {
        setMessage(
          `Backup ${json.fileName} (${json.source === 'supabase' ? 'Supabase Storage' : 'Local'}) passed SHA-256 checksum and integrity verification.`
        );
      } else {
        setError(`Backup integrity warning: ${(json.errors ?? []).join('; ')}`);
      }
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup verification failed');
    }
  }

  async function handleConfirmRestore(e: FormEvent) {
    e.preventDefault();
    if (!restoreTarget) return;
    setRestoringBackup(true);
    setError('');
    setMessage('');
    try {
      const res = await authFetch(`/api/backups/${restoreTarget.id}/restore`, {
        method: 'POST',
        body: JSON.stringify({
          confirmRestore: restoreAcknowledged,
          confirmFileName: restoreConfirmInput.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Database restore failed');
      setMessage(
        `Database restored from ${json.restoredFileName}. Safety backup created first: ${json.safetyBackup?.fileName || 'saved'}.`
      );
      setRestoreTarget(null);
      setRestoreConfirmInput('');
      setRestoreAcknowledged(false);
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Database restore failed');
    } finally {
      setRestoringBackup(false);
    }
  }

  async function handleDeleteBackup(backup: BackupLog) {
    setDeletingBackupId(backup.id);
    setError('');
    setMessage('');
    try {
      const res = await authFetch(`/api/backups/${backup.id}`, { method: 'DELETE' });
      if (!res.ok) {
        await handleRefreshBackupStatus();
        throw new Error(await parseApiError(res, 'Failed to delete backup'));
      }
      const json = await readResponseJsonSafe<{ alreadyDeleted?: boolean }>(
        res,
        'Failed to delete backup'
      );
      setDeleteBackupTarget(null);
      setMessage(
        json.alreadyDeleted
          ? `Backup ${backup.fileName} was already deleted.`
          : `Deleted backup ${backup.fileName}.`
      );
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete backup');
    } finally {
      setDeletingBackupId(null);
    }
  }

  async function handleDownloadLiveExport() {
    setError('');
    try {
      const res = await authFetch('/api/backup');
      if (!res.ok) throw new Error('Failed to export database backup');
      const json = await res.json();
      const blob = new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `coco-smart-store-backup-${todayDateInput()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setMessage('Live database JSON export downloaded.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup export failed');
    }
  }

  async function handleSeedSample() {
    setError('');
    setMessage('');
    try {
      const res = await authFetch('/api/seed-sample-data', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not load sample data');
      setMessage('Sample Indian retail store data loaded.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sample data load failed');
    }
  }

  if (loading) {
    return (
      <div className="p-8 text-center text-sm text-slate-500 bg-white border border-slate-200 rounded-xl">
        Loading settings & security...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Settings & Security</h1>
        <p className="text-sm text-slate-500 mt-0.5">
          Signed in as <span className="font-medium text-slate-700">{currentUser.email}</span> · Role:{' '}
          <span className="font-semibold uppercase text-blue-900">{currentUser.role}</span>
        </p>
      </div>

      {message && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {message}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {/* Database Health Card (visible to all authenticated family members) */}
      {dbHealth && (
        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="h-9 w-9 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center shrink-0">
              <Activity className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-900">
                Database Health: <span className="text-emerald-700 uppercase">{dbHealth.status}</span>
              </div>
              {isAdmin && dbHealth.counts && typeof dbHealth.latencyMs === 'number' ? (
                <div className="text-xs text-slate-500 font-mono-num mt-0.5">
                  Latency: {dbHealth.latencyMs}ms · {dbHealth.counts.products} products ·{' '}
                  {dbHealth.counts.customers} customers · {dbHealth.counts.sales} bills
                </div>
              ) : (
                <div className="text-xs text-slate-500 mt-0.5">
                  Database connection verified
                </div>
              )}
            </div>
          </div>
          {isAdmin && dbHealth.latestBackup && (
            <div className="text-xs text-slate-500 font-mono-num">
              Latest backup: {formatDateTime(dbHealth.latestBackup.createdAt)}
            </div>
          )}
        </div>
      )}

      {!isAdmin ? (
        <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-3">
          <div className="flex items-center gap-2 font-semibold text-slate-900">
            <ShieldCheck className="h-4 w-4 text-blue-800" />
            <span>Your Assigned Permissions</span>
          </div>
          <p className="text-xs text-slate-500">
            Shop profile, user accounts, database backups, and audit logs are managed exclusively by the Shop Admin.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2">
            {PERMISSION_LABELS.map((p) => {
              const allowed = currentUser.permissions?.[p.key] === true;
              return (
                <div
                  key={p.key}
                  className={`px-3 py-2 rounded-lg border text-xs font-medium ${
                    allowed
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : 'border-slate-200 bg-slate-50 text-slate-400'
                  }`}
                >
                  {allowed ? '✓ ' : '✕ '}
                  {p.label}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <>
          {/* Shop Profile & WhatsApp Template */}
          {settings && (
            <div className="bg-white border border-slate-200 rounded-xl p-6">
              <h2 className="text-base font-semibold text-slate-900 mb-4">
                Shop Profile & Reminders
              </h2>
              <form onSubmit={handleSaveSettings} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Shop Name
                    </label>
                    <input
                      value={shopName}
                      onChange={(e) => setShopName(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Owner Name
                    </label>
                    <input
                      value={ownerName}
                      onChange={(e) => setOwnerName(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Shop Phone
                    </label>
                    <input
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      GSTIN (Optional)
                    </label>
                    <input
                      value={gstin}
                      onChange={(e) => setGstin(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Shop Address
                    </label>
                    <input
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      WhatsApp Reminder Message Template (use {'{name}'}, {'{shop}'},{' '}
                      {'{amount}'})
                    </label>
                    <textarea
                      rows={2}
                      value={whatsappTemplate}
                      onChange={(e) => setWhatsappTemplate(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer"
                >
                  <Save className="h-4 w-4" />
                  <span>{saving ? 'Saving...' : 'Save Settings'}</span>
                </button>
              </form>
            </div>
          )}

          {/* Staff & Granular Permissions Management */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Family & Staff Accounts (Granular RBAC)
              </h2>
              <p className="text-xs text-slate-500">
                Only explicitly invited Google emails can sign in. Assign Admin or customize Staff permissions below.
              </p>
            </div>

            <form onSubmit={handleInviteUser} className="space-y-3 bg-slate-50 border border-slate-200 rounded-xl p-4">
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <input
                  required
                  type="email"
                  value={staffEmail}
                  onChange={(e) => setStaffEmail(e.target.value)}
                  placeholder="family.member@gmail.com"
                  className="px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                />
                <input
                  value={staffName}
                  onChange={(e) => setStaffName(e.target.value)}
                  placeholder="Full Name"
                  className="px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                />
                <select
                  value={staffRole}
                  onChange={(e) => setStaffRole(e.target.value as 'staff' | 'admin')}
                  className="px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                >
                  <option value="staff">Staff (Custom Permissions)</option>
                  <option value="admin">Admin (Full Access)</option>
                </select>
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
                >
                  <UserPlus className="h-4 w-4" />
                  <span>Invite Account</span>
                </button>
              </div>

              {staffRole === 'staff' && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-200">
                  {PERMISSION_LABELS.map((perm) => (
                    <label
                      key={perm.key}
                      className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={staffPerms[perm.key]}
                        onChange={(e) =>
                          setStaffPerms((prev) => ({ ...prev, [perm.key]: e.target.checked }))
                        }
                        className="rounded border-slate-300"
                      />
                      <span>{perm.label}</span>
                    </label>
                  ))}
                </div>
              )}
            </form>

            <div className="space-y-3">
              {users.map((u) => {
                const perms = u.permissions ?? DEFAULT_STAFF_PERMS;
                return (
                  <div
                    key={u.id}
                    className="border border-slate-200 rounded-xl p-4 space-y-3"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-slate-900">{u.name}</span>
                          <span className="text-[11px] font-semibold uppercase px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                            {u.role}
                          </span>
                          <span
                            className={`text-xs font-medium ${
                              u.isActive ? 'text-emerald-700' : 'text-rose-700'
                            }`}
                          >
                            {u.isActive ? 'Active' : 'Disabled'}
                          </span>
                        </div>
                        <div className="text-xs text-slate-500">{u.email}</div>
                      </div>

                      {u.id !== currentUser.id && (
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            onClick={() =>
                              void handleUpdateUser(u, {
                                role: u.role === 'admin' ? 'staff' : 'admin',
                              })
                            }
                            className="px-2.5 py-1 text-xs border border-slate-200 rounded hover:bg-slate-50 cursor-pointer"
                          >
                            Make {u.role === 'admin' ? 'Staff' : 'Admin'}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void handleUpdateUser(u, { isActive: !u.isActive })
                            }
                            className="px-2.5 py-1 text-xs border border-slate-200 rounded hover:bg-slate-50 cursor-pointer"
                          >
                            {u.isActive ? 'Disable' : 'Enable'}
                          </button>
                        </div>
                      )}
                    </div>

                    {u.role !== 'admin' && (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-100">
                        {PERMISSION_LABELS.map((perm) => (
                          <label
                            key={perm.key}
                            className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={perms[perm.key] === true}
                              onChange={(e) =>
                                void handleUpdateUser(u, {
                                  permissions: { ...perms, [perm.key]: e.target.checked },
                                })
                              }
                              className="rounded border-slate-300"
                            />
                            <span>{perm.label}</span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Database Backups, Supabase Cloud Storage & Recovery */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Cloud className="h-4 w-4 text-blue-800" />
                  <span>Cloud &amp; Database Backups (Supabase Storage)</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Daily automated backups + manual snapshots with SHA-256 verification. Retention: {retentionDays} days (last verified backup always protected).
                </p>
              </div>
              <div className="flex flex-wrap gap-2 shrink-0">
                <button
                  type="button"
                  disabled={refreshingBackups}
                  onClick={() => void handleRefreshBackupStatus()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-lg cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshingBackups ? 'animate-spin' : ''}`} />
                  <span>Check Cloud</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleSeedSample()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-lg cursor-pointer"
                >
                  <Database className="h-4 w-4" />
                  <span>Load Sample Data</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadLiveExport()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-lg cursor-pointer"
                >
                  <Download className="h-4 w-4" />
                  <span>Export Live JSON</span>
                </button>
                <button
                  type="button"
                  disabled={runningBackup}
                  onClick={() => void handleRunServerBackup()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-emerald-700 hover:bg-emerald-600 disabled:opacity-60 text-white rounded-lg cursor-pointer"
                >
                  <HardDrive className="h-4 w-4" />
                  <span>{runningBackup ? 'Backing Up...' : 'Manual Backup'}</span>
                </button>
              </div>
            </div>

            {/* Cloud Storage Status Cards */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
                  Cloud Backup Provider
                </div>
                <div className="text-sm font-semibold text-slate-900 mt-1">
                  {cloudStatus?.provider ?? 'Supabase Storage'}
                </div>
                <div className="text-xs text-slate-500 mt-0.5 font-mono-num">
                  Bucket: {cloudStatus?.bucket || backupStorageInfo?.cloudBucket || (loading ? 'Loading...' : 'Unavailable')}
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
                  Cloud Connection Status
                </div>
                <div className="mt-1 flex items-center gap-2">
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold ${
                      cloudStatus?.status === 'connected' && cloudStatus.isPrivate === true
                        ? 'bg-emerald-100 text-emerald-800'
                        : cloudStatus?.status === 'error'
                          ? 'bg-rose-100 text-rose-800'
                          : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {cloudStatus?.status === 'connected' && cloudStatus.isPrivate === true
                      ? 'Connected (Private Verified)'
                      : cloudStatus?.status === 'error'
                        ? cloudStatus.isPrivate === false
                          ? 'Blocked: Public Bucket'
                          : 'Privacy / Connection Error'
                        : 'Not Configured'}
                  </span>
                </div>
                <div className="text-xs text-slate-500 mt-1">
                  {cloudStatus?.cloudBackupCount !== null && cloudStatus?.cloudBackupCount !== undefined
                    ? `${cloudStatus.cloudBackupCount} snapshot(s) in cloud`
                    : 'Local backup fallback active'}
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
                  Last Successful Backup
                </div>
                <div className="text-sm font-semibold text-slate-900 mt-1 font-mono-num">
                  {lastSuccessfulBackup ? formatDateTime(lastSuccessfulBackup.createdAt) : 'None yet'}
                </div>
                <div className="text-xs text-slate-500 mt-0.5 truncate">
                  {lastSuccessfulBackup ? lastSuccessfulBackup.fileName : 'Click Manual Backup to start'}
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
                  Latest Backup Status
                </div>
                <div className="mt-1">
                  {latestBackup ? (
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold uppercase ${
                        latestBackup.status === 'success'
                          ? 'bg-emerald-100 text-emerald-800'
                          : latestBackup.status === 'cloud_size_only' ||
                              latestBackup.status === 'cloud_unverified' ||
                              latestBackup.status === 'cloud_failed'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-rose-100 text-rose-800'
                      }`}
                    >
                      {latestBackup.cloudVerificationStatus === 'checksum_verified'
                        ? 'Checksum Verified'
                        : latestBackup.cloudVerificationStatus === 'size_verified'
                          ? 'Size Verified Only'
                          : latestBackup.cloudVerificationStatus === 'uploaded'
                            ? 'Uploaded (Unverified)'
                            : latestBackup.status === 'success'
                              ? 'Local Verified'
                              : latestBackup.status === 'cloud_failed'
                                ? 'Cloud Failed · Local Kept'
                                : 'Failed'}
                    </span>
                  ) : (
                    <span className="text-sm font-medium text-slate-500">No backups</span>
                  )}
                </div>
                <div className="text-xs text-slate-500 mt-1 capitalize">
                  {latestBackup ? `${latestBackup.backupType} backup` : 'Waiting for first snapshot'}
                </div>
              </div>
            </div>

            {/* Clear Scheduled / Cloud / Backup Error Banners */}
            <ScheduledBackupWarningBanner
              alert={scheduledBackupAlert}
              isAdmin={isAdmin}
              runningBackup={runningBackup}
              onRetryBackup={() => void handleRunServerBackup()}
            />

            {cloudStatus?.status === 'error' && (
              <div className="rounded-lg bg-rose-50 border border-rose-200 p-3.5 text-xs text-rose-800 flex items-start gap-2.5">
                <AlertTriangle className="h-4 w-4 text-rose-700 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">Supabase Cloud Connection Error:</span>{' '}
                  {cloudStatus.message}
                </div>
              </div>
            )}

            {latestBackup &&
              latestBackup.status !== 'success' &&
              latestBackup.errorMessage &&
              (!scheduledBackupAlert?.hasActiveFailure ||
                scheduledBackupAlert.lastFailureId !== latestBackup.id) && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 p-3.5 text-xs text-rose-800 flex items-start gap-2.5">
                  <AlertTriangle className="h-4 w-4 text-rose-700 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-semibold">Latest Backup Issue:</span>{' '}
                    {latestBackup.errorMessage}
                  </div>
                </div>
              )}

            {backupStorageInfo?.warning && (
              <div className="rounded-lg bg-amber-50 border border-amber-200 p-3.5 text-xs text-amber-800">
                <span className="font-semibold">Cloud Storage Setup Needed:</span>{' '}
                {backupStorageInfo.warning}
              </div>
            )}

            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="py-2.5 px-3 text-left">Created</th>
                    <th className="py-2.5 px-3 text-left">Filename · Type</th>
                    <th className="py-2.5 px-3 text-left">Status · Storage</th>
                    <th className="py-2.5 px-3 text-left">SHA-256</th>
                    <th className="py-2.5 px-3 text-right">Size</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {backups.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-slate-500">
                        No backups created yet. Click &ldquo;Manual Backup&rdquo; to create your first verified snapshot.
                      </td>
                    </tr>
                  ) : (
                    (() => {
                      const successCount = backups.filter((item) => item.status === 'success').length;
                      return backups.map((b) => {
                        const isLastVerified = b.status === 'success' && successCount <= 1;
                        const isDeletionInFlightOrPartial =
                          b.status === 'deleting' ||
                          b.status === 'delete_partial' ||
                          b.status === 'deleted';
                        const canReadFile =
                          !isDeletionInFlightOrPartial &&
                          (b.localAvailable ||
                            b.cloudAvailable ||
                            b.status === 'success' ||
                            b.status === 'cloud_failed' ||
                            b.status === 'cloud_size_only' ||
                            b.status === 'cloud_unverified');
                        const verificationBadgeLabel =
                          b.status === 'deleting'
                            ? 'Deleting Pending'
                            : b.status === 'delete_partial'
                              ? 'Partial Delete · Retry'
                              : b.status === 'deleted'
                                ? 'Deleted'
                                : b.cloudVerificationStatus === 'checksum_verified'
                                  ? 'Checksum Verified'
                                  : b.cloudVerificationStatus === 'size_verified'
                                    ? 'Size Verified Only'
                                    : b.cloudVerificationStatus === 'uploaded'
                                      ? 'Uploaded (Unverified)'
                                      : b.status === 'success'
                                        ? 'Local Verified'
                                        : b.status === 'cloud_failed'
                                          ? 'Cloud Failed (Local)'
                                          : b.status;
                        return (
                          <tr key={b.id}>
                            <td className="py-2.5 px-3 text-slate-500 whitespace-nowrap">
                              {formatDateTime(b.createdAt)}
                            </td>
                            <td className="py-2.5 px-3">
                              <div className="font-mono-num font-medium text-slate-900">
                                {b.fileName}
                              </div>
                              <div className="text-slate-400 uppercase">{b.backupType}</div>
                              {b.errorMessage && (
                                <div className="text-[11px] text-rose-700 mt-0.5 max-w-md">
                                  {b.errorMessage}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold uppercase ${
                                  b.status === 'success'
                                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                    : b.status === 'cloud_failed' ||
                                        b.status === 'cloud_size_only' ||
                                        b.status === 'cloud_unverified' ||
                                        b.status === 'deleting'
                                      ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                      : 'bg-rose-50 text-rose-700 border border-rose-200'
                                }`}
                              >
                                {verificationBadgeLabel}
                              </span>
                              <div className="text-[11px] text-slate-500 mt-1">
                                {b.storageLocation === 'supabase+local'
                                  ? 'Supabase + Local'
                                  : b.storageLocation === 'supabase'
                                    ? 'Supabase Cloud'
                                    : b.storageLocation === 'local'
                                      ? 'Local Disk'
                                      : 'Unavailable'}
                              </div>
                            </td>
                            <td
                              className="py-2.5 px-3 font-mono-num text-slate-500"
                              title={b.checksumSha256 || ''}
                            >
                              {b.checksumSha256 ? `${b.checksumSha256.slice(0, 12)}…` : '—'}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono-num text-slate-600 whitespace-nowrap">
                              {b.sizeBytes > 0 ? `${(b.sizeBytes / 1024).toFixed(1)} KB` : '—'}
                            </td>
                            <td className="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                              {canReadFile && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => void handleVerifyBackup(b.id)}
                                    className="inline-flex items-center gap-1 px-2 py-1 border border-slate-200 rounded hover:bg-slate-50 text-slate-700 cursor-pointer"
                                  >
                                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700" />
                                    <span>Verify</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDownloadStoredBackup(b)}
                                    className="inline-flex items-center gap-1 px-2 py-1 border border-slate-200 rounded hover:bg-slate-50 text-slate-700 cursor-pointer"
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                    <span>Download</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRestoreTarget(b);
                                      setRestoreConfirmInput('');
                                      setRestoreAcknowledged(false);
                                    }}
                                    className="inline-flex items-center gap-1 px-2 py-1 border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 rounded cursor-pointer"
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                    <span>Restore</span>
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                disabled={isLastVerified || deletingBackupId === b.id}
                                title={
                                  isLastVerified
                                    ? 'The last known-good verified backup cannot be deleted.'
                                    : b.status === 'delete_partial' || b.status === 'deleting'
                                      ? 'Retry backup deletion cleanup'
                                      : 'Delete this backup'
                                }
                                onClick={() => setDeleteBackupTarget(b)}
                                className="inline-flex items-center gap-1 px-2 py-1 border border-slate-200 rounded hover:bg-rose-50 hover:text-rose-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-600 cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                {(b.status === 'delete_partial' || b.status === 'deleting') && (
                                  <span>Retry</span>
                                )}
                              </button>
                            </td>
                          </tr>
                        );
                      });
                    })()
                  )}
                </tbody>
              </table>
            </div>

            {restoreTarget && (
              <form
                onSubmit={handleConfirmRestore}
                className="rounded-xl border-2 border-amber-300 bg-amber-50 p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="h-5 w-5 text-amber-800 shrink-0 mt-0.5" />
                    <div>
                      <div className="text-sm font-semibold text-amber-950">
                        Confirm Admin Database Restore
                      </div>
                      <p className="text-xs text-amber-900 mt-0.5">
                        A pre-restore safety backup of your current database will be created and verified automatically before restoring{' '}
                        <code className="font-mono-num bg-white px-1.5 py-0.5 rounded border border-amber-200">
                          {restoreTarget.fileName}
                        </code>
                        .
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRestoreTarget(null)}
                    className="text-xs text-amber-900 underline cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-amber-950">
                    Type the exact backup filename to confirm restore:
                  </label>
                  <input
                    required
                    value={restoreConfirmInput}
                    onChange={(e) => setRestoreConfirmInput(e.target.value)}
                    placeholder={restoreTarget.fileName}
                    className="w-full px-3 py-2 text-xs font-mono-num border border-amber-300 rounded-lg bg-white"
                  />
                  <label className="flex items-center gap-2 text-xs text-amber-950 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={restoreAcknowledged}
                      onChange={(e) => setRestoreAcknowledged(e.target.checked)}
                      className="rounded border-amber-400"
                    />
                    <span>
                      I understand this replaces current shop records with the selected snapshot after creating a safety backup.
                    </span>
                  </label>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={
                      restoringBackup ||
                      !restoreAcknowledged ||
                      restoreConfirmInput.trim() !== restoreTarget.fileName
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-amber-800 hover:bg-amber-900 disabled:opacity-50 text-white rounded-lg cursor-pointer"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{restoringBackup ? 'Creating Safety Backup & Restoring...' : 'Confirm & Restore Database'}</span>
                  </button>
                </div>
              </form>
            )}

            <div className="rounded-lg bg-slate-50 border border-slate-200 p-3.5 text-xs text-slate-600 space-y-1">
              <div className="font-semibold text-slate-800">Safe Restoration &amp; 90-Day Retention</div>
              <p>
                Backups are verified with SHA-256 checksums and structural integrity checks before restoration. Triggering a restore automatically creates a safety backup of the current database first, and retention cleanup deletes backups older than {retentionDays} days while always preserving the last known-good verified snapshot.
              </p>
            </div>
          </div>

          {/* Audit Logs */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200">
              <h2 className="text-base font-semibold text-slate-900">Recent Audit Log</h2>
            </div>
            <div className="max-h-80 overflow-x-auto overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="py-2 px-3 text-left">Time</th>
                    <th className="py-2 px-3 text-left">User</th>
                    <th className="py-2 px-3 text-left">Action</th>
                    <th className="py-2 px-3 text-left">Entity</th>
                    <th className="py-2 px-3 text-left">Changes / Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {auditLogs.map((log) => (
                    <tr key={log.id}>
                      <td className="py-2 px-3 text-slate-500 whitespace-nowrap">
                        {formatDateTime(log.createdAt)}
                      </td>
                      <td className="py-2 px-3 text-slate-700">{log.userEmail}</td>
                      <td className="py-2 px-3 font-mono-num font-medium text-slate-900">
                        {log.action}
                      </td>
                      <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                        {log.entityType} {log.entityId ? `#${log.entityId}` : ''}
                      </td>
                      <td className="py-2 px-3 text-slate-500 max-w-md truncate">
                        {[
                          log.reason ? `Reason: ${log.reason}` : '',
                          log.oldValues ? `Old: ${log.oldValues}` : '',
                          log.newValues ? `New: ${log.newValues}` : '',
                          log.details && log.details !== '{}' ? log.details : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* Delete Backup Confirmation Modal */}
      {deleteBackupTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-backup-title"
        >
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg space-y-4">
            <div className="space-y-1">
              <h2 id="delete-backup-title" className="text-lg font-semibold text-slate-900">
                {deleteBackupTarget.status === 'delete_partial' ||
                deleteBackupTarget.status === 'deleting'
                  ? 'Retry Backup Deletion?'
                  : 'Delete Backup?'}
              </h2>
              <p className="text-sm text-slate-600">
                {deleteBackupTarget.status === 'delete_partial' ||
                deleteBackupTarget.status === 'deleting'
                  ? 'This will retry cleaning up the remaining local and cloud copies of this backup.'
                  : 'This permanently deletes the selected backup snapshot from storage. This action cannot be undone.'}
              </p>
            </div>
            <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs space-y-1">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">File</span>
                <span className="font-mono-num font-medium text-slate-900 break-all text-right">
                  {deleteBackupTarget.fileName}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Type</span>
                <span className="capitalize text-slate-900">{deleteBackupTarget.backupType}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Created</span>
                <span className="text-slate-900">
                  {formatDateTime(deleteBackupTarget.createdAt)}
                </span>
              </div>
            </div>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={deletingBackupId === deleteBackupTarget.id}
                onClick={() => setDeleteBackupTarget(null)}
                className="px-4 py-2 text-sm font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingBackupId === deleteBackupTarget.id}
                onClick={() => void handleDeleteBackup(deleteBackupTarget)}
                className="px-4 py-2 text-sm font-medium bg-rose-700 hover:bg-rose-800 text-white rounded-lg disabled:opacity-50 cursor-pointer"
              >
                {deletingBackupId === deleteBackupTarget.id
                  ? 'Deleting...'
                  : deleteBackupTarget.status === 'delete_partial' ||
                      deleteBackupTarget.status === 'deleting'
                    ? 'Retry Delete'
                    : 'Delete Backup'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
