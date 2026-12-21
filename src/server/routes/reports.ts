import { Router } from 'express';
import { and, desc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { CASH_CLOSING_LOCK_KEY } from '../../db/advisoryLocks.ts';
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
  getIstMonthSequence,
  getProductExpiryFlags,
  handleRouteError,
  istDateBounds,
  logAudit,
  parseStrictNumber,
  roundMoney,
  toIstDateStr,
  todayIsoDate,
  toMoneyStr,
  toNum,
  validateDateRange,
  validateIsoDate,
} from '../helpers.ts';

type CashClosingExecutor = Pick<typeof db, 'select' | 'execute'>;

const router = Router();

function assertValidFromTo(from: string, to: string): void {
  const validFrom = validateIsoDate(from, 'From date');
  const validTo = validateIsoDate(to, 'To date');
  if (!validFrom || !validTo) {
    throw new HttpError(400, 'From date and To date are required', 'INVALID_DATE_RANGE');
  }
  if (validFrom > validTo) {
    throw new HttpError(400, 'From date cannot be later than To date', 'INVALID_DATE_RANGE');
  }
}

export async function generateDailyCashClosingSummary(
  closingDate: string,
  executor: CashClosingExecutor = db
) {
  const validDate = validateIsoDate(closingDate, 'Closing date');
  if (!validDate) {
    throw new HttpError(400, 'Closing date is required', 'INVALID_DATE');
  }
  const { start: dayStart, end: dayEnd } = istDateBounds(validDate);
  const dayStartUtc = dayStart.toISOString();
  const dayEndUtc = dayEnd.toISOString();

  const daySalesPaymentResult = await executor.execute<{
    cash_sales: string;
    upi_sales: string;
  }>(sql`
      SELECT
        COALESCE(SUM(
          CASE
            WHEN sp_agg.has_payments THEN sp_agg.cash_paid
            WHEN s.payment_method = 'cash' THEN s.total_amount
            ELSE 0
          END
        ), 0) AS cash_sales,
        COALESCE(SUM(
          CASE
            WHEN sp_agg.has_payments THEN sp_agg.upi_paid
            WHEN s.payment_method = 'upi' THEN s.total_amount
            ELSE 0
          END
        ), 0) AS upi_sales
      FROM ${sales} s
      LEFT JOIN (
        SELECT
          sale_id,
          true AS has_payments,
          SUM(CASE WHEN payment_method = 'cash' THEN amount ELSE 0 END) AS cash_paid,
          SUM(CASE WHEN payment_method = 'upi' THEN amount ELSE 0 END) AS upi_paid
        FROM ${salePayments}
        WHERE is_reversed = false
        GROUP BY sale_id
      ) sp_agg ON sp_agg.sale_id = s.id
      WHERE s.status <> 'cancelled'
        AND s.sale_date >= ${dayStartUtc}::timestamp
        AND s.sale_date <= ${dayEndUtc}::timestamp
    `);

  const dayRefundRows = await executor
    .select({
      paymentMethod: saleRefunds.paymentMethod,
      total: sql<string>`COALESCE(SUM(${saleRefunds.amount}), 0)`,
    })
    .from(saleRefunds)
    .where(and(gte(saleRefunds.refundDate, dayStart), lte(saleRefunds.refundDate, dayEnd)))
    .groupBy(saleRefunds.paymentMethod);

  const dayCreditRows = await executor
    .select({
      paymentMode: creditTransactions.paymentMode,
      total: sql<string>`COALESCE(SUM(${creditTransactions.amount}), 0)`,
    })
    .from(creditTransactions)
    .where(
      and(
        inArray(creditTransactions.transactionType, ['payment_partial', 'payment_full']),
        gte(creditTransactions.transactionDate, dayStart),
        lte(creditTransactions.transactionDate, dayEnd)
      )
    )
    .groupBy(creditTransactions.paymentMode);

  const dayCashExpenseRows = await executor
    .select({
      total: sql<string>`COALESCE(SUM(${expenses.amount}), 0)`,
    })
    .from(expenses)
    .where(and(eq(expenses.expenseDate, validDate), eq(expenses.paymentMode, 'cash')));

  const dayCashSupplierRows = await executor
    .select({
      total: sql<string>`COALESCE(SUM(${supplierPayments.amount}), 0)`,
    })
    .from(supplierPayments)
    .innerJoin(purchases, eq(supplierPayments.purchaseId, purchases.id))
    .where(
      and(
        eq(purchases.status, 'confirmed'),
        eq(supplierPayments.paymentMethod, 'cash'),
        gte(supplierPayments.paymentDate, dayStart),
        lte(supplierPayments.paymentDate, dayEnd)
      )
    );

  const cashSales = roundMoney(toNum(daySalesPaymentResult.rows[0]?.cash_sales));
  const upiSales = roundMoney(toNum(daySalesPaymentResult.rows[0]?.upi_sales));

  let cashRefunds = 0;
  let upiRefunds = 0;
  for (const r of dayRefundRows) {
    const amt = toNum(r.total);
    if (r.paymentMethod === 'upi') upiRefunds += amt;
    else cashRefunds += amt;
  }
  cashRefunds = roundMoney(cashRefunds);
  upiRefunds = roundMoney(upiRefunds);

  let udhaarCashCollected = 0;
  let udhaarUpiCollected = 0;
  for (const tx of dayCreditRows) {
    const amt = toNum(tx.total);
    if (tx.paymentMode === 'upi') udhaarUpiCollected += amt;
    else udhaarCashCollected += amt;
  }
  udhaarCashCollected = roundMoney(udhaarCashCollected);
  udhaarUpiCollected = roundMoney(udhaarUpiCollected);

  const cashExpenses = roundMoney(toNum(dayCashExpenseRows[0]?.total));
  const cashSupplierPayments = roundMoney(toNum(dayCashSupplierRows[0]?.total));

  const expectedCash = roundMoney(
    cashSales + udhaarCashCollected - cashRefunds - cashExpenses - cashSupplierPayments
  );
  const expectedUpi = roundMoney(upiSales + udhaarUpiCollected - upiRefunds);

  return {
    cashSales,
    upiSales,
    udhaarCashCollected,
    udhaarUpiCollected,
    cashRefunds,
    upiRefunds,
    cashExpenses,
    cashSupplierPayments,
    expectedCash,
    expectedUpi,
  };
}

export async function generateFinancialOverview(
  from: string,
  to: string,
  now: Date = new Date()
) {
  assertValidFromTo(from, to);

  const { start: fromStart } = istDateBounds(from);
  const { end: toEnd } = istDateBounds(to);
  const toEndUtc = toEnd.toISOString();

  // Monthly comparison window: covers the requested range and at least the 12 months ending at `to`
  const fromMonthStartIso = `${from.slice(0, 7)}-01`;
  const trailing12StartIso = getIstMonthSequence(to, 12)[0].startIso;
  const monthlyWindowFromIso =
    fromMonthStartIso < trailing12StartIso ? fromMonthStartIso : trailing12StartIso;
  const { start: monthlyWindowStart } = istDateBounds(monthlyWindowFromIso);
  const monthlyWindowStartUtc = monthlyWindowStart.toISOString();

  const [
    allProducts,
    allSuppliers,
    allCustomers,
    salesInRange,
    productAggRows,
    refundsInRange,
    creditCollectionSums,
    creditPaymentsHistoryRows,
    expensesInRange,
    purchasesInRange,
    supplierPaymentsInRange,
    outstandingSupplierResult,
    monthlySalesResult,
    monthlyRefundsResult,
    monthlyExpensesRows,
  ] = await Promise.all([
    db.select().from(products).where(eq(products.isActive, true)).orderBy(products.name),
    db.select().from(suppliers),
    db.select().from(customers).where(eq(customers.isActive, true)),
    db
      .select()
      .from(sales)
      .where(
        and(
          ne(sales.status, 'cancelled'),
          gte(sales.saleDate, fromStart),
          lte(sales.saleDate, toEnd)
        )
      )
      .orderBy(desc(sales.saleDate)),
    db
      .select({
        productId: saleItems.productId,
        name: sql<string>`MAX(${saleItems.productNameSnapshot})`,
        unit: sql<string>`MAX(${saleItems.unitSnapshot})`,
        qtySold: sql<string>`COALESCE(SUM(${saleItems.quantity}), 0)`,
        revenue: sql<string>`COALESCE(SUM(${saleItems.lineTotal}), 0)`,
        cost: sql<string>`COALESCE(SUM(${saleItems.purchasePriceAtSale} * ${saleItems.quantity}), 0)`,
      })
      .from(saleItems)
      .innerJoin(sales, eq(saleItems.saleId, sales.id))
      .where(
        and(
          ne(sales.status, 'cancelled'),
          gte(sales.saleDate, fromStart),
          lte(sales.saleDate, toEnd)
        )
      )
      .groupBy(saleItems.productId),
    db
      .select({
        id: saleRefunds.id,
        saleId: saleRefunds.saleId,
        invoiceNumber: sales.invoiceNumber,
        amount: saleRefunds.amount,
        paymentMethod: saleRefunds.paymentMethod,
        reference: saleRefunds.reference,
        reason: saleRefunds.reason,
        refundDate: saleRefunds.refundDate,
      })
      .from(saleRefunds)
      .leftJoin(sales, eq(saleRefunds.saleId, sales.id))
      .where(and(gte(saleRefunds.refundDate, fromStart), lte(saleRefunds.refundDate, toEnd)))
      .orderBy(desc(saleRefunds.refundDate)),
    db
      .select({
        paymentMode: creditTransactions.paymentMode,
        total: sql<string>`COALESCE(SUM(${creditTransactions.amount}), 0)`,
      })
      .from(creditTransactions)
      .where(
        and(
          inArray(creditTransactions.transactionType, ['payment_partial', 'payment_full']),
          gte(creditTransactions.transactionDate, fromStart),
          lte(creditTransactions.transactionDate, toEnd)
        )
      )
      .groupBy(creditTransactions.paymentMode),
    db
      .select()
      .from(creditTransactions)
      .where(
        and(
          inArray(creditTransactions.transactionType, ['payment_partial', 'payment_full']),
          gte(creditTransactions.transactionDate, fromStart),
          lte(creditTransactions.transactionDate, toEnd)
        )
      )
      .orderBy(desc(creditTransactions.transactionDate))
      .limit(100),
    db
      .select()
      .from(expenses)
      .where(and(gte(expenses.expenseDate, from), lte(expenses.expenseDate, to)))
      .orderBy(desc(expenses.expenseDate)),
    db
      .select()
      .from(purchases)
      .where(
        and(
          eq(purchases.status, 'confirmed'),
          gte(purchases.purchaseDate, fromStart),
          lte(purchases.purchaseDate, toEnd)
        )
      )
      .orderBy(desc(purchases.purchaseDate)),
    db
      .select({
        id: supplierPayments.id,
        supplierId: supplierPayments.supplierId,
        purchaseId: supplierPayments.purchaseId,
        purchaseNumber: purchases.purchaseNumber,
        amount: supplierPayments.amount,
        paymentMethod: supplierPayments.paymentMethod,
        reference: supplierPayments.reference,
        description: supplierPayments.description,
        paymentDate: supplierPayments.paymentDate,
      })
      .from(supplierPayments)
      .innerJoin(purchases, eq(supplierPayments.purchaseId, purchases.id))
      .where(
        and(
          eq(purchases.status, 'confirmed'),
          gte(supplierPayments.paymentDate, fromStart),
          lte(supplierPayments.paymentDate, toEnd)
        )
      )
      .orderBy(desc(supplierPayments.paymentDate)),
    db.execute<{ outstanding: string }>(sql`
      SELECT
        COALESCE(SUM(GREATEST(0, p.total_amount - COALESCE(sp.paid, p.amount_paid))), 0) AS outstanding
      FROM ${purchases} p
      LEFT JOIN (
        SELECT purchase_id, SUM(amount) AS paid
        FROM ${supplierPayments}
        GROUP BY purchase_id
      ) sp ON sp.purchase_id = p.id
      WHERE p.status = 'confirmed'
    `),
    db.execute<{
      month: string;
      total_sales: string;
      cash_upi_received: string;
      credit_given: string;
    }>(sql`
      SELECT
        to_char((s.sale_date AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS month,
        COALESCE(SUM(s.total_amount), 0) AS total_sales,
        COALESCE(SUM(
          CASE
            WHEN sp_agg.has_payments THEN sp_agg.cash_upi_paid
            WHEN s.payment_method IN ('cash', 'upi') THEN s.total_amount
            ELSE 0
          END
        ), 0) AS cash_upi_received,
        COALESCE(SUM(
          CASE
            WHEN sp_agg.has_payments THEN sp_agg.credit_given
            WHEN s.payment_method = 'credit' THEN s.total_amount
            ELSE 0
          END
        ), 0) AS credit_given
      FROM ${sales} s
      LEFT JOIN (
        SELECT
          sp.sale_id,
          true AS has_payments,
          SUM(CASE WHEN sp.payment_method IN ('cash', 'upi') THEN sp.amount ELSE 0 END) AS cash_upi_paid,
          SUM(CASE WHEN sp.payment_method = 'credit' THEN sp.amount ELSE 0 END) AS credit_given
        FROM ${salePayments} sp
        INNER JOIN ${sales} s2 ON s2.id = sp.sale_id
        WHERE sp.is_reversed = false
          AND s2.status <> 'cancelled'
          AND s2.sale_date >= ${monthlyWindowStartUtc}::timestamp
          AND s2.sale_date <= ${toEndUtc}::timestamp
        GROUP BY sp.sale_id
      ) sp_agg ON sp_agg.sale_id = s.id
      WHERE s.status <> 'cancelled'
        AND s.sale_date >= ${monthlyWindowStartUtc}::timestamp
        AND s.sale_date <= ${toEndUtc}::timestamp
      GROUP BY 1
      ORDER BY 1 DESC
    `),
    db.execute<{ month: string; total_refunds: string }>(sql`
      SELECT
        to_char((refund_date AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS month,
        COALESCE(SUM(amount), 0) AS total_refunds
      FROM ${saleRefunds}
      WHERE refund_date >= ${monthlyWindowStartUtc}::timestamp
        AND refund_date <= ${toEndUtc}::timestamp
      GROUP BY 1
    `),
    db
      .select({
        month: sql<string>`LEFT(${expenses.expenseDate}, 7)`,
        totalExpenses: sql<string>`COALESCE(SUM(${expenses.amount}), 0)`,
      })
      .from(expenses)
      .where(and(gte(expenses.expenseDate, monthlyWindowFromIso), lte(expenses.expenseDate, to)))
      .groupBy(sql`LEFT(${expenses.expenseDate}, 7)`),
  ]);

  const saleIdsInRange = salesInRange.map((s) => s.id);
  const salePaymentsInRange =
    saleIdsInRange.length > 0
      ? await db
          .select()
          .from(salePayments)
          .where(and(eq(salePayments.isReversed, false), inArray(salePayments.saleId, saleIdsInRange)))
      : [];

  const supplierMap = new Map(allSuppliers.map((s) => [s.id, s]));
  const customerMap = new Map(allCustomers.map((c) => [c.id, c]));

  const activePaymentsBySale = new Map<number, typeof salePaymentsInRange>();
  for (const sp of salePaymentsInRange) {
    const arr = activePaymentsBySale.get(sp.saleId) ?? [];
    arr.push(sp);
    activePaymentsBySale.set(sp.saleId, arr);
  }

  let cashSales = 0;
  let upiSales = 0;
  let creditSales = 0;
  let totalDiscounts = 0;

  const dailyMap = new Map<
    string,
    { date: string; cash: number; upi: number; credit: number; total: number; count: number }
  >();

  for (const s of salesInRange) {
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

  // Monthly totals from SQL aggregations, with refunds subtracted from both `sales` and `cashUpiReceived`
  const monthlyMap = new Map<
    string,
    { month: string; sales: number; cashUpiReceived: number; creditGiven: number; expenses: number }
  >();

  for (const row of monthlySalesResult.rows) {
    monthlyMap.set(row.month, {
      month: row.month,
      sales: toNum(row.total_sales),
      cashUpiReceived: toNum(row.cash_upi_received),
      creditGiven: toNum(row.credit_given),
      expenses: 0,
    });
  }

  for (const rRow of monthlyRefundsResult.rows) {
    const refundTotal = toNum(rRow.total_refunds);
    const existing = monthlyMap.get(rRow.month) ?? {
      month: rRow.month,
      sales: 0,
      cashUpiReceived: 0,
      creditGiven: 0,
      expenses: 0,
    };
    existing.sales -= refundTotal;
    existing.cashUpiReceived -= refundTotal;
    monthlyMap.set(rRow.month, existing);
  }

  for (const eRow of monthlyExpensesRows) {
    const existing = monthlyMap.get(eRow.month) ?? {
      month: eRow.month,
      sales: 0,
      cashUpiReceived: 0,
      creditGiven: 0,
      expenses: 0,
    };
    existing.expenses += toNum(eRow.totalExpenses);
    monthlyMap.set(eRow.month, existing);
  }

  // Gross profit & product sales ranking in range (aggregated in SQL via sale_items INNER JOIN sales)
  let grossRevenueFromItems = 0;
  let costOfGoodsSold = 0;
  const productSalesAgg = new Map<
    number,
    { productId: number; name: string; unit: string; qtySold: number; revenue: number; profit: number }
  >();

  for (const row of productAggRows) {
    const qty = toNum(row.qtySold);
    const rev = toNum(row.revenue);
    const cost = toNum(row.cost);
    grossRevenueFromItems += rev;
    costOfGoodsSold += cost;
    productSalesAgg.set(row.productId, {
      productId: row.productId,
      name: row.name,
      unit: row.unit,
      qtySold: qty,
      revenue: roundMoney(rev),
      profit: roundMoney(rev - cost),
    });
  }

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

  // Customer Udhaar Payments received in range (never counted as sales)
  let udhaarPaymentsCash = 0;
  let udhaarPaymentsUpi = 0;
  for (const sumRow of creditCollectionSums) {
    const amt = toNum(sumRow.total);
    if (sumRow.paymentMode === 'upi') udhaarPaymentsUpi += amt;
    else udhaarPaymentsCash += amt;
  }

  const customerPaymentHistory = creditPaymentsHistoryRows.map((tx) => ({
    id: tx.id,
    customerId: tx.customerId,
    customerName: customerMap.get(tx.customerId)?.fullName ?? `Customer #${tx.customerId}`,
    customerMobile: customerMap.get(tx.customerId)?.mobile ?? '',
    amount: toNum(tx.amount),
    paymentMode: tx.paymentMode,
    transactionType: tx.transactionType,
    description: tx.description,
    date: tx.transactionDate.toISOString(),
  }));

  const totalCustomerPaymentsReceived = udhaarPaymentsCash + udhaarPaymentsUpi;
  const totalCashReceived = cashSales + udhaarPaymentsCash - cashRefunds;
  const totalUpiReceived = upiSales + udhaarPaymentsUpi - upiRefunds;
  const totalActualPaymentsReceived = totalCashReceived + totalUpiReceived;

  // Operating expenses in range (inventory purchases are NOT double-counted here)
  const totalExpenses = expensesInRange.reduce((acc, e) => acc + toNum(e.amount), 0);
  const cashExpenses = expensesInRange
    .filter((e) => e.paymentMode === 'cash')
    .reduce((acc, e) => acc + toNum(e.amount), 0);

  const netProfitEstimate = estimatedGrossProfit - totalExpenses;

  // Purchases & Supplier Payments (draft POs excluded)
  const inventoryPurchasesTotal = purchasesInRange.reduce(
    (acc, p) => acc + toNum(p.totalAmount),
    0
  );
  const supplierPaymentsMade = supplierPaymentsInRange.reduce(
    (acc, sp) => acc + toNum(sp.amount),
    0
  );
  const cashSupplierPayments = supplierPaymentsInRange
    .filter((sp) => sp.paymentMethod === 'cash')
    .reduce((acc, sp) => acc + toNum(sp.amount), 0);

  const outstandingSupplierPayments = toNum(outstandingSupplierResult.rows[0]?.outstanding);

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

  const todayIst = todayIsoDate(now);

  const stockReport = allProducts.map((p) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    unit: p.unit,
    stockQuantity: toNum(p.stockQuantity),
    minStockThreshold: toNum(p.minStockThreshold),
    purchasePrice: toNum(p.purchasePrice),
    sellingPrice: toNum(p.sellingPrice),
    stockValue: roundMoney(Math.max(0, toNum(p.stockQuantity)) * toNum(p.purchasePrice)),
    supplierName: p.supplierId ? supplierMap.get(p.supplierId)?.name ?? '' : '',
    expiryDate: p.expiryDate,
  }));

  const lowStockReport = stockReport.filter(
    (p) => p.stockQuantity > 0 && p.stockQuantity <= p.minStockThreshold
  );
  const outOfStockReport = stockReport.filter((p) => p.stockQuantity <= 0);
  const expiringReport = stockReport.filter(
    (p) => getProductExpiryFlags(p.expiryDate, todayIst, 30).isExpiringSoon
  );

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
    balanceDue: roundMoney(Math.max(0, toNum(p.totalAmount) - toNum(p.amountPaid))),
    paymentStatus: p.paymentStatus,
    purchaseDate: p.purchaseDate.toISOString(),
  }));

  const supplierPaymentsReport = supplierPaymentsInRange.map((sp) => ({
    id: sp.id,
    supplierId: sp.supplierId,
    supplierName: supplierMap.get(sp.supplierId)?.name ?? `Supplier #${sp.supplierId}`,
    purchaseId: sp.purchaseId,
    purchaseNumber: sp.purchaseNumber ?? `PO #${sp.purchaseId}`,
    amount: toNum(sp.amount),
    paymentMethod: sp.paymentMethod,
    reference: sp.reference,
    description: sp.description,
    paymentDate: sp.paymentDate.toISOString(),
  }));

  return {
    range: { from, to },
    financial: {
      totalGrossSales: roundMoney(totalGrossSales),
      netSales: roundMoney(netSales),
      cashSales: roundMoney(cashSales),
      upiSales: roundMoney(upiSales),
      creditSales: roundMoney(creditSales),
      cashRefunds: roundMoney(cashRefunds),
      upiRefunds: roundMoney(upiRefunds),
      totalRefunds: roundMoney(totalRefunds),
      totalDiscounts: roundMoney(totalDiscounts),
      costOfGoodsSold: roundMoney(costOfGoodsSold),
      udhaarPaymentsCash: roundMoney(udhaarPaymentsCash),
      udhaarPaymentsUpi: roundMoney(udhaarPaymentsUpi),
      totalCustomerPaymentsReceived: roundMoney(totalCustomerPaymentsReceived),
      totalCashReceived: roundMoney(totalCashReceived),
      totalUpiReceived: roundMoney(totalUpiReceived),
      totalActualPaymentsReceived: roundMoney(totalActualPaymentsReceived),
      estimatedGrossProfit: roundMoney(estimatedGrossProfit),
      totalExpenses: roundMoney(totalExpenses),
      cashExpenses: roundMoney(cashExpenses),
      netProfitEstimate: roundMoney(netProfitEstimate),
      inventoryPurchasesTotal: roundMoney(inventoryPurchasesTotal),
      supplierPaymentsMade: roundMoney(supplierPaymentsMade),
      cashSupplierPayments: roundMoney(cashSupplierPayments),
      outstandingSupplierPayments: roundMoney(outstandingSupplierPayments),
      outstandingCustomerUdhaar: roundMoney(outstandingCustomerUdhaar),
    },
    dailySales: Array.from(dailyMap.values())
      .map((d) => ({
        ...d,
        cash: roundMoney(d.cash),
        upi: roundMoney(d.upi),
        credit: roundMoney(d.credit),
        total: roundMoney(d.total),
      }))
      .sort((a, b) => b.date.localeCompare(a.date)),
    monthlySales: Array.from(monthlyMap.values())
      .map((m) => ({
        ...m,
        sales: roundMoney(m.sales),
        cashUpiReceived: roundMoney(m.cashUpiReceived),
        creditGiven: roundMoney(m.creditGiven),
        expenses: roundMoney(m.expenses),
      }))
      .sort((a, b) => b.month.localeCompare(a.month)),
    bestSellingProducts,
    slowMovingProducts,
    stockReport,
    lowStockReport,
    outOfStockReport,
    expiringReport,
    customerUdhaarReport,
    customerPaymentHistory,
    supplierPurchasesReport,
    supplierPaymentsReport,
    refundsReport: refundsInRange.map((r) => ({
      id: r.id,
      saleId: r.saleId,
      invoiceNumber: r.invoiceNumber ?? `Sale #${r.saleId}`,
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
      const { from, to } = validateDateRange(req.query.from, req.query.to, 29);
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
      const [summary, history] = await Promise.all([
        generateDailyCashClosingSummary(closingDate),
        db
          .select()
          .from(dailyCashClosings)
          .orderBy(desc(dailyCashClosings.closingDate))
          .limit(30),
      ]);

      const existing = history.find((h) => h.closingDate === closingDate) ?? null;

      res.json({
        closingDate,
        summary: {
          cashSales: summary.cashSales,
          udhaarCashCollected: summary.udhaarCashCollected,
          cashRefunds: summary.cashRefunds,
          upiRefunds: summary.upiRefunds,
          cashExpenses: summary.cashExpenses,
          cashSupplierPayments: summary.cashSupplierPayments,
          expectedCash: summary.expectedCash,
          expectedUpi: summary.expectedUpi,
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
      const countedCash = roundMoney(
        parseStrictNumber(b.countedCash, 'Counted drawer cash', { required: true, min: 0 })
      );
      const notes = typeof b.notes === 'string' ? b.notes.trim() : '';
      const closingDateKey = Number(closingDate.replace(/-/g, ''));

      const { saved, wasUpdate } = await db.transaction(async (tx) => {
        // Serialize concurrent submissions for the same IST closing date even when no row exists yet.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${CASH_CLOSING_LOCK_KEY}, ${closingDateKey})`
        );

        const existingRows = await tx
          .select()
          .from(dailyCashClosings)
          .where(eq(dailyCashClosings.closingDate, closingDate))
          .for('update')
          .limit(1);

        const existing = existingRows[0] ?? null;
        if (existing && req.dbUser!.role !== 'admin') {
          throw new HttpError(
            409,
            `Daily cash register for ${closingDate} is already closed. Only a Shop Admin can update a closed day.`,
            'CASH_CLOSING_ALREADY_CLOSED'
          );
        }

        const summary = await generateDailyCashClosingSummary(closingDate, tx);
        const variance = roundMoney(countedCash - summary.expectedCash);

        let row: typeof dailyCashClosings.$inferSelect;
        if (existing) {
          const [updated] = await tx
            .update(dailyCashClosings)
            .set({
              cashSales: toMoneyStr(summary.cashSales),
              udhaarCashCollected: toMoneyStr(summary.udhaarCashCollected),
              cashRefunds: toMoneyStr(summary.cashRefunds),
              upiRefunds: toMoneyStr(summary.upiRefunds),
              cashExpenses: toMoneyStr(summary.cashExpenses),
              cashSupplierPayments: toMoneyStr(summary.cashSupplierPayments),
              expectedCash: toMoneyStr(summary.expectedCash),
              countedCash: toMoneyStr(countedCash),
              variance: toMoneyStr(variance),
              expectedUpi: toMoneyStr(summary.expectedUpi),
              notes,
              closedByUserId: req.dbUser!.id,
            })
            .where(eq(dailyCashClosings.id, existing.id))
            .returning();
          row = updated;
        } else {
          const [inserted] = await tx
            .insert(dailyCashClosings)
            .values({
              closingDate,
              cashSales: toMoneyStr(summary.cashSales),
              udhaarCashCollected: toMoneyStr(summary.udhaarCashCollected),
              cashRefunds: toMoneyStr(summary.cashRefunds),
              upiRefunds: toMoneyStr(summary.upiRefunds),
              cashExpenses: toMoneyStr(summary.cashExpenses),
              cashSupplierPayments: toMoneyStr(summary.cashSupplierPayments),
              expectedCash: toMoneyStr(summary.expectedCash),
              countedCash: toMoneyStr(countedCash),
              variance: toMoneyStr(variance),
              expectedUpi: toMoneyStr(summary.expectedUpi),
              notes,
              closedByUserId: req.dbUser!.id,
            })
            .returning();
          row = inserted;
        }

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: existing ? 'UPDATE_DAILY_CASH_CLOSING' : 'DAILY_CASH_CLOSING',
          entityType: 'cash_closing',
          entityId: row.id,
          oldValues: existing
            ? {
                closingDate: existing.closingDate,
                cashRefunds: toNum(existing.cashRefunds),
                upiRefunds: toNum(existing.upiRefunds),
                expectedCash: toNum(existing.expectedCash),
                countedCash: toNum(existing.countedCash),
                variance: toNum(existing.variance),
                expectedUpi: toNum(existing.expectedUpi),
                notes: existing.notes,
              }
            : undefined,
          newValues: {
            closingDate,
            cashRefunds: summary.cashRefunds,
            upiRefunds: summary.upiRefunds,
            expectedCash: summary.expectedCash,
            countedCash,
            variance,
            expectedUpi: summary.expectedUpi,
          },
          reason: notes,
        });

        return { saved: row, wasUpdate: Boolean(existing) };
      });

      res.status(wasUpdate ? 200 : 201).json({ closing: saved });
    } catch (error) {
      handleRouteError(res, 'Failed to save daily cash closing', error);
    }
  }
);

export default router;
