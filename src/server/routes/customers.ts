import { Router } from 'express';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  creditTransactions,
  customers,
  paymentReminders,
  sales,
} from '../../db/schema.ts';
import {
  requireAnyPermission,
  requireAuth,
  requirePermission,
  type AuthRequest,
} from '../../middleware/auth.ts';
import {
  HttpError,
  handleRouteError,
  logAudit,
  parseStrictNumber,
  roundMoney,
  toMoneyStr,
  toNum,
  validateIndianPhone,
} from '../helpers.ts';

const router = Router();

export async function recalculateCustomerBalances(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  customerId: number
) {
  const custRows = await tx
    .select()
    .from(customers)
    .where(eq(customers.id, customerId))
    .for('update')
    .limit(1);

  if (custRows.length === 0) throw new HttpError(404, 'Customer not found');

  const txs = await tx
    .select()
    .from(creditTransactions)
    .where(eq(creditTransactions.customerId, customerId))
    .orderBy(asc(creditTransactions.transactionDate), asc(creditTransactions.id));

  const cust = custRows[0];
  const opening = toNum(cust.openingBalance);

  let totalCredit = 0;
  let totalPaid = 0;
  let lastPaymentDate: Date | null = null;

  for (const t of txs) {
    const amt = toNum(t.amount);
    if (t.transactionType === 'credit_sale' || t.transactionType === 'cash_loan') {
      totalCredit += amt;
    } else if (t.transactionType === 'adjustment') {
      totalCredit += amt;
    } else if (t.transactionType === 'payment_partial' || t.transactionType === 'payment_full') {
      totalPaid += amt;
      if (!lastPaymentDate || t.transactionDate > lastPaymentDate) {
        lastPaymentDate = t.transactionDate;
      }
    }
    // Note: 'opening_balance' is intentionally NOT added to totalCredit because `opening` comes from customers.openingBalance once!
  }

  const outstanding = roundMoney(opening + totalCredit - totalPaid);

  if (outstanding < -0.01) {
    throw new HttpError(
      400,
      `Invalid balance state: payments (₹${totalPaid.toFixed(2)}) cannot exceed opening balance + total credit (₹${(opening + totalCredit).toFixed(2)}).`
    );
  }

  const clampedOutstanding = Math.max(0, outstanding);

  const [updated] = await tx
    .update(customers)
    .set({
      totalCredit: toMoneyStr(roundMoney(totalCredit)),
      totalPaid: toMoneyStr(roundMoney(totalPaid)),
      outstandingBalance: toMoneyStr(clampedOutstanding),
      lastPaymentDate,
      updatedAt: new Date(),
    })
    .where(eq(customers.id, customerId))
    .returning();

  return updated;
}

router.get(
  '/',
  requireAuth,
  requireAnyPermission('canViewCustomers', 'canManageCustomers'),
  async (req: AuthRequest, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
    const rawPage = req.query.page !== undefined ? Number(req.query.page) : null;
    const rawPageSize = req.query.pageSize !== undefined ? Number(req.query.pageSize) : null;

    const [rows, summaryRows] = await Promise.all([
      db
        .select()
        .from(customers)
        .where(eq(customers.isActive, true))
        .orderBy(desc(customers.outstandingBalance), asc(customers.fullName)),
      db
        .select({
          totalCustomers: sql<number>`COUNT(*)::int`,
          totalOutstandingUdhaar: sql<string>`COALESCE(SUM(GREATEST(0, ${customers.outstandingBalance})), 0)`,
        })
        .from(customers)
        .where(eq(customers.isActive, true)),
    ]);

    const summary = {
      totalCustomers: Number(summaryRows[0]?.totalCustomers ?? 0),
      totalOutstandingUdhaar: roundMoney(toNum(summaryRows[0]?.totalOutstandingUdhaar)),
    };

    let list = rows.map((c) => ({
      ...c,
      openingBalance: toNum(c.openingBalance),
      totalCredit: toNum(c.totalCredit),
      totalPaid: toNum(c.totalPaid),
      outstandingBalance: toNum(c.outstandingBalance),
    }));

    if (q) {
      list = list.filter(
        (c) =>
          c.fullName.toLowerCase().includes(q) ||
          c.mobile.toLowerCase().includes(q) ||
          c.address.toLowerCase().includes(q)
      );
    }
    if (filter === 'due') {
      list = list.filter((c) => c.outstandingBalance > 0);
    } else if (filter === 'settled') {
      list = list.filter((c) => c.outstandingBalance <= 0);
    }

    const total = list.length;
    let paged = list;
    let page = 1;
    let pageSize = total || 25;
    let totalPages = 1;

    if (rawPage !== null && Number.isInteger(rawPage) && rawPage >= 1) {
      page = rawPage;
      pageSize =
        rawPageSize !== null && Number.isInteger(rawPageSize) && rawPageSize >= 1 && rawPageSize <= 200
          ? rawPageSize
          : 25;
      totalPages = Math.max(1, Math.ceil(total / pageSize));
      const offset = (page - 1) * pageSize;
      paged = list.slice(offset, offset + pageSize);
    }

    res.json({
      customers: paged,
      pagination: { page, pageSize, total, totalPages },
      summary,
    });
  } catch (error) {
    handleRouteError(res, 'Failed to fetch customers', error);
  }
});

router.get(
  '/:id',
  requireAuth,
  requireAnyPermission('canViewCustomers', 'canManageCustomers'),
  async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid customer ID');

    const [custRows, txs, customerSales, reminders] = await Promise.all([
      db.select().from(customers).where(eq(customers.id, id)).limit(1),
      db
        .select()
        .from(creditTransactions)
        .where(eq(creditTransactions.customerId, id))
        .orderBy(desc(creditTransactions.transactionDate), desc(creditTransactions.id)),
      db.select().from(sales).where(eq(sales.customerId, id)).orderBy(desc(sales.saleDate)),
      db
        .select()
        .from(paymentReminders)
        .where(eq(paymentReminders.customerId, id))
        .orderBy(desc(paymentReminders.sentAt)),
    ]);

    if (custRows.length === 0) throw new HttpError(404, 'Customer not found');
    const c = custRows[0];

    res.json({
      customer: {
        ...c,
        openingBalance: toNum(c.openingBalance),
        totalCredit: toNum(c.totalCredit),
        totalPaid: toNum(c.totalPaid),
        outstandingBalance: toNum(c.outstandingBalance),
      },
      transactions: txs.map((t) => ({
        ...t,
        amount: toNum(t.amount),
        previousAmount: t.previousAmount !== null ? toNum(t.previousAmount) : null,
      })),
      sales: customerSales.map((s) => ({
        ...s,
        subtotal: toNum(s.subtotal),
        discountAmount: toNum(s.discountAmount),
        totalAmount: toNum(s.totalAmount),
        amountPaid: toNum(s.amountPaid),
      })),
      reminders: reminders.map((r) => ({
        ...r,
        amountDue: toNum(r.amountDue),
      })),
    });
  } catch (error) {
    handleRouteError(res, 'Failed to load customer ledger', error);
  }
});

router.post(
  '/',
  requireAuth,
  requirePermission('canManageCustomers'),
  async (req: AuthRequest, res) => {
    try {
      const b = req.body ?? {};
      const fullName = typeof b.fullName === 'string' ? b.fullName.trim() : '';
      if (!fullName) {
        throw new HttpError(400, 'Customer full name is required');
      }
      const mobile = validateIndianPhone(b.mobile, true);

      const openingBalance = roundMoney(toNum(b.openingBalance, 0));
      if (openingBalance < 0) {
        throw new HttpError(400, 'Opening balance cannot be negative');
      }

      const created = await db.transaction(async (tx) => {
        const [cust] = await tx
          .insert(customers)
          .values({
            fullName,
            mobile,
            address: typeof b.address === 'string' ? b.address.trim() : '',
            openingBalance: toMoneyStr(openingBalance),
            totalCredit: '0.00',
            totalPaid: '0.00',
            outstandingBalance: toMoneyStr(openingBalance),
            notes: typeof b.notes === 'string' ? b.notes.trim() : '',
          })
          .returning();

        if (openingBalance > 0) {
          await tx.insert(creditTransactions).values({
            customerId: cust.id,
            transactionType: 'opening_balance',
            amount: toMoneyStr(openingBalance),
            paymentMode: 'na',
            description: 'Opening balance brought forward',
            createdByUserId: req.dbUser!.id,
          });
        }

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'CREATE_CUSTOMER',
          entityType: 'customer',
          entityId: cust.id,
          newValues: { fullName, mobile, openingBalance },
        });

        return cust;
      });

      res.status(201).json({ customer: created });
    } catch (error) {
      handleRouteError(res, 'Failed to create customer', error);
    }
  }
);

router.put(
  '/:id',
  requireAuth,
  requirePermission('canManageCustomers'),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid customer ID');
      const b = req.body ?? {};
      const fullName = typeof b.fullName === 'string' ? b.fullName.trim() : '';
      if (!fullName) {
        throw new HttpError(400, 'Customer full name is required');
      }
      const mobile = validateIndianPhone(b.mobile, true);

      const updated = await db.transaction(async (tx) => {
        const existing = await tx
          .select()
          .from(customers)
          .where(eq(customers.id, id))
          .for('update')
          .limit(1);
        if (existing.length === 0) throw new HttpError(404, 'Customer not found');

        const [row] = await tx
          .update(customers)
          .set({
            fullName,
            mobile,
            address: typeof b.address === 'string' ? b.address.trim() : existing[0].address,
            notes: typeof b.notes === 'string' ? b.notes.trim() : existing[0].notes,
            updatedAt: new Date(),
          })
          .where(eq(customers.id, id))
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'UPDATE_CUSTOMER',
          entityType: 'customer',
          entityId: id,
          oldValues: { fullName: existing[0].fullName, mobile: existing[0].mobile },
          newValues: { fullName, mobile },
        });

        return row;
      });

      res.json({ customer: updated });
    } catch (error) {
      handleRouteError(res, 'Failed to update customer', error);
    }
  }
);

router.post(
  '/:id/transactions',
  requireAuth,
  requirePermission('canManageCustomers'),
  async (req: AuthRequest, res) => {
    try {
      const customerId = Number(req.params.id);
      if (!Number.isInteger(customerId)) throw new HttpError(400, 'Invalid customer ID');

      const b = req.body ?? {};
      const transactionType = typeof b.transactionType === 'string' ? b.transactionType : '';
      const validTypes = new Set(['cash_loan', 'credit_sale', 'payment_partial', 'payment_full']);
      if (!validTypes.has(transactionType)) {
        throw new HttpError(400, 'Invalid credit transaction type');
      }

      const rawAmount = roundMoney(toNum(b.amount, 0));
      const description = typeof b.description === 'string' ? b.description.trim() : '';
      let paymentMode: 'cash' | 'upi' | 'na' = 'na';
      if (transactionType === 'payment_partial' || transactionType === 'payment_full') {
        if (b.paymentMode === undefined || b.paymentMode === null || b.paymentMode === '') {
          paymentMode = 'cash';
        } else if (typeof b.paymentMode !== 'string') {
          throw new HttpError(400, 'Payment mode must be "cash" or "upi"', 'INVALID_PAYMENT_MODE');
        } else {
          const normalizedMode = b.paymentMode.trim().toLowerCase();
          if (normalizedMode !== 'cash' && normalizedMode !== 'upi') {
            throw new HttpError(
              400,
              `Invalid payment mode "${normalizedMode}". Allowed: cash, upi`,
              'INVALID_PAYMENT_MODE'
            );
          }
          paymentMode = normalizedMode;
        }
      }
      const txDate = b.transactionDate ? new Date(b.transactionDate) : new Date();
      if (Number.isNaN(txDate.getTime())) throw new HttpError(400, 'Invalid transaction date');

      const result = await db.transaction(async (tx) => {
        // Row-level lock prevents concurrent payments from reading stale balance
        const custRows = await tx
          .select()
          .from(customers)
          .where(eq(customers.id, customerId))
          .for('update')
          .limit(1);
        if (custRows.length === 0) throw new HttpError(404, 'Customer not found');

        const cust = custRows[0];
        const currentBalance = toNum(cust.outstandingBalance);
        const amount =
          transactionType === 'payment_full' && rawAmount <= 0 ? currentBalance : rawAmount;

        if (amount <= 0) {
          throw new HttpError(400, 'Transaction amount must be greater than zero');
        }

        if (
          (transactionType === 'payment_partial' || transactionType === 'payment_full') &&
          amount > currentBalance + 0.01
        ) {
          throw new HttpError(
            400,
            `Payment (₹${amount.toFixed(2)}) exceeds outstanding balance (₹${currentBalance.toFixed(2)})`
          );
        }

        const defaultDesc =
          transactionType === 'cash_loan'
            ? 'Cash borrowed (Udhaar)'
            : transactionType === 'credit_sale'
              ? 'Goods purchased on credit'
              : transactionType === 'payment_full'
                ? 'Full udhaar payment received'
                : 'Partial udhaar payment received';

        const [insertedTx] = await tx
          .insert(creditTransactions)
          .values({
            customerId,
            transactionType,
            amount: toMoneyStr(amount),
            paymentMode,
            description: description || defaultDesc,
            transactionDate: txDate,
            createdByUserId: req.dbUser!.id,
          })
          .returning();

        const updatedCustomer = await recalculateCustomerBalances(tx, customerId);

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'CREDIT_TRANSACTION',
          entityType: 'customer',
          entityId: customerId,
          oldValues: { outstandingBalance: currentBalance },
          newValues: {
            transactionId: insertedTx.id,
            transactionType,
            amount,
            paymentMode,
            outstandingBalance: toNum(updatedCustomer.outstandingBalance),
          },
          details: { description: insertedTx.description },
        });

        return {
          transaction: { ...insertedTx, amount: toNum(insertedTx.amount) },
          customer: {
            ...updatedCustomer,
            openingBalance: toNum(updatedCustomer.openingBalance),
            totalCredit: toNum(updatedCustomer.totalCredit),
            totalPaid: toNum(updatedCustomer.totalPaid),
            outstandingBalance: toNum(updatedCustomer.outstandingBalance),
          },
        };
      });

      res.status(201).json(result);
    } catch (error) {
      handleRouteError(res, 'Failed to record credit transaction', error);
    }
  }
);

router.put(
  '/:id/transactions/:txId',
  requireAuth,
  requirePermission('canEditTransactions'),
  async (req: AuthRequest, res) => {
    try {
      const customerId = Number(req.params.id);
      const txId = Number(req.params.txId);
      if (!Number.isInteger(customerId) || !Number.isInteger(txId)) {
        throw new HttpError(400, 'Invalid customer or transaction ID');
      }

      const b = req.body ?? {};
      const newAmount = roundMoney(parseStrictNumber(b.amount, 'Amount', { required: true }));
      const newDescription = typeof b.description === 'string' ? b.description.trim() : '';
      const editedReason = typeof b.editedReason === 'string' ? b.editedReason.trim() : '';

      if (newAmount === 0) throw new HttpError(400, 'Amount cannot be zero');
      if (!editedReason) {
        throw new HttpError(
          400,
          'Please enter a reason for editing this transaction (for audit trail)'
        );
      }

      const result = await db.transaction(async (tx) => {
        // Lock customer row first to serialize balance recalculation
        const custRows = await tx
          .select()
          .from(customers)
          .where(eq(customers.id, customerId))
          .for('update')
          .limit(1);
        if (custRows.length === 0) throw new HttpError(404, 'Customer not found');

        const existingRows = await tx
          .select()
          .from(creditTransactions)
          .where(eq(creditTransactions.id, txId))
          .for('update')
          .limit(1);

        if (existingRows.length === 0 || existingRows[0].customerId !== customerId) {
          throw new HttpError(404, 'Credit transaction not found');
        }
        const existing = existingRows[0];
        if (existing.transactionType === 'opening_balance') {
          throw new HttpError(400, 'Opening balance record cannot be edited here');
        }
        if (existing.transactionType !== 'adjustment' && newAmount <= 0) {
          throw new HttpError(400, 'Amount must be greater than zero');
        }

        const prevAmount = toNum(existing.amount);
        const [updatedTx] = await tx
          .update(creditTransactions)
          .set({
            amount: toMoneyStr(newAmount),
            description: newDescription || existing.description,
            isEdited: true,
            editedReason,
            previousAmount: existing.previousAmount ?? toMoneyStr(prevAmount),
            updatedAt: new Date(),
          })
          .where(eq(creditTransactions.id, txId))
          .returning();

        // Throws HttpError 400 and rolls back if edit produces negative outstandingBalance
        const updatedCustomer = await recalculateCustomerBalances(tx, customerId);

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'EDIT_CREDIT_TRANSACTION',
          entityType: 'credit_transaction',
          entityId: txId,
          oldValues: {
            amount: prevAmount,
            description: existing.description,
            outstandingBalance: toNum(custRows[0].outstandingBalance),
          },
          newValues: {
            amount: newAmount,
            description: updatedTx.description,
            outstandingBalance: toNum(updatedCustomer.outstandingBalance),
          },
          reason: editedReason,
          details: { customerId },
        });

        return {
          transaction: {
            ...updatedTx,
            amount: toNum(updatedTx.amount),
            previousAmount:
              updatedTx.previousAmount !== null ? toNum(updatedTx.previousAmount) : null,
          },
          customer: {
            ...updatedCustomer,
            openingBalance: toNum(updatedCustomer.openingBalance),
            totalCredit: toNum(updatedCustomer.totalCredit),
            totalPaid: toNum(updatedCustomer.totalPaid),
            outstandingBalance: toNum(updatedCustomer.outstandingBalance),
          },
        };
      });

      res.json(result);
    } catch (error) {
      handleRouteError(res, 'Failed to edit credit transaction', error);
    }
  }
);

export default router;
