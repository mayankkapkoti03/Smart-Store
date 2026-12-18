-- Phase 1 Batch 2: POS checkout idempotency & DB-level active barcode uniqueness

ALTER TABLE "sales"
  ADD COLUMN IF NOT EXISTS "idempotency_key" text;

CREATE UNIQUE INDEX IF NOT EXISTS "sales_idempotency_key_unique_idx"
  ON "sales" ("idempotency_key")
  WHERE "idempotency_key" IS NOT NULL AND "idempotency_key" <> '';

-- Verify no existing active normalized barcode duplicates exist before adding unique index.
-- Existing records are never silently deleted or altered; conflicts must be resolved manually.
DO $$
DECLARE
  conflict_count integer;
BEGIN
  SELECT COUNT(*) INTO conflict_count
  FROM (
    SELECT LOWER(TRIM("sku_barcode"))
    FROM "products"
    WHERE "is_active" = true AND TRIM("sku_barcode") <> ''
    GROUP BY LOWER(TRIM("sku_barcode"))
    HAVING COUNT(*) > 1
  ) duplicates;

  IF conflict_count > 0 THEN
    RAISE EXCEPTION 'Cannot create products_active_sku_barcode_unique_idx: % duplicate active normalized barcode(s) found. Resolve manually first.', conflict_count;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "products_active_sku_barcode_unique_idx"
  ON "products" (LOWER(TRIM("sku_barcode")))
  WHERE "is_active" = true AND TRIM("sku_barcode") <> '';
