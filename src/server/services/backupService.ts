import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, asc, count, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from 'pg';
import * as schema from '../../db/schema.ts';
import { db, pool } from '../../db/index.ts';
import {
  BACKUP_MUTATION_LOCK_KEY,
  SCHEDULED_BACKUP_LOCK_KEY,
} from '../../db/advisoryLocks.ts';
import {
  auditLogs,
  backupLogs,
  creditTransactions,
  customers,
  dailyCashClosings,
  expenses,
  paymentReminders,
  products,
  purchaseItems,
  purchases,
  reorderItems,
  saleItems,
  salePayments,
  saleRefundItems,
  saleRefunds,
  sales,
  shopSettings,
  stockMovements,
  supplierPayments,
  suppliers,
  users,
} from '../../db/schema.ts';
import {
  checkSupabaseBackupConnectionWithObjects,
  deleteBackupsFromSupabase,
  downloadBackupFromSupabase,
  getSupabaseBackupConfig,
  isSupabaseBackupConfigured,
  listSupabaseBackups,
  SupabaseUploadVerificationError,
  uploadBackupToSupabase,
  type CloudVerificationStatus,
  type SupabaseBackupObjectInfo,
  type SupabaseConnectionStatus,
  type SupabaseUploadResult,
} from '../../lib/supabase.ts';
import type { ScheduledBackupAlert } from '../../types/shop.ts';
import { HttpError, logAudit } from '../helpers.ts';

type DbExecutor = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;

export { BACKUP_MUTATION_LOCK_KEY, SCHEDULED_BACKUP_LOCK_KEY };

const SCHEDULED_FAILURE_STATUSES = [
  'failed',
  'cloud_failed',
  'cloud_size_only',
  'cloud_unverified',
] as const;

export interface BackupDeletionState {
  version: 1;
  previousStatus: string;
  localPending: boolean;
  localDeleted: boolean;
  cloudPending: boolean;
  cloudDeleted: boolean;
  triggeredByUserId: number | null;
  triggeredByEmail: string;
  localError?: string | null;
  cloudError?: string | null;
  initiatedAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface BackupDeletionHooks {
  deleteLocal?: (fileName: string) => Promise<boolean>;
  deleteCloud?: (fileNames: string[]) => Promise<number>;
  forceCloudConfigured?: boolean;
  afterIntentCommitted?: (info: {
    backupId: number;
    state: BackupDeletionState;
    readCommittedRow: () => Promise<typeof backupLogs.$inferSelect | undefined>;
  }) => Promise<void> | void;
  afterExternalDeletions?: (info: { backupId: number; state: BackupDeletionState }) => Promise<void> | void;
  beforeFinalizeDbUpdate?: (info: {
    backupId: number;
    state: BackupDeletionState;
    allDone: boolean;
  }) => Promise<void> | void;
}

export interface BackupMutationHooks {
  afterLockAcquired?: () => Promise<void> | void;
  beforeWriteOrDelete?: () => Promise<void> | void;
}

export interface RestoreDatabaseHooks {
  afterLockAcquired?: () => Promise<void> | void;
  beforeRestoreTruncate?: () => Promise<void> | void;
  beforeRestoreCommit?: () => Promise<void> | void;
}

interface BackupLockContext {
  client: PoolClient;
  lockDb: DbExecutor;
  withTx: <T>(fn: (txDb: DbExecutor) => Promise<T>) => Promise<T>;
}

async function withClientTransaction<T>(
  client: PoolClient,
  fn: (txDb: DbExecutor) => Promise<T>
): Promise<T> {
  const txDb = drizzle(client, { schema }) as unknown as DbExecutor;
  await client.query('BEGIN');
  try {
    const result = await fn(txDb);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

export async function withCrossInstanceBackupLock<T>(
  fn: (ctx: BackupLockContext) => Promise<T>,
  targetPool: Pool = pool
): Promise<T> {
  const client = await targetPool.connect();
  const lockDb = drizzle(client, { schema }) as unknown as DbExecutor;
  const withTx = <R>(txFn: (txDb: DbExecutor) => Promise<R>) =>
    withClientTransaction(client, txFn);

  let lockAcquired = false;
  try {
    await client.query(`SELECT pg_advisory_lock(${BACKUP_MUTATION_LOCK_KEY})`);
    lockAcquired = true;
    return await fn({ client, lockDb, withTx });
  } finally {
    if (lockAcquired) {
      await client
        .query(`SELECT pg_advisory_unlock(${BACKUP_MUTATION_LOCK_KEY})`)
        .catch((unlockErr) => {
          console.error('Failed to release PostgreSQL backup mutation advisory lock:', unlockErr);
        });
    }
    client.release();
  }
}

export async function withScheduledAndBackupMutationLocks<T>(
  fn: (ctx: BackupLockContext) => Promise<T>,
  targetPool: Pool = pool
): Promise<{ skippedLock: true } | { skippedLock: false; value: T }> {
  const client = await targetPool.connect();
  const lockDb = drizzle(client, { schema }) as unknown as DbExecutor;
  const withTx = <R>(txFn: (txDb: DbExecutor) => Promise<R>) =>
    withClientTransaction(client, txFn);

  let schedLockAcquired = false;
  let mutationLockAcquired = false;
  try {
    const schedRes = await client.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock(${SCHEDULED_BACKUP_LOCK_KEY}) AS acquired`
    );
    schedLockAcquired = Boolean(schedRes.rows?.[0]?.acquired);
    if (!schedLockAcquired) {
      return { skippedLock: true };
    }

    await client.query(`SELECT pg_advisory_lock(${BACKUP_MUTATION_LOCK_KEY})`);
    mutationLockAcquired = true;

    const value = await fn({ client, lockDb, withTx });
    return { skippedLock: false, value };
  } finally {
    if (mutationLockAcquired) {
      await client
        .query(`SELECT pg_advisory_unlock(${BACKUP_MUTATION_LOCK_KEY})`)
        .catch((unlockErr) => {
          console.error('Failed to release PostgreSQL backup mutation advisory lock:', unlockErr);
        });
    }
    if (schedLockAcquired) {
      await client
        .query(`SELECT pg_advisory_unlock(${SCHEDULED_BACKUP_LOCK_KEY})`)
        .catch((unlockErr) => {
          console.error('Failed to release PostgreSQL scheduled backup advisory lock:', unlockErr);
        });
    }
    client.release();
  }
}

function parseDeletionState(raw: string | null | undefined): BackupDeletionState | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<BackupDeletionState>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      version: 1,
      previousStatus: typeof parsed.previousStatus === 'string' ? parsed.previousStatus : 'success',
      localPending: Boolean(parsed.localPending),
      localDeleted: Boolean(parsed.localDeleted),
      cloudPending: Boolean(parsed.cloudPending),
      cloudDeleted: Boolean(parsed.cloudDeleted),
      triggeredByUserId:
        typeof parsed.triggeredByUserId === 'number' ? parsed.triggeredByUserId : null,
      triggeredByEmail:
        typeof parsed.triggeredByEmail === 'string' ? parsed.triggeredByEmail : 'system',
      localError: typeof parsed.localError === 'string' ? parsed.localError : null,
      cloudError: typeof parsed.cloudError === 'string' ? parsed.cloudError : null,
      initiatedAt:
        typeof parsed.initiatedAt === 'string' ? parsed.initiatedAt : new Date().toISOString(),
      updatedAt:
        typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      completedAt: typeof parsed.completedAt === 'string' ? parsed.completedAt : null,
    };
  } catch {
    return null;
  }
}

export function sanitizeBackupErrorMessage(raw: unknown): string {
  const text =
    raw instanceof Error
      ? raw.message
      : typeof raw === 'string'
        ? raw
        : typeof (raw as { message?: unknown })?.message === 'string'
          ? (raw as { message: string }).message
          : 'Backup operation failed';

  // Keep only the primary error line (drop stack frames)
  let safe = (text || 'Backup operation failed').split(/\r?\n\s*at\s+/)[0] ?? '';

  // Redact configured secrets and credential tokens
  for (const envKey of [
    'SUPABASE_SECRET_KEY',
    'DATABASE_URL',
    'FIREBASE_ADMIN_PRIVATE_KEY',
    'ADMIN_BOOTSTRAP_CODE',
  ]) {
    const val = (process.env[envKey] ?? '').trim();
    if (val) {
      safe = safe.split(val).join('[REDACTED]');
    }
  }
  safe = safe.replace(/sb_(?:secret|publishable)_[A-Za-z0-9_-]+/g, '[REDACTED]');
  safe = safe.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  safe = safe.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DB_URL]');
  safe = safe.replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@[^\s'"]+/gi, '[REDACTED_URL]');

  // Strip local/server filesystem paths while preserving backup filenames
  safe = safe.replace(
    /(?:[A-Za-z]:\\|\/(?:Users|home|app|var|tmp|etc|opt|root|usr|srv|mnt)\/)[^\s'",;)]+/g,
    (matched) => {
      const fileMatch = /(coco-backup-[a-zA-Z0-9._-]+\.json)$/.exec(matched);
      return fileMatch ? fileMatch[1] : '[server-path]';
    }
  );

  safe = safe.replace(/\s+/g, ' ').trim();
  if (!safe) return 'Backup operation failed';
  return safe.length > 280 ? `${safe.slice(0, 277)}...` : safe;
}

export class CloudBackupUploadError extends Error {
  fileName: string;
  checksumSha256: string;
  sizeBytes: number;
  rowCounts: Record<string, number>;
  localSaved: boolean;
  cloudUploaded: boolean;
  cloudSizeVerified: boolean;
  cloudChecksumVerified: boolean;
  cloudVerificationStatus: CloudVerificationStatus;

  constructor(
    message: string,
    meta: {
      fileName: string;
      checksumSha256: string;
      sizeBytes: number;
      rowCounts: Record<string, number>;
      localSaved: boolean;
      cloudUploaded?: boolean;
      cloudSizeVerified?: boolean;
      cloudChecksumVerified?: boolean;
      cloudVerificationStatus?: CloudVerificationStatus;
    }
  ) {
    super(message);
    this.name = 'CloudBackupUploadError';
    this.fileName = meta.fileName;
    this.checksumSha256 = meta.checksumSha256;
    this.sizeBytes = meta.sizeBytes;
    this.rowCounts = meta.rowCounts;
    this.localSaved = meta.localSaved;
    this.cloudUploaded = meta.cloudUploaded ?? false;
    this.cloudSizeVerified = meta.cloudSizeVerified ?? false;
    this.cloudChecksumVerified = meta.cloudChecksumVerified ?? false;
    this.cloudVerificationStatus = meta.cloudVerificationStatus ?? 'failed';
  }
}

export function getBackupDir(): string {
  const configured = (process.env['BACKUP_DIR'] ?? '').trim();
  return configured ? path.resolve(configured) : path.resolve(process.cwd(), 'backups');
}

export function getRetentionDays(): number {
  const raw = Number(process.env['BACKUP_RETENTION_DAYS'] ?? '90');
  if (!Number.isFinite(raw) || raw < 1) return 90;
  return Math.min(3650, Math.floor(raw));
}

export function getBackupStorageInfo() {
  const configuredDir = (process.env['BACKUP_DIR'] ?? '').trim();
  const supabaseCfg = getSupabaseBackupConfig();
  const isCustomPersistentDir = Boolean(configuredDir);
  const cloudBucketConfigured = supabaseCfg.configured;

  return {
    provider: 'Supabase Storage' as const,
    storageMode: cloudBucketConfigured
      ? isCustomPersistentDir
        ? 'supabase+persistent'
        : 'supabase+local'
      : isCustomPersistentDir
        ? 'persistent-directory'
        : 'local-ephemeral',
    isCustomPersistentDir,
    cloudBucketConfigured,
    cloudBucket: supabaseCfg.bucket,
    retentionDays: getRetentionDays(),
    warning: !cloudBucketConfigured
      ? 'Supabase Storage cloud backup is not configured yet (set SUPABASE_URL and SUPABASE_SECRET_KEY). Local container disk may be ephemeral across redeployments.'
      : null,
  };
}

export interface BackupPayload {
  version: number;
  exportedAt: string;
  app: string;
  rowCounts: Record<string, number>;
  data: {
    shopSettings: Array<Record<string, unknown>>;
    users: Array<Record<string, unknown>>;
    suppliers: Array<Record<string, unknown>>;
    products: Array<Record<string, unknown>>;
    stockMovements: Array<Record<string, unknown>>;
    customers: Array<Record<string, unknown>>;
    creditTransactions: Array<Record<string, unknown>>;
    paymentReminders: Array<Record<string, unknown>>;
    sales: Array<Record<string, unknown>>;
    saleItems: Array<Record<string, unknown>>;
    salePayments: Array<Record<string, unknown>>;
    saleRefunds: Array<Record<string, unknown>>;
    saleRefundItems: Array<Record<string, unknown>>;
    purchases: Array<Record<string, unknown>>;
    purchaseItems: Array<Record<string, unknown>>;
    supplierPayments: Array<Record<string, unknown>>;
    reorderItems: Array<Record<string, unknown>>;
    expenses: Array<Record<string, unknown>>;
    dailyCashClosings: Array<Record<string, unknown>>;
    auditLogs: Array<Record<string, unknown>>;
  };
}

export function resolveSafeBackupPath(fileName: string): string {
  const backupDir = getBackupDir();
  const base = path.basename(fileName);
  if (!base || base !== fileName || !/^[a-zA-Z0-9._-]+$/.test(base)) {
    throw new HttpError(400, 'Invalid backup file name');
  }
  const resolved = path.resolve(backupDir, base);
  if (!resolved.startsWith(backupDir + path.sep)) {
    throw new HttpError(400, 'Invalid backup file path');
  }
  return resolved;
}

function parseBackupTimestampMs(fileName: string, fallbackIso?: string | null): number | null {
  // Matches coco-backup-2026-12-16T17-18-48-996Z-cbeb0a.json or 2020-01-01T00-00-00-000Z
  const match = /^coco-backup-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(fileName);
  if (match) {
    const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) return ms;
  }
  if (fallbackIso) {
    const ms = Date.parse(fallbackIso);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export async function buildBackupPayload(
  executor: Pick<typeof db, 'select'> = db
): Promise<BackupPayload> {
  // Run queries sequentially when using a transaction executor (also avoids concurrent pool exhaustion)
  const settingsRows = await executor.select().from(shopSettings);
  const usersRows = await executor.select().from(users);
  const suppliersRows = await executor.select().from(suppliers);
  const productsRows = await executor.select().from(products);
  const stockRows = await executor.select().from(stockMovements);
  const customersRows = await executor.select().from(customers);
  const creditRows = await executor.select().from(creditTransactions);
  const remindersRows = await executor.select().from(paymentReminders);
  const salesRows = await executor.select().from(sales);
  const saleItemsRows = await executor.select().from(saleItems);
  const salePaymentsRows = await executor.select().from(salePayments);
  const saleRefundsRows = await executor.select().from(saleRefunds);
  const saleRefundItemsRows = await executor.select().from(saleRefundItems);
  const purchasesRows = await executor.select().from(purchases);
  const purchaseItemsRows = await executor.select().from(purchaseItems);
  const supplierPaymentsRows = await executor.select().from(supplierPayments);
  const reorderRows = await executor.select().from(reorderItems);
  const expensesRows = await executor.select().from(expenses);
  const cashClosingRows = await executor.select().from(dailyCashClosings);

  const [{ total: expectedAuditTotal }] = await executor.select({ total: count() }).from(auditLogs);
  const auditRows = await executor
    .select()
    .from(auditLogs)
    .orderBy(asc(auditLogs.id));

  if (auditRows.length !== Number(expectedAuditTotal)) {
    throw new HttpError(
      500,
      `Backup export failed completeness check: exported ${auditRows.length} of ${expectedAuditTotal} audit_logs records.`
    );
  }

  const data = {
    shopSettings: settingsRows as Array<Record<string, unknown>>,
    users: usersRows as Array<Record<string, unknown>>,
    suppliers: suppliersRows as Array<Record<string, unknown>>,
    products: productsRows as Array<Record<string, unknown>>,
    stockMovements: stockRows as Array<Record<string, unknown>>,
    customers: customersRows as Array<Record<string, unknown>>,
    creditTransactions: creditRows as Array<Record<string, unknown>>,
    paymentReminders: remindersRows as Array<Record<string, unknown>>,
    sales: salesRows as Array<Record<string, unknown>>,
    saleItems: saleItemsRows as Array<Record<string, unknown>>,
    salePayments: salePaymentsRows as Array<Record<string, unknown>>,
    saleRefunds: saleRefundsRows as Array<Record<string, unknown>>,
    saleRefundItems: saleRefundItemsRows as Array<Record<string, unknown>>,
    purchases: purchasesRows as Array<Record<string, unknown>>,
    purchaseItems: purchaseItemsRows as Array<Record<string, unknown>>,
    supplierPayments: supplierPaymentsRows as Array<Record<string, unknown>>,
    reorderItems: reorderRows as Array<Record<string, unknown>>,
    expenses: expensesRows as Array<Record<string, unknown>>,
    dailyCashClosings: cashClosingRows as Array<Record<string, unknown>>,
    auditLogs: auditRows as Array<Record<string, unknown>>,
  };

  const rowCounts: Record<string, number> = {};
  for (const [key, rows] of Object.entries(data)) {
    rowCounts[key] = rows.length;
  }

  return {
    version: 3,
    exportedAt: new Date().toISOString(),
    app: 'Coco Smart Store',
    rowCounts,
    data,
  };
}

async function isBackupCandidateVerified(
  row: { id: number; fileName: string; checksumSha256: string; status: string },
  options?: { cloudFileSet?: Set<string> }
): Promise<boolean> {
  if (row.status !== 'success') return false;
  const expectedChecksum = (row.checksumSha256 ?? '').trim();
  if (!row.fileName || !expectedChecksum) return false;

  let buffer: Buffer | null = null;
  try {
    const safePath = resolveSafeBackupPath(row.fileName);
    buffer = await fs.readFile(safePath);
  } catch {
    const shouldTryCloud =
      isSupabaseBackupConfigured() &&
      (!options?.cloudFileSet || options.cloudFileSet.has(row.fileName));
    if (shouldTryCloud) {
      try {
        buffer = await downloadBackupFromSupabase(row.fileName);
      } catch {
        return false;
      }
    }
  }

  if (!buffer) return false;
  const computedHash = crypto.createHash('sha256').update(buffer).digest('hex');
  if (computedHash !== expectedChecksum) return false;

  try {
    const payload = JSON.parse(buffer.toString('utf8')) as BackupPayload;
    const integrity = validateBackupPayloadIntegrity(payload);
    return integrity.valid;
  } catch {
    return false;
  }
}

export interface DeleteBackupResult {
  deletedBackupId: number;
  fileName: string;
  deletedFromCloud: boolean;
  deletedFromLocal: boolean;
  alreadyDeleted: boolean;
  status: 'deleted';
}

export interface PruneBackupsResult {
  localPruned: number;
  cloudPruned: number;
  totalPruned: number;
  prunedBackupIds: number[];
  failedCount: number;
  partialBackupIds: number[];
  errors: string[];
}

async function deleteLocalBackupFile(
  fileName: string,
  hooks?: BackupDeletionHooks
): Promise<boolean> {
  if (hooks?.deleteLocal) {
    return hooks.deleteLocal(fileName);
  }
  const safePath = resolveSafeBackupPath(fileName);
  try {
    await fs.unlink(safePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

async function deleteCloudBackupFile(
  fileName: string,
  hooks?: BackupDeletionHooks
): Promise<{ applicable: boolean; deleted: boolean }> {
  const cloudConfigured = hooks?.forceCloudConfigured ?? isSupabaseBackupConfigured();
  if (!cloudConfigured) {
    return { applicable: false, deleted: false };
  }
  if (hooks?.deleteCloud) {
    const removed = await hooks.deleteCloud([fileName]);
    return { applicable: true, deleted: removed > 0 };
  }
  const removed = await deleteBackupsFromSupabase([fileName]);
  return { applicable: true, deleted: removed > 0 };
}

async function executeSafeBackupDeletionLocked(
  ctx: BackupLockContext,
  params: {
    backupId: number;
    triggeredByUserId?: number | null;
    triggeredByEmail?: string;
    hooks?: BackupDeletionHooks;
  }
): Promise<DeleteBackupResult> {
  const rows = await ctx.lockDb
    .select()
    .from(backupLogs)
    .where(eq(backupLogs.id, params.backupId))
    .limit(1);

  if (rows.length === 0) {
    throw new HttpError(404, 'Backup entry not found');
  }

  const target = rows[0];

  // Idempotent no-op for already completed deletions
  if (target.status === 'deleted') {
    return {
      deletedBackupId: target.id,
      fileName: target.fileName,
      deletedFromCloud: false,
      deletedFromLocal: false,
      alreadyDeleted: true,
      status: 'deleted',
    };
  }

  const isPendingRetry = target.status === 'deleting' || target.status === 'delete_partial';
  const cloudConfiguredNow = Boolean(
    params.hooks?.forceCloudConfigured ?? isSupabaseBackupConfigured()
  );

  // Never allow deleting the last remaining genuinely verified backup.
  // Pending/partial/deleted/failed backups never count as verified protection.
  if (!isPendingRetry && target.status === 'success') {
    const otherSuccessRows = await ctx.lockDb
      .select({
        id: backupLogs.id,
        fileName: backupLogs.fileName,
        checksumSha256: backupLogs.checksumSha256,
        status: backupLogs.status,
      })
      .from(backupLogs)
      .where(and(eq(backupLogs.status, 'success'), ne(backupLogs.id, params.backupId)))
      .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id));

    let otherVerifiedExists = false;
    for (const candidate of otherSuccessRows) {
      if (await isBackupCandidateVerified(candidate)) {
        otherVerifiedExists = true;
        break;
      }
    }

    if (!otherVerifiedExists) {
      throw new HttpError(
        400,
        'Cannot delete the last verified successful backup. Ensure another verified backup exists first.',
        'LAST_VERIFIED_BACKUP_PROTECTED'
      );
    }
  }

  const nowIso = new Date().toISOString();
  const existingState = isPendingRetry ? parseDeletionState(target.deletionState) : null;
  const state: BackupDeletionState = existingState
    ? {
        ...existingState,
        localPending: existingState.localDeleted ? false : Boolean(target.fileName),
        cloudPending: existingState.cloudDeleted
          ? false
          : Boolean(target.fileName && (existingState.cloudPending || cloudConfiguredNow)),
        triggeredByUserId:
          params.triggeredByUserId ?? existingState.triggeredByUserId ?? null,
        triggeredByEmail:
          params.triggeredByEmail ?? existingState.triggeredByEmail ?? 'system',
        updatedAt: nowIso,
      }
    : {
        version: 1,
        previousStatus: target.status,
        localPending: Boolean(target.fileName),
        localDeleted: false,
        cloudPending: Boolean(target.fileName && cloudConfiguredNow),
        cloudDeleted: false,
        triggeredByUserId: params.triggeredByUserId ?? null,
        triggeredByEmail: params.triggeredByEmail ?? 'system',
        localError: null,
        cloudError: null,
        initiatedAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

  // Phase 1: Persist & COMMIT durable deletion-pending intent BEFORE touching disk or cloud storage.
  // Session PG advisory lock 904217 remains held across commit, external storage calls, and finalization.
  await ctx.withTx(async (txDb) => {
    await txDb
      .update(backupLogs)
      .set({
        status: 'deleting',
        errorMessage: 'Backup deletion in progress...',
        deletionState: JSON.stringify(state),
      })
      .where(eq(backupLogs.id, target.id));
  });

  if (params.hooks?.afterIntentCommitted) {
    await params.hooks.afterIntentCommitted({
      backupId: target.id,
      state,
      readCommittedRow: async () => {
        const [committedRow] = await ctx.lockDb
          .select()
          .from(backupLogs)
          .where(eq(backupLogs.id, target.id))
          .limit(1);
        return committedRow;
      },
    });
  }

  // Phase 2: Perform external storage deletions independently (no open PostgreSQL transaction)
  let deletedFromCloudThisAttempt = false;
  let deletedFromLocalThisAttempt = false;

  if (target.fileName && state.cloudPending && !state.cloudDeleted) {
    try {
      const cloudRes = await deleteCloudBackupFile(target.fileName, params.hooks);
      if (cloudRes.applicable) {
        state.cloudDeleted = true;
        state.cloudPending = false;
        state.cloudError = null;
        if (cloudRes.deleted) deletedFromCloudThisAttempt = true;
      } else {
        state.cloudPending = false;
        state.cloudError = null;
      }
    } catch (cloudErr) {
      state.cloudPending = true;
      state.cloudDeleted = false;
      state.cloudError = sanitizeBackupErrorMessage(cloudErr);
    }
  }

  if (target.fileName && state.localPending && !state.localDeleted) {
    try {
      const removedLocal = await deleteLocalBackupFile(target.fileName, params.hooks);
      state.localDeleted = true;
      state.localPending = false;
      state.localError = null;
      if (removedLocal) deletedFromLocalThisAttempt = true;
    } catch (localErr) {
      state.localPending = true;
      state.localDeleted = false;
      state.localError = sanitizeBackupErrorMessage(localErr);
    }
  }

  if (params.hooks?.afterExternalDeletions) {
    await params.hooks.afterExternalDeletions({ backupId: target.id, state });
  }

  const allExternalDone = !state.cloudPending && !state.localPending;
  const finishIso = new Date().toISOString();
  state.updatedAt = finishIso;
  if (allExternalDone) {
    state.completedAt = finishIso;
  }

  const buildPartialErrorMessage = () => {
    const parts: string[] = [];
    if (state.cloudDeleted && state.localPending) {
      parts.push(
        `Cloud backup deleted, but local backup deletion failed: ${state.localError || 'Storage error'}`
      );
    } else if (state.localDeleted && state.cloudPending) {
      parts.push(
        `Local backup deleted, but Supabase cloud deletion failed: ${state.cloudError || 'Cloud error'}`
      );
    } else {
      if (state.cloudPending) {
        parts.push(`Cloud deletion failed: ${state.cloudError || 'Cloud error'}`);
      }
      if (state.localPending) {
        parts.push(`Local deletion failed: ${state.localError || 'Storage error'}`);
      }
    }
    return sanitizeBackupErrorMessage(
      `${parts.join('; ')}. Retry delete to complete cleanup.`
    );
  };

  const partialMessage = allExternalDone ? '' : buildPartialErrorMessage();

  // Phase 3: Finalize DB log ONLY after external deletion outcomes are known
  await ctx.withTx(async (txDb) => {
    if (params.hooks?.beforeFinalizeDbUpdate) {
      await params.hooks.beforeFinalizeDbUpdate({
        backupId: target.id,
        state,
        allDone: allExternalDone,
      });
    }

    if (allExternalDone) {
      await txDb
        .update(backupLogs)
        .set({
          status: 'deleted',
          errorMessage: '',
          deletionState: JSON.stringify(state),
        })
        .where(eq(backupLogs.id, target.id));

      await logAudit(txDb, {
        userId: state.triggeredByUserId,
        userEmail: state.triggeredByEmail,
        action: 'DELETE_DATABASE_BACKUP',
        entityType: 'backup',
        entityId: target.id,
        oldValues: {
          fileName: target.fileName,
          backupType: target.backupType,
          status: state.previousStatus,
          checksumSha256: target.checksumSha256,
        },
        details: {
          deletedFromCloud: state.cloudDeleted,
          deletedFromLocal: state.localDeleted,
          deletedFromCloudThisAttempt,
          deletedFromLocalThisAttempt,
        },
      });
    } else {
      await txDb
        .update(backupLogs)
        .set({
          status: 'delete_partial',
          errorMessage: partialMessage,
          deletionState: JSON.stringify(state),
        })
        .where(eq(backupLogs.id, target.id));

      await logAudit(txDb, {
        userId: state.triggeredByUserId,
        userEmail: state.triggeredByEmail,
        action: 'DELETE_DATABASE_BACKUP_PARTIAL',
        entityType: 'backup',
        entityId: target.id,
        oldValues: {
          fileName: target.fileName,
          status: state.previousStatus,
        },
        details: {
          cloudDeleted: state.cloudDeleted,
          cloudPending: state.cloudPending,
          localDeleted: state.localDeleted,
          localPending: state.localPending,
          error: partialMessage,
        },
      });
    }
  });

  if (!allExternalDone) {
    throw new HttpError(502, partialMessage, 'BACKUP_DELETE_PARTIAL');
  }

  return {
    deletedBackupId: target.id,
    fileName: target.fileName,
    deletedFromCloud: state.cloudDeleted,
    deletedFromLocal: state.localDeleted,
    alreadyDeleted: false,
    status: 'deleted',
  };
}

export function isBackupPruningDisabled(): boolean {
  return (process.env['DISABLE_BACKUP_PRUNING'] ?? '').trim().toLowerCase() === 'true';
}

async function executePruneExpiredBackupsLocked(
  ctx: BackupLockContext,
  retentionDays: number,
  protectedFiles: string[] = [],
  options?: {
    prefetchedCloudObjects?: SupabaseBackupObjectInfo[];
    hooks?: BackupDeletionHooks;
  }
): Promise<PruneBackupsResult> {
  if (isBackupPruningDisabled()) {
    return {
      localPruned: 0,
      cloudPruned: 0,
      totalPruned: 0,
      prunedBackupIds: [],
      failedCount: 0,
      partialBackupIds: [],
      errors: [],
    };
  }

  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

  let cloudObjects: SupabaseBackupObjectInfo[] = [];
  let cloudListSucceeded = false;
  const supabaseReady = options?.hooks?.forceCloudConfigured ?? isSupabaseBackupConfigured();
  if (options?.prefetchedCloudObjects) {
    cloudObjects = options.prefetchedCloudObjects;
    cloudListSucceeded = true;
  } else if (supabaseReady) {
    try {
      cloudObjects = await listSupabaseBackups();
      cloudListSucceeded = true;
    } catch (cloudListErr) {
      console.warn('Supabase cloud backup listing during pruning failed:', cloudListErr);
    }
  }
  const cloudFileSet = cloudListSucceeded
    ? new Set(cloudObjects.map((o) => o.fileName))
    : undefined;

  // Verify which backup is genuinely the latest verified backup (checksum + structural integrity,
  // excluding 'deleting', 'delete_partial', 'deleted', 'failed', or corrupt entries).
  const successCandidates = await ctx.lockDb
    .select({
      id: backupLogs.id,
      fileName: backupLogs.fileName,
      checksumSha256: backupLogs.checksumSha256,
      status: backupLogs.status,
    })
    .from(backupLogs)
    .where(eq(backupLogs.status, 'success'))
    .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id));

  let latestVerifiedFileName: string | null = null;
  let latestVerifiedBackupId: number | null = null;
  for (const candidate of successCandidates) {
    if (await isBackupCandidateVerified(candidate, { cloudFileSet })) {
      latestVerifiedFileName = candidate.fileName;
      latestVerifiedBackupId = candidate.id;
      break;
    }
  }

  const protectedSet = new Set<string>(protectedFiles.filter(Boolean));
  const protectedIdSet = new Set<number>();
  if (latestVerifiedFileName) {
    protectedSet.add(latestVerifiedFileName);
    if (latestVerifiedBackupId !== null) protectedIdSet.add(latestVerifiedBackupId);
  } else if (successCandidates.length > 0) {
    // Fail-safe: if logged 'success' candidates exist but none could be verified right now,
    // preserve all candidate backups and files instead of pruning blindly.
    for (const candidate of successCandidates) {
      protectedIdSet.add(candidate.id);
      if (candidate.fileName) {
        protectedSet.add(candidate.fileName);
      }
    }
  }

  let localPruned = 0;
  let cloudPruned = 0;
  let failedCount = 0;
  const prunedBackupIds: number[] = [];
  const partialBackupIds: number[] = [];
  const errors: string[] = [];

  // 1. Prune expired DB-logged backups and retry pending/partial deletions via the safe deletion workflow
  const activeLoggedRows = await ctx.lockDb
    .select({
      id: backupLogs.id,
      fileName: backupLogs.fileName,
      status: backupLogs.status,
      createdAt: backupLogs.createdAt,
    })
    .from(backupLogs)
    .where(ne(backupLogs.status, 'deleted'))
    .orderBy(asc(backupLogs.createdAt), asc(backupLogs.id));

  for (const row of activeLoggedRows) {
    const isPending = row.status === 'deleting' || row.status === 'delete_partial';
    if (!isPending) {
      if (protectedIdSet.has(row.id) || (row.fileName && protectedSet.has(row.fileName))) {
        continue;
      }
      const createdMs = row.createdAt ? new Date(row.createdAt).getTime() : null;
      const fileMs = row.fileName ? parseBackupTimestampMs(row.fileName, null) : null;
      const isExpired =
        (createdMs !== null && Number.isFinite(createdMs) && createdMs < cutoffMs) ||
        (fileMs !== null && Number.isFinite(fileMs) && fileMs < cutoffMs);
      if (!isExpired) {
        continue;
      }
    }

    try {
      const delRes = await executeSafeBackupDeletionLocked(ctx, {
        backupId: row.id,
        triggeredByUserId: null,
        triggeredByEmail: 'retention-pruner',
        hooks: options?.hooks,
      });
      if (!delRes.alreadyDeleted) {
        prunedBackupIds.push(row.id);
        if (delRes.deletedFromLocal) localPruned += 1;
        if (delRes.deletedFromCloud) cloudPruned += 1;
      }
    } catch (err) {
      failedCount += 1;
      partialBackupIds.push(row.id);
      errors.push(sanitizeBackupErrorMessage(err));
    }
  }

  // Keep any still-active DB backup filenames protected from orphan file sweeping
  // (protects remaining verified, recent, and pending/delete_partial rows until cleanup succeeds).
  const remainingLoggedRows = await ctx.lockDb
    .select({ fileName: backupLogs.fileName })
    .from(backupLogs)
    .where(ne(backupLogs.status, 'deleted'));
  const orphanExcludedFiles = new Set<string>(protectedSet);
  for (const r of remainingLoggedRows) {
    if (r.fileName) orphanExcludedFiles.add(r.fileName);
  }

  // 2. Prune orphan expired local disk backup files (no active backup_logs row)
  try {
    const backupDir = getBackupDir();
    await fs.mkdir(backupDir, { recursive: true });
    const files = await fs.readdir(backupDir);

    const backupFileStats: Array<{ fileName: string; fullPath: string; mtimeMs: number }> = [];
    for (const f of files) {
      if (!f.startsWith('coco-backup-') || !f.endsWith('.json')) continue;
      const fullPath = resolveSafeBackupPath(f);
      const stat = await fs.stat(fullPath);
      backupFileStats.push({ fileName: f, fullPath, mtimeMs: stat.mtimeMs });
    }

    for (const item of backupFileStats) {
      if (orphanExcludedFiles.has(item.fileName)) continue;
      if (item.mtimeMs < cutoffMs) {
        const removed = await deleteLocalBackupFile(item.fileName, options?.hooks);
        if (removed) localPruned += 1;
      }
    }
  } catch (localErr) {
    failedCount += 1;
    errors.push(sanitizeBackupErrorMessage(localErr));
    console.warn('Local orphan backup pruning skipped or failed:', localErr);
  }

  // 3. Prune orphan expired Supabase Storage cloud backups (no active backup_logs row)
  if (supabaseReady && cloudListSucceeded) {
    try {
      const scored = cloudObjects.map((obj) => ({
        fileName: obj.fileName,
        timestampMs: parseBackupTimestampMs(obj.fileName, obj.createdAt ?? obj.updatedAt) ?? Date.now(),
      }));

      const toDelete = scored
        .filter((item) => !orphanExcludedFiles.has(item.fileName) && item.timestampMs < cutoffMs)
        .map((item) => item.fileName);

      if (toDelete.length > 0) {
        cloudPruned += options?.hooks?.deleteCloud
          ? await options.hooks.deleteCloud(toDelete)
          : await deleteBackupsFromSupabase(toDelete);
      }
    } catch (cloudErr) {
      failedCount += 1;
      errors.push(sanitizeBackupErrorMessage(cloudErr));
      console.warn('Supabase cloud orphan backup pruning failed:', cloudErr);
    }
  }

  return {
    localPruned,
    cloudPruned,
    totalPruned: localPruned + cloudPruned,
    prunedBackupIds,
    failedCount,
    partialBackupIds,
    errors,
  };
}

export async function pruneExpiredBackupsDetailed(
  retentionDays: number,
  _unusedExecutor?: DbExecutor,
  protectedFiles: string[] = [],
  options?: {
    prefetchedCloudObjects?: SupabaseBackupObjectInfo[];
    targetPool?: Pool;
    hooks?: BackupDeletionHooks;
  }
): Promise<PruneBackupsResult> {
  return withCrossInstanceBackupLock(
    (ctx) =>
      executePruneExpiredBackupsLocked(ctx, retentionDays, protectedFiles, {
        prefetchedCloudObjects: options?.prefetchedCloudObjects,
        hooks: options?.hooks,
      }),
    options?.targetPool ?? pool
  );
}

export async function pruneExpiredBackups(
  retentionDays: number,
  executor?: DbExecutor,
  protectedFiles: string[] = [],
  options?: {
    targetPool?: Pool;
    hooks?: BackupDeletionHooks;
  }
): Promise<number> {
  const res = await pruneExpiredBackupsDetailed(retentionDays, executor, protectedFiles, options);
  return res.totalPruned;
}

async function performBackupWriteAndLog(
  ctx: BackupLockContext,
  params: {
    backupType: 'manual' | 'scheduled' | 'safety';
    triggeredByUserId?: number | null;
    triggeredByEmail?: string;
    fileName: string;
    filePath: string;
    retentionDays: number;
    protectedFileNames?: string[];
    hooks?: BackupMutationHooks;
  }
) {
  if (params.hooks?.beforeWriteOrDelete) {
    await params.hooks.beforeWriteOrDelete();
  }

  const payload = await ctx.withTx((txDb) => buildBackupPayload(txDb));
  const json = JSON.stringify(payload, null, 2);
  const jsonBuffer = Buffer.from(json, 'utf8');
  const expectedSizeBytes = jsonBuffer.byteLength;
  const checksumSha256 = crypto.createHash('sha256').update(jsonBuffer).digest('hex');

  let localSaved = false;
  let localErrorMessage = '';
  try {
    await fs.writeFile(params.filePath, jsonBuffer, { mode: 0o600 });
    const stat = await fs.stat(params.filePath);
    if (stat.size !== expectedSizeBytes) {
      throw new Error(`Local backup file size mismatch (${stat.size} != ${expectedSizeBytes})`);
    }
    localSaved = true;
  } catch (err) {
    localErrorMessage = err instanceof Error ? err.message : 'Local disk write failed';
    if (!isSupabaseBackupConfigured()) {
      throw err;
    }
  }

  const supabaseConfigured = isSupabaseBackupConfigured();
  let cloudResult: SupabaseUploadResult | null = null;

  if (supabaseConfigured) {
    try {
      cloudResult = await uploadBackupToSupabase(params.fileName, jsonBuffer, checksumSha256);
      if (!cloudResult.verified || !cloudResult.checksumVerified) {
        throw new SupabaseUploadVerificationError(
          'Cloud backup upload did not pass full SHA-256 checksum verification.',
          {
            uploaded: cloudResult.uploaded,
            sizeVerified: cloudResult.sizeVerified,
            checksumVerified: cloudResult.checksumVerified,
            verificationStatus: cloudResult.verificationStatus,
            bucket: cloudResult.bucket,
            objectPath: cloudResult.objectPath,
          }
        );
      }
    } catch (cloudErr) {
      const cloudMessage =
        cloudErr instanceof Error ? cloudErr.message : 'Supabase Storage upload failed';
      const isVerifErr = cloudErr instanceof SupabaseUploadVerificationError;
      throw new CloudBackupUploadError(cloudMessage, {
        fileName: params.fileName,
        checksumSha256,
        sizeBytes: expectedSizeBytes,
        rowCounts: payload.rowCounts,
        localSaved,
        cloudUploaded: isVerifErr ? cloudErr.uploaded : false,
        cloudSizeVerified: isVerifErr ? cloudErr.sizeVerified : false,
        cloudChecksumVerified: isVerifErr ? cloudErr.checksumVerified : false,
        cloudVerificationStatus: isVerifErr ? cloudErr.verificationStatus : 'failed',
      });
    }
  }

  const auditAction =
    params.backupType === 'scheduled'
      ? 'SCHEDULED_BACKUP'
      : params.backupType === 'safety'
        ? 'SAFETY_BACKUP'
        : 'MANUAL_BACKUP';

  const inserted = await ctx.withTx(async (txDb) => {
    const [row] = await txDb
      .insert(backupLogs)
      .values({
        backupType: params.backupType,
        status: 'success',
        fileName: params.fileName,
        checksumSha256,
        sizeBytes: expectedSizeBytes,
        rowCounts: JSON.stringify(payload.rowCounts),
        retentionDays: params.retentionDays,
        errorMessage: localErrorMessage
          ? sanitizeBackupErrorMessage(`Cloud succeeded; local copy note: ${localErrorMessage}`)
          : '',
        deletionState: '',
        triggeredByUserId: params.triggeredByUserId ?? null,
      })
      .returning();

    await logAudit(txDb, {
      userId: params.triggeredByUserId ?? null,
      userEmail: params.triggeredByEmail ?? 'system',
      action: auditAction,
      entityType: 'backup',
      entityId: row.id,
      newValues: {
        fileName: params.fileName,
        checksumSha256,
        sizeBytes: expectedSizeBytes,
        storageProvider: cloudResult ? 'supabase' : 'local',
        bucket: cloudResult?.bucket ?? null,
        objectPath: cloudResult?.objectPath ?? null,
        cloudUploaded: Boolean(cloudResult?.uploaded),
        cloudSizeVerified: Boolean(cloudResult?.sizeVerified),
        cloudChecksumVerified: Boolean(cloudResult?.checksumVerified),
        cloudVerificationStatus: cloudResult ? cloudResult.verificationStatus : 'local_only',
        cloudVerified: Boolean(cloudResult?.verified),
        localSaved,
        rowCounts: payload.rowCounts,
      },
    });

    return row;
  });

  // Retention pruning runs under the already-held PG backup mutation lock 904217
  const protectedFiles = params.protectedFileNames
    ? [params.fileName, ...params.protectedFileNames]
    : [params.fileName];
  const pruneResult = await executePruneExpiredBackupsLocked(
    ctx,
    params.retentionDays,
    protectedFiles
  );
  if (pruneResult.totalPruned > 0) {
    await ctx.withTx((txDb) =>
      logAudit(txDb, {
        userId: params.triggeredByUserId ?? null,
        userEmail: params.triggeredByEmail ?? 'system',
        action: 'PRUNE_EXPIRED_BACKUPS',
        entityType: 'backup',
        entityId: inserted.id,
        details: {
          retentionDays: params.retentionDays,
          localPruned: pruneResult.localPruned,
          cloudPruned: pruneResult.cloudPruned,
          prunedBackupIds: pruneResult.prunedBackupIds,
        },
      })
    );
  }

  return {
    backupLog: inserted,
    payload,
    checksumSha256,
    filePath: params.filePath,
    localSaved,
    cloud: cloudResult,
  };
}

async function recordCloudFailureRetainingLocal(
  executor: DbExecutor,
  params: {
    backupType: 'manual' | 'scheduled' | 'safety';
    triggeredByUserId?: number | null;
    triggeredByEmail?: string;
    retentionDays: number;
    err: CloudBackupUploadError;
  }
) {
  const backupStatus =
    params.err.cloudVerificationStatus === 'size_verified'
      ? 'cloud_size_only'
      : params.err.cloudVerificationStatus === 'uploaded'
        ? 'cloud_unverified'
        : 'cloud_failed';

  const safeReason = sanitizeBackupErrorMessage(params.err.message);
  const errorMsg = sanitizeBackupErrorMessage(
    params.err.localSaved
      ? `Local backup retained (${params.err.fileName}), but Supabase verification/upload did not succeed (${params.err.cloudVerificationStatus}): ${safeReason}`
      : `Supabase verification/upload failed (${params.err.cloudVerificationStatus}): ${safeReason}`
  );

  const [logged] = await executor
    .insert(backupLogs)
    .values({
      backupType: params.backupType,
      status: backupStatus,
      fileName: params.err.fileName,
      checksumSha256: params.err.checksumSha256,
      sizeBytes: params.err.sizeBytes,
      rowCounts: JSON.stringify(params.err.rowCounts),
      retentionDays: params.retentionDays,
      errorMessage: errorMsg,
      deletionState: '',
      triggeredByUserId: params.triggeredByUserId ?? null,
    })
    .returning();

  await logAudit(executor, {
    userId: params.triggeredByUserId ?? null,
    userEmail: params.triggeredByEmail ?? 'system',
    action: 'BACKUP_CLOUD_UPLOAD_FAILED',
    entityType: 'backup',
    entityId: logged?.id ?? '',
    newValues: {
      fileName: params.err.fileName,
      checksumSha256: params.err.checksumSha256,
      sizeBytes: params.err.sizeBytes,
      storageProvider: 'supabase',
      localSaved: params.err.localSaved,
      cloudUploaded: params.err.cloudUploaded,
      cloudSizeVerified: params.err.cloudSizeVerified,
      cloudChecksumVerified: params.err.cloudChecksumVerified,
      cloudVerificationStatus: params.err.cloudVerificationStatus,
      error: safeReason,
    },
  }).catch((auditErr) => console.error('Failed to write backup failure audit log:', auditErr));

  return logged;
}

async function createDatabaseBackupWithLock(
  ctx: BackupLockContext,
  params: {
    backupType: 'manual' | 'scheduled' | 'safety';
    triggeredByUserId?: number | null;
    triggeredByEmail?: string;
    protectedFileNames?: string[];
    hooks?: BackupMutationHooks;
  }
) {
  const retentionDays = getRetentionDays();
  const backupDir = getBackupDir();
  await fs.mkdir(backupDir, { recursive: true }).catch(() => undefined);

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  const fileName = `coco-backup-${stamp}-${suffix}.json`;
  const filePath = resolveSafeBackupPath(fileName);

  try {
    return await performBackupWriteAndLog(ctx, {
      backupType: params.backupType,
      triggeredByUserId: params.triggeredByUserId,
      triggeredByEmail: params.triggeredByEmail,
      fileName,
      filePath,
      retentionDays,
      protectedFileNames: params.protectedFileNames,
      hooks: params.hooks,
    });
  } catch (error) {
    if (error instanceof CloudBackupUploadError) {
      // NEVER delete the local backup file when cloud upload fails
      const logged = await recordCloudFailureRetainingLocal(ctx.lockDb, {
        backupType: params.backupType,
        triggeredByUserId: params.triggeredByUserId,
        triggeredByEmail: params.triggeredByEmail,
        retentionDays,
        err: error,
      });
      throw new HttpError(
        502,
        logged?.errorMessage ||
          sanitizeBackupErrorMessage(
            `Supabase cloud upload failed (local backup retained): ${error.message}`
          ),
        'CLOUD_BACKUP_FAILED'
      );
    }

    await fs.unlink(filePath).catch(() => undefined);
    const message = sanitizeBackupErrorMessage(error);
    await ctx.lockDb
      .insert(backupLogs)
      .values({
        backupType: params.backupType,
        status: 'failed',
        fileName,
        retentionDays,
        errorMessage: message,
        deletionState: '',
        triggeredByUserId: params.triggeredByUserId ?? null,
      })
      .catch((logErr) => console.error('Failed to write backup failure log:', logErr));
    throw error;
  }
}

export async function createDatabaseBackup(params: {
  backupType: 'manual' | 'scheduled' | 'safety';
  triggeredByUserId?: number | null;
  triggeredByEmail?: string;
  targetPool?: Pool;
  hooks?: BackupMutationHooks;
}) {
  return withCrossInstanceBackupLock(async (ctx) => {
    if (params.hooks?.afterLockAcquired) {
      await params.hooks.afterLockAcquired();
    }
    return createDatabaseBackupWithLock(ctx, params);
  }, params.targetPool ?? pool);
}

export interface ScheduledBackupResult {
  skipped: boolean;
  reason?: string;
  backupLog?: typeof backupLogs.$inferSelect;
  filePath?: string;
  checksumSha256?: string;
}

const SCHEDULED_DEDUP_WINDOW_MS = 23 * 60 * 60 * 1000;
let activeScheduledBackupPromise: Promise<ScheduledBackupResult> | null = null;
let scheduledBackupTimer: ReturnType<typeof setInterval> | null = null;

async function executeScheduledBackupWithLocks(options?: {
  force?: boolean;
  dedupWindowMs?: number;
  targetPool?: Pool;
  hooks?: BackupMutationHooks;
}): Promise<ScheduledBackupResult> {
  const retentionDays = getRetentionDays();
  const backupDir = getBackupDir();
  await fs.mkdir(backupDir, { recursive: true }).catch(() => undefined);

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  const fileName = `coco-backup-${stamp}-${suffix}.json`;
  const filePath = resolveSafeBackupPath(fileName);
  const dedupMs = options?.dedupWindowMs ?? SCHEDULED_DEDUP_WINDOW_MS;

  const lockResult = await withScheduledAndBackupMutationLocks<ScheduledBackupResult>(
    async (ctx) => {
      if (options?.hooks?.afterLockAcquired) {
        await options.hooks.afterLockAcquired();
      }
      try {
        if (!options?.force) {
          const recentRows = await ctx.lockDb
            .select()
            .from(backupLogs)
            .where(and(eq(backupLogs.backupType, 'scheduled'), eq(backupLogs.status, 'success')))
            .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id))
            .limit(1);

          const latest = recentRows[0];
          if (latest && latest.createdAt) {
            const ageMs = Date.now() - new Date(latest.createdAt).getTime();
            if (ageMs >= 0 && ageMs < dedupMs) {
              return { skipped: true, reason: 'recent_scheduled_backup_exists' };
            }
          }
        }

        const result = await performBackupWriteAndLog(ctx, {
          backupType: 'scheduled',
          triggeredByUserId: null,
          triggeredByEmail: 'scheduler',
          fileName,
          filePath,
          retentionDays,
          hooks: options?.hooks,
        });
        return {
          skipped: false,
          backupLog: result.backupLog,
          filePath: result.filePath,
          checksumSha256: result.checksumSha256,
        };
      } catch (error) {
        if (error instanceof CloudBackupUploadError) {
          const logged = await recordCloudFailureRetainingLocal(ctx.lockDb, {
            backupType: 'scheduled',
            triggeredByUserId: null,
            triggeredByEmail: 'scheduler',
            retentionDays,
            err: error,
          });
          throw new HttpError(
            502,
            logged?.errorMessage ||
              sanitizeBackupErrorMessage(
                `Scheduled backup cloud upload failed (local copy retained): ${error.message}`
              ),
            'CLOUD_BACKUP_FAILED'
          );
        }

        await fs.unlink(filePath).catch(() => undefined);
        const message = sanitizeBackupErrorMessage(error);
        console.error('Scheduled database backup failed:', message);
        await ctx.lockDb
          .insert(backupLogs)
          .values({
            backupType: 'scheduled',
            status: 'failed',
            fileName,
            retentionDays,
            errorMessage: message,
            deletionState: '',
            triggeredByUserId: null,
          })
          .catch((logErr) => console.error('Failed to write scheduled backup failure log:', logErr));
        throw error;
      }
    },
    options?.targetPool ?? pool
  );

  if (lockResult.skippedLock) {
    return { skipped: true, reason: 'lock_held_by_another_instance' };
  }
  return lockResult.value;
}

export async function runScheduledBackupOnce(options?: {
  force?: boolean;
  dedupWindowMs?: number;
  targetPool?: Pool;
  bypassInProcessCoalesce?: boolean;
  hooks?: BackupMutationHooks;
}): Promise<ScheduledBackupResult> {
  if (options?.targetPool || options?.bypassInProcessCoalesce) {
    return executeScheduledBackupWithLocks(options);
  }

  if (activeScheduledBackupPromise) {
    return activeScheduledBackupPromise;
  }

  activeScheduledBackupPromise = executeScheduledBackupWithLocks(options).finally(() => {
    activeScheduledBackupPromise = null;
  });

  return activeScheduledBackupPromise;
}

export async function readBackupBytesByFileName(
  fileName: string,
  options?: { preferCloud?: boolean }
): Promise<{ buffer: Buffer; source: 'supabase' | 'local' }> {
  const safePath = resolveSafeBackupPath(fileName);
  const supabaseReady = isSupabaseBackupConfigured();

  const tryLocal = async () => {
    const buf = await fs.readFile(safePath);
    return { buffer: buf, source: 'local' as const };
  };

  const tryCloud = async () => {
    const buf = await downloadBackupFromSupabase(fileName);
    return { buffer: buf, source: 'supabase' as const };
  };

  if (options?.preferCloud && supabaseReady) {
    try {
      return await tryCloud();
    } catch {
      return await tryLocal().catch(() => {
        throw new HttpError(
          404,
          `Backup file ${fileName} was not found in Supabase Storage or local disk.`
        );
      });
    }
  }

  try {
    return await tryLocal();
  } catch {
    if (supabaseReady) {
      try {
        return await tryCloud();
      } catch {
        throw new HttpError(
          404,
          `Backup file ${fileName} was not found on local disk or in Supabase Storage.`
        );
      }
    }
    throw new HttpError(404, `Backup file ${fileName} not found on server storage`);
  }
}

export function validateBackupPayloadIntegrity(payload: BackupPayload): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !payload.data) {
    return { valid: false, errors: ['Missing backup data payload'] };
  }

  if (payload.version !== 3) {
    return {
      valid: false,
      errors: [
        `Unsupported backup version (${String(payload.version ?? 'missing')}). Expected version 3.`,
      ],
    };
  }

  if (!payload.rowCounts || typeof payload.rowCounts !== 'object' || Array.isArray(payload.rowCounts)) {
    return { valid: false, errors: ['Missing or invalid backup rowCounts manifest'] };
  }

  const d = payload.data as Record<string, unknown>;
  const allTableKeys: Array<keyof BackupPayload['data']> = [
    'shopSettings',
    'users',
    'suppliers',
    'products',
    'stockMovements',
    'customers',
    'creditTransactions',
    'paymentReminders',
    'sales',
    'saleItems',
    'salePayments',
    'saleRefunds',
    'saleRefundItems',
    'purchases',
    'purchaseItems',
    'supplierPayments',
    'reorderItems',
    'expenses',
    'dailyCashClosings',
    'auditLogs',
  ];

  for (const key of allTableKeys) {
    const tableRows = d[key];
    if (!Array.isArray(tableRows)) {
      errors.push(`Missing or invalid table array: ${key}`);
      continue;
    }
    if (
      tableRows.some(
        (item) => !item || typeof item !== 'object' || Array.isArray(item)
      )
    ) {
      errors.push(`Corrupted row entry in table array: ${key}`);
    }
    const declaredCount = payload.rowCounts[key];
    if (typeof declaredCount !== 'number' || !Number.isInteger(declaredCount) || declaredCount !== tableRows.length) {
      errors.push(
        `Row count mismatch for ${key} (declared ${String(declaredCount)}, actual ${tableRows.length})`
      );
    }
  }
  if (errors.length > 0) return { valid: false, errors };

  const typed = payload.data;
  const saleIds = new Set(typed.sales.map((s) => Number(s.id)));
  const productIds = new Set(typed.products.map((p) => Number(p.id)));
  const customerIds = new Set(typed.customers.map((c) => Number(c.id)));
  const purchaseIds = new Set(typed.purchases.map((p) => Number(p.id)));
  const supplierIds = new Set(typed.suppliers.map((s) => Number(s.id)));

  for (const item of typed.saleItems) {
    if (!saleIds.has(Number(item.saleId))) errors.push(`Orphan saleItem saleId=${item.saleId}`);
    if (!productIds.has(Number(item.productId))) {
      errors.push(`Orphan saleItem productId=${item.productId}`);
    }
  }
  for (const pay of typed.salePayments) {
    if (!saleIds.has(Number(pay.saleId))) errors.push(`Orphan salePayment saleId=${pay.saleId}`);
  }
  const refundIds = new Set(typed.saleRefunds.map((r) => Number(r.id)));
  for (const ref of typed.saleRefunds) {
    if (!saleIds.has(Number(ref.saleId))) errors.push(`Orphan saleRefund saleId=${ref.saleId}`);
  }
  for (const ri of typed.saleRefundItems) {
    if (!refundIds.has(Number(ri.refundId))) {
      errors.push(`Orphan saleRefundItem refundId=${ri.refundId}`);
    }
    if (!productIds.has(Number(ri.productId))) {
      errors.push(`Orphan saleRefundItem productId=${ri.productId}`);
    }
  }
  for (const tx of typed.creditTransactions) {
    if (!customerIds.has(Number(tx.customerId))) {
      errors.push(`Orphan creditTransaction customerId=${tx.customerId}`);
    }
  }
  for (const rem of typed.paymentReminders) {
    if (!customerIds.has(Number(rem.customerId))) {
      errors.push(`Orphan paymentReminder customerId=${rem.customerId}`);
    }
  }
  for (const pi of typed.purchaseItems) {
    if (!purchaseIds.has(Number(pi.purchaseId))) {
      errors.push(`Orphan purchaseItem purchaseId=${pi.purchaseId}`);
    }
    if (!productIds.has(Number(pi.productId))) {
      errors.push(`Orphan purchaseItem productId=${pi.productId}`);
    }
  }
  for (const sm of typed.stockMovements) {
    if (!productIds.has(Number(sm.productId))) {
      errors.push(`Orphan stockMovement productId=${sm.productId}`);
    }
  }
  for (const ro of typed.reorderItems) {
    if (!productIds.has(Number(ro.productId))) {
      errors.push(`Orphan reorderItem productId=${ro.productId}`);
    }
    if (ro.supplierId !== null && ro.supplierId !== undefined && !supplierIds.has(Number(ro.supplierId))) {
      errors.push(`Orphan reorderItem supplierId=${ro.supplierId}`);
    }
  }
  for (const sp of typed.supplierPayments) {
    if (!purchaseIds.has(Number(sp.purchaseId))) {
      errors.push(`Orphan supplierPayment purchaseId=${sp.purchaseId}`);
    }
    if (!supplierIds.has(Number(sp.supplierId))) {
      errors.push(`Orphan supplierPayment supplierId=${sp.supplierId}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

export async function verifyBackupFileById(
  backupId: number,
  options?: { preferCloud?: boolean }
) {
  const rows = await db.select().from(backupLogs).where(eq(backupLogs.id, backupId)).limit(1);
  if (rows.length === 0) throw new HttpError(404, 'Backup log entry not found');
  const log = rows[0];
  if (log.status === 'deleting' || log.status === 'delete_partial' || log.status === 'deleted') {
    throw new HttpError(400, 'Backup entry is deleting or deleted and cannot be verified.');
  }
  if (!log.fileName) throw new HttpError(400, 'Backup file is not available for this log entry');

  const { buffer, source } = await readBackupBytesByFileName(log.fileName, options);
  const rawJson = buffer.toString('utf8');

  const expectedChecksum = (log.checksumSha256 ?? '').trim();
  const computedHash = crypto.createHash('sha256').update(buffer).digest('hex');
  const checksumValid = Boolean(expectedChecksum) && computedHash === expectedChecksum;

  let payload: BackupPayload;
  try {
    payload = JSON.parse(rawJson) as BackupPayload;
  } catch {
    throw new HttpError(400, `Backup file ${log.fileName} contains invalid JSON and cannot be used.`);
  }

  const integrity = validateBackupPayloadIntegrity(payload);

  return {
    backupId: log.id,
    fileName: log.fileName,
    source,
    sizeBytes: buffer.byteLength,
    checksumValid,
    integrityValid: integrity.valid,
    errors: [
      ...(checksumValid
        ? []
        : [
            expectedChecksum
              ? 'SHA-256 checksum mismatch! Backup file may have been modified.'
              : 'Missing recorded SHA-256 checksum for this backup entry.',
          ]),
      ...integrity.errors,
    ],
    rowCounts: payload.rowCounts,
    payload,
  };
}

const TABLE_RESTORE_SPECS: Array<{
  dataKey: keyof BackupPayload['data'];
  tableName: string;
  columns: Array<{ prop: string; col: string; isDate?: boolean }>;
}> = [
  {
    dataKey: 'users',
    tableName: 'users',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'uid', col: 'uid' },
      { prop: 'email', col: 'email' },
      { prop: 'name', col: 'name' },
      { prop: 'role', col: 'role' },
      { prop: 'permissions', col: 'permissions' },
      { prop: 'isActive', col: 'is_active' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
  {
    dataKey: 'shopSettings',
    tableName: 'shop_settings',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'shopName', col: 'shop_name' },
      { prop: 'ownerName', col: 'owner_name' },
      { prop: 'phone', col: 'phone' },
      { prop: 'address', col: 'address' },
      { prop: 'gstin', col: 'gstin' },
      { prop: 'preferredReminderDay', col: 'preferred_reminder_day' },
      { prop: 'whatsappTemplate', col: 'whatsapp_template' },
      { prop: 'updatedAt', col: 'updated_at', isDate: true },
    ],
  },
  {
    dataKey: 'suppliers',
    tableName: 'suppliers',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'name', col: 'name' },
      { prop: 'phone', col: 'phone' },
      { prop: 'address', col: 'address' },
      { prop: 'notes', col: 'notes' },
      { prop: 'isActive', col: 'is_active' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
  {
    dataKey: 'products',
    tableName: 'products',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'name', col: 'name' },
      { prop: 'imageUrl', col: 'image_url' },
      { prop: 'category', col: 'category' },
      { prop: 'skuBarcode', col: 'sku_barcode' },
      { prop: 'purchasePrice', col: 'purchase_price' },
      { prop: 'sellingPrice', col: 'selling_price' },
      { prop: 'stockQuantity', col: 'stock_quantity' },
      { prop: 'unit', col: 'unit' },
      { prop: 'minStockThreshold', col: 'min_stock_threshold' },
      { prop: 'recommendedReorderQty', col: 'recommended_reorder_qty' },
      { prop: 'supplierId', col: 'supplier_id' },
      { prop: 'expiryDate', col: 'expiry_date' },
      { prop: 'isActive', col: 'is_active' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
      { prop: 'updatedAt', col: 'updated_at', isDate: true },
    ],
  },
  {
    dataKey: 'stockMovements',
    tableName: 'stock_movements',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'productId', col: 'product_id' },
      { prop: 'movementType', col: 'movement_type' },
      { prop: 'quantityChange', col: 'quantity_change' },
      { prop: 'previousStock', col: 'previous_stock' },
      { prop: 'newStock', col: 'new_stock' },
      { prop: 'referenceType', col: 'reference_type' },
      { prop: 'referenceId', col: 'reference_id' },
      { prop: 'notes', col: 'notes' },
      { prop: 'createdByUserId', col: 'created_by_user_id' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
  {
    dataKey: 'customers',
    tableName: 'customers',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'fullName', col: 'full_name' },
      { prop: 'mobile', col: 'mobile' },
      { prop: 'address', col: 'address' },
      { prop: 'openingBalance', col: 'opening_balance' },
      { prop: 'totalCredit', col: 'total_credit' },
      { prop: 'totalPaid', col: 'total_paid' },
      { prop: 'outstandingBalance', col: 'outstanding_balance' },
      { prop: 'lastPaymentDate', col: 'last_payment_date', isDate: true },
      { prop: 'notes', col: 'notes' },
      { prop: 'isActive', col: 'is_active' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
      { prop: 'updatedAt', col: 'updated_at', isDate: true },
    ],
  },
  {
    dataKey: 'creditTransactions',
    tableName: 'credit_transactions',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'customerId', col: 'customer_id' },
      { prop: 'transactionType', col: 'transaction_type' },
      { prop: 'amount', col: 'amount' },
      { prop: 'paymentMode', col: 'payment_mode' },
      { prop: 'description', col: 'description' },
      { prop: 'saleId', col: 'sale_id' },
      { prop: 'transactionDate', col: 'transaction_date', isDate: true },
      { prop: 'isEdited', col: 'is_edited' },
      { prop: 'editedReason', col: 'edited_reason' },
      { prop: 'previousAmount', col: 'previous_amount' },
      { prop: 'createdByUserId', col: 'created_by_user_id' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
      { prop: 'updatedAt', col: 'updated_at', isDate: true },
    ],
  },
  {
    dataKey: 'paymentReminders',
    tableName: 'payment_reminders',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'customerId', col: 'customer_id' },
      { prop: 'amountDue', col: 'amount_due' },
      { prop: 'messageText', col: 'message_text' },
      { prop: 'channel', col: 'channel' },
      { prop: 'status', col: 'status' },
      { prop: 'sentAt', col: 'sent_at', isDate: true },
      { prop: 'sentByUserId', col: 'sent_by_user_id' },
    ],
  },
  {
    dataKey: 'sales',
    tableName: 'sales',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'invoiceNumber', col: 'invoice_number' },
      { prop: 'idempotencyKey', col: 'idempotency_key' },
      { prop: 'customerId', col: 'customer_id' },
      { prop: 'subtotal', col: 'subtotal' },
      { prop: 'discountAmount', col: 'discount_amount' },
      { prop: 'totalAmount', col: 'total_amount' },
      { prop: 'paymentMethod', col: 'payment_method' },
      { prop: 'amountPaid', col: 'amount_paid' },
      { prop: 'status', col: 'status' },
      { prop: 'notes', col: 'notes' },
      { prop: 'saleDate', col: 'sale_date', isDate: true },
      { prop: 'createdByUserId', col: 'created_by_user_id' },
      { prop: 'cancelledAt', col: 'cancelled_at', isDate: true },
      { prop: 'cancelReason', col: 'cancel_reason' },
    ],
  },
  {
    dataKey: 'saleItems',
    tableName: 'sale_items',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'saleId', col: 'sale_id' },
      { prop: 'productId', col: 'product_id' },
      { prop: 'productNameSnapshot', col: 'product_name_snapshot' },
      { prop: 'unitSnapshot', col: 'unit_snapshot' },
      { prop: 'quantity', col: 'quantity' },
      { prop: 'unitPrice', col: 'unit_price' },
      { prop: 'originalUnitPrice', col: 'original_unit_price' },
      { prop: 'isPriceOverridden', col: 'is_price_overridden' },
      { prop: 'overrideReason', col: 'override_reason' },
      { prop: 'purchasePriceAtSale', col: 'purchase_price_at_sale' },
      { prop: 'lineTotal', col: 'line_total' },
    ],
  },
  {
    dataKey: 'salePayments',
    tableName: 'sale_payments',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'saleId', col: 'sale_id' },
      { prop: 'paymentMethod', col: 'payment_method' },
      { prop: 'amount', col: 'amount' },
      { prop: 'reference', col: 'reference' },
      { prop: 'paymentDate', col: 'payment_date', isDate: true },
      { prop: 'recordedByUserId', col: 'recorded_by_user_id' },
      { prop: 'isReversed', col: 'is_reversed' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
  {
    dataKey: 'saleRefunds',
    tableName: 'sale_refunds',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'saleId', col: 'sale_id' },
      { prop: 'refundNumber', col: 'refund_number' },
      { prop: 'amount', col: 'amount' },
      { prop: 'paymentMethod', col: 'payment_method' },
      { prop: 'refundDate', col: 'refund_date', isDate: true },
      { prop: 'reference', col: 'reference' },
      { prop: 'reason', col: 'reason' },
      { prop: 'idempotencyKey', col: 'idempotency_key' },
      { prop: 'restocked', col: 'restocked' },
      { prop: 'recordedByUserId', col: 'recorded_by_user_id' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
  {
    dataKey: 'saleRefundItems',
    tableName: 'sale_refund_items',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'refundId', col: 'refund_id' },
      { prop: 'saleItemId', col: 'sale_item_id' },
      { prop: 'productId', col: 'product_id' },
      { prop: 'quantity', col: 'quantity' },
      { prop: 'restockAccepted', col: 'restock_accepted' },
      { prop: 'refundLineAmount', col: 'refund_line_amount' },
    ],
  },
  {
    dataKey: 'purchases',
    tableName: 'purchases',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'purchaseNumber', col: 'purchase_number' },
      { prop: 'supplierId', col: 'supplier_id' },
      { prop: 'totalAmount', col: 'total_amount' },
      { prop: 'amountPaid', col: 'amount_paid' },
      { prop: 'paymentStatus', col: 'payment_status' },
      { prop: 'status', col: 'status' },
      { prop: 'notes', col: 'notes' },
      { prop: 'purchaseDate', col: 'purchase_date', isDate: true },
      { prop: 'createdByUserId', col: 'created_by_user_id' },
    ],
  },
  {
    dataKey: 'purchaseItems',
    tableName: 'purchase_items',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'purchaseId', col: 'purchase_id' },
      { prop: 'productId', col: 'product_id' },
      { prop: 'productNameSnapshot', col: 'product_name_snapshot' },
      { prop: 'quantity', col: 'quantity' },
      { prop: 'purchasePrice', col: 'purchase_price' },
      { prop: 'lineTotal', col: 'line_total' },
    ],
  },
  {
    dataKey: 'supplierPayments',
    tableName: 'supplier_payments',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'supplierId', col: 'supplier_id' },
      { prop: 'purchaseId', col: 'purchase_id' },
      { prop: 'amount', col: 'amount' },
      { prop: 'paymentMethod', col: 'payment_method' },
      { prop: 'paymentDate', col: 'payment_date', isDate: true },
      { prop: 'reference', col: 'reference' },
      { prop: 'description', col: 'description' },
      { prop: 'recordedByUserId', col: 'recorded_by_user_id' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
  {
    dataKey: 'reorderItems',
    tableName: 'reorder_items',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'productId', col: 'product_id' },
      { prop: 'supplierId', col: 'supplier_id' },
      { prop: 'suggestedQty', col: 'suggested_qty' },
      { prop: 'orderQty', col: 'order_qty' },
      { prop: 'status', col: 'status' },
      { prop: 'updatedAt', col: 'updated_at', isDate: true },
    ],
  },
  {
    dataKey: 'expenses',
    tableName: 'expenses',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'category', col: 'category' },
      { prop: 'amount', col: 'amount' },
      { prop: 'paymentMode', col: 'payment_mode' },
      { prop: 'description', col: 'description' },
      { prop: 'expenseDate', col: 'expense_date' },
      { prop: 'createdByUserId', col: 'created_by_user_id' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
  {
    dataKey: 'dailyCashClosings',
    tableName: 'daily_cash_closings',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'closingDate', col: 'closing_date' },
      { prop: 'cashSales', col: 'cash_sales' },
      { prop: 'udhaarCashCollected', col: 'udhaar_cash_collected' },
      { prop: 'cashRefunds', col: 'cash_refunds' },
      { prop: 'upiRefunds', col: 'upi_refunds' },
      { prop: 'cashExpenses', col: 'cash_expenses' },
      { prop: 'cashSupplierPayments', col: 'cash_supplier_payments' },
      { prop: 'expectedCash', col: 'expected_cash' },
      { prop: 'countedCash', col: 'counted_cash' },
      { prop: 'variance', col: 'variance' },
      { prop: 'expectedUpi', col: 'expected_upi' },
      { prop: 'notes', col: 'notes' },
      { prop: 'closedByUserId', col: 'closed_by_user_id' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
  {
    dataKey: 'auditLogs',
    tableName: 'audit_logs',
    columns: [
      { prop: 'id', col: 'id' },
      { prop: 'userId', col: 'user_id' },
      { prop: 'userEmail', col: 'user_email' },
      { prop: 'action', col: 'action' },
      { prop: 'entityType', col: 'entity_type' },
      { prop: 'entityId', col: 'entity_id' },
      { prop: 'details', col: 'details' },
      { prop: 'oldValues', col: 'old_values' },
      { prop: 'newValues', col: 'new_values' },
      { prop: 'reason', col: 'reason' },
      { prop: 'createdAt', col: 'created_at', isDate: true },
    ],
  },
];

async function executeTransactionalSchemaRestore(
  payload: BackupPayload,
  targetSchema: string,
  targetPool: Pool = pool,
  existingClient?: PoolClient,
  hooks?: { beforeRestoreCommit?: () => Promise<void> | void }
): Promise<Record<string, number>> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(targetSchema)) {
    throw new HttpError(400, 'Invalid PostgreSQL target schema identifier');
  }

  const integrity = validateBackupPayloadIntegrity(payload);
  if (!integrity.valid) {
    throw new HttpError(400, `Backup integrity check failed: ${integrity.errors.join('; ')}`);
  }

  const ownsClient = !existingClient;
  const client = existingClient ?? (await targetPool.connect());
  const restoredCounts: Record<string, number> = {};

  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL search_path TO "${targetSchema}"`);

    const existingBackupLogRows = (
      await client.query(
        `SELECT id, backup_type, status, file_name, checksum_sha256, size_bytes, row_counts, retention_days, error_message, deletion_state, triggered_by_user_id, created_at::text AS created_at FROM "${targetSchema}"."backup_logs" ORDER BY id ASC`
      )
    ).rows as Array<Record<string, unknown>>;

    const truncateOrder = [...TABLE_RESTORE_SPECS]
      .reverse()
      .map((s) => `"${targetSchema}"."${s.tableName}"`);
    await client.query(`TRUNCATE TABLE ${truncateOrder.join(', ')} RESTART IDENTITY CASCADE`);

    for (const spec of TABLE_RESTORE_SPECS) {
      const rows = payload.data[spec.dataKey] ?? [];
      restoredCounts[spec.dataKey] = rows.length;
      if (rows.length === 0) continue;

      const colNames = spec.columns.map((c) => `"${c.col}"`).join(', ');
      const placeholders = spec.columns.map((_, i) => `$${i + 1}`).join(', ');
      const insertSql = `INSERT INTO "${targetSchema}"."${spec.tableName}" (${colNames}) VALUES (${placeholders})`;

      for (const row of rows) {
        const values = spec.columns.map((c) => {
          const val = row[c.prop];
          if (val === undefined || val === null) return null;
          if (c.isDate) {
            const parsed = new Date(String(val));
            if (Number.isNaN(parsed.getTime())) {
              throw new HttpError(400, `Invalid timestamp value in backup for column ${c.col}`);
            }
            return parsed.toISOString();
          }
          return val;
        });
        await client.query(insertSql, values);
      }

      await client.query(
        `SELECT setval(pg_get_serial_sequence('"${targetSchema}"."${spec.tableName}"', 'id'), COALESCE((SELECT MAX(id) FROM "${targetSchema}"."${spec.tableName}"), 1), true)`
      );
    }

    if (existingBackupLogRows.length > 0) {
      const restoredUserIds = new Set(
        (payload.data.users ?? []).map((u) => Number(u.id)).filter((id) => Number.isInteger(id))
      );
      for (const logRow of existingBackupLogRows) {
        const rawUserId =
          logRow['triggered_by_user_id'] !== null && logRow['triggered_by_user_id'] !== undefined
            ? Number(logRow['triggered_by_user_id'])
            : null;
        const safeUserId = rawUserId !== null && restoredUserIds.has(rawUserId) ? rawUserId : null;
        await client.query(
          `INSERT INTO "${targetSchema}"."backup_logs" (id, backup_type, status, file_name, checksum_sha256, size_bytes, row_counts, retention_days, error_message, deletion_state, triggered_by_user_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            logRow['id'],
            logRow['backup_type'],
            logRow['status'],
            logRow['file_name'],
            logRow['checksum_sha256'],
            logRow['size_bytes'],
            logRow['row_counts'],
            logRow['retention_days'],
            logRow['error_message'],
            logRow['deletion_state'] ?? '',
            safeUserId,
            logRow['created_at'],
          ]
        );
      }
      await client.query(
        `SELECT setval(pg_get_serial_sequence('"${targetSchema}"."backup_logs"', 'id'), COALESCE((SELECT MAX(id) FROM "${targetSchema}"."backup_logs"), 1), true)`
      );
    }

    if (hooks?.beforeRestoreCommit) {
      await hooks.beforeRestoreCommit();
    }

    await client.query('COMMIT');
    return restoredCounts;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    if (ownsClient) {
      client.release();
    }
  }
}

export async function restoreBackupIntoIsolatedSchema(
  payload: BackupPayload,
  targetSchema: string,
  targetPool: Pool = pool
): Promise<Record<string, number>> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(targetSchema) || targetSchema === 'public') {
    throw new HttpError(400, 'Restore test requires an isolated non-public PostgreSQL schema');
  }
  return executeTransactionalSchemaRestore(payload, targetSchema, targetPool);
}

export async function restoreDatabaseFromBackupById(params: {
  backupId: number;
  confirmFileName: string;
  triggeredByUserId: number;
  triggeredByEmail: string;
  targetPool?: Pool;
  targetSchema?: string;
  hooks?: RestoreDatabaseHooks;
  safetyBackupHooks?: BackupMutationHooks;
}) {
  const rows = await db
    .select()
    .from(backupLogs)
    .where(eq(backupLogs.id, params.backupId))
    .limit(1);
  if (rows.length === 0) {
    throw new HttpError(404, 'Backup entry not found');
  }
  const targetLog = rows[0];
  if (!targetLog.fileName) {
    throw new HttpError(400, 'Selected backup entry has no file attached');
  }
  if (params.confirmFileName.trim() !== targetLog.fileName) {
    throw new HttpError(
      400,
      'Restore confirmation failed: enter the exact backup filename before restoring.'
    );
  }

  // 1. Download/read and validate candidate backup BEFORE acquiring the mutation lock or modifying DB
  const verified = await verifyBackupFileById(params.backupId);
  if (!verified.checksumValid || !verified.integrityValid) {
    throw new HttpError(
      400,
      `Cannot restore invalid or modified backup: ${verified.errors.join('; ')}`
    );
  }

  const activeAdmins = (verified.payload.data.users ?? []).filter(
    (u) => u.role === 'admin' && u.isActive === true
  );
  if (activeAdmins.length === 0) {
    throw new HttpError(
      400,
      'Cannot restore backup: snapshot does not contain an active admin account.'
    );
  }

  const activePool = params.targetPool ?? pool;
  const activeSchema = params.targetSchema ?? ((process.env['PG_SEARCH_SCHEMA'] ?? '').trim() || 'public');

  // 2. Hold BACKUP_MUTATION_LOCK_KEY continuously across target re-verification,
  //    mandatory safety backup creation, TRUNCATE + restore transaction, and audit log.
  return withCrossInstanceBackupLock(async (ctx) => {
    if (params.hooks?.afterLockAcquired) {
      await params.hooks.afterLockAcquired();
    }

    const lockedRows = await ctx.lockDb
      .select()
      .from(backupLogs)
      .where(eq(backupLogs.id, params.backupId))
      .limit(1);
    if (lockedRows.length === 0) {
      throw new HttpError(404, 'Backup entry no longer exists');
    }
    const lockedLog = lockedRows[0];
    if (
      lockedLog.status === 'deleting' ||
      lockedLog.status === 'delete_partial' ||
      lockedLog.status === 'deleted'
    ) {
      throw new HttpError(
        409,
        'Backup entry is deleting or deleted and cannot be restored.',
        'BACKUP_UNAVAILABLE'
      );
    }
    if (
      lockedLog.fileName !== targetLog.fileName ||
      (lockedLog.checksumSha256 ?? '') !== (targetLog.checksumSha256 ?? '')
    ) {
      throw new HttpError(
        409,
        'Backup entry changed while preparing restore. Please retry verification.',
        'BACKUP_CHANGED'
      );
    }

    // 2a. Create mandatory pre-restore safety backup under the already-held lock (no nested lock!)
    const safety = await createDatabaseBackupWithLock(ctx, {
      backupType: 'safety',
      triggeredByUserId: params.triggeredByUserId,
      triggeredByEmail: params.triggeredByEmail,
      protectedFileNames: [lockedLog.fileName],
      hooks: params.safetyBackupHooks,
    });

    if (params.hooks?.beforeRestoreTruncate) {
      await params.hooks.beforeRestoreTruncate();
    }

    // 2b. Restore inside active PostgreSQL schema transaction on the SAME locked client
    const restoredCounts = await executeTransactionalSchemaRestore(
      verified.payload,
      activeSchema,
      activePool,
      ctx.client,
      { beforeRestoreCommit: params.hooks?.beforeRestoreCommit }
    );

    // 2c. Record restore audit log after the transaction commits, still under the mutation lock
    await logAudit(ctx.lockDb, {
      userId: params.triggeredByUserId,
      userEmail: params.triggeredByEmail,
      action: 'RESTORE_DATABASE_BACKUP',
      entityType: 'backup',
      entityId: params.backupId,
      newValues: {
        restoredFileName: lockedLog.fileName,
        source: verified.source,
        safetyBackupId: safety.backupLog.id,
        safetyFileName: safety.backupLog.fileName,
        restoredCounts,
      },
      reason: `Admin confirmed restore from ${lockedLog.fileName}`,
    });

    return {
      restoredBackupId: params.backupId,
      restoredFileName: lockedLog.fileName,
      source: verified.source,
      safetyBackup: safety.backupLog,
      restoredCounts,
    };
  }, activePool);
}

export async function deleteBackupById(params: {
  backupId: number;
  triggeredByUserId: number;
  triggeredByEmail: string;
  targetPool?: Pool;
  hooks?: BackupDeletionHooks;
  lockHooks?: BackupMutationHooks;
}): Promise<DeleteBackupResult> {
  return withCrossInstanceBackupLock(async (ctx) => {
    if (params.lockHooks?.afterLockAcquired) {
      await params.lockHooks.afterLockAcquired();
    }
    return executeSafeBackupDeletionLocked(ctx, {
      backupId: params.backupId,
      triggeredByUserId: params.triggeredByUserId,
      triggeredByEmail: params.triggeredByEmail,
      hooks: params.hooks,
    });
  }, params.targetPool ?? pool);
}

export async function recoverPendingBackupDeletions(options?: {
  targetPool?: Pool;
  hooks?: BackupDeletionHooks;
}): Promise<{
  attempted: number;
  completedIds: number[];
  failed: Array<{ backupId: number; error: string }>;
}> {
  return withCrossInstanceBackupLock(async (ctx) => {
    const pendingRows = await ctx.lockDb
      .select({ id: backupLogs.id })
      .from(backupLogs)
      .where(inArray(backupLogs.status, ['deleting', 'delete_partial']))
      .orderBy(asc(backupLogs.id));

    const completedIds: number[] = [];
    const failed: Array<{ backupId: number; error: string }> = [];

    for (const row of pendingRows) {
      try {
        await executeSafeBackupDeletionLocked(ctx, {
          backupId: row.id,
          triggeredByUserId: null,
          triggeredByEmail: 'startup-recovery',
          hooks: options?.hooks,
        });
        completedIds.push(row.id);
      } catch (err) {
        failed.push({
          backupId: row.id,
          error: sanitizeBackupErrorMessage(err),
        });
      }
    }

    return {
      attempted: pendingRows.length,
      completedIds,
      failed,
    };
  }, options?.targetPool ?? pool);
}

export async function getScheduledBackupAlert(
  executor: Pick<typeof db, 'select'> = db
): Promise<ScheduledBackupAlert> {
  const [latestScheduledFailureRows, latestSuccessRows, latestScheduledSuccessRows] =
    await Promise.all([
      executor
        .select()
        .from(backupLogs)
        .where(
          and(
            eq(backupLogs.backupType, 'scheduled'),
            inArray(backupLogs.status, [...SCHEDULED_FAILURE_STATUSES])
          )
        )
        .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id))
        .limit(1),
      executor
        .select()
        .from(backupLogs)
        .where(
          and(
            eq(backupLogs.status, 'success'),
            inArray(backupLogs.backupType, ['manual', 'scheduled'])
          )
        )
        .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id))
        .limit(1),
      executor
        .select()
        .from(backupLogs)
        .where(and(eq(backupLogs.backupType, 'scheduled'), eq(backupLogs.status, 'success')))
        .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id))
        .limit(1),
    ]);

  const failure = latestScheduledFailureRows[0] ?? null;
  const success = latestSuccessRows[0] ?? null;
  const scheduledSuccess = latestScheduledSuccessRows[0] ?? null;

  const isRowAfter = (
    a: { id: number; createdAt: Date | string },
    b: { id: number; createdAt: Date | string }
  ) => {
    const aMs = new Date(a.createdAt).getTime();
    const bMs = new Date(b.createdAt).getTime();
    return aMs > bMs || (aMs === bMs && a.id > b.id);
  };

  const hasActiveFailure = Boolean(failure && (!success || isRowAfter(failure, success)));

  return {
    hasActiveFailure,
    failedAt: hasActiveFailure && failure ? new Date(failure.createdAt).toISOString() : null,
    status: hasActiveFailure && failure ? failure.status : null,
    reason:
      hasActiveFailure && failure
        ? sanitizeBackupErrorMessage(
            failure.errorMessage ||
              (failure.status === 'cloud_failed'
                ? 'Cloud upload failed (local backup retained).'
                : 'Scheduled backup did not complete.')
          )
        : null,
    localBackupRetained: Boolean(
      hasActiveFailure &&
        failure &&
        failure.status !== 'failed' &&
        failure.fileName &&
        failure.sizeBytes > 0
    ),
    lastFailureId: hasActiveFailure && failure ? failure.id : null,
    lastScheduledSuccessAt: scheduledSuccess
      ? new Date(scheduledSuccess.createdAt).toISOString()
      : null,
    lastBackupSuccessAt: success ? new Date(success.createdAt).toISOString() : null,
  };
}

export interface EnrichedBackupEntry {
  id: number;
  backupType: string;
  status: string;
  fileName: string;
  checksumSha256: string;
  sizeBytes: number;
  rowCounts: Record<string, number>;
  retentionDays: number;
  errorMessage: string;
  deletionState: string;
  triggeredByUserId: number | null;
  createdAt: Date | string;
  storageProvider: 'supabase' | 'local';
  storageLocation: 'supabase+local' | 'supabase' | 'local' | 'missing';
  localAvailable: boolean;
  cloudAvailable: boolean;
  cloudBucket: string | null;
  cloudSizeBytes: number | null;
  cloudUploaded: boolean;
  cloudSizeVerified: boolean;
  cloudChecksumVerified: boolean;
  cloudVerificationStatus: 'checksum_verified' | 'size_verified' | 'uploaded' | 'local_only' | 'failed';
}

export async function listBackupsWithCloudStatus(limit = 50): Promise<{
  backups: EnrichedBackupEntry[];
  cloudStatus: SupabaseConnectionStatus;
  backupStorageInfo: ReturnType<typeof getBackupStorageInfo>;
  retentionDays: number;
  lastSuccessfulBackup: EnrichedBackupEntry | null;
  latestBackup: EnrichedBackupEntry | null;
  scheduledBackupAlert: ScheduledBackupAlert;
}> {
  const [logs, cloudCheckResult, backupAuditRows, scheduledBackupAlert] = await Promise.all([
    db
      .select()
      .from(backupLogs)
      .where(ne(backupLogs.status, 'deleted'))
      .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id))
      .limit(limit),
    checkSupabaseBackupConnectionWithObjects(),
    db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityType, 'backup'),
          inArray(auditLogs.action, [
            'MANUAL_BACKUP',
            'SCHEDULED_BACKUP',
            'SAFETY_BACKUP',
            'BACKUP_CLOUD_UPLOAD_FAILED',
          ])
        )
      )
      .orderBy(desc(auditLogs.id))
      .limit(200),
    getScheduledBackupAlert(),
  ]);

  const { cloudStatus, cloudObjects } = cloudCheckResult;
  const cloudMap = new Map<string, SupabaseBackupObjectInfo>(
    cloudObjects.map((o) => [o.fileName, o])
  );

  const auditByFileName = new Map<
    string,
    {
      bucket: string | null;
      provider: string;
      cloudUploaded: boolean;
      cloudSizeVerified: boolean;
      cloudChecksumVerified: boolean;
      cloudVerificationStatus?: string;
    }
  >();
  for (const a of backupAuditRows) {
    try {
      const parsed = JSON.parse(a.newValues || '{}') as {
        fileName?: string;
        bucket?: string | null;
        storageProvider?: string;
        cloudUploaded?: boolean;
        cloudSizeVerified?: boolean;
        cloudChecksumVerified?: boolean;
        cloudVerified?: boolean;
        cloudVerificationStatus?: string;
      };
      if (parsed.fileName && !auditByFileName.has(parsed.fileName)) {
        const checksumVerif = Boolean(parsed.cloudChecksumVerified ?? parsed.cloudVerified);
        auditByFileName.set(parsed.fileName, {
          bucket: parsed.bucket ?? null,
          provider: parsed.storageProvider ?? 'local',
          cloudUploaded: Boolean(parsed.cloudUploaded ?? checksumVerif),
          cloudSizeVerified: Boolean(parsed.cloudSizeVerified ?? checksumVerif),
          cloudChecksumVerified: checksumVerif,
          cloudVerificationStatus: parsed.cloudVerificationStatus,
        });
      }
    } catch {
      // ignore malformed historical audit JSON
    }
  }

  const supabaseCfg = getSupabaseBackupConfig();
  const backups: EnrichedBackupEntry[] = await Promise.all(
    logs.map(async (b) => {
      let localAvailable = false;
      if (b.fileName) {
        try {
          const safePath = resolveSafeBackupPath(b.fileName);
          await fs.stat(safePath);
          localAvailable = true;
        } catch {
          localAvailable = false;
        }
      }

      const cloudObj = b.fileName ? cloudMap.get(b.fileName) : undefined;
      const cloudAvailable = Boolean(cloudObj);
      const auditMeta = b.fileName ? auditByFileName.get(b.fileName) : undefined;

      const storageLocation: EnrichedBackupEntry['storageLocation'] =
        cloudAvailable && localAvailable
          ? 'supabase+local'
          : cloudAvailable
            ? 'supabase'
            : localAvailable
              ? 'local'
              : 'missing';

      const storageProvider: EnrichedBackupEntry['storageProvider'] =
        cloudAvailable || auditMeta?.provider === 'supabase' ? 'supabase' : 'local';

      let cloudVerificationStatus: EnrichedBackupEntry['cloudVerificationStatus'] = 'local_only';
      if (b.status === 'success' && (auditMeta?.cloudChecksumVerified || storageProvider === 'supabase')) {
        cloudVerificationStatus = auditMeta?.cloudChecksumVerified
          ? 'checksum_verified'
          : storageProvider === 'supabase'
            ? 'checksum_verified'
            : 'local_only';
      } else if (b.status === 'cloud_size_only') {
        cloudVerificationStatus = 'size_verified';
      } else if (b.status === 'cloud_unverified') {
        cloudVerificationStatus = 'uploaded';
      } else if (
        b.status === 'cloud_failed' ||
        b.status === 'failed' ||
        b.status === 'deleting' ||
        b.status === 'delete_partial'
      ) {
        cloudVerificationStatus = 'failed';
      } else if (storageProvider === 'local') {
        cloudVerificationStatus = 'local_only';
      }

      const cloudChecksumVerified = cloudVerificationStatus === 'checksum_verified';
      const cloudSizeVerified =
        cloudChecksumVerified ||
        cloudVerificationStatus === 'size_verified' ||
        Boolean(auditMeta?.cloudSizeVerified);
      const cloudUploaded =
        cloudSizeVerified ||
        cloudVerificationStatus === 'uploaded' ||
        cloudAvailable ||
        Boolean(auditMeta?.cloudUploaded);

      let parsedCounts: Record<string, number> = {};
      try {
        parsedCounts = JSON.parse(b.rowCounts);
      } catch {
        parsedCounts = {};
      }

      return {
        ...b,
        errorMessage: b.errorMessage ? sanitizeBackupErrorMessage(b.errorMessage) : '',
        deletionState: b.deletionState ?? '',
        rowCounts: parsedCounts,
        storageProvider,
        storageLocation,
        localAvailable,
        cloudAvailable,
        cloudBucket: cloudAvailable
          ? supabaseCfg.bucket
          : auditMeta?.bucket ?? (storageProvider === 'supabase' ? supabaseCfg.bucket : null),
        cloudSizeBytes: cloudObj?.sizeBytes ?? null,
        cloudUploaded,
        cloudSizeVerified,
        cloudChecksumVerified,
        cloudVerificationStatus,
      };
    })
  );

  const lastSuccessfulBackup = backups.find((b) => b.status === 'success') ?? null;
  const latestBackup = backups[0] ?? null;

  return {
    backups,
    cloudStatus,
    backupStorageInfo: getBackupStorageInfo(),
    retentionDays: getRetentionDays(),
    lastSuccessfulBackup,
    latestBackup,
    scheduledBackupAlert,
  };
}

export function startScheduledBackupLoop(options?: {
  allowInTest?: boolean;
  intervalMs?: number;
}): ReturnType<typeof setInterval> | null {
  if ((process.env['DISABLE_SCHEDULED_BACKUPS'] ?? '').trim().toLowerCase() === 'true') {
    return null;
  }
  if (process.env['NODE_ENV'] === 'test' && !options?.allowInTest) return null;
  if (scheduledBackupTimer) return scheduledBackupTimer;

  const intervalMs = options?.intervalMs ?? 24 * 60 * 60 * 1000;

  // Recover any pending or partial backup deletions from an earlier crash/restart first,
  // then execute the initial scheduled backup check cleanly under shared PG lock 904217.
  recoverPendingBackupDeletions()
    .catch((err) => {
      console.error('Startup backup deletion recovery failed:', err);
    })
    .finally(() => {
      runScheduledBackupOnce().catch((err) => {
        console.error('Initial startup scheduled backup failed:', err);
      });
    });

  scheduledBackupTimer = setInterval(() => {
    runScheduledBackupOnce().catch((err) => {
      console.error('Scheduled database backup failed:', err);
    });
  }, intervalMs);

  if (typeof scheduledBackupTimer.unref === 'function') {
    scheduledBackupTimer.unref();
  }
  return scheduledBackupTimer;
}

export function stopScheduledBackupLoop(): void {
  if (scheduledBackupTimer) {
    clearInterval(scheduledBackupTimer);
    scheduledBackupTimer = null;
  }
}
