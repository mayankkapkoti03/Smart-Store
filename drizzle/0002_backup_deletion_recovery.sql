-- Phase 1 Batch 5.1: Durable deletion intent & per-target external storage cleanup recovery metadata
-- Non-destructive additive column preserving all historical backup_logs records.

ALTER TABLE "backup_logs"
  ADD COLUMN IF NOT EXISTS "deletion_state" text NOT NULL DEFAULT '';
