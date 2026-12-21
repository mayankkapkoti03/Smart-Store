import { sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';

export const REQUIRED_SCHEMA_TABLES = [
  'users',
  'shop_settings',
  'suppliers',
  'products',
  'stock_movements',
  'customers',
  'credit_transactions',
  'payment_reminders',
  'sales',
  'sale_items',
  'sale_payments',
  'sale_refunds',
  'sale_refund_items',
  'purchases',
  'purchase_items',
  'supplier_payments',
  'reorder_items',
  'expenses',
  'audit_logs',
  'backup_logs',
  'daily_cash_closings',
] as const;

export const REQUIRED_SCHEMA_COLUMNS = [
  {
    table: 'sales',
    column: 'idempotency_key',
    expectedDataType: 'text',
    requireNotNull: false,
    requireEmptyStringDefault: false,
  },
  {
    table: 'backup_logs',
    column: 'deletion_state',
    expectedDataType: 'text',
    requireNotNull: true,
    requireEmptyStringDefault: true,
  },
] as const;

export const REQUIRED_SCHEMA_INDEXES = [
  'sales_idempotency_key_unique_idx',
  'products_active_sku_barcode_unique_idx',
] as const;

export type SchemaCheckStatus = 'PASS' | 'FAIL';

export interface SchemaCheckItem {
  name: string;
  status: SchemaCheckStatus;
  reason?: string;
}

export interface SchemaHealthReport {
  status: SchemaCheckStatus;
  checkedAt: string;
  summary: {
    tablesPassed: number;
    tablesTotal: number;
    columnsPassed: number;
    columnsTotal: number;
    indexesPassed: number;
    indexesTotal: number;
  };
  checks: {
    tables: SchemaCheckItem[];
    columns: SchemaCheckItem[];
    indexes: SchemaCheckItem[];
  };
}

interface CatalogTableRow {
  table_name: string;
}

interface CatalogColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
}

interface CatalogIndexRow {
  index_name: string;
  table_name: string;
  is_unique: boolean;
  is_valid: boolean;
  is_ready: boolean;
  is_partial: boolean;
  key_column_count: number | string;
  first_key_expr: string | null;
  predicate: string | null;
}

export interface SchemaQueryExecutor {
  execute: typeof db.execute;
}

function getRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function toBoolean(value: unknown): boolean {
  return value === true || value === 't' || value === 'true';
}

function isWrappedInOuterParens(expr: string): boolean {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return false;
  let depth = 0;
  let inSingleQuote = false;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === "'") {
      if (inSingleQuote && expr[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (inSingleQuote) continue;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0 && i < expr.length - 1) {
        return false;
      }
    }
  }
  return depth === 0;
}

function unwrapOuterParens(expr: string): string {
  let current = expr.trim();
  while (isWrappedInOuterParens(current)) {
    current = current.slice(1, -1).trim();
  }
  return current;
}

/**
 * Normalizes a PostgreSQL catalog expression for strict structural comparison
 * while keeping string literals intact.
 */
function normalizeSqlExpr(raw: string): string {
  let out = '';
  let inSingleQuote = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && raw[i + 1] === "'") {
        out += "'";
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (inSingleQuote) {
      out += ch;
      continue;
    }
    if (ch === '"') {
      continue;
    }
    out += ch.toLowerCase();
  }

  // Strip benign PostgreSQL text type casts and normalize equivalent TRIM deparsing forms
  const stripped = out
    .replace(/::(?:text|bpchar|character varying)\b/g, '')
    .replace(/\bbtrim\s*\(/g, 'trim(')
    .replace(/\btrim\s*\(\s*both(?:\s+' ')?\s+from\s+/g, 'trim(')
    .replace(/!=/g, '<>')
    .replace(/\s+/g, ' ')
    .trim();

  // Tighten spacing around parens/operators/commas outside quoted literals
  let compact = '';
  inSingleQuote = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === "'") {
      compact += ch;
      if (inSingleQuote && stripped[i + 1] === "'") {
        compact += "'";
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (inSingleQuote) {
      compact += ch;
      continue;
    }
    if (ch === ' ') {
      const prev = compact[compact.length - 1] ?? '';
      const next = stripped[i + 1] ?? '';
      if (
        prev === '(' ||
        prev === ',' ||
        prev === '=' ||
        prev === '<' ||
        prev === '>' ||
        next === ')' ||
        next === '(' ||
        next === ',' ||
        next === '=' ||
        next === '<' ||
        next === '>'
      ) {
        continue;
      }
    }
    compact += ch;
  }

  return unwrapOuterParens(compact);
}

/**
 * Splits a normalized boolean expression on top-level `and` keywords only.
 * Returns null if a top-level `or` is encountered.
 */
function splitTopLevelAnd(expr: string): string[] | null {
  const unwrapped = unwrapOuterParens(expr);
  const parts: string[] = [];
  let depth = 0;
  let inSingleQuote = false;
  let start = 0;

  for (let i = 0; i < unwrapped.length; i += 1) {
    const ch = unwrapped[i];
    if (ch === "'") {
      if (inSingleQuote && unwrapped[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (inSingleQuote) continue;
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;

    const prevChar = i > 0 ? unwrapped[i - 1] : '';
    const isPrevBoundary = i === 0 || !/[a-z0-9_]/.test(prevChar);
    if (!isPrevBoundary) continue;

    if (unwrapped.slice(i, i + 2) === 'or') {
      const nextChar = unwrapped[i + 2] ?? '';
      if (i + 2 === unwrapped.length || !/[a-z0-9_]/.test(nextChar)) {
        return null;
      }
    }

    if (unwrapped.slice(i, i + 3) === 'and') {
      const nextChar = unwrapped[i + 3] ?? '';
      if (i + 3 === unwrapped.length || !/[a-z0-9_]/.test(nextChar)) {
        parts.push(unwrapOuterParens(unwrapped.slice(start, i)));
        start = i + 3;
        i += 2;
      }
    }
  }

  parts.push(unwrapOuterParens(unwrapped.slice(start)));
  const cleaned = parts.map((p) => unwrapOuterParens(p)).filter(Boolean);
  // Reject any clause containing an unsplit OR outside string literals
  for (const clause of cleaned) {
    if (/(?<![a-z0-9_])or(?![a-z0-9_])/.test(clause.replace(/'(?:''|[^'])*'/g, "''"))) {
      return null;
    }
  }
  return cleaned;
}

function isEmptyStringDefault(rawDefault: string | null): boolean {
  if (!rawDefault) return false;
  const normalized = normalizeSqlExpr(rawDefault);
  return normalized === "''";
}

function evaluateIndexCheck(
  indexName: (typeof REQUIRED_SCHEMA_INDEXES)[number],
  row: CatalogIndexRow | undefined
): SchemaCheckItem {
  if (!row) {
    return { name: indexName, status: 'FAIL', reason: 'Index not found' };
  }

  const expectedTable =
    indexName === 'sales_idempotency_key_unique_idx' ? 'sales' : 'products';

  if (row.table_name !== expectedTable) {
    return { name: indexName, status: 'FAIL', reason: 'Index is attached to the wrong table' };
  }
  if (!toBoolean(row.is_unique)) {
    return { name: indexName, status: 'FAIL', reason: 'Index is not unique' };
  }
  if (!toBoolean(row.is_valid) || !toBoolean(row.is_ready)) {
    return { name: indexName, status: 'FAIL', reason: 'Index is not valid or ready' };
  }
  if (!toBoolean(row.is_partial) || !row.predicate || !row.predicate.trim()) {
    return {
      name: indexName,
      status: 'FAIL',
      reason: 'Index is missing a partial WHERE predicate',
    };
  }

  const keyCount = Number(row.key_column_count);
  const normalizedKey = row.first_key_expr ? normalizeSqlExpr(row.first_key_expr) : '';
  const normalizedPredicate = normalizeSqlExpr(row.predicate);
  const conjuncts = splitTopLevelAnd(normalizedPredicate);

  if (indexName === 'sales_idempotency_key_unique_idx') {
    if (keyCount !== 1 || normalizedKey !== 'idempotency_key') {
      return {
        name: indexName,
        status: 'FAIL',
        reason: 'Index key expression does not match required definition',
      };
    }
    const hasNotNull = conjuncts?.includes('idempotency_key is not null') ?? false;
    const hasNonEmpty =
      conjuncts?.some((c) => c === "idempotency_key<>''" || c === "''<>idempotency_key") ?? false;
    if (!conjuncts || conjuncts.length !== 2 || !hasNotNull || !hasNonEmpty) {
      return {
        name: indexName,
        status: 'FAIL',
        reason: 'Index WHERE predicate does not match required definition',
      };
    }
    return { name: indexName, status: 'PASS' };
  }

  // products_active_sku_barcode_unique_idx
  if (keyCount !== 1 || normalizedKey !== 'lower(trim(sku_barcode))') {
    return {
      name: indexName,
      status: 'FAIL',
      reason: 'Index key expression does not match required definition',
    };
  }
  const hasIsActive =
    conjuncts?.some((c) => c === 'is_active=true' || c === 'true=is_active' || c === 'is_active') ??
    false;
  const hasNonEmptyBarcode =
    conjuncts?.some((c) => c === "trim(sku_barcode)<>''" || c === "''<>trim(sku_barcode)") ?? false;
  if (!conjuncts || conjuncts.length !== 2 || !hasIsActive || !hasNonEmptyBarcode) {
    return {
      name: indexName,
      status: 'FAIL',
      reason: 'Index WHERE predicate does not match required definition',
    };
  }
  return { name: indexName, status: 'PASS' };
}

/**
 * Verifies required Coco Smart Store tables, columns, and partial unique indexes
 * using read-only PostgreSQL catalog queries only.
 */
export async function verifyDatabaseSchema(
  executor: SchemaQueryExecutor = db,
  options?: { schemaName?: string }
): Promise<SchemaHealthReport> {
  const schemaName = options?.schemaName?.trim();
  if (schemaName && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schemaName)) {
    throw new Error('Invalid schema identifier');
  }

  const [tablesRes, columnsRes, indexesRes] = await Promise.all([
    schemaName
      ? executor.execute(sql`
          SELECT table_name
          FROM information_schema.tables
          WHERE table_schema = ${schemaName}
            AND table_type = 'BASE TABLE'
        `)
      : executor.execute(sql`
          SELECT table_name
          FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_type = 'BASE TABLE'
        `),
    schemaName
      ? executor.execute(sql`
          SELECT table_name, column_name, data_type, is_nullable, column_default
          FROM information_schema.columns
          WHERE table_schema = ${schemaName}
            AND (
              (table_name = 'sales' AND column_name = 'idempotency_key')
              OR (table_name = 'backup_logs' AND column_name = 'deletion_state')
            )
        `)
      : executor.execute(sql`
          SELECT table_name, column_name, data_type, is_nullable, column_default
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND (
              (table_name = 'sales' AND column_name = 'idempotency_key')
              OR (table_name = 'backup_logs' AND column_name = 'deletion_state')
            )
        `),
    schemaName
      ? executor.execute(sql`
          SELECT
            cls.relname AS index_name,
            tbl.relname AS table_name,
            idx.indisunique AS is_unique,
            idx.indisvalid AS is_valid,
            idx.indisready AS is_ready,
            (idx.indpred IS NOT NULL) AS is_partial,
            idx.indnkeyatts AS key_column_count,
            pg_get_indexdef(idx.indexrelid, 1, true) AS first_key_expr,
            pg_get_expr(idx.indpred, idx.indrelid) AS predicate
          FROM pg_index idx
          JOIN pg_class cls ON cls.oid = idx.indexrelid
          JOIN pg_class tbl ON tbl.oid = idx.indrelid
          JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
          WHERE ns.nspname = ${schemaName}
            AND cls.relname IN (
              'sales_idempotency_key_unique_idx',
              'products_active_sku_barcode_unique_idx'
            )
        `)
      : executor.execute(sql`
          SELECT
            cls.relname AS index_name,
            tbl.relname AS table_name,
            idx.indisunique AS is_unique,
            idx.indisvalid AS is_valid,
            idx.indisready AS is_ready,
            (idx.indpred IS NOT NULL) AS is_partial,
            idx.indnkeyatts AS key_column_count,
            pg_get_indexdef(idx.indexrelid, 1, true) AS first_key_expr,
            pg_get_expr(idx.indpred, idx.indrelid) AS predicate
          FROM pg_index idx
          JOIN pg_class cls ON cls.oid = idx.indexrelid
          JOIN pg_class tbl ON tbl.oid = idx.indrelid
          JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
          WHERE ns.nspname = current_schema()
            AND cls.relname IN (
              'sales_idempotency_key_unique_idx',
              'products_active_sku_barcode_unique_idx'
            )
        `),
  ]);

  const tableSet = new Set(getRows<CatalogTableRow>(tablesRes).map((r) => r.table_name));
  const tableChecks: SchemaCheckItem[] = REQUIRED_SCHEMA_TABLES.map((tableName) =>
    tableSet.has(tableName)
      ? { name: tableName, status: 'PASS' }
      : { name: tableName, status: 'FAIL', reason: 'Table not found' }
  );

  const columnMap = new Map<string, CatalogColumnRow>();
  for (const row of getRows<CatalogColumnRow>(columnsRes)) {
    columnMap.set(`${row.table_name}.${row.column_name}`, row);
  }

  const columnChecks: SchemaCheckItem[] = REQUIRED_SCHEMA_COLUMNS.map((spec) => {
    const key = `${spec.table}.${spec.column}`;
    const row = columnMap.get(key);
    if (!row) {
      return { name: key, status: 'FAIL', reason: 'Column not found' };
    }
    if (row.data_type !== spec.expectedDataType) {
      return {
        name: key,
        status: 'FAIL',
        reason: `Expected column type ${spec.expectedDataType}`,
      };
    }
    if (spec.requireNotNull && row.is_nullable !== 'NO') {
      return { name: key, status: 'FAIL', reason: 'Column must be NOT NULL' };
    }
    if (spec.requireEmptyStringDefault && !isEmptyStringDefault(row.column_default)) {
      return { name: key, status: 'FAIL', reason: 'Column must default to empty string' };
    }
    return { name: key, status: 'PASS' };
  });

  const indexMap = new Map<string, CatalogIndexRow>();
  for (const row of getRows<CatalogIndexRow>(indexesRes)) {
    indexMap.set(row.index_name, row);
  }

  const indexChecks: SchemaCheckItem[] = REQUIRED_SCHEMA_INDEXES.map((indexName) =>
    evaluateIndexCheck(indexName, indexMap.get(indexName))
  );

  const tablesPassed = tableChecks.filter((c) => c.status === 'PASS').length;
  const columnsPassed = columnChecks.filter((c) => c.status === 'PASS').length;
  const indexesPassed = indexChecks.filter((c) => c.status === 'PASS').length;
  const allPassed =
    tablesPassed === tableChecks.length &&
    columnsPassed === columnChecks.length &&
    indexesPassed === indexChecks.length;

  return {
    status: allPassed ? 'PASS' : 'FAIL',
    checkedAt: new Date().toISOString(),
    summary: {
      tablesPassed,
      tablesTotal: tableChecks.length,
      columnsPassed,
      columnsTotal: columnChecks.length,
      indexesPassed,
      indexesTotal: indexChecks.length,
    },
    checks: {
      tables: tableChecks,
      columns: columnChecks,
      indexes: indexChecks,
    },
  };
}
