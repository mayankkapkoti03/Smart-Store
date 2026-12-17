import { Router } from 'express';
import { and, desc, eq, gte, inArray, lte, ne } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  creditTransactions,
  customers,
  expenses,
  products,
  purchases,
  reorderItems,
  saleItems,
  salePayments,
  saleRefunds,
  sales,
  suppliers,
} from '../../db/schema.ts';
import { requireAuth, type AuthRequest } from '../../middleware/auth.ts';
import {
  handleRouteError,
  istDateBounds,
  toIstDateStr,
  todayIsoDate,
  toNum,
} from '../helpers.ts';

const router = Router();

router.get('/', requireAuth, async (req: AuthRequest, res) => {
  try {
    const dbUser = req.dbUser!;
    const isAdmin = dbUser.role === 'admin';
    const perms = dbUser.permissions;

    const canViewInventory = isAdmin || perms.canManageInventory || perms.canBill;
    const canViewInventoryCost =
      isAdmin ||
      perms.canManageInventory ||
      perms.canViewPurchases ||
      perms.canManagePurchases ||
      perms.canViewReports;
    const canViewSales = isAdmin || perms.canViewSales || perms.canViewReports;
    const canViewCustomers = isAdmin || perms.canViewCustomers || perms.canManageCustomers || perms.canViewReports;
    const canViewPurchases = isAdmin || perms.canViewPurchases || perms.canManagePurchases || perms.canViewReports;
    const canViewExpenses = isAdmin || perms.canViewExpenses || perms.canManageExpenses || perms.canViewReports;
    const canViewProfit = isAdmin || perms.canViewReports;

    const today = todayIsoDate();
    const { start: todayStart, end: todayEnd } = istDateBounds(today);

    const thirtyDaysLaterDate = new Date();
    thirtyDaysLaterDate.setDate(thirtyDaysLaterDate.getDate() + 30);
    const thirtyDaysLaterStr = thirtyDaysLaterDate.toISOString().slice(0, 10);

    const [
      allProducts,
      allSuppliers,
      allCustomers,
      todaySalesRows,
      todayExpenseRows,
      todayRefundRows,
      todayCreditPayments,
      recentSalesRows,
      recentCreditRows,
      recentPurchaseRows,
      savedReorderRows,
    ] = await Promise.all([
      canViewInventory
        ? db.select().from(products).where(eq(products.isActive, true)).orderBy(products.name)
        : Promise.resolve([]),
      canViewInventory || canViewPurchases
        ? db.select().from(suppliers)
        : Promise.resolve([]),
      canViewCustomers || canViewSales
        ? db.select().from(customers).where(eq(customers.isActive, true))
        : Promise.resolve([]),
      canViewSales || canViewProfit
        ? db
            .select()
            .from(sales)
            .where(
              and(
                ne(sales.status, 'cancelled'),
                gte(sales.saleDate, todayStart),
                lte(sales.saleDate, todayEnd)
              )
            )
        : Promise.resolve([]),
      canViewExpenses || canViewProfit
        ? db.select().from(expenses).where(eq(expenses.expenseDate, today))
        : Promise.resolve([]),
      canViewSales || canViewProfit
        ? db
            .select()
            .from(saleRefunds)
            .where(and(gte(saleRefunds.refundDate, todayStart), lte(saleRefunds.refundDate, todayEnd)))
        : Promise.resolve([]),
      canViewCustomers || canViewProfit
        ? db
            .select()
            .from(creditTransactions)
            .where(
              and(
                gte(creditTransactions.transactionDate, todayStart),
                lte(creditTransactions.transactionDate, todayEnd)
              )
            )
        : Promise.resolve([]),
      canViewSales
        ? db.select().from(sales).orderBy(desc(sales.saleDate)).limit(6)
        : Promise.resolve([]),
      canViewCustomers
        ? db.select().from(creditTransactions).orderBy(desc(creditTransactions.transactionDate)).limit(6)
        : Promise.resolve([]),
      canViewPurchases
        ? db.select().from(purchases).orderBy(desc(purchases.purchaseDate)).limit(5)
        : Promise.resolve([]),
      canViewInventory ? db.select().from(reorderItems) : Promise.resolve([]),
    ]);

    const supplierMap = new Map(allSuppliers.map((s) => [s.id, s]));
    const customerMap = new Map(allCustomers.map((c) => [c.id, c]));
    const reorderMap = new Map(savedReorderRows.map((r) => [r.productId, r]));

    let totalUnitsInStock = 0;
    let totalInventoryCostValue = 0;
    let totalInventoryRetailValue = 0;
    const lowStockProducts: Array<Record<string, unknown>> = [];
    const outOfStockProducts: Array<Record<string, unknown>> = [];
    const expiringProducts: Array<Record<string, unknown>> = [];
    const reorderProducts: Array<Record<string, unknown>> = [];

    for (const p of allProducts) {
      const qty = toNum(p.stockQuantity);
      const minThreshold = toNum(p.minStockThreshold);
      const purchasePrice = toNum(p.purchasePrice);
      const sellingPrice = toNum(p.sellingPrice);
      const recReorder = toNum(p.recommendedReorderQty, 20);
      const supplier = p.supplierId ? supplierMap.get(p.supplierId) : undefined;

      totalUnitsInStock += Math.max(0, qty);
      if (canViewInventoryCost) {
        totalInventoryCostValue += Math.max(0, qty) * purchasePrice;
      }
      totalInventoryRetailValue += Math.max(0, qty) * sellingPrice;

      const productSummary = {
        id: p.id,
        name: p.name,
        category: p.category,
        unit: p.unit,
        stockQuantity: qty,
        minStockThreshold: minThreshold,
        recommendedReorderQty: recReorder,
        purchasePrice: canViewInventoryCost ? purchasePrice : 0,
        sellingPrice,
        supplierId: p.supplierId,
        supplierName: supplier?.name ?? 'Unassigned',
        supplierPhone: supplier?.phone ?? '',
        expiryDate: p.expiryDate,
        inReorderList: reorderMap.has(p.id),
      };

      if (qty <= 0) {
        outOfStockProducts.push(productSummary);
        reorderProducts.push({ ...productSummary, status: 'Out of Stock' });
      } else if (qty <= minThreshold) {
        lowStockProducts.push(productSummary);
        reorderProducts.push({ ...productSummary, status: 'Low Stock' });
      }

      if (p.expiryDate && p.expiryDate <= thirtyDaysLaterStr) {
        expiringProducts.push({
          ...productSummary,
          isExpired: p.expiryDate < today,
        });
      }
    }

    // Today's sales & split-payment-aware totals + refunds
    let todaySalesTotal = 0;
    let todayCashSales = 0;
    let todayUpiSales = 0;
    let todayCreditSales = 0;
    const todaySaleIds = todaySalesRows.map((s) => s.id);

    for (const s of todaySalesRows) {
      todaySalesTotal += toNum(s.totalAmount);
    }

    let todayGrossProfit = 0;
    if (todaySaleIds.length > 0) {
      const [todayItems, todaySalePaymentRows] = await Promise.all([
        db.select().from(saleItems).where(inArray(saleItems.saleId, todaySaleIds)),
        db.select().from(salePayments).where(inArray(salePayments.saleId, todaySaleIds)),
      ]);

      const paymentsBySale = new Map<number, typeof todaySalePaymentRows>();
      for (const sp of todaySalePaymentRows) {
        if (sp.isReversed) continue;
        const arr = paymentsBySale.get(sp.saleId) ?? [];
        arr.push(sp);
        paymentsBySale.set(sp.saleId, arr);
      }

      for (const s of todaySalesRows) {
        const spList = paymentsBySale.get(s.id);
        if (spList && spList.length > 0) {
          for (const sp of spList) {
            const amt = toNum(sp.amount);
            if (sp.paymentMethod === 'cash') todayCashSales += amt;
            else if (sp.paymentMethod === 'upi') todayUpiSales += amt;
            else if (sp.paymentMethod === 'credit') todayCreditSales += amt;
          }
        } else {
          const amt = toNum(s.totalAmount);
          if (s.paymentMethod === 'cash') todayCashSales += amt;
          else if (s.paymentMethod === 'upi') todayUpiSales += amt;
          else if (s.paymentMethod === 'credit') todayCreditSales += amt;
        }
      }

      if (canViewProfit) {
        const discountSum = todaySalesRows.reduce((acc, s) => acc + toNum(s.discountAmount), 0);
        for (const item of todayItems) {
          const itemRevenue = toNum(item.lineTotal);
          const itemCost = toNum(item.purchasePriceAtSale) * toNum(item.quantity);
          todayGrossProfit += itemRevenue - itemCost;
        }
        todayGrossProfit -= discountSum;
      }
    }

    let todayCashRefunds = 0;
    let todayUpiRefunds = 0;
    for (const r of todayRefundRows) {
      const amt = toNum(r.amount);
      if (r.paymentMethod === 'upi') todayUpiRefunds += amt;
      else todayCashRefunds += amt;
    }
    const todayRefundsTotal = todayCashRefunds + todayUpiRefunds;

    const todayExpensesTotal = canViewExpenses || canViewProfit
      ? todayExpenseRows.reduce((acc, e) => acc + toNum(e.amount), 0)
      : 0;
    const todayProfitEstimate = canViewProfit
      ? todayGrossProfit - todayRefundsTotal - todayExpensesTotal
      : 0;

    let todayUdhaarCollected = 0;
    if (canViewCustomers || canViewProfit) {
      for (const tx of todayCreditPayments) {
        if (tx.transactionType === 'payment_partial' || tx.transactionType === 'payment_full') {
          todayUdhaarCollected += toNum(tx.amount);
        }
      }
    }
    const paymentsReceivedToday =
      canViewSales || canViewProfit
        ? todayCashSales + todayUpiSales + todayUdhaarCollected - todayRefundsTotal
        : 0;

    let totalCustomerUdhaar = 0;
    const pendingCustomerPayments = canViewCustomers
      ? allCustomers
          .filter((c) => toNum(c.outstandingBalance) > 0)
          .map((c) => ({
            id: c.id,
            fullName: c.fullName,
            mobile: c.mobile,
            outstandingBalance: toNum(c.outstandingBalance),
            lastPaymentDate: c.lastPaymentDate,
          }))
          .sort((a, b) => b.outstandingBalance - a.outstandingBalance)
      : [];

    for (const c of pendingCustomerPayments) {
      totalCustomerUdhaar += c.outstandingBalance;
    }

    const weeklyMap = new Map<
      string,
      { date: string; label: string; cashUpi: number; credit: number; total: number }
    >();
    const monthlyMap = new Map<
      string,
      { month: string; label: string; sales: number; expenses: number }
    >();

    if (canViewSales || canViewProfit || canViewExpenses) {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);
      const sevenDaysAgoStr = toIstDateStr(sevenDaysAgo);

      const sixMonthsAgo = new Date();
      sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
      sixMonthsAgo.setDate(1);
      const sixMonthsStart = new Date(`${sixMonthsAgo.toISOString().slice(0, 10)}T00:00:00+05:30`);

      const [chartSalesRows, chartSalePayments, chartExpensesRows] = await Promise.all([
        canViewSales || canViewProfit
          ? db
              .select()
              .from(sales)
              .where(and(ne(sales.status, 'cancelled'), gte(sales.saleDate, sixMonthsStart)))
          : Promise.resolve([]),
        canViewSales || canViewProfit
          ? db.select().from(salePayments).where(eq(salePayments.isReversed, false))
          : Promise.resolve([]),
        canViewExpenses || canViewProfit ? db.select().from(expenses) : Promise.resolve([]),
      ]);

      const chartPaymentsBySale = new Map<number, typeof chartSalePayments>();
      for (const sp of chartSalePayments) {
        const arr = chartPaymentsBySale.get(sp.saleId) ?? [];
        arr.push(sp);
        chartPaymentsBySale.set(sp.saleId, arr);
      }

      for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const istStr = toIstDateStr(d);
        const label = d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric' });
        weeklyMap.set(istStr, { date: istStr, label, cashUpi: 0, credit: 0, total: 0 });
      }

      for (let i = 5; i >= 0; i--) {
        const d = new Date();
        d.setDate(1);
        d.setMonth(d.getMonth() - i);
        const ym = d.toISOString().slice(0, 7);
        const label = d.toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });
        monthlyMap.set(ym, { month: ym, label, sales: 0, expenses: 0 });
      }

      for (const s of chartSalesRows) {
        const dateStr = toIstDateStr(s.saleDate);
        const ym = dateStr.slice(0, 7);
        const amt = toNum(s.totalAmount);

        if (dateStr >= sevenDaysAgoStr && weeklyMap.has(dateStr)) {
          const entry = weeklyMap.get(dateStr)!;
          entry.total += amt;
          const spList = chartPaymentsBySale.get(s.id);
          if (spList && spList.length > 0) {
            for (const sp of spList) {
              const pAmt = toNum(sp.amount);
              if (sp.paymentMethod === 'credit') entry.credit += pAmt;
              else entry.cashUpi += pAmt;
            }
          } else {
            if (s.paymentMethod === 'credit') entry.credit += amt;
            else entry.cashUpi += amt;
          }
        }

        if (monthlyMap.has(ym)) {
          monthlyMap.get(ym)!.sales += amt;
        }
      }

      for (const exp of chartExpensesRows) {
        const ym = exp.expenseDate.slice(0, 7);
        if (monthlyMap.has(ym)) {
          monthlyMap.get(ym)!.expenses += toNum(exp.amount);
        }
      }
    }

    const recentTransactions = [
      ...(canViewSales
        ? recentSalesRows.map((s) => ({
            id: `sale-${s.id}`,
            type:
              s.paymentMethod === 'credit'
                ? 'Credit Sale'
                : s.paymentMethod === 'split'
                  ? 'Split Sale'
                  : `Sale (${s.paymentMethod.toUpperCase()})`,
            title: `${s.invoiceNumber}${s.customerId && canViewCustomers ? ` · ${customerMap.get(s.customerId)?.fullName ?? 'Customer'}` : ' · Customer'}`,
            amount: toNum(s.totalAmount),
            status: s.status,
            date: s.saleDate.toISOString(),
            direction: 'in' as const,
          }))
        : []),
      ...(canViewCustomers
        ? recentCreditRows
            .filter((tx) => tx.transactionType === 'payment_partial' || tx.transactionType === 'payment_full')
            .map((tx) => ({
              id: `pay-${tx.id}`,
              type: 'Udhaar Payment',
              title: customerMap.get(tx.customerId)?.fullName ?? 'Customer Payment',
              amount: toNum(tx.amount),
              status: tx.paymentMode.toUpperCase(),
              date: tx.transactionDate.toISOString(),
              direction: 'in' as const,
            }))
        : []),
      ...(canViewPurchases
        ? recentPurchaseRows.map((p) => ({
            id: `pur-${p.id}`,
            type: 'Stock Purchase',
            title: `${p.purchaseNumber} · ${supplierMap.get(p.supplierId)?.name ?? 'Supplier'}`,
            amount: toNum(p.totalAmount),
            status: p.paymentStatus,
            date: p.purchaseDate.toISOString(),
            direction: 'out' as const,
          }))
        : []),
    ]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 10);

    res.json({
      kpis: {
        totalActiveProducts: allProducts.length,
        totalUnitsInStock: Number(totalUnitsInStock.toFixed(2)),
        totalInventoryValue: canViewInventoryCost ? Number(totalInventoryCostValue.toFixed(2)) : 0,
        totalInventoryRetailValue: canViewInventory
          ? Number(totalInventoryRetailValue.toFixed(2))
          : 0,
        lowStockCount: lowStockProducts.length,
        outOfStockCount: outOfStockProducts.length,
        expiringCount: expiringProducts.length,
        todaySalesTotal: canViewSales || canViewProfit ? Number(todaySalesTotal.toFixed(2)) : 0,
        todaySalesCount: canViewSales || canViewProfit ? todaySalesRows.length : 0,
        todayCashSales: canViewSales || canViewProfit ? Number(todayCashSales.toFixed(2)) : 0,
        todayUpiSales: canViewSales || canViewProfit ? Number(todayUpiSales.toFixed(2)) : 0,
        todayCreditSales: canViewSales || canViewProfit ? Number(todayCreditSales.toFixed(2)) : 0,
        todayRefundsTotal: canViewSales || canViewProfit ? Number(todayRefundsTotal.toFixed(2)) : 0,
        todayExpensesTotal: Number(todayExpensesTotal.toFixed(2)),
        todayProfitEstimate: Number(todayProfitEstimate.toFixed(2)),
        totalCustomerUdhaar: Number(totalCustomerUdhaar.toFixed(2)),
        paymentsReceivedToday: Number(paymentsReceivedToday.toFixed(2)),
        pendingCustomersCount: pendingCustomerPayments.length,
      },
      lowStockProducts: lowStockProducts.slice(0, 10),
      outOfStockProducts: outOfStockProducts.slice(0, 10),
      expiringProducts: expiringProducts.slice(0, 10),
      reorderProducts: perms.canManageInventory || isAdmin ? reorderProducts : [],
      pendingCustomerPayments: pendingCustomerPayments.slice(0, 8),
      recentTransactions,
      weeklySalesChart: Array.from(weeklyMap.values()),
      monthlySalesChart: Array.from(monthlyMap.values()),
    });
  } catch (error) {
    handleRouteError(res, 'Dashboard load failed', error);
  }
});

export default router;
