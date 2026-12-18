import { db } from '../db/index.ts';
import { auditLogs, shopSettings } from '../db/schema.ts';

export type PermissionKey =
  | 'canBill'
  | 'canViewSales'
  | 'canManageInventory'
  | 'canViewCustomers'
  | 'canManageCustomers'
  | 'canViewPurchases'
  | 'canManagePurchases'
  | 'canViewExpenses'
  | 'canManageExpenses'
  | 'canViewReports'
  | 'canOverridePrice'
  | 'canEditTransactions';

export type UserPermissions = Record<PermissionKey, boolean>;

export const ALL_PERMISSION_KEYS: PermissionKey[] = [
  'canBill',
  'canViewSales',
  'canManageInventory',
  'canViewCustomers',
  'canManageCustomers',
  'canViewPurchases',
  'canManagePurchases',
  'canViewExpenses',
  'canManageExpenses',
  'canViewReports',
  'canOverridePrice',
  'canEditTransactions',
];

export const ADMIN_PERMISSIONS: UserPermissions = {
  canBill: true,
  canViewSales: true,
  canManageInventory: true,
  canViewCustomers: true,
  canManageCustomers: true,
  canViewPurchases: true,
  canManagePurchases: true,
  canViewExpenses: true,
  canManageExpenses: true,
  canViewReports: true,
  canOverridePrice: true,
  canEditTransactions: true,
};

export const DEFAULT_STAFF_PERMISSIONS: UserPermissions = {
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

export function parseUserPermissions(role: string, permissionsJson?: string | null): UserPermissions {
  if (role === 'admin') {
    return { ...ADMIN_PERMISSIONS };
  }
  const merged: UserPermissions = { ...DEFAULT_STAFF_PERMISSIONS };
  if (!permissionsJson) return merged;
  try {
    const parsed = JSON.parse(permissionsJson);
    if (parsed && typeof parsed === 'object') {
      for (const key of ALL_PERMISSION_KEYS) {
        if (typeof parsed[key] === 'boolean') {
          merged[key] = parsed[key];
        }
      }
    }
  } catch {
    return merged;
  }
  return merged;
}

export function sanitizePermissionsInput(
  raw: unknown,
  fallback: UserPermissions = DEFAULT_STAFF_PERMISSIONS
): UserPermissions {
  const result: UserPermissions = { ...fallback };
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const key of ALL_PERMISSION_KEYS) {
      if (typeof obj[key] === 'boolean') {
        result[key] = obj[key];
      }
    }
  }
  return result;
}

export function toNum(val: unknown, fallback = 0): number {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function toMoneyStr(val: number): string {
  return (Math.round(val * 100) / 100).toFixed(2);
}

export function toQtyStr(val: number): string {
  return (Math.round(val * 1000) / 1000).toFixed(3);
}

export function roundMoney(val: number): number {
  return Math.round(val * 100) / 100;
}

export const IST_TIMEZONE = 'Asia/Kolkata';

export function toIstDateStr(d: Date): string {
  return new Date(d.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function todayIsoDate(now: Date = new Date()): string {
  return toIstDateStr(now);
}

export function toIstYearMonth(d: Date): string {
  return toIstDateStr(d).slice(0, 7);
}

export function addDaysToIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

export function getIstMonthSequence(
  anchorIsoDate: string,
  monthsBack: number
): Array<{ month: string; startIso: string; label: string }> {
  const [y, m] = anchorIsoDate.slice(0, 7).split('-').map(Number);
  const result: Array<{ month: string; startIso: string; label: string }> = [];
  for (let offset = monthsBack - 1; offset >= 0; offset--) {
    const totalMonths = y * 12 + (m - 1) - offset;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = (totalMonths % 12) + 1;
    const ym = `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
    const label = new Date(Date.UTC(targetYear, targetMonth - 1, 1, 12, 0, 0)).toLocaleDateString(
      'en-IN',
      { month: 'short', year: '2-digit', timeZone: IST_TIMEZONE }
    );
    result.push({ month: ym, startIso: `${ym}-01`, label });
  }
  return result;
}

export function formatIstDayLabel(isoDate: string): string {
  return new Date(`${isoDate}T12:00:00+05:30`).toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    timeZone: IST_TIMEZONE,
  });
}

export function getProductExpiryFlags(
  expiryDate: string | null | undefined,
  todayIst: string = todayIsoDate(),
  windowDays = 30
): { isExpired: boolean; isExpiringSoon: boolean } {
  if (!expiryDate) {
    return { isExpired: false, isExpiringSoon: false };
  }
  const soonStr = addDaysToIsoDate(todayIst, windowDays);
  return {
    isExpired: expiryDate < todayIst,
    isExpiringSoon: expiryDate <= soonStr,
  };
}

export function istDateBounds(dateStr: string): { start: Date; end: Date } {
  const start = new Date(`${dateStr}T00:00:00+05:30`);
  const end = new Date(`${dateStr}T23:59:59.999+05:30`);
  return { start, end };
}

export function validateIndianPhone(raw: unknown, required = true): string {
  const str = typeof raw === 'string' ? raw.trim() : '';
  if (!str) {
    if (required) throw new HttpError(400, 'Mobile number is required');
    return '';
  }
  const stripped = str.replace(/[\s\-()]/g, '');
  const normalized = stripped.startsWith('+91')
    ? stripped.slice(3)
    : stripped.startsWith('91') && stripped.length === 12
      ? stripped.slice(2)
      : stripped.startsWith('0') && stripped.length === 11
        ? stripped.slice(1)
        : stripped;

  if (!/^[6-9]\d{9}$/.test(normalized)) {
    throw new HttpError(
      400,
      'Please enter a valid 10-digit Indian mobile number (starting with 6, 7, 8, or 9)'
    );
  }
  return normalized;
}

export function validateIsoDate(raw: unknown, fieldLabel = 'Date'): string | null {
  if (raw === null || raw === undefined) return null;
  const str = typeof raw === 'string' ? raw.trim() : '';
  if (!str) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw new HttpError(400, `${fieldLabel} must be in YYYY-MM-DD format`);
  }
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== m ||
    dt.getUTCDate() !== d
  ) {
    throw new HttpError(400, `${fieldLabel} is not a valid calendar date`);
  }
  return str;
}

export function validateDateRange(
  fromRaw: unknown,
  toRaw: unknown,
  defaultDaysBack = 29,
  now: Date = new Date()
): { from: string; to: string } {
  const today = todayIsoDate(now);
  const defaultFrom = addDaysToIsoDate(today, -defaultDaysBack);
  const from = validateIsoDate(fromRaw, 'From date') ?? defaultFrom;
  const to = validateIsoDate(toRaw, 'To date') ?? today;

  if (from > to) {
    throw new HttpError(400, 'From date cannot be later than To date', 'INVALID_DATE_RANGE');
  }

  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  const diffDays = Math.round((toMs - fromMs) / 86_400_000);
  if (diffDays > 3660) {
    throw new HttpError(400, 'Date range cannot exceed 10 years', 'INVALID_DATE_RANGE');
  }

  return { from, to };
}

export function normalizeBarcode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function serializeAuditPayload(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  return JSON.stringify(val);
}

export async function logAudit(
  executor: Pick<typeof db, 'insert'>,
  params: {
    userId?: number | null;
    userEmail?: string;
    action: string;
    entityType: string;
    entityId?: string | number;
    details?: unknown;
    oldValues?: unknown;
    newValues?: unknown;
    reason?: string;
  }
): Promise<void> {
  // Intentionally do NOT catch errors: failed audit writes inside a transaction must roll back the entire operation.
  await executor.insert(auditLogs).values({
    userId: params.userId ?? null,
    userEmail: params.userEmail ?? '',
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId !== undefined ? String(params.entityId) : '',
    details: serializeAuditPayload(params.details),
    oldValues: serializeAuditPayload(params.oldValues),
    newValues: serializeAuditPayload(params.newValues),
    reason: typeof params.reason === 'string' ? params.reason.trim() : '',
  });
}

export async function getOrCreateShopSettings() {
  const rows = await db.select().from(shopSettings).limit(1);
  if (rows.length > 0) return rows[0];
  const inserted = await db
    .insert(shopSettings)
    .values({
      shopName: 'Coco Smart Store',
      ownerName: 'Shop Owner',
      preferredReminderDay: 'Sunday',
    })
    .returning();
  return inserted[0];
}

export function handleRouteError(
  res: { status: (code: number) => { json: (body: unknown) => void } },
  context: string,
  error: unknown
) {
  console.error(`${context}:`, error);
  if (error instanceof HttpError) {
    res.status(error.status).json({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
    return;
  }
  res.status(500).json({ error: 'Unable to complete the request. Please try again.' });
}

export function parseStrictNumber(
  raw: unknown,
  fieldLabel: string,
  opts: {
    required?: boolean;
    defaultValue?: number;
    min?: number;
    max?: number;
    gtZero?: boolean;
  } = {}
): number {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    if (opts.required || opts.defaultValue === undefined) {
      throw new HttpError(400, `${fieldLabel} is required`);
    }
    return opts.defaultValue;
  }

  if (typeof raw === 'boolean' || typeof raw === 'object') {
    throw new HttpError(400, `${fieldLabel} must be a valid finite number`);
  }

  if (typeof raw === 'string' && !/^[-+]?(\d+(\.\d+)?|\.\d+)$/.test(raw.trim())) {
    throw new HttpError(400, `${fieldLabel} must be a valid finite number`);
  }

  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) {
    throw new HttpError(400, `${fieldLabel} must be a valid finite number`);
  }
  if (opts.min !== undefined && num < opts.min) {
    throw new HttpError(400, `${fieldLabel} cannot be less than ${opts.min}`);
  }
  if (opts.gtZero && num <= 0) {
    throw new HttpError(400, `${fieldLabel} must be greater than zero`);
  }
  if (opts.max !== undefined && num > opts.max) {
    throw new HttpError(400, `${fieldLabel} exceeds maximum allowed value`);
  }
  return num;
}

export function getPgErrorInfo(error: unknown): {
  code?: string;
  constraint?: string;
  detail?: string;
  message?: string;
} {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const obj = current as {
      code?: unknown;
      constraint?: unknown;
      detail?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (typeof obj.code === 'string' && obj.code.length > 0) {
      return {
        code: obj.code,
        constraint: typeof obj.constraint === 'string' ? obj.constraint : undefined,
        detail: typeof obj.detail === 'string' ? obj.detail : undefined,
        message: typeof obj.message === 'string' ? obj.message : undefined,
      };
    }
    current = obj.cause;
  }
  return {};
}

export class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
