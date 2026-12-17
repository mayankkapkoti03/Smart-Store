import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { db, pool } from '../../db/index.ts';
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
  checkSupabaseBackupConnection,
  deleteBackupsFromSupabase,
  downloadBackupFromSupabase,
  getSupabaseBackupConfig,
  isSupabaseBackupConfigured,
  listSupabaseBackups,
  uploadBackupToSupabase,
  type SupabaseBackupObjectInfo,
  type SupabaseConnectionStatus,
} from '../../lib/supabase.ts';
import { HttpError, logAudit } from '../helpers.ts';

type DbExecutor = Pick<typeof db, 'select' | 'insert' | 'execute'>;

export class CloudBackupUploadError extends Error {
  fileName: string;
  checksumSha256: string;
  sizeBytes: number;
  rowCounts: Record<string, number>;
  localSaved: boolean;

  constructor(
    message: string,
    meta: {
      fileName: string;
      checksumSha256: string;
      sizeBytes: number;
      rowCounts: Record<string, number>;
      localSaved: boolean;
    }
  ) {
    super(message);
    this.name = 'CloudBackupUploadError';
    this.fileName = meta.fileName;
    this.checksumSha256 = meta.checksumSha256;
    this.sizeBytes = meta.sizeBytes;
    this.rowCounts = meta.rowCounts;
    this.localSaved = meta.localSaved;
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
  const auditRows = await executor
    .select()
    .from(auditLogs)
    .orderBy(desc(auditLogs.createdAt))
    .limit(2000);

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

export async function pruneExpiredBackupsDetailed(
  retentionDays: number,
  executor: Pick<typeof db, 'select'> = db,
  protectedFiles: string[] = []
): Promise<{ localPruned: number; cloudPruned: number; totalPruned: number }> {
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

  // Never delete the latest verified/successful backup or explicitly protected backups
  const latestSuccessRows = await executor
    .select({ fileName: backupLogs.fileName })
    .from(backupLogs)
    .where(eq(backupLogs.status, 'success'))
    .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id))
    .limit(1);

  const protectedSet = new Set<string>(protectedFiles.filter(Boolean));
  if (latestSuccessRows[0]?.fileName) {
    protectedSet.add(latestSuccessRows[0].fileName);
  }

  // 1. Prune expired local disk backups where supported
  let localPruned = 0;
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

    backupFileStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (backupFileStats.length > 0) {
      protectedSet.add(backupFileStats[0].fileName);
    }

    for (const item of backupFileStats) {
      if (protectedSet.has(item.fileName)) continue;
      if (item.mtimeMs < cutoffMs) {
        await fs.unlink(item.fullPath);
        localPruned += 1;
      }
    }
  } catch (localErr) {
    console.warn('Local backup pruning skipped or failed:', localErr);
  }

  // 2. Prune expired Supabase Storage cloud backups (protecting newest & last verified backup)
  let cloudPruned = 0;
  if (isSupabaseBackupConfigured()) {
    try {
      const cloudObjects = await listSupabaseBackups();
      const scored = cloudObjects
        .map((obj) => ({
          fileName: obj.fileName,
          timestampMs: parseBackupTimestampMs(obj.fileName, obj.createdAt ?? obj.updatedAt) ?? Date.now(),
        }))
        .sort((a, b) => b.timestampMs - a.timestampMs);

      if (scored.length > 0) {
        protectedSet.add(scored[0].fileName);
      }

      const toDelete = scored
        .filter((item) => !protectedSet.has(item.fileName) && item.timestampMs < cutoffMs)
        .map((item) => item.fileName);

      if (toDelete.length > 0) {
        cloudPruned = await deleteBackupsFromSupabase(toDelete);
      }
    } catch (cloudErr) {
      console.warn('Supabase cloud backup pruning failed:', cloudErr);
    }
  }

  return {
    localPruned,
    cloudPruned,
    totalPruned: localPruned + cloudPruned,
  };
}

export async function pruneExpiredBackups(
  retentionDays: number,
  executor: Pick<typeof db, 'select'> = db,
  protectedFiles: string[] = []
): Promise<number> {
  const res = await pruneExpiredBackupsDetailed(retentionDays, executor, protectedFiles);
  return res.totalPruned;
}

async function performBackupWriteAndLog(
  executor: DbExecutor,
  params: {
    backupType: 'manual' | 'scheduled' | 'safety';
    triggeredByUserId?: number | null;
    triggeredByEmail?: string;
    fileName: string;
    filePath: string;
    retentionDays: number;
  }
) {
  const payload = await buildBackupPayload(executor);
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
  let cloudResult: {
    bucket: string;
    objectPath: string;
    sizeBytes: number;
    checksumSha256: string;
    verified: boolean;
  } | null = null;

  if (supabaseConfigured) {
    try {
      cloudResult = await uploadBackupToSupabase(params.fileName, jsonBuffer, checksumSha256);
    } catch (cloudErr) {
      const cloudMessage =
        cloudErr instanceof Error ? cloudErr.message : 'Supabase Storage upload failed';
      throw new CloudBackupUploadError(cloudMessage, {
        fileName: params.fileName,
        checksumSha256,
        sizeBytes: expectedSizeBytes,
        rowCounts: payload.rowCounts,
        localSaved,
      });
    }
  }

  const [inserted] = await executor
    .insert(backupLogs)
    .values({
      backupType: params.backupType,
      status: 'success',
      fileName: params.fileName,
      checksumSha256,
      sizeBytes: expectedSizeBytes,
      rowCounts: JSON.stringify(payload.rowCounts),
      retentionDays: params.retentionDays,
      errorMessage: localErrorMessage ? `Cloud succeeded; local copy note: ${localErrorMessage}` : '',
      triggeredByUserId: params.triggeredByUserId ?? null,
    })
    .returning();

  const auditAction =
    params.backupType === 'scheduled'
      ? 'SCHEDULED_BACKUP'
      : params.backupType === 'safety'
        ? 'SAFETY_BACKUP'
        : 'MANUAL_BACKUP';

  await logAudit(executor, {
    userId: params.triggeredByUserId ?? null,
    userEmail: params.triggeredByEmail ?? 'system',
    action: auditAction,
    entityType: 'backup',
    entityId: inserted.id,
    newValues: {
      fileName: params.fileName,
      checksumSha256,
      sizeBytes: expectedSizeBytes,
      storageProvider: cloudResult ? 'supabase' : 'local',
      bucket: cloudResult?.bucket ?? null,
      objectPath: cloudResult?.objectPath ?? null,
      cloudVerified: Boolean(cloudResult?.verified),
      localSaved,
      rowCounts: payload.rowCounts,
    },
  });

  const pruneResult = await pruneExpiredBackupsDetailed(params.retentionDays, executor, [
    params.fileName,
  ]);
  if (pruneResult.totalPruned > 0) {
    await logAudit(executor, {
      userId: params.triggeredByUserId ?? null,
      userEmail: params.triggeredByEmail ?? 'system',
      action: 'PRUNE_EXPIRED_BACKUPS',
      entityType: 'backup',
      entityId: inserted.id,
      details: {
        retentionDays: params.retentionDays,
        localPruned: pruneResult.localPruned,
        cloudPruned: pruneResult.cloudPruned,
      },
    });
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

async function recordCloudFailureRetainingLocal(params: {
  backupType: 'manual' | 'scheduled' | 'safety';
  triggeredByUserId?: number | null;
  triggeredByEmail?: string;
  retentionDays: number;
  err: CloudBackupUploadError;
}) {
  const errorMsg = params.err.localSaved
    ? `Local backup retained (${params.err.fileName}), but Supabase Storage upload failed: ${params.err.message}`
    : `Supabase Storage upload failed: ${params.err.message}`;

  const [logged] = await db
    .insert(backupLogs)
    .values({
      backupType: params.backupType,
      status: 'cloud_failed',
      fileName: params.err.fileName,
      checksumSha256: params.err.checksumSha256,
      sizeBytes: params.err.sizeBytes,
      rowCounts: JSON.stringify(params.err.rowCounts),
      retentionDays: params.retentionDays,
      errorMessage: errorMsg,
      triggeredByUserId: params.triggeredByUserId ?? null,
    })
    .returning();

  await logAudit(db, {
    userId: params.triggeredByUserId ?? null,
    userEmail: params.triggeredByEmail ?? 'system',
    action: 'BACKUP_CLOUD_UPLOAD_FAILED',
    entityType: 'backup',
    entityId: logged?.id ?? '',
    newValues: {
      fileName: params.err.fileName,
      checksumSha256: params.err.checksumSha256,
      sizeBytes: params.err.sizeBytes,
      localSaved: params.err.localSaved,
      error: params.err.message,
    },
  }).catch((auditErr) => console.error('Failed to write backup failure audit log:', auditErr));

  return logged;
}

export async function createDatabaseBackup(params: {
  backupType: 'manual' | 'scheduled' | 'safety';
  triggeredByUserId?: number | null;
  triggeredByEmail?: string;
}) {
  const retentionDays = getRetentionDays();
  const backupDir = getBackupDir();
  await fs.mkdir(backupDir, { recursive: true }).catch(() => undefined);

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  const fileName = `coco-backup-${stamp}-${suffix}.json`;
  const filePath = resolveSafeBackupPath(fileName);

  try {
    return await db.transaction(async (tx) =>
      performBackupWriteAndLog(tx, {
        ...params,
        fileName,
        filePath,
        retentionDays,
      })
    );
  } catch (error) {
    if (error instanceof CloudBackupUploadError) {
      // NEVER delete the local backup file when cloud upload fails
      const logged = await recordCloudFailureRetainingLocal({
        backupType: params.backupType,
        triggeredByUserId: params.triggeredByUserId,
        triggeredByEmail: params.triggeredByEmail,
        retentionDays,
        err: error,
      });
      throw new HttpError(
        502,
        logged?.errorMessage || `Supabase cloud upload failed (local backup retained): ${error.message}`,
        'CLOUD_BACKUP_FAILED'
      );
    }

    await fs.unlink(filePath).catch(() => undefined);
    const message = error instanceof Error ? error.message : 'Unknown backup error';
    await db
      .insert(backupLogs)
      .values({
        backupType: params.backupType,
        status: 'failed',
        fileName,
        retentionDays,
        errorMessage: message,
        triggeredByUserId: params.triggeredByUserId ?? null,
      })
      .catch((logErr) => console.error('Failed to write backup failure log:', logErr));
    throw error;
  }
}

export interface ScheduledBackupResult {
  skipped: boolean;
  reason?: string;
  backupLog?: typeof backupLogs.$inferSelect;
  filePath?: string;
  checksumSha256?: string;
}

const SCHEDULED_BACKUP_LOCK_KEY = 904216;
const SCHEDULED_DEDUP_WINDOW_MS = 23 * 60 * 60 * 1000;
let activeScheduledBackupPromise: Promise<ScheduledBackupResult> | null = null;
let scheduledBackupTimer: ReturnType<typeof setInterval> | null = null;

export async function runScheduledBackupOnce(options?: {
  force?: boolean;
  dedupWindowMs?: number;
}): Promise<ScheduledBackupResult> {
  if (activeScheduledBackupPromise) {
    return activeScheduledBackupPromise;
  }

  activeScheduledBackupPromise = (async () => {
    const retentionDays = getRetentionDays();
    const backupDir = getBackupDir();
    await fs.mkdir(backupDir, { recursive: true }).catch(() => undefined);

    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const suffix = crypto.randomBytes(3).toString('hex');
    const fileName = `coco-backup-${stamp}-${suffix}.json`;
    const filePath = resolveSafeBackupPath(fileName);
    const dedupMs = options?.dedupWindowMs ?? SCHEDULED_DEDUP_WINDOW_MS;

    try {
      return await db.transaction(async (tx) => {
        const lockResult = await tx.execute(
          sql`SELECT pg_try_advisory_xact_lock(${SCHEDULED_BACKUP_LOCK_KEY}) AS acquired`
        );
        const acquired = Boolean(
          (lockResult.rows?.[0] as { acquired?: boolean } | undefined)?.acquired
        );
        if (!acquired) {
          return { skipped: true, reason: 'lock_held_by_another_instance' };
        }

        if (!options?.force) {
          const recentRows = await tx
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

        const result = await performBackupWriteAndLog(tx, {
          backupType: 'scheduled',
          triggeredByUserId: null,
          triggeredByEmail: 'scheduler',
          fileName,
          filePath,
          retentionDays,
        });
        return {
          skipped: false,
          backupLog: result.backupLog,
          filePath: result.filePath,
          checksumSha256: result.checksumSha256,
        };
      });
    } catch (error) {
      if (error instanceof CloudBackupUploadError) {
        await recordCloudFailureRetainingLocal({
          backupType: 'scheduled',
          triggeredByUserId: null,
          triggeredByEmail: 'scheduler',
          retentionDays,
          err: error,
        });
        throw new HttpError(
          502,
          `Scheduled backup cloud upload failed (local copy retained): ${error.message}`,
          'CLOUD_BACKUP_FAILED'
        );
      }

      await fs.unlink(filePath).catch(() => undefined);
      const message = error instanceof Error ? error.message : 'Unknown scheduled backup error';
      console.error('Scheduled database backup failed:', error);
      await db
        .insert(backupLogs)
        .values({
          backupType: 'scheduled',
          status: 'failed',
          fileName,
          retentionDays,
          errorMessage: message,
          triggeredByUserId: null,
        })
        .catch((logErr) => console.error('Failed to write scheduled backup failure log:', logErr));
      throw error;
    }
  })().finally(() => {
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
  if (!payload || typeof payload !== 'object' || !payload.data) {
    return { valid: false, errors: ['Missing backup data payload'] };
  }

  const d = payload.data;
  const requiredArrays: Array<keyof BackupPayload['data']> = [
    'users',
    'suppliers',
    'products',
    'customers',
    'creditTransactions',
    'sales',
    'saleItems',
    'salePayments',
    'purchases',
    'purchaseItems',
    'supplierPayments',
    'expenses',
  ];
  for (const key of requiredArrays) {
    if (!Array.isArray(d[key])) {
      errors.push(`Missing or invalid table array: ${key}`);
    }
  }
  if (errors.length > 0) return { valid: false, errors };

  const saleIds = new Set(d.sales.map((s) => Number(s.id)));
  const productIds = new Set(d.products.map((p) => Number(p.id)));
  const customerIds = new Set(d.customers.map((c) => Number(c.id)));
  const purchaseIds = new Set(d.purchases.map((p) => Number(p.id)));
  const supplierIds = new Set(d.suppliers.map((s) => Number(s.id)));

  for (const item of d.saleItems) {
    if (!saleIds.has(Number(item.saleId))) errors.push(`Orphan saleItem saleId=${item.saleId}`);
    if (!productIds.has(Number(item.productId))) {
      errors.push(`Orphan saleItem productId=${item.productId}`);
    }
  }
  for (const pay of d.salePayments) {
    if (!saleIds.has(Number(pay.saleId))) errors.push(`Orphan salePayment saleId=${pay.saleId}`);
  }
  if (Array.isArray(d.saleRefunds)) {
    const refundIds = new Set(d.saleRefunds.map((r) => Number(r.id)));
    for (const ref of d.saleRefunds) {
      if (!saleIds.has(Number(ref.saleId))) errors.push(`Orphan saleRefund saleId=${ref.saleId}`);
    }
    if (Array.isArray(d.saleRefundItems)) {
      for (const ri of d.saleRefundItems) {
        if (!refundIds.has(Number(ri.refundId))) {
          errors.push(`Orphan saleRefundItem refundId=${ri.refundId}`);
        }
        if (!productIds.has(Number(ri.productId))) {
          errors.push(`Orphan saleRefundItem productId=${ri.productId}`);
        }
      }
    }
  }
  for (const tx of d.creditTransactions) {
    if (!customerIds.has(Number(tx.customerId))) {
      errors.push(`Orphan creditTransaction customerId=${tx.customerId}`);
    }
  }
  for (const sp of d.supplierPayments) {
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
  if (!log.fileName) throw new HttpError(400, 'Backup file is not available for this log entry');

  const { buffer, source } = await readBackupBytesByFileName(log.fileName, options);
  const rawJson = buffer.toString('utf8');

  const computedHash = crypto.createHash('sha256').update(buffer).digest('hex');
  const checksumValid = log.checksumSha256 ? computedHash === log.checksumSha256 : true;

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
      ...(checksumValid ? [] : ['SHA-256 checksum mismatch! Backup file may have been modified.']),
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
  targetPool: Pool = pool
): Promise<Record<string, number>> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(targetSchema)) {
    throw new HttpError(400, 'Invalid PostgreSQL target schema identifier');
  }

  const integrity = validateBackupPayloadIntegrity(payload);
  if (!integrity.valid) {
    throw new HttpError(400, `Backup integrity check failed: ${integrity.errors.join('; ')}`);
  }

  const client = await targetPool.connect();
  const restoredCounts: Record<string, number> = {};

  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL search_path TO "${targetSchema}"`);

    const existingBackupLogRows = (
      await client.query(
        `SELECT id, backup_type, status, file_name, checksum_sha256, size_bytes, row_counts, retention_days, error_message, triggered_by_user_id, created_at FROM "${targetSchema}"."backup_logs" ORDER BY id ASC`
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
          if (c.isDate) return new Date(String(val));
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
          `INSERT INTO "${targetSchema}"."backup_logs" (id, backup_type, status, file_name, checksum_sha256, size_bytes, row_counts, retention_days, error_message, triggered_by_user_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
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
            safeUserId,
            logRow['created_at'],
          ]
        );
      }
      await client.query(
        `SELECT setval(pg_get_serial_sequence('"${targetSchema}"."backup_logs"', 'id'), COALESCE((SELECT MAX(id) FROM "${targetSchema}"."backup_logs"), 1), true)`
      );
    }

    await client.query('COMMIT');
    return restoredCounts;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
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

  // 1. Download/read and validate candidate backup BEFORE creating safety backup or modifying DB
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

  // 2. Create mandatory pre-restore safety backup of current database FIRST
  const safety = await createDatabaseBackup({
    backupType: 'safety',
    triggeredByUserId: params.triggeredByUserId,
    triggeredByEmail: params.triggeredByEmail,
  });

  // 3. Restore inside active PostgreSQL schema transaction (rolls back completely on any failure)
  const activeSchema = (process.env['PG_SEARCH_SCHEMA'] ?? '').trim() || 'public';
  const restoredCounts = await executeTransactionalSchemaRestore(
    verified.payload,
    activeSchema,
    pool
  );

  // 4. Record restore audit log after the transaction commits
  await logAudit(db, {
    userId: params.triggeredByUserId,
    userEmail: params.triggeredByEmail,
    action: 'RESTORE_DATABASE_BACKUP',
    entityType: 'backup',
    entityId: params.backupId,
    newValues: {
      restoredFileName: targetLog.fileName,
      source: verified.source,
      safetyBackupId: safety.backupLog.id,
      safetyFileName: safety.backupLog.fileName,
      restoredCounts,
    },
    reason: `Admin confirmed restore from ${targetLog.fileName}`,
  });

  return {
    restoredBackupId: params.backupId,
    restoredFileName: targetLog.fileName,
    source: verified.source,
    safetyBackup: safety.backupLog,
    restoredCounts,
  };
}

export async function deleteBackupById(params: {
  backupId: number;
  triggeredByUserId: number;
  triggeredByEmail: string;
}) {
  const rows = await db
    .select()
    .from(backupLogs)
    .where(eq(backupLogs.id, params.backupId))
    .limit(1);
  if (rows.length === 0) {
    throw new HttpError(404, 'Backup entry not found');
  }
  const target = rows[0];

  // Never allow deleting the last remaining known-good verified backup
  if (target.status === 'success') {
    const successfulRows = await db
      .select({ id: backupLogs.id })
      .from(backupLogs)
      .where(eq(backupLogs.status, 'success'));

    if (successfulRows.length <= 1) {
      throw new HttpError(
        400,
        'Cannot delete the last known-good verified backup. Create another verified backup first.'
      );
    }
  }

  let deletedFromCloud = false;
  let deletedFromLocal = false;

  if (target.fileName) {
    if (isSupabaseBackupConfigured()) {
      const removed = await deleteBackupsFromSupabase([target.fileName]);
      deletedFromCloud = removed > 0;
    }

    try {
      const safePath = resolveSafeBackupPath(target.fileName);
      await fs.unlink(safePath);
      deletedFromLocal = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  await db.delete(backupLogs).where(eq(backupLogs.id, params.backupId));

  await logAudit(db, {
    userId: params.triggeredByUserId,
    userEmail: params.triggeredByEmail,
    action: 'DELETE_DATABASE_BACKUP',
    entityType: 'backup',
    entityId: params.backupId,
    oldValues: {
      fileName: target.fileName,
      backupType: target.backupType,
      status: target.status,
      checksumSha256: target.checksumSha256,
    },
    details: { deletedFromCloud, deletedFromLocal },
  });

  return {
    deletedBackupId: params.backupId,
    fileName: target.fileName,
    deletedFromCloud,
    deletedFromLocal,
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
  triggeredByUserId: number | null;
  createdAt: Date | string;
  storageProvider: 'supabase' | 'local';
  storageLocation: 'supabase+local' | 'supabase' | 'local' | 'missing';
  localAvailable: boolean;
  cloudAvailable: boolean;
  cloudBucket: string | null;
  cloudSizeBytes: number | null;
}

export async function listBackupsWithCloudStatus(limit = 50): Promise<{
  backups: EnrichedBackupEntry[];
  cloudStatus: SupabaseConnectionStatus;
  backupStorageInfo: ReturnType<typeof getBackupStorageInfo>;
  retentionDays: number;
  lastSuccessfulBackup: EnrichedBackupEntry | null;
  latestBackup: EnrichedBackupEntry | null;
}> {
  const [logs, cloudStatus, backupAuditRows] = await Promise.all([
    db.select().from(backupLogs).orderBy(desc(backupLogs.createdAt), desc(backupLogs.id)).limit(limit),
    checkSupabaseBackupConnection(),
    db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityType, 'backup'),
          inArray(auditLogs.action, ['MANUAL_BACKUP', 'SCHEDULED_BACKUP', 'SAFETY_BACKUP'])
        )
      )
      .orderBy(desc(auditLogs.id))
      .limit(150),
  ]);

  let cloudMap = new Map<string, SupabaseBackupObjectInfo>();
  if (cloudStatus.configured && cloudStatus.connected) {
    try {
      const cloudObjects = await listSupabaseBackups();
      cloudMap = new Map(cloudObjects.map((o) => [o.fileName, o]));
    } catch {
      // cloudStatus already captures connection issues if needed
    }
  }

  const auditByFileName = new Map<string, { bucket: string | null; provider: string }>();
  for (const a of backupAuditRows) {
    try {
      const parsed = JSON.parse(a.newValues || '{}') as {
        fileName?: string;
        bucket?: string | null;
        storageProvider?: string;
      };
      if (parsed.fileName && !auditByFileName.has(parsed.fileName)) {
        auditByFileName.set(parsed.fileName, {
          bucket: parsed.bucket ?? null,
          provider: parsed.storageProvider ?? 'local',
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

      let parsedCounts: Record<string, number> = {};
      try {
        parsedCounts = JSON.parse(b.rowCounts);
      } catch {
        parsedCounts = {};
      }

      return {
        ...b,
        rowCounts: parsedCounts,
        storageProvider,
        storageLocation,
        localAvailable,
        cloudAvailable,
        cloudBucket: cloudAvailable
          ? supabaseCfg.bucket
          : auditMeta?.bucket ?? (storageProvider === 'supabase' ? supabaseCfg.bucket : null),
        cloudSizeBytes: cloudObj?.sizeBytes ?? null,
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
  };
}

export function startScheduledBackupLoop(options?: {
  allowInTest?: boolean;
  intervalMs?: number;
}): ReturnType<typeof setInterval> | null {
  if (process.env['NODE_ENV'] === 'test' && !options?.allowInTest) return null;
  if (scheduledBackupTimer) return scheduledBackupTimer;

  const intervalMs = options?.intervalMs ?? 24 * 60 * 60 * 1000;

  // Execute first scheduled backup immediately after successful startup
  runScheduledBackupOnce().catch((err) => {
    console.error('Initial startup scheduled backup failed:', err);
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
