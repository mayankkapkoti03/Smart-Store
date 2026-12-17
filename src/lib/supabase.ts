import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const DEFAULT_SUPABASE_BACKUP_BUCKET = 'coco-smart-store-backups';

export interface SupabaseBackupConfig {
  url: string;
  bucket: string;
  configured: boolean;
}

export interface SupabaseConnectionStatus {
  provider: 'Supabase Storage';
  configured: boolean;
  connected: boolean;
  status: 'connected' | 'not_configured' | 'error';
  bucket: string;
  isPrivate: boolean | null;
  cloudBackupCount: number | null;
  message: string;
  checkedAt: string;
}

export interface SupabaseBackupObjectInfo {
  fileName: string;
  sizeBytes: number;
  createdAt: string | null;
  updatedAt: string | null;
}

let cachedClient: SupabaseClient | null = null;
let cachedKeyFingerprint = '';

function sanitizeSupabaseError(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown })?.message === 'string'
        ? (error as { message: string }).message
        : fallback;

  // Never echo secret keys or Bearer credentials in returned messages
  const secretKey = (process.env['SUPABASE_SECRET_KEY'] ?? '').trim();
  let safe = raw || fallback;
  if (secretKey) {
    safe = safe.split(secretKey).join('[REDACTED]');
  }
  safe = safe.replace(/sb_secret_[A-Za-z0-9_-]+/g, '[REDACTED]');
  safe = safe.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  return safe;
}

function validateSafeSupabaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') return true;
    // Allow local HTTP only for automated local test harnesses
    if (
      parsed.protocol === 'http:' &&
      process.env['NODE_ENV'] === 'test' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function getSupabaseBackupConfig(): SupabaseBackupConfig {
  const url = (process.env['SUPABASE_URL'] ?? '').trim();
  const secretKey = (process.env['SUPABASE_SECRET_KEY'] ?? '').trim();
  const bucket = (process.env['SUPABASE_BACKUP_BUCKET'] ?? '').trim() || DEFAULT_SUPABASE_BACKUP_BUCKET;

  return {
    url,
    bucket,
    configured: Boolean(url && secretKey && validateSafeSupabaseUrl(url)),
  };
}

export function isSupabaseBackupConfigured(): boolean {
  return getSupabaseBackupConfig().configured;
}

export function resetSupabaseBackupClient(): void {
  cachedClient = null;
  cachedKeyFingerprint = '';
}

export function getSupabaseStorageClient(): SupabaseClient | null {
  const url = (process.env['SUPABASE_URL'] ?? '').trim();
  const secretKey = (process.env['SUPABASE_SECRET_KEY'] ?? '').trim();
  if (!url || !secretKey || !validateSafeSupabaseUrl(url)) {
    cachedClient = null;
    cachedKeyFingerprint = '';
    return null;
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(`${url}::${secretKey}`, 'utf8')
    .digest('hex');

  if (!cachedClient || cachedKeyFingerprint !== fingerprint) {
    cachedClient = createClient(url, secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedKeyFingerprint = fingerprint;
  }

  return cachedClient;
}

export function validateSafeBackupObjectName(fileName: string): string {
  const trimmed = fileName.trim();
  if (
    !trimmed ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    !/^[a-zA-Z0-9._-]+$/.test(trimmed)
  ) {
    throw new Error('Invalid backup object filename');
  }
  return trimmed;
}

export async function checkSupabaseBackupConnection(): Promise<SupabaseConnectionStatus> {
  const checkedAt = new Date().toISOString();
  const rawUrl = (process.env['SUPABASE_URL'] ?? '').trim();
  const rawKey = (process.env['SUPABASE_SECRET_KEY'] ?? '').trim();
  const bucket = (process.env['SUPABASE_BACKUP_BUCKET'] ?? '').trim() || DEFAULT_SUPABASE_BACKUP_BUCKET;

  if (!rawUrl || !rawKey) {
    return {
      provider: 'Supabase Storage',
      configured: false,
      connected: false,
      status: 'not_configured',
      bucket,
      isPrivate: null,
      cloudBackupCount: null,
      message:
        'Supabase cloud backups are not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY in backend environment variables.',
      checkedAt,
    };
  }

  if (!validateSafeSupabaseUrl(rawUrl)) {
    return {
      provider: 'Supabase Storage',
      configured: false,
      connected: false,
      status: 'error',
      bucket,
      isPrivate: null,
      cloudBackupCount: null,
      message: 'SUPABASE_URL must be a valid https:// project URL.',
      checkedAt,
    };
  }

  const client = getSupabaseStorageClient();
  if (!client) {
    return {
      provider: 'Supabase Storage',
      configured: false,
      connected: false,
      status: 'not_configured',
      bucket,
      isPrivate: null,
      cloudBackupCount: null,
      message: 'Supabase Storage client could not be initialized.',
      checkedAt,
    };
  }

  try {
    let isPrivate: boolean | null = null;
    const bucketRes = await client.storage.getBucket(bucket);
    if (bucketRes.error) {
      const msg = sanitizeSupabaseError(bucketRes.error, 'Unable to access storage bucket');
      // Some scoped tokens may allow object operations even if getBucket metadata is restricted; verify list access
      const listFallback = await client.storage.from(bucket).list('', { limit: 100 });
      if (listFallback.error) {
        return {
          provider: 'Supabase Storage',
          configured: true,
          connected: false,
          status: 'error',
          bucket,
          isPrivate: null,
          cloudBackupCount: null,
          message: `Cannot access bucket "${bucket}": ${msg}`,
          checkedAt,
        };
      }
      const backupCount = (listFallback.data ?? []).filter(
        (item) => item.name.startsWith('coco-backup-') && item.name.endsWith('.json')
      ).length;
      return {
        provider: 'Supabase Storage',
        configured: true,
        connected: true,
        status: 'connected',
        bucket,
        isPrivate: null,
        cloudBackupCount: backupCount,
        message: `Connected to Supabase Storage bucket "${bucket}".`,
        checkedAt,
      };
    }

    isPrivate = bucketRes.data?.public === false;
    if (!isPrivate) {
      return {
        provider: 'Supabase Storage',
        configured: true,
        connected: false,
        status: 'error',
        bucket,
        isPrivate: false,
        cloudBackupCount: null,
        message: `Security check failed: Supabase bucket "${bucket}" is set to PUBLIC. Make it private before storing backups.`,
        checkedAt,
      };
    }

    const listRes = await client.storage.from(bucket).list('', {
      limit: 200,
      sortBy: { column: 'created_at', order: 'desc' },
    });
    if (listRes.error) {
      return {
        provider: 'Supabase Storage',
        configured: true,
        connected: false,
        status: 'error',
        bucket,
        isPrivate,
        cloudBackupCount: null,
        message: `Bucket "${bucket}" read check failed: ${sanitizeSupabaseError(
          listRes.error,
          'List failed'
        )}`,
        checkedAt,
      };
    }

    const cloudBackupCount = (listRes.data ?? []).filter(
      (item) => item.name.startsWith('coco-backup-') && item.name.endsWith('.json')
    ).length;

    return {
      provider: 'Supabase Storage',
      configured: true,
      connected: true,
      status: 'connected',
      bucket,
      isPrivate: true,
      cloudBackupCount,
      message: `Connected to private Supabase Storage bucket "${bucket}".`,
      checkedAt,
    };
  } catch (error) {
    return {
      provider: 'Supabase Storage',
      configured: true,
      connected: false,
      status: 'error',
      bucket,
      isPrivate: null,
      cloudBackupCount: null,
      message: `Supabase Storage connection failed: ${sanitizeSupabaseError(
        error,
        'Connection error'
      )}`,
      checkedAt,
    };
  }
}

export async function uploadBackupToSupabase(
  fileName: string,
  jsonBuffer: Buffer,
  expectedSha256: string
): Promise<{
  bucket: string;
  objectPath: string;
  sizeBytes: number;
  checksumSha256: string;
  verified: boolean;
}> {
  const client = getSupabaseStorageClient();
  const { bucket } = getSupabaseBackupConfig();
  if (!client) {
    throw new Error('Supabase Storage is not configured on the backend.');
  }

  const safeName = validateSafeBackupObjectName(fileName);

  // Guard against uploading backups to a public bucket if bucket metadata is readable
  const bucketCheck = await client.storage.getBucket(bucket).catch(() => null);
  if (bucketCheck?.data && bucketCheck.data.public === true) {
    throw new Error(
      `Refused to upload backup: Supabase bucket "${bucket}" is public. Change the bucket to Private first.`
    );
  }

  const { error: uploadError } = await client.storage.from(bucket).upload(safeName, jsonBuffer, {
    contentType: 'application/json',
    upsert: false,
  });
  if (uploadError) {
    throw new Error(
      `Supabase Storage upload failed: ${sanitizeSupabaseError(uploadError, 'Upload error')}`
    );
  }

  // Verify the uploaded file in Supabase Storage (size + SHA-256 checksum)
  const expectedSize = jsonBuffer.byteLength;
  const maxRoundTripVerifyBytes = 25 * 1024 * 1024;

  if (expectedSize <= maxRoundTripVerifyBytes) {
    const { data: downloadedBlob, error: verifyDownloadError } = await client.storage
      .from(bucket)
      .download(safeName);

    if (verifyDownloadError || !downloadedBlob) {
      throw new Error(
        `Cloud backup upload verification failed: ${sanitizeSupabaseError(
          verifyDownloadError,
          'Could not read back uploaded backup object'
        )}`
      );
    }

    const verifiedBuffer = Buffer.from(await downloadedBlob.arrayBuffer());
    if (verifiedBuffer.byteLength !== expectedSize) {
      throw new Error(
        `Cloud backup size mismatch after upload (expected ${expectedSize} bytes, got ${verifiedBuffer.byteLength} bytes).`
      );
    }

    const verifiedHash = crypto.createHash('sha256').update(verifiedBuffer).digest('hex');
    if (verifiedHash !== expectedSha256) {
      throw new Error('Cloud backup SHA-256 checksum verification failed after upload.');
    }
  } else {
    const { data: listItems, error: listError } = await client.storage.from(bucket).list('', {
      search: safeName,
      limit: 10,
    });
    const matched = (listItems ?? []).find((item) => item.name === safeName);
    const listedSize = Number(
      (matched?.metadata as { size?: unknown } | undefined)?.size ?? NaN
    );
    if (listError || !matched || (Number.isFinite(listedSize) && listedSize !== expectedSize)) {
      throw new Error('Cloud backup object size verification failed after upload.');
    }
  }

  return {
    bucket,
    objectPath: safeName,
    sizeBytes: expectedSize,
    checksumSha256: expectedSha256,
    verified: true,
  };
}

export async function listSupabaseBackups(): Promise<SupabaseBackupObjectInfo[]> {
  const client = getSupabaseStorageClient();
  const { bucket } = getSupabaseBackupConfig();
  if (!client) return [];

  const { data, error } = await client.storage.from(bucket).list('', {
    limit: 200,
    sortBy: { column: 'created_at', order: 'desc' },
  });
  if (error) {
    throw new Error(
      `Failed to list Supabase backups: ${sanitizeSupabaseError(error, 'List error')}`
    );
  }

  return (data ?? [])
    .filter((item) => item.name.startsWith('coco-backup-') && item.name.endsWith('.json'))
    .map((item) => {
      const metaSize = Number((item.metadata as { size?: unknown } | undefined)?.size ?? 0);
      return {
        fileName: item.name,
        sizeBytes: Number.isFinite(metaSize) ? metaSize : 0,
        createdAt: typeof item.created_at === 'string' ? item.created_at : null,
        updatedAt: typeof item.updated_at === 'string' ? item.updated_at : null,
      };
    });
}

export async function downloadBackupFromSupabase(fileName: string): Promise<Buffer> {
  const client = getSupabaseStorageClient();
  const { bucket } = getSupabaseBackupConfig();
  if (!client) {
    throw new Error('Supabase Storage is not configured on the backend.');
  }

  const safeName = validateSafeBackupObjectName(fileName);
  const { data, error } = await client.storage.from(bucket).download(safeName);
  if (error || !data) {
    throw new Error(
      `Failed to download backup from Supabase Storage: ${sanitizeSupabaseError(
        error,
        'Object not found'
      )}`
    );
  }

  return Buffer.from(await data.arrayBuffer());
}

export async function deleteBackupsFromSupabase(fileNames: string[]): Promise<number> {
  const client = getSupabaseStorageClient();
  const { bucket } = getSupabaseBackupConfig();
  if (!client || fileNames.length === 0) return 0;

  const safeNames = fileNames.map((n) => validateSafeBackupObjectName(n));
  let deleted = 0;

  for (let i = 0; i < safeNames.length; i += 100) {
    const chunk = safeNames.slice(i, i + 100);
    const { data, error } = await client.storage.from(bucket).remove(chunk);
    if (error) {
      throw new Error(
        `Failed to delete backup from Supabase Storage: ${sanitizeSupabaseError(
          error,
          'Delete error'
        )}`
      );
    }
    deleted += Array.isArray(data) ? data.length : chunk.length;
  }

  return deleted;
}
