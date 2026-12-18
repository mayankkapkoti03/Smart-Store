import 'dotenv/config';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';

declare global {
  var _postgresPool: Pool | undefined;
  var _pgliteInstance: PGlite | undefined;
  var _pgliteSchema: string | undefined;
}

const PGLITE_RAW_DATE_PARSERS: Record<number, (val: string) => string> = {
  1082: (v) => v, // DATE
  1114: (v) => v, // TIMESTAMP
  1115: (v) => v, // TIMESTAMP[]
  1182: (v) => v, // DATE[]
  1184: (v) => v, // TIMESTAMPTZ
  1185: (v) => v, // TIMESTAMPTZ[]
  1186: (v) => v, // INTERVAL
  1187: (v) => v, // INTERVAL[]
  1231: (v) => v, // NUMERIC[]
};

/**
 * Pool-compatible wrapper around PGlite with an async connection mutex so
 * Drizzle's NodePgSession sees `constructor.name.includes('Pool')` and
 * concurrent transactions serialize cleanly in-process.
 */
class PGlitePool {
  private pglite: PGlite;
  private lockQueue: Promise<void> = Promise.resolve();

  constructor(pglite: PGlite) {
    this.pglite = pglite;
  }

  on(_event: string, _cb: (...args: unknown[]) => void) {
    return this;
  }

  private async runQuery(queryInput: unknown, params?: unknown[]) {
    let text = '';
    let rowMode: 'array' | 'object' = 'object';
    let useRawDateStrings = false;

    if (typeof queryInput === 'string') {
      text = queryInput;
    } else if (queryInput && typeof queryInput === 'object') {
      const cfg = queryInput as { text?: string; rowMode?: string; types?: unknown };
      text = cfg.text ?? '';
      if (cfg.rowMode === 'array') rowMode = 'array';
      if (cfg.types) useRawDateStrings = true;
    }

    const res = await this.pglite.query(text, params ?? [], {
      rowMode,
      ...(useRawDateStrings ? { parsers: PGLITE_RAW_DATE_PARSERS } : {}),
    });

    return {
      rows: res.rows,
      rowCount: res.affectedRows ?? res.rows.length,
      fields: res.fields,
    };
  }

  private acquireLock(): Promise<() => void> {
    let releaseFn!: () => void;
    const prev = this.lockQueue;
    this.lockQueue = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    return prev.then(() => releaseFn);
  }

  async connect() {
    const releaseLock = await this.acquireLock();
    let released = false;
    return {
      query: (q: unknown, p?: unknown[]) => this.runQuery(q, p),
      release: () => {
        if (!released) {
          released = true;
          releaseLock();
        }
      },
    };
  }

  async query(q: unknown, p?: unknown[]) {
    const releaseLock = await this.acquireLock();
    try {
      return await this.runQuery(q, p);
    } finally {
      releaseLock();
    }
  }

  async end() {
    // Lifecycle managed by dropIsolatedSchema
  }
}

export function quoteIdent(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Invalid SQL identifier: ${ident}`);
  }
  return `"${ident}"`;
}

export const SCHEMA_TABLES_DDL = `
  CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'staff',
    permissions TEXT NOT NULL DEFAULT '{}',
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE shop_settings (
    id SERIAL PRIMARY KEY,
    shop_name TEXT NOT NULL DEFAULT 'Coco Smart Store',
    owner_name TEXT NOT NULL DEFAULT 'Shop Owner',
    phone TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    gstin TEXT NOT NULL DEFAULT '',
    preferred_reminder_day TEXT NOT NULL DEFAULT 'Sunday',
    whatsapp_template TEXT NOT NULL DEFAULT 'Namaste {name} ji, aapka {shop} mein ₹{amount} ka baki balance hai. Kripya apni suvidha ke anusar payment kar dein. Dhanyavaad!',
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE suppliers (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE products (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    image_url TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'General',
    sku_barcode TEXT NOT NULL DEFAULT '',
    purchase_price NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    selling_price NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    stock_quantity NUMERIC(12, 3) NOT NULL DEFAULT '0',
    unit TEXT NOT NULL DEFAULT 'piece',
    min_stock_threshold NUMERIC(12, 3) NOT NULL DEFAULT '5',
    recommended_reorder_qty NUMERIC(12, 3) NOT NULL DEFAULT '20',
    supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
    expiry_date TEXT,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE stock_movements (
    id SERIAL PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products(id),
    movement_type TEXT NOT NULL,
    quantity_change NUMERIC(12, 3) NOT NULL,
    previous_stock NUMERIC(12, 3) NOT NULL,
    new_stock NUMERIC(12, 3) NOT NULL,
    reference_type TEXT NOT NULL DEFAULT 'manual',
    reference_id INTEGER,
    notes TEXT NOT NULL DEFAULT '',
    created_by_user_id INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE customers (
    id SERIAL PRIMARY KEY,
    full_name TEXT NOT NULL,
    mobile TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    opening_balance NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    total_credit NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    total_paid NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    outstanding_balance NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    last_payment_date TIMESTAMP,
    notes TEXT NOT NULL DEFAULT '',
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE credit_transactions (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    transaction_type TEXT NOT NULL,
    amount NUMERIC(12, 2) NOT NULL,
    payment_mode TEXT NOT NULL DEFAULT 'na',
    description TEXT NOT NULL DEFAULT '',
    sale_id INTEGER,
    transaction_date TIMESTAMP NOT NULL DEFAULT now(),
    is_edited BOOLEAN NOT NULL DEFAULT false,
    edited_reason TEXT NOT NULL DEFAULT '',
    previous_amount NUMERIC(12, 2),
    created_by_user_id INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE payment_reminders (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    amount_due NUMERIC(12, 2) NOT NULL,
    message_text TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'whatsapp',
    status TEXT NOT NULL DEFAULT 'sent',
    sent_at TIMESTAMP NOT NULL DEFAULT now(),
    sent_by_user_id INTEGER REFERENCES users(id)
  );

  CREATE TABLE sales (
    id SERIAL PRIMARY KEY,
    invoice_number TEXT NOT NULL UNIQUE,
    idempotency_key TEXT,
    customer_id INTEGER REFERENCES customers(id),
    subtotal NUMERIC(12, 2) NOT NULL,
    discount_amount NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    total_amount NUMERIC(12, 2) NOT NULL,
    payment_method TEXT NOT NULL,
    amount_paid NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    status TEXT NOT NULL DEFAULT 'completed',
    notes TEXT NOT NULL DEFAULT '',
    sale_date TIMESTAMP NOT NULL DEFAULT now(),
    created_by_user_id INTEGER REFERENCES users(id),
    cancelled_at TIMESTAMP,
    cancel_reason TEXT NOT NULL DEFAULT ''
  );

  CREATE UNIQUE INDEX sales_idempotency_key_unique_idx
    ON sales (idempotency_key)
    WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

  CREATE UNIQUE INDEX products_active_sku_barcode_unique_idx
    ON products (LOWER(TRIM(sku_barcode)))
    WHERE is_active = true AND TRIM(sku_barcode) <> '';

  CREATE TABLE sale_items (
    id SERIAL PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    product_name_snapshot TEXT NOT NULL,
    unit_snapshot TEXT NOT NULL DEFAULT 'piece',
    quantity NUMERIC(12, 3) NOT NULL,
    unit_price NUMERIC(12, 2) NOT NULL,
    original_unit_price NUMERIC(12, 2),
    is_price_overridden BOOLEAN NOT NULL DEFAULT false,
    override_reason TEXT NOT NULL DEFAULT '',
    purchase_price_at_sale NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    line_total NUMERIC(12, 2) NOT NULL
  );

  CREATE TABLE sale_payments (
    id SERIAL PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id),
    payment_method TEXT NOT NULL,
    amount NUMERIC(12, 2) NOT NULL,
    reference TEXT NOT NULL DEFAULT '',
    payment_date TIMESTAMP NOT NULL DEFAULT now(),
    recorded_by_user_id INTEGER REFERENCES users(id),
    is_reversed BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE sale_refunds (
    id SERIAL PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id),
    refund_number TEXT NOT NULL UNIQUE,
    amount NUMERIC(12, 2) NOT NULL,
    payment_method TEXT NOT NULL,
    reference TEXT NOT NULL DEFAULT '',
    idempotency_key TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    refund_date TIMESTAMP NOT NULL DEFAULT now(),
    restocked BOOLEAN NOT NULL DEFAULT false,
    recorded_by_user_id INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE sale_refund_items (
    id SERIAL PRIMARY KEY,
    refund_id INTEGER NOT NULL REFERENCES sale_refunds(id),
    sale_item_id INTEGER REFERENCES sale_items(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    quantity NUMERIC(12, 3) NOT NULL,
    restock_accepted BOOLEAN NOT NULL DEFAULT false,
    refund_line_amount NUMERIC(12, 2) NOT NULL DEFAULT '0.00'
  );

  CREATE TABLE purchases (
    id SERIAL PRIMARY KEY,
    purchase_number TEXT NOT NULL UNIQUE,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    total_amount NUMERIC(12, 2) NOT NULL,
    amount_paid NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    payment_status TEXT NOT NULL DEFAULT 'paid',
    status TEXT NOT NULL DEFAULT 'confirmed',
    notes TEXT NOT NULL DEFAULT '',
    purchase_date TIMESTAMP NOT NULL DEFAULT now(),
    created_by_user_id INTEGER REFERENCES users(id)
  );

  CREATE TABLE purchase_items (
    id SERIAL PRIMARY KEY,
    purchase_id INTEGER NOT NULL REFERENCES purchases(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    product_name_snapshot TEXT NOT NULL,
    quantity NUMERIC(12, 3) NOT NULL,
    purchase_price NUMERIC(12, 2) NOT NULL,
    line_total NUMERIC(12, 2) NOT NULL
  );

  CREATE TABLE supplier_payments (
    id SERIAL PRIMARY KEY,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    purchase_id INTEGER NOT NULL REFERENCES purchases(id),
    amount NUMERIC(12, 2) NOT NULL,
    payment_method TEXT NOT NULL DEFAULT 'cash',
    payment_date TIMESTAMP NOT NULL DEFAULT now(),
    reference TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    recorded_by_user_id INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE reorder_items (
    id SERIAL PRIMARY KEY,
    product_id INTEGER NOT NULL UNIQUE REFERENCES products(id),
    supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
    suggested_qty NUMERIC(12, 3) NOT NULL,
    order_qty NUMERIC(12, 3) NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE expenses (
    id SERIAL PRIMARY KEY,
    category TEXT NOT NULL,
    amount NUMERIC(12, 2) NOT NULL,
    payment_mode TEXT NOT NULL DEFAULT 'cash',
    description TEXT NOT NULL DEFAULT '',
    expense_date TEXT NOT NULL,
    created_by_user_id INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE audit_logs (
    id SERIAL PRIMARY KEY,
    user_id INTEGER REFERENCES users(id),
    user_email TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '',
    old_values TEXT NOT NULL DEFAULT '',
    new_values TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE backup_logs (
    id SERIAL PRIMARY KEY,
    backup_type TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'success',
    file_name TEXT NOT NULL DEFAULT '',
    checksum_sha256 TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    row_counts TEXT NOT NULL DEFAULT '{}',
    retention_days INTEGER NOT NULL DEFAULT 30,
    error_message TEXT NOT NULL DEFAULT '',
    deletion_state TEXT NOT NULL DEFAULT '',
    triggered_by_user_id INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );

  CREATE TABLE daily_cash_closings (
    id SERIAL PRIMARY KEY,
    closing_date TEXT NOT NULL UNIQUE,
    cash_sales NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    udhaar_cash_collected NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    cash_expenses NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    cash_supplier_payments NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    cash_refunds NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    upi_refunds NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    expected_cash NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    counted_cash NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    variance NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    expected_upi NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
    notes TEXT NOT NULL DEFAULT '',
    closed_by_user_id INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  );
`;

export function createAdminTestPool(): Pool {
  return new Pool({
    host: process.env['SQL_HOST'],
    user: process.env['SQL_ADMIN_USER'] || process.env['SQL_USER'],
    password: process.env['SQL_ADMIN_PASSWORD'] || process.env['SQL_PASSWORD'],
    database: process.env['SQL_DB_NAME'],
    max: 5,
    connectionTimeoutMillis: 15000,
    options: '-c TimeZone=UTC',
    onConnect: async (client) => {
      await client.query("SET TIME ZONE 'UTC'");
    },
  });
}

async function createPGliteSchema(schemaName: string): Promise<void> {
  const qSchema = quoteIdent(schemaName);
  const isFirstInit = !global._pgliteInstance;

  if (!global._pgliteInstance) {
    global._pgliteInstance = new PGlite();
    await global._pgliteInstance.waitReady;
    global._pgliteSchema = schemaName;
    global._postgresPool = new PGlitePool(global._pgliteInstance) as unknown as Pool;
  }

  const pglite = global._pgliteInstance;
  await pglite.exec(`
    DROP SCHEMA IF EXISTS ${qSchema} CASCADE;
    CREATE SCHEMA ${qSchema};
    BEGIN;
    SET LOCAL search_path TO ${qSchema};
    ${SCHEMA_TABLES_DDL}
    COMMIT;
  `);

  if (isFirstInit || global._pgliteSchema === schemaName) {
    await pglite.exec(`SET search_path TO ${qSchema}; SET TIME ZONE 'UTC';`);
  }
}

export async function createIsolatedSchema(schemaName: string): Promise<void> {
  if (schemaName === 'public') {
    throw new Error('Refusing to reset public schema in tests');
  }

  const shouldTryExternalDb =
    !global._pgliteInstance &&
    (Boolean(process.env['SQL_ADMIN_USER']) || process.env['PG_TEST_USE_REAL_DB'] === 'true');

  if (!shouldTryExternalDb) {
    await createPGliteSchema(schemaName);
    return;
  }

  const qSchema = quoteIdent(schemaName);
  const adminPool = createAdminTestPool();
  const client = await adminPool.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${qSchema} CASCADE`);
    await client.query(`CREATE SCHEMA ${qSchema}`);
    await client.query(`BEGIN`);
    await client.query(`SET LOCAL search_path TO ${qSchema}`);
    await client.query(SCHEMA_TABLES_DDL);
    await client.query(`COMMIT`);

    const appUser = (process.env['SQL_USER'] ?? '').trim();
    const adminUser = (process.env['SQL_ADMIN_USER'] ?? '').trim();
    if (appUser && appUser !== adminUser) {
      const qAppUser = quoteIdent(appUser);
      await client.query(`GRANT ALL ON SCHEMA ${qSchema} TO ${qAppUser}`);
      await client.query(`GRANT ALL ON ALL TABLES IN SCHEMA ${qSchema} TO ${qAppUser}`);
      await client.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA ${qSchema} TO ${qAppUser}`);
    }
  } catch (err: unknown) {
    await client.query('ROLLBACK').catch(() => {});
    const code = (err as { code?: string })?.code;
    if (code === '42501') {
      await createPGliteSchema(schemaName);
      return;
    }
    throw err;
  } finally {
    client.release();
    await adminPool.end();
  }
}

export async function dropIsolatedSchema(schemaName: string): Promise<void> {
  if (schemaName === 'public') {
    throw new Error('Refusing to drop public schema');
  }
  const qSchema = quoteIdent(schemaName);

  if (global._pgliteInstance) {
    try {
      await global._pgliteInstance.exec(`DROP SCHEMA IF EXISTS ${qSchema} CASCADE`);
    } catch {
      // ignore if already closed
    }
    if (global._pgliteSchema === schemaName) {
      await global._pgliteInstance.close().catch(() => {});
      global._pgliteInstance = undefined;
      global._pgliteSchema = undefined;
    }
    return;
  }

  const adminPool = createAdminTestPool();
  try {
    await adminPool.query(`DROP SCHEMA IF EXISTS ${qSchema} CASCADE`);
  } finally {
    await adminPool.end();
  }
}
