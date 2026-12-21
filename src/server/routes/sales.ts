import { Router } from 'express';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  creditTransactions,
  customers,
  dailyCashClosings,
  products,
  saleItems,
  salePayments,
  saleRefundItems,
  saleRefunds,
  sales,
  stockMovements,
} from '../../db/schema.ts';
import {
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
  toIstDateStr,
  todayIsoDate,
  toMoneyStr,
  toNum,
  toQtyStr,
  validateIsoDate,
} from '../helpers.ts';
import { recalculateCustomerBalances } from './customers.ts';

const router = Router();

const VALID_PAYMENT_METHODS = new Set(['cash', 'upi', 'credit']);

router.get('/', requireAuth, requirePermission('canViewSales'), async (req: AuthRequest, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const paymentMethod =
      typeof req.query.paymentMethod === 'string' ? req.query.paymentMethod : 'all';
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';

    const [allSales, allItems, allPayments, allRefunds, allRefundItems, allCustomers] =
      await Promise.all([
        db.select().from(sales).orderBy(desc(sales.saleDate)).limit(200),
        db.select().from(saleItems),
        db.select().from(salePayments).orderBy(asc(salePayments.id)),
        db.select().from(saleRefunds).orderBy(asc(saleRefunds.id)),
        db.select().from(saleRefundItems),
        db.select().from(customers),
      ]);

    const customerMap = new Map(allCustomers.map((c) => [c.id, c]));
    const itemsBySale = new Map<number, Array<Record<string, unknown>>>();
    for (const item of allItems) {
      const arr = itemsBySale.get(item.saleId) ?? [];
      arr.push({
        ...item,
        quantity: toNum(item.quantity),
        unitPrice: toNum(item.unitPrice),
        originalUnitPrice:
          item.originalUnitPrice !== null ? toNum(item.originalUnitPrice) : toNum(item.unitPrice),
        purchasePriceAtSale: toNum(item.purchasePriceAtSale),
        lineTotal: toNum(item.lineTotal),
      });
      itemsBySale.set(item.saleId, arr);
    }

    const paymentsBySale = new Map<number, Array<Record<string, unknown>>>();
    for (const p of allPayments) {
      const arr = paymentsBySale.get(p.saleId) ?? [];
      arr.push({
        ...p,
        amount: toNum(p.amount),
      });
      paymentsBySale.set(p.saleId, arr);
    }

    const refundItemsByRefund = new Map<number, Array<Record<string, unknown>>>();
    for (const ri of allRefundItems) {
      const arr = refundItemsByRefund.get(ri.refundId) ?? [];
      arr.push({
        ...ri,
        quantity: toNum(ri.quantity),
      });
      refundItemsByRefund.set(ri.refundId, arr);
    }

    const refundsBySale = new Map<number, Array<Record<string, unknown>>>();
    const refundedSumBySale = new Map<number, number>();
    for (const r of allRefunds) {
      const amt = toNum(r.amount);
      const arr = refundsBySale.get(r.saleId) ?? [];
      arr.push({
        ...r,
        amount: amt,
        items: refundItemsByRefund.get(r.id) ?? [],
      });
      refundsBySale.set(r.saleId, arr);
      refundedSumBySale.set(r.saleId, roundMoney((refundedSumBySale.get(r.saleId) ?? 0) + amt));
    }

    let list = allSales.map((s) => {
      const cust = s.customerId ? customerMap.get(s.customerId) : undefined;
      return {
        ...s,
        subtotal: toNum(s.subtotal),
        discountAmount: toNum(s.discountAmount),
        totalAmount: toNum(s.totalAmount),
        amountPaid: toNum(s.amountPaid),
        refundedAmount: refundedSumBySale.get(s.id) ?? 0,
        customerName: cust?.fullName ?? 'Walk-in Customer',
        customerMobile: cust?.mobile ?? '',
        items: itemsBySale.get(s.id) ?? [],
        payments: paymentsBySale.get(s.id) ?? [],
        refunds: refundsBySale.get(s.id) ?? [],
      };
    });

    if (q) {
      list = list.filter(
        (s) =>
          s.invoiceNumber.toLowerCase().includes(q) ||
          s.customerName.toLowerCase().includes(q) ||
          s.customerMobile.toLowerCase().includes(q)
      );
    }
    if (paymentMethod !== 'all') {
      list = list.filter(
        (s) =>
          s.paymentMethod === paymentMethod ||
          s.payments.some((p) => p.paymentMethod === paymentMethod)
      );
    }
    if (status !== 'all') {
      list = list.filter((s) => s.status === status);
    }

    res.json({ sales: list });
  } catch (error) {
    handleRouteError(res, 'Failed to fetch sales', error);
  }
});

router.get('/:id', requireAuth, requirePermission('canViewSales'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid sale ID');

    const [saleRows, items, payments, refundRows] = await Promise.all([
      db.select().from(sales).where(eq(sales.id, id)).limit(1),
      db.select().from(saleItems).where(eq(saleItems.saleId, id)),
      db.select().from(salePayments).where(eq(salePayments.saleId, id)).orderBy(asc(salePayments.id)),
      db.select().from(saleRefunds).where(eq(saleRefunds.saleId, id)).orderBy(asc(saleRefunds.id)),
    ]);

    if (saleRows.length === 0) throw new HttpError(404, 'Sale not found');
    const s = saleRows[0];

    const refundIds = refundRows.map((r) => r.id);
    const refundItemRows =
      refundIds.length > 0
        ? await db.select().from(saleRefundItems).where(inArray(saleRefundItems.refundId, refundIds))
        : [];
    const refundItemsMap = new Map<number, Array<Record<string, unknown>>>();
    for (const ri of refundItemRows) {
      const arr = refundItemsMap.get(ri.refundId) ?? [];
      arr.push({ ...ri, quantity: toNum(ri.quantity) });
      refundItemsMap.set(ri.refundId, arr);
    }

    let customer = null;
    if (s.customerId) {
      const custRows = await db
        .select()
        .from(customers)
        .where(eq(customers.id, s.customerId))
        .limit(1);
      if (custRows.length > 0) customer = custRows[0];
    }

    const refundedAmount = roundMoney(refundRows.reduce((acc, r) => acc + toNum(r.amount), 0));

    res.json({
      sale: {
        ...s,
        subtotal: toNum(s.subtotal),
        discountAmount: toNum(s.discountAmount),
        totalAmount: toNum(s.totalAmount),
        amountPaid: toNum(s.amountPaid),
        refundedAmount,
        customerName: customer?.fullName ?? 'Walk-in Customer',
        customerMobile: customer?.mobile ?? '',
        items: items.map((i) => ({
          ...i,
          quantity: toNum(i.quantity),
          unitPrice: toNum(i.unitPrice),
          originalUnitPrice:
            i.originalUnitPrice !== null ? toNum(i.originalUnitPrice) : toNum(i.unitPrice),
          lineTotal: toNum(i.lineTotal),
        })),
        payments: payments.map((p) => ({
          ...p,
          amount: toNum(p.amount),
        })),
        refunds: refundRows.map((r) => ({
          ...r,
          amount: toNum(r.amount),
          items: refundItemsMap.get(r.id) ?? [],
        })),
      },
    });
  } catch (error) {
    handleRouteError(res, 'Failed to fetch sale invoice', error);
  }
});

router.post('/', requireAuth, requirePermission('canBill'), async (req: AuthRequest, res) => {
  try {
    const b = req.body ?? {};
    const itemsInput = Array.isArray(b.items) ? b.items : [];
    if (itemsInput.length === 0) {
      throw new HttpError(400, 'Add at least one product to the billing cart');
    }

    const canOverridePrice =
      req.dbUser!.role === 'admin' || req.dbUser!.permissions.canOverridePrice === true;
    const discountAmount = toNum(b.discountAmount, 0);
    if (discountAmount < 0) {
      throw new HttpError(400, 'Discount amount cannot be negative');
    }
    const allowNegativeStock = Boolean(b.allowNegativeStock && req.dbUser!.role === 'admin');
    const negativeStockReason =
      typeof b.negativeStockReason === 'string' ? b.negativeStockReason.trim() : '';
    const allowExcessDiscount = Boolean(b.allowExcessDiscount && req.dbUser!.role === 'admin');
    const customerId = b.customerId ? Number(b.customerId) : null;
    if (b.customerId !== undefined && b.customerId !== null && b.customerId !== '' && !Number.isInteger(customerId)) {
      throw new HttpError(400, 'Invalid customer ID');
    }
    const notes = typeof b.notes === 'string' ? b.notes.trim() : '';

    const rawIdempotencyKey = b.idempotencyKey;
    if (
      rawIdempotencyKey !== undefined &&
      rawIdempotencyKey !== null &&
      typeof rawIdempotencyKey !== 'string'
    ) {
      throw new HttpError(400, 'idempotencyKey must be a string');
    }
    const trimmedIdempotencyKey =
      typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
    const idempotencyKey = trimmedIdempotencyKey ? trimmedIdempotencyKey.slice(0, 128) : null;

    // 1. Consolidate duplicate product IDs BEFORE locking and validating stock
    interface ConsolidatedRequestItem {
      productId: number;
      quantity: number;
      requestedUnitPrice?: number;
      overrideReason: string;
    }

    const consolidatedMap = new Map<number, ConsolidatedRequestItem>();
    for (const rawItem of itemsInput) {
      const pid = Number(rawItem?.productId);
      const qty = toNum(rawItem?.quantity, 0);
      if (!Number.isInteger(pid) || pid <= 0 || qty <= 0) {
        throw new HttpError(400, 'Each item must have a valid product and positive quantity');
      }

      const requestedUnitPrice =
        rawItem?.unitPrice !== undefined && rawItem?.unitPrice !== null && rawItem?.unitPrice !== ''
          ? toNum(rawItem.unitPrice, -1)
          : undefined;
      if (requestedUnitPrice !== undefined && requestedUnitPrice < 0) {
        throw new HttpError(400, 'Unit price cannot be negative');
      }

      const itemReason =
        typeof rawItem?.overrideReason === 'string'
          ? rawItem.overrideReason.trim()
          : typeof b.priceOverrideReason === 'string'
            ? b.priceOverrideReason.trim()
            : '';

      const existing = consolidatedMap.get(pid);
      if (existing) {
        if (
          requestedUnitPrice !== undefined &&
          existing.requestedUnitPrice !== undefined &&
          Math.abs(requestedUnitPrice - existing.requestedUnitPrice) > 0.001
        ) {
          throw new HttpError(
            400,
            `Duplicate product #${pid} lines must have consistent unit prices`
          );
        }
        existing.quantity = Math.round((existing.quantity + qty) * 1000) / 1000;
        if (requestedUnitPrice !== undefined && existing.requestedUnitPrice === undefined) {
          existing.requestedUnitPrice = requestedUnitPrice;
        }
        if (itemReason && !existing.overrideReason) {
          existing.overrideReason = itemReason;
        }
      } else {
        consolidatedMap.set(pid, {
          productId: pid,
          quantity: qty,
          requestedUnitPrice,
          overrideReason: itemReason,
        });
      }
    }

    const sortedProductIds = Array.from(consolidatedMap.keys()).sort((a, b) => a - b);
    const sortedRequestItems = sortedProductIds.map((pid) => consolidatedMap.get(pid)!);

    // Pre-parse payment specification so idempotent replays can verify payload identity
    type NormalizedPaymentEntry = {
      method: 'cash' | 'upi' | 'credit';
      amount: number;
      reference: string;
    };

    const hasExplicitPaymentsArray = Array.isArray(b.payments) && b.payments.length > 0;
    let parsedExplicitPayments: NormalizedPaymentEntry[] = [];
    let legacyPaymentMethod: 'cash' | 'upi' | 'credit' | null = null;
    let legacyPaymentReference = '';

    if (hasExplicitPaymentsArray) {
      const seenMethods = new Set<string>();
      for (const rawPay of b.payments) {
        const rawMethod = rawPay?.paymentMethod ?? rawPay?.method;
        const method = typeof rawMethod === 'string' ? rawMethod.trim().toLowerCase() : '';
        const amt = roundMoney(toNum(rawPay?.amount, 0));
        const ref = typeof rawPay?.reference === 'string' ? rawPay.reference.trim() : '';
        if (!VALID_PAYMENT_METHODS.has(method)) {
          throw new HttpError(400, 'Payment method must be cash, upi, or credit');
        }
        if (amt < 0) {
          throw new HttpError(400, 'Payment allocation amount cannot be negative');
        }
        if (amt === 0) continue;
        if (seenMethods.has(method)) {
          throw new HttpError(
            400,
            `Duplicate payment method "${method}" in split payments is not allowed`
          );
        }
        seenMethods.add(method);
        parsedExplicitPayments.push({
          method: method as 'cash' | 'upi' | 'credit',
          amount: amt,
          reference: ref,
        });
      }
    } else {
      const rawLegacy =
        typeof b.paymentMethod === 'string' ? b.paymentMethod.trim().toLowerCase() : '';
      if (!VALID_PAYMENT_METHODS.has(rawLegacy)) {
        throw new HttpError(400, 'Payment method must be cash, upi, credit, or split payments');
      }
      legacyPaymentMethod = rawLegacy as 'cash' | 'upi' | 'credit';
      legacyPaymentReference =
        typeof b.paymentReference === 'string' ? b.paymentReference.trim() : '';
    }

    async function loadExistingSaleAndVerifyMatch(
      executor: Pick<typeof db, 'select'>,
      existingSale: typeof sales.$inferSelect
    ) {
      const [dbItems, dbPayments, dbRefunds] = await Promise.all([
        executor
          .select()
          .from(saleItems)
          .where(eq(saleItems.saleId, existingSale.id))
          .orderBy(asc(saleItems.productId)),
        executor
          .select()
          .from(salePayments)
          .where(eq(salePayments.saleId, existingSale.id))
          .orderBy(asc(salePayments.id)),
        executor
          .select()
          .from(saleRefunds)
          .where(eq(saleRefunds.saleId, existingSale.id))
          .orderBy(asc(saleRefunds.id)),
      ]);

      const sameCustomer = (existingSale.customerId ?? null) === (customerId ?? null);
      const sameDiscount =
        Math.abs(toNum(existingSale.discountAmount) - roundMoney(discountAmount)) <= 0.009;
      const sameNotes = (existingSale.notes ?? '') === notes;

      if (!sameCustomer || !sameDiscount || !sameNotes) {
        throw new HttpError(
          409,
          'Idempotency key has already been used for a different sale payload.'
        );
      }

      const sortedDbItems = [...dbItems].sort((a, b) => a.productId - b.productId);
      if (sortedDbItems.length !== sortedRequestItems.length) {
        throw new HttpError(
          409,
          'Idempotency key has already been used for a different sale payload.'
        );
      }

      for (let i = 0; i < sortedDbItems.length; i += 1) {
        const dbItem = sortedDbItems[i];
        const reqItem = sortedRequestItems[i];
        if (
          dbItem.productId !== reqItem.productId ||
          Math.abs(toNum(dbItem.quantity) - reqItem.quantity) > 0.0005
        ) {
          throw new HttpError(
            409,
            'Idempotency key has already been used for a different sale payload.'
          );
        }
        if (reqItem.requestedUnitPrice !== undefined) {
          if (Math.abs(toNum(dbItem.unitPrice) - roundMoney(reqItem.requestedUnitPrice)) > 0.009) {
            throw new HttpError(
              409,
              'Idempotency key has already been used for a different sale payload.'
            );
          }
          const origPrice =
            dbItem.originalUnitPrice !== null
              ? toNum(dbItem.originalUnitPrice)
              : toNum(dbItem.unitPrice);
          const wasOverridden = Math.abs(toNum(dbItem.unitPrice) - origPrice) > 0.009;
          if (wasOverridden && dbItem.overrideReason !== reqItem.overrideReason) {
            throw new HttpError(
              409,
              'Idempotency key has already been used for a different sale payload.'
            );
          }
        } else if (dbItem.isPriceOverridden) {
          throw new HttpError(
            409,
            'Idempotency key has already been used for a different sale payload.'
          );
        }
      }

      const expectedPayments: NormalizedPaymentEntry[] = hasExplicitPaymentsArray
        ? parsedExplicitPayments.length === 0 && toNum(existingSale.totalAmount) === 0
          ? [{ method: 'cash', amount: 0, reference: '' }]
          : [...parsedExplicitPayments]
        : [
            {
              method: legacyPaymentMethod!,
              amount: roundMoney(toNum(existingSale.totalAmount)),
              reference: legacyPaymentReference,
            },
          ];

      const sortedDbPayments = [...dbPayments].sort((a, b) =>
        a.paymentMethod.localeCompare(b.paymentMethod)
      );
      const sortedExpectedPayments = [...expectedPayments].sort((a, b) =>
        a.method.localeCompare(b.method)
      );

      if (sortedDbPayments.length !== sortedExpectedPayments.length) {
        throw new HttpError(
          409,
          'Idempotency key has already been used for a different sale payload.'
        );
      }

      for (let i = 0; i < sortedDbPayments.length; i += 1) {
        const dbPay = sortedDbPayments[i];
        const expPay = sortedExpectedPayments[i];
        if (
          dbPay.paymentMethod !== expPay.method ||
          Math.abs(toNum(dbPay.amount) - expPay.amount) > 0.01 ||
          (dbPay.reference ?? '') !== expPay.reference
        ) {
          throw new HttpError(
            409,
            'Idempotency key has already been used for a different sale payload.'
          );
        }
      }

      let customerRow: typeof customers.$inferSelect | null = null;
      if (existingSale.customerId) {
        const custRows = await executor
          .select()
          .from(customers)
          .where(eq(customers.id, existingSale.customerId))
          .limit(1);
        customerRow = custRows[0] ?? null;
      }

      const refundIds = dbRefunds.map((r) => r.id);
      const refundItemRows =
        refundIds.length > 0
          ? await executor
              .select()
              .from(saleRefundItems)
              .where(inArray(saleRefundItems.refundId, refundIds))
          : [];
      const refundItemsMap = new Map<number, Array<Record<string, unknown>>>();
      for (const ri of refundItemRows) {
        const arr = refundItemsMap.get(ri.refundId) ?? [];
        arr.push({ ...ri, quantity: toNum(ri.quantity) });
        refundItemsMap.set(ri.refundId, arr);
      }
      const refundedAmount = roundMoney(dbRefunds.reduce((acc, r) => acc + toNum(r.amount), 0));

      return {
        existing: true as const,
        payload: {
          sale: {
            ...existingSale,
            subtotal: toNum(existingSale.subtotal),
            discountAmount: toNum(existingSale.discountAmount),
            totalAmount: toNum(existingSale.totalAmount),
            amountPaid: toNum(existingSale.amountPaid),
            refundedAmount,
            customerName: customerRow?.fullName ?? 'Walk-in Customer',
            customerMobile: customerRow?.mobile ?? '',
          },
          items: dbItems.map((i) => ({
            ...i,
            name: i.productNameSnapshot,
            unit: i.unitSnapshot,
            quantity: toNum(i.quantity),
            unitPrice: toNum(i.unitPrice),
            originalUnitPrice:
              i.originalUnitPrice !== null ? toNum(i.originalUnitPrice) : toNum(i.unitPrice),
            purchasePrice: toNum(i.purchasePriceAtSale),
            lineTotal: toNum(i.lineTotal),
          })),
          payments: dbPayments.map((p) => ({ ...p, amount: toNum(p.amount) })),
          refunds: dbRefunds.map((r) => ({
            ...r,
            amount: toNum(r.amount),
            items: refundItemsMap.get(r.id) ?? [],
          })),
        },
      };
    }

    let result:
      | { existing: true; payload: Record<string, unknown> }
      | { existing: false; payload: Record<string, unknown> };

    try {
      result = await db.transaction(async (tx) => {
        // Check idempotency key BEFORE locking/checking stock so retries after full stock depletion succeed idempotently
        if (idempotencyKey) {
          const existingRows = await tx
            .select()
            .from(sales)
            .where(eq(sales.idempotencyKey, idempotencyKey))
            .limit(1);
          if (existingRows.length > 0) {
            return loadExistingSaleAndVerifyMatch(tx, existingRows[0]);
          }
        }

        // Lock product rows deterministically to prevent concurrent overselling & deadlocks
        const lockedProducts = await tx
          .select()
          .from(products)
          .where(inArray(products.id, sortedProductIds))
          .orderBy(asc(products.id))
          .for('update');

      const productMap = new Map(lockedProducts.map((p) => [p.id, p]));
      for (const pid of sortedProductIds) {
        const p = productMap.get(pid);
        if (!p) throw new HttpError(404, `Product #${pid} not found`);
        if (!p.isActive) throw new HttpError(400, `Product "${p.name}" is inactive`);
      }

      let subtotal = 0;
      const priceOverridesAudit: Array<{
        productId: number;
        name: string;
        originalPrice: number;
        overriddenPrice: number;
        reason: string;
      }> = [];

      const preparedItems: Array<{
        productId: number;
        name: string;
        unit: string;
        quantity: number;
        unitPrice: number;
        originalUnitPrice: number;
        isPriceOverridden: boolean;
        overrideReason: string;
        purchasePrice: number;
        lineTotal: number;
        prevStock: number;
        nextStock: number;
      }> = [];

      for (const reqItem of consolidatedMap.values()) {
        const product = productMap.get(reqItem.productId)!;
        const prevStock = toNum(product.stockQuantity);
        const nextStock = Math.round((prevStock - reqItem.quantity) * 1000) / 1000;

        if (nextStock < 0) {
          if (!allowNegativeStock) {
            throw new HttpError(
              400,
              `Insufficient stock for ${product.name} (Available: ${prevStock} ${product.unit}, Requested: ${reqItem.quantity} ${product.unit})`
            );
          }
        }

        const dbSellingPrice = toNum(product.sellingPrice);
        let finalUnitPrice = dbSellingPrice;
        let isPriceOverridden = false;
        let overrideReason = '';

        if (
          reqItem.requestedUnitPrice !== undefined &&
          Math.abs(reqItem.requestedUnitPrice - dbSellingPrice) > 0.009
        ) {
          if (!canOverridePrice) {
            throw new HttpError(
              403,
              'Price override permission is required to modify product selling prices.'
            );
          }
          if (!reqItem.overrideReason) {
            throw new HttpError(
              400,
              `Please provide a reason for overriding price on "${product.name}".`
            );
          }
          finalUnitPrice = roundMoney(reqItem.requestedUnitPrice);
          isPriceOverridden = true;
          overrideReason = reqItem.overrideReason;
          priceOverridesAudit.push({
            productId: product.id,
            name: product.name,
            originalPrice: dbSellingPrice,
            overriddenPrice: finalUnitPrice,
            reason: overrideReason,
          });
        }

        const lineTotal = roundMoney(finalUnitPrice * reqItem.quantity);
        subtotal = roundMoney(subtotal + lineTotal);

        preparedItems.push({
          productId: product.id,
          name: product.name,
          unit: product.unit,
          quantity: reqItem.quantity,
          unitPrice: finalUnitPrice,
          originalUnitPrice: dbSellingPrice,
          isPriceOverridden,
          overrideReason,
          purchasePrice: toNum(product.purchasePrice),
          lineTotal,
          prevStock,
          nextStock,
        });
      }

      if (discountAmount > subtotal + 0.001 && !allowExcessDiscount) {
        throw new HttpError(
          400,
          `Discount (₹${discountAmount.toFixed(2)}) cannot exceed bill subtotal (₹${subtotal.toFixed(2)})`
        );
      }

      const totalAmount = roundMoney(Math.max(0, subtotal - discountAmount));

      // 2. Finalize split or single payments against server-recalculated totalAmount
      let normalizedPayments: NormalizedPaymentEntry[] = [];

      if (hasExplicitPaymentsArray) {
        normalizedPayments = [...parsedExplicitPayments];
        if (normalizedPayments.length === 0 && totalAmount === 0) {
          normalizedPayments = [{ method: 'cash', amount: 0, reference: '' }];
        }
      } else {
        normalizedPayments = [
          {
            method: legacyPaymentMethod!,
            amount: totalAmount,
            reference: legacyPaymentReference,
          },
        ];
      }

      const paymentSum = roundMoney(
        normalizedPayments.reduce((acc, p) => acc + p.amount, 0)
      );
      if (Math.abs(paymentSum - totalAmount) > 0.01) {
        throw new HttpError(
          400,
          `Payment allocations (₹${paymentSum.toFixed(2)}) must equal the bill total (₹${totalAmount.toFixed(2)})`
        );
      }

      const creditAmount = roundMoney(
        normalizedPayments
          .filter((p) => p.method === 'credit')
          .reduce((acc, p) => acc + p.amount, 0)
      );
      const actualPaidAmount = roundMoney(
        normalizedPayments
          .filter((p) => p.method === 'cash' || p.method === 'upi')
          .reduce((acc, p) => acc + p.amount, 0)
      );

      if (creditAmount > 0 && (!customerId || !Number.isInteger(customerId))) {
        throw new HttpError(400, 'Please select a customer whenever any amount is billed on Credit (Udhaar)');
      }

      // Lock customer row if customerId is provided (especially when credit > 0)
      let lockedCustomer: typeof customers.$inferSelect | null = null;
      if (customerId) {
        const custRows = await tx
          .select()
          .from(customers)
          .where(eq(customers.id, customerId))
          .for('update')
          .limit(1);
        if (custRows.length === 0) throw new HttpError(404, 'Selected customer not found');
        if (!custRows[0].isActive) {
          throw new HttpError(
            400,
            'Selected customer is inactive and cannot be billed. Reactivate the customer first.',
            'CUSTOMER_INACTIVE'
          );
        }
        lockedCustomer = custRows[0];
      }

      const salePaymentMethod =
        normalizedPayments.length > 1 ? 'split' : normalizedPayments[0].method;

      const dateCompact = todayIsoDate().replaceAll('-', '');
      const randomSuffix = String(Math.floor(1000 + Math.random() * 9000));
      const invoiceNumber = `INV-${dateCompact}-${randomSuffix}-${String(Date.now()).slice(-3)}`;

      const [saleRow] = await tx
        .insert(sales)
        .values({
          invoiceNumber,
          idempotencyKey,
          customerId,
          subtotal: toMoneyStr(subtotal),
          discountAmount: toMoneyStr(discountAmount),
          totalAmount: toMoneyStr(totalAmount),
          paymentMethod: salePaymentMethod,
          amountPaid: toMoneyStr(actualPaidAmount),
          status: 'completed',
          notes,
          createdByUserId: req.dbUser!.id,
        })
        .returning();

      for (const item of preparedItems) {
        await tx.insert(saleItems).values({
          saleId: saleRow.id,
          productId: item.productId,
          productNameSnapshot: item.name,
          unitSnapshot: item.unit,
          quantity: toQtyStr(item.quantity),
          unitPrice: toMoneyStr(item.unitPrice),
          originalUnitPrice: toMoneyStr(item.originalUnitPrice),
          isPriceOverridden: item.isPriceOverridden,
          overrideReason: item.overrideReason,
          purchasePriceAtSale: toMoneyStr(item.purchasePrice),
          lineTotal: toMoneyStr(item.lineTotal),
        });

        await tx
          .update(products)
          .set({
            stockQuantity: toQtyStr(item.nextStock),
            updatedAt: new Date(),
          })
          .where(eq(products.id, item.productId));

        await tx.insert(stockMovements).values({
          productId: item.productId,
          movementType: 'sale',
          quantityChange: toQtyStr(-item.quantity),
          previousStock: toQtyStr(item.prevStock),
          newStock: toQtyStr(item.nextStock),
          referenceType: 'sale',
          referenceId: saleRow.id,
          notes: `Sold via ${invoiceNumber}${item.nextStock < 0 ? ` (Negative override: ${negativeStockReason || 'admin'})` : ''}`,
          createdByUserId: req.dbUser!.id,
        });
      }

      const insertedPayments = [];
      for (const pay of normalizedPayments) {
        const [pRow] = await tx
          .insert(salePayments)
          .values({
            saleId: saleRow.id,
            paymentMethod: pay.method,
            amount: toMoneyStr(pay.amount),
            reference: pay.reference,
            paymentDate: saleRow.saleDate,
            recordedByUserId: req.dbUser!.id,
            isReversed: false,
          })
          .returning();
        insertedPayments.push(pRow);
      }

      if (creditAmount > 0 && customerId && lockedCustomer) {
        const itemSummary = preparedItems
          .map((i) => `${i.name} x${i.quantity}`)
          .slice(0, 4)
          .join(', ');

        await tx.insert(creditTransactions).values({
          customerId,
          transactionType: 'credit_sale',
          amount: toMoneyStr(creditAmount),
          paymentMode: 'na',
          description:
            normalizedPayments.length > 1
              ? `Bill ${invoiceNumber} (Udhaar portion of split bill): ${itemSummary}`
              : `Bill ${invoiceNumber}: ${itemSummary}`,
          saleId: saleRow.id,
          createdByUserId: req.dbUser!.id,
        });

        const newTotalCredit = roundMoney(toNum(lockedCustomer.totalCredit) + creditAmount);
        const newOutstanding = roundMoney(
          toNum(lockedCustomer.openingBalance) + newTotalCredit - toNum(lockedCustomer.totalPaid)
        );

        await tx
          .update(customers)
          .set({
            totalCredit: toMoneyStr(newTotalCredit),
            outstandingBalance: toMoneyStr(newOutstanding),
            updatedAt: new Date(),
          })
          .where(eq(customers.id, customerId));
      }

      await logAudit(tx, {
        userId: req.dbUser!.id,
        userEmail: req.dbUser!.email,
        action: 'CREATE_SALE',
        entityType: 'sale',
        entityId: saleRow.id,
        newValues: {
          invoiceNumber,
          subtotal,
          discountAmount,
          totalAmount,
          paymentMethod: salePaymentMethod,
          payments: normalizedPayments,
          priceOverrides: priceOverridesAudit,
        },
        reason: priceOverridesAudit.length > 0 ? priceOverridesAudit.map((p) => p.reason).join('; ') : '',
        details: {
          customerId,
          itemCount: preparedItems.length,
        },
      });

      if (priceOverridesAudit.length > 0) {
        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'SALE_PRICE_OVERRIDE',
          entityType: 'sale',
          entityId: saleRow.id,
          oldValues: priceOverridesAudit.map((p) => ({
            productId: p.productId,
            name: p.name,
            unitPrice: p.originalPrice,
          })),
          newValues: priceOverridesAudit.map((p) => ({
            productId: p.productId,
            name: p.name,
            unitPrice: p.overriddenPrice,
          })),
          reason: priceOverridesAudit.map((p) => `${p.name}: ${p.reason}`).join('; '),
          details: { invoiceNumber },
        });
      }

        return {
          existing: false as const,
          payload: {
            sale: {
              ...saleRow,
              subtotal: toNum(saleRow.subtotal),
              discountAmount: toNum(saleRow.discountAmount),
              totalAmount: toNum(saleRow.totalAmount),
              amountPaid: toNum(saleRow.amountPaid),
              refundedAmount: 0,
              customerName: lockedCustomer?.fullName ?? 'Walk-in Customer',
              customerMobile: lockedCustomer?.mobile ?? '',
            },
            items: preparedItems,
            payments: insertedPayments.map((p) => ({ ...p, amount: toNum(p.amount) })),
            refunds: [],
          },
        };
      });
    } catch (txError) {
      const pgErr = getPgErrorInfo(txError);
      if (
        idempotencyKey &&
        pgErr.code === '23505' &&
        (pgErr.constraint === 'sales_idempotency_key_unique_idx' ||
          pgErr.message?.includes('sales_idempotency_key_unique_idx') ||
          pgErr.detail?.includes('idempotency_key'))
      ) {
        const committedRows = await db
          .select()
          .from(sales)
          .where(eq(sales.idempotencyKey, idempotencyKey))
          .limit(1);
        if (committedRows.length > 0) {
          const replay = await loadExistingSaleAndVerifyMatch(db, committedRows[0]);
          res.status(200).json(replay.payload);
          return;
        }
      }
      throw txError;
    }

    res.status(result.existing ? 200 : 201).json(result.payload);
  } catch (error) {
    handleRouteError(res, 'Failed to record sale', error);
  }
});

// Operation A: Sale Cancellation / Void (reverses stock, customer credit, and associated payments)
router.post(
  '/:id/cancel',
  requireAuth,
  requirePermission('canBill'),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid sale ID');

      const { reason = '' } = req.body ?? {};
      const cancelReason =
        typeof reason === 'string' && reason.trim() ? reason.trim() : 'Sale cancelled';

      const result = await db.transaction(async (tx) => {
        const saleRows = await tx
          .select()
          .from(sales)
          .where(eq(sales.id, id))
          .for('update')
          .limit(1);
        if (saleRows.length === 0) throw new HttpError(404, 'Sale not found');

        const sale = saleRows[0];
        if (sale.status !== 'completed') {
          throw new HttpError(400, `Only completed bills can be cancelled/voided (current status: ${sale.status}).`);
        }

        const existingRefunds = await tx
          .select({ id: saleRefunds.id })
          .from(saleRefunds)
          .where(eq(saleRefunds.saleId, id))
          .limit(1);
        if (existingRefunds.length > 0) {
          throw new HttpError(
            400,
            'This bill already has refund records and cannot be voided. Record any remaining refund via the refund action.'
          );
        }

        const saleIstDate = toIstDateStr(sale.saleDate);
        const closedDayRows = await tx
          .select({ id: dailyCashClosings.id })
          .from(dailyCashClosings)
          .where(eq(dailyCashClosings.closingDate, saleIstDate))
          .for('update')
          .limit(1);
        if (closedDayRows.length > 0) {
          throw new HttpError(
            409,
            `Cannot void bill ${sale.invoiceNumber}: the daily cash register for ${saleIstDate} is already closed. Use a dated refund or ledger adjustment instead of voiding closed history.`
          );
        }

        const items = await tx.select().from(saleItems).where(eq(saleItems.saleId, id));
        const sortedProductIds = Array.from(new Set(items.map((i) => i.productId))).sort(
          (a, b) => a - b
        );

        if (sortedProductIds.length > 0) {
          const lockedProducts = await tx
            .select()
            .from(products)
            .where(inArray(products.id, sortedProductIds))
            .orderBy(asc(products.id))
            .for('update');
          const productMap = new Map(lockedProducts.map((p) => [p.id, p]));

          for (const item of items) {
            const product = productMap.get(item.productId);
            if (!product) continue;
            const prevStock = toNum(product.stockQuantity);
            const qty = toNum(item.quantity);
            const nextStock = Math.round((prevStock + qty) * 1000) / 1000;

            await tx
              .update(products)
              .set({
                stockQuantity: toQtyStr(nextStock),
                updatedAt: new Date(),
              })
              .where(eq(products.id, product.id));

            product.stockQuantity = toQtyStr(nextStock);

            await tx.insert(stockMovements).values({
              productId: product.id,
              movementType: 'sale_return',
              quantityChange: toQtyStr(qty),
              previousStock: toQtyStr(prevStock),
              newStock: toQtyStr(nextStock),
              referenceType: 'sale',
              referenceId: sale.id,
              notes: `VOIDED ${sale.invoiceNumber}: ${cancelReason}`,
              createdByUserId: req.dbUser!.id,
            });
          }
        }

        // Reverse all active sale_payments for this voided sale
        const paymentRows = await tx
          .select()
          .from(salePayments)
          .where(eq(salePayments.saleId, id))
          .for('update');

        let creditToReverse = 0;
        if (paymentRows.length > 0) {
          for (const p of paymentRows) {
            if (!p.isReversed && p.paymentMethod === 'credit') {
              creditToReverse = roundMoney(creditToReverse + toNum(p.amount));
            }
          }
          await tx
            .update(salePayments)
            .set({ isReversed: true })
            .where(eq(salePayments.saleId, id));
        } else if (sale.paymentMethod === 'credit') {
          creditToReverse = toNum(sale.totalAmount);
        }

        if (creditToReverse > 0 && sale.customerId) {
          const custRows = await tx
            .select()
            .from(customers)
            .where(eq(customers.id, sale.customerId))
            .for('update')
            .limit(1);

          if (custRows.length === 0) {
            throw new HttpError(404, 'Linked customer account not found');
          }

          const currentOutstanding = roundMoney(toNum(custRows[0].outstandingBalance));
          if (creditToReverse > currentOutstanding + 0.01) {
            throw new HttpError(
              400,
              `Cannot void credit bill ${sale.invoiceNumber}: ₹${creditToReverse.toFixed(2)} was billed on Udhaar, but only ₹${currentOutstanding.toFixed(2)} remains due because the customer has already paid part or all of the balance. Existing payments are preserved and require a refund/credit-note workflow rather than voiding.`
            );
          }

          await tx.insert(creditTransactions).values({
            customerId: sale.customerId,
            transactionType: 'adjustment',
            amount: toMoneyStr(-creditToReverse),
            paymentMode: 'na',
            description: `Reversal for cancelled bill ${sale.invoiceNumber}: ${cancelReason}`,
            saleId: sale.id,
            createdByUserId: req.dbUser!.id,
          });

          try {
            await recalculateCustomerBalances(tx, sale.customerId);
          } catch (err) {
            if (err instanceof HttpError && err.status === 400) {
              throw new HttpError(
                400,
                `Cannot void credit bill ${sale.invoiceNumber}: reversing ₹${creditToReverse.toFixed(2)} credit would make customer balance negative because payments have already been applied. Existing payment records cannot be erased by voiding.`
              );
            }
            throw err;
          }
        }

        const [updatedSale] = await tx
          .update(sales)
          .set({
            status: 'cancelled',
            amountPaid: '0.00',
            cancelledAt: new Date(),
            cancelReason,
          })
          .where(eq(sales.id, id))
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'CANCEL_SALE',
          entityType: 'sale',
          entityId: id,
          oldValues: { status: sale.status, amountPaid: toNum(sale.amountPaid) },
          newValues: { status: 'cancelled', creditReversed: creditToReverse },
          reason: cancelReason,
          details: { invoiceNumber: sale.invoiceNumber },
        });

        return updatedSale;
      });

      res.json({ sale: result });
    } catch (error) {
      handleRouteError(res, 'Failed to cancel sale', error);
    }
  }
);

// Operation B: Actual Refund (records cash/UPI payout, supports partial refunds, preserves original sale receipts, conditionally restocks accepted goods)
router.post(
  '/:id/refund',
  requireAuth,
  requirePermission('canBill'),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid sale ID');

      const b = req.body ?? {};
      const amount = roundMoney(toNum(b.amount, 0));
      if (amount <= 0) {
        throw new HttpError(400, 'Refund amount must be greater than zero');
      }

      const rawMethod = typeof b.paymentMethod === 'string' ? b.paymentMethod.trim().toLowerCase() : '';
      if (rawMethod !== 'cash' && rawMethod !== 'upi') {
        throw new HttpError(400, 'Refund payment method must be "cash" or "upi"');
      }
      const paymentMethod = rawMethod as 'cash' | 'upi';

      const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
      if (!reason) {
        throw new HttpError(400, 'Please enter a reason for this refund');
      }

      const reference = typeof b.reference === 'string' ? b.reference.trim() : '';
      const rawIdempotency =
        typeof b.idempotencyKey === 'string' ? b.idempotencyKey.trim() : '';
      const idempotencyKey = rawIdempotency ? rawIdempotency.slice(0, 128) : null;

      let refundDate = new Date();
      if (typeof b.refundDate === 'string' && b.refundDate.trim()) {
        const rawDate = b.refundDate.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
          const validIso = validateIsoDate(rawDate, 'Refund date')!;
          refundDate = new Date(`${validIso}T12:00:00+05:30`);
        } else {
          const parsed = new Date(rawDate);
          if (Number.isNaN(parsed.getTime())) {
            throw new HttpError(400, 'Invalid refund date');
          }
          refundDate = parsed;
        }
      }

      const rawReturnedItems = Array.isArray(b.returnedItems) ? b.returnedItems : [];

      const result = await db.transaction(async (tx) => {
        const saleRows = await tx
          .select()
          .from(sales)
          .where(eq(sales.id, id))
          .for('update')
          .limit(1);
        if (saleRows.length === 0) throw new HttpError(404, 'Sale not found');

        const sale = saleRows[0];
        if (sale.status === 'cancelled') {
          throw new HttpError(400, 'Cancelled/voided bills cannot be refunded');
        }

        if (idempotencyKey) {
          const dupRows = await tx
            .select({ id: saleRefunds.id })
            .from(saleRefunds)
            .where(and(eq(saleRefunds.saleId, id), eq(saleRefunds.idempotencyKey, idempotencyKey)))
            .limit(1);
          if (dupRows.length > 0) {
            throw new HttpError(
              409,
              'Duplicate refund request detected (idempotencyKey already processed).'
            );
          }
        }

        const paymentRows = await tx
          .select()
          .from(salePayments)
          .where(eq(salePayments.saleId, id))
          .for('update');

        let collectedCashAndUpi = 0;
        if (paymentRows.length > 0) {
          collectedCashAndUpi = roundMoney(
            paymentRows
              .filter((p) => !p.isReversed && (p.paymentMethod === 'cash' || p.paymentMethod === 'upi'))
              .reduce((acc, p) => acc + toNum(p.amount), 0)
          );
        } else if (sale.paymentMethod === 'cash' || sale.paymentMethod === 'upi') {
          collectedCashAndUpi = roundMoney(toNum(sale.totalAmount));
        }

        const existingRefunds = await tx
          .select()
          .from(saleRefunds)
          .where(eq(saleRefunds.saleId, id))
          .for('update');

        const alreadyRefunded = roundMoney(
          existingRefunds.reduce((acc, r) => acc + toNum(r.amount), 0)
        );
        const eligibleAmount = roundMoney(Math.max(0, collectedCashAndUpi - alreadyRefunded));

        if (eligibleAmount <= 0) {
          throw new HttpError(409, 'This sale has already been refunded for the full eligible amount.');
        }
        if (amount > eligibleAmount + 0.009) {
          throw new HttpError(
            400,
            `Refund amount (₹${amount.toFixed(2)}) exceeds eligible refundable cash/UPI amount (₹${eligibleAmount.toFixed(2)}).`
          );
        }

        // Validate returned items against original invoice quantities and prior refunds
        const invoiceItems = await tx.select().from(saleItems).where(eq(saleItems.saleId, id));
        const saleItemById = new Map(invoiceItems.map((i) => [i.id, i]));
        const saleItemByProductId = new Map(invoiceItems.map((i) => [i.productId, i]));

        const prevRefundIds = existingRefunds.map((r) => r.id);
        const prevRefundItems =
          prevRefundIds.length > 0
            ? await tx
                .select()
                .from(saleRefundItems)
                .where(inArray(saleRefundItems.refundId, prevRefundIds))
            : [];

        const returnedQtyBySaleItem = new Map<number, number>();
        for (const pri of prevRefundItems) {
          if (pri.saleItemId) {
            returnedQtyBySaleItem.set(
              pri.saleItemId,
              (returnedQtyBySaleItem.get(pri.saleItemId) ?? 0) + toNum(pri.quantity)
            );
          }
        }

        const preparedRefundItems: Array<{
          saleItemId: number;
          productId: number;
          quantity: number;
          restockAccepted: boolean;
        }> = [];

        for (const raw of rawReturnedItems) {
          const qty = toNum(raw?.quantity, 0);
          if (qty <= 0) continue;

          const matchedItem =
            raw?.saleItemId && saleItemById.has(Number(raw.saleItemId))
              ? saleItemById.get(Number(raw.saleItemId))!
              : raw?.productId && saleItemByProductId.has(Number(raw.productId))
                ? saleItemByProductId.get(Number(raw.productId))!
                : null;

          if (!matchedItem) {
            throw new HttpError(400, 'Returned item does not belong to this invoice');
          }

          const soldQty = toNum(matchedItem.quantity);
          const alreadyReturnedQty = returnedQtyBySaleItem.get(matchedItem.id) ?? 0;
          if (alreadyReturnedQty + qty > soldQty + 0.0001) {
            throw new HttpError(
              400,
              `Returned quantity for "${matchedItem.productNameSnapshot}" exceeds remaining refundable quantity (${Math.max(0, soldQty - alreadyReturnedQty)}).`
            );
          }
          returnedQtyBySaleItem.set(matchedItem.id, alreadyReturnedQty + qty);

          preparedRefundItems.push({
            saleItemId: matchedItem.id,
            productId: matchedItem.productId,
            quantity: qty,
            restockAccepted: Boolean(raw?.restockAccepted),
          });
        }

        const refundNumber = `REF-${todayIsoDate().replaceAll('-', '')}-${String(Math.floor(1000 + Math.random() * 9000))}-${String(Date.now()).slice(-3)}`;
        const anyRestocked = preparedRefundItems.some((item) => item.restockAccepted);

        const [refundRow] = await tx
          .insert(saleRefunds)
          .values({
            saleId: id,
            refundNumber,
            amount: toMoneyStr(amount),
            paymentMethod,
            refundDate,
            reference,
            reason,
            idempotencyKey: idempotencyKey ?? '',
            restocked: anyRestocked,
            recordedByUserId: req.dbUser!.id,
          })
          .returning();

        const insertedItems = [];
        const restockQtyByProduct = new Map<number, number>();
        for (const item of preparedRefundItems) {
          const origItem = saleItemById.get(item.saleItemId);
          const lineAmt = origItem ? roundMoney(toNum(origItem.unitPrice) * item.quantity) : 0;
          const [riRow] = await tx
            .insert(saleRefundItems)
            .values({
              refundId: refundRow.id,
              saleItemId: item.saleItemId,
              productId: item.productId,
              quantity: toQtyStr(item.quantity),
              restockAccepted: item.restockAccepted,
              refundLineAmount: toMoneyStr(lineAmt),
            })
            .returning();
          insertedItems.push(riRow);

          if (item.restockAccepted) {
            restockQtyByProduct.set(
              item.productId,
              Math.round(((restockQtyByProduct.get(item.productId) ?? 0) + item.quantity) * 1000) /
                1000
            );
          }
        }

        // Only restore inventory for returned goods explicitly accepted back into sellable stock
        const restockProductIds = Array.from(restockQtyByProduct.keys()).sort((a, b) => a - b);
        if (restockProductIds.length > 0) {
          const lockedProducts = await tx
            .select()
            .from(products)
            .where(inArray(products.id, restockProductIds))
            .orderBy(asc(products.id))
            .for('update');
          const productMap = new Map(lockedProducts.map((p) => [p.id, p]));

          for (const pid of restockProductIds) {
            const product = productMap.get(pid);
            if (!product) continue;
            const addQty = restockQtyByProduct.get(pid)!;
            const prevStock = toNum(product.stockQuantity);
            const nextStock = Math.round((prevStock + addQty) * 1000) / 1000;

            await tx
              .update(products)
              .set({ stockQuantity: toQtyStr(nextStock), updatedAt: new Date() })
              .where(eq(products.id, pid));

            await tx.insert(stockMovements).values({
              productId: pid,
              movementType: 'sale_return',
              quantityChange: toQtyStr(addQty),
              previousStock: toQtyStr(prevStock),
              newStock: toQtyStr(nextStock),
              referenceType: 'sale_refund',
              referenceId: refundRow.id,
              notes: `Restocked from refund #${refundRow.id} (${sale.invoiceNumber}): ${reason}`,
              createdByUserId: req.dbUser!.id,
            });
          }
        }

        const totalRefundedAfter = roundMoney(alreadyRefunded + amount);
        const nextSaleStatus =
          totalRefundedAfter >= collectedCashAndUpi - 0.01 ? 'refunded' : 'partially_refunded';

        const [updatedSale] = await tx
          .update(sales)
          .set({
            status: nextSaleStatus,
          })
          .where(eq(sales.id, id))
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'SALE_REFUND',
          entityType: 'sale_refund',
          entityId: refundRow.id,
          oldValues: { status: sale.status, refundedAmount: alreadyRefunded },
          newValues: {
            status: nextSaleStatus,
            refundAmount: amount,
            paymentMethod,
            refundDate: refundDate.toISOString(),
            reference,
            totalRefunded: totalRefundedAfter,
            restockedProducts: Array.from(restockQtyByProduct.entries()).map(([productId, qty]) => ({
              productId,
              qty,
            })),
          },
          reason,
          details: { saleId: id, invoiceNumber: sale.invoiceNumber },
        });

        return {
          refund: {
            ...refundRow,
            amount: toNum(refundRow.amount),
            items: insertedItems.map((i) => ({ ...i, quantity: toNum(i.quantity) })),
          },
          sale: {
            ...updatedSale,
            subtotal: toNum(updatedSale.subtotal),
            discountAmount: toNum(updatedSale.discountAmount),
            totalAmount: toNum(updatedSale.totalAmount),
            amountPaid: toNum(updatedSale.amountPaid),
            refundedAmount: totalRefundedAfter,
          },
        };
      });

      res.status(201).json(result);
    } catch (error) {
      handleRouteError(res, 'Failed to record refund', error);
    }
  }
);

export default router;
