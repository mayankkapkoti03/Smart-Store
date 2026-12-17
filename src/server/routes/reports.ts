import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  creditTransactions,
  customers,
  dailyCashClosings,
  expenses,
  products,
  purchases,
  saleItems,
  salePayments,
  saleRefunds,
  sales,
  supplierPayments,
  suppliers,
} from '../../db/schema.ts';
import {
  requireAuth,
  requirePermission,
  type AuthRequest,
} from '../../middleware/auth.ts';
import {
  HttpError,
  handleRouteError,
  logAudit,
  roundMoney,
  toIstDateStr,
  todayIsoDate,
  toMoneyStr,
  toNum,
  validateIsoDate,
} from '../helpers.ts';

const router = Router();

export async function generateFinancialOverview(from: string, to: string) {
  const [
    allProducts,
    allSuppliers,
    allCustomers,
    allSales,
    allSaleItems,
    allSalePayments,
    allSaleRefunds,
    allCreditTxs,
    allPurchases,
    allSupplierPayments,
    allExpenses,
  ] = await Promise.all([
    db.select().from(products).where(eq(products.isActive, true)).orderBy(products.name),
    db.select().from(suppliers),
    db.select().from(customers).where(eq(customers.isActive, true)),
    db.select().from(sales).orderBy(desc(sales.saleDate)),
    db.select().from(saleItems),
    db.select().from(salePayments),
    db.select().from(saleRefunds).orderBy(desc(saleRefunds.refundDate)),
    db.select().from(creditTransactions).orderBy(desc(creditTransactions.transactionDate)),
    db.select().from(purchases).orderBy(desc(purchases.purchaseDate)),
    db.select().from(supplierPayments).orderBy(desc(supplierPayments.paymentDate)),
    db.select().from(expenses).orderBy(desc(expenses.expenseDate)),
  ]);

  const supplierMap = new Map(allSuppliers.map((s) => [s.id, s]));
  const customerMap = new Map(allCustomers.map((c) => [c.id, c]));
  const purchaseMap = new Map(allPurchases.map((p) => [p.id, p]));
  const saleMap = new Map(allSales.map((s) => [s.id, s]));

  const activePaymentsBySale = new Map<number, typeof allSalePayments>();
  for (const sp of allSalePayments) {
    if (sp.isReversed) continue;
    const arr = activePaymentsBySale.get(sp.saleId) ?? [];
    arr.push(sp);
    activePaymentsBySale.set(sp.saleId, arr);
  }

  // Only voided/cancelled bills are excluded; refunded/partially_refunded bills retain historical receipts on saleDate
  // while actual cash/UPI outflows are recorded under sale_refunds on their refundDate.
  const completedSalesInRange = allSales.filter((s) => {
    if (s.status === 'cancelled') return false;
    const d = toIstDateStr(s.saleDate);
    return d >= from && d <= to;
  });

  const saleIdsInRange = new Set(completedSalesInRange.map((s) => s.id));
  let cashSales = 0;
  let upiSales = 0;
  let creditSales = 0;
  let totalDiscounts = 0;

  const dailyMap = new Map<
    string,
    { date: string; cash: number; upi: number; credit: number; total: number; count: number }
  >();

  const monthlyMap = new Map<
    string,
    { month: string; sales: number; cashUpiReceived: number; creditGiven: number; expenses: number }
  >();

  for (const s of completedSalesInRange) {
    const amt = toNum(s.totalAmount);
    const disc = toNum(s.discountAmount);
    totalDiscounts += disc;

    const d = toIstDateStr(s.saleDate);
    const dayRow = dailyMap.get(d) ?? { date: d, cash: 0, upi: 0, credit: 0, total: 0, count: 0 };
    dayRow.total += amt;
    dayRow.count += 1;

    const spList = activePaymentsBySale.get(s.id);
    if (spList && spList.length > 0) {
      for (const sp of spList) {
        const pAmt = toNum(sp.amount);
        if (sp.paymentMethod === 'cash') {
          cashSales += pAmt;
          dayRow.cash += pAmt;
        } else if (sp.paymentMethod === 'upi') {
          upiSales += pAmt;
          dayRow.upi += pAmt;
        } else if (sp.paymentMethod === 'credit') {
          creditSales += pAmt;
          dayRow.credit += pAmt;
        }
      }
    } else {
      if (s.paymentMethod === 'cash') {
        cashSales += amt;
        dayRow.cash += amt;
      } else if (s.paymentMethod === 'upi') {
        upiSales += amt;
        dayRow.upi += amt;
      } else if (s.paymentMethod === 'credit') {
        creditSales += amt;
        dayRow.credit += amt;
      }
    }

    dailyMap.set(d, dayRow);
  }

  for (const s of allSales.filter((x) => x.status !== 'cancelled')) {
    const ym = toIstDateStr(s.saleDate).slice(0, 7);
    const mRow = monthlyMap.get(ym) ?? {
      month: ym,
      sales: 0,
      cashUpiReceived: 0,
      creditGiven: 0,
      expenses: 0,
    };
    const amt = toNum(s.totalAmount);
    mRow.sales += amt;

    const spList = activePaymentsBySale.get(s.id);
    if (spList && spList.length > 0) {
      for (const sp of spList) {
        const pAmt = toNum(sp.amount);
        if (sp.paymentMethod === 'credit') mRow.creditGiven += pAmt;
        else mRow.cashUpiReceived += pAmt;
      }
    } else {
      if (s.paymentMethod === 'credit') mRow.creditGiven += amt;
      else mRow.cashUpiReceived += amt;
    }
    monthlyMap.set(ym, mRow);
  }

  // Gross profit & product sales ranking in range (using purchasePriceAtSale and subtracting discounts)
  let grossRevenueFromItems = 0;
  let costOfGoodsSold = 0;
  const productSalesAgg = new Map<
    number,
    { productId: number; name: string; unit: string; qtySold: number; revenue: number; profit: number }
  >();

  for (const item of allSaleItems) {
    if (!saleIdsInRange.has(item.saleId)) continue;
    const qty = toNum(item.quantity);
    const lineRev = toNum(item.lineTotal);
    const lineCost = toNum(item.purchasePriceAtSale) * qty;
    grossRevenueFromItems += lineRev;
    costOfGoodsSold += lineCost;

    const agg = productSalesAgg.get(item.productId) ?? {
      productId: item.productId,
      name: item.productNameSnapshot,
      unit: item.unitSnapshot,
      qtySold: 0,
      revenue: 0,
      profit: 0,
    };
    agg.qtySold += qty;
    agg.revenue += lineRev;
    agg.profit += lineRev - lineCost;
    productSalesAgg.set(item.productId, agg);
  }

  const refundsInRange = allSaleRefunds.filter((r) => {
    const d = toIstDateStr(r.refundDate);
    return d >= from && d <= to;
  });
  let cashRefunds = 0;
  let upiRefunds = 0;
  for (const r of refundsInRange) {
    const amt = toNum(r.amount);
    if (r.paymentMethod === 'upi') upiRefunds += amt;
    else cashRefunds += amt;
  }
  const totalRefunds = cashRefunds + upiRefunds;
  const totalGrossSales = cashSales + upiSales + creditSales;
  const netSales = totalGrossSales - totalRefunds;
  const estimatedGrossProfit = grossRevenueFromItems - totalDiscounts - totalRefunds - costOfGoodsSold;

  // Customer Udhaar Payments received in range (never counted as sales!)
  let udhaarPaymentsCash = 0;
  let udhaarPaymentsUpi = 0;
  const customerPaymentHistory: Array<Record<string, unknown>> = [];

  for (const tx of allCreditTxs) {
    const d = toIstDateStr(tx.transactionDate);
    if (tx.transactionType === 'payment_partial' || tx.transactionType === 'payment_full') {
      const amt = toNum(tx.amount);
      if (d >= from && d <= to) {
        if (tx.paymentMode === 'upi') udhaarPaymentsUpi += amt;
        else udhaarPaymentsCash += amt;
      }
      customerPaymentHistory.push({
        id: tx.id,
        customerId: tx.customerId,
        customerName: customerMap.get(tx.customerId)?.fullName ?? `Customer #${tx.customerId}`,
        customerMobile: customerMap.get(tx.customerId)?.mobile ?? '',
        amount: amt,
        paymentMode: tx.paymentMode,
        transactionType: tx.transactionType,
        description: tx.description,
        date: tx.transactionDate.toISOString(),
      });
    }
  }

  const totalCustomerPaymentsReceived = udhaarPaymentsCash + udhaarPaymentsUpi;
  const totalCashReceived = cashSales + udhaarPaymentsCash - cashRefunds;
  const totalUpiReceived = upiSales + udhaarPaymentsUpi - upiRefunds;
  const totalActualPaymentsReceived = totalCashReceived + totalUpiReceived;

  // Operating expenses in range (inventory purchases are NOT double-counted here)
  const expensesInRange = allExpenses.filter((e) => e.expenseDate >= from && e.expenseDate <= to);
  const totalExpenses = expensesInRange.reduce((acc, e) => acc + toNum(e.amount), 0);
  const cashExpenses = expensesInRange
    .filter((e) => e.paymentMode === 'cash')
    .reduce((acc, e) => acc + toNum(e.amount), 0);

  for (const exp of allExpenses) {
    const ym = exp.expenseDate.slice(0, 7);
    const mRow = monthlyMap.get(ym) ?? {
      month: ym,
      sales: 0,
      cashUpiReceived: 0,
      creditGiven: 0,
      expenses: 0,
    };
    mRow.expenses += toNum(exp.amount);
    monthlyMap.set(ym, mRow);
  }

  const netProfitEstimate = estimatedGrossProfit - totalExpenses;

  // Purchases & Supplier Payments by actual paymentDate from supplier_payments ledger!
  const purchasesInRange = allPurchases.filter((p) => {
    const d = toIstDateStr(p.purchaseDate);
    return d >= from && d <= to;
  });
  const inventoryPurchasesTotal = purchasesInRange.reduce(
    (acc, p) => acc + toNum(p.totalAmount),
    0
  );

  const supplierPaymentsInRange = allSupplierPayments.filter((sp) => {
    const d = toIstDateStr(sp.paymentDate);
    return d >= from && d <= to;
  });
  const supplierPaymentsMade = supplierPaymentsInRange.reduce(
    (acc, sp) => acc + toNum(sp.amount),
    0
  );
  const cashSupplierPayments = supplierPaymentsInRange
    .filter((sp) => sp.paymentMethod === 'cash')
    .reduce((acc, sp) => acc + toNum(sp.amount), 0);

  const paidByPurchase = new Map<number, number>();
  for (const sp of allSupplierPayments) {
    paidByPurchase.set(sp.purchaseId, (paidByPurchase.get(sp.purchaseId) ?? 0) + toNum(sp.amount));
  }
  const outstandingSupplierPayments = allPurchases.reduce((acc, p) => {
    const paid = paidByPurchase.has(p.id) ? paidByPurchase.get(p.id)! : toNum(p.amountPaid);
    return acc + Math.max(0, toNum(p.totalAmount) - paid);
  }, 0);

  const outstandingCustomerUdhaar = allCustomers.reduce(
    (acc, c) => acc + Math.max(0, toNum(c.outstandingBalance)),
    0
  );

  const bestSellingProducts = Array.from(productSalesAgg.values())
    .sort((a, b) => b.qtySold - a.qtySold)
    .slice(0, 15);

  const slowMovingProducts = allProducts
    .map((p) => {
      const agg = productSalesAgg.get(p.id);
      return {
        productId: p.id,
        name: p.name,
        category: p.category,
        unit: p.unit,
        stockQuantity: toNum(p.stockQuantity),
        qtySold: agg?.qtySold ?? 0,
        revenue: agg?.revenue ?? 0,
      };
    })
    .sort((a, b) => a.qtySold - b.qtySold)
    .slice(0, 15);

  const soonDate = new Date();
  soonDate.setDate(soonDate.getDate() + 30);
  const soonStr = soonDate.toISOString().slice(0, 10);

  const stockReport = allProducts.map((p) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    unit: p.unit,
    stockQuantity: toNum(p.stockQuantity),
    minStockThreshold: toNum(p.minStockThreshold),
    purchasePrice: toNum(p.purchasePrice),
    sellingPrice: toNum(p.sellingPrice),
    stockValue: Number((Math.max(0, toNum(p.stockQuantity)) * toNum(p.purchasePrice)).toFixed(2)),
    supplierName: p.supplierId ? supplierMap.get(p.supplierId)?.name ?? '' : '',
    expiryDate: p.expiryDate,
  }));

  const lowStockReport = stockReport.filter(
    (p) => p.stockQuantity > 0 && p.stockQuantity <= p.minStockThreshold
  );
  const outOfStockReport = stockReport.filter((p) => p.stockQuantity <= 0);
  const expiringReport = stockReport.filter((p) => p.expiryDate && p.expiryDate <= soonStr);

  const customerUdhaarReport = allCustomers
    .filter((c) => toNum(c.outstandingBalance) > 0)
    .map((c) => ({
      id: c.id,
      fullName: c.fullName,
      mobile: c.mobile,
      openingBalance: toNum(c.openingBalance),
      totalCredit: toNum(c.totalCredit),
      totalPaid: toNum(c.totalPaid),
      outstandingBalance: toNum(c.outstandingBalance),
      lastPaymentDate: c.lastPaymentDate,
    }))
    .sort((a, b) => b.outstandingBalance - a.outstandingBalance);

  const supplierPurchasesReport = purchasesInRange.map((p) => ({
    id: p.id,
    purchaseNumber: p.purchaseNumber,
    supplierName: supplierMap.get(p.supplierId)?.name ?? `Supplier #${p.supplierId}`,
    totalAmount: toNum(p.totalAmount),
    amountPaid: toNum(p.amountPaid),
    balanceDue: Math.max(0, toNum(p.totalAmount) - toNum(p.amountPaid)),
    paymentStatus: p.paymentStatus,
    purchaseDate: p.purchaseDate.toISOString(),
  }));

  const supplierPaymentsReport = supplierPaymentsInRange.map((sp) => ({
    id: sp.id,
    supplierId: sp.supplierId,
    supplierName: supplierMap.get(sp.supplierId)?.name ?? `Supplier #${sp.supplierId}`,
    purchaseId: sp.purchaseId,
    purchaseNumber: purchaseMap.get(sp.purchaseId)?.purchaseNumber ?? `PO #${sp.purchaseId}`,
    amount: toNum(sp.amount),
    paymentMethod: sp.paymentMethod,
    reference: sp.reference,
    description: sp.description,
    paymentDate: sp.paymentDate.toISOString(),
  }));

  return {
    range: { from, to },
    financial: {
      totalGrossSales: Number(totalGrossSales.toFixed(2)),
      netSales: Number(netSales.toFixed(2)),
      cashSales: Number(cashSales.toFixed(2)),
      upiSales: Number(upiSales.toFixed(2)),
      creditSales: Number(creditSales.toFixed(2)),
      cashRefunds: Number(cashRefunds.toFixed(2)),
      upiRefunds: Number(upiRefunds.toFixed(2)),
      totalRefunds: Number(totalRefunds.toFixed(2)),
      totalDiscounts: Number(totalDiscounts.toFixed(2)),
      costOfGoodsSold: Number(costOfGoodsSold.toFixed(2)),
      udhaarPaymentsCash: Number(udhaarPaymentsCash.toFixed(2)),
      udhaarPaymentsUpi: Number(udhaarPaymentsUpi.toFixed(2)),
      totalCustomerPaymentsReceived: Number(totalCustomerPaymentsReceived.toFixed(2)),
      totalCashReceived: Number(totalCashReceived.toFixed(2)),
      totalUpiReceived: Number(totalUpiReceived.toFixed(2)),
      totalActualPaymentsReceived: Number(totalActualPaymentsReceived.toFixed(2)),
      estimatedGrossProfit: Number(estimatedGrossProfit.toFixed(2)),
      totalExpenses: Number(totalExpenses.toFixed(2)),
      cashExpenses: Number(cashExpenses.toFixed(2)),
      netProfitEstimate: Number(netProfitEstimate.toFixed(2)),
      inventoryPurchasesTotal: Number(inventoryPurchasesTotal.toFixed(2)),
      supplierPaymentsMade: Number(supplierPaymentsMade.toFixed(2)),
      cashSupplierPayments: Number(cashSupplierPayments.toFixed(2)),
      outstandingSupplierPayments: Number(outstandingSupplierPayments.toFixed(2)),
      outstandingCustomerUdhaar: Number(outstandingCustomerUdhaar.toFixed(2)),
    },
    dailySales: Array.from(dailyMap.values()).sort((a, b) => b.date.localeCompare(a.date)),
    monthlySales: Array.from(monthlyMap.values()).sort((a, b) => b.month.localeCompare(a.month)),
    bestSellingProducts,
    slowMovingProducts,
    stockReport,
    lowStockReport,
    outOfStockReport,
    expiringReport,
    customerUdhaarReport,
    customerPaymentHistory: customerPaymentHistory.slice(0, 100),
    supplierPurchasesReport,
    supplierPaymentsReport,
    refundsReport: refundsInRange.map((r) => ({
      id: r.id,
      saleId: r.saleId,
      invoiceNumber: saleMap.get(r.saleId)?.invoiceNumber ?? `Sale #${r.saleId}`,
      amount: toNum(r.amount),
      paymentMethod: r.paymentMethod,
      reference: r.reference,
      reason: r.reason,
      refundDate: r.refundDate.toISOString(),
    })),
    expensesReport: expensesInRange.map((e) => ({ ...e, amount: toNum(e.amount) })),
  };
}

router.get(
  '/overview',
  requireAuth,
  requirePermission('canViewReports'),
  async (req: AuthRequest, res) => {
    try {
      const today = todayIsoDate();
      const defaultFromDate = new Date();
      defaultFromDate.setDate(defaultFromDate.getDate() - 29);
      const from =
        validateIsoDate(req.query.from, 'From date') ?? defaultFromDate.toISOString().slice(0, 10);
      const to = validateIsoDate(req.query.to, 'To date') ?? today;

      const overview = await generateFinancialOverview(from, to);
      res.json(overview);
    } catch (error) {
      handleRouteError(res, 'Failed to generate reports', error);
    }
  }
);

router.get(
  '/cash-closing',
  requireAuth,
  requirePermission('canViewReports'),
  async (req: AuthRequest, res) => {
    try {
      const closingDate = validateIsoDate(req.query.date, 'Closing date') ?? todayIsoDate();
      const overview = await generateFinancialOverview(closingDate, closingDate);
      const f = overview.financial;

      const expectedCash = roundMoney(
        f.cashSales + f.udhaarPaymentsCash - f.cashRefunds - f.cashExpenses - f.cashSupplierPayments
      );
      const expectedUpi = roundMoney(f.upiSales + f.udhaarPaymentsUpi - f.upiRefunds);

      const history = await db
        .select()
        .from(dailyCashClosings)
        .orderBy(desc(dailyCashClosings.closingDate))
        .limit(30);

      const existing = history.find((h) => h.closingDate === closingDate) ?? null;

      res.json({
        closingDate,
        summary: {
          cashSales: f.cashSales,
          udhaarCashCollected: f.udhaarPaymentsCash,
          cashRefunds: f.cashRefunds,
          upiRefunds: f.upiRefunds,
          cashExpenses: f.cashExpenses,
          cashSupplierPayments: f.cashSupplierPayments,
          expectedCash,
          expectedUpi,
        },
        existingClosing: existing
          ? {
              ...existing,
              cashSales: toNum(existing.cashSales),
              udhaarCashCollected: toNum(existing.udhaarCashCollected),
              cashRefunds: toNum(existing.cashRefunds),
              upiRefunds: toNum(existing.upiRefunds),
              cashExpenses: toNum(existing.cashExpenses),
              cashSupplierPayments: toNum(existing.cashSupplierPayments),
              expectedCash: toNum(existing.expectedCash),
              countedCash: toNum(existing.countedCash),
              variance: toNum(existing.variance),
              expectedUpi: toNum(existing.expectedUpi),
            }
          : null,
        history: history.map((h) => ({
          ...h,
          cashSales: toNum(h.cashSales),
          udhaarCashCollected: toNum(h.udhaarCashCollected),
          cashRefunds: toNum(h.cashRefunds),
          upiRefunds: toNum(h.upiRefunds),
          cashExpenses: toNum(h.cashExpenses),
          cashSupplierPayments: toNum(h.cashSupplierPayments),
          expectedCash: toNum(h.expectedCash),
          countedCash: toNum(h.countedCash),
          variance: toNum(h.variance),
          expectedUpi: toNum(h.expectedUpi),
        })),
      });
    } catch (error) {
      handleRouteError(res, 'Failed to load daily cash closing summary', error);
    }
  }
);

router.post(
  '/cash-closing',
  requireAuth,
  requirePermission('canViewReports'),
  async (req: AuthRequest, res) => {
    try {
      const b = req.body ?? {};
      const closingDate = validateIsoDate(b.closingDate, 'Closing date') ?? todayIsoDate();
      const countedCash = roundMoney(toNum(b.countedCash, -1));
      if (countedCash < 0) {
        throw new HttpError(400, 'Counted drawer cash must be zero or positive');
      }
      const notes = typeof b.notes === 'string' ? b.notes.trim() : '';

      const overview = await generateFinancialOverview(closingDate, closingDate);
      const f = overview.financial;
      const expectedCash = roundMoney(
        f.cashSales + f.udhaarPaymentsCash - f.cashRefunds - f.cashExpenses - f.cashSupplierPayments
      );
      const expectedUpi = roundMoney(f.upiSales + f.udhaarPaymentsUpi - f.upiRefunds);
      const variance = roundMoney(countedCash - expectedCash);

      const saved = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(dailyCashClosings)
          .values({
            closingDate,
            cashSales: toMoneyStr(f.cashSales),
            udhaarCashCollected: toMoneyStr(f.udhaarPaymentsCash),
            cashRefunds: toMoneyStr(f.cashRefunds),
            upiRefunds: toMoneyStr(f.upiRefunds),
            cashExpenses: toMoneyStr(f.cashExpenses),
            cashSupplierPayments: toMoneyStr(f.cashSupplierPayments),
            expectedCash: toMoneyStr(expectedCash),
            countedCash: toMoneyStr(countedCash),
            variance: toMoneyStr(variance),
            expectedUpi: toMoneyStr(expectedUpi),
            notes,
            closedByUserId: req.dbUser!.id,
          })
          .onConflictDoUpdate({
            target: dailyCashClosings.closingDate,
            set: {
              cashSales: toMoneyStr(f.cashSales),
              udhaarCashCollected: toMoneyStr(f.udhaarPaymentsCash),
              cashRefunds: toMoneyStr(f.cashRefunds),
              upiRefunds: toMoneyStr(f.upiRefunds),
              cashExpenses: toMoneyStr(f.cashExpenses),
              cashSupplierPayments: toMoneyStr(f.cashSupplierPayments),
              expectedCash: toMoneyStr(expectedCash),
              countedCash: toMoneyStr(countedCash),
              variance: toMoneyStr(variance),
              expectedUpi: toMoneyStr(expectedUpi),
              notes,
              closedByUserId: req.dbUser!.id,
            },
          })
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'DAILY_CASH_CLOSING',
          entityType: 'cash_closing',
          entityId: row.id,
          newValues: {
            closingDate,
            cashRefunds: f.cashRefunds,
            upiRefunds: f.upiRefunds,
            expectedCash,
            countedCash,
            variance,
            expectedUpi,
          },
          reason: notes,
        });

        return row;
      });

      res.status(201).json({ closing: saved });
    } catch (error) {
      handleRouteError(res, 'Failed to save daily cash closing', error);
    }
  }
);

export default router;
