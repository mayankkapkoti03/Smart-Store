import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const DEV_SUPABASE_BACKUP_BUCKET = 'coco-smart-store-backups';
export const PROD_SUPABASE_BACKUP_BUCKET = 'coco-smart-store-backups-prod';
export const DEFAULT_SUPABASE_BACKUP_BUCKET = DEV_SUPABASE_BACKUP_BUCKET;
export const DEFAULT_SUPABASE_LIST_PAGE_SIZE = 100;
const MAX_LIST_PAGES = 500;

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
  fileSizeLimitBytes: number | null;
  message: string;
  checkedAt: string;
}

export interface SupabaseBackupObjectInfo {
  fileName: string;
  sizeBytes: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export type CloudVerificationStatus =
  | 'checksum_verified'
  | 'size_verified'
  | 'uploaded'
  | 'failed';

export interface SupabaseUploadResult {
  bucket: string;
  objectPath: string;
  uploaded: boolean;
  sizeBytes: number;
  sizeVerified: boolean;
  checksumSha256: string;
  checksumVerified: boolean;
  verificationStatus: CloudVerificationStatus;
  verified: boolean;
}

export class SupabaseUploadVerificationError extends Error {
  uploaded: boolean;
  sizeVerified: boolean;
  checksumVerified: boolean;
  verificationStatus: CloudVerificationStatus;
  bucket: string;
  objectPath: string;

  constructor(
    message: string,
    meta: {
      uploaded: boolean;
      sizeVerified: boolean;
      checksumVerified: boolean;
      verificationStatus: CloudVerificationStatus;
      bucket: string;
      objectPath: string;
    }
  ) {
    super(message);
    this.name = 'SupabaseUploadVerificationError';
    this.uploaded = meta.uploaded;
    this.sizeVerified = meta.sizeVerified;
    this.checksumVerified = meta.checksumVerified;
    this.verificationStatus = meta.verificationStatus;
    this.bucket = meta.bucket;
    this.objectPath = meta.objectPath;
  }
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

export function normalizeSupabaseProjectUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLocalTestHttp =
      parsed.protocol === 'http:' &&
      process.env['NODE_ENV'] === 'test' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');

    if (!isHttps && !isLocalTestHttp) {
      return null;
    }

    // Hosted Supabase project domains always use the origin as the SDK project URL.
    // Strip accidental Data API (/rest/v1) or Storage (/storage/v1) path suffixes.
    if (/\.supabase\.(co|in|red)$/i.test(parsed.hostname)) {
      return parsed.origin;
    }

    const cleanedPath = parsed.pathname
      .replace(/\/+(?:rest|storage|auth|functions|realtime|graphql)\/v\d+(?:\/.*)?$/i, '')
      .replace(/\/+$/, '');

    return `${parsed.origin}${cleanedPath}`;
  } catch {
    return null;
  }
}

export function normalizeSupabaseBucketName(rawBucket?: string): {
  bucket: string;
  valid: boolean;
} {
  const trimmed = (rawBucket ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) {
    return { bucket: DEFAULT_SUPABASE_BACKUP_BUCKET, valid: true };
  }
  if (trimmed.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    return { bucket: trimmed, valid: false };
  }
  return { bucket: trimmed, valid: true };
}

export interface ResolvedSupabaseBackupBucket {
  bucket: string;
  valid: boolean;
  environment: 'development' | 'production' | 'test' | 'unknown';
  error?: string;
}

export function resolveSupabaseBackupBucket(options?: {
  nodeEnv?: string;
  configuredBucket?: string;
  sqlDbName?: string;
}): ResolvedSupabaseBackupBucket {
  const nodeEnv = (options?.nodeEnv ?? process.env['NODE_ENV'] ?? '').trim().toLowerCase();
  const sqlDbName = (options?.sqlDbName ?? process.env['SQL_DB_NAME'] ?? '').trim();

  if (nodeEnv === 'development') {
    return {
      bucket: DEV_SUPABASE_BACKUP_BUCKET,
      valid: true,
      environment: 'development',
    };
  }

  if (nodeEnv === 'production') {
    if (sqlDbName === 'cloud_sql_development_database') {
      return {
        bucket: '',
        valid: false,
        environment: 'production',
        error:
          'Safety check blocked Supabase backup bucket access: NODE_ENV=production cannot use cloud_sql_development_database.',
      };
    }
    return {
      bucket: PROD_SUPABASE_BACKUP_BUCKET,
      valid: true,
      environment: 'production',
    };
  }

  if (nodeEnv === 'test') {
    const normalized = normalizeSupabaseBucketName(
      options?.configuredBucket ?? process.env['SUPABASE_BACKUP_BUCKET']
    );
    return {
      bucket: normalized.bucket,
      valid: normalized.valid,
      environment: 'test',
      ...(normalized.valid
        ? {}
        : { error: 'SUPABASE_BACKUP_BUCKET must be a valid bucket name without path separators.' }),
    };
  }

  return {
    bucket: '',
    valid: false,
    environment: 'unknown',
    error: `Refusing Supabase backup bucket access for unrecognized NODE_ENV="${
      nodeEnv || '(unset)'
    }". Expected "development" or "production".`,
  };
}

function getSupabaseCredentials(): { url: string; secretKey: string; bucket: string } | null {
  const rawUrl = (process.env['SUPABASE_URL'] ?? '').trim();
  const url = normalizeSupabaseProjectUrl(rawUrl);
  const secretKey = (process.env['SUPABASE_SECRET_KEY'] ?? '').trim();
  const bucketInfo = resolveSupabaseBackupBucket();
  if (!url || !secretKey || !bucketInfo.valid) {
    return null;
  }
  return { url, secretKey, bucket: bucketInfo.bucket };
}

export function getSupabaseBackupConfig(): SupabaseBackupConfig {
  const rawUrl = (process.env['SUPABASE_URL'] ?? '').trim();
  const normalizedUrl = normalizeSupabaseProjectUrl(rawUrl);
  const secretKey = (process.env['SUPABASE_SECRET_KEY'] ?? '').trim();
  const bucketInfo = resolveSupabaseBackupBucket();

  return {
    url: normalizedUrl ?? rawUrl,
    bucket: bucketInfo.bucket,
    configured: Boolean(normalizedUrl && secretKey && bucketInfo.valid),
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
  const creds = getSupabaseCredentials();
  if (!creds) {
    cachedClient = null;
    cachedKeyFingerprint = '';
    return null;
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(`${creds.url}::${creds.secretKey}`, 'utf8')
    .digest('hex');

  if (!cachedClient || cachedKeyFingerprint !== fingerprint) {
    cachedClient = createClient(creds.url, creds.secretKey, {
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

async function assertPrivateBackupBucket(
  client: SupabaseClient,
  bucket: string
): Promise<{
  isPrivate: true;
  fileSizeLimitBytes: number | null;
}> {
  const bucketRes = await client.storage.getBucket(bucket);
  if (bucketRes.error || !bucketRes.data) {
    const reason = sanitizeSupabaseError(
      bucketRes.error,
      'Bucket metadata could not be retrieved'
    );
    throw new Error(
      `Fail-closed bucket privacy check failed for "${bucket}": ${reason}. Refusing operation until bucket privacy is confirmed.`
    );
  }

  if (bucketRes.data.public !== false) {
    const stateLabel =
      bucketRes.data.public === true ? 'PUBLIC' : 'not explicitly confirmed as private';
    throw new Error(
      `Security check failed: Supabase bucket "${bucket}" is ${stateLabel}. Make the bucket private before accessing or uploading backups.`
    );
  }

  const rawLimit = (bucketRes.data as { file_size_limit?: unknown }).file_size_limit;
  const parsedLimit = typeof rawLimit === 'number' && rawLimit > 0 ? rawLimit : null;

  return {
    isPrivate: true,
    fileSizeLimitBytes: parsedLimit,
  };
}

export async function checkSupabaseBackupConnectionWithObjects(): Promise<{
  cloudStatus: SupabaseConnectionStatus;
  cloudObjects: SupabaseBackupObjectInfo[];
}> {
  const checkedAt = new Date().toISOString();
  const rawUrl = (process.env['SUPABASE_URL'] ?? '').trim();
  const rawKey = (process.env['SUPABASE_SECRET_KEY'] ?? '').trim();
  const bucketInfo = resolveSupabaseBackupBucket();
  const bucket = bucketInfo.bucket;

  if (!bucketInfo.valid) {
    return {
      cloudStatus: {
        provider: 'Supabase Storage',
        configured: false,
        connected: false,
        status: 'error',
        bucket,
        isPrivate: null,
        cloudBackupCount: null,
        fileSizeLimitBytes: null,
        message:
          bucketInfo.error ?? 'Supabase backup bucket configuration is invalid or unsafe.',
        checkedAt,
      },
      cloudObjects: [],
    };
  }

  if (!rawUrl || !rawKey) {
    return {
      cloudStatus: {
        provider: 'Supabase Storage',
        configured: false,
        connected: false,
        status: 'not_configured',
        bucket,
        isPrivate: null,
        cloudBackupCount: null,
        fileSizeLimitBytes: null,
        message:
          'Supabase cloud backups are not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY in backend environment variables.',
        checkedAt,
      },
      cloudObjects: [],
    };
  }

  if (!normalizeSupabaseProjectUrl(rawUrl)) {
    return {
      cloudStatus: {
        provider: 'Supabase Storage',
        configured: false,
        connected: false,
        status: 'error',
        bucket,
        isPrivate: null,
        cloudBackupCount: null,
        fileSizeLimitBytes: null,
        message: 'SUPABASE_URL must be a valid https:// project URL.',
        checkedAt,
      },
      cloudObjects: [],
    };
  }

  const client = getSupabaseStorageClient();
  if (!client) {
    return {
      cloudStatus: {
        provider: 'Supabase Storage',
        configured: false,
        connected: false,
        status: 'not_configured',
        bucket,
        isPrivate: null,
        cloudBackupCount: null,
        fileSizeLimitBytes: null,
        message: 'Supabase Storage client could not be initialized.',
        checkedAt,
      },
      cloudObjects: [],
    };
  }

  try {
    // 1. Fail-closed privacy verification: bucket metadata retrieval MUST succeed and confirm public === false
    const bucketRes = await client.storage.getBucket(bucket);
    if (bucketRes.error || !bucketRes.data) {
      return {
        cloudStatus: {
          provider: 'Supabase Storage',
          configured: true,
          connected: false,
          status: 'error',
          bucket,
          isPrivate: null,
          cloudBackupCount: null,
          fileSizeLimitBytes: null,
          message: `Bucket privacy check failed for "${bucket}": ${sanitizeSupabaseError(
            bucketRes.error,
            'Unable to retrieve bucket metadata'
          )}`,
          checkedAt,
        },
        cloudObjects: [],
      };
    }

    if (bucketRes.data.public !== false) {
      return {
        cloudStatus: {
          provider: 'Supabase Storage',
          configured: true,
          connected: false,
          status: 'error',
          bucket,
          isPrivate: bucketRes.data.public === true ? false : null,
          cloudBackupCount: null,
          fileSizeLimitBytes: null,
          message: `Security check failed: Supabase bucket "${bucket}" is ${
            bucketRes.data.public === true ? 'PUBLIC' : 'not confirmed private'
          }. Change the bucket to Private before storing backups.`,
          checkedAt,
        },
        cloudObjects: [],
      };
    }

    const rawLimit = (bucketRes.data as { file_size_limit?: unknown }).file_size_limit;
    const fileSizeLimitBytes = typeof rawLimit === 'number' && rawLimit > 0 ? rawLimit : null;

    // 2. Verify object listing works across all pages and return the collected objects for reuse
    const objects = await listSupabaseBackups();

    return {
      cloudStatus: {
        provider: 'Supabase Storage',
        configured: true,
        connected: true,
        status: 'connected',
        bucket,
        isPrivate: true,
        cloudBackupCount: objects.length,
        fileSizeLimitBytes,
        message: `Connected to verified private Supabase Storage bucket "${bucket}".`,
        checkedAt,
      },
      cloudObjects: objects,
    };
  } catch (error) {
    return {
      cloudStatus: {
        provider: 'Supabase Storage',
        configured: true,
        connected: false,
        status: 'error',
        bucket,
        isPrivate: null,
        cloudBackupCount: null,
        fileSizeLimitBytes: null,
        message: `Supabase Storage connection failed: ${sanitizeSupabaseError(
          error,
          'Connection error'
        )}`,
        checkedAt,
      },
      cloudObjects: [],
    };
  }
}

export async function checkSupabaseBackupConnection(): Promise<SupabaseConnectionStatus> {
  const { cloudStatus } = await checkSupabaseBackupConnectionWithObjects();
  return cloudStatus;
}

async function streamDownloadAndVerifySha256(params: {
  baseUrl: string;
  secretKey: string;
  bucket: string;
  objectName: string;
  expectedSizeBytes: number;
  expectedSha256: string;
}): Promise<{
  downloadedBytes: number;
  actualSha256: string;
}> {
  const encodedObjectPath = params.objectName
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const objectUrl = `${params.baseUrl}/storage/v1/object/${encodeURIComponent(
    params.bucket
  )}/${encodedObjectPath}`;

  const headers: Record<string, string> = {
    apikey: params.secretKey,
  };
  // New-format Supabase API keys (sb_secret_ / sb_publishable_) are not JWTs
  // and must never be sent as an Authorization: Bearer token.
  if (!params.secretKey.startsWith('sb_secret_') && !params.secretKey.startsWith('sb_publishable_')) {
    headers['Authorization'] = `Bearer ${params.secretKey}`;
  }

  const response = await fetch(objectUrl, {
    method: 'GET',
    headers,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(
      `HTTP ${response.status} reading uploaded backup object${
        errText ? `: ${sanitizeSupabaseError(new Error(errText), 'Download failed')}` : ''
      }`
    );
  }

  const hash = crypto.createHash('sha256');
  let downloadedBytes = 0;

  if (response.body) {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        hash.update(value);
        downloadedBytes += value.byteLength;
      }
    }
  } else {
    const fallbackBuf = Buffer.from(await response.arrayBuffer());
    hash.update(fallbackBuf);
    downloadedBytes = fallbackBuf.byteLength;
  }

  return {
    downloadedBytes,
    actualSha256: hash.digest('hex'),
  };
}

export async function uploadBackupToSupabase(
  fileName: string,
  jsonBuffer: Buffer,
  expectedSha256: string
): Promise<SupabaseUploadResult> {
  const bucketInfo = resolveSupabaseBackupBucket();
  if (!bucketInfo.valid) {
    throw new Error(
      bucketInfo.error ?? 'Supabase backup bucket configuration is invalid or unsafe.'
    );
  }
  const creds = getSupabaseCredentials();
  const client = getSupabaseStorageClient();
  if (!client || !creds) {
    throw new Error('Supabase Storage is not configured on the backend.');
  }

  const { bucket } = creds;
  const safeName = validateSafeBackupObjectName(fileName);
  const expectedSize = jsonBuffer.byteLength;

  // 1. Fail-closed privacy & limit check before uploading anything
  const bucketMeta = await assertPrivateBackupBucket(client, bucket);
  if (
    bucketMeta.fileSizeLimitBytes !== null &&
    expectedSize > bucketMeta.fileSizeLimitBytes
  ) {
    const actualMb = (expectedSize / (1024 * 1024)).toFixed(2);
    const limitMb = (bucketMeta.fileSizeLimitBytes / (1024 * 1024)).toFixed(2);
    throw new SupabaseUploadVerificationError(
      `Backup size (${actualMb} MB) exceeds the Supabase bucket "${bucket}" file size limit (${limitMb} MB). Local backup retained.`,
      {
        uploaded: false,
        sizeVerified: false,
        checksumVerified: false,
        verificationStatus: 'failed',
        bucket,
        objectPath: safeName,
      }
    );
  }

  // 2. Upload object to private Supabase bucket
  const { error: uploadError } = await client.storage.from(bucket).upload(safeName, jsonBuffer, {
    contentType: 'application/json',
    upsert: false,
  });
  if (uploadError) {
    const sanitized = sanitizeSupabaseError(uploadError, 'Upload error');
    const isTooLarge =
      /413|payload too large|maximum size exceeded|entity too large/i.test(sanitized);
    throw new SupabaseUploadVerificationError(
      isTooLarge
        ? `Backup size (${(expectedSize / (1024 * 1024)).toFixed(2)} MB) exceeded Supabase Storage upload size limit: ${sanitized}`
        : `Supabase Storage upload failed: ${sanitized}`,
      {
        uploaded: false,
        sizeVerified: false,
        checksumVerified: false,
        verificationStatus: 'failed',
        bucket,
        objectPath: safeName,
      }
    );
  }

  // 3. Check listed metadata size (tracks size_verified separately from full SHA-256 verification)
  let metadataSizeVerified = false;
  try {
    const { data: listItems, error: listError } = await client.storage.from(bucket).list('', {
      search: safeName,
      limit: 50,
    });
    if (!listError && Array.isArray(listItems)) {
      const matched = listItems.find((item) => item.name === safeName);
      const listedSize = Number(
        (matched?.metadata as { size?: unknown } | undefined)?.size ?? NaN
      );
      if (matched && Number.isFinite(listedSize) && listedSize === expectedSize) {
        metadataSizeVerified = true;
      } else if (matched && Number.isFinite(listedSize) && listedSize !== expectedSize) {
        throw new SupabaseUploadVerificationError(
          `Cloud backup metadata size mismatch after upload (expected ${expectedSize} bytes, got ${listedSize} bytes).`,
          {
            uploaded: true,
            sizeVerified: false,
            checksumVerified: false,
            verificationStatus: 'uploaded',
            bucket,
            objectPath: safeName,
          }
        );
      }
    }
  } catch (err) {
    if (err instanceof SupabaseUploadVerificationError) throw err;
    // Continue to streaming verification below, which verifies both exact byte count and SHA-256
  }

  // 4. Full streaming download & SHA-256 hash verification (O(1) memory for large backups; NEVER skipped)
  let streamResult: { downloadedBytes: number; actualSha256: string };
  try {
    streamResult = await streamDownloadAndVerifySha256({
      baseUrl: creds.url,
      secretKey: creds.secretKey,
      bucket,
      objectName: safeName,
      expectedSizeBytes: expectedSize,
      expectedSha256,
    });
  } catch (streamErr) {
    throw new SupabaseUploadVerificationError(
      `Cloud backup uploaded, but full SHA-256 verification could not be completed: ${sanitizeSupabaseError(
        streamErr,
        'Streaming verification failed'
      )}`,
      {
        uploaded: true,
        sizeVerified: metadataSizeVerified,
        checksumVerified: false,
        verificationStatus: metadataSizeVerified ? 'size_verified' : 'uploaded',
        bucket,
        objectPath: safeName,
      }
    );
  }

  if (streamResult.downloadedBytes !== expectedSize) {
    throw new SupabaseUploadVerificationError(
      `Cloud backup size verification failed after upload (expected ${expectedSize} bytes, downloaded ${streamResult.downloadedBytes} bytes).`,
      {
        uploaded: true,
        sizeVerified: false,
        checksumVerified: false,
        verificationStatus: 'uploaded',
        bucket,
        objectPath: safeName,
      }
    );
  }

  if (streamResult.actualSha256 !== expectedSha256) {
    throw new SupabaseUploadVerificationError(
      'Cloud backup SHA-256 checksum mismatch after upload. Uploaded object does not match the local backup digest.',
      {
        uploaded: true,
        sizeVerified: true,
        checksumVerified: false,
        verificationStatus: 'size_verified',
        bucket,
        objectPath: safeName,
      }
    );
  }

  return {
    bucket,
    objectPath: safeName,
    uploaded: true,
    sizeBytes: expectedSize,
    sizeVerified: true,
    checksumSha256: expectedSha256,
    checksumVerified: true,
    verificationStatus: 'checksum_verified',
    verified: true,
  };
}

export async function listSupabaseBackups(options?: {
  pageSize?: number;
}): Promise<SupabaseBackupObjectInfo[]> {
  const bucketInfo = resolveSupabaseBackupBucket();
  if (!bucketInfo.valid) {
    throw new Error(
      bucketInfo.error ?? 'Supabase backup bucket configuration is invalid or unsafe.'
    );
  }
  const creds = getSupabaseCredentials();
  const client = getSupabaseStorageClient();
  if (!client || !creds) return [];
  const { bucket } = creds;

  const pageSize = Math.max(1, Math.min(1000, options?.pageSize ?? DEFAULT_SUPABASE_LIST_PAGE_SIZE));
  const seen = new Set<string>();
  const collected: SupabaseBackupObjectInfo[] = [];

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const offset = page * pageSize;
    const { data, error } = await client.storage.from(bucket).list('', {
      limit: pageSize,
      offset,
      sortBy: { column: 'created_at', order: 'desc' },
    });
    if (error) {
      throw new Error(
        `Failed to list Supabase backups: ${sanitizeSupabaseError(error, 'List error')}`
      );
    }

    const batch = data ?? [];
    for (const item of batch) {
      if (!item.name || seen.has(item.name)) continue;
      seen.add(item.name);
      if (item.name.startsWith('coco-backup-') && item.name.endsWith('.json')) {
        const metaSize = Number((item.metadata as { size?: unknown } | undefined)?.size ?? 0);
        collected.push({
          fileName: item.name,
          sizeBytes: Number.isFinite(metaSize) ? metaSize : 0,
          createdAt: typeof item.created_at === 'string' ? item.created_at : null,
          updatedAt: typeof item.updated_at === 'string' ? item.updated_at : null,
        });
      }
    }

    if (batch.length < pageSize) {
      break;
    }
  }

  return collected;
}

export async function downloadBackupFromSupabase(fileName: string): Promise<Buffer> {
  const bucketInfo = resolveSupabaseBackupBucket();
  if (!bucketInfo.valid) {
    throw new Error(
      bucketInfo.error ?? 'Supabase backup bucket configuration is invalid or unsafe.'
    );
  }
  const creds = getSupabaseCredentials();
  const client = getSupabaseStorageClient();
  if (!client || !creds) {
    throw new Error('Supabase Storage is not configured on the backend.');
  }
  const { bucket } = creds;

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
  if (fileNames.length === 0) return 0;
  const bucketInfo = resolveSupabaseBackupBucket();
  if (!bucketInfo.valid) {
    throw new Error(
      bucketInfo.error ?? 'Supabase backup bucket configuration is invalid or unsafe.'
    );
  }
  const creds = getSupabaseCredentials();
  const client = getSupabaseStorageClient();
  if (!client || !creds) return 0;
  const { bucket } = creds;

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
