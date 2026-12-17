import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { customers, paymentReminders } from '../../db/schema.ts';
import {
  requireAnyPermission,
  requireAuth,
  requirePermission,
  type AuthRequest,
} from '../../middleware/auth.ts';
import {
  HttpError,
  getOrCreateShopSettings,
  handleRouteError,
  logAudit,
  toMoneyStr,
  toNum,
} from '../helpers.ts';

const router = Router();

function formatReminderMessage(
  template: string,
  params: { name: string; shop: string; amount: number }
): string {
  const formattedAmt = Math.round(params.amount).toLocaleString('en-IN');
  return template
    .replaceAll('{name}', params.name)
    .replaceAll('{shop}', params.shop)
    .replaceAll('{amount}', formattedAmt);
}

router.get(
  '/',
  requireAuth,
  requireAnyPermission('canViewCustomers', 'canManageCustomers'),
  async (_req: AuthRequest, res) => {
  try {
    const [settings, allCustomers, reminderHistory] = await Promise.all([
      getOrCreateShopSettings(),
      db
        .select()
        .from(customers)
        .where(eq(customers.isActive, true))
        .orderBy(desc(customers.outstandingBalance)),
      db.select().from(paymentReminders).orderBy(desc(paymentReminders.sentAt)).limit(100),
    ]);

    const customerMap = new Map(allCustomers.map((c) => [c.id, c]));
    const lastSentByCustomer = new Map<number, Date>();
    for (const r of reminderHistory) {
      if (!lastSentByCustomer.has(r.customerId)) {
        lastSentByCustomer.set(r.customerId, r.sentAt);
      }
    }

    const dueCustomers = allCustomers
      .filter((c) => toNum(c.outstandingBalance) > 0)
      .map((c) => {
        const balance = toNum(c.outstandingBalance);
        const messageText = formatReminderMessage(settings.whatsappTemplate, {
          name: c.fullName,
          shop: settings.shopName,
          amount: balance,
        });
        return {
          id: c.id,
          fullName: c.fullName,
          mobile: c.mobile,
          outstandingBalance: balance,
          lastPaymentDate: c.lastPaymentDate,
          lastReminderSentAt: lastSentByCustomer.get(c.id) ?? null,
          messageText,
        };
      });

    const history = reminderHistory.map((r) => ({
      ...r,
      amountDue: toNum(r.amountDue),
      customerName: customerMap.get(r.customerId)?.fullName ?? `Customer #${r.customerId}`,
      customerMobile: customerMap.get(r.customerId)?.mobile ?? '',
    }));

    res.json({
      preferredReminderDay: settings.preferredReminderDay,
      shopName: settings.shopName,
      whatsappTemplate: settings.whatsappTemplate,
      dueCustomers,
      history,
    });
  } catch (error) {
    handleRouteError(res, 'Failed to load payment reminders', error);
  }
});

router.post(
  '/mark-sent',
  requireAuth,
  requirePermission('canManageCustomers'),
  async (req: AuthRequest, res) => {
    try {
      const { customerId, messageText } = req.body ?? {};
      const cid = Number(customerId);
      if (!Number.isInteger(cid)) throw new HttpError(400, 'Invalid customerId');

      const result = await db.transaction(async (tx) => {
        const custRows = await tx.select().from(customers).where(eq(customers.id, cid)).limit(1);
        if (custRows.length === 0) throw new HttpError(404, 'Customer not found');
        const cust = custRows[0];
        const balance = toNum(cust.outstandingBalance);

        const [reminder] = await tx
          .insert(paymentReminders)
          .values({
            customerId: cid,
            amountDue: toMoneyStr(balance),
            messageText:
              typeof messageText === 'string' && messageText.trim()
                ? messageText.trim()
                : `Reminder for ₹${balance.toFixed(2)}`,
            channel: 'whatsapp',
            status: 'sent',
            sentByUserId: req.dbUser!.id,
          })
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'PAYMENT_REMINDER_SENT',
          entityType: 'payment_reminder',
          entityId: reminder.id,
          details: { customerId: cid, customerName: cust.fullName, amountDue: balance },
        });

        return reminder;
      });

      res.status(201).json({ reminder: result });
    } catch (error) {
      handleRouteError(res, 'Failed to mark reminder as sent', error);
    }
  }
);

export default router;
