import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type Server } from 'node:http';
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
const { setTokenVerifierForTest } = await import('../src/middleware/auth.ts');
const { createApiApp } = await import('../server.ts');
const {
  getBackupDir,
  pruneExpiredBackups,
  pruneExpiredBackupsDetailed,
  resolveSafeBackupPath,
  restoreBackupIntoIsolatedSchema,
  runScheduledBackupOnce,
  startScheduledBackupLoop,
  stopScheduledBackupLoop,
  verifyBackupFileById,
} = await import('../src/server/services/backupService.ts');
const { resetSupabaseBackupClient } = await import('../src/lib/supabase.ts');
const { backupLogs, auditLogs, products, salePayments, saleRefunds, supplierPayments, users } = await import('../src/db/schema.ts');
const { desc, eq } = await import('drizzle-orm');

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
  const app = createApiApp();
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

  test('10. Supabase Storage Cloud Backups, Cloud Fallback Download, Upload Failure Safety, Restore, 90-Day Retention & RBAC', async () => {
    // In-process HTTP server implementing Supabase Storage v1 REST endpoints so the real @supabase/supabase-js SDK executes over HTTP
    const cloudBucketName = 'coco-smart-store-backups';
    const cloudObjects = new Map<string, { buffer: Buffer; createdAt: string }>();
    let bucketIsPublic = false;
    let forceUploadFailure = false;

    const supabaseMockServer = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const authHeader = String(req.headers['authorization'] || '');
      const apiKeyHeader = String(req.headers['apikey'] || '');

      if (authHeader !== 'Bearer sb_secret_test_only' || apiKeyHeader !== 'sb_secret_test_only') {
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
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: cloudBucketName,
              name: cloudBucketName,
              public: bucketIsPublic,
            })
          );
          return;
        }

        // POST /storage/v1/object/list/:bucket
        if (req.method === 'POST' && pathname === `/storage/v1/object/list/${cloudBucketName}`) {
          let search = '';
          try {
            const parsed = JSON.parse(bodyBuf.toString('utf8')) as { search?: string };
            search = parsed.search || '';
          } catch {
            search = '';
          }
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
          if (forceUploadFailure) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ statusCode: '500', error: 'InternalError', message: 'Simulated Supabase outage' }));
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
          const objectName = decodeURIComponent(pathname.slice(objPrefix.length));
          const found = cloudObjects.get(objectName);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' }));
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
      // 1. Public bucket security check rejects public bucket
      bucketIsPublic = true;
      const publicCheck = await api('/api/backups', { token: 'token-admin' });
      assert.equal(publicCheck.status, 200);
      assert.equal(publicCheck.json.cloudStatus.status, 'error');
      assert.equal(publicCheck.json.cloudStatus.isPrivate, false);

      // 2. Private bucket passes connection check (no secret key leaked in response!)
      bucketIsPublic = false;
      const connRes = await api('/api/backups', { token: 'token-admin' });
      assert.equal(connRes.status, 200);
      assert.equal(connRes.json.cloudStatus.provider, 'Supabase Storage');
      assert.equal(connRes.json.cloudStatus.status, 'connected');
      assert.equal(connRes.json.cloudStatus.isPrivate, true);
      assert.equal(connRes.json.cloudStatus.bucket, cloudBucketName);
      assert.equal(JSON.stringify(connRes.json).includes('sb_secret_test_only'), false);

      // 3. Admin triggers manual backup -> uploaded to Supabase Storage & verified (size + SHA-256)
      const uploadRes = await api('/api/backups/run', { method: 'POST', token: 'token-admin' });
      assert.equal(uploadRes.status, 201);
      const cloudBackupId = uploadRes.json.backup.id as number;
      const cloudFileName = uploadRes.json.backup.fileName as string;
      const cloudChecksum = uploadRes.json.backup.checksumSha256 as string;
      createdBackupFiles.push(cloudFileName);

      assert.equal(uploadRes.json.backup.cloud.verified, true);
      assert.equal(uploadRes.json.backup.cloud.bucket, cloudBucketName);
      assert.ok(cloudObjects.has(cloudFileName));

      // 4. Listing shows cloud + local storage location
      const listAfterUpload = await api('/api/backups', { token: 'token-admin' });
      assert.equal(listAfterUpload.status, 200);
      const listedItem = (listAfterUpload.json.backups as Array<Record<string, any>>).find(
        (b) => b.id === cloudBackupId
      );
      assert.ok(listedItem);
      assert.equal(listedItem.storageLocation, 'supabase+local');
      assert.equal(listedItem.cloudAvailable, true);
      assert.equal(listedItem.localAvailable, true);

      // 5. Simulate ephemeral container restart (delete local file) -> download & verify transparently recover from Supabase Storage!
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

      // 6. Simulate Supabase upload failure -> returns 502 error, retains local backup file, logs cloud_failed status
      forceUploadFailure = true;
      const failCloudRes = await api('/api/backups/run', { method: 'POST', token: 'token-admin' });
      assert.equal(failCloudRes.status, 502);
      forceUploadFailure = false;

      const failedLogs = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.status, 'cloud_failed'))
        .orderBy(desc(backupLogs.id));
      assert.ok(failedLogs.length >= 1);
      const retainedFile = failedLogs[0].fileName;
      createdBackupFiles.push(retainedFile);
      const retainedStat = await fs.stat(resolveSafeBackupPath(retainedFile));
      assert.ok(retainedStat.size > 0);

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

      // Mismatched filename confirmation is rejected (400)
      const badConfirmRestore = await api(`/api/backups/${cloudBackupId}/restore`, {
        method: 'POST',
        token: 'token-admin',
        body: { confirmRestore: true, confirmFileName: 'wrong-file.json' },
      });
      assert.equal(badConfirmRestore.status, 400);

      // Confirmed restore creates safety backup first and restores DB back to snapshot state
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

      // Product created AFTER cloudBackupId snapshot should no longer exist after restore
      const checkTempProd = await api(`/api/products/${tempProdId}`, { token: 'token-admin' });
      assert.equal(checkTempProd.status, 404);

      // Restore audit log recorded
      const restoreAudits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.action, 'RESTORE_DATABASE_BACKUP'))
        .orderBy(desc(auditLogs.id));
      assert.ok(restoreAudits.length >= 1);

      // 9. 90-day Retention Cleanup prunes expired cloud & local backups while NEVER deleting latest verified backup
      const staleCloudName = 'coco-backup-2020-01-01T00-00-00-000Z-stalecloud.json';
      cloudObjects.set(staleCloudName, {
        buffer: Buffer.from('{}', 'utf8'),
        createdAt: '2020-01-01T00:00:00.000Z',
      });
      const pruneRes = await pruneExpiredBackupsDetailed(90);
      assert.ok(pruneRes.cloudPruned >= 1);
      assert.equal(cloudObjects.has(staleCloudName), false);
      assert.equal(cloudObjects.has(restoreRes.json.safetyBackup.fileName), true);

      // Admin delete refuses deleting the last remaining verified backup
      const allSuccess = await db
        .select()
        .from(backupLogs)
        .where(eq(backupLogs.status, 'success'))
        .orderBy(desc(backupLogs.id));
      for (let i = 1; i < allSuccess.length; i++) {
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
});


