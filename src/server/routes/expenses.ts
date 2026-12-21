import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { expenses } from '../../db/schema.ts';
import {
  requireAdmin,
  requireAnyPermission,
  requireAuth,
  requirePermission,
  type AuthRequest,
} from '../../middleware/auth.ts';
import {
  HttpError,
  handleRouteError,
  logAudit,
  roundMoney,
  todayIsoDate,
  toMoneyStr,
  toNum,
  validateIsoDate,
} from '../helpers.ts';

const router = Router();

router.get(
  '/',
  requireAuth,
  requireAnyPermission('canViewExpenses', 'canManageExpenses'),
  async (req: AuthRequest, res) => {
  try {
    const category = typeof req.query.category === 'string' ? req.query.category : 'all';
    const from = typeof req.query.from === 'string' ? req.query.from : '';
    const to = typeof req.query.to === 'string' ? req.query.to : '';

    const rows = await db
      .select()
      .from(expenses)
      .orderBy(desc(expenses.expenseDate), desc(expenses.createdAt));

    let list = rows.map((e) => ({
      ...e,
      amount: toNum(e.amount),
    }));

    if (category !== 'all') {
      list = list.filter((e) => e.category === category);
    }
    if (from) list = list.filter((e) => e.expenseDate >= from);
    if (to) list = list.filter((e) => e.expenseDate <= to);

    const totalAmount = list.reduce((acc, e) => acc + e.amount, 0);
    const byCategoryMap = new Map<string, number>();
    for (const e of list) {
      byCategoryMap.set(e.category, (byCategoryMap.get(e.category) ?? 0) + e.amount);
    }

    res.json({
      expenses: list,
      totalAmount: Number(totalAmount.toFixed(2)),
      byCategory: Array.from(byCategoryMap.entries()).map(([cat, amount]) => ({
        category: cat,
        amount: Number(amount.toFixed(2)),
      })),
    });
  } catch (error) {
    handleRouteError(res, 'Failed to fetch expenses', error);
  }
});

router.post(
  '/',
  requireAuth,
  requirePermission('canManageExpenses'),
  async (req: AuthRequest, res) => {
    try {
      const b = req.body ?? {};
      const category =
        typeof b.category === 'string' && b.category.trim() ? b.category.trim() : 'Other';
      const amount = roundMoney(toNum(b.amount, 0));
      if (amount <= 0) throw new HttpError(400, 'Expense amount must be greater than zero');

      let paymentMode: 'cash' | 'upi' = 'cash';
      if (b.paymentMode !== undefined && b.paymentMode !== null && b.paymentMode !== '') {
        if (typeof b.paymentMode !== 'string') {
          throw new HttpError(400, 'Payment mode must be "cash" or "upi"', 'INVALID_PAYMENT_MODE');
        }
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
      const expenseDate =
        validateIsoDate(b.expenseDate, 'Expense date') ?? todayIsoDate();
      const description = typeof b.description === 'string' ? b.description.trim() : '';

      const created = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(expenses)
          .values({
            category,
            amount: toMoneyStr(amount),
            paymentMode,
            description,
            expenseDate,
            createdByUserId: req.dbUser!.id,
          })
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'CREATE_EXPENSE',
          entityType: 'expense',
          entityId: row.id,
          newValues: { category, amount, paymentMode, expenseDate, description },
        });
        return row;
      });

      res.status(201).json({ expense: created });
    } catch (error) {
      handleRouteError(res, 'Failed to record expense', error);
    }
  }
);

router.delete('/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid expense ID');

    await db.transaction(async (tx) => {
      const deleted = await tx.delete(expenses).where(eq(expenses.id, id)).returning();
      if (deleted.length === 0) throw new HttpError(404, 'Expense not found');

      await logAudit(tx, {
        userId: req.dbUser!.id,
        userEmail: req.dbUser!.email,
        action: 'DELETE_EXPENSE',
        entityType: 'expense',
        entityId: id,
        oldValues: {
          category: deleted[0].category,
          amount: toNum(deleted[0].amount),
          expenseDate: deleted[0].expenseDate,
        },
      });
    });

    res.json({ deleted: true });
  } catch (error) {
    handleRouteError(res, 'Failed to delete expense', error);
  }
});

export default router;
