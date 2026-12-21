/**
 * Centralized registry of all PostgreSQL advisory lock keys used by Coco Smart Store.
 *
 * Every unrelated serialized workflow MUST use a distinct integer lock key so
 * independent operations (e.g., Admin role protection vs. Scheduled backups)
 * never block each other.
 */
export const ADVISORY_LOCK_KEYS = {
  /**
   * Transaction-scoped lock (`pg_advisory_xact_lock`) in `src/middleware/auth.ts`.
   * Serializes one-time initial Shop Admin bootstrap when the `users` table is empty.
   */
  ADMIN_BOOTSTRAP: 904215,

  /**
   * Session-scoped lock (`pg_advisory_lock` / `pg_advisory_unlock`) in
   * `src/server/services/backupService.ts`.
   * Serializes the full backup mutation lifecycle across instances: manual,
   * scheduled, and safety backup creation, full database restore (including
   * pre-restore safety backup, TRUNCATE, data re-insertion, and audit log),
   * recoverable deletion, retention pruning, and startup pending-deletion recovery.
   */
  BACKUP_MUTATION: 904217,

  /**
   * Session-scoped non-blocking deduplication lock (`pg_try_advisory_lock` /
   * `pg_advisory_unlock`) in `src/server/services/backupService.ts`.
   * Prevents concurrent scheduled backup executions across application instances.
   * Lock acquisition order when used: SCHEDULED_BACKUP (try) -> BACKUP_MUTATION (wait),
   * and unlock order: BACKUP_MUTATION -> SCHEDULED_BACKUP.
   */
  SCHEDULED_BACKUP: 904218,

  /**
   * Transaction-scoped lock (`pg_advisory_xact_lock`) in `src/server/routes/settings.ts`.
   * Serializes concurrent Admin role/active-status updates so the last active
   * Shop Admin account cannot be demoted or deactivated.
   */
  LAST_ACTIVE_ADMIN: 904219,

  /**
   * Transaction-scoped lock (`pg_advisory_xact_lock`) in `src/server/routes/reports.ts`.
   * Keyed with the closing date integer (YYYYMMDD) to serialize concurrent daily
   * cash closing submissions and prevent duplicate or conflicting writes.
   */
  CASH_CLOSING: 904220,
} as const;

export const ADMIN_BOOTSTRAP_LOCK_KEY = ADVISORY_LOCK_KEYS.ADMIN_BOOTSTRAP;
export const BACKUP_MUTATION_LOCK_KEY = ADVISORY_LOCK_KEYS.BACKUP_MUTATION;
export const SCHEDULED_BACKUP_LOCK_KEY = ADVISORY_LOCK_KEYS.SCHEDULED_BACKUP;
export const LAST_ACTIVE_ADMIN_LOCK_KEY = ADVISORY_LOCK_KEYS.LAST_ACTIVE_ADMIN;
export const CASH_CLOSING_LOCK_KEY = ADVISORY_LOCK_KEYS.CASH_CLOSING;

// Fail-fast guard at module load time to ensure lock keys stay valid & strictly unique.
const allKeys = Object.values(ADVISORY_LOCK_KEYS);
for (const key of allKeys) {
  if (!Number.isSafeInteger(key) || key <= 0) {
    throw new Error(`Invalid PostgreSQL advisory lock key: ${String(key)}`);
  }
}
if (new Set(allKeys).size !== allKeys.length) {
  throw new Error('Duplicate PostgreSQL advisory lock key detected in ADVISORY_LOCK_KEYS');
}
