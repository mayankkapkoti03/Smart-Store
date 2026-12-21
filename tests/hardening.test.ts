import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createIsolatedSchema, dropIsolatedSchema } from './testDbSetup.ts';

// Ensure PG_SEARCH_SCHEMA is isolated BEFORE importing db/app modules
const TEST_SCHEMA = process.env['PG_SEARCH_SCHEMA'] || 'coco_test';
const RESTORE_SCHEMA = 'coco_restore_verify';
if (TEST_SCHEMA === 'public') {
  throw new Error('Automated tests must NEVER run against public schema');
}

process.env['NODE_ENV'] = 'test';
process.env['PG_SEARCH_SCHEMA'] = TEST_SCHEMA;

// Dynamic imports after setting PG_SEARCH_SCHEMA and creating isolated schema
await createIsolatedSchema(TEST_SCHEMA);

const { db, pool } = await import('../src/db/index.ts');
const {
  ADVISORY_LOCK_KEYS,
  ADMIN_BOOTSTRAP_LOCK_KEY,
  CASH_CLOSING_LOCK_KEY,
  LAST_ACTIVE_ADMIN_LOCK_KEY,
} = await import('../src/db/advisoryLocks.ts');
const { setTokenVerifierForTest } = await import('../src/middleware/auth.ts');
const {
  createApiApp,
  createGracefulShutdownHandler,
  isScheduledBackupsDisabled,
  maybeStartScheduledBackupLoop,
  resolveTrustProxy,
} = await import('../server.ts');
const {
  BACKUP_MUTATION_LOCK_KEY,
  SCHEDULED_BACKUP_LOCK_KEY,
  buildBackupPayload,
  createDatabaseBackup,
  deleteBackupById,
  getBackupDir,
  isBackupPruningDisabled,
  pruneExpiredBackups,
  pruneExpiredBackupsDetailed,
  recoverPendingBackupDeletions,
  resolveSafeBackupPath,
  restoreBackupIntoIsolatedSchema,
  restoreDatabaseFromBackupById,
  runScheduledBackupOnce,
  sanitizeBackupErrorMessage,
  startScheduledBackupLoop,
  stopScheduledBackupLoop,
  verifyBackupFileById,
  withCrossInstanceBackupLock,
  withScheduledAndBackupMutationLocks,
} = await import('../src/server/services/backupService.ts');
const { createClient } = await import('@supabase/supabase-js');
const {
  checkSupabaseBackupConnectionWithObjects,
  deleteBackupsFromSupabase,
  downloadBackupFromSupabase,
  listSupabaseBackups,
  normalizeSupabaseBucketName,
  normalizeSupabaseProjectUrl,
  resetSupabaseBackupClient,
  SupabaseUploadVerificationError,
  uploadBackupToSupabase,
} = await import('../src/lib/supabase.ts');
const {
  auditLogs,
  backupLogs,
  creditTransactions,
  customers,
  dailyCashClosings,
  expenses,
  products,
  purchases,
  saleItems,
  salePayments,
  saleRefundItems,
  saleRefunds,
  sales,
  stockMovements,
  supplierPayments,
  suppliers,
  users,
} = await import('../src/db/schema.ts');
const {
  addDaysToIsoDate,
  getPgErrorInfo,
  getProductExpiryFlags,
  toIstDateStr,
  todayIsoDate,
} = await import('../src/server/helpers.ts');
const { generateDashboardData } = await import('../src/server/routes/dashboard.ts');
const {
  generateDailyCashClosingSummary,
  generateFinancialOverview,
} = await import('../src/server/routes/reports.ts');
const { updateUserAccessRecord } = await import('../src/server/routes/settings.ts');
const {
  REQUIRED_SCHEMA_INDEXES,
  REQUIRED_SCHEMA_TABLES,
  verifyDatabaseSchema,
} = await import('../src/server/services/schemaHealthService.ts');
const {
  formatDate,
  formatDateTime,
  todayDateInput,
  todayWeekdayIst,
} = await import('../src/utils/format.ts');
const { and, desc, eq, inArray, sql } = await import('drizzle-orm');

const TOKENS: Record<
  string,
  { uid: string; email: string; email_verified?: boolean; name?: string }
> = {
  'token-admin': {
    uid: 'uid-admin-1',
    email: 'owner@cocoshop.in',
    email_verified: true,
    name: 'Shop Owner',
  },
  'token-bootstrap-2': {
    uid: 'uid-admin-2',
    email: 'intruder@example.com',
    email_verified: true,
    name: 'Intruder',
  },
  'token-unknown': {
    uid: 'uid-unknown-1',
    email: 'stranger@gmail.com',
    email_verified: true,
    name: 'Stranger',
  },
  'token-unverified': {
    uid: 'uid-unverified-1',
    email: 'owner@cocoshop.in',
    email_verified: false,
    name: 'Unverified',
  },
  'token-staff-bill': {
    uid: 'uid-staff-bill',
    email: 'cashier@cocoshop.in',
    email_verified: true,
    name: 'Cashier Member',
  },
  'token-staff-hijack': {
    uid: 'uid-hijack-other',
    email: 'cashier@cocoshop.in',
    email_verified: true,
    name: 'Hijack Attempt',
  },
  'token-staff-full': {
    uid: 'uid-staff-full',
    email: 'manager@cocoshop.in',
    email_verified: true,
    name: 'Family Manager',
  },
  'token-co-admin': {
    uid: 'uid-co-admin',
    email: 'coadmin@cocoshop.in',
    email_verified: true,
    name: 'Co Admin',
  },
};

setTokenVerifierForTest(async (token) => {
  const identity = TOKENS[token];
  if (!identity) {
    throw new Error('Invalid test token');
  }
  return identity;
});

let server: Server;
let baseUrl = '';
const createdBackupFiles: string[] = [];

async function api(
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {}
): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (opts.token) {
    headers['Authorization'] = `Bearer ${opts.token}`;
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

before(async () => {
  const app = createApiApp({
    generalRateLimitMax: 2000,
    expensiveRateLimitMax: 200,
    bootstrapRateLimitMax: 25,
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

  after(async () => {
    stopScheduledBackupLoop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const fileName of createdBackupFiles) {
      try {
        await fs.unlink(resolveSafeBackupPath(fileName));
      } catch {
        // ignore cleanup failures
      }
    }
  await pool.end();
  await dropIsolatedSchema(RESTORE_SCHEMA).catch(() => {});
  await dropIsolatedSchema(TEST_SCHEMA);
});

describe('Coco Smart Store — Production Hardening Suite (Isolated Schema)', () => {
  let supplierId = 0;
  let maggiId = 0;
  let saltId = 0;
  let customerId = 0;
  let purchaseId = 0;

  test('1. Auth & Bootstrap: requires configured ADMIN_EMAIL + ADMIN_BOOTSTRAP_CODE, serializes concurrent admin creation, rejects unknown & unverified accounts', async () => {
    const prevEmail = process.env['ADMIN_EMAIL'];
    const prevCode = process.env['ADMIN_BOOTSTRAP_CODE'];
    delete process.env['ADMIN_EMAIL'];
    delete process.env['ADMIN_BOOTSTRAP_CODE'];

    // Missing server bootstrap env vars rejects bootstrap (403 BOOTSTRAP_CONFIG_MISSING)
    const missingEnv = await api('/api/bootstrap-admin', {
      method: 'POST',
      token: 'token-admin',
      body: { shopName: 'Coco Test Mart', bootstrapCode: 'anything' },
    });
    assert.equal(missingEnv.status, 403);
    assert.equal(missingEnv.json.code, 'BOOTSTRAP_CONFIG_MISSING');

    // Empty DB rejects /api/me with BOOTSTRAP_REQUIRED (403)
    const preBootstrap = await api('/api/me', { token: 'token-admin' });
    assert.equal(preBootstrap.status, 403);
    assert.equal(preBootstrap.json.code, 'BOOTSTRAP_REQUIRED');

    process.env['ADMIN_EMAIL'] = 'owner@cocoshop.in';
    process.env['ADMIN_BOOTSTRAP_CODE'] = 'coco-secret-2026';

    try {
      // Unverified email is rejected (403)
      const unverified = await api('/api/bootstrap-admin', {
        method: 'POST',
        token: 'token-unverified',
        body: { shopName: 'Coco Test Mart', bootstrapCode: 'coco-secret-2026' },
      });
      assert.equal(unverified.status, 403);

      // Mismatched email is rejected even with valid code
      const wrongEmail = await api('/api/bootstrap-admin', {
        method: 'POST',
        token: 'token-bootstrap-2',
        body: { shopName: 'Hijacked Mart', bootstrapCode: 'coco-secret-2026' },
      });
      assert.equal(wrongEmail.status, 403);

      // Wrong bootstrap code is rejected for configured admin email
      const wrongCode = await api('/api/bootstrap-admin', {
        method: 'POST',
        token: 'token-admin',
        body: { shopName: 'Coco Test Mart', bootstrapCode: 'wrong-code' },
      });
      assert.equal(wrongCode.status, 403);

      // Concurrent bootstrap race with authorized admin -> exactly 1 succeeds (201), 1 gets 409
      const [b1, b2] = await Promise.all([
        api('/api/bootstrap-admin', {
          method: 'POST',
          token: 'token-admin',
          body: {
            shopName: 'Coco Test Mart',
            ownerName: 'Owner',
            bootstrapCode: 'coco-secret-2026',
          },
        }),
        api('/api/bootstrap-admin', {
          method: 'POST',
          token: 'token-admin',
          body: {
            shopName: 'Coco Race Mart',
            ownerName: 'Owner 2',
            bootstrapCode: 'coco-secret-2026',
          },
        }),
      ]);

      const statuses = [b1.status, b2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [201, 409]);

      // Permanently disabled after initial admin creation
      const postBootstrap = await api('/api/bootstrap-admin', {
        method: 'POST',
        token: 'token-admin',
        body: { shopName: 'Again', bootstrapCode: 'coco-secret-2026' },
      });
      assert.equal(postBootstrap.status, 409);

      const dbAdmins = await db.select().from(users);
      assert.equal(dbAdmins.length, 1);
      assert.equal(dbAdmins[0].role, 'admin');

      // Unknown verified Google account is rejected with 403 NOT_INVITED
      const stranger = await api('/api/me', { token: 'token-unknown' });
      assert.equal(stranger.status, 403);
      assert.equal(stranger.json.code, 'NOT_INVITED');
    } finally {
      if (prevEmail === undefined) delete process.env['ADMIN_EMAIL'];
      else process.env['ADMIN_EMAIL'] = prevEmail;
      if (prevCode === undefined) delete process.env['ADMIN_BOOTSTRAP_CODE'];
      else process.env['ADMIN_BOOTSTRAP_CODE'] = prevCode;
    }
  });

  test('2. Invite Linking, Deactivated Block & Granular RBAC Permissions', async () => {
    // Admin invites cashier with ONLY billing permission (no price override, no reports, no edit transactions)
    const inviteRes = await api('/api/users', {
      method: 'POST',
      token: 'token-admin',
      body: {
        email: 'cashier@cocoshop.in',
        name: 'Cashier Member',
        role: 'staff',
        permissions: {
          canBill: true,
          canManageInventory: false,
          canManageCustomers: false,
          canManagePurchases: false,
          canManageExpenses: false,
          canViewReports: false,
          canOverridePrice: false,
          canEditTransactions: false,
        },
      },
    });
    assert.equal(inviteRes.status, 201);

    // First sign-in by invited email links UID cleanly
    const cashierMe = await api('/api/me', { token: 'token-staff-bill' });
    assert.equal(cashierMe.status, 200);
    assert.equal(cashierMe.json.user.role, 'staff');

    // Unauthorized linking with different UID for same email is blocked (403)
    const hijack = await api('/api/me', { token: 'token-staff-hijack' });
    assert.equal(hijack.status, 403);

    // Staff cannot view reports, customers, reminders, suppliers, purchases, expenses, sales history, inventory movements, or settings
    const deniedGets = await Promise.all([
      api('/api/reports/overview', { token: 'token-staff-bill' }),
      api('/api/reports/cash-closing', { token: 'token-staff-bill' }),
      api('/api/settings', { token: 'token-staff-bill' }),
      api('/api/customers', { token: 'token-staff-bill' }),
      api('/api/reminders', { token: 'token-staff-bill' }),
      api('/api/suppliers', { token: 'token-staff-bill' }),
      api('/api/purchases', { token: 'token-staff-bill' }),
      api('/api/expenses', { token: 'token-staff-bill' }),
      api('/api/sales', { token: 'token-staff-bill' }),
      api('/api/inventory/movements', { token: 'token-staff-bill' }),
      api('/api/reorder', { token: 'token-staff-bill' }),
    ]);
    for (const r of deniedGets) {
      assert.equal(r.status, 403);
    }

    // Dashboard hides sensitive financial & customer details from billing-only cashier
    const dashRestricted = await api('/api/dashboard', { token: 'token-staff-bill' });
    assert.equal(dashRestricted.status, 200);
    assert.equal(dashRestricted.json.kpis.totalInventoryValue, 0);
    assert.equal(dashRestricted.json.kpis.todaySalesTotal, 0);
    assert.equal(dashRestricted.json.kpis.totalCustomerUdhaar, 0);
    assert.equal(dashRestricted.json.pendingCustomerPayments.length, 0);
    assert.equal(dashRestricted.json.recentTransactions.length, 0);

    const prodDeny = await api('/api/products', {
      method: 'POST',
      token: 'token-staff-bill',
      body: { name: 'Unauthorized Item', sellingPrice: 10 },
    });
    assert.equal(prodDeny.status, 403);

    // Staff cannot self-promote to admin
    const promoDeny = await api(`/api/users/${cashierMe.json.user.id}`, {
      method: 'PATCH',
      token: 'token-staff-bill',
      body: { role: 'admin' },
    });
    assert.equal(promoDeny.status, 403);

    // Deactivated user is blocked immediately
    const managerInvite = await api('/api/users', {
      method: 'POST',
      token: 'token-admin',
      body: { email: 'manager@cocoshop.in', name: 'Manager', role: 'staff' },
    });
    assert.equal(managerInvite.status, 201);
    const mgrId = managerInvite.json.user.id;

    const disableRes = await api(`/api/users/${mgrId}`, {
      method: 'PATCH',
      token: 'token-admin',
      body: { isActive: false },
    });
    assert.equal(disableRes.status, 200);

    const disabledMe = await api('/api/me', { token: 'token-staff-full' });
    assert.equal(disabledMe.status, 403);

    // Re-enable manager for later tests
    await api(`/api/users/${mgrId}`, {
      method: 'PATCH',
      token: 'token-admin',
      body: { isActive: true },
    });
  });

  test('3. Inventory Validation, Duplicate Barcode Check, Duplicate POS Line Consolidation & Concurrent Oversell Protection', async () => {
    const supRes = await api('/api/suppliers', {
      method: 'POST',
      token: 'token-admin',
      body: { name: 'Shree Wholesale', phone: '9876543210' },
    });
    assert.equal(supRes.status, 201);
    supplierId = supRes.json.supplier.id;

    // Create Maggi with 20 packets, cost 10, MRP 15
    const p1 = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Maggi 70g',
        skuBarcode: '8901058000290',
        purchasePrice: 10,
        sellingPrice: 15,
        stockQuantity: 20,
        unit: 'packet',
        supplierId,
      },
    });
    assert.equal(p1.status, 201);
    maggiId = p1.json.product.id;

    // Duplicate SKU/Barcode rejected (400)
    const dupSku = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Maggi Duplicate',
        skuBarcode: '8901058000290',
        purchasePrice: 10,
        sellingPrice: 15,
        stockQuantity: 5,
      },
    });
    assert.equal(dupSku.status, 400);

    // Invalid calendar date (Feb 30) rejected
    const badDate = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Bad Expiry',
        purchasePrice: 10,
        sellingPrice: 15,
        expiryDate: '2026-02-30',
      },
    });
    assert.equal(badDate.status, 400);

    // Create Salt with 5 packets for concurrency race test
    const p2 = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Tata Salt 1kg',
        skuBarcode: '8904043901015',
        purchasePrice: 20,
        sellingPrice: 28,
        stockQuantity: 5,
        unit: 'packet',
        supplierId,
      },
    });
    assert.equal(p2.status, 201);
    saltId = p2.json.product.id;

    // Duplicate product lines in ONE bill: 20 - 3 - 4 MUST equal 13 (never 17!)
    const dupBill = await api('/api/sales', {
      method: 'POST',
      token: 'token-staff-bill',
      body: {
        items: [
          { productId: maggiId, quantity: 3 },
          { productId: maggiId, quantity: 4 },
        ],
        paymentMethod: 'cash',
      },
    });
    assert.equal(dupBill.status, 201);
    assert.equal(Number(dupBill.json.sale.totalAmount), 105);

    const maggiAfter = await api(`/api/products/${maggiId}`, { token: 'token-admin' });
    assert.equal(maggiAfter.json.product.stockQuantity, 13);

    // Concurrent oversell race: Salt has 5 packets; two concurrent bills of 4 each -> 1 succeeds (201), 1 fails (400), final stock = 1
    const [race1, race2] = await Promise.all([
      api('/api/sales', {
        method: 'POST',
        token: 'token-staff-bill',
        body: { items: [{ productId: saltId, quantity: 4 }], paymentMethod: 'cash' },
      }),
      api('/api/sales', {
        method: 'POST',
        token: 'token-staff-bill',
        body: { items: [{ productId: saltId, quantity: 4 }], paymentMethod: 'cash' },
      }),
    ]);

    const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [201, 400]);

    const saltAfter = await api(`/api/products/${saltId}`, { token: 'token-admin' });
    assert.equal(saltAfter.json.product.stockQuantity, 1);
  });

  test('4. Selling Price Security, Discount Validation, Split Payments & Cancel/Refund Reversal', async () => {
    // Create customer with 100 opening balance
    const custRes = await api('/api/customers', {
      method: 'POST',
      token: 'token-admin',
      body: { fullName: 'Ramesh Patel', mobile: '9898765432', openingBalance: 100 },
    });
    assert.equal(custRes.status, 201);
    customerId = custRes.json.customer.id;

    // Cashier WITHOUT canOverridePrice attempts to lower price from ₹15 to ₹1 -> 403
    const overrideDeny = await api('/api/sales', {
      method: 'POST',
      token: 'token-staff-bill',
      body: {
        items: [{ productId: maggiId, quantity: 2, unitPrice: 1, overrideReason: 'Friend' }],
        paymentMethod: 'cash',
      },
    });
    assert.equal(overrideDeny.status, 403);

    // Discount > subtotal rejected (400)
    const badDiscount = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        items: [{ productId: maggiId, quantity: 2 }], // ₹30
        discountAmount: 50,
        paymentMethod: 'cash',
      },
    });
    assert.equal(badDiscount.status, 400);

    // Admin overrides price with required reason -> logged in audit_logs
    const adminOverride = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        items: [{ productId: maggiId, quantity: 2, unitPrice: 12.5, overrideReason: 'Bulk deal' }],
        paymentMethod: 'cash',
      },
    });
    assert.equal(adminOverride.status, 201);
    assert.equal(Number(adminOverride.json.sale.totalAmount), 25);

    const logs = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'SALE_PRICE_OVERRIDE'));
    assert.ok(logs.length >= 1);

    // Split payment mismatch rejected (400)
    // Wait: Maggi stock is now 13 - 2 = 11. Sell 10 Maggi = ₹150, try payment sum 140
    const badSplit = await api('/api/sales', {
      method: 'POST',
      token: 'token-staff-bill',
      body: {
        items: [{ productId: maggiId, quantity: 10 }],
        paymentMethod: 'split',
        customerId,
        payments: [
          { paymentMethod: 'cash', amount: 100 },
          { paymentMethod: 'upi', amount: 40 },
        ],
      },
    });
    assert.equal(badSplit.status, 400);

    // Valid Split Payment: ₹150 = ₹50 Cash + ₹60 UPI + ₹40 Udhaar (Customer balance: 100 + 40 = 140)
    const splitSaleRes = await api('/api/sales', {
      method: 'POST',
      token: 'token-staff-bill',
      body: {
        items: [{ productId: maggiId, quantity: 10 }],
        paymentMethod: 'split',
        customerId,
        payments: [
          { paymentMethod: 'cash', amount: 50 },
          { paymentMethod: 'upi', amount: 60, reference: 'UTR123456' },
          { paymentMethod: 'credit', amount: 40 },
        ],
      },
    });
    assert.equal(splitSaleRes.status, 201);
    const splitSaleId = splitSaleRes.json.sale.id;

    const custMid = await api(`/api/customers/${customerId}`, { token: 'token-admin' });
    assert.equal(custMid.json.customer.outstandingBalance, 140);

    const splitPayRows = await db
      .select()
      .from(salePayments)
      .where(eq(salePayments.saleId, splitSaleId));
    assert.equal(splitPayRows.length, 3);

    // Cancel split sale -> restores 10 Maggi stock (1 -> 11), reverses all 3 payment rows, reverses ONLY ₹40 udhaar (140 -> 100)
    const cancelRes = await api(`/api/sales/${splitSaleId}/cancel`, {
      method: 'POST',
      token: 'token-admin',
      body: { status: 'cancelled', reason: 'Customer changed mind' },
    });
    assert.equal(cancelRes.status, 200);

    const custAfterCancel = await api(`/api/customers/${customerId}`, { token: 'token-admin' });
    assert.equal(custAfterCancel.json.customer.outstandingBalance, 100);

    const maggiRestored = await api(`/api/products/${maggiId}`, { token: 'token-admin' });
    assert.equal(maggiRestored.json.product.stockQuantity, 11);

    const reversedRows = await db
      .select()
      .from(salePayments)
      .where(eq(salePayments.saleId, splitSaleId));
    assert.ok(reversedRows.every((r) => r.isReversed === true));
  });

  test('5. Customer Udhaar Balance Math, Concurrent Overpayment Guard & Edit Audit Trail', async () => {
    // Customer currently has ₹100 opening balance. Add ₹200 credit sale -> ₹300 due
    const creditTx = await api(`/api/customers/${customerId}/transactions`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        transactionType: 'credit_sale',
        amount: 200,
        description: 'Monthly groceries',
      },
    });
    assert.equal(creditTx.status, 201);
    const creditTxId = creditTx.json.transaction.id;

    // Concurrent payments of ₹200 each on ₹300 due -> 1 succeeds (201), 1 fails (400), balance = ₹100
    const [pay1, pay2] = await Promise.all([
      api(`/api/customers/${customerId}/transactions`, {
        method: 'POST',
        token: 'token-admin',
        body: { transactionType: 'payment_partial', amount: 200, paymentMode: 'upi' },
      }),
      api(`/api/customers/${customerId}/transactions`, {
        method: 'POST',
        token: 'token-admin',
        body: { transactionType: 'payment_partial', amount: 200, paymentMode: 'cash' },
      }),
    ]);
    assert.deepEqual([pay1.status, pay2.status].sort((a, b) => a - b), [201, 400]);

    const custNow = await api(`/api/customers/${customerId}`, { token: 'token-admin' });
    assert.equal(custNow.json.customer.outstandingBalance, 100);

    // Edit creditTx from 200 down to 50 would make outstanding 100 - 150 = -50 -> MUST fail with 400!
    const badEdit = await api(`/api/customers/${customerId}/transactions/${creditTxId}`, {
      method: 'PUT',
      token: 'token-admin',
      body: { amount: 50, editedReason: 'Trying invalid negative balance' },
    });
    assert.equal(badEdit.status, 400);

    // Valid edit: 200 -> 250 increases balance cleanly from 100 to 150
    const goodEdit = await api(`/api/customers/${customerId}/transactions/${creditTxId}`, {
      method: 'PUT',
      token: 'token-admin',
      body: { amount: 250, editedReason: 'Added forgotten rice bag' },
    });
    assert.equal(goodEdit.status, 200);
    assert.equal(goodEdit.json.customer.outstandingBalance, 150);
  });

  test('6. Supplier Payment Ledger, Overpayment Prevention & Financial Reports / Cash Closing', async () => {
    const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);

    // Purchase made yesterday for ₹500, partial payment ₹200 yesterday via cash
    const purRes = await api('/api/purchases', {
      method: 'POST',
      token: 'token-admin',
      body: {
        supplierId,
        items: [{ productId: maggiId, quantity: 50, purchasePrice: 10 }],
        paymentStatus: 'partial',
        amountPaid: 200,
        paymentMethod: 'cash',
        paymentDate: `${yesterday}T10:00:00.000Z`,
        status: 'confirmed',
      },
    });
    assert.equal(purRes.status, 201);
    purchaseId = purRes.json.purchase.id;

    // Overpayment of ₹400 on ₹300 due -> 400
    const overPay = await api(`/api/purchases/${purchaseId}/pay`, {
      method: 'POST',
      token: 'token-admin',
      body: { amount: 400, paymentMethod: 'upi' },
    });
    assert.equal(overPay.status, 400);

    // Valid follow-up payment today via UPI for ₹300
    const payToday = await api(`/api/purchases/${purchaseId}/pay`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        amount: 300,
        paymentMethod: 'upi',
        reference: 'SUP-UTR-99',
        paymentDate: `${today}T12:00:00.000Z`,
      },
    });
    assert.equal(payToday.status, 200);
    assert.equal(payToday.json.purchase.paymentStatus, 'paid');

    const spRows = await db
      .select()
      .from(supplierPayments)
      .where(eq(supplierPayments.purchaseId, purchaseId));
    assert.equal(spRows.length, 2);

    // Overview for TODAY only should show ₹300 supplierPaymentsMade (by paymentDate), not ₹500
    const repToday = await api(`/api/reports/overview?from=${today}&to=${today}`, {
      token: 'token-admin',
    });
    assert.equal(repToday.status, 200);
    assert.equal(repToday.json.financial.supplierPaymentsMade, 300);

    // Record an expense today & verify cash closing reconciliation
    const expRes = await api('/api/expenses', {
      method: 'POST',
      token: 'token-admin',
      body: {
        category: 'Transport',
        amount: 50,
        paymentMode: 'cash',
        expenseDate: today,
        description: 'Auto delivery',
      },
    });
    assert.equal(expRes.status, 201);

    const closingPreview = await api(`/api/reports/cash-closing?date=${today}`, {
      token: 'token-admin',
    });
    assert.equal(closingPreview.status, 200);
    const saveClosing = await api('/api/reports/cash-closing', {
      method: 'POST',
      token: 'token-admin',
      body: {
        closingDate: today,
        countedCash: closingPreview.json.summary.expectedCash,
        notes: 'Balanced',
      },
    });
    assert.equal(saveClosing.status, 201);
    assert.equal(Number(saveClosing.json.closing.variance), 0);
  });

  test('7. Backup Creation, SHA-256 Verification, Scheduled Startup/Dedup, Protected Last Backup & Restore Test', async () => {
    const runRes = await api('/api/backups/run', { method: 'POST', token: 'token-admin' });
    assert.equal(runRes.status, 201);
    const backupId = runRes.json.backup.id;
    const fileName = runRes.json.backup.fileName;
    assert.ok(fileName);
    createdBackupFiles.push(fileName);

    const verifyRes = await api(`/api/backups/${backupId}/verify-restore`, {
      method: 'POST',
      token: 'token-admin',
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.json.checksumValid, true);
    assert.equal(verifyRes.json.integrityValid, true);

    // Perform real isolated-schema restore into coco_restore_verify and compare row counts
    const verified = await verifyBackupFileById(backupId);
    await createIsolatedSchema(RESTORE_SCHEMA);
    const restoredCounts = await restoreBackupIntoIsolatedSchema(
      verified.payload,
      RESTORE_SCHEMA,
      pool
    );

    assert.equal(restoredCounts.products, verified.rowCounts.products);
    assert.equal(restoredCounts.sales, verified.rowCounts.sales);
    assert.equal(restoredCounts.salePayments, verified.rowCounts.salePayments);
    assert.equal(restoredCounts.supplierPayments, verified.rowCounts.supplierPayments);
    assert.equal(restoredCounts.customers, verified.rowCounts.customers);

    // Scheduled startup loop runs initial backup immediately and deduplicates repeat runs
    startScheduledBackupLoop({ allowInTest: true, intervalMs: 24 * 60 * 60 * 1000 });
    await new Promise((r) => setTimeout(r, 250));
    stopScheduledBackupLoop();

    const schedLogs = await db
      .select()
      .from(backupLogs)
      .where(eq(backupLogs.backupType, 'scheduled'))
      .orderBy(desc(backupLogs.id));
    assert.ok(schedLogs.length >= 1);
    assert.equal(schedLogs[0].status, 'success');
    if (schedLogs[0].fileName) createdBackupFiles.push(schedLogs[0].fileName);

    const dupSched = await runScheduledBackupOnce();
    assert.equal(dupSched.skipped, true);
    assert.equal(dupSched.reason, 'recent_scheduled_backup_exists');

    // Retention pruning deletes stale extra backup files but NEVER deletes the latest verified backup
    const oldDummyName = 'coco-backup-2020-01-01T00-00-00-000Z-stale.json';
    const oldDummyPath = resolveSafeBackupPath(oldDummyName);
    await fs.mkdir(getBackupDir(), { recursive: true });
    await fs.writeFile(oldDummyPath, '{}', 'utf8');
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await fs.utimes(oldDummyPath, tenDaysAgo, tenDaysAgo);

    const latestProtectedPath = resolveSafeBackupPath(schedLogs[0].fileName);
    await fs.utimes(latestProtectedPath, tenDaysAgo, tenDaysAgo);

    const prunedCount = await pruneExpiredBackups(1);
    assert.ok(prunedCount >= 1);

    // Stale dummy must be deleted, latest verified backup must STILL exist
    await assert.rejects(() => fs.stat(oldDummyPath));
    const latestStat = await fs.stat(latestProtectedPath);
    assert.ok(latestStat.size > 0);
  });

  test('8. Actual Refund Accounting (Partial Cash/UPI, Idempotency, Conditional Restock & Cash Closing Impact)', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const beforeProd = await api(`/api/products/${maggiId}`, { token: 'token-admin' });
    const stockBefore = beforeProd.json.product.stockQuantity;

    // Create split sale: 4 Maggi @ ₹15 = ₹60 (₹30 Cash + ₹20 UPI + ₹10 Udhaar)
    const saleRes = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        items: [{ productId: maggiId, quantity: 4 }],
        paymentMethod: 'split',
        customerId,
        payments: [
          { paymentMethod: 'cash', amount: 30 },
          { paymentMethod: 'upi', amount: 20, reference: 'UPI-SALE-8' },
          { paymentMethod: 'credit', amount: 10 },
        ],
      },
    });
    assert.equal(saleRes.status, 201);
    const saleId = saleRes.json.sale.id;
    const saleItemId = (await api(`/api/sales/${saleId}`, { token: 'token-admin' })).json.sale.items[0].id;

    // Over-refund (> eligible Cash+UPI ₹50) is rejected (400)
    const overRefund = await api(`/api/sales/${saleId}/refund`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        amount: 55,
        paymentMethod: 'cash',
        refundDate: today,
        reason: 'Over refund attempt',
      },
    });
    assert.equal(overRefund.status, 400);

    // Partial Refund #1: ₹30 Cash, 2 items returned with restockAccepted: false -> stock does NOT increase
    const ref1 = await api(`/api/sales/${saleId}/refund`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        amount: 30,
        paymentMethod: 'cash',
        refundDate: today,
        reference: 'CASH-VOUCHER-1',
        reason: '2 damaged packs (not restockable)',
        idempotencyKey: 'refund-idem-1',
        returnedItems: [{ saleItemId, productId: maggiId, quantity: 2, restockAccepted: false }],
      },
    });
    assert.equal(ref1.status, 201);
    assert.equal(ref1.json.sale.status, 'partially_refunded');

    const afterRef1Prod = await api(`/api/products/${maggiId}`, { token: 'token-admin' });
    assert.equal(afterRef1Prod.json.product.stockQuantity, stockBefore - 4);

    // Duplicate idempotencyKey rejected (409)
    const dupRef = await api(`/api/sales/${saleId}/refund`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        amount: 30,
        paymentMethod: 'cash',
        refundDate: today,
        reason: 'Duplicate click',
        idempotencyKey: 'refund-idem-1',
      },
    });
    assert.equal(dupRef.status, 409);

    // Partial Refund #2: ₹20 UPI, 1 item returned with restockAccepted: true -> stock increases by +1
    const ref2 = await api(`/api/sales/${saleId}/refund`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        amount: 20,
        paymentMethod: 'upi',
        refundDate: today,
        reference: 'UPI-REF-88',
        reason: '1 sealed pack returned',
        idempotencyKey: 'refund-idem-2',
        returnedItems: [{ saleItemId, productId: maggiId, quantity: 1, restockAccepted: true }],
      },
    });
    assert.equal(ref2.status, 201);
    assert.equal(ref2.json.sale.status, 'refunded');

    const afterRef2Prod = await api(`/api/products/${maggiId}`, { token: 'token-admin' });
    assert.equal(afterRef2Prod.json.product.stockQuantity, stockBefore - 3);

    // Void/Cancel is blocked once refunds exist
    const cancelAfterRefund = await api(`/api/sales/${saleId}/cancel`, {
      method: 'POST',
      token: 'token-admin',
      body: { reason: 'Cannot void after refund' },
    });
    assert.equal(cancelAfterRefund.status, 400);

    // Original sale_payments remain preserved (not reversed)
    const origPayments = await db
      .select()
      .from(salePayments)
      .where(eq(salePayments.saleId, saleId));
    assert.equal(origPayments.length, 3);
    assert.ok(origPayments.every((p) => p.isReversed === false));

    // Financial overview & Daily Cash Closing deduct cash/UPI refunds on refundDate
    const rep = await api(`/api/reports/overview?from=${today}&to=${today}`, { token: 'token-admin' });
    assert.equal(rep.status, 200);
    assert.ok(rep.json.financial.cashRefunds >= 30);
    assert.ok(rep.json.financial.upiRefunds >= 20);

    const closing = await api(`/api/reports/cash-closing?date=${today}`, { token: 'token-admin' });
    assert.equal(closing.status, 200);
    assert.ok(closing.json.summary.cashRefunds >= 30);
    assert.ok(closing.json.summary.upiRefunds >= 20);
  });

  test('9. Auth Error Classification (401/403/503), Default Verifier & Concurrent Pending Invite Linking', async () => {
    // 1. Missing and malformed Authorization headers -> 401 MISSING_TOKEN
    const noHeader = await api('/api/me');
    assert.equal(noHeader.status, 401);
    assert.equal(noHeader.json.code, 'MISSING_TOKEN');

    const badScheme = await fetch(`${baseUrl}/api/me`, {
      headers: { Authorization: 'Basic abc123' },
    });
    assert.equal(badScheme.status, 401);
    const badSchemeJson = (await badScheme.json()) as Record<string, any>;
    assert.equal(badSchemeJson.code, 'MISSING_TOKEN');

    // Save the active test verifier so we can restore it cleanly in finally
    const prevVerifier = async (token: string) => {
      const identity = TOKENS[token];
      if (!identity) {
        throw new Error('Invalid test token');
      }
      return identity;
    };

    try {
      // 2. Expired token -> 401 TOKEN_EXPIRED (never 403)
      setTokenVerifierForTest(async () => {
        const err = new Error('Firebase ID token has expired') as Error & { code?: string };
        err.code = 'auth/id-token-expired';
        throw err;
      });
      const expiredRes = await api('/api/me', { token: 'token-admin' });
      assert.equal(expiredRes.status, 401);
      assert.equal(expiredRes.json.code, 'TOKEN_EXPIRED');

      // 3. Invalid/malformed token -> 401 INVALID_TOKEN
      setTokenVerifierForTest(async () => {
        const err = new Error('Decoding Firebase ID token failed') as Error & { code?: string };
        err.code = 'auth/argument-error';
        throw err;
      });
      const invalidRes = await api('/api/me', { token: 'token-admin' });
      assert.equal(invalidRes.status, 401);
      assert.equal(invalidRes.json.code, 'INVALID_TOKEN');

      // 4. Backend Firebase auth outage/IAM error -> 503 FIREBASE_AUTH_UNAVAILABLE (not 401 Invalid session)
      setTokenVerifierForTest(async () => {
        const err = new Error('Identity toolkit error') as Error & { code?: string };
        err.code = 'auth/internal-error';
        throw err;
      });
      const outageRes = await api('/api/me', { token: 'token-admin' });
      assert.equal(outageRes.status, 503);
      assert.equal(outageRes.json.code, 'FIREBASE_AUTH_UNAVAILABLE');

      // 5. Real defaultTokenVerifier verifies locally without Identity Toolkit IAM dependency -> 401 INVALID_TOKEN
      setTokenVerifierForTest(null);
      const realMalformed = await api('/api/me', { token: 'not.a.valid.jwt' });
      assert.equal(realMalformed.status, 401);
      assert.equal(realMalformed.json.code, 'INVALID_TOKEN');
    } finally {
      setTokenVerifierForTest(prevVerifier);
    }

    // 6. Unverified email -> 403 EMAIL_NOT_VERIFIED
    const unverifiedRes = await api('/api/me', { token: 'token-unverified' });
    assert.equal(unverifiedRes.status, 403);
    assert.equal(unverifiedRes.json.code, 'EMAIL_NOT_VERIFIED');

    // 7. Concurrent first-login requests for an invited pending:<email> user link idempotently without false 403
    TOKENS['token-concurrent-staff'] = {
      uid: 'uid-concurrent-staff',
      email: 'concurrent@cocoshop.in',
      email_verified: true,
      name: 'Concurrent Family',
    };
    const inviteConcurrent = await api('/api/users', {
      method: 'POST',
      token: 'token-admin',
      body: {
        email: 'concurrent@cocoshop.in',
        name: 'Concurrent Family',
        role: 'staff',
      },
    });
    assert.equal(inviteConcurrent.status, 201);

    const [c1, c2] = await Promise.all([
      api('/api/me', { token: 'token-concurrent-staff' }),
      api('/api/me', { token: 'token-concurrent-staff' }),
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(c1.json.user.email, 'concurrent@cocoshop.in');
    assert.equal(c2.json.user.email, 'concurrent@cocoshop.in');
  });

  test('10. Supabase Storage Cloud Backups: Fail-Closed Privacy, Streaming >25MB Checksum Verification, Multi-Page Retention, Restore & RBAC', async () => {
    // In-process HTTP server implementing Supabase Storage v1 REST endpoints so the real @supabase/supabase-js SDK executes over HTTP
    const cloudBucketName = 'coco-smart-store-backups';
    const cloudObjects = new Map<string, { buffer: Buffer; createdAt: string }>();
    let bucketIsPublic: boolean | undefined = false;
    let forceGetBucketFailure = false;
    let forceUploadFailure = false;
    let corruptDownloadedByte = false;
    let bucketFileSizeLimit: number | null = null;
    let uploadAttemptCount = 0;
    let rawDownloadCount = 0;
    let lastRawDownloadHeaders: Record<string, string | string[] | undefined> | null = null;

    const supabaseMockServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const authHeader = String(req.headers['authorization'] || '');
      const apiKeyHeader = String(req.headers['apikey'] || '');

      if (
        apiKeyHeader !== 'sb_secret_test_only' ||
        (authHeader && authHeader !== 'Bearer sb_secret_test_only')
      ) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ statusCode: '401', error: 'Unauthorized', message: 'Invalid key' }));
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);

        // GET /storage/v1/bucket/:bucket
        if (req.method === 'GET' && pathname === `/storage/v1/bucket/${cloudBucketName}`) {
          if (forceGetBucketFailure) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                statusCode: '403',
                error: 'Forbidden',
                message: 'getBucket metadata permission denied',
              })
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: cloudBucketName,
              name: cloudBucketName,
              ...(bucketIsPublic === undefined ? {} : { public: bucketIsPublic }),
              ...(bucketFileSizeLimit !== null ? { file_size_limit: bucketFileSizeLimit } : {}),
            })
          );
          return;
        }

        // POST /storage/v1/object/list/:bucket (supports real pagination limit & offset)
        if (req.method === 'POST' && pathname === `/storage/v1/object/list/${cloudBucketName}`) {
          let search = '';
          let limit = 100;
          let offset = 0;
          try {
            const parsed = JSON.parse(bodyBuf.toString('utf8')) as {
              search?: string;
              limit?: number;
              offset?: number;
            };
            search = parsed.search || '';
            if (typeof parsed.limit === 'number' && parsed.limit > 0) limit = parsed.limit;
            if (typeof parsed.offset === 'number' && parsed.offset >= 0) offset = parsed.offset;
          } catch {
            search = '';
          }
          const filtered = [...cloudObjects.entries()]
            .filter(([name]) => (!search ? true : name.includes(search)))
            .sort((a, b) => b[1].createdAt.localeCompare(a[1].createdAt));

          const page = filtered.slice(offset, offset + limit).map(([name, entry]) => ({
            name,
            id: name,
            created_at: entry.createdAt,
            updated_at: entry.createdAt,
            metadata: { size: entry.buffer.byteLength, mimetype: 'application/json' },
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(page));
          return;
        }

        // DELETE /storage/v1/object/:bucket
        if (req.method === 'DELETE' && pathname === `/storage/v1/object/${cloudBucketName}`) {
          const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefixes?: string[] };
          const prefixes = Array.isArray(parsed.prefixes) ? parsed.prefixes : [];
          const removed: Array<{ name: string }> = [];
          for (const key of prefixes) {
            if (cloudObjects.delete(key)) {
              removed.push({ name: key });
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(removed));
          return;
        }

        // POST /storage/v1/object/:bucket/:name (upload)
        const objPrefix = `/storage/v1/object/${cloudBucketName}/`;
        if (req.method === 'POST' && pathname.startsWith(objPrefix)) {
          uploadAttemptCount += 1;
          if (forceUploadFailure) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                statusCode: '500',
                error: 'InternalError',
                message: 'Simulated Supabase outage',
              })
            );
            return;
          }
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          cloudObjects.set(objectName, {
            buffer: bodyBuf,
            createdAt: new Date().toISOString(),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Key: `${cloudBucketName}/${objectName}` }));
          return;
        }

        // GET /storage/v1/object/:bucket/:name (download)
        if (req.method === 'GET' && pathname.startsWith(objPrefix)) {
          const isSdkDownload = Boolean(req.headers['x-client-info']);
          if (!isSdkDownload) {
            rawDownloadCount += 1;
            lastRawDownloadHeaders = { ...req.headers };
            // Strict gateway simulation: reject non-JWT sb_secret_ keys if sent as Authorization: Bearer
            if (authHeader) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  statusCode: '401',
                  error: 'InvalidJWT',
                  message: 'New-format sb_secret_ keys must not be sent as Authorization: Bearer',
                })
              );
              return;
            }
          }
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          const found = cloudObjects.get(objectName);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                statusCode: '404',
                error: 'not_found',
                message: 'Object not found',
              })
            );
            return;
          }
          let payloadToSend = found.buffer;
          if (corruptDownloadedByte && payloadToSend.byteLength > 0) {
            payloadToSend = Buffer.from(payloadToSend);
            payloadToSend[0] = payloadToSend[0] ^ 0xff;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': String(payloadToSend.byteLength),
          });
          res.end(payloadToSend);
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not implemented in test double', pathname }));
      });
    });

    await new Promise<void>((resolve) => supabaseMockServer.listen(0, '127.0.0.1', resolve));
    const mockAddr = supabaseMockServer.address();
    const mockSupabaseUrl =
      mockAddr && typeof mockAddr === 'object' ? `http://127.0.0.1:${mockAddr.port}` : '';

    const prevSupabaseUrl = process.env['SUPABASE_URL'];
    const prevSupabaseKey = process.env['SUPABASE_SECRET_KEY'];
    const prevSupabaseBucket = process.env['SUPABASE_BACKUP_BUCKET'];

    process.env['SUPABASE_URL'] = mockSupabaseUrl;
    process.env['SUPABASE_SECRET_KEY'] = 'sb_secret_test_only';
    process.env['SUPABASE_BACKUP_BUCKET'] = cloudBucketName;
    resetSupabaseBackupClient();

    try {
      // 1. Fail-closed: getBucket() failure MUST report connection error (even if list() works) and MUST prevent uploads while retaining local backup
      forceGetBucketFailure = true;
      uploadAttemptCount = 0;
      const getBucketErrConn = await api('/api/backups', { token: 'token-admin' });
      assert.equal(getBucketErrConn.status, 200);
      assert.equal(getBucketErrConn.json.cloudStatus.status, 'error');
      assert.equal(getBucketErrConn.json.cloudStatus.connected, false);
      assert.equal(getBucketErrConn.json.cloudStatus.isPrivate, null);

      const getBucketUploadBlock = await api('/api/backups/run', {
        method: 'POST',
        token: 'token-admin',
      });
      assert.equal(getBucketUploadBlock.status, 502);
      assert.equal(uploadAttemptCount, 0);
      forceGetBucketFailure = false;

      // Track the local backup retained when getBucket failed
      const getBucketFailedLogs = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.status, 'cloud_failed'))
        .orderBy(desc(backupLogs.id));
      assert.ok(getBucketFailedLogs.length >= 1);
      createdBackupFiles.push(getBucketFailedLogs[0].fileName);
      assert.ok((await fs.stat(resolveSafeBackupPath(getBucketFailedLogs[0].fileName))).size > 0);

      // 2. Public bucket MUST fail connection check AND prevent uploads while retaining local backup
      bucketIsPublic = true;
      uploadAttemptCount = 0;
      const publicCheck = await api('/api/backups', { token: 'token-admin' });
      assert.equal(publicCheck.status, 200);
      assert.equal(publicCheck.json.cloudStatus.status, 'error');
      assert.equal(publicCheck.json.cloudStatus.connected, false);
      assert.equal(publicCheck.json.cloudStatus.isPrivate, false);

      const publicUploadBlock = await api('/api/backups/run', {
        method: 'POST',
        token: 'token-admin',
      });
      assert.equal(publicUploadBlock.status, 502);
      assert.equal(uploadAttemptCount, 0);

      const publicFailedLogs = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.status, 'cloud_failed'))
        .orderBy(desc(backupLogs.id));
      createdBackupFiles.push(publicFailedLogs[0].fileName);
      assert.ok((await fs.stat(resolveSafeBackupPath(publicFailedLogs[0].fileName))).size > 0);

      // 3. Private bucket passes connection check (including when SUPABASE_URL has /rest/v1/ subpath) and allows uploads
      assert.equal(
        normalizeSupabaseProjectUrl('https://example.supabase.co/rest/v1/'),
        'https://example.supabase.co'
      );
      assert.equal(
        normalizeSupabaseProjectUrl('https://example.supabase.co/storage/v1/object/info'),
        'https://example.supabase.co'
      );
      bucketIsPublic = false;
      process.env['SUPABASE_URL'] = `${mockSupabaseUrl}/rest/v1/`;
      resetSupabaseBackupClient();

      const connRes = await api('/api/backups', { token: 'token-admin' });
      assert.equal(connRes.status, 200);
      assert.equal(connRes.json.cloudStatus.provider, 'Supabase Storage');
      assert.equal(connRes.json.cloudStatus.status, 'connected');
      assert.equal(connRes.json.cloudStatus.connected, true);
      assert.equal(connRes.json.cloudStatus.isPrivate, true);
      assert.equal(connRes.json.cloudStatus.bucket, cloudBucketName);
      assert.equal(JSON.stringify(connRes.json).includes('sb_secret_test_only'), false);

      const uploadRes = await api('/api/backups/run', { method: 'POST', token: 'token-admin' });
      assert.equal(uploadRes.status, 201);
      const cloudBackupId = uploadRes.json.backup.id as number;
      const cloudFileName = uploadRes.json.backup.fileName as string;
      const cloudChecksum = uploadRes.json.backup.checksumSha256 as string;
      createdBackupFiles.push(cloudFileName);

      assert.equal(uploadRes.json.backup.cloud.verified, true);
      assert.equal(uploadRes.json.backup.cloud.checksumVerified, true);
      assert.equal(uploadRes.json.backup.cloud.verificationStatus, 'checksum_verified');
      assert.equal(uploadRes.json.backup.cloud.bucket, cloudBucketName);
      assert.ok(cloudObjects.has(cloudFileName));
      assert.ok(rawDownloadCount >= 1);
      assert.equal(lastRawDownloadHeaders?.['apikey'], 'sb_secret_test_only');
      assert.equal(lastRawDownloadHeaders?.['authorization'], undefined);

      // 4. Listing shows cloud + local storage location and checksum_verified distinction
      const listAfterUpload = await api('/api/backups', { token: 'token-admin' });
      assert.equal(listAfterUpload.status, 200);
      const listedItem = (listAfterUpload.json.backups as Array<Record<string, any>>).find(
        (b) => b.id === cloudBackupId
      );
      assert.ok(listedItem);
      assert.equal(listedItem.storageLocation, 'supabase+local');
      assert.equal(listedItem.cloudAvailable, true);
      assert.equal(listedItem.localAvailable, true);
      assert.equal(listedItem.cloudUploaded, true);
      assert.equal(listedItem.cloudSizeVerified, true);
      assert.equal(listedItem.cloudChecksumVerified, true);
      assert.equal(listedItem.cloudVerificationStatus, 'checksum_verified');

      // 5. Large (>25 MB) backup streaming verification + checksum mismatch test
      const largeBuf = Buffer.alloc(26 * 1024 * 1024, 0x61); // 26 MB
      const largeSha = crypto.createHash('sha256').update(largeBuf).digest('hex');

      // 5a. Large valid backup succeeds via streaming SHA-256 verification
      const largeOk = await uploadBackupToSupabase(
        'coco-backup-2026-12-17T00-00-00-000Z-largeok.json',
        largeBuf,
        largeSha
      );
      assert.equal(largeOk.verified, true);
      assert.equal(largeOk.checksumVerified, true);
      assert.equal(largeOk.verificationStatus, 'checksum_verified');

      // 5b. Large (>25 MB) backup with same byte size but corrupted byte MUST fail verification and NEVER report verified: true
      corruptDownloadedByte = true;
      await assert.rejects(
        () =>
          uploadBackupToSupabase(
            'coco-backup-2026-12-17T00-00-00-001Z-largebad.json',
            largeBuf,
            largeSha
          ),
        (err: unknown) => {
          assert.ok(err instanceof SupabaseUploadVerificationError);
          assert.equal(err.uploaded, true);
          assert.equal(err.sizeVerified, true);
          assert.equal(err.checksumVerified, false);
          assert.equal(err.verificationStatus, 'size_verified');
          return true;
        }
      );

      // 5c. Checksum mismatch via POST /api/backups/run preserves local backup and records cloud_size_only (size_verified, NOT checksum_verified!)
      const checksumFailRes = await api('/api/backups/run', {
        method: 'POST',
        token: 'token-admin',
      });
      assert.equal(checksumFailRes.status, 502);
      corruptDownloadedByte = false;

      const sizeOnlyLogs = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.status, 'cloud_size_only'))
        .orderBy(desc(backupLogs.id));
      assert.ok(sizeOnlyLogs.length >= 1);
      const sizeOnlyFile = sizeOnlyLogs[0].fileName;
      createdBackupFiles.push(sizeOnlyFile);
      assert.ok((await fs.stat(resolveSafeBackupPath(sizeOnlyFile))).size > 0);

      const listWithSizeOnly = await api('/api/backups', { token: 'token-admin' });
      const sizeOnlyEntry = (listWithSizeOnly.json.backups as Array<Record<string, any>>).find(
        (b) => b.fileName === sizeOnlyFile
      );
      assert.ok(sizeOnlyEntry);
      assert.equal(sizeOnlyEntry.cloudVerificationStatus, 'size_verified');
      assert.equal(sizeOnlyEntry.cloudSizeVerified, true);
      assert.equal(sizeOnlyEntry.cloudChecksumVerified, false);

      // 5d. Bucket file_size_limit blocks oversized payload before upload
      bucketFileSizeLimit = 1024; // 1 KB
      uploadAttemptCount = 0;
      const oversizedRes = await api('/api/backups/run', { method: 'POST', token: 'token-admin' });
      assert.equal(oversizedRes.status, 502);
      assert.equal(uploadAttemptCount, 0);
      bucketFileSizeLimit = null;

      const oversizedLogs = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.status, 'cloud_failed'))
        .orderBy(desc(backupLogs.id));
      createdBackupFiles.push(oversizedLogs[0].fileName);
      assert.ok((await fs.stat(resolveSafeBackupPath(oversizedLogs[0].fileName))).size > 0);

      // Remove synthetic large objects from memory before next assertions
      cloudObjects.delete('coco-backup-2026-12-17T00-00-00-000Z-largeok.json');
      cloudObjects.delete('coco-backup-2026-12-17T00-00-00-001Z-largebad.json');

      // 6. Simulate ephemeral container restart (delete local file) -> download & verify transparently recover from Supabase Storage!
      await fs.unlink(resolveSafeBackupPath(cloudFileName));

      const downloadCloudRes = await fetch(`${baseUrl}/api/backups/${cloudBackupId}/download`, {
        headers: { Authorization: 'Bearer token-admin' },
      });
      assert.equal(downloadCloudRes.status, 200);
      const downloadedBuf = Buffer.from(await downloadCloudRes.arrayBuffer());
      const downloadedHash = crypto.createHash('sha256').update(downloadedBuf).digest('hex');
      assert.equal(downloadedHash, cloudChecksum);

      const verifyCloudRes = await api(`/api/backups/${cloudBackupId}/verify-restore`, {
        method: 'POST',
        token: 'token-admin',
      });
      assert.equal(verifyCloudRes.status, 200);
      assert.equal(verifyCloudRes.json.source, 'supabase');
      assert.equal(verifyCloudRes.json.checksumValid, true);
      assert.equal(verifyCloudRes.json.integrityValid, true);

      // 7. Staff cannot perform any admin-only backup operation (403)
      const staffDenied = await Promise.all([
        api('/api/backups', { token: 'token-staff-bill' }),
        api('/api/backups/run', { method: 'POST', token: 'token-staff-bill' }),
        api(`/api/backups/${cloudBackupId}/download`, { token: 'token-staff-bill' }),
        api(`/api/backups/${cloudBackupId}/verify-restore`, {
          method: 'POST',
          token: 'token-staff-bill',
        }),
        api(`/api/backups/${cloudBackupId}/restore`, {
          method: 'POST',
          token: 'token-staff-bill',
          body: { confirmRestore: true, confirmFileName: cloudFileName },
        }),
        api(`/api/backups/${cloudBackupId}`, {
          method: 'DELETE',
          token: 'token-staff-bill',
        }),
      ]);
      for (const r of staffDenied) {
        assert.equal(r.status, 403);
      }

      // 8. Admin-only Restore creates a safety backup first, validates confirmation, and restores DB snapshot
      const extraProd = await api('/api/products', {
        method: 'POST',
        token: 'token-admin',
        body: {
          name: 'Temporary Pre-Restore Item',
          category: 'Test',
          purchasePrice: 10,
          sellingPrice: 12,
          stockQuantity: 5,
        },
      });
      assert.equal(extraProd.status, 201);
      const tempProdId = extraProd.json.product.id as number;

      const badConfirmRestore = await api(`/api/backups/${cloudBackupId}/restore`, {
        method: 'POST',
        token: 'token-admin',
        body: { confirmRestore: true, confirmFileName: 'wrong-file.json' },
      });
      assert.equal(badConfirmRestore.status, 400);

      const restoreRes = await api(`/api/backups/${cloudBackupId}/restore`, {
        method: 'POST',
        token: 'token-admin',
        body: { confirmRestore: true, confirmFileName: cloudFileName },
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.json.ok, true);
      assert.equal(restoreRes.json.safetyBackup.backupType, 'safety');
      createdBackupFiles.push(restoreRes.json.safetyBackup.fileName);
      assert.ok(cloudObjects.has(restoreRes.json.safetyBackup.fileName));

      const checkTempProd = await api(`/api/products/${tempProdId}`, { token: 'token-admin' });
      assert.equal(checkTempProd.status, 404);

      const restoreAudits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.action, 'RESTORE_DATABASE_BACKUP'))
        .orderBy(desc(auditLogs.id));
      assert.ok(restoreAudits.length >= 1);

      // 9. Multi-page Cloud Listing & 90-day Retention Cleanup (>100 objects spanning multiple pages!)
      // Add 120 newer dummy objects on page 1 + 5 expired >90-day objects pushed onto page 2 (offset >= 100)
      for (let i = 0; i < 120; i += 1) {
        const name = `coco-backup-2026-12-16T00-00-${String(i).padStart(2, '0')}-000Z-page1_${i}.json`;
        cloudObjects.set(name, {
          buffer: Buffer.from('{}', 'utf8'),
          createdAt: new Date(Date.now() - i * 1000).toISOString(),
        });
      }
      const expiredPage2Names: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const name = `coco-backup-2020-01-01T00-00-0${i}-000Z-page2stale.json`;
        expiredPage2Names.push(name);
        cloudObjects.set(name, {
          buffer: Buffer.from('{}', 'utf8'),
          createdAt: `2020-01-01T00:00:0${i}.000Z`,
        });
      }

      // listSupabaseBackups() must paginate beyond 100 objects and return ALL items
      const allListed = await listSupabaseBackups({ pageSize: 100 });
      assert.ok(allListed.length >= 125);
      for (const staleName of expiredPage2Names) {
        assert.ok(allListed.some((o) => o.fileName === staleName));
      }

      // Retention cleanup must prune the expired objects on page 2 while preserving the latest verified backup
      const pruneRes = await pruneExpiredBackupsDetailed(90);
      assert.ok(pruneRes.cloudPruned >= 5);
      for (const staleName of expiredPage2Names) {
        assert.equal(cloudObjects.has(staleName), false);
      }
      assert.equal(cloudObjects.has(restoreRes.json.safetyBackup.fileName), true);

      // Clean up synthetic page-1 objects
      for (let i = 0; i < 120; i += 1) {
        cloudObjects.delete(`coco-backup-2026-12-16T00-00-${String(i).padStart(2, '0')}-000Z-page1_${i}.json`);
      }

      // Admin delete refuses deleting the last remaining verified backup
      const allSuccess = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.status, 'success'))
        .orderBy(desc(backupLogs.id));
      for (let i = 1; i < allSuccess.length; i += 1) {
        const delRes = await api(`/api/backups/${allSuccess[i].id}`, {
          method: 'DELETE',
          token: 'token-admin',
        });
        assert.equal(delRes.status, 200);
      }
      const delLastRes = await api(`/api/backups/${allSuccess[0].id}`, {
        method: 'DELETE',
        token: 'token-admin',
      });
      assert.equal(delLastRes.status, 400);
    } finally {
      if (prevSupabaseUrl === undefined) delete process.env['SUPABASE_URL'];
      else process.env['SUPABASE_URL'] = prevSupabaseUrl;
      if (prevSupabaseKey === undefined) delete process.env['SUPABASE_SECRET_KEY'];
      else process.env['SUPABASE_SECRET_KEY'] = prevSupabaseKey;
      if (prevSupabaseBucket === undefined) delete process.env['SUPABASE_BACKUP_BUCKET'];
      else process.env['SUPABASE_BACKUP_BUCKET'] = prevSupabaseBucket;
      resetSupabaseBackupClient();
      await new Promise<void>((resolve) => supabaseMockServer.close(() => resolve()));
    }
  });

  test('11. Udhaar Cancellation Guard (Paid Credit Cannot Go Negative) & Closed Cash Closing Protection', async () => {
    // Dedicated product & customer so prior suite state cannot interfere
    const prodRes = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Udhaar Guard Rice 5kg',
        skuBarcode: '8909999000111',
        purchasePrice: 400,
        sellingPrice: 500,
        stockQuantity: 10,
        unit: 'bag',
        supplierId,
      },
    });
    assert.equal(prodRes.status, 201);
    const guardProdId = prodRes.json.product.id as number;

    const custRes = await api('/api/customers', {
      method: 'POST',
      token: 'token-admin',
      body: { fullName: 'Paid Udhaar Tester', mobile: '9811122233', openingBalance: 0 },
    });
    assert.equal(custRes.status, 201);
    const guardCustId = custRes.json.customer.id as number;

    // Put open-day credit sales on a date guaranteed not to have a daily_cash_closings row
    const openDateObj = new Date(Date.now() - 4 * 86400_000);
    const openIstDate = new Date(openDateObj.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const openSaleTs = new Date(`${openIstDate}T11:00:00+05:30`);

    // 1. Customer buys ₹500 on credit
    const fullCreditSale = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        items: [{ productId: guardProdId, quantity: 1 }],
        paymentMethod: 'credit',
        customerId: guardCustId,
      },
    });
    assert.equal(fullCreditSale.status, 201);
    const fullCreditSaleId = fullCreditSale.json.sale.id as number;
    await db.update(sales).set({ saleDate: openSaleTs }).where(eq(sales.id, fullCreditSaleId));

    // 2. Customer subsequently pays ₹500 in full
    const fullPayRes = await api(`/api/customers/${guardCustId}/transactions`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        transactionType: 'payment_full',
        amount: 500,
        paymentMode: 'cash',
        description: 'Settled full ₹500 udhaar',
      },
    });
    assert.equal(fullPayRes.status, 201);
    assert.equal(fullPayRes.json.customer.outstandingBalance, 0);

    // 3. Admin attempts to cancel the paid credit sale -> MUST reject (400), balance MUST NOT become negative, payment MUST be preserved
    const cancelFullPaid = await api(`/api/sales/${fullCreditSaleId}/cancel`, {
      method: 'POST',
      token: 'token-admin',
      body: { reason: 'Attempt void after full udhaar settlement' },
    });
    assert.equal(cancelFullPaid.status, 400);

    const custAfterFullAttempt = await api(`/api/customers/${guardCustId}`, { token: 'token-admin' });
    assert.equal(custAfterFullAttempt.json.customer.outstandingBalance, 0);
    assert.equal(custAfterFullAttempt.json.customer.totalCredit, 500);
    assert.equal(custAfterFullAttempt.json.customer.totalPaid, 500);

    const paymentTxsAfterFull = await db
      .select()
      .from(creditTransactions)
      .where(
        and(
          eq(creditTransactions.customerId, guardCustId),
          eq(creditTransactions.transactionType, 'payment_full')
        )
      );
    assert.equal(paymentTxsAfterFull.length, 1);
    assert.equal(Number(paymentTxsAfterFull[0].amount), 500);

    const prodAfterFullAttempt = await api(`/api/products/${guardProdId}`, { token: 'token-admin' });
    assert.equal(prodAfterFullAttempt.json.product.stockQuantity, 9);

    // 4. Partial payment scenario: another ₹500 credit sale, ₹200 paid -> ₹300 due -> cancel MUST also reject (400)
    const partialCreditSale = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        items: [{ productId: guardProdId, quantity: 1 }],
        paymentMethod: 'credit',
        customerId: guardCustId,
      },
    });
    assert.equal(partialCreditSale.status, 201);
    const partialCreditSaleId = partialCreditSale.json.sale.id as number;
    await db.update(sales).set({ saleDate: openSaleTs }).where(eq(sales.id, partialCreditSaleId));

    const partialPayRes = await api(`/api/customers/${guardCustId}/transactions`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        transactionType: 'payment_partial',
        amount: 200,
        paymentMode: 'upi',
        description: 'Partial payment ₹200',
      },
    });
    assert.equal(partialPayRes.status, 201);
    assert.equal(partialPayRes.json.customer.outstandingBalance, 300);

    const cancelPartialPaid = await api(`/api/sales/${partialCreditSaleId}/cancel`, {
      method: 'POST',
      token: 'token-admin',
      body: { reason: 'Attempt void after partial payment' },
    });
    assert.equal(cancelPartialPaid.status, 400);

    const custAfterPartial = await api(`/api/customers/${guardCustId}`, { token: 'token-admin' });
    assert.equal(custAfterPartial.json.customer.outstandingBalance, 300);
    assert.equal(custAfterPartial.json.customer.totalPaid, 700);

    // 5. Closed cash closing guard: cash sale on closed date cannot be voided and closed cash closing record remains untouched
    const closedDateObj = new Date(Date.now() - 2 * 86400_000);
    const closedIstDate = new Date(closedDateObj.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const closedSaleTs = new Date(`${closedIstDate}T14:00:00+05:30`);

    const cashSaleRes = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        items: [{ productId: guardProdId, quantity: 1 }],
        paymentMethod: 'cash',
      },
    });
    assert.equal(cashSaleRes.status, 201);
    const closedSaleId = cashSaleRes.json.sale.id as number;
    await db.update(sales).set({ saleDate: closedSaleTs }).where(eq(sales.id, closedSaleId));
    await db.update(salePayments).set({ paymentDate: closedSaleTs }).where(eq(salePayments.saleId, closedSaleId));

    const closeRes = await api('/api/reports/cash-closing', {
      method: 'POST',
      token: 'token-admin',
      body: {
        closingDate: closedIstDate,
        countedCash: 500,
        notes: 'Closed historical register',
      },
    });
    assert.equal(closeRes.status, 201);

    const [closingBefore] = await db
      .select()
      .from(dailyCashClosings)
      .where(eq(dailyCashClosings.closingDate, closedIstDate));
    assert.ok(closingBefore);
    assert.equal(Number(closingBefore.cashSales), 500);

    const cancelClosedSale = await api(`/api/sales/${closedSaleId}/cancel`, {
      method: 'POST',
      token: 'token-admin',
      body: { reason: 'Try voiding closed date bill' },
    });
    assert.equal(cancelClosedSale.status, 409);

    const [closingAfter] = await db
      .select()
      .from(dailyCashClosings)
      .where(eq(dailyCashClosings.closingDate, closedIstDate));
    assert.equal(Number(closingAfter.cashSales), Number(closingBefore.cashSales));
    assert.equal(Number(closingAfter.expectedCash), Number(closingBefore.expectedCash));
    assert.equal(Number(closingAfter.variance), Number(closingBefore.variance));

    const saleAfterClosedAttempt = await api(`/api/sales/${closedSaleId}`, { token: 'token-admin' });
    assert.equal(saleAfterClosedAttempt.json.sale.status, 'completed');
  });

  test('12. Draft Purchases Exclusion from Financial Reports, Suppliers, Cash Closing & Dashboard Until Confirmed', async () => {
    const todayIst = todayIsoDate();

    const supRes = await api('/api/suppliers', {
      method: 'POST',
      token: 'token-admin',
      body: { name: 'Draft Isolation Supplier', phone: '9822233344' },
    });
    assert.equal(supRes.status, 201);
    const draftSupplierId = supRes.json.supplier.id as number;

    const prodRes = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Draft Isolation Atta 10kg',
        skuBarcode: '8909999000222',
        purchasePrice: 300,
        sellingPrice: 360,
        stockQuantity: 10,
        unit: 'bag',
        supplierId: draftSupplierId,
      },
    });
    assert.equal(prodRes.status, 201);
    const draftProdId = prodRes.json.product.id as number;

    const baselineOverview = await api(`/api/reports/overview?from=${todayIst}&to=${todayIst}`, {
      token: 'token-admin',
    });
    assert.equal(baselineOverview.status, 200);
    const baseInvPurchases = baselineOverview.json.financial.inventoryPurchasesTotal as number;
    const baseOutstandingPayable = baselineOverview.json.financial.outstandingSupplierPayments as number;
    const baseSupplierPaid = baselineOverview.json.financial.supplierPaymentsMade as number;
    const baseCashSupplierPaid = baselineOverview.json.financial.cashSupplierPayments as number;

    const baselineClosing = await api(`/api/reports/cash-closing?date=${todayIst}`, {
      token: 'token-admin',
    });
    assert.equal(baselineClosing.status, 200);

    // 1. Create ₹1,500 draft purchase (even attempting paymentStatus: 'paid', amountPaid: 1500 in payload)
    const draftRes = await api('/api/purchases', {
      method: 'POST',
      token: 'token-admin',
      body: {
        supplierId: draftSupplierId,
        items: [{ productId: draftProdId, quantity: 5, purchasePrice: 300 }],
        status: 'draft',
        paymentStatus: 'paid',
        amountPaid: 1500,
        paymentMethod: 'cash',
      },
    });
    assert.equal(draftRes.status, 201);
    const draftId = draftRes.json.purchase.id as number;
    assert.equal(draftRes.json.purchase.status, 'draft');
    assert.equal(Number(draftRes.json.purchase.amountPaid), 0);
    assert.equal(draftRes.json.purchase.paymentStatus, 'unpaid');

    // 2. Draft MUST NOT affect stock, supplier_payments, suppliers summary, reports, cash closing, or dashboard
    const prodWhileDraft = await api(`/api/products/${draftProdId}`, { token: 'token-admin' });
    assert.equal(prodWhileDraft.json.product.stockQuantity, 10);

    const spForDraft = await db
      .select()
      .from(supplierPayments)
      .where(eq(supplierPayments.purchaseId, draftId));
    assert.equal(spForDraft.length, 0);

    const suppliersWhileDraft = await api('/api/suppliers', { token: 'token-admin' });
    const supEntryDraft = (suppliersWhileDraft.json.suppliers as Array<Record<string, any>>).find(
      (s) => s.id === draftSupplierId
    );
    assert.ok(supEntryDraft);
    assert.equal(supEntryDraft.purchaseCount, 0);
    assert.equal(supEntryDraft.totalPurchased, 0);
    assert.equal(supEntryDraft.totalPaid, 0);
    assert.equal(supEntryDraft.outstandingPayable, 0);

    const purchasesWhileDraft = await api('/api/purchases', { token: 'token-admin' });
    const listedDraft = (purchasesWhileDraft.json.purchases as Array<Record<string, any>>).find(
      (p) => p.id === draftId
    );
    assert.ok(listedDraft);
    assert.equal(listedDraft.status, 'draft');
    assert.equal(listedDraft.amountPaid, 0);
    assert.equal(listedDraft.balanceDue, 0);
    assert.equal(listedDraft.paymentStatus, 'unpaid');

    const overviewWhileDraft = await api(`/api/reports/overview?from=${todayIst}&to=${todayIst}`, {
      token: 'token-admin',
    });
    assert.equal(overviewWhileDraft.json.financial.inventoryPurchasesTotal, baseInvPurchases);
    assert.equal(overviewWhileDraft.json.financial.outstandingSupplierPayments, baseOutstandingPayable);
    assert.equal(overviewWhileDraft.json.financial.supplierPaymentsMade, baseSupplierPaid);
    assert.equal(overviewWhileDraft.json.financial.cashSupplierPayments, baseCashSupplierPaid);
    assert.equal(
      (overviewWhileDraft.json.supplierPurchasesReport as Array<Record<string, any>>).some(
        (p) => p.id === draftId
      ),
      false
    );

    const closingWhileDraft = await api(`/api/reports/cash-closing?date=${todayIst}`, {
      token: 'token-admin',
    });
    assert.equal(
      closingWhileDraft.json.summary.cashSupplierPayments,
      baselineClosing.json.summary.cashSupplierPayments
    );
    assert.equal(
      closingWhileDraft.json.summary.expectedCash,
      baselineClosing.json.summary.expectedCash
    );

    const dashWhileDraft = await api('/api/dashboard', { token: 'token-admin' });
    assert.equal(
      (dashWhileDraft.json.recentTransactions as Array<Record<string, any>>).some(
        (t) => t.id === `pur-${draftId}`
      ),
      false
    );

    // 3. Paying a draft purchase MUST be rejected (400)
    const payDraftRes = await api(`/api/purchases/${draftId}/pay`, {
      method: 'POST',
      token: 'token-admin',
      body: { amount: 500, paymentMethod: 'cash' },
    });
    assert.equal(payDraftRes.status, 400);

    // 4. Confirming draft increases stock ONCE, updates reports/suppliers, and duplicate confirm is rejected (400)
    const confirmRes = await api(`/api/purchases/${draftId}/confirm`, {
      method: 'POST',
      token: 'token-admin',
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.json.purchase.status, 'confirmed');

    const dupConfirmRes = await api(`/api/purchases/${draftId}/confirm`, {
      method: 'POST',
      token: 'token-admin',
    });
    assert.equal(dupConfirmRes.status, 400);

    const prodAfterConfirm = await api(`/api/products/${draftProdId}`, { token: 'token-admin' });
    assert.equal(prodAfterConfirm.json.product.stockQuantity, 15);

    const purchaseMovements = await db
      .select()
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.referenceType, 'purchase'),
          eq(stockMovements.referenceId, draftId)
        )
      );
    assert.equal(purchaseMovements.length, 1);

    const suppliersAfterConfirm = await api('/api/suppliers', { token: 'token-admin' });
    const supEntryConfirmed = (suppliersAfterConfirm.json.suppliers as Array<Record<string, any>>).find(
      (s) => s.id === draftSupplierId
    );
    assert.ok(supEntryConfirmed);
    assert.equal(supEntryConfirmed.purchaseCount, 1);
    assert.equal(supEntryConfirmed.totalPurchased, 1500);
    assert.equal(supEntryConfirmed.outstandingPayable, 1500);

    const overviewAfterConfirm = await api(`/api/reports/overview?from=${todayIst}&to=${todayIst}`, {
      token: 'token-admin',
    });
    assert.equal(overviewAfterConfirm.json.financial.inventoryPurchasesTotal, baseInvPurchases + 1500);
    assert.equal(
      overviewAfterConfirm.json.financial.outstandingSupplierPayments,
      baseOutstandingPayable + 1500
    );

    // 5. Payment works cleanly after confirmation
    const payAfterConfirm = await api(`/api/purchases/${draftId}/pay`, {
      method: 'POST',
      token: 'token-admin',
      body: { amount: 600, paymentMethod: 'upi', reference: 'DRAFT-CONF-600' },
    });
    assert.equal(payAfterConfirm.status, 200);
    assert.equal(payAfterConfirm.json.purchase.paymentStatus, 'partial');
    assert.equal(Number(payAfterConfirm.json.purchase.amountPaid), 600);
  });

  test('13. POS Duplicate Billing Protection (Idempotency Key Replay, Payload Conflict 409, Concurrency & DB Index)', async () => {
    // Dedicated product (stock 10, MRP 50) & customer (opening balance 100)
    const prodRes = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Idempotency Ghee 500ml',
        skuBarcode: '8907777000101',
        purchasePrice: 40,
        sellingPrice: 50,
        stockQuantity: 10,
        unit: 'pack',
        supplierId,
      },
    });
    assert.equal(prodRes.status, 201);
    const gheeId = prodRes.json.product.id as number;

    const custRes = await api('/api/customers', {
      method: 'POST',
      token: 'token-admin',
      body: {
        fullName: 'Idempotency Customer',
        mobile: '9833344455',
        openingBalance: 100,
      },
    });
    assert.equal(custRes.status, 201);
    const idemCustId = custRes.json.customer.id as number;

    const keyA = `pos-idem-${crypto.randomUUID()}`;
    const checkoutPayloadA = {
      items: [{ productId: gheeId, quantity: 10 }],
      discountAmount: 0,
      paymentMethod: 'split',
      payments: [
        { paymentMethod: 'cash', amount: 300 },
        { paymentMethod: 'credit', amount: 200 },
      ],
      customerId: idemCustId,
      notes: 'Counter 1 retry test',
      idempotencyKey: keyA,
    };

    // 1. Initial checkout succeeds (201) and depletes stock to 0
    const firstSale = await api('/api/sales', {
      method: 'POST',
      token: 'token-staff-bill',
      body: checkoutPayloadA,
    });
    assert.equal(firstSale.status, 201);
    const firstSaleId = firstSale.json.sale.id as number;
    const firstInvoice = firstSale.json.sale.invoiceNumber as string;
    assert.equal(firstSale.json.sale.idempotencyKey, keyA);

    const prodAfterFirst = await api(`/api/products/${gheeId}`, { token: 'token-admin' });
    assert.equal(prodAfterFirst.json.product.stockQuantity, 0);

    const custAfterFirst = await api(`/api/customers/${idemCustId}`, { token: 'token-admin' });
    assert.equal(custAfterFirst.json.customer.outstandingBalance, 300);

    // 2. Retrying exact same payload & idempotencyKey (even with 0 stock remaining!) returns 200 with SAME invoice/ID & zero duplicates
    const retrySale = await api('/api/sales', {
      method: 'POST',
      token: 'token-staff-bill',
      body: checkoutPayloadA,
    });
    assert.equal(retrySale.status, 200);
    assert.equal(retrySale.json.sale.id, firstSaleId);
    assert.equal(retrySale.json.sale.invoiceNumber, firstInvoice);

    const salesWithKeyA = await db.select().from(sales).where(eq(sales.idempotencyKey, keyA));
    assert.equal(salesWithKeyA.length, 1);

    const prodAfterRetry = await api(`/api/products/${gheeId}`, { token: 'token-admin' });
    assert.equal(prodAfterRetry.json.product.stockQuantity, 0);

    const custAfterRetry = await api(`/api/customers/${idemCustId}`, { token: 'token-admin' });
    assert.equal(custAfterRetry.json.customer.outstandingBalance, 300);

    const movementsForSale = await db
      .select()
      .from(stockMovements)
      .where(and(eq(stockMovements.referenceType, 'sale'), eq(stockMovements.referenceId, firstSaleId)));
    assert.equal(movementsForSale.length, 1);

    // 3. Reusing same keyA with DIFFERENT cart/payment/discount/notes/customer MUST fail with 409
    const conflictVariants = [
      { ...checkoutPayloadA, items: [{ productId: gheeId, quantity: 9 }] },
      { ...checkoutPayloadA, notes: 'Changed note' },
      { ...checkoutPayloadA, customerId: null, paymentMethod: 'cash', payments: [{ paymentMethod: 'cash', amount: 500 }] },
      {
        ...checkoutPayloadA,
        payments: [
          { paymentMethod: 'cash', amount: 250 },
          { paymentMethod: 'credit', amount: 250 },
        ],
      },
    ];
    for (const variant of conflictVariants) {
      const conflictRes = await api('/api/sales', {
        method: 'POST',
        token: 'token-staff-bill',
        body: variant,
      });
      assert.equal(conflictRes.status, 409);
    }

    // 4. Concurrent duplicate requests sharing keyB create only ONE sale & deduct stock ONCE
    const prod2Res = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Concurrency Sugar 1kg',
        skuBarcode: '8907777000102',
        purchasePrice: 38,
        sellingPrice: 45,
        stockQuantity: 5,
        unit: 'kg',
        supplierId,
      },
    });
    assert.equal(prod2Res.status, 201);
    const sugarId = prod2Res.json.product.id as number;

    const keyB = `pos-conc-${crypto.randomUUID()}`;
    const concPayload = {
      items: [{ productId: sugarId, quantity: 2 }],
      paymentMethod: 'cash',
      idempotencyKey: keyB,
    };

    const concResponses = await Promise.all([
      api('/api/sales', { method: 'POST', token: 'token-staff-bill', body: concPayload }),
      api('/api/sales', { method: 'POST', token: 'token-staff-bill', body: concPayload }),
      api('/api/sales', { method: 'POST', token: 'token-staff-bill', body: concPayload }),
    ]);

    const concStatuses = concResponses.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(concStatuses, [200, 200, 201]);

    const uniqueSaleIds = new Set(concResponses.map((r) => r.json.sale.id));
    assert.equal(uniqueSaleIds.size, 1);

    const sugarAfterConc = await api(`/api/products/${sugarId}`, { token: 'token-admin' });
    assert.equal(sugarAfterConc.json.product.stockQuantity, 3);

    // 5. Direct DB-level unique index check: duplicate non-empty idempotency_key raises PG 23505, while NULL/empty allows multiple
    let dbDupCode: string | undefined;
    try {
      await pool.query(
        `INSERT INTO sales (invoice_number, idempotency_key, subtotal, total_amount, payment_method)
         VALUES ($1, $2, '10.00', '10.00', 'cash')`,
        [`INV-DB-DUP-${Date.now()}`, keyB]
      );
    } catch (err) {
      dbDupCode = getPgErrorInfo(err).code;
    }
    assert.equal(dbDupCode, '23505');

    // Empty / null idempotency keys remain unrestricted
    await pool.query(
      `INSERT INTO sales (invoice_number, idempotency_key, subtotal, total_amount, payment_method)
       VALUES ($1, NULL, '10.00', '10.00', 'cash'), ($2, '', '10.00', '10.00', 'cash'), ($3, '', '10.00', '10.00', 'cash')`,
      [`INV-NULL-1-${Date.now()}`, `INV-EMPTY-1-${Date.now()}`, `INV-EMPTY-2-${Date.now()}`]
    );

    // 6. Fresh checkout with a NEW UUID creates a distinct sale
    const keyC = `pos-fresh-${crypto.randomUUID()}`;
    const freshSale = await api('/api/sales', {
      method: 'POST',
      token: 'token-staff-bill',
      body: {
        items: [{ productId: sugarId, quantity: 1 }],
        paymentMethod: 'cash',
        idempotencyKey: keyC,
      },
    });
    assert.equal(freshSale.status, 201);
    assert.notEqual(freshSale.json.sale.id, Array.from(uniqueSaleIds)[0]);

    const sugarAfterFresh = await api(`/api/products/${sugarId}`, { token: 'token-admin' });
    assert.equal(sugarAfterFresh.json.product.stockQuantity, 2);
  });

  test('14. DB-Level Active Barcode Uniqueness, Normalization, Archived Reuse & Concurrency', async () => {
    // 1. Create active product A with leading/trailing whitespace & mixed case barcode
    const createA = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Barcode Guard Tea A',
        skuBarcode: '  890Batch2-XYZ  ',
        purchasePrice: 80,
        sellingPrice: 100,
        stockQuantity: 10,
      },
    });
    assert.equal(createA.status, 201);
    assert.equal(createA.json.product.skuBarcode, '890Batch2-XYZ');
    const prodAId = createA.json.product.id as number;

    // 2. Duplicate barcode differing only by case & whitespace is rejected (400)
    const dupCaseWs = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Barcode Guard Tea Dup',
        skuBarcode: ' 890batch2-xyz ',
        purchasePrice: 80,
        sellingPrice: 100,
      },
    });
    assert.equal(dupCaseWs.status, 400);

    // 3. Updating another active product B to reuse active barcode is rejected (400)
    const createB = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Barcode Guard Tea B',
        skuBarcode: '890Batch2-OTHER',
        purchasePrice: 70,
        sellingPrice: 90,
      },
    });
    assert.equal(createB.status, 201);
    const prodBId = createB.json.product.id as number;

    const updateBConflict = await api(`/api/products/${prodBId}`, {
      method: 'PUT',
      token: 'token-admin',
      body: {
        name: 'Barcode Guard Tea B',
        skuBarcode: '890batch2-xyz',
        purchasePrice: 70,
        sellingPrice: 90,
      },
    });
    assert.equal(updateBConflict.status, 400);

    // 4. Deactivate product A -> active barcode slot is released
    const deactA = await api(`/api/products/${prodAId}`, {
      method: 'DELETE',
      token: 'token-admin',
    });
    assert.equal(deactA.status, 200);
    assert.equal(deactA.json.product.isActive, false);

    // 5. Reusing normalized barcode on a new active product C succeeds (201)
    const createC = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Barcode Guard Tea C (Reused)',
        skuBarcode: '890batch2-xyz',
        purchasePrice: 85,
        sellingPrice: 105,
      },
    });
    assert.equal(createC.status, 201);

    // 6. Re-activating product A while C is active with the same barcode fails cleanly (400)
    const reactivateA = await api(`/api/products/${prodAId}`, {
      method: 'PUT',
      token: 'token-admin',
      body: {
        name: 'Barcode Guard Tea A',
        skuBarcode: '890Batch2-XYZ',
        purchasePrice: 80,
        sellingPrice: 100,
        isActive: true,
      },
    });
    assert.equal(reactivateA.status, 400);

    // 7. Concurrent creation of the same normalized barcode creates at most 1 active product
    const concBarcode = `890CONC-${Date.now()}`;
    const [cRes1, cRes2] = await Promise.all([
      api('/api/products', {
        method: 'POST',
        token: 'token-admin',
        body: {
          name: 'Concurrent Barcode 1',
          skuBarcode: ` ${concBarcode.toLowerCase()} `,
          purchasePrice: 10,
          sellingPrice: 15,
        },
      }),
      api('/api/products', {
        method: 'POST',
        token: 'token-admin',
        body: {
          name: 'Concurrent Barcode 2',
          skuBarcode: concBarcode.toUpperCase(),
          purchasePrice: 10,
          sellingPrice: 15,
        },
      }),
    ]);

    const barcodeStatuses = [cRes1.status, cRes2.status].sort((a, b) => a - b);
    assert.equal(barcodeStatuses[0], 201);
    assert.ok(barcodeStatuses[1] === 400 || barcodeStatuses[1] === 409);

    // 8. Direct DB partial unique index enforcement (PG 23505 on active duplicate; allows inactive & blank barcodes)
    let pgBarcodeDupCode: string | undefined;
    try {
      await pool.query(
        `INSERT INTO products (name, sku_barcode, purchase_price, selling_price, is_active)
         VALUES ('Direct SQL Active Dup', $1, '10.00', '15.00', true)`,
        [`  ${concBarcode.toLowerCase()}  `]
      );
    } catch (err) {
      pgBarcodeDupCode = getPgErrorInfo(err).code;
    }
    assert.equal(pgBarcodeDupCode, '23505');

    await pool.query(
      `INSERT INTO products (name, sku_barcode, purchase_price, selling_price, is_active)
       VALUES ('Direct SQL Inactive Allowed', $1, '10.00', '15.00', false),
              ('No Barcode 1', '', '10.00', '15.00', true),
              ('No Barcode 2', '   ', '10.00', '15.00', true)`,
      [concBarcode]
    );
  });

  test('15. Inventory Strict Numeric Validation, Selling Price Guard, Active Supplier Checks & Price Override Preservation', async () => {
    // 1. Reject invalid numeric inputs instead of silently coercing to 0
    const badNumericPayloads = [
      { name: 'Bad Purchase', purchasePrice: 'abc', sellingPrice: 20 },
      { name: 'Bad Selling Str', purchasePrice: 10, sellingPrice: 'xyz' },
      { name: 'Bad Selling NaN', purchasePrice: 10, sellingPrice: 'NaN' },
      { name: 'Bad Selling Bool', purchasePrice: 10, sellingPrice: true },
      { name: 'Bad Selling Obj', purchasePrice: 10, sellingPrice: { v: 20 } },
      { name: 'Empty Selling', purchasePrice: 10, sellingPrice: '' },
      { name: 'Zero Selling Default', purchasePrice: 10, sellingPrice: 0 },
      { name: 'Neg Selling', purchasePrice: 10, sellingPrice: -5 },
      { name: 'Neg Purchase', purchasePrice: -1, sellingPrice: 10 },
      { name: 'Bad Stock Qty', purchasePrice: 10, sellingPrice: 20, stockQuantity: 'ten' },
      { name: 'Neg Threshold', purchasePrice: 10, sellingPrice: 20, minStockThreshold: -1 },
      { name: 'Zero Reorder', purchasePrice: 10, sellingPrice: 20, recommendedReorderQty: 0 },
    ];
    for (const payload of badNumericPayloads) {
      const res = await api('/api/products', {
        method: 'POST',
        token: 'token-admin',
        body: payload,
      });
      assert.equal(
        res.status,
        400,
        `Expected 400 for payload ${JSON.stringify(payload)}, got ${res.status}`
      );
    }

    // Staff cannot bypass sellingPrice > 0 using allowZeroSellingPrice
    const staffZeroPrice = await api('/api/products', {
      method: 'POST',
      token: 'token-staff-full',
      body: {
        name: 'Staff Zero Override Attempt',
        purchasePrice: 0,
        sellingPrice: 0,
        allowZeroSellingPrice: true,
      },
    });
    assert.equal(staffZeroPrice.status, 400);

    // Admin CAN explicitly allow zero sellingPrice when allowZeroSellingPrice: true
    const adminZeroPrice = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Admin Promo Free Sample',
        purchasePrice: 0,
        sellingPrice: 0,
        allowZeroSellingPrice: true,
      },
    });
    assert.equal(adminZeroPrice.status, 201);

    // 2. Supplier validation: nonexistent (404), malformed (400), inactive (400) on create & update
    const missingSup = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Missing Supplier Item',
        purchasePrice: 10,
        sellingPrice: 15,
        supplierId: 999999,
      },
    });
    assert.equal(missingSup.status, 404);

    const malformedSup = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Malformed Supplier Item',
        purchasePrice: 10,
        sellingPrice: 15,
        supplierId: 'not-an-id',
      },
    });
    assert.equal(malformedSup.status, 400);

    const supCreate = await api('/api/suppliers', {
      method: 'POST',
      token: 'token-admin',
      body: { name: 'Temporary Deactivated Supplier', phone: '9844455566' },
    });
    assert.equal(supCreate.status, 201);
    const inactiveSupId = supCreate.json.supplier.id as number;

    const supDeact = await api(`/api/suppliers/${inactiveSupId}`, {
      method: 'DELETE',
      token: 'token-admin',
    });
    assert.equal(supDeact.status, 200);

    const inactiveSupCreate = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Inactive Supplier Item',
        purchasePrice: 10,
        sellingPrice: 15,
        supplierId: inactiveSupId,
      },
    });
    assert.equal(inactiveSupCreate.status, 400);

    // Valid product creation, update rejection on bad fields & inactive supplier, and adjust-stock validation
    const validProd = await api('/api/products', {
      method: 'POST',
      token: 'token-admin',
      body: {
        name: 'Validation Milk 1L',
        skuBarcode: `890VALID-${Date.now()}`,
        purchasePrice: 52,
        sellingPrice: 60,
        stockQuantity: 10,
        supplierId,
      },
    });
    assert.equal(validProd.status, 201);
    const validProdId = validProd.json.product.id as number;

    const badUpdatePrice = await api(`/api/products/${validProdId}`, {
      method: 'PUT',
      token: 'token-admin',
      body: {
        name: 'Validation Milk 1L',
        purchasePrice: 52,
        sellingPrice: 0,
      },
    });
    assert.equal(badUpdatePrice.status, 400);

    const badUpdateInactiveSup = await api(`/api/products/${validProdId}`, {
      method: 'PUT',
      token: 'token-admin',
      body: {
        name: 'Validation Milk 1L',
        purchasePrice: 52,
        sellingPrice: 60,
        supplierId: inactiveSupId,
      },
    });
    assert.equal(badUpdateInactiveSup.status, 400);

    const badAdjustQty = await api(`/api/products/${validProdId}/adjust-stock`, {
      method: 'POST',
      token: 'token-admin',
      body: { type: 'in', quantity: 'abc' },
    });
    assert.equal(badAdjustQty.status, 400);

    const badReorderQty = await api('/api/reorder', {
      method: 'POST',
      token: 'token-admin',
      body: { productId: validProdId, orderQty: 'abc' },
    });
    assert.equal(badReorderQty.status, 400);

    // 3. Preserve existing POS price override permissions (403 for cashier, 201 + audit log for admin)
    const cashierOverrideDeny = await api('/api/sales', {
      method: 'POST',
      token: 'token-staff-bill',
      body: {
        items: [{ productId: validProdId, quantity: 1, unitPrice: 55, overrideReason: 'Cashier try' }],
        paymentMethod: 'cash',
      },
    });
    assert.equal(cashierOverrideDeny.status, 403);

    const adminOverrideOk = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        items: [{ productId: validProdId, quantity: 1, unitPrice: 55, overrideReason: 'Damaged seal' }],
        paymentMethod: 'cash',
        idempotencyKey: `pos-override-${crypto.randomUUID()}`,
      },
    });
    assert.equal(adminOverrideOk.status, 201);
    assert.equal(adminOverrideOk.json.sale.totalAmount, 55);

    const overrideAuditRows = await db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.action, 'SALE_PRICE_OVERRIDE'),
          eq(auditLogs.entityId, String(adminOverrideOk.json.sale.id))
        )
      );
    assert.equal(overrideAuditRows.length, 1);
  });

  test('16. Batch 3 Hardening: Safe Trust Proxy, CORS Origin Allowlist, HTTP Security Headers & Tiered Rate Limiting', async () => {
    // 1. Safe trust proxy parsing never returns permissive `true`, detects Cloud Run/AI Studio proxy in non-test mode
    const prevTrustProxy = process.env['TRUST_PROXY'];
    const prevNodeEnv = process.env['NODE_ENV'];
    const prevGoogleRuntime = process.env['GOOGLE_RUNTIME'];
    const prevKService = process.env['K_SERVICE'];
    const prevAppUrlForProxy = process.env['APP_URL'];
    try {
      delete process.env['TRUST_PROXY'];
      process.env['NODE_ENV'] = 'development';
      process.env['GOOGLE_RUNTIME'] = 'nodejs22';
      assert.equal(resolveTrustProxy(), 1);

      delete process.env['GOOGLE_RUNTIME'];
      delete process.env['K_SERVICE'];
      process.env['APP_URL'] = 'https://ais-dev-preview.run.app';
      assert.equal(resolveTrustProxy(), 1);

      process.env['APP_URL'] = 'http://localhost:3000';
      assert.equal(resolveTrustProxy(), 'loopback');

      process.env['TRUST_PROXY'] = 'true';
      process.env['NODE_ENV'] = 'production';
      assert.equal(resolveTrustProxy(), 1);
      process.env['NODE_ENV'] = 'test';
      assert.equal(resolveTrustProxy(), 'loopback');
      process.env['TRUST_PROXY'] = '2';
      assert.equal(resolveTrustProxy(), 2);
      process.env['TRUST_PROXY'] = 'false';
      assert.equal(resolveTrustProxy(), false);
    } finally {
      if (prevTrustProxy === undefined) delete process.env['TRUST_PROXY'];
      else process.env['TRUST_PROXY'] = prevTrustProxy;
      if (prevNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = prevNodeEnv;
      if (prevGoogleRuntime === undefined) delete process.env['GOOGLE_RUNTIME'];
      else process.env['GOOGLE_RUNTIME'] = prevGoogleRuntime;
      if (prevKService === undefined) delete process.env['K_SERVICE'];
      else process.env['K_SERVICE'] = prevKService;
      if (prevAppUrlForProxy === undefined) delete process.env['APP_URL'];
      else process.env['APP_URL'] = prevAppUrlForProxy;
    }

    // 2. Security headers & CORS behavior on an isolated hardened app
    const prevAppUrl = process.env['APP_URL'];
    process.env['APP_URL'] = 'https://coco-smart-store.example.com/app';
    let isolatedServer: Server | null = null;
    try {
      const isolatedApp = createApiApp({
        generalRateLimitMax: 15,
        expensiveRateLimitMax: 2,
      });
      const isolatedUrl = await new Promise<string>((resolve) => {
        isolatedServer = isolatedApp.listen(0, '127.0.0.1', () => {
          const addr = isolatedServer!.address();
          assert.ok(addr && typeof addr === 'object');
          resolve(`http://127.0.0.1:${addr.port}`);
        });
      });

      // Public /api/health succeeds and exposes Helmet security headers
      const healthRes = await fetch(`${isolatedUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), {
        status: 'ok',
        service: 'Coco Smart Store',
      });
      assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(healthRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.equal(
        healthRes.headers.get('cross-origin-opener-policy'),
        'same-origin-allow-popups'
      );
      const cspHeader = healthRes.headers.get('content-security-policy') ?? '';
      assert.ok(cspHeader.includes("frame-ancestors 'self' https://aistudio.google.com"));

      // Allowed origins (localhost dev & configured APP_URL) receive Access-Control-Allow-Origin
      for (const allowedOrigin of [
        'http://localhost:3000',
        'https://coco-smart-store.example.com',
      ]) {
        const okCors = await fetch(`${isolatedUrl}/api/health`, {
          headers: { Origin: allowedOrigin },
        });
        assert.equal(okCors.status, 200);
        assert.equal(okCors.headers.get('access-control-allow-origin'), allowedOrigin);
      }

      // Unexpected origins are rejected cleanly with 403 and no Allow-Origin header
      const badCors = await fetch(`${isolatedUrl}/api/health`, {
        headers: { Origin: 'https://evil-attacker.example.net' },
      });
      assert.equal(badCors.status, 403);
      assert.equal(badCors.headers.get('access-control-allow-origin'), null);
      const badCorsJson = (await badCors.json()) as Record<string, unknown>;
      assert.equal(badCorsJson.code, 'CORS_FORBIDDEN');

      // POST /api/bootstrap-admin strict rate limit: 5 allowed, 6th returns 429
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${isolatedUrl}/api/bootstrap-admin`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer token-admin',
          },
          body: JSON.stringify({ shopName: 'Rate Limit Check' }),
        });
        assert.notEqual(res.status, 429);
      }
      const sixthBootstrap = await fetch(`${isolatedUrl}/api/bootstrap-admin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token-admin',
        },
        body: JSON.stringify({ shopName: 'Rate Limit Check' }),
      });
      assert.equal(sixthBootstrap.status, 429);
      const sixthJson = (await sixthBootstrap.json()) as Record<string, unknown>;
      assert.equal(sixthJson.code, 'RATE_LIMITED');

      // Stricter rate limit on expensive report/backup routes (2 max -> 3rd returns 429)
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`${isolatedUrl}/api/reports/overview`, {
          headers: { Authorization: 'Bearer token-admin' },
        });
        assert.equal(r.status, 200);
      }
      const thirdReport = await fetch(`${isolatedUrl}/api/reports/overview`, {
        headers: { Authorization: 'Bearer token-admin' },
      });
      assert.equal(thirdReport.status, 429);

      // General API rate limit eventually triggers 429, while /api/health remains exempt
      let hitGeneral429 = false;
      for (let i = 0; i < 16; i++) {
        const r = await fetch(`${isolatedUrl}/api/me`, {
          headers: { Authorization: 'Bearer token-admin' },
        });
        if (r.status === 429) {
          hitGeneral429 = true;
          break;
        }
      }
      assert.equal(hitGeneral429, true);

      const healthAfterLimit = await fetch(`${isolatedUrl}/api/health`);
      assert.equal(healthAfterLimit.status, 200);
    } finally {
      if (isolatedServer) {
        await new Promise<void>((resolve) => isolatedServer!.close(() => resolve()));
      }
      if (prevAppUrl === undefined) delete process.env['APP_URL'];
      else process.env['APP_URL'] = prevAppUrl;
    }

    // 3. Forwarded & X-Forwarded-For handling: zero ValidationError logs with trustProxy=1 or false,
    //    proper per-client IP bucketing with trustProxy=1, and anti-spoofing when trustProxy=false
    const originalConsoleError = console.error;
    const rateLimitErrors: string[] = [];
    console.error = (...args: unknown[]) => {
      const text = args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' ');
      if (text.includes('ERR_ERL_') || text.includes('ValidationError')) {
        rateLimitErrors.push(text);
      }
      originalConsoleError.apply(console, args);
    };

    let proxyServer: Server | null = null;
    let directServer: Server | null = null;
    try {
      const proxyApp = createApiApp({ trustProxy: 1, generalRateLimitMax: 2 });
      const proxyUrl = await new Promise<string>((resolve) => {
        proxyServer = proxyApp.listen(0, '127.0.0.1', () => {
          const addr = proxyServer!.address();
          assert.ok(addr && typeof addr === 'object');
          resolve(`http://127.0.0.1:${addr.port}`);
        });
      });

      const p1 = await fetch(`${proxyUrl}/api/me`, {
        headers: {
          'X-Forwarded-For': '203.0.113.10',
          Forwarded: 'for=203.0.113.10;proto=https',
        },
      });
      const p2 = await fetch(`${proxyUrl}/api/me`, {
        headers: { Forwarded: 'for=203.0.113.10;proto=https' },
      });
      const p3 = await fetch(`${proxyUrl}/api/me`, {
        headers: { Forwarded: 'for=203.0.113.10;proto=https' },
      });
      const pOther = await fetch(`${proxyUrl}/api/me`, {
        headers: { Forwarded: 'for=198.51.100.77;proto=https' },
      });
      assert.equal(p1.status, 401);
      assert.equal(p2.status, 401);
      assert.equal(p3.status, 429);
      assert.equal(pOther.status, 401);

      const directApp = createApiApp({ trustProxy: false, generalRateLimitMax: 2 });
      const directUrl = await new Promise<string>((resolve) => {
        directServer = directApp.listen(0, '127.0.0.1', () => {
          const addr = directServer!.address();
          assert.ok(addr && typeof addr === 'object');
          resolve(`http://127.0.0.1:${addr.port}`);
        });
      });

      // Spoofing different X-Forwarded-For / Forwarded values cannot bypass rate limiting when trustProxy=false
      const d1 = await fetch(`${directUrl}/api/me`, {
        headers: { 'X-Forwarded-For': '203.0.113.1', Forwarded: 'for=203.0.113.1' },
      });
      const d2 = await fetch(`${directUrl}/api/me`, {
        headers: { 'X-Forwarded-For': '203.0.113.2', Forwarded: 'for=203.0.113.2' },
      });
      const d3 = await fetch(`${directUrl}/api/me`, {
        headers: { 'X-Forwarded-For': '203.0.113.3', Forwarded: 'for=203.0.113.3' },
      });
      assert.equal(d1.status, 401);
      assert.equal(d2.status, 401);
      assert.equal(d3.status, 429);
      assert.equal(rateLimitErrors.length, 0);
    } finally {
      console.error = originalConsoleError;
      if (proxyServer) {
        await new Promise<void>((resolve) => proxyServer!.close(() => resolve()));
      }
      if (directServer) {
        await new Promise<void>((resolve) => directServer!.close(() => resolve()));
      }
    }
  });

  test('17. Batch 3 Access & Integrity: /api/health/db Restricted for Staff & Concurrent Last-Admin Demotion Guard', async () => {
    // 1. Staff receives minimal DB health status without counts, latency, backup info, or error details
    const staffHealth = await api('/api/health/db', { token: 'token-staff-bill' });
    assert.equal(staffHealth.status, 200);
    assert.deepEqual(staffHealth.json, { status: 'healthy' });

    // Admin continues to receive full DB health telemetry
    const adminHealth = await api('/api/health/db', { token: 'token-admin' });
    assert.equal(adminHealth.status, 200);
    assert.equal(adminHealth.json.status, 'healthy');
    assert.equal(typeof adminHealth.json.latencyMs, 'number');
    assert.equal(typeof adminHealth.json.counts?.users, 'number');
    assert.equal(typeof adminHealth.json.counts?.products, 'number');
    assert.ok('latestBackup' in adminHealth.json);

    // 2. Last active admin protection & concurrent demotion prevention
    const meAdmin1 = await api('/api/me', { token: 'token-admin' });
    assert.equal(meAdmin1.status, 200);
    const admin1Id = meAdmin1.json.user.id as number;

    const inviteCoAdmin = await api('/api/users', {
      method: 'POST',
      token: 'token-admin',
      body: {
        email: 'coadmin@cocoshop.in',
        name: 'Co Admin',
        role: 'admin',
      },
    });
    assert.equal(inviteCoAdmin.status, 201);
    const admin2Id = inviteCoAdmin.json.user.id as number;

    const meAdmin2 = await api('/api/me', { token: 'token-co-admin' });
    assert.equal(meAdmin2.status, 200);
    assert.equal(meAdmin2.json.user.role, 'admin');

    // Concurrent HTTP race: Admin 1 tries to demote Admin 2 while Admin 2 tries to demote Admin 1
    const [demote2By1, demote1By2] = await Promise.all([
      api(`/api/users/${admin2Id}`, {
        method: 'PATCH',
        token: 'token-admin',
        body: { role: 'staff' },
      }),
      api(`/api/users/${admin1Id}`, {
        method: 'PATCH',
        token: 'token-co-admin',
        body: { role: 'staff' },
      }),
    ]);

    const raceStatuses = [demote2By1.status, demote1By2.status].sort((a, b) => a - b);
    // Exactly one succeeds (200); the second is rejected either at requireAdmin (403) or advisory lock (409)
    assert.equal(raceStatuses[0], 200);
    assert.ok(raceStatuses[1] === 409 || raceStatuses[1] === 403);

    // Verify at least one active Admin remains in the database
    let remainingActiveAdmins = await db
      .select()
      .from(users)
      .where(and(eq(users.role, 'admin'), eq(users.isActive, true)));
    assert.equal(remainingActiveAdmins.length, 1);

    // Also deterministically verify post-auth concurrent transaction guard (409 LAST_ADMIN_PROTECTED)
    const { updateUserAccessRecord } = await import('../src/server/routes/settings.ts');
    const { HttpError } = await import('../src/server/helpers.ts');
    // Re-promote co-admin temporarily so both are active admins again
    const activeAdminId = remainingActiveAdmins[0].id;
    const demotedAdminId = activeAdminId === admin1Id ? admin2Id : admin1Id;
    const activeToken = activeAdminId === admin1Id ? 'token-admin' : 'token-co-admin';
    const rePromote = await api(`/api/users/${demotedAdminId}`, {
      method: 'PATCH',
      token: activeToken,
      body: { role: 'admin', isActive: true },
    });
    assert.equal(rePromote.status, 200);

    const txResults = await Promise.allSettled([
      updateUserAccessRecord({
        actorId: admin1Id,
        actorEmail: 'owner@cocoshop.in',
        targetUserId: admin2Id,
        role: 'staff',
      }),
      updateUserAccessRecord({
        actorId: admin2Id,
        actorEmail: 'coadmin@cocoshop.in',
        targetUserId: admin1Id,
        role: 'staff',
      }),
    ]);

    const fulfilled = txResults.filter((r) => r.status === 'fulfilled');
    const rejectedTx = txResults.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejectedTx.length, 1);
    const errReason = (rejectedTx[0] as PromiseRejectedResult).reason;
    assert.ok(errReason instanceof HttpError);
    assert.equal(errReason.status, 409);
    assert.equal(errReason.code, 'LAST_ADMIN_PROTECTED');

    remainingActiveAdmins = await db
      .select()
      .from(users)
      .where(and(eq(users.role, 'admin'), eq(users.isActive, true)));
    assert.equal(remainingActiveAdmins.length, 1);

    // Ensure Admin 1 remains active admin for any later checks
    if (remainingActiveAdmins[0].id !== admin1Id) {
      await api(`/api/users/${admin1Id}`, {
        method: 'PATCH',
        token: 'token-co-admin',
        body: { role: 'admin', isActive: true },
      });
      await api(`/api/users/${admin2Id}`, {
        method: 'PATCH',
        token: 'token-admin',
        body: { role: 'staff' },
      });
    }
  });

  test('18. Batch 3 UI Guards: Dashboard Quick Actions, Route Permission Guard & Purchases API Error Handling', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { DashboardView } = await import('../src/pages/DashboardPage.tsx');
    const { RoutePermissionGuard } = await import('../src/components/RoutePermissionGuard.tsx');
    const { canAccessSection } = await import('../src/utils/rbac.ts');
    const {
      PurchasesTablePanel,
      fetchPurchasesWorkspaceData,
    } = await import('../src/pages/PurchasesPage.tsx');

    const cashierUser = {
      id: 2,
      uid: 'uid-cashier',
      email: 'cashier@cocoshop.in',
      name: 'Cashier',
      role: 'staff' as const,
      isActive: true,
      permissions: {
        canBill: true,
        canViewSales: false,
        canManageInventory: false,
        canViewCustomers: false,
        canManageCustomers: false,
        canViewPurchases: false,
        canManagePurchases: false,
        canViewExpenses: false,
        canManageExpenses: false,
        canViewReports: false,
        canOverridePrice: false,
        canEditTransactions: false,
      },
    };

    const viewOnlyUser = {
      ...cashierUser,
      id: 3,
      permissions: {
        ...cashierUser.permissions,
        canBill: false,
      },
    };

    const adminUser = {
      ...cashierUser,
      id: 1,
      uid: 'uid-admin',
      email: 'owner@cocoshop.in',
      name: 'Owner',
      role: 'admin' as const,
      permissions: {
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
      },
    };

    const sampleDashboardData = {
      kpis: {
        totalActiveProducts: 0,
        totalUnitsInStock: 0,
        totalInventoryValue: 0,
        totalInventoryRetailValue: 0,
        lowStockCount: 1,
        outOfStockCount: 1,
        expiringCount: 0,
        todaySalesTotal: 150,
        todaySalesCount: 1,
        todayCashSales: 150,
        todayUpiSales: 0,
        todayCreditSales: 0,
        todayRefundsTotal: 0,
        todayExpensesTotal: 0,
        todayProfitEstimate: 50,
        totalCustomerUdhaar: 120,
        paymentsReceivedToday: 150,
        pendingCustomersCount: 1,
      },
      lowStockProducts: [],
      outOfStockProducts: [],
      expiringProducts: [],
      reorderProducts: [
        {
          id: 10,
          name: 'Maggi 70g',
          unit: 'packet',
          stockQuantity: 2,
          minStockThreshold: 10,
          recommendedReorderQty: 25,
          supplierName: 'Shree Wholesale',
          status: 'Low Stock',
          inReorderList: false,
        },
      ],
      pendingCustomerPayments: [
        {
          id: 5,
          fullName: 'Ramesh Verma',
          mobile: '9876500000',
          outstandingBalance: 120,
          lastPaymentDate: null,
        },
      ],
      recentTransactions: [],
      weeklySalesChart: [],
      monthlySalesChart: [],
    };

    // 1. Billing-only staff Dashboard omits restricted navigation/action buttons
    const cashierHtml = renderToStaticMarkup(
      React.createElement(DashboardView, {
        data: sampleDashboardData,
        userRole: cashierUser.role,
        currentUser: cashierUser,
        onNavigate: () => {},
        onSeedSample: () => {},
        onQuickAddReorder: () => {},
      })
    );
    assert.ok(cashierHtml.includes('New Sale Bill'));
    assert.ok(cashierHtml.includes('Add Product'));
    assert.equal(cashierHtml.includes('Record Udhaar / Payment'), false);
    assert.equal(cashierHtml.includes('Open Reorder List'), false);
    assert.equal(cashierHtml.includes('Add to Reorder'), false);
    assert.equal(cashierHtml.includes('Send Reminders'), false);
    assert.equal(cashierHtml.includes('Open Ledger'), false);
    assert.equal(cashierHtml.includes('Load Sample Store Data'), false);
    assert.equal(cashierHtml.includes('Click to review reorder list'), false);

    // Staff with neither billing nor customer/inventory permissions hides New Sale Bill & Add Product too
    const restrictedHtml = renderToStaticMarkup(
      React.createElement(DashboardView, {
        data: sampleDashboardData,
        userRole: viewOnlyUser.role,
        currentUser: viewOnlyUser,
        onNavigate: () => {},
        onSeedSample: () => {},
        onQuickAddReorder: () => {},
      })
    );
    assert.equal(restrictedHtml.includes('New Sale Bill'), false);
    assert.equal(restrictedHtml.includes('Add Product'), false);

    // Admin sees full quick action controls
    const adminHtml = renderToStaticMarkup(
      React.createElement(DashboardView, {
        data: sampleDashboardData,
        userRole: adminUser.role,
        currentUser: adminUser,
        onNavigate: () => {},
        onSeedSample: () => {},
        onQuickAddReorder: () => {},
      })
    );
    assert.ok(adminHtml.includes('New Sale Bill'));
    assert.ok(adminHtml.includes('Record Udhaar / Payment'));
    assert.ok(adminHtml.includes('Open Reorder List'));
    assert.ok(adminHtml.includes('Add to Reorder'));
    assert.ok(adminHtml.includes('Send Reminders'));
    assert.ok(adminHtml.includes('Open Ledger'));

    // 2. Route-level permission guard prevents unauthorized page mounting & shows Permission Denied
    assert.equal(canAccessSection(cashierUser, 'reports'), false);
    assert.equal(canAccessSection(cashierUser, 'purchases'), false);
    assert.equal(canAccessSection(cashierUser, 'sales'), true);

    const deniedRouteHtml = renderToStaticMarkup(
      React.createElement(
        RoutePermissionGuard,
        {
          user: cashierUser,
          section: 'reports',
          onReturnToDashboard: () => {},
        },
        React.createElement('div', { 'data-testid': 'secret-reports-page' }, 'SENSITIVE REPORT')
      )
    );
    assert.ok(deniedRouteHtml.includes('Permission Denied'));
    assert.ok(deniedRouteHtml.includes('Return to Dashboard'));
    assert.equal(deniedRouteHtml.includes('SENSITIVE REPORT'), false);
    assert.equal(deniedRouteHtml.includes('secret-reports-page'), false);

    // 3. Purchases API failure surfaces explicit error state instead of misleading empty table
    await assert.rejects(
      () =>
        fetchPurchasesWorkspaceData(async (url) => {
          if (url === '/api/purchases') {
            return new Response(JSON.stringify({ error: 'Database connection unavailable' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ suppliers: [], products: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }),
      /Database connection unavailable/
    );

    const errorPanelHtml = renderToStaticMarkup(
      React.createElement(PurchasesTablePanel, {
        loading: false,
        loadFailed: true,
        error: 'Database connection unavailable',
        purchases: [],
        onRetry: () => {},
        onConfirmPrompt: () => {},
        onPayPrompt: () => {},
      })
    );
    assert.ok(errorPanelHtml.includes('Unable to load stock purchases'));
    assert.ok(errorPanelHtml.includes('Database connection unavailable'));
    assert.ok(errorPanelHtml.includes('Retry'));
    assert.equal(errorPanelHtml.includes('No stock purchases recorded yet.'), false);

    const emptyPanelHtml = renderToStaticMarkup(
      React.createElement(PurchasesTablePanel, {
        loading: false,
        loadFailed: false,
        error: '',
        purchases: [],
        onRetry: () => {},
        onConfirmPrompt: () => {},
        onPayPrompt: () => {},
      })
    );
    assert.ok(emptyPanelHtml.includes('No stock purchases recorded yet.'));
  });

  test('19. Batch 4 IST Boundaries: 00:30 IST Month Rollover, Midnight UTC Split, Expiry Flags & Frontend Formatters', async () => {
    // 1. Verify IST clock helpers at 00:30 IST on May 1, 2026 (= 19:00 UTC on Apr 30, 2026)
    const istFirstMonth0030 = new Date('2026-04-30T19:00:00.000Z');
    assert.equal(todayIsoDate(istFirstMonth0030), '2026-05-01');
    assert.equal(todayDateInput(istFirstMonth0030), '2026-05-01');
    assert.equal(addDaysToIsoDate('2026-05-01', -1), '2026-04-30');
    assert.equal(addDaysToIsoDate('2026-05-01', 30), '2026-05-31');
    assert.equal(todayWeekdayIst(istFirstMonth0030), 'Friday');
    assert.ok(formatDate(istFirstMonth0030).includes('May'));
    assert.ok(formatDate(istFirstMonth0030).includes('01'));
    assert.ok(formatDate('2026-05-01').includes('01'));
    assert.ok(formatDateTime(istFirstMonth0030).includes('01'));

    // 2. Verify UTC midnight boundary: 18:29 UTC (23:59 IST May 1) vs 18:30 UTC (00:00 IST May 2)
    const beforeIstMidnight = new Date('2026-05-01T18:29:59.000Z'); // 2026-05-01 23:59:59 IST
    const afterIstMidnight = new Date('2026-05-01T18:30:00.000Z'); // 2026-05-02 00:00:00 IST
    assert.equal(toIstDateStr(beforeIstMidnight), '2026-05-01');
    assert.equal(toIstDateStr(afterIstMidnight), '2026-05-02');

    // 3. Verify expiry flags across IST midnight boundary
    assert.deepEqual(getProductExpiryFlags('2026-04-30', '2026-05-01', 30), {
      isExpired: true,
      isExpiringSoon: true,
    });
    assert.deepEqual(getProductExpiryFlags('2026-05-01', '2026-05-01', 30), {
      isExpired: false,
      isExpiringSoon: true,
    });
    assert.deepEqual(getProductExpiryFlags('2026-05-31', '2026-05-01', 30), {
      isExpired: false,
      isExpiringSoon: true,
    });
    assert.deepEqual(getProductExpiryFlags('2026-06-01', '2026-05-01', 30), {
      isExpired: false,
      isExpiringSoon: false,
    });

    // 4. Insert historical test records across exact IST boundaries in 2026-04 / 2026-05
    // Ensure a product exists for sale_items
    const [expProd] = await db
      .insert(products)
      .values({
        name: 'IST Boundary Milk',
        category: 'Dairy',
        skuBarcode: 'IST-MILK-001',
        purchasePrice: '40.00',
        sellingPrice: '50.00',
        stockQuantity: '100.000',
        unit: 'pack',
        expiryDate: '2026-05-15',
      })
      .returning();

    // Sale A: 2026-04-30 23:59 IST (2026-04-30T18:29:00Z) -> belongs to 2026-04-30 / 2026-04
    const [saleApr] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-IST-APR30',
        subtotal: '100.00',
        discountAmount: '0.00',
        totalAmount: '100.00',
        paymentMethod: 'cash',
        amountPaid: '100.00',
        status: 'completed',
        saleDate: new Date('2026-04-30T18:29:00.000Z'),
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: saleApr.id,
      productId: expProd.id,
      productNameSnapshot: expProd.name,
      unitSnapshot: 'pack',
      quantity: '2.000',
      unitPrice: '50.00',
      purchasePriceAtSale: '40.00',
      lineTotal: '100.00',
    });
    await db.insert(salePayments).values({
      saleId: saleApr.id,
      paymentMethod: 'cash',
      amount: '100.00',
      paymentDate: saleApr.saleDate,
    });

    // Sale B: 2026-05-01 00:30 IST (2026-04-30T19:00:00Z) -> belongs to 2026-05-01 / 2026-05!
    const [saleMay0030] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-IST-MAY01-0030',
        subtotal: '200.00',
        discountAmount: '0.00',
        totalAmount: '200.00',
        paymentMethod: 'upi',
        amountPaid: '200.00',
        status: 'completed',
        saleDate: istFirstMonth0030,
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: saleMay0030.id,
      productId: expProd.id,
      productNameSnapshot: expProd.name,
      unitSnapshot: 'pack',
      quantity: '4.000',
      unitPrice: '50.00',
      purchasePriceAtSale: '40.00',
      lineTotal: '200.00',
    });
    await db.insert(salePayments).values({
      saleId: saleMay0030.id,
      paymentMethod: 'upi',
      amount: '200.00',
      paymentDate: istFirstMonth0030,
    });

    // Sale C: 2026-05-01 23:59 IST (2026-05-01T18:29:00Z) -> still 2026-05-01
    const [saleMay2359] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-IST-MAY01-2359',
        subtotal: '50.00',
        discountAmount: '0.00',
        totalAmount: '50.00',
        paymentMethod: 'cash',
        amountPaid: '50.00',
        status: 'completed',
        saleDate: beforeIstMidnight,
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: saleMay2359.id,
      productId: expProd.id,
      productNameSnapshot: expProd.name,
      unitSnapshot: 'pack',
      quantity: '1.000',
      unitPrice: '50.00',
      purchasePriceAtSale: '40.00',
      lineTotal: '50.00',
    });
    await db.insert(salePayments).values({
      saleId: saleMay2359.id,
      paymentMethod: 'cash',
      amount: '50.00',
      paymentDate: beforeIstMidnight,
    });

    // Sale D: 2026-05-02 00:00 IST (2026-05-01T18:30:00Z) -> belongs to 2026-05-02!
    const [saleMay02] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-IST-MAY02-0000',
        subtotal: '150.00',
        discountAmount: '0.00',
        totalAmount: '150.00',
        paymentMethod: 'cash',
        amountPaid: '150.00',
        status: 'completed',
        saleDate: afterIstMidnight,
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: saleMay02.id,
      productId: expProd.id,
      productNameSnapshot: expProd.name,
      unitSnapshot: 'pack',
      quantity: '3.000',
      unitPrice: '50.00',
      purchasePriceAtSale: '40.00',
      lineTotal: '150.00',
    });
    await db.insert(salePayments).values({
      saleId: saleMay02.id,
      paymentMethod: 'cash',
      amount: '150.00',
      paymentDate: afterIstMidnight,
    });

    // Query overview for May 1 only: must see May0030 (200 UPI) + May2359 (50 Cash) = 250, NOT Apr30 or May02
    const may1Res = await api('/api/reports/overview?from=2026-05-01&to=2026-05-01', {
      token: 'token-admin',
    });
    assert.equal(may1Res.status, 200);
    assert.equal(may1Res.json.financial.totalGrossSales, 250);
    assert.equal(may1Res.json.financial.cashSales, 50);
    assert.equal(may1Res.json.financial.upiSales, 200);
    assert.deepEqual(
      may1Res.json.dailySales.map((d: any) => d.date),
      ['2026-05-01']
    );

    const mayMonth = may1Res.json.monthlySales.find((m: any) => m.month === '2026-05');
    const aprMonth = may1Res.json.monthlySales.find((m: any) => m.month === '2026-04');
    assert.ok(mayMonth, '2026-05 month bucket must exist');
    assert.ok(aprMonth, '2026-04 month bucket must exist');
    assert.equal(mayMonth.sales, 250); // May 1 sales only (since overview `to` is 2026-05-01)
    assert.equal(aprMonth.sales, 100);

    // Dashboard at exact clock 2026-05-01 00:30 IST (19:00 UTC Apr 30)
    const [adminDbUser] = await db.select().from(users).where(eq(users.role, 'admin')).limit(1);
    const dashAt0030 = await generateDashboardData(
      {
        id: adminDbUser.id,
        uid: adminDbUser.uid,
        email: adminDbUser.email,
        name: adminDbUser.name,
        role: 'admin',
        permissions: {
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
        },
      },
      istFirstMonth0030
    );

    // Monthly chart at 00:30 IST May 1 MUST include 2026-05 as the 6th month (Dec..May), NOT Nov..Apr
    assert.equal(dashAt0030.monthlySalesChart.length, 6);
    assert.equal(dashAt0030.monthlySalesChart[5].month, '2026-05');
    assert.equal(dashAt0030.monthlySalesChart[4].month, '2026-04');
    assert.equal(dashAt0030.monthlySalesChart[5].sales, 250);
    assert.equal(dashAt0030.monthlySalesChart[4].sales, 100);

    // Weekly chart MUST end on 2026-05-01 and include 2026-04-30 = 100 and 2026-05-01 = 250 (excluding May 2)
    assert.equal(dashAt0030.weeklySalesChart.length, 7);
    assert.equal(dashAt0030.weeklySalesChart[6].date, '2026-05-01');
    assert.equal(dashAt0030.weeklySalesChart[6].total, 250);
    assert.equal(dashAt0030.weeklySalesChart[5].date, '2026-04-30');
    assert.equal(dashAt0030.weeklySalesChart[5].total, 100);

    // Dashboard today KPIs on May 1 equal 250 (not Apr 30 or May 2)
    assert.equal(dashAt0030.kpis.todaySalesTotal, 250);
    assert.equal(dashAt0030.kpis.todayCashSales, 50);
    assert.equal(dashAt0030.kpis.todayUpiSales, 200);
  });

  test('20. Batch 4 Financial Accuracy: Monthly Sales After Refunds, Cancelled Sales, Cash/UPI Refunds & Draft Supplier Payables', async () => {
    // Use isolated historical window: 2026-02-01 .. 2026-02-28
    const [prod] = await db
      .insert(products)
      .values({
        name: 'Accuracy Test Oil 1L',
        category: 'Oils',
        skuBarcode: 'ACC-OIL-001',
        purchasePrice: '100.00',
        sellingPrice: '150.00',
        stockQuantity: '50.000',
        unit: 'bottle',
      })
      .returning();

    const [sup] = await db
      .insert(suppliers)
      .values({
        name: 'Accuracy Supplier Co',
        phone: '9800011223',
      })
      .returning();

    const saleTime1 = new Date('2026-02-10T10:00:00+05:30');
    const saleTime2 = new Date('2026-02-11T12:00:00+05:30');
    const refundTime = new Date('2026-02-12T15:00:00+05:30');

    // Completed/partially-refunded sale: ₹300 (₹200 Cash + ₹100 UPI), COGS ₹200
    const [activeSale] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-FEB-ACTIVE',
        subtotal: '300.00',
        discountAmount: '0.00',
        totalAmount: '300.00',
        paymentMethod: 'split',
        amountPaid: '300.00',
        status: 'partially_refunded',
        saleDate: saleTime1,
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: activeSale.id,
      productId: prod.id,
      productNameSnapshot: prod.name,
      unitSnapshot: 'bottle',
      quantity: '2.000',
      unitPrice: '150.00',
      purchasePriceAtSale: '100.00',
      lineTotal: '300.00',
    });
    await db.insert(salePayments).values([
      { saleId: activeSale.id, paymentMethod: 'cash', amount: '200.00', paymentDate: saleTime1 },
      { saleId: activeSale.id, paymentMethod: 'upi', amount: '100.00', paymentDate: saleTime1 },
    ]);

    // Cancelled sale: ₹450 -> MUST be excluded from all gross/net sales, monthly totals, COGS, profit & cash closing
    const [cancelledSale] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-FEB-CANCEL',
        subtotal: '450.00',
        discountAmount: '0.00',
        totalAmount: '450.00',
        paymentMethod: 'cash',
        amountPaid: '450.00',
        status: 'cancelled',
        saleDate: saleTime2,
        cancelledAt: saleTime2,
        cancelReason: 'Mistaken bill',
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: cancelledSale.id,
      productId: prod.id,
      productNameSnapshot: prod.name,
      unitSnapshot: 'bottle',
      quantity: '3.000',
      unitPrice: '150.00',
      purchasePriceAtSale: '100.00',
      lineTotal: '450.00',
    });
    await db.insert(salePayments).values({
      saleId: cancelledSale.id,
      paymentMethod: 'cash',
      amount: '450.00',
      paymentDate: saleTime2,
      isReversed: true,
    });

    // Refunds on 2026-02-12: ₹50 Cash + ₹30 UPI = ₹80
    await db.insert(saleRefunds).values([
      {
        saleId: activeSale.id,
        refundNumber: 'REF-FEB-CASH',
        amount: '50.00',
        paymentMethod: 'cash',
        reason: 'Damaged cap',
        refundDate: refundTime,
      },
      {
        saleId: activeSale.id,
        refundNumber: 'REF-FEB-UPI',
        amount: '30.00',
        paymentMethod: 'upi',
        reason: 'Short weight',
        refundDate: refundTime,
      },
    ]);

    // Expense on 2026-02-12: ₹20 Cash
    await db.insert(expenses).values({
      category: 'Cleaning',
      amount: '20.00',
      paymentMode: 'cash',
      description: 'Feb cleaning',
      expenseDate: '2026-02-12',
    });

    // Confirmed Purchase (₹1000 total, ₹400 paid via cash -> ₹600 due) + Draft Purchase (₹5000 -> MUST be ignored!)
    const [confirmedPo] = await db
      .insert(purchases)
      .values({
        purchaseNumber: 'PO-FEB-CONF',
        supplierId: sup.id,
        totalAmount: '1000.00',
        amountPaid: '400.00',
        paymentStatus: 'partial',
        status: 'confirmed',
        purchaseDate: saleTime1,
      })
      .returning();
    await db.insert(supplierPayments).values({
      supplierId: sup.id,
      purchaseId: confirmedPo.id,
      amount: '400.00',
      paymentMethod: 'cash',
      paymentDate: saleTime2,
    });

    await db.insert(purchases).values({
      purchaseNumber: 'PO-FEB-DRAFT',
      supplierId: sup.id,
      totalAmount: '5000.00',
      amountPaid: '0.00',
      paymentStatus: 'unpaid',
      status: 'draft',
      purchaseDate: saleTime1,
    });

    const febOverview = await generateFinancialOverview('2026-02-01', '2026-02-28');
    const f = febOverview.financial;
    assert.equal(f.totalGrossSales, 300); // Cancelled ₹450 excluded
    assert.equal(f.cashSales, 200);
    assert.equal(f.upiSales, 100);
    assert.equal(f.cashRefunds, 50);
    assert.equal(f.upiRefunds, 30);
    assert.equal(f.totalRefunds, 80);
    assert.equal(f.netSales, 220); // 300 - 80
    assert.equal(f.totalCashReceived, 150); // 200 - 50
    assert.equal(f.totalUpiReceived, 70); // 100 - 30
    assert.equal(f.totalActualPaymentsReceived, 220);
    assert.equal(f.costOfGoodsSold, 200); // Cancelled sale COGS excluded
    assert.equal(f.estimatedGrossProfit, 20); // 300 - 80 refunds - 200 COGS
    assert.equal(f.totalExpenses, 20);
    assert.equal(f.netProfitEstimate, 0);
    assert.equal(f.inventoryPurchasesTotal, 1000); // Draft ₹5000 excluded!
    assert.equal(f.supplierPaymentsMade, 400);
    assert.equal(f.cashSupplierPayments, 400);
    assert.ok(
      febOverview.supplierPurchasesReport.every((p: any) => p.purchaseNumber !== 'PO-FEB-DRAFT')
    );

    // Monthly sales MUST reflect net of refunds: 300 - 80 = 220!
    const febMonthRow = febOverview.monthlySales.find((m: any) => m.month === '2026-02');
    assert.ok(febMonthRow);
    assert.equal(febMonthRow.sales, 220);
    assert.equal(febMonthRow.cashUpiReceived, 220);
    assert.equal(febMonthRow.expenses, 20);

    // Dashboard monthly chart ending Feb 2026 MUST ALSO deduct refunds (300 - 80 = 220)!
    const [adminDbUser] = await db.select().from(users).where(eq(users.role, 'admin')).limit(1);
    const febDash = await generateDashboardData(
      {
        id: adminDbUser.id,
        uid: adminDbUser.uid,
        email: adminDbUser.email,
        name: adminDbUser.name,
        role: 'admin',
        permissions: {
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
        },
      },
      new Date('2026-02-28T12:00:00+05:30')
    );
    const febChartMonth = febDash.monthlySalesChart.find((m) => m.month === '2026-02');
    assert.ok(febChartMonth);
    assert.equal(febChartMonth.sales, 220);
    assert.equal(febChartMonth.expenses, 20);

    // Daily cash closing reconciliation on 2026-02-12 (refunds -50 cash / -30 UPI, cash expense -20)
    const feb12Closing = await api('/api/reports/cash-closing?date=2026-02-12', {
      token: 'token-admin',
    });
    assert.equal(feb12Closing.status, 200);
    assert.equal(feb12Closing.json.summary.cashRefunds, 50);
    assert.equal(feb12Closing.json.summary.upiRefunds, 30);
    assert.equal(feb12Closing.json.summary.cashExpenses, 20);
    assert.equal(feb12Closing.json.summary.expectedCash, -70);
    assert.equal(feb12Closing.json.summary.expectedUpi, -30);

    // Cancelled sale day (2026-02-11) has 0 cashSales, 400 cashSupplierPayments -> expectedCash = -400
    const feb11Closing = await api('/api/reports/cash-closing?date=2026-02-11', {
      token: 'token-admin',
    });
    assert.equal(feb11Closing.status, 200);
    assert.equal(feb11Closing.json.summary.cashSales, 0);
    assert.equal(feb11Closing.json.summary.cashSupplierPayments, 400);
    assert.equal(feb11Closing.json.summary.expectedCash, -400);

    // Save cash closing & verify variance
    const saveFeb10 = await api('/api/reports/cash-closing', {
      method: 'POST',
      token: 'token-admin',
      body: { closingDate: '2026-02-10', countedCash: 195, notes: '₹5 short' },
    });
    assert.equal(saveFeb10.status, 201);
    assert.equal(Number(saveFeb10.json.closing.expectedCash), 200);
    assert.equal(Number(saveFeb10.json.closing.expectedUpi), 100);
    assert.equal(Number(saveFeb10.json.closing.variance), -5);
  });

  test('21. Batch 4 Validation & Empty Report Periods', async () => {
    // Invalid date ranges rejected with 400
    const reversedRange = await api('/api/reports/overview?from=2026-05-10&to=2026-05-01', {
      token: 'token-admin',
    });
    assert.equal(reversedRange.status, 400);
    assert.equal(reversedRange.json.code, 'INVALID_DATE_RANGE');

    const badFormat = await api('/api/reports/overview?from=2026-02-30&to=2026-03-01', {
      token: 'token-admin',
    });
    assert.equal(badFormat.status, 400);

    const tooWideRange = await api('/api/reports/overview?from=2000-01-01&to=2026-01-01', {
      token: 'token-admin',
    });
    assert.equal(tooWideRange.status, 400);
    assert.equal(tooWideRange.json.code, 'INVALID_DATE_RANGE');

    const badClosingDate = await api('/api/reports/cash-closing?date=2026-99-99', {
      token: 'token-admin',
    });
    assert.equal(badClosingDate.status, 400);

    // Empty report period returns clean zeroes and empty collections
    const emptyRes = await api('/api/reports/overview?from=2024-01-01&to=2024-01-31', {
      token: 'token-admin',
    });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.json.financial.totalGrossSales, 0);
    assert.equal(emptyRes.json.financial.netSales, 0);
    assert.equal(emptyRes.json.financial.totalRefunds, 0);
    assert.equal(emptyRes.json.financial.totalExpenses, 0);
    assert.equal(emptyRes.json.financial.netProfitEstimate, 0);
    assert.deepEqual(emptyRes.json.dailySales, []);
    assert.deepEqual(emptyRes.json.refundsReport, []);
    assert.deepEqual(emptyRes.json.expensesReport, []);
    assert.deepEqual(emptyRes.json.supplierPurchasesReport, []);
    assert.deepEqual(emptyRes.json.customerPaymentHistory, []);
  });

  test('22. Batch 4 SQL Query Performance Inspection: Verify Date Predicates, Aggregations & Targeted Cash-Closing Queries', async () => {
    const executedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const originalQuery = pool.query.bind(pool);
    (pool as unknown as { query: (...args: any[]) => Promise<any> }).query = async (
      textOrConfig: any,
      values?: any
    ) => {
      const sqlText =
        typeof textOrConfig === 'string'
          ? textOrConfig
          : typeof textOrConfig?.text === 'string'
            ? textOrConfig.text
            : '';
      const params = Array.isArray(values)
        ? values
        : Array.isArray(textOrConfig?.values)
          ? textOrConfig.values
          : [];
      if (sqlText) {
        executedQueries.push({ sql: sqlText.replace(/\s+/g, ' ').trim(), params });
      }
      return originalQuery(textOrConfig, values);
    };

    try {
      // 1. Inspect SQL queries executed by generateFinancialOverview
      await generateFinancialOverview('2026-02-01', '2026-02-28');
      const overviewQueries = [...executedQueries];
      executedQueries.length = 0;

      // Must filter sales, sale_refunds, credit_transactions, expenses, purchases, supplier_payments in SQL
      assert.ok(
        overviewQueries.some(
          (q) =>
            /from "sales"/i.test(q.sql) &&
            /"sale_date"\s*>=\s*\$\d+/i.test(q.sql) &&
            /"sale_date"\s*<=\s*\$\d+/i.test(q.sql)
        ),
        'Expected sales query to filter by sale_date range in SQL'
      );
      assert.ok(
        overviewQueries.some(
          (q) =>
            /from "sale_items"/i.test(q.sql) &&
            /inner join "sales"/i.test(q.sql) &&
            /group by "sale_items"\."product_id"/i.test(q.sql)
        ),
        'Expected sale_items product profitability & quantities to aggregate in SQL with GROUP BY'
      );
      assert.ok(
        overviewQueries.some(
          (q) =>
            /from "sale_refunds"/i.test(q.sql) &&
            /"refund_date"\s*>=\s*\$\d+/i.test(q.sql)
        ),
        'Expected sale_refunds query to filter by refund_date in SQL'
      );
      assert.ok(
        overviewQueries.some(
          (q) =>
            /from "credit_transactions"/i.test(q.sql) &&
            /SUM\(/i.test(q.sql) &&
            /group by "credit_transactions"\."payment_mode"/i.test(q.sql)
        ),
        'Expected credit_transactions totals to aggregate in SQL'
      );
      assert.ok(
        overviewQueries.some(
          (q) =>
            /from "expenses"/i.test(q.sql) &&
            /"expense_date"\s*>=\s*\$\d+/i.test(q.sql)
        ),
        'Expected expenses query to filter by expense_date in SQL'
      );
      assert.ok(
        overviewQueries.some(
          (q) => /AT TIME ZONE 'Asia\/Kolkata'/i.test(q.sql) && /GROUP BY/i.test(q.sql)
        ),
        'Expected monthly aggregation in SQL using Asia/Kolkata timezone'
      );
      // Must NOT execute unbounded `select ... from "sale_items"` or `select ... from "sale_payments"` without WHERE
      assert.equal(
        overviewQueries.some((q) => /from "sale_items"\s*$/i.test(q.sql)),
        false,
        'Must not run unbounded SELECT on sale_items'
      );
      assert.equal(
        overviewQueries.some((q) => /from "sale_payments"\s*$/i.test(q.sql)),
        false,
        'Must not run unbounded SELECT on sale_payments'
      );

      // 2. Inspect SQL queries executed by generateDailyCashClosingSummary (must NOT touch products/customers/sale_items)
      await generateDailyCashClosingSummary('2026-02-12');
      const closingQueries = [...executedQueries];

      assert.equal(closingQueries.length, 5);
      assert.equal(
        closingQueries.some((q) => /from "(products|customers|sale_items)"/i.test(q.sql)),
        false,
        'Cash closing summary must not scan products, customers, or sale_items'
      );
      assert.ok(
        closingQueries.some((q) =>
          /s\.sale_date >= \$\d+(?:::timestamp)? AND s\.sale_date <= \$\d+(?:::timestamp)?/i.test(
            q.sql
          )
        ),
        'Cash closing sales query must filter by single-day IST bounds in SQL'
      );
    } finally {
      (pool as unknown as { query: typeof originalQuery }).query = originalQuery;
    }
  });

  test('23. Batch 4.1 PostgreSQL Session Timezone Independence: UTC vs Asia/Kolkata vs America/New_York', async () => {
    const [tzProd] = await db
      .insert(products)
      .values({
        name: 'Session TZ Boundary Tea',
        category: 'Beverages',
        skuBarcode: 'TZ-TEA-001',
        purchasePrice: '80.00',
        sellingPrice: '100.00',
        stockQuantity: '50.000',
        unit: 'pack',
      })
      .returning();

    // Sale 1: 2026-06-30 23:59 IST (2026-06-30T18:29:00.000Z) -> must stay 2026-06-30 / 2026-06
    const jun30Utc = new Date('2026-06-30T18:29:00.000Z');
    const [saleJun30] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-TZ-JUN30',
        subtotal: '120.00',
        discountAmount: '0.00',
        totalAmount: '120.00',
        paymentMethod: 'cash',
        amountPaid: '120.00',
        status: 'partially_refunded',
        saleDate: jun30Utc,
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: saleJun30.id,
      productId: tzProd.id,
      productNameSnapshot: tzProd.name,
      unitSnapshot: 'pack',
      quantity: '1.200',
      unitPrice: '100.00',
      purchasePriceAtSale: '80.00',
      lineTotal: '120.00',
    });
    await db.insert(salePayments).values({
      saleId: saleJun30.id,
      paymentMethod: 'cash',
      amount: '120.00',
      paymentDate: jun30Utc,
    });

    // Sale 2: 2026-07-01 00:30 IST (2026-06-30T19:00:00.000Z) -> must land in 2026-07-01 / 2026-07
    const jul010030Utc = new Date('2026-06-30T19:00:00.000Z');
    const [saleJul01] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-TZ-JUL01',
        subtotal: '250.00',
        discountAmount: '0.00',
        totalAmount: '250.00',
        paymentMethod: 'upi',
        amountPaid: '250.00',
        status: 'completed',
        saleDate: jul010030Utc,
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: saleJul01.id,
      productId: tzProd.id,
      productNameSnapshot: tzProd.name,
      unitSnapshot: 'pack',
      quantity: '2.500',
      unitPrice: '100.00',
      purchasePriceAtSale: '80.00',
      lineTotal: '250.00',
    });
    await db.insert(salePayments).values({
      saleId: saleJul01.id,
      paymentMethod: 'upi',
      amount: '250.00',
      paymentDate: jul010030Utc,
    });

    // Refund processed at 2026-07-01 00:45 IST (2026-06-30T19:15:00.000Z) against June sale
    const jul010045Utc = new Date('2026-06-30T19:15:00.000Z');
    await db.insert(saleRefunds).values({
      saleId: saleJun30.id,
      refundNumber: 'REF-TZ-JUL01',
      amount: '50.00',
      paymentMethod: 'cash',
      reason: 'Rollover refund',
      refundDate: jul010045Utc,
    });

    const [adminDbUser] = await db.select().from(users).where(eq(users.role, 'admin')).limit(1);
    const adminActor = {
      id: adminDbUser.id,
      uid: adminDbUser.uid,
      email: adminDbUser.email,
      name: adminDbUser.name,
      role: 'admin' as const,
      permissions: {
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
      },
    };

    const snapshots: Record<string, unknown> = {};
    const timezones = ['UTC', 'Asia/Kolkata', 'America/New_York'] as const;

    try {
      for (const tz of timezones) {
        await pool.query(`SET TIME ZONE '${tz}'`);
        const tzCheck = await pool.query<{ tz: string }>(
          "SELECT current_setting('TIMEZONE') AS tz"
        );
        assert.equal(tzCheck.rows[0]?.tz, tz);

        const overview = await generateFinancialOverview('2026-07-01', '2026-07-01');
        const closing = await generateDailyCashClosingSummary('2026-07-01');
        const dash = await generateDashboardData(
          adminActor,
          new Date('2026-06-30T19:30:00.000Z') // 2026-07-01 01:00 IST
        );

        const junMonth = overview.monthlySales.find((m) => m.month === '2026-06');
        const julMonth = overview.monthlySales.find((m) => m.month === '2026-07');
        assert.equal(overview.financial.totalGrossSales, 250);
        assert.equal(overview.financial.totalRefunds, 50);
        assert.equal(overview.financial.netSales, 200);
        assert.deepEqual(
          overview.dailySales.map((d) => d.date),
          ['2026-07-01']
        );
        assert.equal(junMonth?.sales, 120);
        assert.equal(julMonth?.sales, 200);
        assert.equal(closing.cashSales, 0);
        assert.equal(closing.upiSales, 250);
        assert.equal(closing.cashRefunds, 50);
        assert.equal(closing.expectedCash, -50);
        assert.equal(closing.expectedUpi, 250);
        assert.equal(dash.monthlySalesChart[4]?.month, '2026-06');
        assert.equal(dash.monthlySalesChart[4]?.sales, 120);
        assert.equal(dash.monthlySalesChart[5]?.month, '2026-07');
        assert.equal(dash.monthlySalesChart[5]?.sales, 200);

        snapshots[tz] = {
          financial: overview.financial,
          dailySales: overview.dailySales,
          monthlySales: overview.monthlySales,
          closing,
          dashKpis: {
            todaySalesTotal: dash.kpis.todaySalesTotal,
            todayCashSales: dash.kpis.todayCashSales,
            todayUpiSales: dash.kpis.todayUpiSales,
            todayRefundsTotal: dash.kpis.todayRefundsTotal,
            paymentsReceivedToday: dash.kpis.paymentsReceivedToday,
          },
          dashWeekly: dash.weeklySalesChart,
          dashMonthly: dash.monthlySalesChart,
        };
      }

      assert.deepEqual(snapshots['Asia/Kolkata'], snapshots['UTC']);
      assert.deepEqual(snapshots['America/New_York'], snapshots['UTC']);
    } finally {
      await pool.query("SET TIME ZONE 'UTC'");
    }
  });

  test('24. Batch 4.1 Cross-Month Refunds, Refund-Only Period, Restocked vs Non-Restocked Return & Negative Daily Cash Movement', async () => {
    const [prod] = await db
      .insert(products)
      .values({
        name: 'Batch 4.1 Return Disposition Soap',
        category: 'Personal Care',
        skuBarcode: 'B41-SOAP-001',
        purchasePrice: '40.00',
        sellingPrice: '50.00',
        stockQuantity: '10.000',
        unit: 'bar',
      })
      .returning();

    // 1. Cross-month refund: Sale ₹1000 Cash in Aug 2026 -> Refund ₹400 Cash in Sep 2026 (refund-only month)
    const augSaleDate = new Date('2026-08-18T11:00:00+05:30');
    const sepRefundDate = new Date('2026-09-05T14:00:00+05:30');
    const [augSale] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-B41-AUG',
        subtotal: '1000.00',
        discountAmount: '0.00',
        totalAmount: '1000.00',
        paymentMethod: 'cash',
        amountPaid: '1000.00',
        status: 'partially_refunded',
        saleDate: augSaleDate,
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: augSale.id,
      productId: prod.id,
      productNameSnapshot: prod.name,
      unitSnapshot: 'bar',
      quantity: '20.000',
      unitPrice: '50.00',
      purchasePriceAtSale: '40.00',
      lineTotal: '1000.00',
    });
    await db.insert(salePayments).values({
      saleId: augSale.id,
      paymentMethod: 'cash',
      amount: '1000.00',
      paymentDate: augSaleDate,
    });
    await db.insert(saleRefunds).values({
      saleId: augSale.id,
      refundNumber: 'REF-B41-SEP',
      amount: '400.00',
      paymentMethod: 'cash',
      reason: 'Cross-month return',
      refundDate: sepRefundDate,
    });

    // August period attributes the sale cleanly
    const augReport = await generateFinancialOverview('2026-08-01', '2026-08-31');
    assert.equal(augReport.financial.totalGrossSales, 1000);
    assert.equal(augReport.financial.totalRefunds, 0);
    assert.equal(augReport.financial.netSales, 1000);
    assert.equal(augReport.financial.totalCashReceived, 1000);
    assert.equal(
      augReport.monthlySales.find((m) => m.month === '2026-08')?.sales,
      1000
    );

    // September refund-only period produces negative netSales & negative monthly sales
    const sepReport = await generateFinancialOverview('2026-09-01', '2026-09-30');
    assert.equal(sepReport.financial.totalGrossSales, 0);
    assert.equal(sepReport.financial.totalRefunds, 400);
    assert.equal(sepReport.financial.netSales, -400);
    assert.equal(sepReport.financial.totalCashReceived, -400);
    assert.equal(sepReport.financial.totalActualPaymentsReceived, -400);
    assert.equal(
      sepReport.monthlySales.find((m) => m.month === '2026-09')?.sales,
      -400
    );

    // Daily cash reconciliation on 2026-09-05 shows negative expectedCash when refunds exceed cash sales
    const sep05Closing = await api('/api/reports/cash-closing?date=2026-09-05', {
      token: 'token-admin',
    });
    assert.equal(sep05Closing.status, 200);
    assert.equal(sep05Closing.json.summary.cashSales, 0);
    assert.equal(sep05Closing.json.summary.cashRefunds, 400);
    assert.equal(sep05Closing.json.summary.expectedCash, -400);

    // 2. Restocked vs non-restocked (damaged) return via API + COGS reporting check
    const createSaleRes = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        items: [{ productId: prod.id, quantity: 2 }],
        paymentMethod: 'cash',
        idempotencyKey: crypto.randomUUID(),
      },
    });
    assert.equal(createSaleRes.status, 201);
    const createdSaleId = createSaleRes.json.sale.id as number;
    const [createdSaleItem] = await db
      .select()
      .from(saleItems)
      .where(eq(saleItems.saleId, createdSaleId));
    const saleItemId = createdSaleItem.id;

    // Stock after selling 2 from 10 must be 8
    let [prodRow] = await db.select().from(products).where(eq(products.id, prod.id));
    assert.equal(Number(prodRow.stockQuantity), 8);

    // Refund 1 restocked unit (50) + 1 damaged/non-restocked unit (50) in two itemized lines
    const refund1Res = await api(`/api/sales/${createdSaleId}/refund`, {
      method: 'POST',
      token: 'token-admin',
      body: {
        amount: 100,
        paymentMethod: 'cash',
        reason: 'One sealed, one damaged',
        returnedItems: [
          { saleItemId, quantity: 1, restockAccepted: true },
          { saleItemId, quantity: 1, restockAccepted: false },
        ],
      },
    });
    assert.equal(refund1Res.status, 201);

    // Stock should increase by +1 ONLY (from 8 to 9), leaving damaged unit un-restocked
    [prodRow] = await db.select().from(products).where(eq(products.id, prod.id));
    assert.equal(Number(prodRow.stockQuantity), 9);

    const returnMovements = await db
      .select()
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.productId, prod.id),
          eq(stockMovements.movementType, 'sale_return')
        )
      );
    assert.equal(returnMovements.length, 1);
    assert.equal(Number(returnMovements[0].quantityChange), 1);

    const recordedRefundItems = await db
      .select()
      .from(saleRefundItems)
      .where(eq(saleRefundItems.saleItemId, saleItemId));
    assert.equal(recordedRefundItems.length, 2);
    assert.equal(recordedRefundItems.filter((r) => r.restockAccepted).length, 1);
    assert.equal(recordedRefundItems.filter((r) => !r.restockAccepted).length, 1);

    // Move this test sale & refund to isolated 2026-10-15 window to verify unadjusted-COGS formula directly
    const octDate = new Date('2026-10-15T12:00:00+05:30');
    await db.update(sales).set({ saleDate: octDate }).where(eq(sales.id, createdSaleId));
    await db
      .update(salePayments)
      .set({ paymentDate: octDate })
      .where(eq(salePayments.saleId, createdSaleId));
    await db
      .update(saleRefunds)
      .set({ refundDate: octDate })
      .where(eq(saleRefunds.saleId, createdSaleId));

    const octReport = await generateFinancialOverview('2026-10-01', '2026-10-31');
    assert.equal(octReport.financial.totalGrossSales, 100);
    assert.equal(octReport.financial.totalRefunds, 100);
    assert.equal(octReport.financial.netSales, 0);
    assert.equal(octReport.financial.costOfGoodsSold, 80); // 2 sold units * 40 cost (unadjusted on return)
    assert.equal(octReport.financial.estimatedGrossProfit, -80); // 100 rev - 100 refund - 80 unadjusted COGS
  });

  test('25. Batch 4.1 Report UI Clarity: Non-Definitive Profit Caveats, Negative Net Sales & Reconciliation Language', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const {
      FinancialSummaryPanel,
      DailyCashClosingPanel,
    } = await import('../src/pages/ReportsPage.tsx');

    const financialHtml = renderToStaticMarkup(
      React.createElement(FinancialSummaryPanel, {
        data: {
          range: { from: '2026-09-01', to: '2026-09-30' },
          financial: {
            totalGrossSales: 0,
            netSales: -400,
            cashSales: 0,
            upiSales: 0,
            creditSales: 0,
            cashRefunds: 400,
            upiRefunds: 0,
            totalRefunds: 400,
            udhaarPaymentsCash: 0,
            udhaarPaymentsUpi: 0,
            totalCustomerPaymentsReceived: 0,
            totalCashReceived: -400,
            totalUpiReceived: 0,
            totalActualPaymentsReceived: -400,
            costOfGoodsSold: 0,
            estimatedGrossProfit: -400,
            totalExpenses: 50,
            netProfitEstimate: -450,
            inventoryPurchasesTotal: 0,
            supplierPaymentsMade: 0,
            outstandingSupplierPayments: 0,
            outstandingCustomerUdhaar: 0,
          },
          dailySales: [],
          monthlySales: [],
          bestSellingProducts: [],
          slowMovingProducts: [],
          stockReport: [],
          lowStockReport: [],
          outOfStockReport: [],
          expiringReport: [],
          customerUdhaarReport: [],
          customerPaymentHistory: [],
          supplierPurchasesReport: [],
          supplierPaymentsReport: [],
          refundsReport: [],
          expensesReport: [],
        },
      })
    );

    assert.ok(financialHtml.includes('Net Cash &amp; UPI Collected (Less Refunds)'));
    assert.ok(financialHtml.includes('Operational Profit Estimate (Non-Definitive)'));
    assert.ok(financialHtml.includes('Est. Gross Profit (Unadjusted COGS)'));
    assert.ok(financialHtml.includes('Event-date attribution:'));
    assert.ok(financialHtml.includes('Net Sales can be negative'));
    assert.ok(financialHtml.includes('Estimated Gross Profit caveat:'));
    assert.ok(financialHtml.includes('without COGS reversal for restocked or damaged returns'));

    const closingHtml = renderToStaticMarkup(
      React.createElement(DailyCashClosingPanel, {
        closingDate: '2026-09-05',
        onChangeClosingDate: () => {},
        closingData: {
          closingDate: '2026-09-05',
          summary: {
            cashSales: 0,
            udhaarCashCollected: 0,
            cashRefunds: 400,
            upiRefunds: 0,
            cashExpenses: 0,
            cashSupplierPayments: 0,
            expectedCash: -400,
            expectedUpi: 0,
          },
          existingClosing: null,
          history: [],
        },
        countedCash: '0',
        onChangeCountedCash: () => {},
        closingNotes: '',
        onChangeClosingNotes: () => {},
        savingClosing: false,
        closingMsg: '',
        onSaveClosing: () => {},
      })
    );

    assert.ok(closingHtml.includes('Daily Cash Reconciliation (Net Cash Movement)'));
    assert.ok(closingHtml.includes('Expected Daily Net Cash Movement'));
    assert.ok(closingHtml.includes('Expected Daily Net UPI Movement'));
    assert.ok(closingHtml.includes('does not include any opening drawer float'));
    assert.ok(closingHtml.includes('does not equal total physical cash in the drawer'));
    assert.ok(closingHtml.includes('may make it negative'));
    assert.equal(closingHtml.includes('Expected Cash in Drawer'), false);
  });

  test('26. Batch 4.2 App Schema (PGlite): DEFAULT now() UTC Storage, Drizzle Read Consistency, IST Reporting & Explicit Date Inserts', async () => {
    const { buildPostgresPoolConfig } = await import('../src/db/index.ts');

    // 1. Verify production pool config enforces UTC on every new connection
    const prodConfigWithSchema = buildPostgresPoolConfig({ pgSchema: 'shop_schema' });
    assert.equal(prodConfigWithSchema.options, '-c search_path=shop_schema -c TimeZone=UTC');
    assert.equal(typeof prodConfigWithSchema.onConnect, 'function');

    const prodConfigPublic = buildPostgresPoolConfig({ pgSchema: '' });
    assert.equal(prodConfigPublic.options, '-c TimeZone=UTC');
    assert.equal(typeof prodConfigPublic.onConnect, 'function');

    // 2. Verify active PGlite test pool session is UTC
    const tzRes = await pool.query<{ tz: string }>("SELECT current_setting('TIMEZONE') AS tz");
    assert.equal(tzRes.rows[0]?.tz, 'UTC');

    // 3. Insert a product & sale relying on DEFAULT now() (omitting saleDate)
    const [prod] = await db
      .insert(products)
      .values({
        name: 'Batch 4.2 DefaultNow Rice',
        category: 'Grains',
        skuBarcode: 'B42-RICE-001',
        purchasePrice: '60.00',
        sellingPrice: '75.00',
        stockQuantity: '40.000',
        unit: 'kg',
      })
      .returning();

    const beforeMs = Date.now();
    const todayIst = todayIsoDate(new Date(beforeMs));
    const [defaultNowSale] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-B42-DEFNOW',
        subtotal: '150.00',
        discountAmount: '0.00',
        totalAmount: '150.00',
        paymentMethod: 'cash',
        amountPaid: '150.00',
        status: 'completed',
      })
      .returning();
    const afterMs = Date.now();

    await db.insert(saleItems).values({
      saleId: defaultNowSale.id,
      productId: prod.id,
      productNameSnapshot: prod.name,
      unitSnapshot: 'kg',
      quantity: '2.000',
      unitPrice: '75.00',
      purchasePriceAtSale: '60.00',
      lineTotal: '150.00',
    });
    await db.insert(salePayments).values({
      saleId: defaultNowSale.id,
      paymentMethod: 'cash',
      amount: '150.00',
    });

    // Verify raw stored wall-clock value in timestamp without time zone is UTC (not local PST/IST)
    const rawWallClock = await pool.query<{ sale_date_text: string; ist_date: string }>(
      `SELECT sale_date::text AS sale_date_text,
              to_char((sale_date AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist_date
         FROM "${TEST_SCHEMA}"."sales"
        WHERE id = $1`,
      [defaultNowSale.id]
    );
    const storedText = rawWallClock.rows[0]?.sale_date_text;
    assert.ok(storedText, 'Expected raw sale_date::text');
    const storedUtcMs = Date.parse(storedText.replace(' ', 'T') + 'Z');
    assert.ok(
      storedUtcMs >= beforeMs - 5000 && storedUtcMs <= afterMs + 5000,
      `Expected DEFAULT now() wall-clock "${storedText}" to match UTC window [${new Date(beforeMs).toISOString()}..${new Date(afterMs).toISOString()}]`
    );

    // Drizzle read-back matches exact UTC instant
    const [reReadSale] = await db.select().from(sales).where(eq(sales.id, defaultNowSale.id));
    assert.ok(reReadSale.saleDate instanceof Date);
    assert.ok(Math.abs(reReadSale.saleDate.getTime() - storedUtcMs) < 10);
    assert.equal(rawWallClock.rows[0]?.ist_date, todayIst);
    assert.equal(toIstDateStr(reReadSale.saleDate), todayIst);

    // IST reporting includes this DEFAULT now() sale under today's business date
    const todayReport = await generateFinancialOverview(todayIst, todayIst);
    assert.ok(
      todayReport.dailySales.some((d) => d.date === todayIst && d.total >= 150),
      `Expected today's IST report (${todayIst}) to attribute DEFAULT now() sale`
    );

    // 4. Explicit JavaScript Date insert near IST month rollover (2026-12-01 00:30 IST = 2026-11-30T19:00:00.000Z)
    const explicitRolloverDate = new Date('2026-11-30T19:00:00.000Z');
    const [explicitSale] = await db
      .insert(sales)
      .values({
        invoiceNumber: 'INV-B42-EXPLICIT',
        subtotal: '225.00',
        discountAmount: '0.00',
        totalAmount: '225.00',
        paymentMethod: 'upi',
        amountPaid: '225.00',
        status: 'completed',
        saleDate: explicitRolloverDate,
      })
      .returning();
    await db.insert(saleItems).values({
      saleId: explicitSale.id,
      productId: prod.id,
      productNameSnapshot: prod.name,
      unitSnapshot: 'kg',
      quantity: '3.000',
      unitPrice: '75.00',
      purchasePriceAtSale: '60.00',
      lineTotal: '225.00',
    });
    await db.insert(salePayments).values({
      saleId: explicitSale.id,
      paymentMethod: 'upi',
      amount: '225.00',
      paymentDate: explicitRolloverDate,
    });

    const explicitRaw = await pool.query<{ sale_date_text: string }>(
      `SELECT sale_date::text AS sale_date_text FROM "${TEST_SCHEMA}"."sales" WHERE id = $1`,
      [explicitSale.id]
    );
    assert.ok(explicitRaw.rows[0]?.sale_date_text.startsWith('2026-11-30 19:00:00'));

    const [reReadExplicit] = await db.select().from(sales).where(eq(sales.id, explicitSale.id));
    assert.equal(reReadExplicit.saleDate.toISOString(), '2026-11-30T19:00:00.000Z');

    const dec01Report = await generateFinancialOverview('2026-12-01', '2026-12-01');
    assert.equal(dec01Report.financial.totalGrossSales, 225);
    assert.equal(dec01Report.financial.upiSales, 225);
    assert.equal(
      dec01Report.monthlySales.find((m) => m.month === '2026-12')?.sales,
      225
    );
  });

  test('27. Batch 4.2 Real PostgreSQL Pool: Multi-Connection UTC Enforcement, DEFAULT now() & Drizzle Round-Trip', async (t) => {
    if (!process.env['SQL_HOST'] || !process.env['SQL_DB_NAME'] || !process.env['SQL_USER']) {
      t.skip('Real PostgreSQL connection environment variables not set');
      return;
    }

    const { Pool } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { pgTable, serial, text, timestamp } = await import('drizzle-orm/pg-core');
    const { buildPostgresPoolConfig } = await import('../src/db/index.ts');

    const prevPgtz = process.env['PGTZ'];
    const prevPgOptions = process.env['PGOPTIONS'];
    process.env['PGTZ'] = 'Asia/Kolkata';
    process.env['PGOPTIONS'] = '-c TimeZone=America/New_York';

    const realPool = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 3 }));
    try {
      // 1 & 2. Open 3 simultaneous connections from the production pool config and verify each uses UTC
      const clients = await Promise.all([
        realPool.connect(),
        realPool.connect(),
        realPool.connect(),
      ]);
      try {
        const checks = await Promise.all(
          clients.map((c) =>
            c.query<{ tz: string; pid: number }>(
              "SELECT current_setting('TIMEZONE') AS tz, pg_backend_pid() AS pid"
            )
          )
        );
        const tzs = checks.map((r) => r.rows[0]?.tz);
        const pids = new Set(checks.map((r) => r.rows[0]?.pid));
        assert.deepEqual(tzs, ['UTC', 'UTC', 'UTC']);
        assert.equal(pids.size, 3, 'Expected 3 distinct physical backend connections in pool');
      } finally {
        clients.forEach((c) => c.release());
      }

      // 3, 4, 5, 6. Rolled-back TEMP TABLE test on real PostgreSQL pooled connection via Drizzle
      const tempTable = pgTable('_b42_real_pg_tz_probe', {
        id: serial('id').primaryKey(),
        label: text('label').notNull(),
        defaultTs: timestamp('default_ts').notNull().defaultNow(),
        explicitTs: timestamp('explicit_ts'),
      });

      const workClient = await realPool.connect();
      try {
        await workClient.query('BEGIN');
        await workClient.query(
          'CREATE TEMP TABLE "_b42_real_pg_tz_probe" (id SERIAL PRIMARY KEY, label TEXT NOT NULL, default_ts TIMESTAMP NOT NULL DEFAULT now(), explicit_ts TIMESTAMP) ON COMMIT DROP'
        );

        const clientDb = drizzle(workClient);
        const beforeMs = Date.now();
        const explicitUtc = new Date('2026-04-30T19:00:00.000Z'); // 2026-05-01 00:30 IST
        const [inserted] = await clientDb
          .insert(tempTable)
          .values({
            label: 'real-pg-utc-check',
            explicitTs: explicitUtc,
          })
          .returning();
        const afterMs = Date.now();

        // Check raw wall-clock string on real PostgreSQL
        const rawRes = await workClient.query<{
          default_ts_text: string;
          explicit_ts_text: string;
          default_ist_date: string;
          explicit_ist_date: string;
        }>(
          `SELECT default_ts::text AS default_ts_text,
                  explicit_ts::text AS explicit_ts_text,
                  to_char((default_ts AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS default_ist_date,
                  to_char((explicit_ts AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS explicit_ist_date
             FROM "_b42_real_pg_tz_probe"
            WHERE id = $1`,
          [inserted.id]
        );

        const rawRow = rawRes.rows[0];
        const storedDefaultUtcMs = Date.parse(rawRow.default_ts_text.replace(' ', 'T') + 'Z');
        assert.ok(
          storedDefaultUtcMs >= beforeMs - 10_000 && storedDefaultUtcMs <= afterMs + 10_000,
          `Expected real PostgreSQL DEFAULT now() "${rawRow.default_ts_text}" to match UTC window`
        );
        assert.ok(rawRow.explicit_ts_text.startsWith('2026-04-30 19:00:00'));
        assert.equal(rawRow.explicit_ist_date, '2026-05-01');
        assert.equal(rawRow.default_ist_date, todayIsoDate(new Date(storedDefaultUtcMs)));

        // Drizzle read-back consistency
        const [selected] = await clientDb
          .select()
          .from(tempTable)
          .where(eq(tempTable.id, inserted.id));
        assert.ok(selected.defaultTs instanceof Date);
        assert.ok(Math.abs(selected.defaultTs.getTime() - storedDefaultUtcMs) < 10);
        assert.equal(selected.explicitTs?.toISOString(), '2026-04-30T19:00:00.000Z');
        assert.equal(toIstDateStr(selected.defaultTs), rawRow.default_ist_date);
        assert.equal(toIstDateStr(selected.explicitTs!), '2026-05-01');

        await workClient.query('ROLLBACK');
      } finally {
        workClient.release();
      }
    } finally {
      await realPool.end();
      if (prevPgtz === undefined) delete process.env['PGTZ'];
      else process.env['PGTZ'] = prevPgtz;
      if (prevPgOptions === undefined) delete process.env['PGOPTIONS'];
      else process.env['PGOPTIONS'] = prevPgOptions;
    }
  });

  test('28. Batch 5 Audit History: Export & Restore Preserve >2,000 Audit Log Rows Without Truncation', async () => {
    // Seed > 2,000 audit_logs rows so we exceed the legacy 2,000-row cap
    const batchSize = 550;
    const totalToInsert = 2200;
    const baseMs = Date.UTC(2026, 0, 1, 10, 0, 0);

    for (let offset = 0; offset < totalToInsert; offset += batchSize) {
      const chunk = [];
      const limit = Math.min(batchSize, totalToInsert - offset);
      for (let i = 0; i < limit; i += 1) {
        const seq = offset + i + 1;
        chunk.push({
          userId: null,
          userEmail: `audit${seq % 5}@cocoshop.in`,
          action: 'BATCH5_AUDIT_PROBE',
          entityType: 'audit_probe',
          entityId: String(seq),
          details: JSON.stringify({ seq, note: `audit-entry-${seq}` }),
          oldValues: '',
          newValues: '',
          reason: `Bulk audit probe ${seq}`,
          createdAt: new Date(baseMs + seq * 1000),
        });
      }
      await db.insert(auditLogs).values(chunk);
    }

    const totalAuditRows = await db.select().from(auditLogs);
    assert.ok(totalAuditRows.length >= 2200);

    // 1. Live export /api/backup must include ALL audit_logs rows without a 2,000 cap
    const liveExportRes = await api('/api/backup', { token: 'token-admin' });
    assert.equal(liveExportRes.status, 200);
    const liveAuditRows = liveExportRes.json.data.auditLogs as Array<Record<string, any>>;
    assert.ok(liveAuditRows.length >= totalAuditRows.length);
    assert.equal(liveExportRes.json.rowCounts.auditLogs, liveAuditRows.length);

    // 2. Saved server backup file must include ALL audit_logs rows + verify checksum
    const runRes = await api('/api/backups/run', { method: 'POST', token: 'token-admin' });
    assert.equal(runRes.status, 201);
    const fullBackupId = runRes.json.backup.id as number;
    const fullBackupFile = runRes.json.backup.fileName as string;
    createdBackupFiles.push(fullBackupFile);

    const verified = await verifyBackupFileById(fullBackupId);
    assert.equal(verified.checksumValid, true);
    assert.equal(verified.integrityValid, true);
    const exportedAudits = verified.payload.data.auditLogs;
    assert.ok(exportedAudits.length >= 2200);
    assert.equal(verified.payload.rowCounts.auditLogs, exportedAudits.length);

    // Verify earliest & latest audit details and IDs are preserved
    const firstProbe = exportedAudits.find((r) => r.entityId === '1' && r.action === 'BATCH5_AUDIT_PROBE');
    const lastProbe = exportedAudits.find(
      (r) => r.entityId === String(totalToInsert) && r.action === 'BATCH5_AUDIT_PROBE'
    );
    assert.ok(firstProbe);
    assert.ok(lastProbe);
    assert.equal(firstProbe.userEmail, 'audit1@cocoshop.in');
    assert.equal(lastProbe.reason, `Bulk audit probe ${totalToInsert}`);

    // 3. Full isolated schema restore preserves >2,000 audit_logs rows and serial sequence
    await createIsolatedSchema(RESTORE_SCHEMA);
    const restoredCounts = await restoreBackupIntoIsolatedSchema(
      verified.payload,
      RESTORE_SCHEMA,
      pool
    );
    assert.equal(restoredCounts.auditLogs, exportedAudits.length);

    const restoreCheck = await pool.query<{ total: string; max_id: string }>(
      `SELECT COUNT(*)::text AS total, MAX(id)::text AS max_id FROM "${RESTORE_SCHEMA}"."audit_logs"`
    );
    assert.equal(Number(restoreCheck.rows[0].total), exportedAudits.length);
    const maxIdBeforeInsert = Number(restoreCheck.rows[0].max_id);

    const seqInsert = await pool.query<{ id: number }>(
      `INSERT INTO "${RESTORE_SCHEMA}"."audit_logs" (user_email, action, entity_type) VALUES ('seq@cocoshop.in', 'SEQ_TEST', 'system') RETURNING id`
    );
    assert.equal(seqInsert.rows[0].id, maxIdBeforeInsert + 1);

    // Clean up bulk probe rows so later tests stay compact
    await db.delete(auditLogs).where(eq(auditLogs.action, 'BATCH5_AUDIT_PROBE'));
  });

  test('29. Batch 5 Protection: Atomic Last-Verified Backup Guard Across Concurrent Deletes, Corrupt Candidates & Pruning', async () => {
    // Isolate backup_logs for deterministic verification of protection edge cases
    const priorLogs = await db.select().from(backupLogs);
    for (const row of priorLogs) {
      if (row.fileName) {
        await fs.unlink(resolveSafeBackupPath(row.fileName)).catch(() => undefined);
      }
    }
    await db.delete(backupLogs);

    const b1 = await createDatabaseBackup({
      backupType: 'manual',
      triggeredByUserId: 1,
      triggeredByEmail: 'owner@cocoshop.in',
    });
    createdBackupFiles.push(b1.backupLog.fileName);

    const b2 = await createDatabaseBackup({
      backupType: 'manual',
      triggeredByUserId: 1,
      triggeredByEmail: 'owner@cocoshop.in',
    });
    createdBackupFiles.push(b2.backupLog.fileName);

    // 1. Deleting an older verified backup while a newer verified backup exists succeeds
    const delOlder = await api(`/api/backups/${b1.backupLog.id}`, {
      method: 'DELETE',
      token: 'token-admin',
    });
    assert.equal(delOlder.status, 200);

    // 2. Deleting the last remaining verified backup fails safely and preserves the file + DB row
    const delOnly = await api(`/api/backups/${b2.backupLog.id}`, {
      method: 'DELETE',
      token: 'token-admin',
    });
    assert.equal(delOnly.status, 400);
    assert.equal(delOnly.json.code, 'LAST_VERIFIED_BACKUP_PROTECTED');
    assert.ok((await fs.stat(resolveSafeBackupPath(b2.backupLog.fileName))).size > 0);

    // 3. Failed and corrupted backups MUST NOT count as valid backups protecting deletion of the only good backup
    const corruptName = `coco-backup-2026-12-17T23-59-01-000Z-corrupt.json`;
    createdBackupFiles.push(corruptName);
    await fs.writeFile(resolveSafeBackupPath(corruptName), JSON.stringify({ corrupt: true }), 'utf8');
    const [corruptRow] = await db
      .insert(backupLogs)
      .values({
        backupType: 'manual',
        status: 'success',
        fileName: corruptName,
        checksumSha256: '0'.repeat(64),
        sizeBytes: 16,
        rowCounts: '{}',
        retentionDays: 90,
      })
      .returning();

    const [failedRow] = await db
      .insert(backupLogs)
      .values({
        backupType: 'scheduled',
        status: 'failed',
        fileName: 'coco-backup-2026-12-17T23-59-02-000Z-failed.json',
        checksumSha256: '',
        sizeBytes: 0,
        rowCounts: '{}',
        retentionDays: 90,
        errorMessage: 'Simulated failed snapshot',
      })
      .returning();

    const delProtectedAgainstCorrupt = await api(`/api/backups/${b2.backupLog.id}`, {
      method: 'DELETE',
      token: 'token-admin',
    });
    assert.equal(delProtectedAgainstCorrupt.status, 400);
    assert.equal(delProtectedAgainstCorrupt.json.code, 'LAST_VERIFIED_BACKUP_PROTECTED');
    assert.ok((await fs.stat(resolveSafeBackupPath(b2.backupLog.fileName))).size > 0);

    // Clean up synthetic corrupt/failed rows before concurrent delete test
    await db.delete(backupLogs).where(eq(backupLogs.id, corruptRow.id));
    await db.delete(backupLogs).where(eq(backupLogs.id, failedRow.id));

    // 4. Concurrent delete race: 2 verified backups deleted concurrently -> at most 1 succeeds, 1 verified stays intact
    const b3 = await createDatabaseBackup({
      backupType: 'manual',
      triggeredByUserId: 1,
      triggeredByEmail: 'owner@cocoshop.in',
    });
    createdBackupFiles.push(b3.backupLog.fileName);

    const [concDelA, concDelB] = await Promise.all([
      api(`/api/backups/${b2.backupLog.id}`, { method: 'DELETE', token: 'token-admin' }),
      api(`/api/backups/${b3.backupLog.id}`, { method: 'DELETE', token: 'token-admin' }),
    ]);
    const sortedStatuses = [concDelA.status, concDelB.status].sort((a, b) => a - b);
    assert.deepEqual(sortedStatuses, [200, 400]);

    const remainingRows = await db.select().from(backupLogs).where(eq(backupLogs.status, 'success'));
    assert.equal(remainingRows.length, 1);
    const survivor = remainingRows[0];
    assert.ok((await fs.stat(resolveSafeBackupPath(survivor.fileName))).size > 0);

    // 5. Retention pruning protects the latest genuinely verified backup even if older than retention window,
    //    and does NOT protect a newer corrupt file just by filename/mtime!
    const oldMtime = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    await fs.utimes(resolveSafeBackupPath(survivor.fileName), oldMtime, oldMtime);

    const expiredDummyName = 'coco-backup-2020-01-01T00-00-00-000Z-expired.json';
    createdBackupFiles.push(expiredDummyName);
    await fs.writeFile(resolveSafeBackupPath(expiredDummyName), '{}', 'utf8');
    await fs.utimes(resolveSafeBackupPath(expiredDummyName), oldMtime, oldMtime);

    const pruneOut = await pruneExpiredBackupsDetailed(90);
    assert.ok(pruneOut.localPruned >= 1);
    await assert.rejects(() => fs.stat(resolveSafeBackupPath(expiredDummyName)));
    assert.ok((await fs.stat(resolveSafeBackupPath(survivor.fileName))).size > 0);
  });

  test('30. Batch 5 Cloud Efficiency: Zero Duplicate Supabase List Requests on Settings, Backups, Pruning & Delete (Local HTTP Test Double)', async () => {
    const cloudBucketName = 'coco-smart-store-backups';
    const cloudObjects = new Map<string, { buffer: Buffer; createdAt: string }>();
    let fullListRequestCount = 0;
    let searchListRequestCount = 0;

    const mockServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);

        if (req.method === 'GET' && pathname === `/storage/v1/bucket/${cloudBucketName}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cloudBucketName, name: cloudBucketName, public: false }));
          return;
        }

        if (req.method === 'POST' && pathname === `/storage/v1/object/list/${cloudBucketName}`) {
          let search = '';
          let limit = 100;
          let offset = 0;
          try {
            const parsed = JSON.parse(bodyBuf.toString('utf8')) as {
              search?: string;
              limit?: number;
              offset?: number;
            };
            search = parsed.search || '';
            if (typeof parsed.limit === 'number' && parsed.limit > 0) limit = parsed.limit;
            if (typeof parsed.offset === 'number' && parsed.offset >= 0) offset = parsed.offset;
          } catch {
            search = '';
          }
          if (search) searchListRequestCount += 1;
          else fullListRequestCount += 1;

          const filtered = [...cloudObjects.entries()]
            .filter(([name]) => (!search ? true : name.includes(search)))
            .sort((a, b) => b[1].createdAt.localeCompare(a[1].createdAt));

          const page = filtered.slice(offset, offset + limit).map(([name, entry]) => ({
            name,
            id: name,
            created_at: entry.createdAt,
            updated_at: entry.createdAt,
            metadata: { size: entry.buffer.byteLength, mimetype: 'application/json' },
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(page));
          return;
        }

        if (req.method === 'DELETE' && pathname === `/storage/v1/object/${cloudBucketName}`) {
          const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefixes?: string[] };
          const removed: Array<{ name: string }> = [];
          for (const key of parsed.prefixes ?? []) {
            if (cloudObjects.delete(key)) removed.push({ name: key });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(removed));
          return;
        }

        const objPrefix = `/storage/v1/object/${cloudBucketName}/`;
        if (req.method === 'POST' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          cloudObjects.set(objectName, { buffer: bodyBuf, createdAt: new Date().toISOString() });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Key: `${cloudBucketName}/${objectName}` }));
          return;
        }

        if (req.method === 'GET' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          const found = cloudObjects.get(objectName);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': String(found.buffer.byteLength),
          });
          res.end(found.buffer);
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unhandled route' }));
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    const mockUrl = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const prevUrl = process.env['SUPABASE_URL'];
    const prevKey = process.env['SUPABASE_SECRET_KEY'];
    const prevBucket = process.env['SUPABASE_BACKUP_BUCKET'];

    process.env['SUPABASE_URL'] = mockUrl;
    process.env['SUPABASE_SECRET_KEY'] = 'sb_secret_list_count_test';
    process.env['SUPABASE_BACKUP_BUCKET'] = cloudBucketName;
    resetSupabaseBackupClient();

    try {
      // Seed 125 objects (2 pages at 100 per page) plus 2 real verified backups
      for (let i = 0; i < 125; i += 1) {
        const name = `coco-backup-2026-12-15T00-${String(Math.floor(i / 60)).padStart(2, '0')}-${String(i % 60).padStart(2, '0')}-000Z-p${i}.json`;
        cloudObjects.set(name, {
          buffer: Buffer.from('{}', 'utf8'),
          createdAt: new Date(Date.UTC(2026, 11, 15, 0, Math.floor(i / 60), i % 60)).toISOString(),
        });
      }

      const c1 = await createDatabaseBackup({ backupType: 'manual', triggeredByEmail: 'owner@cocoshop.in' });
      createdBackupFiles.push(c1.backupLog.fileName);
      const c2 = await createDatabaseBackup({ backupType: 'manual', triggeredByEmail: 'owner@cocoshop.in' });
      createdBackupFiles.push(c2.backupLog.fileName);

      // 1. GET /api/settings performs EXACTLY 1 paginated list pass (2 HTTP calls for >100 objects), NOT 2 passes (4 calls)
      fullListRequestCount = 0;
      searchListRequestCount = 0;
      const settingsRes = await api('/api/settings', { token: 'token-admin' });
      assert.equal(settingsRes.status, 200);
      assert.equal(fullListRequestCount, 2);
      assert.equal(searchListRequestCount, 0);
      assert.ok(settingsRes.json.cloudStatus.cloudBackupCount >= 127);

      // 2. GET /api/backups performs EXACTLY 1 paginated list pass (2 HTTP calls)
      fullListRequestCount = 0;
      searchListRequestCount = 0;
      const backupsRes = await api('/api/backups', { token: 'token-admin' });
      assert.equal(backupsRes.status, 200);
      assert.equal(fullListRequestCount, 2);
      assert.equal(searchListRequestCount, 0);

      // 3. Retention pruning performs EXACTLY 1 paginated list pass (2 HTTP calls)
      fullListRequestCount = 0;
      await pruneExpiredBackupsDetailed(90);
      assert.equal(fullListRequestCount, 2);

      // 4. Deleting an eligible older backup performs 0 list calls
      fullListRequestCount = 0;
      const delC1 = await deleteBackupById({
        backupId: c1.backupLog.id,
        triggeredByUserId: 1,
        triggeredByEmail: 'owner@cocoshop.in',
      });
      assert.equal(delC1.deletedBackupId, c1.backupLog.id);
      assert.equal(fullListRequestCount, 0);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      if (prevUrl === undefined) delete process.env['SUPABASE_URL'];
      else process.env['SUPABASE_URL'] = prevUrl;
      if (prevKey === undefined) delete process.env['SUPABASE_SECRET_KEY'];
      else process.env['SUPABASE_SECRET_KEY'] = prevKey;
      if (prevBucket === undefined) delete process.env['SUPABASE_BACKUP_BUCKET'];
      else process.env['SUPABASE_BACKUP_BUCKET'] = prevBucket;
      resetSupabaseBackupClient();
    }
  });

  test('31. Batch 5 Alerting: Scheduled Failure Sanitization, Admin Warning Banner, Staff Isolation & Auto-Clear on Success', async () => {
    // 1. Verify sanitizeBackupErrorMessage strips OS paths, secrets, Bearer tokens, DB URLs, and stack traces
    const sanitized = sanitizeBackupErrorMessage(
      'ENOENT reading /app/applet/backups/coco-backup-2026-12-17T00-00-00-000Z-abc.json with sb_secret_leak123 and Bearer jwt.token.here via postgresql://admin:pw@db.example.com/app\n    at Object.open (/app/applet/src/server/services/backupService.ts:10:5)'
    );
    assert.equal(sanitized.includes('/app/applet/'), false);
    assert.equal(sanitized.includes('sb_secret_leak123'), false);
    assert.equal(sanitized.includes('jwt.token.here'), false);
    assert.equal(sanitized.includes('admin:pw'), false);
    assert.equal(sanitized.includes('at Object.open'), false);
    assert.ok(sanitized.includes('coco-backup-2026-12-17T00-00-00-000Z-abc.json'));
    assert.ok(sanitized.includes('[REDACTED]'));

    // 2. Simulate a scheduled backup cloud failure via local HTTP test double
    const cloudBucketName = 'coco-smart-store-backups';
    let forceCloudFail = true;
    const cloudObjects = new Map<string, { buffer: Buffer; createdAt: string }>();

    const mockServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);
        if (req.method === 'GET' && pathname === `/storage/v1/bucket/${cloudBucketName}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cloudBucketName, name: cloudBucketName, public: false }));
          return;
        }
        if (req.method === 'POST' && pathname === `/storage/v1/object/list/${cloudBucketName}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(
              [...cloudObjects.entries()].map(([name, entry]) => ({
                name,
                id: name,
                created_at: entry.createdAt,
                updated_at: entry.createdAt,
                metadata: { size: entry.buffer.byteLength, mimetype: 'application/json' },
              }))
            )
          );
          return;
        }
        const objPrefix = `/storage/v1/object/${cloudBucketName}/`;
        if (req.method === 'POST' && pathname.startsWith(objPrefix)) {
          if (forceCloudFail) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                statusCode: '500',
                error: 'ServiceUnavailable',
                message: 'Upstream cloud outage with sb_secret_never_leak',
              })
            );
            return;
          }
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          cloudObjects.set(objectName, { buffer: bodyBuf, createdAt: new Date().toISOString() });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Key: `${cloudBucketName}/${objectName}` }));
          return;
        }
        if (req.method === 'GET' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          const found = cloudObjects.get(objectName);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': String(found.buffer.byteLength),
          });
          res.end(found.buffer);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    const mockUrl = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const prevUrl = process.env['SUPABASE_URL'];
    const prevKey = process.env['SUPABASE_SECRET_KEY'];
    const prevBucket = process.env['SUPABASE_BACKUP_BUCKET'];

    process.env['SUPABASE_URL'] = mockUrl;
    process.env['SUPABASE_SECRET_KEY'] = 'sb_secret_never_leak';
    process.env['SUPABASE_BACKUP_BUCKET'] = cloudBucketName;
    resetSupabaseBackupClient();

    try {
      await assert.rejects(() => runScheduledBackupOnce({ force: true }), /CLOUD_BACKUP_FAILED|cloud/i);

      const failedSchedRows = await db
        .select()
        .from(backupLogs)
        .where(and(eq(backupLogs.backupType, 'scheduled'), eq(backupLogs.status, 'cloud_failed')))
        .orderBy(desc(backupLogs.id));
      assert.ok(failedSchedRows.length >= 1);
      const failureLog = failedSchedRows[0];
      if (failureLog.fileName) createdBackupFiles.push(failureLog.fileName);
      assert.equal(failureLog.errorMessage.includes('sb_secret_never_leak'), false);

      // Admin APIs surface scheduledBackupAlert with failure timestamp & sanitized reason
      const [settingsAlertRes, backupsAlertRes, adminHealthRes] = await Promise.all([
        api('/api/settings', { token: 'token-admin' }),
        api('/api/backups', { token: 'token-admin' }),
        api('/api/health/db', { token: 'token-admin' }),
      ]);
      for (const r of [settingsAlertRes, backupsAlertRes, adminHealthRes]) {
        assert.equal(r.status, 200);
        assert.equal(r.json.scheduledBackupAlert.hasActiveFailure, true);
        assert.ok(typeof r.json.scheduledBackupAlert.failedAt === 'string');
        assert.ok(typeof r.json.scheduledBackupAlert.reason === 'string');
        assert.equal(r.json.scheduledBackupAlert.reason.includes('sb_secret_never_leak'), false);
        assert.equal(r.json.scheduledBackupAlert.localBackupRetained, true);
      }

      // Staff strictly sees { status: 'healthy' } on /api/health/db and 403 on settings/backups
      const [staffHealthRes, staffSettingsRes, staffBackupsRes] = await Promise.all([
        api('/api/health/db', { token: 'token-staff-bill' }),
        api('/api/settings', { token: 'token-staff-bill' }),
        api('/api/backups', { token: 'token-staff-bill' }),
      ]);
      assert.equal(staffHealthRes.status, 200);
      assert.deepEqual(staffHealthRes.json, { status: 'healthy' });
      assert.equal(staffSettingsRes.status, 403);
      assert.equal(staffBackupsRes.status, 403);

      // Render ScheduledBackupWarningBanner for Admin vs Staff vs Cleared state
      const React = await import('react');
      const { renderToStaticMarkup } = await import('react-dom/server');
      const { ScheduledBackupWarningBanner } = await import(
        '../src/components/ScheduledBackupWarningBanner.tsx'
      );

      const adminBannerHtml = renderToStaticMarkup(
        React.createElement(ScheduledBackupWarningBanner, {
          alert: settingsAlertRes.json.scheduledBackupAlert,
          isAdmin: true,
          onRetryBackup: () => {},
        })
      );
      assert.ok(adminBannerHtml.includes('Latest Scheduled Backup Failed'));
      assert.ok(adminBannerHtml.includes('Retry Backup Now'));
      assert.ok(adminBannerHtml.includes('Failed at:'));
      assert.equal(adminBannerHtml.includes('sb_secret_never_leak'), false);

      const staffBannerHtml = renderToStaticMarkup(
        React.createElement(ScheduledBackupWarningBanner, {
          alert: settingsAlertRes.json.scheduledBackupAlert,
          isAdmin: false,
          onRetryBackup: () => {},
        })
      );
      assert.equal(staffBannerHtml, '');

      // 3. Recovery: cloud becomes healthy and Admin runs manual retry -> clears active alert while keeping historical failure row
      forceCloudFail = false;
      const retryRes = await api('/api/backups/run', { method: 'POST', token: 'token-admin' });
      assert.equal(retryRes.status, 201);
      createdBackupFiles.push(retryRes.json.backup.fileName);

      const [afterRetrySettings, afterRetryHealth] = await Promise.all([
        api('/api/settings', { token: 'token-admin' }),
        api('/api/health/db', { token: 'token-admin' }),
      ]);
      assert.equal(afterRetrySettings.json.scheduledBackupAlert.hasActiveFailure, false);
      assert.equal(afterRetryHealth.json.scheduledBackupAlert.hasActiveFailure, false);

      const clearedBannerHtml = renderToStaticMarkup(
        React.createElement(ScheduledBackupWarningBanner, {
          alert: afterRetrySettings.json.scheduledBackupAlert,
          isAdmin: true,
          onRetryBackup: () => {},
        })
      );
      assert.equal(clearedBannerHtml, '');

      // Historical scheduled failure log MUST remain preserved
      const preservedFailure = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, failureLog.id));
      assert.equal(preservedFailure.length, 1);
      assert.equal(preservedFailure[0].status, 'cloud_failed');
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      if (prevUrl === undefined) delete process.env['SUPABASE_URL'];
      else process.env['SUPABASE_URL'] = prevUrl;
      if (prevKey === undefined) delete process.env['SUPABASE_SECRET_KEY'];
      else process.env['SUPABASE_SECRET_KEY'] = prevKey;
      if (prevBucket === undefined) delete process.env['SUPABASE_BACKUP_BUCKET'];
      else process.env['SUPABASE_BACKUP_BUCKET'] = prevBucket;
      resetSupabaseBackupClient();
    }
  });

  test('32. Batch 5 Restore Safety: Reject Checksum Mismatch, Invalid JSON, Unsupported Version, RowCount Mismatch & Rollback on Failure', async () => {
    // 1. Create a verified v3 backup snapshot
    const goodRes = await api('/api/backups/run', { method: 'POST', token: 'token-admin' });
    assert.equal(goodRes.status, 201);
    const goodId = goodRes.json.backup.id as number;
    const goodFileName = goodRes.json.backup.fileName as string;
    createdBackupFiles.push(goodFileName);
    const goodPath = resolveSafeBackupPath(goodFileName);
    const originalBuffer = await fs.readFile(goodPath);
    const originalJson = originalBuffer.toString('utf8');
    const originalPayload = JSON.parse(originalJson) as Record<string, any>;
    const originalChecksum = goodRes.json.backup.checksumSha256 as string;

    const countSafetyBackups = async () =>
      (await db.select().from(backupLogs).where(eq(backupLogs.backupType, 'safety'))).length;

    const safetyCountStart = await countSafetyBackups();

    try {
      // A. Checksum mismatch: alter 1 field without updating checksum -> verify fails & restore returns 400 (NO safety backup created)
      const modifiedNotesPayload = JSON.parse(originalJson) as Record<string, any>;
      modifiedNotesPayload.app = 'Tampered Store';
      await fs.writeFile(goodPath, JSON.stringify(modifiedNotesPayload, null, 2), 'utf8');

      const verifyMismatch = await api(`/api/backups/${goodId}/verify-restore`, {
        method: 'POST',
        token: 'token-admin',
      });
      assert.equal(verifyMismatch.status, 200);
      assert.equal(verifyMismatch.json.checksumValid, false);

      const restoreMismatch = await api(`/api/backups/${goodId}/restore`, {
        method: 'POST',
        token: 'token-admin',
        body: { confirmRestore: true, confirmFileName: goodFileName },
      });
      assert.equal(restoreMismatch.status, 400);
      assert.equal(await countSafetyBackups(), safetyCountStart);

      // B. Invalid JSON -> restore rejected (400) before creating safety backup
      await fs.writeFile(goodPath, '{not valid json!!', 'utf8');
      const restoreBadJson = await api(`/api/backups/${goodId}/restore`, {
        method: 'POST',
        token: 'token-admin',
        body: { confirmRestore: true, confirmFileName: goodFileName },
      });
      assert.equal(restoreBadJson.status, 400);
      assert.equal(await countSafetyBackups(), safetyCountStart);

      // C. Unsupported version (version: 2 with valid updated checksum) -> integrityValid: false & restore 400
      const v2Payload = { ...originalPayload, version: 2 };
      const v2Buf = Buffer.from(JSON.stringify(v2Payload, null, 2), 'utf8');
      const v2Hash = crypto.createHash('sha256').update(v2Buf).digest('hex');
      await fs.writeFile(goodPath, v2Buf);
      await db.update(backupLogs).set({ checksumSha256: v2Hash }).where(eq(backupLogs.id, goodId));

      const verifyV2 = await api(`/api/backups/${goodId}/verify-restore`, {
        method: 'POST',
        token: 'token-admin',
      });
      assert.equal(verifyV2.status, 200);
      assert.equal(verifyV2.json.checksumValid, true);
      assert.equal(verifyV2.json.integrityValid, false);
      assert.ok((verifyV2.json.errors as string[]).some((e) => /version/i.test(e)));

      const restoreV2 = await api(`/api/backups/${goodId}/restore`, {
        method: 'POST',
        token: 'token-admin',
        body: { confirmRestore: true, confirmFileName: goodFileName },
      });
      assert.equal(restoreV2.status, 400);
      assert.equal(await countSafetyBackups(), safetyCountStart);

      // D. Incomplete / mismatched rowCounts -> integrityValid: false & restore 400
      const badCountPayload = {
        ...originalPayload,
        version: 3,
        rowCounts: {
          ...(originalPayload.rowCounts as Record<string, number>),
          products: Number(originalPayload.rowCounts.products ?? 0) + 5,
        },
      };
      const badCountBuf = Buffer.from(JSON.stringify(badCountPayload, null, 2), 'utf8');
      const badCountHash = crypto.createHash('sha256').update(badCountBuf).digest('hex');
      await fs.writeFile(goodPath, badCountBuf);
      await db
        .update(backupLogs)
        .set({ checksumSha256: badCountHash })
        .where(eq(backupLogs.id, goodId));

      const verifyBadCount = await api(`/api/backups/${goodId}/verify-restore`, {
        method: 'POST',
        token: 'token-admin',
      });
      assert.equal(verifyBadCount.status, 200);
      assert.equal(verifyBadCount.json.integrityValid, false);
      assert.ok((verifyBadCount.json.errors as string[]).some((e) => /Row count mismatch/i.test(e)));

      const restoreBadCount = await api(`/api/backups/${goodId}/restore`, {
        method: 'POST',
        token: 'token-admin',
        body: { confirmRestore: true, confirmFileName: goodFileName },
      });
      assert.equal(restoreBadCount.status, 400);
      assert.equal(await countSafetyBackups(), safetyCountStart);

      // E. Restore original valid v3 bytes + checksum and test mid-transaction ROLLBACK on isolated schema
      await fs.writeFile(goodPath, originalBuffer);
      await db
        .update(backupLogs)
        .set({ checksumSha256: originalChecksum })
        .where(eq(backupLogs.id, goodId));

      // Seed valid snapshot into RESTORE_SCHEMA first, then simulate mid-restore failure after TRUNCATE
      await createIsolatedSchema(RESTORE_SCHEMA);
      const validPayload = await buildBackupPayload();
      await restoreBackupIntoIsolatedSchema(validPayload, RESTORE_SCHEMA, pool);
      const beforeFailRes = await pool.query<{ prod_count: string; sale_count: string }>(
        `SELECT (SELECT COUNT(*) FROM "${RESTORE_SCHEMA}"."products")::text AS prod_count, (SELECT COUNT(*) FROM "${RESTORE_SCHEMA}"."sales")::text AS sale_count`
      );
      const expectedProdCount = Number(beforeFailRes.rows[0].prod_count);
      const expectedSaleCount = Number(beforeFailRes.rows[0].sale_count);
      assert.ok(expectedProdCount >= 1);

      // Clone payload and break a late table row (auditLogs timestamp invalid) so failure happens AFTER TRUNCATE & early table inserts
      const failingMidRestorePayload = JSON.parse(JSON.stringify(validPayload)) as typeof validPayload;
      assert.ok(failingMidRestorePayload.data.auditLogs.length > 0);
      failingMidRestorePayload.data.auditLogs[0] = {
        ...failingMidRestorePayload.data.auditLogs[0],
        createdAt: 'not-a-valid-timestamp',
      };
      await assert.rejects(
        () => restoreBackupIntoIsolatedSchema(failingMidRestorePayload, RESTORE_SCHEMA, pool),
        /Invalid timestamp value/
      );

      // PostgreSQL ROLLBACK must have preserved every pre-existing row in RESTORE_SCHEMA!
      const afterRollbackRes = await pool.query<{ prod_count: string; sale_count: string }>(
        `SELECT (SELECT COUNT(*) FROM "${RESTORE_SCHEMA}"."products")::text AS prod_count, (SELECT COUNT(*) FROM "${RESTORE_SCHEMA}"."sales")::text AS sale_count`
      );
      assert.equal(Number(afterRollbackRes.rows[0].prod_count), expectedProdCount);
      assert.equal(Number(afterRollbackRes.rows[0].sale_count), expectedSaleCount);

      // F. Full Admin restore via HTTP API creates safety backup first and succeeds
      const restoreOk = await api(`/api/backups/${goodId}/restore`, {
        method: 'POST',
        token: 'token-admin',
        body: { confirmRestore: true, confirmFileName: goodFileName },
      });
      assert.equal(restoreOk.status, 200);
      assert.equal(restoreOk.json.ok, true);
      assert.equal(restoreOk.json.safetyBackup.backupType, 'safety');
      createdBackupFiles.push(restoreOk.json.safetyBackup.fileName);
      assert.equal(await countSafetyBackups(), safetyCountStart + 1);
    } finally {
      await fs.writeFile(goodPath, originalBuffer).catch(() => undefined);
      await db
        .update(backupLogs)
        .set({ checksumSha256: originalChecksum })
        .where(eq(backupLogs.id, goodId))
        .catch(() => undefined);
    }
  });

  test('33. Batch 5.1 Failure Recovery: Partial Cloud/Local Deletion, Post-Delete DB Failure, Restart Recovery & Idempotent Repeat (PGlite + Local HTTP Test Double)', async () => {
    // Isolate backup_logs & configure local HTTP Supabase Storage test double
    const priorLogs = await db.select().from(backupLogs);
    for (const row of priorLogs) {
      if (row.fileName) {
        await fs.unlink(resolveSafeBackupPath(row.fileName)).catch(() => undefined);
      }
    }
    await db.delete(backupLogs);

    const cloudBucketName = 'coco-smart-store-backups';
    const cloudObjects = new Map<string, { buffer: Buffer; createdAt: string }>();
    let failCloudDelete = false;
    let cloudDeleteCallCount = 0;

    const mockServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);
        if (req.method === 'GET' && pathname === `/storage/v1/bucket/${cloudBucketName}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cloudBucketName, name: cloudBucketName, public: false }));
          return;
        }
        if (req.method === 'POST' && pathname === `/storage/v1/object/list/${cloudBucketName}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(
              [...cloudObjects.entries()].map(([name, entry]) => ({
                name,
                id: name,
                created_at: entry.createdAt,
                updated_at: entry.createdAt,
                metadata: { size: entry.buffer.byteLength, mimetype: 'application/json' },
              }))
            )
          );
          return;
        }
        if (req.method === 'DELETE' && pathname === `/storage/v1/object/${cloudBucketName}`) {
          cloudDeleteCallCount += 1;
          if (failCloudDelete) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Simulated Supabase delete outage' }));
            return;
          }
          const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefixes?: string[] };
          const removed: Array<{ name: string }> = [];
          for (const key of parsed.prefixes ?? []) {
            if (cloudObjects.delete(key)) removed.push({ name: key });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(removed));
          return;
        }
        const objPrefix = `/storage/v1/object/${cloudBucketName}/`;
        if (req.method === 'POST' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          cloudObjects.set(objectName, { buffer: bodyBuf, createdAt: new Date().toISOString() });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Key: `${cloudBucketName}/${objectName}` }));
          return;
        }
        if (req.method === 'GET' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          const found = cloudObjects.get(objectName);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': String(found.buffer.byteLength),
          });
          res.end(found.buffer);
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unhandled route' }));
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    const mockUrl = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const prevUrl = process.env['SUPABASE_URL'];
    const prevKey = process.env['SUPABASE_SECRET_KEY'];
    const prevBucket = process.env['SUPABASE_BACKUP_BUCKET'];

    process.env['SUPABASE_URL'] = mockUrl;
    process.env['SUPABASE_SECRET_KEY'] = 'sb_secret_b51_recovery_test';
    process.env['SUPABASE_BACKUP_BUCKET'] = cloudBucketName;
    resetSupabaseBackupClient();

    try {
      // Seed 1 protected anchor backup + 4 target backups for each failure scenario
      const anchor = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'owner@cocoshop.in',
      });
      createdBackupFiles.push(anchor.backupLog.fileName);

      const tCloudOkLocalFail = await createDatabaseBackup({
        backupType: 'scheduled',
        triggeredByUserId: null,
        triggeredByEmail: 'scheduler',
      });
      createdBackupFiles.push(tCloudOkLocalFail.backupLog.fileName);

      const tLocalOkCloudFail = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'owner@cocoshop.in',
      });
      createdBackupFiles.push(tLocalOkCloudFail.backupLog.fileName);

      const tDbFinalizeFail = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'owner@cocoshop.in',
      });
      createdBackupFiles.push(tDbFinalizeFail.backupLog.fileName);

      const tCrashPending = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'owner@cocoshop.in',
      });
      createdBackupFiles.push(tCrashPending.backupLog.fileName);

      // Clean out everything except anchor + our 4 scenario targets so anchor is truly last verified if others leave 'success'
      // Scenario 1: Cloud deletion succeeds, local deletion fails
      let sawCommittedDeletingIntent = false;
      await assert.rejects(
        () =>
          deleteBackupById({
            backupId: tCloudOkLocalFail.backupLog.id,
            triggeredByUserId: 1,
            triggeredByEmail: 'owner@cocoshop.in',
            hooks: {
              afterIntentCommitted: async ({ readCommittedRow }) => {
                // Verify intent is durable in DB BEFORE any external file/cloud deletion
                const rowBeforeExternal = await readCommittedRow();
                assert.equal(rowBeforeExternal?.status, 'deleting');
                assert.equal(cloudObjects.has(tCloudOkLocalFail.backupLog.fileName), true);
                sawCommittedDeletingIntent = true;
              },
              deleteLocal: async () => {
                throw new Error('EACCES: simulated local disk unlink failure');
              },
            },
          }),
        (err: unknown) => {
          const code = (err as { code?: string })?.code;
          assert.equal(code, 'BACKUP_DELETE_PARTIAL');
          return true;
        }
      );
      assert.equal(sawCommittedDeletingIntent, true);
      assert.equal(cloudObjects.has(tCloudOkLocalFail.backupLog.fileName), false);
      assert.ok((await fs.stat(tCloudOkLocalFail.filePath)).size > 0);

      const [partial1Row] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, tCloudOkLocalFail.backupLog.id));
      assert.equal(partial1Row.status, 'delete_partial');
      const partial1Meta = JSON.parse(partial1Row.deletionState) as Record<string, any>;
      assert.equal(partial1Meta.cloudDeleted, true);
      assert.equal(partial1Meta.cloudPending, false);
      assert.equal(partial1Meta.localDeleted, false);
      assert.equal(partial1Meta.localPending, true);

      // Deleting a scheduled backup or having delete_partial must NEVER trigger a false scheduled backup failure alert
      const alertDuringPartial = await api('/api/backups', { token: 'token-admin' });
      assert.equal(alertDuringPartial.status, 200);
      assert.equal(alertDuringPartial.json.scheduledBackupAlert.hasActiveFailure, false);

      // Scenario 2: Retry after partial failure -> skips already-deleted cloud side (0 cloud DELETE calls), removes local copy & finalizes 'deleted'
      cloudDeleteCallCount = 0;
      const retry1Res = await api(`/api/backups/${tCloudOkLocalFail.backupLog.id}`, {
        method: 'DELETE',
        token: 'token-admin',
      });
      assert.equal(retry1Res.status, 200);
      assert.equal(retry1Res.json.ok, true);
      assert.equal(retry1Res.json.status, 'deleted');
      assert.equal(cloudDeleteCallCount, 0, 'Cloud already deleted; retry must not redundantly call Supabase remove');
      await assert.rejects(() => fs.stat(tCloudOkLocalFail.filePath));

      // Scenario 3: Local deletion succeeds, cloud deletion fails -> HTTP DELETE must return 502 (never silent success)
      failCloudDelete = true;
      const localOkCloudFailRes = await api(`/api/backups/${tLocalOkCloudFail.backupLog.id}`, {
        method: 'DELETE',
        token: 'token-admin',
      });
      assert.equal(localOkCloudFailRes.status, 502);
      assert.equal(localOkCloudFailRes.json.code, 'BACKUP_DELETE_PARTIAL');
      await assert.rejects(() => fs.stat(tLocalOkCloudFail.filePath));
      assert.equal(cloudObjects.has(tLocalOkCloudFail.backupLog.fileName), true);

      const [partial2Row] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, tLocalOkCloudFail.backupLog.id));
      assert.equal(partial2Row.status, 'delete_partial');
      const partial2Meta = JSON.parse(partial2Row.deletionState) as Record<string, any>;
      assert.equal(partial2Meta.localDeleted, true);
      assert.equal(partial2Meta.localPending, false);
      assert.equal(partial2Meta.cloudDeleted, false);
      assert.equal(partial2Meta.cloudPending, true);

      // Retry when cloud recovers -> deletes cloud copy, handles already-missing local file idempotently, finalizes 'deleted'
      failCloudDelete = false;
      const retry2Res = await api(`/api/backups/${tLocalOkCloudFail.backupLog.id}`, {
        method: 'DELETE',
        token: 'token-admin',
      });
      assert.equal(retry2Res.status, 200);
      assert.equal(retry2Res.json.status, 'deleted');
      assert.equal(cloudObjects.has(tLocalOkCloudFail.backupLog.fileName), false);

      // Scenario 4: Both external deletions succeed, final DB update fails -> intent 'deleting' remains committed, retry finishes cleanly
      await assert.rejects(
        () =>
          deleteBackupById({
            backupId: tDbFinalizeFail.backupLog.id,
            triggeredByUserId: 1,
            triggeredByEmail: 'owner@cocoshop.in',
            hooks: {
              beforeFinalizeDbUpdate: async () => {
                throw new Error('Simulated DB connection drop on finalize');
              },
            },
          }),
        /Simulated DB connection drop on finalize/
      );
      await assert.rejects(() => fs.stat(tDbFinalizeFail.filePath));
      assert.equal(cloudObjects.has(tDbFinalizeFail.backupLog.fileName), false);

      const [stuckDeletingRow] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, tDbFinalizeFail.backupLog.id));
      assert.equal(stuckDeletingRow.status, 'deleting');

      // Retry after DB recovers -> finishes idempotently without failing on already-absent local/cloud copies
      const retryDbFailRes = await api(`/api/backups/${tDbFinalizeFail.backupLog.id}`, {
        method: 'DELETE',
        token: 'token-admin',
      });
      assert.equal(retryDbFailRes.status, 200);
      assert.equal(retryDbFailRes.json.status, 'deleted');

      // Scenario 5: Application restart while a deletion is 'deleting' pending (both external files still exist or half-cleaned)
      await assert.rejects(
        () =>
          deleteBackupById({
            backupId: tCrashPending.backupLog.id,
            triggeredByUserId: 1,
            triggeredByEmail: 'owner@cocoshop.in',
            hooks: {
              afterIntentCommitted: async () => {
                throw new Error('Simulated process crash after committing deleting intent');
              },
            },
          }),
        /Simulated process crash/
      );
      const [crashedPendingRow] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, tCrashPending.backupLog.id));
      assert.equal(crashedPendingRow.status, 'deleting');

      // CRITICAL CHECK: Partially deleted / pending / deleted backups NEVER count as verified backups protecting the anchor backup!
      const deleteAnchorWhileOnlyPendingRemains = await api(`/api/backups/${anchor.backupLog.id}`, {
        method: 'DELETE',
        token: 'token-admin',
      });
      assert.equal(deleteAnchorWhileOnlyPendingRemains.status, 400);
      assert.equal(deleteAnchorWhileOnlyPendingRemains.json.code, 'LAST_VERIFIED_BACKUP_PROTECTED');
      assert.ok((await fs.stat(anchor.filePath)).size > 0);
      assert.equal(cloudObjects.has(anchor.backupLog.fileName), true);

      // Verify restore/download/verify endpoints refuse 'deleting' backup cleanly
      const verifyPendingRes = await api(`/api/backups/${tCrashPending.backupLog.id}/verify-restore`, {
        method: 'POST',
        token: 'token-admin',
      });
      assert.equal(verifyPendingRes.status, 400);

      // Simulated startup recovery finishes the pending deletion cleanly
      const recoveryRes = await recoverPendingBackupDeletions();
      assert.equal(recoveryRes.attempted, 1);
      assert.deepEqual(recoveryRes.completedIds, [tCrashPending.backupLog.id]);
      assert.equal(recoveryRes.failed.length, 0);
      await assert.rejects(() => fs.stat(tCrashPending.filePath));
      assert.equal(cloudObjects.has(tCrashPending.backupLog.fileName), false);

      // Scenario 6: Repeated deletion request for an already completed deletion is idempotent and performs no external calls
      cloudDeleteCallCount = 0;
      const repeatDeleteRes = await api(`/api/backups/${tCrashPending.backupLog.id}`, {
        method: 'DELETE',
        token: 'token-admin',
      });
      assert.equal(repeatDeleteRes.status, 200);
      assert.equal(repeatDeleteRes.json.ok, true);
      assert.equal(repeatDeleteRes.json.alreadyDeleted, true);
      assert.equal(repeatDeleteRes.json.status, 'deleted');
      assert.equal(cloudDeleteCallCount, 0);

      // Anchor verified backup must still be completely intact
      const anchorStillPresent = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, anchor.backupLog.id));
      assert.equal(anchorStillPresent[0]?.status, 'success');
      assert.ok((await fs.stat(anchor.filePath)).size > 0);
      assert.equal(cloudObjects.has(anchor.backupLog.fileName), true);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      if (prevUrl === undefined) delete process.env['SUPABASE_URL'];
      else process.env['SUPABASE_URL'] = prevUrl;
      if (prevKey === undefined) delete process.env['SUPABASE_SECRET_KEY'];
      else process.env['SUPABASE_SECRET_KEY'] = prevKey;
      if (prevBucket === undefined) delete process.env['SUPABASE_BACKUP_BUCKET'];
      else process.env['SUPABASE_BACKUP_BUCKET'] = prevBucket;
      resetSupabaseBackupClient();
    }
  });

  test('34. Batch 5.1 Safe Retention Pruning: Uses Safe Deletion Workflow, Preserves Partial Failures & Remains Idempotent', async () => {
    const priorLogs = await db.select().from(backupLogs);
    for (const row of priorLogs) {
      if (row.fileName) {
        await fs.unlink(resolveSafeBackupPath(row.fileName)).catch(() => undefined);
      }
    }
    await db.delete(backupLogs);

    const cloudBucketName = 'coco-smart-store-backups';
    const cloudObjects = new Map<string, { buffer: Buffer; createdAt: string }>();
    let failCloudDelete = false;

    const mockServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);
        if (req.method === 'GET' && pathname === `/storage/v1/bucket/${cloudBucketName}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cloudBucketName, name: cloudBucketName, public: false }));
          return;
        }
        if (req.method === 'POST' && pathname === `/storage/v1/object/list/${cloudBucketName}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(
              [...cloudObjects.entries()].map(([name, entry]) => ({
                name,
                id: name,
                created_at: entry.createdAt,
                updated_at: entry.createdAt,
                metadata: { size: entry.buffer.byteLength, mimetype: 'application/json' },
              }))
            )
          );
          return;
        }
        if (req.method === 'DELETE' && pathname === `/storage/v1/object/${cloudBucketName}`) {
          if (failCloudDelete) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Transient cloud prune error' }));
            return;
          }
          const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefixes?: string[] };
          const removed: Array<{ name: string }> = [];
          for (const key of parsed.prefixes ?? []) {
            if (cloudObjects.delete(key)) removed.push({ name: key });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(removed));
          return;
        }
        const objPrefix = `/storage/v1/object/${cloudBucketName}/`;
        if (req.method === 'POST' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          cloudObjects.set(objectName, { buffer: bodyBuf, createdAt: new Date().toISOString() });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Key: `${cloudBucketName}/${objectName}` }));
          return;
        }
        if (req.method === 'GET' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          const found = cloudObjects.get(objectName);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': String(found.buffer.byteLength),
          });
          res.end(found.buffer);
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unhandled route' }));
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    const mockUrl = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const prevUrl = process.env['SUPABASE_URL'];
    const prevKey = process.env['SUPABASE_SECRET_KEY'];
    const prevBucket = process.env['SUPABASE_BACKUP_BUCKET'];

    process.env['SUPABASE_URL'] = mockUrl;
    process.env['SUPABASE_SECRET_KEY'] = 'sb_secret_b51_prune_test';
    process.env['SUPABASE_BACKUP_BUCKET'] = cloudBucketName;
    resetSupabaseBackupClient();

    try {
      const expired = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'owner@cocoshop.in',
      });
      createdBackupFiles.push(expired.backupLog.fileName);

      const latest = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'owner@cocoshop.in',
      });
      createdBackupFiles.push(latest.backupLog.fileName);

      // Age BOTH backups > 120 days -> latest MUST still be protected; expired MUST be pruned safely
      const oldDate = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
      await db
        .update(backupLogs)
        .set({ createdAt: oldDate })
        .where(inArray(backupLogs.id, [expired.backupLog.id, latest.backupLog.id]));
      await fs.utimes(expired.filePath, oldDate, oldDate);
      await fs.utimes(latest.filePath, oldDate, oldDate);
      const expCloud = cloudObjects.get(expired.backupLog.fileName);
      if (expCloud) expCloud.createdAt = oldDate.toISOString();
      const latCloud = cloudObjects.get(latest.backupLog.fileName);
      if (latCloud) latCloud.createdAt = oldDate.toISOString();

      // 1. Fail cloud delete during first prune run -> expired row preserved as 'delete_partial', NOT marked completed
      failCloudDelete = true;
      const firstPrune = await pruneExpiredBackupsDetailed(90);
      assert.equal(firstPrune.failedCount, 1);
      assert.deepEqual(firstPrune.partialBackupIds, [expired.backupLog.id]);
      assert.equal(firstPrune.prunedBackupIds.includes(expired.backupLog.id), false);
      assert.equal(firstPrune.totalPruned, 0);
      assert.equal(cloudObjects.has(expired.backupLog.fileName), true);

      const [partialExpiredRow] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, expired.backupLog.id));
      assert.equal(partialExpiredRow.status, 'delete_partial');
      assert.ok((await fs.stat(latest.filePath)).size > 0);
      assert.equal(cloudObjects.has(latest.backupLog.fileName), true);

      // 2. Cloud recovers -> second prune run completes pending deletion of expired backup & protects latest verified
      failCloudDelete = false;
      const secondPrune = await pruneExpiredBackupsDetailed(90);
      assert.equal(secondPrune.failedCount, 0);
      assert.deepEqual(secondPrune.prunedBackupIds, [expired.backupLog.id]);
      assert.ok(secondPrune.cloudPruned >= 1);
      assert.equal(cloudObjects.has(expired.backupLog.fileName), false);

      const [finalExpiredRow] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, expired.backupLog.id));
      assert.equal(finalExpiredRow.status, 'deleted');
      assert.ok((await fs.stat(latest.filePath)).size > 0);
      assert.equal(cloudObjects.has(latest.backupLog.fileName), true);

      // 3. Repeated prune run is idempotent & preserves last verified backup
      const thirdPrune = await pruneExpiredBackupsDetailed(90);
      assert.equal(thirdPrune.failedCount, 0);
      assert.equal(thirdPrune.totalPruned, 0);
      assert.equal(thirdPrune.prunedBackupIds.length, 0);
      assert.ok((await fs.stat(latest.filePath)).size > 0);
      assert.equal(cloudObjects.has(latest.backupLog.fileName), true);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      if (prevUrl === undefined) delete process.env['SUPABASE_URL'];
      else process.env['SUPABASE_URL'] = prevUrl;
      if (prevKey === undefined) delete process.env['SUPABASE_SECRET_KEY'];
      else process.env['SUPABASE_SECRET_KEY'] = prevKey;
      if (prevBucket === undefined) delete process.env['SUPABASE_BACKUP_BUCKET'];
      else process.env['SUPABASE_BACKUP_BUCKET'] = prevBucket;
      resetSupabaseBackupClient();
    }
  });

  test('35. Batch 5.1 Real PostgreSQL Multi-Connection Lock Serialization, Concurrent Delete Protection & Failure Unlock', async (t) => {
    if (!process.env['SQL_HOST'] || !process.env['SQL_DB_NAME'] || !process.env['SQL_USER']) {
      t.skip('Real PostgreSQL connection environment variables not set');
      return;
    }

    const { Pool } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { buildPostgresPoolConfig } = await import('../src/db/index.ts');
    const { SCHEMA_TABLES_DDL, createAdminTestPool, quoteIdent } = await import('./testDbSetup.ts');

    const REAL_B51_SCHEMA = `coco_b51_real_${Date.now()}`;
    const qSchema = quoteIdent(REAL_B51_SCHEMA);
    const adminPool = createAdminTestPool();

    let schemaCreated = false;
    try {
      const setupClient = await adminPool.connect();
      try {
        await setupClient.query(`CREATE SCHEMA ${qSchema}`);
        schemaCreated = true;
        await setupClient.query('BEGIN');
        await setupClient.query(`SET LOCAL search_path TO ${qSchema}`);
        await setupClient.query(SCHEMA_TABLES_DDL);
        await setupClient.query(
          `INSERT INTO users (uid, email, name, role, permissions, is_active) VALUES ('real-pg-admin', 'realadmin@cocoshop.in', 'Real Admin', 'admin', '{}', true)`
        );
        await setupClient.query('COMMIT');

        const appUser = (process.env['SQL_USER'] ?? '').trim();
        const adminUser = (process.env['SQL_ADMIN_USER'] ?? '').trim();
        if (appUser && appUser !== adminUser) {
          const qApp = quoteIdent(appUser);
          await setupClient.query(`GRANT ALL ON SCHEMA ${qSchema} TO ${qApp}`);
          await setupClient.query(`GRANT ALL ON ALL TABLES IN SCHEMA ${qSchema} TO ${qApp}`);
          await setupClient.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA ${qSchema} TO ${qApp}`);
        }
      } finally {
        setupClient.release();
      }
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code !== '42501') {
        await adminPool.end();
        throw err;
      }
      // Fall through cleanly: SQL_USER lacks CREATE SCHEMA, so run real PostgreSQL
      // multi-connection lock tests using pgSchema: '' (public search_path without mutating any table)
    }

    if (!schemaCreated) {
      await adminPool.end().catch(() => undefined);

      // Run REAL PostgreSQL multi-connection advisory-lock serialization, concurrent 2-backup delete guard,
      // scheduled lock (904218) + mutation lock (904217) coordination, and failure unlock across 2 separate pg.Pool instances
      const poolA = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 3 }));
      const poolB = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 3 }));
      const poolMonitor = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 2 }));

      try {
        let releaseHolderBarrier!: () => void;
        const holderBarrier = new Promise<void>((resolve) => {
          releaseHolderBarrier = resolve;
        });
        let notifyHolderEntered!: () => void;
        const holderEntered = new Promise<void>((resolve) => {
          notifyHolderEntered = resolve;
        });

        const orderLog: string[] = [];
        let poolAPid = 0;
        let poolBPid = 0;
        let poolAEndMs = 0;
        let poolBStartMs = 0;
        let poolBEnteredBeforeRelease = false;

        // 1. Cross-connection mutual exclusion on BACKUP_MUTATION_LOCK_KEY (904217)
        const holderPromise = withCrossInstanceBackupLock(async (ctx) => {
          const pidRes = await ctx.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          poolAPid = Number(pidRes.rows[0]?.pid ?? 0);
          orderLog.push('poolA:entered');
          notifyHolderEntered();
          await holderBarrier;
          poolAEndMs = Date.now();
          orderLog.push('poolA:leaving');
          return 'holder-ok';
        }, poolA);

        await holderEntered;

        const contenderPromise = withCrossInstanceBackupLock(async (ctx) => {
          const pidRes = await ctx.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          poolBPid = Number(pidRes.rows[0]?.pid ?? 0);
          poolBStartMs = Date.now();
          orderLog.push('poolB:entered');
          return 'contender-ok';
        }, poolB);

        // Observe real PostgreSQL pg_locks showing Pool A granted and Pool B blocked waiting on objid 904217
        let sawContentionInPgLocks = false;
        for (let i = 0; i < 40; i += 1) {
          const res = await poolMonitor.query<{ pid: number; granted: boolean }>(
            `SELECT pid, granted FROM pg_locks WHERE locktype = 'advisory' AND objid = $1`,
            [BACKUP_MUTATION_LOCK_KEY]
          );
          const hasGrantedA = res.rows.some((r) => r.pid === poolAPid && r.granted);
          const hasWaitingB = res.rows.some((r) => !r.granted);
          if (hasGrantedA && hasWaitingB) {
            sawContentionInPgLocks = true;
            poolBEnteredBeforeRelease = orderLog.includes('poolB:entered');
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }

        assert.equal(sawContentionInPgLocks, true, 'Expected real PG pg_locks contention on 904217');
        assert.equal(poolBEnteredBeforeRelease, false);

        releaseHolderBarrier();
        const [hRes, cRes] = await Promise.all([holderPromise, contenderPromise]);
        assert.equal(hRes, 'holder-ok');
        assert.equal(cRes, 'contender-ok');
        assert.notEqual(poolAPid, poolBPid);
        assert.ok(poolBStartMs >= poolAEndMs);
        assert.deepEqual(orderLog, ['poolA:entered', 'poolA:leaving', 'poolB:entered']);

        // Confirm clean unlock after success
        const afterSuccessLocks = await poolMonitor.query(
          `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objid = $1`,
          [BACKUP_MUTATION_LOCK_KEY]
        );
        assert.equal(afterSuccessLocks.rows.length, 0);

        // 2. Concurrent deletion race across 2 separate real PG connections protecting the last verified backup
        const stateBackups = [
          { id: 101, verified: true, deleted: false },
          { id: 102, verified: true, deleted: false },
        ];
        const deleteUnderPgLock = (poolInst: InstanceType<typeof Pool>, targetId: number, holdMs = 0) =>
          withCrossInstanceBackupLock(async () => {
            const target = stateBackups.find((b) => b.id === targetId)!;
            if (target.deleted) return 'already_deleted';
            const otherVerified = stateBackups.some((b) => b.id !== targetId && b.verified && !b.deleted);
            if (!otherVerified) {
              throw new Error('LAST_VERIFIED_BACKUP_PROTECTED');
            }
            if (holdMs > 0) {
              await new Promise((r) => setTimeout(r, holdMs));
            }
            target.deleted = true;
            return 'deleted';
          }, poolInst);

        const [dA, dB] = await Promise.all([
          deleteUnderPgLock(poolA, 101, 60).then(
            (v) => ({ ok: true as const, v }),
            (e: unknown) => ({ ok: false as const, e })
          ),
          deleteUnderPgLock(poolB, 102, 0).then(
            (v) => ({ ok: true as const, v }),
            (e: unknown) => ({ ok: false as const, e })
          ),
        ]);
        const successes = [dA, dB].filter((r) => r.ok);
        const failures = [dA, dB].filter((r) => !r.ok);
        assert.equal(successes.length, 1);
        assert.equal(failures.length, 1);
        assert.equal(stateBackups.filter((b) => b.verified && !b.deleted).length, 1);

        // 3. Scheduled backup lock (904218) + mutation lock (904217) + unlock on error across 2 separate PG pools
        let releaseSchedLockBarrier!: () => void;
        const schedLockBarrier = new Promise<void>((resolve) => {
          releaseSchedLockBarrier = resolve;
        });
        let notifySchedInside!: () => void;
        const schedInside = new Promise<void>((resolve) => {
          notifySchedInside = resolve;
        });

        const schedHoldErrPromise = withScheduledAndBackupMutationLocks(async () => {
          notifySchedInside();
          await schedLockBarrier;
          throw new Error('Simulated scheduled failure inside real PG locks');
        }, poolA).catch((err: unknown) => err);

        await schedInside;

        const concurrentSkipRes = await withScheduledAndBackupMutationLocks(async () => {
          return 'should-not-run';
        }, poolB);
        assert.equal(concurrentSkipRes.skippedLock, true);

        releaseSchedLockBarrier();
        const thrownSchedErr = await schedHoldErrPromise;
        assert.ok(thrownSchedErr instanceof Error);

        // Verify BOTH 904218 & 904217 are unlocked after error on real PostgreSQL
        const afterErrLocks = await poolMonitor.query(
          `SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND objid IN ($1, $2)`,
          [SCHEDULED_BACKUP_LOCK_KEY, BACKUP_MUTATION_LOCK_KEY]
        );
        assert.equal(afterErrLocks.rows.length, 0);

        // Pool B immediately acquires 904217 after Pool A's failure
        const recoveredLockRes = await withCrossInstanceBackupLock(async () => 'reacquired-ok', poolB);
        assert.equal(recoveredLockRes, 'reacquired-ok');
      } finally {
        await poolA.end().catch(() => undefined);
        await poolB.end().catch(() => undefined);
        await poolMonitor.end().catch(() => undefined);
      }
      return;
    }

    // Open TWO completely separate real PostgreSQL Pools (simulating two independent app instances)
    // plus a third observer Pool to inspect real pg_locks state.
    const poolA = new Pool(buildPostgresPoolConfig({ pgSchema: REAL_B51_SCHEMA, max: 3 }));
    const poolB = new Pool(buildPostgresPoolConfig({ pgSchema: REAL_B51_SCHEMA, max: 3 }));
    const poolMonitor = new Pool(buildPostgresPoolConfig({ pgSchema: REAL_B51_SCHEMA, max: 2 }));
    const dbA = drizzle(poolA);

    try {
      // Seed 2 real backups using Pool A (local storage mode)
      const b1 = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'realadmin@cocoshop.in',
        targetPool: poolA,
      });
      createdBackupFiles.push(b1.backupLog.fileName);

      const b2 = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'realadmin@cocoshop.in',
        targetPool: poolA,
      });
      createdBackupFiles.push(b2.backupLog.fileName);

      // 1. Cross-connection serialization: Pool A delete holds PG advisory lock 904217 while Pool B create attempts to enter
      let releaseDeleteBarrier!: () => void;
      const deleteBarrier = new Promise<void>((resolve) => {
        releaseDeleteBarrier = resolve;
      });
      let notifyPoolAInCriticalSection!: () => void;
      const poolAInCriticalSection = new Promise<void>((resolve) => {
        notifyPoolAInCriticalSection = resolve;
      });

      const events: string[] = [];
      let deleteEndMs = 0;
      let createStartMs = 0;

      const deletePromise = deleteBackupById({
        backupId: b1.backupLog.id,
        triggeredByUserId: 1,
        triggeredByEmail: 'realadmin@cocoshop.in',
        targetPool: poolA,
        hooks: {
          afterIntentCommitted: async () => {
            events.push('delete:entered');
            notifyPoolAInCriticalSection();
            await deleteBarrier;
            deleteEndMs = Date.now();
            events.push('delete:leaving');
          },
        },
      });

      await poolAInCriticalSection;

      // Launch Pool B backup creation concurrently while Pool A holds PG advisory lock 904217
      let poolBEntered = false;
      const createPromise = createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'realadmin@cocoshop.in',
        targetPool: poolB,
        hooks: {
          afterLockAcquired: async () => {
            poolBEntered = true;
            createStartMs = Date.now();
            events.push('create:entered');
          },
        },
      });

      // Poll pg_locks on real PostgreSQL to observe 1 granted holder + 1 waiting blocker on objid 904217
      let sawRealPgContention = false;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const lockRows = await poolMonitor.query<{ pid: number; granted: boolean }>(
          `SELECT pid, granted FROM pg_locks WHERE locktype = 'advisory' AND objid = $1`,
          [BACKUP_MUTATION_LOCK_KEY]
        );
        const grantedCount = lockRows.rows.filter((r) => r.granted).length;
        const waitingCount = lockRows.rows.filter((r) => !r.granted).length;
        if (grantedCount === 1 && waitingCount >= 1) {
          sawRealPgContention = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.equal(sawRealPgContention, true, 'Expected real pg_locks to show 1 granted + 1 waiting connection on 904217');
      assert.equal(poolBEntered, false, 'Pool B must block on PG advisory lock 904217 until Pool A completes');

      releaseDeleteBarrier();
      const [delRes, createRes] = await Promise.all([deletePromise, createPromise]);
      createdBackupFiles.push(createRes.backupLog.fileName);

      assert.equal(delRes.status, 'deleted');
      assert.ok(createStartMs >= deleteEndMs);
      assert.deepEqual(events, ['delete:entered', 'delete:leaving', 'create:entered']);

      // Verify lock 904217 is completely released in pg_locks after both complete
      const afterLocks = await poolMonitor.query(
        `SELECT pid, granted FROM pg_locks WHERE locktype = 'advisory' AND objid = $1`,
        [BACKUP_MUTATION_LOCK_KEY]
      );
      assert.equal(afterLocks.rows.length, 0);

      // 2. Two separate PostgreSQL connections concurrently attempting to delete the remaining 2 verified backups (b2 & createRes)
      //    -> ONLY ONE succeeds; the last remaining verified backup MUST remain intact!
      let releaseRaceBarrier!: () => void;
      const raceBarrier = new Promise<void>((resolve) => {
        releaseRaceBarrier = resolve;
      });
      let notifyRaceHolderReady!: () => void;
      const raceHolderReady = new Promise<void>((resolve) => {
        notifyRaceHolderReady = resolve;
      });

      const raceDelA = deleteBackupById({
        backupId: b2.backupLog.id,
        triggeredByUserId: 1,
        triggeredByEmail: 'realadmin@cocoshop.in',
        targetPool: poolA,
        hooks: {
          afterIntentCommitted: async () => {
            notifyRaceHolderReady();
            await raceBarrier;
          },
        },
      });

      await raceHolderReady;
      const raceDelB = deleteBackupById({
        backupId: createRes.backupLog.id,
        triggeredByUserId: 1,
        triggeredByEmail: 'realadmin@cocoshop.in',
        targetPool: poolB,
      }).then(
        (val) => ({ ok: true as const, val }),
        (err: unknown) => ({ ok: false as const, err })
      );

      // Give Pool B a moment to queue on real PG advisory lock 904217 before releasing Pool A
      await new Promise((r) => setTimeout(r, 80));
      releaseRaceBarrier();

      const [resRaceA, resRaceB] = await Promise.all([raceDelA, raceDelB]);
      assert.equal(resRaceA.status, 'deleted');
      assert.equal(resRaceB.ok, false);
      assert.equal(
        (resRaceB.err as { code?: string })?.code,
        'LAST_VERIFIED_BACKUP_PROTECTED'
      );

      const remainingSuccess = await dbA
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.status, 'success'));
      assert.equal(remainingSuccess.length, 1);
      assert.equal(remainingSuccess[0].id, createRes.backupLog.id);
      assert.ok((await fs.stat(createRes.filePath)).size > 0);

      // 3. Scheduled backup lock 904218 + mutation lock 904217 across 2 separate pools + clean unlock on failure
      let releaseSchedBarrier!: () => void;
      const schedBarrier = new Promise<void>((resolve) => {
        releaseSchedBarrier = resolve;
      });
      let notifySchedEntered!: () => void;
      const schedEntered = new Promise<void>((resolve) => {
        notifySchedEntered = resolve;
      });

      const schedFailPromise = runScheduledBackupOnce({
        force: true,
        targetPool: poolA,
        hooks: {
          afterLockAcquired: async () => {
            notifySchedEntered();
            await schedBarrier;
            throw new Error('Simulated scheduled failure inside lock');
          },
        },
      }).catch((err: unknown) => err);

      await schedEntered;

      // Second independent pool immediately skips because pg_try_advisory_lock(904218) is non-blocking
      const concurrentSched = await runScheduledBackupOnce({
        force: true,
        targetPool: poolB,
      });
      assert.equal(concurrentSched.skipped, true);
      assert.equal(concurrentSched.reason, 'lock_held_by_another_instance');

      releaseSchedBarrier();
      const schedErr = await schedFailPromise;
      assert.ok(schedErr instanceof Error);

      // Both 904218 & 904217 MUST be released even after failure inside the critical section
      const leftoverLocks = await poolMonitor.query(
        `SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND objid IN ($1, $2)`,
        [SCHEDULED_BACKUP_LOCK_KEY, BACKUP_MUTATION_LOCK_KEY]
      );
      assert.equal(leftoverLocks.rows.length, 0);

      // Subsequent backup on Pool B acquires 904217 immediately and succeeds
      const postFailureCreate = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByUserId: 1,
        triggeredByEmail: 'realadmin@cocoshop.in',
        targetPool: poolB,
      });
      createdBackupFiles.push(postFailureCreate.backupLog.fileName);
      assert.equal(postFailureCreate.backupLog.status, 'success');
    } finally {
      await poolA.end().catch(() => undefined);
      await poolB.end().catch(() => undefined);
      await poolMonitor.end().catch(() => undefined);
      if (schemaCreated) {
        await adminPool.query(`DROP SCHEMA IF EXISTS ${qSchema} CASCADE`).catch(() => undefined);
      }
      await adminPool.end().catch(() => undefined);
    }
  });

  test('36. Batch 5.2 Real PostgreSQL Advisory Lock Isolation: Non-Collision Between Admin Protection & Scheduled Backup Locks', async (t) => {
    // 0. Always verify centralized advisory lock key invariants first
    assert.deepEqual(ADVISORY_LOCK_KEYS, {
      ADMIN_BOOTSTRAP: 904215,
      BACKUP_MUTATION: 904217,
      SCHEDULED_BACKUP: 904218,
      LAST_ACTIVE_ADMIN: 904219,
      CASH_CLOSING: 904220,
    });
    assert.equal(ADMIN_BOOTSTRAP_LOCK_KEY, 904215);
    assert.equal(BACKUP_MUTATION_LOCK_KEY, 904217);
    assert.equal(SCHEDULED_BACKUP_LOCK_KEY, 904218);
    assert.equal(LAST_ACTIVE_ADMIN_LOCK_KEY, 904219);
    assert.equal(CASH_CLOSING_LOCK_KEY, 904220);
    const keyValues = Object.values(ADVISORY_LOCK_KEYS);
    assert.equal(new Set(keyValues).size, keyValues.length, 'All advisory lock keys must be unique');
    assert.equal(keyValues.includes(904216 as never), false, 'Legacy colliding lock key 904216 must stay retired');
    assert.notEqual(SCHEDULED_BACKUP_LOCK_KEY, LAST_ACTIVE_ADMIN_LOCK_KEY);

    if (!process.env['SQL_HOST'] || !process.env['SQL_DB_NAME'] || !process.env['SQL_USER']) {
      t.skip('Real PostgreSQL connection environment variables not set');
      return;
    }

    const { Pool } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { sql: drizzleSql } = await import('drizzle-orm');
    const { buildPostgresPoolConfig } = await import('../src/db/index.ts');

    const ALL_LOCK_KEYS = [
      ADMIN_BOOTSTRAP_LOCK_KEY,
      BACKUP_MUTATION_LOCK_KEY,
      SCHEDULED_BACKUP_LOCK_KEY,
      LAST_ACTIVE_ADMIN_LOCK_KEY,
    ];

    const poolAdmin = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 3 }));
    const poolSched = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 3 }));
    const poolSched2 = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 2 }));
    const poolBackup = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 2 }));
    const poolMonitor = new Pool(buildPostgresPoolConfig({ pgSchema: '', max: 2 }));
    const dbAdmin = drizzle(poolAdmin);

    const queryHeldLocks = async () => {
      const res = await poolMonitor.query<{ pid: number; objid: number; granted: boolean }>(
        `SELECT pid, objid, granted FROM pg_locks WHERE locktype = 'advisory' AND objid = ANY($1::int[]) ORDER BY objid, pid`,
        [ALL_LOCK_KEYS]
      );
      return res.rows.map((r) => ({
        pid: Number(r.pid),
        objid: Number(r.objid),
        granted: Boolean(r.granted),
      }));
    };

    let releaseAdminLockHold: (() => void) | undefined;
    let releaseSchedHold: (() => void) | undefined;
    let releaseBackupHold: (() => void) | undefined;

    try {
      // 1. Admin protection transaction (904219) does NOT block Scheduled Backup (904218 -> 904217)
      const adminLockHold = new Promise<void>((resolve) => {
        releaseAdminLockHold = resolve;
      });
      let notifyAdminLockAcquired!: () => void;
      const adminLockAcquired = new Promise<void>((resolve) => {
        notifyAdminLockAcquired = resolve;
      });

      const eventsA: string[] = [];
      const adminProtectionPromise = updateUserAccessRecord({
        actorId: 1,
        actorEmail: 'owner@cocoshop.in',
        targetUserId: -999999, // Safe non-existent ID: exercises settings.ts lock & rolls back 404 without mutating public.users
        role: 'staff',
        dbExecutor: dbAdmin,
        hooks: {
          afterLockAcquired: async () => {
            eventsA.push('admin:904219-acquired');
            notifyAdminLockAcquired();
            await adminLockHold;
            eventsA.push('admin:releasing');
          },
        },
      }).catch((err: unknown) => err);

      await adminLockAcquired;

      const locksDuringAdminHold = await queryHeldLocks();
      assert.ok(
        locksDuringAdminHold.some((l) => l.objid === LAST_ACTIVE_ADMIN_LOCK_KEY && l.granted),
        'Expected real pg_locks to show 904219 granted during updateUserAccessRecord'
      );

      // Run scheduled backup locking concurrently on independent poolSched while poolAdmin holds 904219
      let coexistingLocksSnapshot: Array<{ pid: number; objid: number; granted: boolean }> = [];
      const schedDuringAdminRes = await withScheduledAndBackupMutationLocks(async () => {
        eventsA.push('sched:904218+904217-acquired');
        coexistingLocksSnapshot = await queryHeldLocks();
        return 'sched-completed-first';
      }, poolSched);

      assert.equal(schedDuringAdminRes.skippedLock, false);
      if (!schedDuringAdminRes.skippedLock) {
        assert.equal(schedDuringAdminRes.value, 'sched-completed-first');
      }
      assert.ok(
        coexistingLocksSnapshot.some((l) => l.objid === LAST_ACTIVE_ADMIN_LOCK_KEY && l.granted),
        '904219 must remain granted while scheduled backup runs'
      );
      assert.ok(
        coexistingLocksSnapshot.some((l) => l.objid === SCHEDULED_BACKUP_LOCK_KEY && l.granted),
        '904218 must be granted without being blocked by 904219'
      );
      assert.ok(
        coexistingLocksSnapshot.some((l) => l.objid === BACKUP_MUTATION_LOCK_KEY && l.granted),
        '904217 must be granted without being blocked by 904219'
      );
      assert.equal(
        coexistingLocksSnapshot.some((l) => !l.granted),
        false,
        'Zero waiting locks expected between 904219 and 904218/904217'
      );

      releaseAdminLockHold();
      const adminErr = await adminProtectionPromise;
      assert.equal((adminErr as { status?: number })?.status, 404);
      assert.deepEqual(eventsA, [
        'admin:904219-acquired',
        'sched:904218+904217-acquired',
        'admin:releasing',
      ]);
      assert.equal((await queryHeldLocks()).length, 0);

      // 2. Scheduled Backup locks (904218 + 904217) do NOT block Admin protection transaction (904219)
      const schedHold = new Promise<void>((resolve) => {
        releaseSchedHold = resolve;
      });
      let notifySchedHeld!: () => void;
      const schedHeld = new Promise<void>((resolve) => {
        notifySchedHeld = resolve;
      });

      const eventsB: string[] = [];
      const schedHoldPromise = withScheduledAndBackupMutationLocks(async () => {
        eventsB.push('sched:904218+904217-acquired');
        notifySchedHeld();
        await schedHold;
        eventsB.push('sched:releasing');
        return 'sched-done';
      }, poolSched);

      await schedHeld;

      // Also verify case 3: concurrent scheduled backup on poolSched2 skips immediately due to 904218
      const secondSchedAttempt = await withScheduledAndBackupMutationLocks(async () => {
        throw new Error('Second scheduled backup instance must not enter critical section');
      }, poolSched2);
      assert.equal(secondSchedAttempt.skippedLock, true);

      // Run Admin protection tx (904219) concurrently and let it commit cleanly BEFORE poolSched releases 904218/904217
      let adminCoexistSnapshot: Array<{ pid: number; objid: number; granted: boolean }> = [];
      const adminCommitRes = await dbAdmin.transaction(async (tx) => {
        await tx.execute(
          drizzleSql`SELECT pg_advisory_xact_lock(${drizzleSql.raw(String(LAST_ACTIVE_ADMIN_LOCK_KEY))})`
        );
        eventsB.push('admin:904219-committed');
        adminCoexistSnapshot = await queryHeldLocks();
        return 'admin-committed-first';
      });

      assert.equal(adminCommitRes, 'admin-committed-first');
      assert.ok(adminCoexistSnapshot.some((l) => l.objid === LAST_ACTIVE_ADMIN_LOCK_KEY && l.granted));
      assert.ok(adminCoexistSnapshot.some((l) => l.objid === SCHEDULED_BACKUP_LOCK_KEY && l.granted));
      assert.ok(adminCoexistSnapshot.some((l) => l.objid === BACKUP_MUTATION_LOCK_KEY && l.granted));
      assert.equal(adminCoexistSnapshot.some((l) => !l.granted), false);

      releaseSchedHold();
      const schedHoldOutcome = await schedHoldPromise;
      assert.equal(schedHoldOutcome.skippedLock, false);
      assert.deepEqual(eventsB, [
        'sched:904218+904217-acquired',
        'admin:904219-committed',
        'sched:releasing',
      ]);
      assert.equal((await queryHeldLocks()).length, 0);

      // 4. Backup mutation lock (904217) still serializes across instances while scheduled lock follows 904218 -> 904217 order
      const backupHold = new Promise<void>((resolve) => {
        releaseBackupHold = resolve;
      });
      let notifyBackupHeld!: () => void;
      const backupHeld = new Promise<void>((resolve) => {
        notifyBackupHeld = resolve;
      });
      let schedEnteredAfterBackup = false;

      const backupHoldPromise = withCrossInstanceBackupLock(async () => {
        notifyBackupHeld();
        await backupHold;
        return 'backup-released';
      }, poolBackup);

      await backupHeld;

      const waitingSchedPromise = withScheduledAndBackupMutationLocks(async () => {
        schedEnteredAfterBackup = true;
        return 'sched-after-backup';
      }, poolSched);

      let sawOrderedContention = false;
      for (let i = 0; i < 40; i += 1) {
        const snapshot = await queryHeldLocks();
        const hasGranted904217 = snapshot.some(
          (l) => l.objid === BACKUP_MUTATION_LOCK_KEY && l.granted
        );
        const hasGranted904218 = snapshot.some(
          (l) => l.objid === SCHEDULED_BACKUP_LOCK_KEY && l.granted
        );
        const hasWaiting904217 = snapshot.some(
          (l) => l.objid === BACKUP_MUTATION_LOCK_KEY && !l.granted
        );
        if (hasGranted904217 && hasGranted904218 && hasWaiting904217) {
          sawOrderedContention = true;
          assert.equal(schedEnteredAfterBackup, false);
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(
        sawOrderedContention,
        true,
        'Expected pg_locks to show 904218 granted while waiting for 904217'
      );

      releaseBackupHold();
      const [backupDone, schedDone] = await Promise.all([backupHoldPromise, waitingSchedPromise]);
      assert.equal(backupDone, 'backup-released');
      assert.equal(schedDone.skippedLock, false);
      assert.equal(schedEnteredAfterBackup, true);
      assert.equal((await queryHeldLocks()).length, 0);

      // 5. Verify complete release of ALL lock keys (904215, 904217, 904218, 904219) after both success & failure
      // 5a. Success path for 904215 & 904219 (xact locks) and 904217 & 904218 (session locks)
      await dbAdmin.transaction(async (tx) => {
        await tx.execute(
          drizzleSql`SELECT pg_advisory_xact_lock(${drizzleSql.raw(String(ADMIN_BOOTSTRAP_LOCK_KEY))})`
        );
      });
      await dbAdmin.transaction(async (tx) => {
        await tx.execute(
          drizzleSql`SELECT pg_advisory_xact_lock(${drizzleSql.raw(String(LAST_ACTIVE_ADMIN_LOCK_KEY))})`
        );
      });
      await withCrossInstanceBackupLock(async () => 'ok-904217', poolBackup);
      await withScheduledAndBackupMutationLocks(async () => 'ok-904218-904217', poolSched);
      assert.equal((await queryHeldLocks()).length, 0);

      // 5b. Failure/rollback path for all 4 keys
      await assert.rejects(
        () =>
          dbAdmin.transaction(async (tx) => {
            await tx.execute(
              drizzleSql`SELECT pg_advisory_xact_lock(${drizzleSql.raw(String(ADMIN_BOOTSTRAP_LOCK_KEY))})`
            );
            throw new Error('forced rollback 904215');
          }),
        /forced rollback 904215/
      );
      await assert.rejects(
        () =>
          dbAdmin.transaction(async (tx) => {
            await tx.execute(
              drizzleSql`SELECT pg_advisory_xact_lock(${drizzleSql.raw(String(LAST_ACTIVE_ADMIN_LOCK_KEY))})`
            );
            throw new Error('forced rollback 904219');
          }),
        /forced rollback 904219/
      );
      await assert.rejects(
        () =>
          withCrossInstanceBackupLock(async () => {
            throw new Error('forced failure 904217');
          }, poolBackup),
        /forced failure 904217/
      );
      await assert.rejects(
        () =>
          withScheduledAndBackupMutationLocks(async () => {
            throw new Error('forced failure 904218+904217');
          }, poolSched),
        /forced failure 904218\+904217/
      );

      // Zero advisory locks remain held in pg_locks across all 4 keys, and every key can be re-acquired immediately
      assert.equal((await queryHeldLocks()).length, 0);

      const reacquiredClient = await poolMonitor.connect();
      try {
        for (const key of ALL_LOCK_KEYS) {
          const tryRes = await reacquiredClient.query<{ ok: boolean }>(
            'SELECT pg_try_advisory_lock($1) AS ok',
            [key]
          );
          assert.equal(tryRes.rows[0]?.ok, true, `Expected lock key ${key} to be cleanly re-acquirable`);
          await reacquiredClient.query('SELECT pg_advisory_unlock($1)', [key]);
        }
      } finally {
        reacquiredClient.release();
      }
      assert.equal((await queryHeldLocks()).length, 0);
    } finally {
      releaseAdminLockHold?.();
      releaseSchedHold?.();
      releaseBackupHold?.();
      await Promise.allSettled([
        poolAdmin.end(),
        poolSched.end(),
        poolSched2.end(),
        poolBackup.end(),
        poolMonitor.end(),
      ]);
    }
  });

  test('37. Regression: Supabase /rest/v1/ URL suffix PGRST125 ("Invalid path specified in request URL") & bucket normalization', async () => {
    const cloudBucketName = 'coco-smart-store-backups';
    const cloudObjects = new Map<string, { buffer: Buffer; createdAt: string }>();

    // Simulate PostgREST PGRST125 behavior when Storage requests accidentally hit /rest/v1/*
    const gatewayServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);

        if (pathname.startsWith('/rest/v1')) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 'PGRST125',
              details: null,
              hint: null,
              message: 'Invalid path specified in request URL',
            })
          );
          return;
        }

        if (req.method === 'GET' && pathname === `/storage/v1/bucket/${cloudBucketName}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cloudBucketName, name: cloudBucketName, public: false }));
          return;
        }

        if (req.method === 'POST' && pathname === `/storage/v1/object/list/${cloudBucketName}`) {
          const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { search?: string };
          const search = parsed.search || '';
          const items = [...cloudObjects.entries()]
            .filter(([name]) => (!search ? true : name.includes(search)))
            .map(([name, entry]) => ({
              name,
              id: name,
              created_at: entry.createdAt,
              updated_at: entry.createdAt,
              metadata: { size: entry.buffer.byteLength, mimetype: 'application/json' },
            }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(items));
          return;
        }

        if (req.method === 'DELETE' && pathname === `/storage/v1/object/${cloudBucketName}`) {
          const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefixes?: string[] };
          const removed = (parsed.prefixes ?? [])
            .filter((k) => cloudObjects.delete(k))
            .map((name) => ({ name }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(removed));
          return;
        }

        const objPrefix = `/storage/v1/object/${cloudBucketName}/`;
        if (req.method === 'POST' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          cloudObjects.set(objectName, {
            buffer: bodyBuf,
            createdAt: new Date().toISOString(),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Key: `${cloudBucketName}/${objectName}` }));
          return;
        }

        if (req.method === 'GET' && pathname.startsWith(objPrefix)) {
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          const found = cloudObjects.get(objectName);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'not_found', message: 'Object not found' }));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': String(found.buffer.byteLength),
          });
          res.end(found.buffer);
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not found' }));
      });
    });

    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', resolve));
    const addr = gatewayServer.address();
    const baseMockUrl = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const prevUrl = process.env['SUPABASE_URL'];
    const prevKey = process.env['SUPABASE_SECRET_KEY'];
    const prevBucket = process.env['SUPABASE_BACKUP_BUCKET'];

    try {
      const secretKey = 'sb_secret_regression_pgrst125';

      // 1. Reproduce root cause: passing raw SUPABASE_URL with /rest/v1/ directly to createClient fails with PGRST125
      const rawClient = createClient(`${baseMockUrl}/rest/v1/`, secretKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const rawBucketRes = await rawClient.storage.getBucket(cloudBucketName);
      assert.ok(rawBucketRes.error);
      assert.match(rawBucketRes.error.message, /Invalid path specified in request URL/i);

      // 2. Application helpers normalize /rest/v1/, /storage/v1/, and outer slashes in bucket name
      for (const rawUrlVariant of [
        `${baseMockUrl}/rest/v1/`,
        `${baseMockUrl}/rest/v1`,
        `${baseMockUrl}/storage/v1/`,
        `${baseMockUrl}/storage/v1/s3`,
      ]) {
        process.env['SUPABASE_URL'] = rawUrlVariant;
        process.env['SUPABASE_SECRET_KEY'] = secretKey;
        process.env['SUPABASE_BACKUP_BUCKET'] = `/${cloudBucketName}/`;
        resetSupabaseBackupClient();

        const conn = await checkSupabaseBackupConnectionWithObjects();
        assert.equal(conn.cloudStatus.connected, true);
        assert.equal(conn.cloudStatus.isPrivate, true);
        assert.equal(conn.cloudStatus.bucket, cloudBucketName);

        const fileName = `coco-backup-2026-12-18T00-00-00-000Z-${crypto.randomBytes(3).toString('hex')}.json`;
        const payloadBuf = Buffer.from(JSON.stringify({ version: 3, variant: rawUrlVariant }), 'utf8');
        const sha256 = crypto.createHash('sha256').update(payloadBuf).digest('hex');

        const uploadRes = await uploadBackupToSupabase(fileName, payloadBuf, sha256);
        assert.equal(uploadRes.verified, true);
        assert.equal(uploadRes.checksumVerified, true);
        assert.equal(uploadRes.bucket, cloudBucketName);

        const listed = await listSupabaseBackups();
        assert.ok(listed.some((item) => item.fileName === fileName));

        const downloaded = await downloadBackupFromSupabase(fileName);
        assert.equal(crypto.createHash('sha256').update(downloaded).digest('hex'), sha256);

        const deletedCount = await deleteBackupsFromSupabase([fileName]);
        assert.equal(deletedCount, 1);
      }

      // 3. Invalid bucket names with internal path separators fail closed cleanly
      assert.deepEqual(normalizeSupabaseBucketName(` /${cloudBucketName}/ `), {
        bucket: cloudBucketName,
        valid: true,
      });
      assert.deepEqual(normalizeSupabaseBucketName('nested/bucket'), {
        bucket: 'nested/bucket',
        valid: false,
      });
      process.env['SUPABASE_URL'] = `${baseMockUrl}/rest/v1/`;
      process.env['SUPABASE_BACKUP_BUCKET'] = 'nested/bucket';
      resetSupabaseBackupClient();
      const badBucketStatus = await checkSupabaseBackupConnectionWithObjects();
      assert.equal(badBucketStatus.cloudStatus.connected, false);
      assert.equal(badBucketStatus.cloudStatus.status, 'error');
      assert.equal(badBucketStatus.cloudStatus.isPrivate, null);
    } finally {
      if (prevUrl === undefined) delete process.env['SUPABASE_URL'];
      else process.env['SUPABASE_URL'] = prevUrl;
      if (prevKey === undefined) delete process.env['SUPABASE_SECRET_KEY'];
      else process.env['SUPABASE_SECRET_KEY'] = prevKey;
      if (prevBucket === undefined) delete process.env['SUPABASE_BACKUP_BUCKET'];
      else process.env['SUPABASE_BACKUP_BUCKET'] = prevBucket;
      resetSupabaseBackupClient();
      await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    }
  });

  test('38. Staging Safety Controls: DISABLE_SCHEDULED_BACKUPS & DISABLE_BACKUP_PRUNING skip background jobs, recovery & pruning', async () => {
    const prevSchedFlag = process.env['DISABLE_SCHEDULED_BACKUPS'];
    const prevPruneFlag = process.env['DISABLE_BACKUP_PRUNING'];
    const prevBackupDir = process.env['BACKUP_DIR'];

    const tempBackupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coco-staging-flags-'));
    process.env['BACKUP_DIR'] = tempBackupDir;

    const priorLogs = await db.select().from(backupLogs);
    const localFilesToClean: string[] = [];

    const expiredFileName = 'coco-backup-2020-01-01T00-00-00-000Z-stagekeep.json';
    const expiredFilePath = resolveSafeBackupPath(expiredFileName);
    const pendingFileName = 'coco-backup-2020-01-02T00-00-00-000Z-stagepend.json';
    const pendingFilePath = resolveSafeBackupPath(pendingFileName);

    await fs.mkdir(getBackupDir(), { recursive: true });
    const dummyContent = Buffer.from(JSON.stringify({ version: 3, dummy: true }), 'utf8');
    await fs.writeFile(expiredFilePath, dummyContent);
    await fs.writeFile(pendingFilePath, dummyContent);
    const oldTime = new Date('2020-01-01T00:00:00.000Z');
    await fs.utimes(expiredFilePath, oldTime, oldTime);
    await fs.utimes(pendingFilePath, oldTime, oldTime);
    localFilesToClean.push(expiredFileName, pendingFileName);

    await db.delete(backupLogs);
    const [expiredRow] = await db
      .insert(backupLogs)
      .values({
        backupType: 'manual',
        status: 'failed',
        fileName: expiredFileName,
        checksumSha256: '',
        sizeBytes: dummyContent.byteLength,
        rowCounts: '{}',
        retentionDays: 90,
        errorMessage: 'synthetic expired test row',
        deletionState: '',
        createdAt: new Date('2020-01-01T00:00:00.000Z'),
      })
      .returning();
    const [pendingRow] = await db
      .insert(backupLogs)
      .values({
        backupType: 'manual',
        status: 'delete_partial',
        fileName: pendingFileName,
        checksumSha256: '',
        sizeBytes: dummyContent.byteLength,
        rowCounts: '{}',
        retentionDays: 90,
        errorMessage: 'synthetic partial delete row',
        deletionState: JSON.stringify({
          version: 1,
          previousStatus: 'failed',
          localPending: true,
          localDeleted: false,
          cloudPending: false,
          cloudDeleted: false,
          triggeredByUserId: null,
          triggeredByEmail: 'test',
          initiatedAt: '2020-01-02T00:00:00.000Z',
          updatedAt: '2020-01-02T00:00:00.000Z',
        }),
        createdAt: new Date('2020-01-02T00:00:00.000Z'),
      })
      .returning();

    try {
      // 1. Default behavior (absent / false) leaves scheduled loop & pruning enabled
      delete process.env['DISABLE_SCHEDULED_BACKUPS'];
      delete process.env['DISABLE_BACKUP_PRUNING'];
      assert.equal(isScheduledBackupsDisabled(), false);
      assert.equal(isBackupPruningDisabled(), false);

      let starterCalls = 0;
      assert.equal(maybeStartScheduledBackupLoop(() => { starterCalls += 1; }), true);
      assert.equal(starterCalls, 1);

      process.env['DISABLE_SCHEDULED_BACKUPS'] = 'false';
      process.env['DISABLE_BACKUP_PRUNING'] = 'false';
      assert.equal(isScheduledBackupsDisabled(), false);
      assert.equal(isBackupPruningDisabled(), false);
      assert.equal(maybeStartScheduledBackupLoop(() => { starterCalls += 1; }), true);
      assert.equal(starterCalls, 2);

      // 2. DISABLE_SCHEDULED_BACKUPS=true prevents scheduled loop AND startup deletion recovery
      process.env['DISABLE_SCHEDULED_BACKUPS'] = 'true';
      assert.equal(isScheduledBackupsDisabled(), true);
      assert.equal(maybeStartScheduledBackupLoop(() => { starterCalls += 1; }), false);
      assert.equal(starterCalls, 2);

      const timer = startScheduledBackupLoop({ allowInTest: true, intervalMs: 50 });
      assert.equal(timer, null);
      await new Promise((resolve) => setTimeout(resolve, 120));

      // Confirm case/whitespace tolerance too
      process.env['DISABLE_SCHEDULED_BACKUPS'] = ' TRUE ';
      assert.equal(isScheduledBackupsDisabled(), true);
      assert.equal(startScheduledBackupLoop({ allowInTest: true }), null);

      const logsAfterDisabledStart = await db.select().from(backupLogs);
      assert.equal(logsAfterDisabledStart.length, 2);
      const pendingAfterStart = logsAfterDisabledStart.find((r) => r.id === pendingRow.id);
      assert.equal(pendingAfterStart?.status, 'delete_partial');
      assert.ok((await fs.stat(pendingFilePath)).size > 0);

      // 3. DISABLE_BACKUP_PRUNING=true skips retention pruning on direct call AND during backup creation
      process.env['DISABLE_BACKUP_PRUNING'] = 'true';
      assert.equal(isBackupPruningDisabled(), true);

      let localDeleteHookCalls = 0;
      let cloudDeleteHookCalls = 0;
      const skippedPrune = await pruneExpiredBackupsDetailed(
        90,
        undefined,
        [],
        {
          prefetchedCloudObjects: [
            {
              fileName: 'coco-backup-2020-01-03T00-00-00-000Z-cloudstale.json',
              sizeBytes: 123,
              createdAt: '2020-01-03T00:00:00.000Z',
              updatedAt: '2020-01-03T00:00:00.000Z',
            },
          ],
          hooks: {
            forceCloudConfigured: true,
            deleteLocal: async () => {
              localDeleteHookCalls += 1;
              return true;
            },
            deleteCloud: async () => {
              cloudDeleteHookCalls += 1;
              return 1;
            },
          },
        }
      );
      assert.deepEqual(skippedPrune, {
        localPruned: 0,
        cloudPruned: 0,
        totalPruned: 0,
        prunedBackupIds: [],
        failedCount: 0,
        partialBackupIds: [],
        errors: [],
      });
      assert.equal(localDeleteHookCalls, 0);
      assert.equal(cloudDeleteHookCalls, 0);

      // Creating a backup with DISABLE_BACKUP_PRUNING=true still succeeds & preserves integrity without pruning expired/pending rows
      const createdWhilePruneOff = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByEmail: 'staging-flag-test',
      });
      localFilesToClean.push(createdWhilePruneOff.backupLog.fileName);
      createdBackupFiles.push(createdWhilePruneOff.backupLog.fileName);
      assert.equal(createdWhilePruneOff.backupLog.status, 'success');
      assert.ok(createdWhilePruneOff.checksumSha256);

      const [expiredStillPresent] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, expiredRow.id));
      const [pendingStillPresent] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, pendingRow.id));
      assert.equal(expiredStillPresent?.status, 'failed');
      assert.equal(pendingStillPresent?.status, 'delete_partial');
      assert.ok((await fs.stat(expiredFilePath)).size > 0);
      assert.ok((await fs.stat(pendingFilePath)).size > 0);

      // 4. Re-enabling pruning (false) restores normal pruning behavior for the expired/pending synthetic rows
      process.env['DISABLE_BACKUP_PRUNING'] = 'false';
      assert.equal(isBackupPruningDisabled(), false);
      const normalPrune = await pruneExpiredBackupsDetailed(90);
      assert.ok(normalPrune.localPruned >= 2);
      assert.ok(normalPrune.prunedBackupIds.includes(expiredRow.id));
      assert.ok(normalPrune.prunedBackupIds.includes(pendingRow.id));
      const [newBackupStillExists] = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.id, createdWhilePruneOff.backupLog.id));
      assert.equal(newBackupStillExists?.status, 'success');
    } finally {
      stopScheduledBackupLoop();
      if (prevSchedFlag === undefined) delete process.env['DISABLE_SCHEDULED_BACKUPS'];
      else process.env['DISABLE_SCHEDULED_BACKUPS'] = prevSchedFlag;
      if (prevPruneFlag === undefined) delete process.env['DISABLE_BACKUP_PRUNING'];
      else process.env['DISABLE_BACKUP_PRUNING'] = prevPruneFlag;

      for (const file of localFilesToClean) {
        await fs.unlink(resolveSafeBackupPath(file)).catch(() => undefined);
      }
      if (prevBackupDir === undefined) delete process.env['BACKUP_DIR'];
      else process.env['BACKUP_DIR'] = prevBackupDir;
      await fs.rm(tempBackupDir, { recursive: true, force: true }).catch(() => undefined);
      await db.delete(backupLogs);
      if (priorLogs.length > 0) {
        await db.insert(backupLogs).values(priorLogs);
      }
    }
  });

  test('39. Batch 1: Negative Udhaar Adjustment Editing Preserves Signed Semantics & Validation', async () => {
    const custRes = await api('/api/customers', {
      method: 'POST',
      token: 'token-admin',
      body: {
        fullName: 'Batch1 Adj Customer',
        mobile: '9876500111',
        address: 'Market Lane',
        openingBalance: 1000,
      },
    });
    assert.equal(custRes.status, 201);
    const adjCustomerId = custRes.json.customer.id as number;

    // Seed a positive credit_sale (₹200) and a negative adjustment reversal (-₹200) like a voided credit bill
    const saleTxRes = await api(`/api/customers/${adjCustomerId}/transactions`, {
      method: 'POST',
      token: 'token-admin',
      body: { transactionType: 'credit_sale', amount: 200, description: 'Credit bill test' },
    });
    assert.equal(saleTxRes.status, 201);
    const creditSaleTxId = saleTxRes.json.transaction.id as number;

    const [negAdj] = await db
      .insert(creditTransactions)
      .values({
        customerId: adjCustomerId,
        transactionType: 'adjustment',
        amount: '-200.00',
        paymentMode: 'na',
        description: 'Reversal of voided credit bill',
        createdByUserId: 1,
      })
      .returning();

    await db
      .update(customers)
      .set({ totalCredit: '0.00', outstandingBalance: '1000.00' })
      .where(eq(customers.id, adjCustomerId));

    // Editing legitimate negative adjustment to another negative amount MUST succeed and recalculate balance
    const editNegOk = await api(`/api/customers/${adjCustomerId}/transactions/${negAdj.id}`, {
      method: 'PUT',
      token: 'token-admin',
      body: {
        amount: -350,
        description: 'Corrected reversal amount',
        editedReason: 'Matched revised credit note',
      },
    });
    assert.equal(editNegOk.status, 200);
    assert.equal(editNegOk.json.transaction.amount, -350);
    assert.equal(editNegOk.json.transaction.previousAmount, -200);
    assert.equal(editNegOk.json.customer.outstandingBalance, 850);

    // Zero adjustment amount MUST be rejected
    const editZero = await api(`/api/customers/${adjCustomerId}/transactions/${negAdj.id}`, {
      method: 'PUT',
      token: 'token-admin',
      body: { amount: 0, editedReason: 'Trying zero' },
    });
    assert.equal(editZero.status, 400);

    // Non-adjustment transactions MUST remain positive-only
    const editSaleNeg = await api(`/api/customers/${adjCustomerId}/transactions/${creditSaleTxId}`, {
      method: 'PUT',
      token: 'token-admin',
      body: { amount: -50, editedReason: 'Invalid negative sale edit' },
    });
    assert.equal(editSaleNeg.status, 400);

    // Adjustment pushing outstanding below zero MUST fail and roll back
    const editTooNeg = await api(`/api/customers/${adjCustomerId}/transactions/${negAdj.id}`, {
      method: 'PUT',
      token: 'token-admin',
      body: { amount: -1500, editedReason: 'Over-reversal test' },
    });
    assert.equal(editTooNeg.status, 400);

    const checkLedger = await api(`/api/customers/${adjCustomerId}`, { token: 'token-admin' });
    assert.equal(checkLedger.status, 200);
    assert.equal(checkLedger.json.customer.outstandingBalance, 850);
  });

  test('40. Batch 1: GET /api/customers Returns Global Backend Udhaar Aggregate Across All Pages & Filters', async () => {
    const [inactiveCust] = await db
      .insert(customers)
      .values({
        fullName: 'Inactive Excluded Customer',
        mobile: '9876500199',
        openingBalance: '9999.00',
        totalCredit: '0.00',
        totalPaid: '0.00',
        outstandingBalance: '9999.00',
        isActive: false,
      })
      .returning();

    try {
      const [aggRow] = await db
        .select({
          totalCustomers: sql<number>`COUNT(*)::int`,
          totalOutstandingUdhaar: sql<string>`COALESCE(SUM(GREATEST(0, ${customers.outstandingBalance})), 0)`,
        })
        .from(customers)
        .where(eq(customers.isActive, true));

      const expectedCount = Number(aggRow.totalCustomers);
      const expectedTotal = Math.round(Number(aggRow.totalOutstandingUdhaar) * 100) / 100;
      assert.ok(expectedCount >= 2);

      // Page 1 with pageSize=1 must still return the global aggregate across ALL active customers
      const page1 = await api('/api/customers?page=1&pageSize=1', { token: 'token-admin' });
      assert.equal(page1.status, 200);
      assert.equal(page1.json.customers.length, 1);
      assert.deepEqual(page1.json.summary, {
        totalCustomers: expectedCount,
        totalOutstandingUdhaar: expectedTotal,
      });
      assert.ok(
        page1.json.summary.totalOutstandingUdhaar > page1.json.customers[0].outstandingBalance,
        'Global Udhaar total must exceed a single-customer page'
      );

      // Filtered query (zero matches) must preserve global active-customer KPI summary
      const noMatch = await api('/api/customers?q=__no_such_customer__&page=1&pageSize=1', {
        token: 'token-admin',
      });
      assert.equal(noMatch.status, 200);
      assert.equal(noMatch.json.customers.length, 0);
      assert.deepEqual(noMatch.json.summary, {
        totalCustomers: expectedCount,
        totalOutstandingUdhaar: expectedTotal,
      });
    } finally {
      await db.delete(customers).where(eq(customers.id, inactiveCust.id));
    }
  });

  test('41. Batch 1: Cash Closing Concurrency Lock, Closed-Day Non-Admin Overwrite Block & Admin Audit Trail', async () => {
    assert.equal(CASH_CLOSING_LOCK_KEY, 904220);

    // Ensure token-staff-full is active with canViewReports: true for this test
    const prevStaffRows = await db
      .select()
      .from(users)
      .where(eq(users.email, 'manager@cocoshop.in'))
      .limit(1);
    const prevStaff = prevStaffRows[0];
    assert.ok(prevStaff);

    await db
      .update(users)
      .set({
        isActive: true,
        role: 'staff',
        permissions: JSON.stringify({
          canViewReports: true,
          canCreateBills: false,
          canViewDashboard: true,
          canViewProducts: false,
          canManageProducts: false,
          canViewCustomers: false,
          canManageCustomers: false,
          canRecordUdhaarPayments: false,
          canManagePurchases: false,
          canManageExpenses: false,
          canManageReminders: false,
          canEditTransactions: false,
          canCancelBills: false,
        }),
      })
      .where(eq(users.id, prevStaff.id));

    const testClosingDate = '2026-10-15';
    await db.delete(dailyCashClosings).where(eq(dailyCashClosings.closingDate, testClosingDate));

    try {
      // 1. Concurrent submissions from staff & admin for an unclosed day serialize cleanly via advisory lock
      const [c1, c2] = await Promise.all([
        api('/api/reports/cash-closing', {
          method: 'POST',
          token: 'token-staff-full',
          body: { closingDate: testClosingDate, countedCash: 500, notes: 'Staff concurrent close' },
        }),
        api('/api/reports/cash-closing', {
          method: 'POST',
          token: 'token-admin',
          body: { closingDate: testClosingDate, countedCash: 600, notes: 'Admin concurrent close' },
        }),
      ]);

      // Either staff won first (201) and admin updated (200), OR admin won first (201) and staff was rejected (409)
      const outcomes = [
        { role: 'staff', status: c1.status },
        { role: 'admin', status: c2.status },
      ];
      assert.ok(
        (c1.status === 201 && c2.status === 200) || (c2.status === 201 && c1.status === 409),
        `Unexpected concurrent outcomes: ${JSON.stringify(outcomes)}`
      );

      const rowsAfterRace = await db
        .select()
        .from(dailyCashClosings)
        .where(eq(dailyCashClosings.closingDate, testClosingDate));
      assert.equal(rowsAfterRace.length, 1);
      const lockedRow = rowsAfterRace[0];
      assert.equal(Number(lockedRow.countedCash), 600);

      // 2. Subsequent non-admin staff attempt to overwrite the closed day MUST fail with 409 and preserve existing row
      const staffOverwrite = await api('/api/reports/cash-closing', {
        method: 'POST',
        token: 'token-staff-full',
        body: { closingDate: testClosingDate, countedCash: 100, notes: 'Unauthorized overwrite' },
      });
      assert.equal(staffOverwrite.status, 409);
      assert.equal(staffOverwrite.json.code, 'CASH_CLOSING_ALREADY_CLOSED');

      const [stillLocked] = await db
        .select()
        .from(dailyCashClosings)
        .where(eq(dailyCashClosings.closingDate, testClosingDate));
      assert.equal(Number(stillLocked.countedCash), 600);
      assert.equal(stillLocked.notes, 'Admin concurrent close');

      // 3. Admin CAN update the closed day and oldValues are preserved in audit_logs
      const adminUpdate = await api('/api/reports/cash-closing', {
        method: 'POST',
        token: 'token-admin',
        body: { closingDate: testClosingDate, countedCash: 650, notes: 'Admin recount verified' },
      });
      assert.equal(adminUpdate.status, 200);
      assert.equal(Number(adminUpdate.json.closing.countedCash), 650);

      const [auditEntry] = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, 'UPDATE_DAILY_CASH_CLOSING'),
            eq(auditLogs.entityId, String(stillLocked.id))
          )
        )
        .orderBy(desc(auditLogs.id))
        .limit(1);
      assert.ok(auditEntry);
      const oldVals = JSON.parse(auditEntry.oldValues || '{}') as Record<string, unknown>;
      const newVals = JSON.parse(auditEntry.newValues || '{}') as Record<string, unknown>;
      assert.equal(oldVals['countedCash'], 600);
      assert.equal(newVals['countedCash'], 650);

      // 4. SSR check: DailyCashClosingPanel shows locked Admin-Only state for staff on a closed day
      const React = await import('react');
      const { renderToStaticMarkup } = await import('react-dom/server');
      const { DailyCashClosingPanel } = await import('../src/pages/ReportsPage.tsx');
      const staffHtml = renderToStaticMarkup(
        React.createElement(DailyCashClosingPanel, {
          closingDate: testClosingDate,
          onChangeClosingDate: () => {},
          closingData: {
            date: testClosingDate,
            summary: {
              cashSales: 0,
              upiSales: 0,
              udhaarCashCollected: 0,
              udhaarUpiCollected: 0,
              cashRefunds: 0,
              upiRefunds: 0,
              cashExpenses: 0,
              cashSupplierPayments: 0,
              expectedCash: 0,
              expectedUpi: 0,
            },
            existingClosing: {
              id: stillLocked.id,
              closingDate: testClosingDate,
              cashSales: 0,
              udhaarCashCollected: 0,
              cashRefunds: 0,
              upiRefunds: 0,
              cashExpenses: 0,
              cashSupplierPayments: 0,
              expectedCash: 0,
              countedCash: 650,
              variance: 650,
              expectedUpi: 0,
              notes: 'Admin recount verified',
              closedAt: new Date().toISOString(),
            },
            history: [],
          },
          countedCash: '650',
          onChangeCountedCash: () => {},
          closingNotes: 'Admin recount verified',
          onChangeClosingNotes: () => {},
          savingClosing: false,
          closingMsg: '',
          onSaveClosing: () => {},
          userRole: 'staff',
        })
      );
      assert.ok(staffHtml.includes('Day Already Closed (Admin Only)'));
      assert.ok(staffHtml.includes('disabled=""'));
    } finally {
      await db.delete(dailyCashClosings).where(eq(dailyCashClosings.closingDate, testClosingDate));
      await db
        .update(users)
        .set({
          isActive: prevStaff.isActive,
          role: prevStaff.role,
          permissions: prevStaff.permissions,
        })
        .where(eq(users.id, prevStaff.id));
    }
  });

  test('42. Batch 1: Restore Holds BACKUP_MUTATION_LOCK_KEY Continuously Across Safety Backup, TRUNCATE & Insert, and Releases Lock on Failure', async () => {
    const prevBackupDir = process.env['BACKUP_DIR'];
    const tempBackupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coco-restore-lock-test-'));
    process.env['BACKUP_DIR'] = tempBackupDir;
    const localFilesToClean: string[] = [];

    // Record every query issued on the pool's locked client to prove exact lock lifecycle
    // (works cleanly on single-connection PGlitePool without self-deadlocking the test mutex).
    const origConnect = pool.connect.bind(pool);
    const traceEvents: string[] = [];
    let tracing = false;
    (pool as unknown as { connect: typeof pool.connect }).connect = (async () => {
      const client = await origConnect();
      if (!tracing) return client;
      const origQuery = client.query.bind(client);
      return new Proxy(client, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return async (q: unknown, p?: unknown[]) => {
              const text = typeof q === 'string' ? q : String((q as { text?: string })?.text ?? '');
              if (text.includes(`pg_advisory_lock(${BACKUP_MUTATION_LOCK_KEY})`)) {
                traceEvents.push('LOCK');
              } else if (text.includes(`pg_advisory_unlock(${BACKUP_MUTATION_LOCK_KEY})`)) {
                traceEvents.push('UNLOCK');
              } else if (text.startsWith('TRUNCATE TABLE')) {
                traceEvents.push('TRUNCATE');
              } else if (text === 'COMMIT' && traceEvents.includes('TRUNCATE')) {
                traceEvents.push('RESTORE_COMMIT');
              } else if (text === 'ROLLBACK' && traceEvents.includes('TRUNCATE')) {
                traceEvents.push('RESTORE_ROLLBACK');
              } else if (text.includes('RESTORE_DATABASE_BACKUP')) {
                traceEvents.push('AUDIT_RESTORE');
              }
              return origQuery(q as never, p as never);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }) as typeof pool.connect;

    try {
      const candidate = await createDatabaseBackup({
        backupType: 'manual',
        triggeredByEmail: 'restore-lock-test',
        targetPool: pool,
      });
      localFilesToClean.push(candidate.backupLog.fileName);
      createdBackupFiles.push(candidate.backupLog.fileName);

      // 1. Successful restore: single LOCK -> safety backup -> TRUNCATE -> beforeCommit -> COMMIT -> UNLOCK
      traceEvents.length = 0;
      tracing = true;
      const restored = await restoreDatabaseFromBackupById({
        backupId: candidate.backupLog.id,
        confirmFileName: candidate.backupLog.fileName,
        triggeredByUserId: 1,
        triggeredByEmail: 'owner@cocoshop.in',
        targetPool: pool,
        targetSchema: TEST_SCHEMA,
        hooks: {
          afterLockAcquired: () => {
            traceEvents.push('HOOK:afterLockAcquired');
          },
          beforeRestoreTruncate: () => {
            traceEvents.push('HOOK:beforeRestoreTruncate');
          },
          beforeRestoreCommit: () => {
            traceEvents.push('HOOK:beforeRestoreCommit');
          },
        },
        safetyBackupHooks: {
          beforeWriteOrDelete: () => {
            traceEvents.push('HOOK:duringSafetyBackup');
          },
        },
      });
      tracing = false;
      localFilesToClean.push(restored.safetyBackup.fileName);
      createdBackupFiles.push(restored.safetyBackup.fileName);

      assert.equal(restored.safetyBackup.backupType, 'safety');
      // Exactly ONE lock acquisition and ONE unlock across the entire restore (no nested lock, no gap!)
      assert.equal(traceEvents.filter((e) => e === 'LOCK').length, 1);
      assert.equal(traceEvents.filter((e) => e === 'UNLOCK').length, 1);
      assert.equal(traceEvents[0], 'LOCK');
      assert.equal(traceEvents[traceEvents.length - 1], 'UNLOCK');
      assert.ok(
        traceEvents.indexOf('HOOK:afterLockAcquired') <
          traceEvents.indexOf('HOOK:duringSafetyBackup')
      );
      assert.ok(
        traceEvents.indexOf('HOOK:duringSafetyBackup') <
          traceEvents.indexOf('HOOK:beforeRestoreTruncate')
      );
      assert.ok(
        traceEvents.indexOf('HOOK:beforeRestoreTruncate') < traceEvents.indexOf('TRUNCATE')
      );
      assert.ok(
        traceEvents.indexOf('TRUNCATE') < traceEvents.indexOf('HOOK:beforeRestoreCommit')
      );
      assert.ok(
        traceEvents.indexOf('HOOK:beforeRestoreCommit') < traceEvents.indexOf('RESTORE_COMMIT')
      );
      assert.ok(
        traceEvents.indexOf('RESTORE_COMMIT') < traceEvents.indexOf('UNLOCK')
      );

      // Audit log was persisted cleanly after restore commit
      const [restoreAudit] = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, 'RESTORE_DATABASE_BACKUP'),
            eq(auditLogs.entityId, String(candidate.backupLog.id))
          )
        )
        .orderBy(desc(auditLogs.id))
        .limit(1);
      assert.ok(restoreAudit);

      // 2. Failing restore (throws after TRUNCATE + insert, before COMMIT):
      //    transaction MUST roll back preserving existing rows, AND lock MUST be released cleanly
      const productCountBeforeFail = (await db.select().from(products)).length;
      const safetyIdsBeforeFail = new Set(
        (await db.select().from(backupLogs).where(eq(backupLogs.backupType, 'safety'))).map(
          (r) => r.id
        )
      );

      traceEvents.length = 0;
      tracing = true;
      await assert.rejects(
        () =>
          restoreDatabaseFromBackupById({
            backupId: candidate.backupLog.id,
            confirmFileName: candidate.backupLog.fileName,
            triggeredByUserId: 1,
            triggeredByEmail: 'owner@cocoshop.in',
            targetPool: pool,
            targetSchema: TEST_SCHEMA,
            hooks: {
              beforeRestoreCommit: () => {
                traceEvents.push('HOOK:beforeRestoreCommitFail');
                throw new Error('Simulated failure before restore COMMIT');
              },
            },
          }),
        /Simulated failure before restore COMMIT/
      );
      tracing = false;

      assert.equal(traceEvents.filter((e) => e === 'LOCK').length, 1);
      assert.equal(traceEvents.filter((e) => e === 'UNLOCK').length, 1);
      assert.equal(traceEvents[0], 'LOCK');
      assert.equal(traceEvents[traceEvents.length - 1], 'UNLOCK');
      assert.ok(traceEvents.includes('RESTORE_ROLLBACK'));
      assert.equal((await db.select().from(products)).length, productCountBeforeFail);

      // Lock must be immediately re-acquirable after restore failure
      let reacquired = false;
      await withCrossInstanceBackupLock(async () => {
        reacquired = true;
      }, pool);
      assert.equal(reacquired, true);

      // Track the safety backup created during the failed restore attempt for cleanup
      const safetyAfterFail = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.backupType, 'safety'));
      for (const s of safetyAfterFail) {
        if (!safetyIdsBeforeFail.has(s.id) && s.fileName) {
          localFilesToClean.push(s.fileName);
          createdBackupFiles.push(s.fileName);
        }
      }

      // 3. Real multi-connection PostgreSQL check (when SQL_HOST is configured):
      //    Verify an external connection cannot acquire BACKUP_MUTATION_LOCK_KEY while held across
      //    a transaction and CAN immediately acquire it after both commit and rollback.
      if (process.env['SQL_HOST'] && process.env['SQL_DB_NAME'] && process.env['SQL_USER']) {
        const { Pool } = await import('pg');
        const realPool = new Pool({
          host: process.env['SQL_HOST'],
          user: process.env['SQL_USER'],
          password: process.env['SQL_PASSWORD'],
          database: process.env['SQL_DB_NAME'],
          max: 4,
          connectionTimeoutMillis: 10000,
        });
        const checkPgLockAvailable = async () => {
          const probe = await realPool.connect();
          try {
            const res = await probe.query<{ ok: boolean }>(
              'SELECT pg_try_advisory_lock($1) AS ok',
              [BACKUP_MUTATION_LOCK_KEY]
            );
            const got = Boolean(res.rows[0]?.ok);
            if (got) {
              await probe.query('SELECT pg_advisory_unlock($1)', [BACKUP_MUTATION_LOCK_KEY]);
            }
            return got;
          } finally {
            probe.release();
          }
        };
        try {
          await assert.rejects(
            () =>
              withCrossInstanceBackupLock(async (ctx) => {
                assert.equal(await checkPgLockAvailable(), false);
                await ctx.client.query('BEGIN');
                assert.equal(await checkPgLockAvailable(), false);
                await ctx.client.query('ROLLBACK');
                throw new Error('simulated_pg_restore_abort');
              }, realPool),
            /simulated_pg_restore_abort/
          );
          assert.equal(await checkPgLockAvailable(), true);
        } finally {
          await realPool.end().catch(() => undefined);
        }
      }
    } finally {
      tracing = false;
      (pool as unknown as { connect: typeof pool.connect }).connect = origConnect;
      for (const file of localFilesToClean) {
        await fs.unlink(resolveSafeBackupPath(file)).catch(() => undefined);
      }
      if (prevBackupDir === undefined) delete process.env['BACKUP_DIR'];
      else process.env['BACKUP_DIR'] = prevBackupDir;
      await fs.rm(tempBackupDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test('43. Batch 2: PostgreSQL Pool Config Defaults (max=5, idleTimeoutMillis=30000, connectionTimeoutMillis=10000, statement_timeout=30000) & Env Guard', async () => {
    const {
      DEFAULT_PG_CONNECTION_TIMEOUT_MS,
      DEFAULT_PG_IDLE_TIMEOUT_MS,
      DEFAULT_PG_POOL_MAX,
      DEFAULT_PG_STATEMENT_TIMEOUT_MS,
      buildPostgresPoolConfig,
    } = await import('../src/db/index.ts');

    const prevPoolMax = process.env['PG_POOL_MAX'];
    try {
      delete process.env['PG_POOL_MAX'];
      assert.equal(DEFAULT_PG_POOL_MAX, 5);
      assert.equal(DEFAULT_PG_IDLE_TIMEOUT_MS, 30_000);
      assert.equal(DEFAULT_PG_CONNECTION_TIMEOUT_MS, 10_000);
      assert.equal(DEFAULT_PG_STATEMENT_TIMEOUT_MS, 30_000);

      const defaultCfg = buildPostgresPoolConfig({ pgSchema: '' });
      assert.equal(defaultCfg.max, 5);
      assert.equal(defaultCfg.idleTimeoutMillis, 30_000);
      assert.equal(defaultCfg.connectionTimeoutMillis, 10_000);
      assert.equal(defaultCfg.statement_timeout, 30_000);
      assert.equal(defaultCfg.options, '-c TimeZone=UTC');

      // Valid env override
      process.env['PG_POOL_MAX'] = '7';
      assert.equal(buildPostgresPoolConfig({ pgSchema: '' }).max, 7);

      // Explicit override beats env
      assert.equal(buildPostgresPoolConfig({ pgSchema: '', max: 3 }).max, 3);

      // Out-of-range or invalid env values fall back safely to 5 (protecting Cloud SQL max_connections=50)
      for (const badVal of ['0', '-2', '99', 'abc', '2.5']) {
        process.env['PG_POOL_MAX'] = badVal;
        assert.equal(
          buildPostgresPoolConfig({ pgSchema: '' }).max,
          5,
          `Expected safe fallback for PG_POOL_MAX=${badVal}`
        );
      }

      // With schema, UTC and search_path remain intact
      delete process.env['PG_POOL_MAX'];
      const schemaCfg = buildPostgresPoolConfig({ pgSchema: 'shop_schema' });
      assert.equal(schemaCfg.options, '-c search_path=shop_schema -c TimeZone=UTC');
      assert.equal(schemaCfg.max, 5);
      assert.equal(schemaCfg.idleTimeoutMillis, 30_000);
    } finally {
      if (prevPoolMax === undefined) delete process.env['PG_POOL_MAX'];
      else process.env['PG_POOL_MAX'] = prevPoolMax;
    }
  });

  test('44. Batch 2: Graceful Shutdown Idempotency, In-Flight Drain, Pool Cleanup, Timeout Force-Close & Failure Exit Codes', async () => {
    const quietLogger = { log: () => {}, error: () => {} };

    // A. Duplicate concurrent SIGTERM + SIGINT signals execute shutdown strictly once in order
    const events: string[] = [];
    let exitCodes: number[] = [];
    let stopCalls = 0;
    let poolCloseCalls = 0;
    let closeCalls = 0;

    const fakeServer = {
      close(cb?: (err?: Error) => void) {
        closeCalls += 1;
        events.push('server.close');
        setTimeout(() => {
          events.push('server.closed');
          cb?.();
        }, 25);
        return this as unknown as Server;
      },
      closeIdleConnections() {
        events.push('server.closeIdleConnections');
      },
      closeAllConnections() {
        events.push('server.closeAllConnections');
      },
    };

    const shutdown = createGracefulShutdownHandler({
      server: fakeServer,
      stopBackgroundTasks: () => {
        stopCalls += 1;
        events.push('stopBackgroundTasks');
      },
      closePool: async () => {
        poolCloseCalls += 1;
        events.push('closePool');
      },
      timeoutMs: 2_000,
      exit: (code) => {
        exitCodes.push(code);
        events.push(`exit:${code}`);
      },
      logger: quietLogger,
    });

    const p1 = shutdown('SIGTERM');
    const p2 = shutdown('SIGINT');
    assert.strictEqual(p1, p2);
    await Promise.all([p1, p2]);
    // Calling again after completion must remain a no-op
    await shutdown('SIGTERM');

    assert.equal(stopCalls, 1);
    assert.equal(closeCalls, 1);
    assert.equal(poolCloseCalls, 1);
    assert.deepEqual(exitCodes, [0]);
    assert.deepEqual(events, [
      'stopBackgroundTasks',
      'server.close',
      'server.closeIdleConnections',
      'server.closed',
      'closePool',
      'exit:0',
    ]);

    // B. Real HTTP server drains an active in-flight request BEFORE closing pool
    const realEvents: string[] = [];
    let finishInFlight!: () => void;
    const httpServer = http.createServer();
    const inFlightStarted = new Promise<void>((resolve) => {
      httpServer.on('request', (_req: http.IncomingMessage, res: http.ServerResponse) => {
        realEvents.push('request:start');
        resolve();
        finishInFlight = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        };
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}/slow`;

    const realShutdown = createGracefulShutdownHandler({
      server: httpServer,
      stopBackgroundTasks: () => realEvents.push('stop'),
      closePool: async () => {
        realEvents.push('pool.end');
      },
      timeoutMs: 3_000,
      exit: (code) => realEvents.push(`exit:${code}`),
      logger: quietLogger,
    });

    const reqPromise = fetch(url).then(async (r) => ({ status: r.status, json: await r.json() }));
    await inFlightStarted;
    const drainPromise = realShutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 30));
    // Pool must NOT have been closed while request is still in-flight
    assert.equal(realEvents.includes('pool.end'), false);
    finishInFlight();
    const reqRes = await reqPromise;
    await drainPromise;

    assert.equal(reqRes.status, 200);
    assert.deepEqual(reqRes.json, { ok: true });
    assert.deepEqual(realEvents, ['request:start', 'stop', 'pool.end', 'exit:0']);

    // C. Hung connection triggers timeout force-close, still closes pool, and exits with code 1
    const timeoutEvents: string[] = [];
    const hungServer = {
      close(_cb?: (err?: Error) => void) {
        timeoutEvents.push('hung.close');
        return this as unknown as Server;
      },
      closeIdleConnections() {
        timeoutEvents.push('hung.closeIdle');
      },
      closeAllConnections() {
        timeoutEvents.push('hung.closeAll');
      },
    };
    const hungShutdown = createGracefulShutdownHandler({
      server: hungServer,
      stopBackgroundTasks: () => timeoutEvents.push('hung.stop'),
      closePool: async () => {
        timeoutEvents.push('hung.poolEnd');
      },
      timeoutMs: 40,
      exit: (code) => timeoutEvents.push(`hung.exit:${code}`),
      logger: quietLogger,
    });
    await hungShutdown('SIGTERM');
    assert.deepEqual(timeoutEvents, [
      'hung.stop',
      'hung.close',
      'hung.closeIdle',
      'hung.closeAll',
      'hung.poolEnd',
      'hung.exit:1',
    ]);

    // D. Pool close error is handled safely and produces exit code 1 (no unhandled throw)
    const poolErrExits: number[] = [];
    const poolErrShutdown = createGracefulShutdownHandler({
      server: {
        close(cb?: (err?: Error) => void) {
          cb?.();
          return this as unknown as Server;
        },
      },
      stopBackgroundTasks: () => {},
      closePool: async () => {
        throw new Error('simulated pool close error');
      },
      exit: (code) => poolErrExits.push(code),
      logger: quietLogger,
    });
    await poolErrShutdown('SIGINT');
    assert.deepEqual(poolErrExits, [1]);
  });

  test('45. Batch 2: Unknown /api/* Routes Return JSON 404 Without Breaking SPA Fallback, Auth or Error Middleware', async () => {
    const spaApp = createApiApp({
      generalRateLimitMax: 2000,
      expensiveRateLimitMax: 200,
      bootstrapRateLimitMax: 25,
    });
    // Mirror production SPA catch-all mounted AFTER createApiApp()
    spaApp.get('/{*splat}', (_req, res) => {
      res.status(200).type('html').send('<!doctype html><html><body>SPA</body></html>');
    });

    const spaServer = await new Promise<Server>((resolve) => {
      const s = spaApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = spaServer.address();
    assert.ok(addr && typeof addr === 'object');
    const origin = `http://127.0.0.1:${addr.port}`;

    try {
      // Unknown /api/* routes across methods return JSON 404 (never HTML SPA fallback)
      for (const [method, urlPath] of [
        ['GET', '/api/does-not-exist'],
        ['POST', '/api/unknown-action'],
        ['DELETE', '/api/items/999'],
        ['GET', '/api/customers/not-a-route/extra/path?token=never-echo'],
      ] as const) {
        const res = await fetch(`${origin}${urlPath}`, { method });
        assert.equal(res.status, 404, `${method} ${urlPath} must return 404`);
        assert.ok(
          (res.headers.get('content-type') || '').includes('application/json'),
          `${method} ${urlPath} must return JSON content-type`
        );
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body['code'], 'API_NOT_FOUND');
        assert.equal(body['error'], 'API route not found');
        assert.equal(JSON.stringify(body).includes('never-echo'), false);
      }

      // Normal frontend routes (including paths sharing the 'api' prefix like /api-docs) serve the SPA HTML
      for (const spaPath of ['/', '/pos', '/customers', '/api-docs']) {
        const res = await fetch(`${origin}${spaPath}`);
        assert.equal(res.status, 200, `${spaPath} must serve SPA`);
        assert.ok((res.headers.get('content-type') || '').includes('text/html'));
        assert.ok((await res.text()).includes('SPA'));
      }

      // Existing API health, auth, and JSON parse error middleware behavior remain intact
      const health = await fetch(`${origin}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(((await health.json()) as Record<string, unknown>)['status'], 'ok');

      const unauth = await fetch(`${origin}/api/products`);
      assert.equal(unauth.status, 401);

      const badJson = await fetch(`${origin}/api/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad json',
      });
      assert.equal(badJson.status, 400);
      assert.equal(
        ((await badJson.json()) as Record<string, unknown>)['error'],
        'Invalid JSON request body'
      );
    } finally {
      await new Promise<void>((resolve) => spaServer.close(() => resolve()));
    }
  });

  test('46. Batch 2: React ErrorBoundary Renders Safe Recovery UI, Hides Stack/Secrets & Recovers on Reset', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { ErrorBoundary } = await import('../src/components/ErrorBoundary.tsx');

    // 1. Normal render passes children through untouched
    const normalHtml = renderToStaticMarkup(
      React.createElement(
        ErrorBoundary,
        null,
        React.createElement('div', null, 'Normal Store Screen')
      )
    );
    assert.ok(normalHtml.includes('Normal Store Screen'));
    assert.equal(normalHtml.includes('Something went wrong'), false);

    // 2. Derived error state flips hasError to true
    assert.deepEqual(ErrorBoundary.getDerivedStateFromError(), { hasError: true });

    // 3. Error state renders recovery UI with retry action and NO internal message/stack/secret leakage
    const capturedErrors: Error[] = [];
    let resetCalled = 0;
    const boundary = new ErrorBoundary({
      children: React.createElement('div', null, 'Recovered Store Screen'),
      onError: (err) => capturedErrors.push(err),
      onReset: () => {
        resetCalled += 1;
      },
    });
    const secretError = new Error('SECRET_DB_TOKEN_XYZ_123 exploded at /srv/internal.ts:42');
    boundary.componentDidCatch(secretError, { componentStack: '\n    at SecretComponent (secret.tsx:10)' });
    assert.equal(capturedErrors.length, 1);
    assert.strictEqual(capturedErrors[0], secretError);

    boundary.state = { hasError: true };
    const fallbackHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.ok(fallbackHtml.includes('role="alert"'));
    assert.ok(fallbackHtml.includes('Something went wrong'));
    assert.ok(fallbackHtml.includes('Try Again'));
    assert.ok(fallbackHtml.includes('Reload Page'));
    assert.equal(fallbackHtml.includes('SECRET_DB_TOKEN_XYZ_123'), false);
    assert.equal(fallbackHtml.includes('internal.ts'), false);
    assert.equal(fallbackHtml.includes('SecretComponent'), false);

    // 4. Reset action restores hasError=false, invokes onReset, and renders children again
    let stateUpdate: { hasError: boolean } | null = null;
    boundary.setState = ((partial: { hasError: boolean }) => {
      stateUpdate = partial;
      boundary.state = partial;
    }) as typeof boundary.setState;

    boundary.resetErrorBoundary();
    assert.deepEqual(stateUpdate, { hasError: false });
    assert.equal(resetCalled, 1);
    const recoveredHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement
    );
    assert.ok(recoveredHtml.includes('Recovered Store Screen'));

    // 5. Custom fallback render prop receives working reset callback
    let customResetFired = false;
    const customBoundary = new ErrorBoundary({
      children: React.createElement('div', null, 'OK'),
      fallback: (reset) => {
        assert.equal(typeof reset, 'function');
        customResetFired = true;
        return React.createElement('div', null, 'Custom Fallback');
      },
    });
    customBoundary.state = { hasError: true };
    const customHtml = renderToStaticMarkup(customBoundary.render() as React.ReactElement);
    assert.equal(customResetFired, true);
    assert.ok(customHtml.includes('Custom Fallback'));
  });

  test('47. Batch 3: CSV Formula Injection Neutralization Preserves Legitimate Negative Numbers', async () => {
    const { escapeCsvCell } = await import('../src/utils/format.ts');

    // Malicious formula payloads must be neutralized with leading apostrophe
    assert.equal(escapeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(escapeCsvCell('+1+2'), "'+1+2");
    assert.equal(escapeCsvCell('-1+2'), "'-1+2");
    assert.equal(escapeCsvCell("-cmd|' /C calc'!A0"), "'-cmd|' /C calc'!A0");
    assert.equal(escapeCsvCell('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(escapeCsvCell('  =1+1'), "'  =1+1");
    assert.equal(escapeCsvCell('\t=1+1'), "'\t=1+1");
    assert.equal(escapeCsvCell('\r=1+1'), '"\'\r=1+1"');
    assert.equal(escapeCsvCell('\n=1+1'), '"\'\n=1+1"');
    assert.equal(escapeCsvCell('\u0000@SUM(A1)'), "'\u0000@SUM(A1)");
    assert.equal(escapeCsvCell('\u0007+HYPERLINK("http://x")'), '"\'\u0007+HYPERLINK(""http://x"")"');
    assert.equal(escapeCsvCell('=1,2'), '"\'=1,2"');

    // Legitimate negative numeric values must remain unprefixed numbers
    assert.equal(escapeCsvCell(-125.5), '-125.5');
    assert.equal(escapeCsvCell(-42), '-42');
    assert.equal(escapeCsvCell(0), '0');
    assert.equal(escapeCsvCell(199.99), '199.99');
    assert.equal(escapeCsvCell('-125.50'), '-125.50');
    assert.equal(escapeCsvCell('-0'), '-0');
    assert.equal(escapeCsvCell(Number.NaN), '');
    assert.equal(escapeCsvCell(Number.POSITIVE_INFINITY), '');

    // Normal RFC 4180 quoting and nulls
    assert.equal(escapeCsvCell(null), '');
    assert.equal(escapeCsvCell(undefined), '');
    assert.equal(escapeCsvCell('Plain Product'), 'Plain Product');
    assert.equal(escapeCsvCell('Rice, 5kg'), '"Rice, 5kg"');
    assert.equal(escapeCsvCell('He said "hi"'), '"He said ""hi"""');
  });

  test('48. Batch 3: Mobile Horizontal Scrolling Wraps Report, Audit Log & Stock Movement Tables', async () => {
    const reportsSrc = await fs.readFile(path.resolve('src/pages/ReportsPage.tsx'), 'utf8');
    const settingsSrc = await fs.readFile(path.resolve('src/pages/SettingsPage.tsx'), 'utf8');
    const productsSrc = await fs.readFile(path.resolve('src/pages/ProductsPage.tsx'), 'utf8');

    // Every report table in ReportsPage must live inside an overflow-x-auto container
    const reportTableCount = (reportsSrc.match(/<table\b/g) ?? []).length;
    const reportScrollCount = (reportsSrc.match(/overflow-x-auto[\s\S]{0,120}<table\b/g) ?? []).length;
    assert.ok(reportTableCount >= 10, `Expected at least 10 tables in ReportsPage, found ${reportTableCount}`);
    assert.equal(
      reportScrollCount,
      reportTableCount,
      `Expected every table in ReportsPage (${reportTableCount}) to be preceded by overflow-x-auto (matched ${reportScrollCount})`
    );

    // Recent Audit Log table in SettingsPage must scroll horizontally
    const auditHeadingIdx = settingsSrc.indexOf('Recent Audit Log');
    assert.ok(auditHeadingIdx !== -1, 'Recent Audit Log section must exist');
    const auditSlice = settingsSrc.slice(auditHeadingIdx, auditHeadingIdx + 250);
    assert.ok(auditSlice.includes('overflow-x-auto'), 'Recent Audit Log container must have overflow-x-auto');

    // Stock Movement History modal table in ProductsPage must scroll horizontally
    const movHeadingIdx = productsSrc.indexOf('Stock Movement History');
    assert.ok(movHeadingIdx !== -1, 'Stock Movement History section must exist');
    const movSlice = productsSrc.slice(movHeadingIdx, movHeadingIdx + 350);
    assert.ok(movSlice.includes('overflow-x-auto'), 'Stock Movement History container must have overflow-x-auto');
  });

  test('49. Batch 3: Frontend HTTP Helpers Safely Handle Proxy HTML 502/503, Empty Bodies & Invalid JSON', async () => {
    const { parseApiError, readResponseJsonSafe } = await import('../src/utils/http.ts');

    // HTML proxy 502 error must NOT leak raw HTML or throw SyntaxError
    const html502 = new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
    });
    const msg502 = await parseApiError(html502, 'Backup retry failed');
    assert.equal(msg502, 'Backup retry failed (HTTP 502)');
    assert.equal(msg502.includes('<html>'), false);

    // HTML 503 on a 200-ish or unexpected body throws a clean message from readResponseJsonSafe
    const html503 = new Response('<!DOCTYPE html><html>Service Unavailable</html>', {
      status: 503,
      headers: { 'Content-Type': 'text/html' },
    });
    await assert.rejects(
      () => readResponseJsonSafe(html503, 'Failed to load products'),
      /Failed to load products \(unexpected server response, HTTP 503\)/
    );

    // Empty body throws cleanly
    const emptyRes = new Response('', { status: 200 });
    await assert.rejects(
      () => readResponseJsonSafe(emptyRes, 'Failed to load reminders'),
      /Failed to load reminders \(empty server response, HTTP 200\)/
    );

    // Valid JSON error payload extracts .error cleanly
    const jsonErr = new Response(JSON.stringify({ error: 'Permission denied' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(await parseApiError(jsonErr, 'Fallback'), 'Permission denied');

    // Valid JSON body parses cleanly
    const okRes = new Response(JSON.stringify({ ok: true, count: 3 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.deepEqual(await readResponseJsonSafe(okRes, 'Fallback'), { ok: true, count: 3 });

    // Confirm previously swallowed call sites now check res.ok and use shared helpers
    const appSrc = await fs.readFile(path.resolve('src/App.tsx'), 'utf8');
    const posSrc = await fs.readFile(path.resolve('src/pages/SalesPosPage.tsx'), 'utf8');
    const remindersSrc = await fs.readFile(path.resolve('src/pages/RemindersPage.tsx'), 'utf8');
    const inventorySrc = await fs.readFile(path.resolve('src/pages/InventoryPage.tsx'), 'utf8');

    assert.ok(appSrc.includes('setBackupRetryError'));
    assert.ok(appSrc.includes("await parseApiError(res, 'Backup retry failed')"));
    assert.ok(posSrc.includes("parseApiError(pRes, 'Failed to load products')"));
    assert.ok(posSrc.includes("parseApiError(cRes, 'Failed to load customers')"));
    assert.ok(posSrc.includes("parseApiError(sRes, 'Failed to load recent sales')"));
    assert.ok(remindersSrc.includes('setPreferredDay(previousDay)'));
    assert.ok(remindersSrc.includes("parseApiError(res, 'Failed to save reminder day')"));
    assert.ok(inventorySrc.includes("parseApiError(res, 'Failed to remove item')"));
    assert.ok(inventorySrc.includes("parseApiError(res, 'Failed to mark PO shared')"));
  });

  test('50. Batch 3: Expense & Backup Deletions Require Safe In-App Confirmation (No window.confirm)', async () => {
    const expensesSrc = await fs.readFile(path.resolve('src/pages/ExpensesPage.tsx'), 'utf8');
    const settingsSrc = await fs.readFile(path.resolve('src/pages/SettingsPage.tsx'), 'utf8');

    assert.equal(expensesSrc.includes('window.confirm'), false);
    assert.equal(settingsSrc.includes('window.confirm'), false);

    // Expenses delete button must stage deleteTarget rather than calling DELETE immediately
    assert.ok(expensesSrc.includes('onClick={() => setDeleteTarget(e)}'));
    assert.ok(expensesSrc.includes('id="delete-expense-title"'));
    assert.ok(expensesSrc.includes('onClick={() => setDeleteTarget(null)}'));
    assert.ok(expensesSrc.includes('onClick={() => void handleConfirmDelete()}'));

    // Settings backup delete button must stage deleteBackupTarget while preserving disabled guards
    assert.ok(settingsSrc.includes('disabled={isLastVerified || deletingBackupId === b.id}'));
    assert.ok(settingsSrc.includes('onClick={() => setDeleteBackupTarget(b)}'));
    assert.ok(settingsSrc.includes('id="delete-backup-title"'));
    assert.ok(settingsSrc.includes('onClick={() => setDeleteBackupTarget(null)}'));
    assert.ok(settingsSrc.includes('onClick={() => void handleDeleteBackup(deleteBackupTarget)}'));
  });

  test('51. Batch 3: Active Entity Validation Blocks Inactive Customer on Sale and Inactive Supplier/Product on Purchase', async () => {
    const [activeProd] = await db
      .insert(products)
      .values({
        name: 'Batch3 Active Oil',
        category: 'Oil',
        unit: 'L',
        purchasePrice: '100.00',
        sellingPrice: '140.00',
        stockQuantity: '20.000',
        minStockThreshold: '2.000',
        isActive: true,
      })
      .returning();

    const [inactiveProd] = await db
      .insert(products)
      .values({
        name: 'Batch3 Inactive Soap',
        category: 'Soap',
        unit: 'pcs',
        purchasePrice: '20.00',
        sellingPrice: '30.00',
        stockQuantity: '10.000',
        minStockThreshold: '2.000',
        isActive: false,
      })
      .returning();

    const [inactiveCust] = await db
      .insert(customers)
      .values({
        fullName: 'Batch3 Inactive Customer',
        mobile: '9800000091',
        openingBalance: '0.00',
        outstandingBalance: '0.00',
        isActive: false,
      })
      .returning();

    const [activeSup] = await db
      .insert(suppliers)
      .values({
        name: 'Batch3 Active Supplier',
        phone: '9800000092',
        isActive: true,
      })
      .returning();

    const [inactiveSup] = await db
      .insert(suppliers)
      .values({
        name: 'Batch3 Inactive Supplier',
        phone: '9800000093',
        isActive: false,
      })
      .returning();

    const salesBefore = (await db.select().from(sales)).length;
    const purchasesBefore = (await db.select().from(purchases)).length;
    const movementsBefore = (await db.select().from(stockMovements)).length;

    // 1. Sale with inactive customer must fail 400 CUSTOMER_INACTIVE without mutating stock/sales
    const inactiveCustSale = await api('/api/sales', {
      method: 'POST',
      token: 'token-admin',
      body: {
        customerId: inactiveCust.id,
        items: [{ productId: activeProd.id, quantity: 2 }],
        paymentMethod: 'cash',
      },
    });
    assert.equal(inactiveCustSale.status, 400);
    assert.equal(inactiveCustSale.json.code, 'CUSTOMER_INACTIVE');

    // 2. Purchase with inactive supplier must fail 400 SUPPLIER_INACTIVE
    const inactiveSupPurchase = await api('/api/purchases', {
      method: 'POST',
      token: 'token-admin',
      body: {
        supplierId: inactiveSup.id,
        items: [{ productId: activeProd.id, quantity: 5, purchasePrice: 100 }],
        paymentMethod: 'cash',
        paymentStatus: 'paid',
      },
    });
    assert.equal(inactiveSupPurchase.status, 400);
    assert.equal(inactiveSupPurchase.json.code, 'SUPPLIER_INACTIVE');

    // 3. Purchase with inactive product must fail 400 PRODUCT_INACTIVE
    const inactiveProdPurchase = await api('/api/purchases', {
      method: 'POST',
      token: 'token-admin',
      body: {
        supplierId: activeSup.id,
        items: [{ productId: inactiveProd.id, quantity: 5, purchasePrice: 20 }],
        paymentMethod: 'cash',
        paymentStatus: 'paid',
      },
    });
    assert.equal(inactiveProdPurchase.status, 400);
    assert.equal(inactiveProdPurchase.json.code, 'PRODUCT_INACTIVE');

    // Confirm zero stock or financial side effects occurred
    const [activeProdAfter] = await db.select().from(products).where(eq(products.id, activeProd.id));
    const [inactiveProdAfter] = await db.select().from(products).where(eq(products.id, inactiveProd.id));
    assert.equal(Number(activeProdAfter.stockQuantity), 20);
    assert.equal(Number(inactiveProdAfter.stockQuantity), 10);
    assert.equal((await db.select().from(sales)).length, salesBefore);
    assert.equal((await db.select().from(purchases)).length, purchasesBefore);
    assert.equal((await db.select().from(stockMovements)).length, movementsBefore);
  });

  test('52. Batch 3: Strict Payment Method & Mode Validation Rejects Unknown Values Instead of Defaulting to Cash', async () => {
    const [prod] = await db
      .insert(products)
      .values({
        name: 'Batch3 PayVal Rice',
        category: 'Grains',
        unit: 'kg',
        purchasePrice: '50.00',
        sellingPrice: '70.00',
        stockQuantity: '10.000',
        minStockThreshold: '1.000',
        isActive: true,
      })
      .returning();

    const [sup] = await db
      .insert(suppliers)
      .values({
        name: 'Batch3 PayVal Supplier',
        phone: '9800000094',
        isActive: true,
      })
      .returning();

    const [cust] = await db
      .insert(customers)
      .values({
        fullName: 'Batch3 PayVal Customer',
        mobile: '9800000095',
        openingBalance: '500.00',
        outstandingBalance: '500.00',
        isActive: true,
      })
      .returning();

    // Expenses: reject unknown/non-string modes; accept cash & upi
    for (const badMode of ['card', 'cheque', 'crypto', 123]) {
      const res = await api('/api/expenses', {
        method: 'POST',
        token: 'token-admin',
        body: { category: 'Other', amount: 50, paymentMode: badMode },
      });
      assert.equal(res.status, 400, `Expense should reject paymentMode=${String(badMode)}`);
      assert.equal(res.json.code, 'INVALID_PAYMENT_MODE');
    }
    const okExp = await api('/api/expenses', {
      method: 'POST',
      token: 'token-admin',
      body: { category: 'Other', amount: 50, paymentMode: 'UPI' },
    });
    assert.equal(okExp.status, 201);
    assert.equal(okExp.json.expense.paymentMode, 'upi');

    // Customer Udhaar payments: reject unknown modes; accept cash & upi
    for (const badMode of ['card', 'bank_transfer', {}]) {
      const res = await api(`/api/customers/${cust.id}/transactions`, {
        method: 'POST',
        token: 'token-admin',
        body: { transactionType: 'payment_partial', amount: 100, paymentMode: badMode },
      });
      assert.equal(res.status, 400, `Customer payment should reject paymentMode=${String(badMode)}`);
      assert.equal(res.json.code, 'INVALID_PAYMENT_MODE');
    }
    const okCustPay = await api(`/api/customers/${cust.id}/transactions`, {
      method: 'POST',
      token: 'token-admin',
      body: { transactionType: 'payment_partial', amount: 100, paymentMode: 'upi' },
    });
    assert.equal(okCustPay.status, 201);

    // Purchases creation: reject unknown paymentMethod; accept documented types
    for (const badMethod of ['card', 'bitcoin', 42]) {
      const res = await api('/api/purchases', {
        method: 'POST',
        token: 'token-admin',
        body: {
          supplierId: sup.id,
          items: [{ productId: prod.id, quantity: 2, purchasePrice: 50 }],
          paymentMethod: badMethod,
          paymentStatus: 'partial',
          amountPaid: 40,
        },
      });
      assert.equal(res.status, 400, `Purchase should reject paymentMethod=${String(badMethod)}`);
      assert.equal(res.json.code, 'INVALID_PAYMENT_METHOD');
    }
    const okPurchase = await api('/api/purchases', {
      method: 'POST',
      token: 'token-admin',
      body: {
        supplierId: sup.id,
        items: [{ productId: prod.id, quantity: 2, purchasePrice: 50 }],
        paymentMethod: 'bank_transfer',
        paymentStatus: 'partial',
        amountPaid: 40,
      },
    });
    assert.equal(okPurchase.status, 201);
    const poId = okPurchase.json.purchase.id;

    // Supplier payment endpoint: reject unknown paymentMethod; accept cheque
    const badPoPay = await api(`/api/purchases/${poId}/pay`, {
      method: 'POST',
      token: 'token-admin',
      body: { amount: 20, paymentMethod: 'wire_invalid' },
    });
    assert.equal(badPoPay.status, 400);
    assert.equal(badPoPay.json.code, 'INVALID_PAYMENT_METHOD');

    const okPoPay = await api(`/api/purchases/${poId}/pay`, {
      method: 'POST',
      token: 'token-admin',
      body: { amount: 20, paymentMethod: 'cheque' },
    });
    assert.equal(okPoPay.status, 200);
    assert.equal(okPoPay.json.payment.paymentMethod, 'cheque');
  });

  test('53. Batch 3: PO Number Collision Retry Recovers Only on purchase_number Unique Conflict', async () => {
    const {
      isPurchaseNumberUniqueConflict,
      runWithPurchaseNumberRetry,
    } = await import('../src/server/routes/purchases.ts');

    // Classifier checks
    const poConflictErr = { code: '23505', constraint: 'purchases_purchase_number_unique' };
    const otherUniqueErr = { code: '23505', constraint: 'users_email_unique' };
    const fkErr = { code: '23503', detail: 'purchase_number reference failed' };
    assert.equal(isPurchaseNumberUniqueConflict(poConflictErr), true);
    assert.equal(
      isPurchaseNumberUniqueConflict({
        cause: {
          code: '23505',
          detail: 'Key (purchase_number)=(PO-20261220-123456) already exists.',
        },
      }),
      true
    );
    assert.equal(isPurchaseNumberUniqueConflict(otherUniqueErr), false);
    assert.equal(isPurchaseNumberUniqueConflict(fkErr), false);

    // 1. Retries on purchase_number 23505 and succeeds on subsequent attempt
    const seq = ['PO-COLLIDE-1', 'PO-UNIQUE-2'];
    let idx = 0;
    const seen: string[] = [];
    const recovered = await runWithPurchaseNumberRetry(
      async (poNumber) => {
        seen.push(poNumber);
        if (poNumber === 'PO-COLLIDE-1') {
          throw poConflictErr;
        }
        return { purchaseNumber: poNumber };
      },
      { maxAttempts: 3, generateNumber: () => seq[idx++] ?? 'PO-FALLBACK' }
    );
    assert.deepEqual(seen, ['PO-COLLIDE-1', 'PO-UNIQUE-2']);
    assert.equal(recovered.purchaseNumber, 'PO-UNIQUE-2');

    // 2. Does NOT retry unrelated DB errors
    let unrelatedAttempts = 0;
    await assert.rejects(
      () =>
        runWithPurchaseNumberRetry(
          async () => {
            unrelatedAttempts += 1;
            throw otherUniqueErr;
          },
          { maxAttempts: 5, generateNumber: () => 'PO-ANY' }
        ),
      (err: unknown) => err === otherUniqueErr
    );
    assert.equal(unrelatedAttempts, 1);

    // 3. Exhausts maxAttempts on persistent purchase_number collisions and returns 409 HttpError
    let exhaustAttempts = 0;
    await assert.rejects(
      () =>
        runWithPurchaseNumberRetry(
          async () => {
            exhaustAttempts += 1;
            throw poConflictErr;
          },
          { maxAttempts: 3, generateNumber: () => 'PO-ALWAYS-TAKEN' }
        ),
      (err: unknown) =>
        err instanceof Error &&
        'status' in err &&
        (err as { status?: number; code?: string }).status === 409 &&
        (err as { status?: number; code?: string }).code === 'PURCHASE_NUMBER_CONFLICT'
    );
    assert.equal(exhaustAttempts, 3);

    // 4. Real DB verification: colliding insert on isolated test DB triggers retry and succeeds
    const [sup] = await db
      .insert(suppliers)
      .values({ name: 'Batch3 PO Retry Sup', phone: '9800000096', isActive: true })
      .returning();
    const fixedExisting = 'PO-20261220-900001';
    const freshNumber = 'PO-20261220-900002';
    await db.insert(purchases).values({
      purchaseNumber: fixedExisting,
      supplierId: sup.id,
      totalAmount: '10.00',
      amountPaid: '0.00',
      paymentStatus: 'unpaid',
      status: 'draft',
    });

    const dbSeq = [fixedExisting, freshNumber];
    let dbIdx = 0;
    const realRecovered = await runWithPurchaseNumberRetry(
      async (poNumber) =>
        db.transaction(async (tx) => {
          const [row] = await tx
            .insert(purchases)
            .values({
              purchaseNumber: poNumber,
              supplierId: sup.id,
              totalAmount: '25.00',
              amountPaid: '0.00',
              paymentStatus: 'unpaid',
              status: 'draft',
            })
            .returning();
          return row;
        }),
      { maxAttempts: 3, generateNumber: () => dbSeq[dbIdx++] }
    );
    assert.equal(dbIdx, 2);
    assert.equal(realRecovered.purchaseNumber, freshNumber);
  });

  test('54. Starter Tier Environment-Aware Supabase Backup Bucket Isolation (Mocked HTTP, Zero Real Requests)', async () => {
    const {
      DEV_SUPABASE_BACKUP_BUCKET,
      PROD_SUPABASE_BACKUP_BUCKET,
      getSupabaseBackupConfig,
      resolveSupabaseBackupBucket,
    } = await import('../src/lib/supabase.ts');

    // 1. Direct unit assertions for resolveSupabaseBackupBucket()
    assert.deepEqual(
      resolveSupabaseBackupBucket({
        nodeEnv: 'development',
        configuredBucket: PROD_SUPABASE_BACKUP_BUCKET,
        sqlDbName: 'cloud_sql_development_database',
      }),
      {
        bucket: DEV_SUPABASE_BACKUP_BUCKET,
        valid: true,
        environment: 'development',
      }
    );
    assert.deepEqual(
      resolveSupabaseBackupBucket({
        nodeEnv: 'development',
        configuredBucket: 'nested/invalid',
      }),
      {
        bucket: DEV_SUPABASE_BACKUP_BUCKET,
        valid: true,
        environment: 'development',
      }
    );
    assert.deepEqual(
      resolveSupabaseBackupBucket({
        nodeEnv: 'production',
        configuredBucket: DEV_SUPABASE_BACKUP_BUCKET,
        sqlDbName: 'cloud_sql_production_database',
      }),
      {
        bucket: PROD_SUPABASE_BACKUP_BUCKET,
        valid: true,
        environment: 'production',
      }
    );
    assert.deepEqual(
      resolveSupabaseBackupBucket({
        nodeEnv: 'production',
        configuredBucket: DEV_SUPABASE_BACKUP_BUCKET,
        sqlDbName: '',
      }),
      {
        bucket: PROD_SUPABASE_BACKUP_BUCKET,
        valid: true,
        environment: 'production',
      }
    );

    const prodDevDb = resolveSupabaseBackupBucket({
      nodeEnv: 'production',
      configuredBucket: PROD_SUPABASE_BACKUP_BUCKET,
      sqlDbName: 'cloud_sql_development_database',
    });
    assert.equal(prodDevDb.valid, false);
    assert.equal(prodDevDb.bucket, '');
    assert.match(prodDevDb.error ?? '', /cloud_sql_development_database/);

    for (const badEnv of ['', '   ', 'staging', 'preview']) {
      const res = resolveSupabaseBackupBucket({
        nodeEnv: badEnv,
        configuredBucket: DEV_SUPABASE_BACKUP_BUCKET,
      });
      assert.equal(res.valid, false, `NODE_ENV="${badEnv}" must fail closed`);
      assert.equal(res.environment, 'unknown');
      assert.equal(res.bucket, '');
    }

    // NODE_ENV=test preserves existing normalization & validation behavior
    assert.deepEqual(
      resolveSupabaseBackupBucket({
        nodeEnv: 'test',
        configuredBucket: ` /${DEV_SUPABASE_BACKUP_BUCKET}/ `,
      }),
      {
        bucket: DEV_SUPABASE_BACKUP_BUCKET,
        valid: true,
        environment: 'test',
      }
    );
    const invalidTestBucket = resolveSupabaseBackupBucket({
      nodeEnv: 'test',
      configuredBucket: 'nested/bucket',
    });
    assert.equal(invalidTestBucket.valid, false);
    assert.equal(invalidTestBucket.environment, 'test');
    assert.match(invalidTestBucket.error ?? '', /path separators/i);

    // 2. Mocked fetch verification across all Supabase operations
    const prevNodeEnv = process.env['NODE_ENV'];
    const prevSqlDbName = process.env['SQL_DB_NAME'];
    const prevUrl = process.env['SUPABASE_URL'];
    const prevKey = process.env['SUPABASE_SECRET_KEY'];
    const prevBucket = process.env['SUPABASE_BACKUP_BUCKET'];
    const prevFetch = globalThis.fetch;

    const sampleFile = 'coco-backup-2026-12-21T00-00-00-000Z-abc123.json';
    const sampleBuf = Buffer.from(JSON.stringify({ version: 1, test: true }), 'utf8');
    const sampleSha = crypto.createHash('sha256').update(sampleBuf).digest('hex');

    const recordedUrls: string[] = [];
    const bucketPublicState: Record<string, boolean> = {
      [DEV_SUPABASE_BACKUP_BUCKET]: false,
      [PROD_SUPABASE_BACKUP_BUCKET]: false,
    };

    const restoreEnv = () => {
      if (prevNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = prevNodeEnv;
      if (prevSqlDbName === undefined) delete process.env['SQL_DB_NAME'];
      else process.env['SQL_DB_NAME'] = prevSqlDbName;
      if (prevUrl === undefined) delete process.env['SUPABASE_URL'];
      else process.env['SUPABASE_URL'] = prevUrl;
      if (prevKey === undefined) delete process.env['SUPABASE_SECRET_KEY'];
      else process.env['SUPABASE_SECRET_KEY'] = prevKey;
      if (prevBucket === undefined) delete process.env['SUPABASE_BACKUP_BUCKET'];
      else process.env['SUPABASE_BACKUP_BUCKET'] = prevBucket;
      globalThis.fetch = prevFetch;
      resetSupabaseBackupClient();
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      recordedUrls.push(`${method} ${urlStr}`);

      const u = new URL(urlStr);
      // Confirm /rest/v1/ suffix was normalized off the mock Supabase project URL
      assert.equal(u.pathname.startsWith('/storage/v1/'), true, `Unexpected path: ${u.pathname}`);

      // GET /storage/v1/bucket/<bucket>
      const bucketMatch = /^\/storage\/v1\/bucket\/([^/]+)$/.exec(u.pathname);
      if (bucketMatch && method === 'GET') {
        const bName = decodeURIComponent(bucketMatch[1]);
        const isPub = bucketPublicState[bName];
        if (isPub === undefined) {
          return new Response(JSON.stringify({ message: 'Bucket not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ id: bName, name: bName, public: isPub, file_size_limit: 52428800 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // POST /storage/v1/object/list/<bucket>
      if (/^\/storage\/v1\/object\/list\/[^/]+$/.test(u.pathname) && method === 'POST') {
        return new Response(
          JSON.stringify([
            {
              name: sampleFile,
              created_at: '2026-12-21T00:00:00.000Z',
              updated_at: '2026-12-21T00:00:00.000Z',
              metadata: { size: sampleBuf.byteLength },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // POST /storage/v1/object/<bucket>/<file> (upload)
      if (/^\/storage\/v1\/object\/[^/]+\/[^/]+$/.test(u.pathname) && method === 'POST') {
        return new Response(JSON.stringify({ Key: u.pathname }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // GET /storage/v1/object/<bucket>/<file> (download / stream SHA-256 verification)
      if (/^\/storage\/v1\/object\/[^/]+\/[^/]+$/.test(u.pathname) && method === 'GET') {
        return new Response(sampleBuf, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // DELETE /storage/v1/object/<bucket> (remove)
      if (/^\/storage\/v1\/object\/[^/]+$/.test(u.pathname) && method === 'DELETE') {
        return new Response(JSON.stringify([{ name: sampleFile }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ error: `Unhandled mock request: ${method} ${u.pathname}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      process.env['SUPABASE_URL'] = 'https://mock-supabase.invalid/rest/v1/';
      process.env['SUPABASE_SECRET_KEY'] = 'sb_secret_mock_isolated_key_only';
      resetSupabaseBackupClient();

      // A. Invalid configurations must fail closed and emit ZERO Supabase HTTP requests
      const invalidCases = [
        { nodeEnv: 'production', sqlDbName: 'cloud_sql_development_database' },
        { nodeEnv: undefined, sqlDbName: 'cloud_sql_production_database' },
        { nodeEnv: 'staging', sqlDbName: 'cloud_sql_production_database' },
      ] as const;

      for (const tc of invalidCases) {
        recordedUrls.length = 0;
        if (tc.nodeEnv === undefined) delete process.env['NODE_ENV'];
        else process.env['NODE_ENV'] = tc.nodeEnv;
        process.env['SQL_DB_NAME'] = tc.sqlDbName;
        process.env['SUPABASE_BACKUP_BUCKET'] = DEV_SUPABASE_BACKUP_BUCKET;
        resetSupabaseBackupClient();

        assert.equal(getSupabaseBackupConfig().configured, false);
        const conn = await checkSupabaseBackupConnectionWithObjects();
        assert.equal(conn.cloudStatus.status, 'error');
        assert.equal(conn.cloudStatus.configured, false);
        await assert.rejects(() => uploadBackupToSupabase(sampleFile, sampleBuf, sampleSha));
        await assert.rejects(() => listSupabaseBackups());
        await assert.rejects(() => downloadBackupFromSupabase(sampleFile));
        await assert.rejects(() => deleteBackupsFromSupabase([sampleFile]));
        assert.equal(
          recordedUrls.length,
          0,
          `Invalid config (${String(tc.nodeEnv)}/${tc.sqlDbName}) made unexpected requests: ${recordedUrls.join(', ')}`
        );
      }

      // B. Development mode ignores SUPABASE_BACKUP_BUCKET=prod and touches ONLY dev bucket
      recordedUrls.length = 0;
      process.env['NODE_ENV'] = 'development';
      process.env['SQL_DB_NAME'] = 'cloud_sql_development_database';
      process.env['SUPABASE_BACKUP_BUCKET'] = PROD_SUPABASE_BACKUP_BUCKET;
      resetSupabaseBackupClient();

      assert.equal(getSupabaseBackupConfig().bucket, DEV_SUPABASE_BACKUP_BUCKET);
      const devConn = await checkSupabaseBackupConnectionWithObjects();
      assert.equal(devConn.cloudStatus.connected, true);
      assert.equal(devConn.cloudStatus.bucket, DEV_SUPABASE_BACKUP_BUCKET);
      assert.equal(devConn.cloudStatus.isPrivate, true);
      const devUpload = await uploadBackupToSupabase(sampleFile, sampleBuf, sampleSha);
      assert.equal(devUpload.bucket, DEV_SUPABASE_BACKUP_BUCKET);
      assert.equal(devUpload.checksumVerified, true);
      assert.equal((await listSupabaseBackups()).length, 1);
      assert.equal((await downloadBackupFromSupabase(sampleFile)).equals(sampleBuf), true);
      assert.equal(await deleteBackupsFromSupabase([sampleFile]), 1);
      assert.ok(recordedUrls.length >= 6);
      for (const reqLine of recordedUrls) {
        assert.equal(
          reqLine.includes(PROD_SUPABASE_BACKUP_BUCKET),
          false,
          `Development mode must NEVER touch production bucket: ${reqLine}`
        );
        assert.equal(
          reqLine.includes(`/${DEV_SUPABASE_BACKUP_BUCKET}`),
          true,
          `Development request must target dev bucket: ${reqLine}`
        );
      }

      // Private-bucket check remains active in development mode
      bucketPublicState[DEV_SUPABASE_BACKUP_BUCKET] = true;
      const devPubCheck = await checkSupabaseBackupConnectionWithObjects();
      assert.equal(devPubCheck.cloudStatus.status, 'error');
      assert.equal(devPubCheck.cloudStatus.isPrivate, false);
      await assert.rejects(
        () => uploadBackupToSupabase(sampleFile, sampleBuf, sampleSha),
        /PUBLIC/i
      );
      bucketPublicState[DEV_SUPABASE_BACKUP_BUCKET] = false;

      // C. Production mode ignores SUPABASE_BACKUP_BUCKET=dev and touches ONLY prod bucket
      recordedUrls.length = 0;
      process.env['NODE_ENV'] = 'production';
      process.env['SQL_DB_NAME'] = 'cloud_sql_production_database';
      process.env['SUPABASE_BACKUP_BUCKET'] = DEV_SUPABASE_BACKUP_BUCKET;
      resetSupabaseBackupClient();

      assert.equal(getSupabaseBackupConfig().bucket, PROD_SUPABASE_BACKUP_BUCKET);
      const prodConn = await checkSupabaseBackupConnectionWithObjects();
      assert.equal(prodConn.cloudStatus.connected, true);
      assert.equal(prodConn.cloudStatus.bucket, PROD_SUPABASE_BACKUP_BUCKET);
      assert.equal(prodConn.cloudStatus.isPrivate, true);
      const prodUpload = await uploadBackupToSupabase(sampleFile, sampleBuf, sampleSha);
      assert.equal(prodUpload.bucket, PROD_SUPABASE_BACKUP_BUCKET);
      assert.equal(prodUpload.checksumVerified, true);
      assert.equal((await listSupabaseBackups()).length, 1);
      assert.equal((await downloadBackupFromSupabase(sampleFile)).equals(sampleBuf), true);
      assert.equal(await deleteBackupsFromSupabase([sampleFile]), 1);
      assert.ok(recordedUrls.length >= 6);
      for (const reqLine of recordedUrls) {
        assert.equal(
          reqLine.includes(`/${PROD_SUPABASE_BACKUP_BUCKET}`),
          true,
          `Production request must target prod bucket: ${reqLine}`
        );
        // Ensure bare dev bucket segment is never targeted
        assert.equal(
          new RegExp(`/${DEV_SUPABASE_BACKUP_BUCKET}(?:/|$|\\?)`).test(reqLine),
          false,
          `Production mode must NEVER touch development bucket: ${reqLine}`
        );
      }

      // Private-bucket check remains active in production mode
      bucketPublicState[PROD_SUPABASE_BACKUP_BUCKET] = true;
      const prodPubCheck = await checkSupabaseBackupConnectionWithObjects();
      assert.equal(prodPubCheck.cloudStatus.status, 'error');
      assert.equal(prodPubCheck.cloudStatus.isPrivate, false);
      await assert.rejects(
        () => uploadBackupToSupabase(sampleFile, sampleBuf, sampleSha),
        /PUBLIC/i
      );
    } finally {
      restoreEnv();
    }

    // 3. Static centralization checks (no hardcoded UI fallback or duplicated direct env reads)
    const settingsSrc = await fs.readFile(path.resolve('src/pages/SettingsPage.tsx'), 'utf8');
    assert.equal(settingsSrc.includes("'coco-smart-store-backups'"), false);
    const supabaseSrc = await fs.readFile(path.resolve('src/lib/supabase.ts'), 'utf8');
    const directEnvReads = supabaseSrc.match(/process\.env\[['"]SUPABASE_BACKUP_BUCKET['"]\]/g) ?? [];
    assert.equal(
      directEnvReads.length,
      1,
      `Expected exactly 1 direct read of SUPABASE_BACKUP_BUCKET inside resolveSupabaseBackupBucket(), found ${directEnvReads.length}`
    );
  });

  test('55. Read-Only Schema Health Endpoint (GET /api/health/schema): Auth, 21 Tables, Columns & Exact Partial Unique Indexes', async () => {
    // 1. Authorization: unauthenticated / invalid token -> 401, staff -> 403
    const unauthRes = await api('/api/health/schema');
    assert.equal(unauthRes.status, 401);

    const badTokenRes = await api('/api/health/schema', { token: 'token-does-not-exist' });
    assert.equal(badTokenRes.status, 401);

    const staffBillRes = await api('/api/health/schema', { token: 'token-staff-bill' });
    assert.equal(staffBillRes.status, 403);

    const staffFullRes = await api('/api/health/schema', { token: 'token-staff-full' });
    assert.equal(staffFullRes.status, 403);

    // 2. Successful admin verification against live isolated test schema
    const okRes = await api('/api/health/schema', { token: 'token-admin' });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.status, 'PASS');
    assert.equal(typeof okRes.json.checkedAt, 'string');
    assert.deepEqual(okRes.json.summary, {
      tablesPassed: 21,
      tablesTotal: 21,
      columnsPassed: 2,
      columnsTotal: 2,
      indexesPassed: 2,
      indexesTotal: 2,
    });
    assert.equal(okRes.json.checks.tables.length, 21);
    assert.deepEqual(
      okRes.json.checks.tables.map((t: { name: string }) => t.name),
      [...REQUIRED_SCHEMA_TABLES]
    );
    assert.equal(
      okRes.json.checks.tables.every((t: { status: string }) => t.status === 'PASS'),
      true
    );
    assert.equal(
      okRes.json.checks.columns.every((c: { status: string }) => c.status === 'PASS'),
      true
    );
    assert.deepEqual(
      okRes.json.checks.indexes.map((i: { name: string }) => i.name),
      [...REQUIRED_SCHEMA_INDEXES]
    );
    assert.equal(
      okRes.json.checks.indexes.every((i: { status: string }) => i.status === 'PASS'),
      true
    );

    // Ensure response leaks no secrets, credentials, schema names, customer data, or raw SQL
    const rawBody = JSON.stringify(okRes.json);
    for (const forbidden of [
      'SQL_PASSWORD',
      'SQL_USER',
      'SQL_HOST',
      'SQL_DB_NAME',
      'coco_test',
      'owner@cocoshop.in',
      'CREATE UNIQUE INDEX',
      'pg_get_indexdef',
    ]) {
      assert.equal(
        rawBody.includes(forbidden),
        false,
        `Schema health response must not leak "${forbidden}"`
      );
    }

    // 3. Real isolated scratch schema tests (never touches public or coco_test)
    const scratchSchema = 'coco_schema_check_tmp';
    const { SCHEMA_TABLES_DDL } = await import('./testDbSetup.ts');

    const resetScratchSchema = async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${scratchSchema}" CASCADE`);
      await pool.query(`CREATE SCHEMA "${scratchSchema}"`);
      const client = await pool.connect();
      try {
        await client.query(`SET search_path TO "${scratchSchema}"`);
        const statements = SCHEMA_TABLES_DDL.split(';')
          .map((s) => s.trim())
          .filter(Boolean);
        for (const stmt of statements) {
          await client.query(stmt);
        }
        await client.query(`SET search_path TO "${TEST_SCHEMA}"`);
      } finally {
        client.release();
      }
    };

    try {
      // 3a. Baseline scratch schema passes
      await resetScratchSchema();
      const scratchPass = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(scratchPass.status, 'PASS');

      // 3b. Missing table fails that table check and overall status
      await pool.query(`DROP TABLE "${scratchSchema}"."daily_cash_closings"`);
      const missingTable = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(missingTable.status, 'FAIL');
      assert.equal(missingTable.summary.tablesPassed, 20);
      assert.equal(
        missingTable.checks.tables.find((t) => t.name === 'daily_cash_closings')?.status,
        'FAIL'
      );
      assert.equal(
        missingTable.checks.tables.find((t) => t.name === 'daily_cash_closings')?.reason,
        'Table not found'
      );

      // 3c. Missing columns fail column checks and overall status
      await resetScratchSchema();
      await pool.query(`ALTER TABLE "${scratchSchema}"."sales" DROP COLUMN "idempotency_key"`);
      await pool.query(`ALTER TABLE "${scratchSchema}"."backup_logs" DROP COLUMN "deletion_state"`);
      const missingCols = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(missingCols.status, 'FAIL');
      assert.equal(missingCols.summary.columnsPassed, 0);
      assert.equal(
        missingCols.checks.columns.find((c) => c.name === 'sales.idempotency_key')?.status,
        'FAIL'
      );
      assert.equal(
        missingCols.checks.columns.find((c) => c.name === 'backup_logs.deletion_state')?.status,
        'FAIL'
      );

      // 3d. Missing indexes fail index checks
      await resetScratchSchema();
      await pool.query(`DROP INDEX "${scratchSchema}"."sales_idempotency_key_unique_idx"`);
      await pool.query(`DROP INDEX "${scratchSchema}"."products_active_sku_barcode_unique_idx"`);
      const missingIdx = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(missingIdx.status, 'FAIL');
      assert.equal(missingIdx.summary.indexesPassed, 0);
      assert.equal(
        missingIdx.checks.indexes.every((i) => i.reason === 'Index not found'),
        true
      );

      // 3e. Non-unique index with matching name MUST FAIL
      await pool.query(
        `CREATE INDEX "sales_idempotency_key_unique_idx" ON "${scratchSchema}"."sales" ("idempotency_key") WHERE "idempotency_key" IS NOT NULL AND "idempotency_key" <> ''`
      );
      const nonUniqueIdx = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(
        nonUniqueIdx.checks.indexes.find((i) => i.name === 'sales_idempotency_key_unique_idx')
          ?.status,
        'FAIL'
      );
      assert.equal(
        nonUniqueIdx.checks.indexes.find((i) => i.name === 'sales_idempotency_key_unique_idx')
          ?.reason,
        'Index is not unique'
      );

      // 3f. Non-partial unique index (missing WHERE predicate) MUST FAIL
      await pool.query(`DROP INDEX "${scratchSchema}"."sales_idempotency_key_unique_idx"`);
      await pool.query(
        `CREATE UNIQUE INDEX "sales_idempotency_key_unique_idx" ON "${scratchSchema}"."sales" ("idempotency_key")`
      );
      const nonPartialIdx = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(
        nonPartialIdx.checks.indexes.find((i) => i.name === 'sales_idempotency_key_unique_idx')
          ?.reason,
        'Index is missing a partial WHERE predicate'
      );

      // 3g. Composite unique index (wrong key columns) MUST FAIL
      await pool.query(`DROP INDEX "${scratchSchema}"."sales_idempotency_key_unique_idx"`);
      await pool.query(
        `CREATE UNIQUE INDEX "sales_idempotency_key_unique_idx" ON "${scratchSchema}"."sales" ("idempotency_key", "invoice_number") WHERE "idempotency_key" IS NOT NULL AND "idempotency_key" <> ''`
      );
      const compositeIdx = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(
        compositeIdx.checks.indexes.find((i) => i.name === 'sales_idempotency_key_unique_idx')
          ?.reason,
        'Index key expression does not match required definition'
      );

      // 3h. Wrong key expression on products index (missing LOWER/TRIM) MUST FAIL
      await pool.query(
        `CREATE UNIQUE INDEX "products_active_sku_barcode_unique_idx" ON "${scratchSchema}"."products" ("sku_barcode") WHERE "is_active" = true AND TRIM("sku_barcode") <> ''`
      );
      const wrongBarcodeKey = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(
        wrongBarcodeKey.checks.indexes.find(
          (i) => i.name === 'products_active_sku_barcode_unique_idx'
        )?.reason,
        'Index key expression does not match required definition'
      );

      // 3i. Wrong WHERE predicate (OR instead of AND) MUST FAIL
      await pool.query(`DROP INDEX "${scratchSchema}"."products_active_sku_barcode_unique_idx"`);
      await pool.query(
        `CREATE UNIQUE INDEX "products_active_sku_barcode_unique_idx" ON "${scratchSchema}"."products" (LOWER(TRIM("sku_barcode"))) WHERE "is_active" = true OR TRIM("sku_barcode") <> ''`
      );
      const wrongBarcodePredicate = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(
        wrongBarcodePredicate.checks.indexes.find(
          (i) => i.name === 'products_active_sku_barcode_unique_idx'
        )?.reason,
        'Index WHERE predicate does not match required definition'
      );

      // 3j. Index attached to wrong table MUST FAIL
      await pool.query(`DROP INDEX "${scratchSchema}"."sales_idempotency_key_unique_idx"`);
      await pool.query(
        `CREATE UNIQUE INDEX "sales_idempotency_key_unique_idx" ON "${scratchSchema}"."sale_refunds" ("idempotency_key") WHERE "idempotency_key" IS NOT NULL AND "idempotency_key" <> ''`
      );
      const wrongTableIdx = await verifyDatabaseSchema(db, { schemaName: scratchSchema });
      assert.equal(
        wrongTableIdx.checks.indexes.find((i) => i.name === 'sales_idempotency_key_unique_idx')
          ?.reason,
        'Index is attached to the wrong table'
      );
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${scratchSchema}" CASCADE`);
    }

    // 4. Mocked catalog checks for invalid index state and mismatched column constraints
    let callIdx = 0;
    const mockExecutor = {
      execute: (async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return { rows: REQUIRED_SCHEMA_TABLES.map((table_name) => ({ table_name })) };
        }
        if (callIdx === 2) {
          return {
            rows: [
              {
                table_name: 'sales',
                column_name: 'idempotency_key',
                data_type: 'integer',
                is_nullable: 'YES',
                column_default: null,
              },
              {
                table_name: 'backup_logs',
                column_name: 'deletion_state',
                data_type: 'text',
                is_nullable: 'YES',
                column_default: "''::text",
              },
            ],
          };
        }
        return {
          rows: [
            {
              index_name: 'sales_idempotency_key_unique_idx',
              table_name: 'sales',
              is_unique: true,
              is_valid: false,
              is_ready: true,
              is_partial: true,
              key_column_count: 1,
              first_key_expr: 'idempotency_key',
              predicate: "((idempotency_key IS NOT NULL) AND (idempotency_key <> ''::text))",
            },
            {
              index_name: 'products_active_sku_barcode_unique_idx',
              table_name: 'products',
              is_unique: true,
              is_valid: true,
              is_ready: true,
              is_partial: true,
              key_column_count: 1,
              first_key_expr: 'lower(btrim(sku_barcode))',
              predicate: "((is_active = true) AND (btrim(sku_barcode) <> ''::text))",
            },
          ],
        };
      }) as typeof db.execute,
    };

    const mockReport = await verifyDatabaseSchema(mockExecutor);
    assert.equal(mockReport.status, 'FAIL');
    assert.equal(
      mockReport.checks.columns.find((c) => c.name === 'sales.idempotency_key')?.reason,
      'Expected column type text'
    );
    assert.equal(
      mockReport.checks.columns.find((c) => c.name === 'backup_logs.deletion_state')?.reason,
      'Column must be NOT NULL'
    );
    assert.equal(
      mockReport.checks.indexes.find((i) => i.name === 'sales_idempotency_key_unique_idx')?.reason,
      'Index is not valid or ready'
    );
    assert.equal(
      mockReport.checks.indexes.find((i) => i.name === 'products_active_sku_barcode_unique_idx')
        ?.status,
      'PASS'
    );

    // 5. Static safety check: schemaHealthService uses read-only catalog queries only (no DDL/DML)
    const serviceSrc = await fs.readFile(
      path.resolve('src/server/services/schemaHealthService.ts'),
      'utf8'
    );
    assert.equal(
      /\b(CREATE\s+TABLE|CREATE\s+INDEX|ALTER\s+TABLE|DROP\s+TABLE|DROP\s+INDEX|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE\s+)/i.test(
        serviceSrc
      ),
      false,
      'schemaHealthService.ts must contain read-only catalog queries only'
    );
  });
});
