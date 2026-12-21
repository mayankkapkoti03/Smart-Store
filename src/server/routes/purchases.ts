import crypto from 'node:crypto';
import { Router } from 'express';
import { asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  products,
  purchaseItems,
  purchases,
  reorderItems,
  stockMovements,
  supplierPayments,
  suppliers,
} from '../../db/schema.ts';
import {
  requireAdmin,
  requireAnyPermission,
  requireAuth,
  requirePermission,
  type AuthRequest,
} from '../../middleware/auth.ts';
import {
  HttpError,
  getPgErrorInfo,
  handleRouteError,
  logAudit,
  roundMoney,
  todayIsoDate,
  toMoneyStr,
  toNum,
  toQtyStr,
  validateIndianPhone,
} from '../helpers.ts';

const router = Router();

const VALID_SUPPLIER_PAYMENT_METHODS = new Set(['cash', 'upi', 'bank_transfer', 'cheque']);
const MAX_PURCHASE_NUMBER_ATTEMPTS = 5;

function normalizeSupplierPaymentMethod(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') {
    return 'cash';
  }
  if (typeof raw !== 'string') {
    throw new HttpError(
      400,
      'Invalid payment method. Allowed: cash, upi, bank_transfer, cheque',
      'INVALID_PAYMENT_METHOD'
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (!VALID_SUPPLIER_PAYMENT_METHODS.has(normalized)) {
    throw new HttpError(
      400,
      `Invalid payment method "${normalized}". Allowed: cash, upi, bank_transfer, cheque`,
      'INVALID_PAYMENT_METHOD'
    );
  }
  return normalized;
}

export function generatePurchaseNumber(dateCompact = todayIsoDate().replaceAll('-', '')): string {
  const randomSuffix = crypto.randomInt(100000, 1000000);
  return `PO-${dateCompact}-${randomSuffix}`;
}

export function isPurchaseNumberUniqueConflict(error: unknown): boolean {
  const pgInfo = getPgErrorInfo(error);
  if (pgInfo.code !== '23505') return false;
  const hay = `${pgInfo.constraint ?? ''} ${pgInfo.detail ?? ''} ${pgInfo.message ?? ''}`.toLowerCase();
  return hay.includes('purchase_number');
}

export async function runWithPurchaseNumberRetry<T>(
  operation: (purchaseNumber: string, attempt: number) => Promise<T>,
  options: {
    maxAttempts?: number;
    generateNumber?: () => string;
  } = {}
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? MAX_PURCHASE_NUMBER_ATTEMPTS;
  const generateNumber = options.generateNumber ?? (() => generatePurchaseNumber());
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const candidate = generateNumber();
    try {
      return await operation(candidate, attempt);
    } catch (error) {
      if (!isPurchaseNumberUniqueConflict(error)) {
        throw error;
      }
      if (attempt >= maxAttempts) {
        throw new HttpError(
          409,
          'Could not generate a unique purchase order number. Please try again.',
          'PURCHASE_NUMBER_CONFLICT'
        );
      }
    }
  }
  throw new HttpError(
    409,
    'Could not generate a unique purchase order number. Please try again.',
    'PURCHASE_NUMBER_CONFLICT'
  );
}

async function syncPurchasePaymentSummary(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  purchaseId: number,
  totalAmount: number
) {
  const payRows = await tx
    .select()
    .from(supplierPayments)
    .where(eq(supplierPayments.purchaseId, purchaseId));
  const totalPaid = roundMoney(payRows.reduce((acc, r) => acc + toNum(r.amount), 0));
  const clampedPaid = Math.min(totalAmount, totalPaid);
  const paymentStatus =
    clampedPaid >= totalAmount - 0.01 ? 'paid' : clampedPaid > 0 ? 'partial' : 'unpaid';

  const [saved] = await tx
    .update(purchases)
    .set({
      amountPaid: toMoneyStr(clampedPaid),
      paymentStatus,
    })
    .where(eq(purchases.id, purchaseId))
    .returning();

  return saved;
}

router.get(
  '/suppliers',
  requireAuth,
  requireAnyPermission('canViewPurchases', 'canManagePurchases'),
  async (_req: AuthRequest, res) => {
  try {
    const [allSuppliers, allProducts, allPurchases, allPayments] = await Promise.all([
      db.select().from(suppliers).where(eq(suppliers.isActive, true)).orderBy(suppliers.name),
      db.select().from(products).where(eq(products.isActive, true)),
      db.select().from(purchases).orderBy(desc(purchases.purchaseDate)),
      db.select().from(supplierPayments).orderBy(desc(supplierPayments.paymentDate)),
    ]);

    const confirmedPurchases = allPurchases.filter((p) => p.status === 'confirmed');
    const confirmedPurchaseIds = new Set(confirmedPurchases.map((p) => p.id));

    const paymentsBySupplier = new Map<number, Array<Record<string, unknown>>>();
    for (const p of allPayments) {
      if (!confirmedPurchaseIds.has(p.purchaseId)) continue;
      const arr = paymentsBySupplier.get(p.supplierId) ?? [];
      arr.push({ ...p, amount: toNum(p.amount) });
      paymentsBySupplier.set(p.supplierId, arr);
    }

    const list = allSuppliers.map((s) => {
      const suppliedProducts = allProducts.filter((p) => p.supplierId === s.id);
      const supplierPurchases = confirmedPurchases.filter((p) => p.supplierId === s.id);
      const supplierPayRows = paymentsBySupplier.get(s.id) ?? [];
      const totalPurchased = supplierPurchases.reduce((acc, p) => acc + toNum(p.totalAmount), 0);
      const totalPaid =
        supplierPayRows.length > 0
          ? supplierPayRows.reduce((acc, p) => acc + toNum(p.amount), 0)
          : supplierPurchases.reduce((acc, p) => acc + toNum(p.amountPaid), 0);
      const outstandingPayable = Math.max(0, totalPurchased - totalPaid);

      return {
        ...s,
        productCount: suppliedProducts.length,
        productsSupplied: suppliedProducts.map((p) => ({
          id: p.id,
          name: p.name,
          stockQuantity: toNum(p.stockQuantity),
          unit: p.unit,
        })),
        purchaseCount: supplierPurchases.length,
        totalPurchased: Number(totalPurchased.toFixed(2)),
        totalPaid: Number(totalPaid.toFixed(2)),
        outstandingPayable: Number(outstandingPayable.toFixed(2)),
        payments: supplierPayRows.slice(0, 20),
      };
    });

    res.json({ suppliers: list });
  } catch (error) {
    handleRouteError(res, 'Failed to fetch suppliers', error);
  }
});

router.post(
  '/suppliers',
  requireAuth,
  requirePermission('canManagePurchases'),
  async (req: AuthRequest, res) => {
    try {
      const b = req.body ?? {};
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (!name) throw new HttpError(400, 'Supplier name is required');

      const phone = validateIndianPhone(b.phone, false);

      const created = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(suppliers)
          .values({
            name,
            phone,
            address: typeof b.address === 'string' ? b.address.trim() : '',
            notes: typeof b.notes === 'string' ? b.notes.trim() : '',
          })
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'CREATE_SUPPLIER',
          entityType: 'supplier',
          entityId: row.id,
          newValues: { name, phone: row.phone },
        });
        return row;
      });

      res.status(201).json({ supplier: created });
    } catch (error) {
      handleRouteError(res, 'Failed to create supplier', error);
    }
  }
);

router.put(
  '/suppliers/:id',
  requireAuth,
  requirePermission('canManagePurchases'),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid supplier ID');
      const b = req.body ?? {};
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (!name) throw new HttpError(400, 'Supplier name is required');

      const phone =
        b.phone !== undefined ? validateIndianPhone(b.phone, false) : undefined;

      const updated = await db.transaction(async (tx) => {
        const existing = await tx
          .select()
          .from(suppliers)
          .where(eq(suppliers.id, id))
          .for('update')
          .limit(1);
        if (existing.length === 0) throw new HttpError(404, 'Supplier not found');

        const [row] = await tx
          .update(suppliers)
          .set({
            name,
            phone: phone !== undefined ? phone : existing[0].phone,
            address: typeof b.address === 'string' ? b.address.trim() : existing[0].address,
            notes: typeof b.notes === 'string' ? b.notes.trim() : existing[0].notes,
          })
          .where(eq(suppliers.id, id))
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'UPDATE_SUPPLIER',
          entityType: 'supplier',
          entityId: id,
          oldValues: { name: existing[0].name, phone: existing[0].phone },
          newValues: { name: row.name, phone: row.phone },
        });
        return row;
      });

      res.json({ supplier: updated });
    } catch (error) {
      handleRouteError(res, 'Failed to update supplier', error);
    }
  }
);

router.delete('/suppliers/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid supplier ID');
    const [updated] = await db
      .update(suppliers)
      .set({ isActive: false })
      .where(eq(suppliers.id, id))
      .returning();
    if (!updated) throw new HttpError(404, 'Supplier not found');
    res.json({ supplier: updated });
  } catch (error) {
    handleRouteError(res, 'Failed to deactivate supplier', error);
  }
});

router.get(
  '/purchases',
  requireAuth,
  requireAnyPermission('canViewPurchases', 'canManagePurchases'),
  async (_req: AuthRequest, res) => {
  try {
    const [allPurchases, allItems, allSuppliers, allPayments] = await Promise.all([
      db.select().from(purchases).orderBy(desc(purchases.purchaseDate)).limit(200),
      db.select().from(purchaseItems),
      db.select().from(suppliers),
      db.select().from(supplierPayments).orderBy(desc(supplierPayments.paymentDate)),
    ]);

    const supplierMap = new Map(allSuppliers.map((s) => [s.id, s]));
    const itemsMap = new Map<number, Array<Record<string, unknown>>>();
    for (const item of allItems) {
      const arr = itemsMap.get(item.purchaseId) ?? [];
      arr.push({
        ...item,
        quantity: toNum(item.quantity),
        purchasePrice: toNum(item.purchasePrice),
        lineTotal: toNum(item.lineTotal),
      });
      itemsMap.set(item.purchaseId, arr);
    }

    const paymentsMap = new Map<number, Array<Record<string, unknown>>>();
    for (const pay of allPayments) {
      const arr = paymentsMap.get(pay.purchaseId) ?? [];
      arr.push({
        ...pay,
        amount: toNum(pay.amount),
      });
      paymentsMap.set(pay.purchaseId, arr);
    }

    const list = allPurchases.map((p) => {
      const isConfirmed = p.status === 'confirmed';
      const payRows = isConfirmed ? paymentsMap.get(p.id) ?? [] : [];
      const paidSum = isConfirmed
        ? payRows.length > 0
          ? payRows.reduce((acc, r) => acc + toNum(r.amount), 0)
          : toNum(p.amountPaid)
        : 0;
      return {
        ...p,
        totalAmount: toNum(p.totalAmount),
        amountPaid: Number(paidSum.toFixed(2)),
        balanceDue: isConfirmed
          ? Math.max(0, Number((toNum(p.totalAmount) - paidSum).toFixed(2)))
          : 0,
        paymentStatus: isConfirmed ? p.paymentStatus : 'unpaid',
        supplierName: supplierMap.get(p.supplierId)?.name ?? `Supplier #${p.supplierId}`,
        items: itemsMap.get(p.id) ?? [],
        payments: payRows,
      };
    });

    res.json({ purchases: list });
  } catch (error) {
    handleRouteError(res, 'Failed to fetch purchases', error);
  }
});

async function applyPurchaseStockIncrease(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  purchaseId: number,
  purchaseNumber: string,
  items: Array<{ productId: number; quantity: number; purchasePrice: number }>,
  userId: number
) {
  // Consolidate duplicate productIds and lock sorted by productId to avoid deadlocks/lost updates
  const consolidated = new Map<number, { productId: number; quantity: number; purchasePrice: number }>();
  for (const item of items) {
    const existing = consolidated.get(item.productId);
    if (existing) {
      existing.quantity = Math.round((existing.quantity + item.quantity) * 1000) / 1000;
      existing.purchasePrice = item.purchasePrice;
    } else {
      consolidated.set(item.productId, { ...item });
    }
  }

  const sortedIds = Array.from(consolidated.keys()).sort((a, b) => a - b);
  if (sortedIds.length === 0) return;

  const lockedProducts = await tx
    .select()
    .from(products)
    .where(inArray(products.id, sortedIds))
    .orderBy(asc(products.id))
    .for('update');
  const productMap = new Map(lockedProducts.map((p) => [p.id, p]));

  for (const pid of sortedIds) {
    const item = consolidated.get(pid)!;
    const product = productMap.get(pid);
    if (!product) throw new HttpError(404, `Product #${pid} not found`);

    const prevStock = toNum(product.stockQuantity);
    const nextStock = Math.round((prevStock + item.quantity) * 1000) / 1000;

    await tx
      .update(products)
      .set({
        stockQuantity: toQtyStr(nextStock),
        purchasePrice: toMoneyStr(item.purchasePrice),
        updatedAt: new Date(),
      })
      .where(eq(products.id, pid));

    await tx.insert(stockMovements).values({
      productId: pid,
      movementType: 'purchase',
      quantityChange: toQtyStr(item.quantity),
      previousStock: toQtyStr(prevStock),
      newStock: toQtyStr(nextStock),
      referenceType: 'purchase',
      referenceId: purchaseId,
      notes: `Restocked via ${purchaseNumber}`,
      createdByUserId: userId,
    });

    await tx.delete(reorderItems).where(eq(reorderItems.productId, pid));
  }
}

router.post(
  '/purchases',
  requireAuth,
  requirePermission('canManagePurchases'),
  async (req: AuthRequest, res) => {
    try {
      const b = req.body ?? {};
      const supplierId = Number(b.supplierId);
      if (!Number.isInteger(supplierId)) throw new HttpError(400, 'Please select a supplier');

      const itemsInput = Array.isArray(b.items) ? b.items : [];
      if (itemsInput.length === 0) {
        throw new HttpError(400, 'Add at least one purchased product');
      }

      const status = b.status === 'draft' ? 'draft' : 'confirmed';
      const notes = typeof b.notes === 'string' ? b.notes.trim() : '';
      const paymentMethod = normalizeSupplierPaymentMethod(b.paymentMethod);
      const paymentReference =
        typeof b.paymentReference === 'string' ? b.paymentReference.trim() : '';
      const paymentDate = b.paymentDate ? new Date(b.paymentDate) : new Date();
      if (Number.isNaN(paymentDate.getTime())) {
        throw new HttpError(400, 'Invalid payment date');
      }

      const created = await runWithPurchaseNumberRetry(async (purchaseNumber) => {
        return db.transaction(async (tx) => {
          const supRows = await tx
            .select()
            .from(suppliers)
            .where(eq(suppliers.id, supplierId))
            .limit(1);
          if (supRows.length === 0) throw new HttpError(404, 'Supplier not found');
          if (!supRows[0].isActive) {
            throw new HttpError(
              400,
              'Selected supplier is inactive. Reactivate the supplier before creating a purchase.',
              'SUPPLIER_INACTIVE'
            );
          }

          let totalAmount = 0;
          const prepared: Array<{
            productId: number;
            name: string;
            quantity: number;
            purchasePrice: number;
            lineTotal: number;
          }> = [];

          for (const raw of itemsInput) {
            const pid = Number(raw.productId);
            const qty = toNum(raw.quantity, 0);
            const price = toNum(raw.purchasePrice, 0);
            if (!Number.isInteger(pid) || qty <= 0 || price < 0) {
              throw new HttpError(400, 'Invalid product quantity or purchase price');
            }
            const pRows = await tx.select().from(products).where(eq(products.id, pid)).limit(1);
            if (pRows.length === 0) throw new HttpError(404, `Product #${pid} not found`);
            if (!pRows[0].isActive) {
              throw new HttpError(
                400,
                `Product "${pRows[0].name}" is inactive and cannot be purchased. Reactivate it first.`,
                'PRODUCT_INACTIVE'
              );
            }

            const lineTotal = roundMoney(qty * price);
            totalAmount = roundMoney(totalAmount + lineTotal);
            prepared.push({
              productId: pid,
              name: pRows[0].name,
              quantity: qty,
              purchasePrice: price,
              lineTotal,
            });
          }

          let amountPaid = 0;
          let paymentStatus: 'paid' | 'partial' | 'unpaid' = 'unpaid';

          if (status === 'confirmed') {
            const rawPaid =
              b.paymentStatus === 'paid'
                ? totalAmount
                : b.paymentStatus === 'unpaid'
                  ? 0
                  : toNum(b.amountPaid, totalAmount);

            if (rawPaid > totalAmount + 0.01) {
              throw new HttpError(
                400,
                `Initial amount paid (₹${rawPaid.toFixed(2)}) cannot exceed total purchase amount (₹${totalAmount.toFixed(2)})`
              );
            }

            amountPaid = roundMoney(Math.min(totalAmount, Math.max(0, rawPaid)));
            paymentStatus =
              amountPaid >= totalAmount - 0.01
                ? 'paid'
                : amountPaid > 0
                  ? 'partial'
                  : 'unpaid';
          }

          const [purchaseRow] = await tx
            .insert(purchases)
            .values({
              purchaseNumber,
              supplierId,
              totalAmount: toMoneyStr(totalAmount),
              amountPaid: toMoneyStr(amountPaid),
              paymentStatus,
              status,
              notes,
              createdByUserId: req.dbUser!.id,
            })
            .returning();

        for (const item of prepared) {
          await tx.insert(purchaseItems).values({
            purchaseId: purchaseRow.id,
            productId: item.productId,
            productNameSnapshot: item.name,
            quantity: toQtyStr(item.quantity),
            purchasePrice: toMoneyStr(item.purchasePrice),
            lineTotal: toMoneyStr(item.lineTotal),
          });
        }

        if (status === 'confirmed' && amountPaid > 0) {
          await tx.insert(supplierPayments).values({
            supplierId,
            purchaseId: purchaseRow.id,
            amount: toMoneyStr(amountPaid),
            paymentMethod,
            paymentDate,
            reference: paymentReference,
            description: `Initial payment for ${purchaseNumber}`,
            recordedByUserId: req.dbUser!.id,
          });
        }

        if (status === 'confirmed') {
          await applyPurchaseStockIncrease(
            tx,
            purchaseRow.id,
            purchaseNumber,
            prepared,
            req.dbUser!.id
          );
        }

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'CREATE_PURCHASE',
          entityType: 'purchase',
          entityId: purchaseRow.id,
          newValues: {
            purchaseNumber,
            supplierId,
            totalAmount,
            amountPaid,
            paymentMethod: amountPaid > 0 ? paymentMethod : 'unpaid',
            paymentStatus,
            status,
          },
        });

          return purchaseRow;
        });
      });

      res.status(201).json({ purchase: created });
    } catch (error) {
      handleRouteError(res, 'Failed to record purchase', error);
    }
  }
);

router.post(
  '/purchases/:id/confirm',
  requireAuth,
  requirePermission('canManagePurchases'),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid purchase ID');

      const updated = await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(purchases)
          .where(eq(purchases.id, id))
          .for('update')
          .limit(1);
        if (rows.length === 0) throw new HttpError(404, 'Purchase not found');
        const p = rows[0];
        if (p.status !== 'draft') {
          throw new HttpError(
            400,
            p.status === 'confirmed'
              ? 'Purchase is already confirmed'
              : `Cannot confirm purchase with status "${p.status}"`
          );
        }

        const items = await tx
          .select()
          .from(purchaseItems)
          .where(eq(purchaseItems.purchaseId, id));

        await applyPurchaseStockIncrease(
          tx,
          p.id,
          p.purchaseNumber,
          items.map((i) => ({
            productId: i.productId,
            quantity: toNum(i.quantity),
            purchasePrice: toNum(i.purchasePrice),
          })),
          req.dbUser!.id
        );

        const existingPayments = await tx
          .select()
          .from(supplierPayments)
          .where(eq(supplierPayments.purchaseId, id));
        const total = toNum(p.totalAmount);
        const paidSum = roundMoney(existingPayments.reduce((acc, r) => acc + toNum(r.amount), 0));
        const clampedPaid = Math.min(total, paidSum);
        const normalizedPaymentStatus =
          clampedPaid >= total - 0.01 ? 'paid' : clampedPaid > 0 ? 'partial' : 'unpaid';

        const [saved] = await tx
          .update(purchases)
          .set({
            status: 'confirmed',
            amountPaid: toMoneyStr(clampedPaid),
            paymentStatus: normalizedPaymentStatus,
          })
          .where(eq(purchases.id, id))
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'CONFIRM_PURCHASE',
          entityType: 'purchase',
          entityId: id,
          oldValues: { status: p.status },
          newValues: { status: 'confirmed' },
          details: { purchaseNumber: p.purchaseNumber },
        });

        return saved;
      });

      res.json({ purchase: updated });
    } catch (error) {
      handleRouteError(res, 'Failed to confirm purchase', error);
    }
  }
);

router.post(
  '/purchases/:id/pay',
  requireAuth,
  requirePermission('canManagePurchases'),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid purchase ID');

      const b = req.body ?? {};
      const amount = roundMoney(toNum(b.amount, 0));
      if (amount <= 0) throw new HttpError(400, 'Payment amount must be greater than zero');

      const paymentMethod = normalizeSupplierPaymentMethod(b.paymentMethod);
      const reference = typeof b.reference === 'string' ? b.reference.trim() : '';
      const description = typeof b.description === 'string' ? b.description.trim() : '';
      const paymentDate = b.paymentDate ? new Date(b.paymentDate) : new Date();
      if (Number.isNaN(paymentDate.getTime())) {
        throw new HttpError(400, 'Invalid payment date');
      }

      const result = await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(purchases)
          .where(eq(purchases.id, id))
          .for('update')
          .limit(1);
        if (rows.length === 0) throw new HttpError(404, 'Purchase not found');

        const p = rows[0];
        if (p.status !== 'confirmed') {
          throw new HttpError(
            400,
            `Cannot record payment for draft purchase ${p.purchaseNumber}. Confirm stock receipt first.`
          );
        }
        const total = toNum(p.totalAmount);
        const existingPayments = await tx
          .select()
          .from(supplierPayments)
          .where(eq(supplierPayments.purchaseId, id));
        const currentPaid =
          existingPayments.length > 0
            ? roundMoney(existingPayments.reduce((acc, r) => acc + toNum(r.amount), 0))
            : toNum(p.amountPaid);

        const remainingDue = roundMoney(Math.max(0, total - currentPaid));
        if (remainingDue <= 0) {
          throw new HttpError(400, `Purchase ${p.purchaseNumber} is already fully paid`);
        }
        if (amount > remainingDue + 0.01) {
          throw new HttpError(
            400,
            `Payment (₹${amount.toFixed(2)}) exceeds remaining supplier balance (₹${remainingDue.toFixed(2)})`
          );
        }

        const [paymentRow] = await tx
          .insert(supplierPayments)
          .values({
            supplierId: p.supplierId,
            purchaseId: p.id,
            amount: toMoneyStr(amount),
            paymentMethod,
            paymentDate,
            reference,
            description: description || `Payment towards ${p.purchaseNumber}`,
            recordedByUserId: req.dbUser!.id,
          })
          .returning();

        const saved = await syncPurchasePaymentSummary(tx, p.id, total);

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'SUPPLIER_PAYMENT',
          entityType: 'purchase',
          entityId: id,
          oldValues: { amountPaid: currentPaid, paymentStatus: p.paymentStatus },
          newValues: {
            amountPaid: toNum(saved.amountPaid),
            paymentStatus: saved.paymentStatus,
            paymentId: paymentRow.id,
            paymentMethod,
            reference,
          },
          details: { purchaseNumber: p.purchaseNumber, paymentAdded: amount },
        });

        return { purchase: saved, payment: paymentRow };
      });

      res.json(result);
    } catch (error) {
      handleRouteError(res, 'Failed to record supplier payment', error);
    }
  }
);

export default router;
