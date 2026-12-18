import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  products,
  reorderItems,
  stockMovements,
  suppliers,
  users,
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
  getProductExpiryFlags,
  handleRouteError,
  logAudit,
  normalizeBarcode,
  parseStrictNumber,
  todayIsoDate,
  toMoneyStr,
  toNum,
  toQtyStr,
  validateIsoDate,
} from '../helpers.ts';

const router = Router();

function parseOptionalSupplierId(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'boolean' || typeof raw === 'object') {
    throw new HttpError(400, 'Invalid supplier ID');
  }
  if (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) {
    throw new HttpError(400, 'Invalid supplier ID');
  }
  const sid = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(sid) || sid <= 0) {
    throw new HttpError(400, 'Invalid supplier ID');
  }
  return sid;
}

async function assertActiveSupplier(
  executor: Pick<typeof db, 'select'>,
  supplierId: number
): Promise<void> {
  const supRows = await executor
    .select({ id: suppliers.id, name: suppliers.name, isActive: suppliers.isActive })
    .from(suppliers)
    .where(eq(suppliers.id, supplierId))
    .limit(1);
  if (supRows.length === 0) {
    throw new HttpError(404, `Selected supplier #${supplierId} not found`);
  }
  if (!supRows[0].isActive) {
    throw new HttpError(400, `Selected supplier "${supRows[0].name}" is inactive`);
  }
}

function canViewPurchaseCost(user: AuthRequest['dbUser']): boolean {
  if (!user) return false;
  return (
    user.role === 'admin' ||
    user.permissions.canManageInventory ||
    user.permissions.canViewPurchases ||
    user.permissions.canManagePurchases ||
    user.permissions.canViewReports
  );
}

router.get(
  '/products',
  requireAuth,
  requireAnyPermission('canManageInventory', 'canBill'),
  async (req: AuthRequest, res) => {
  try {
    const showPurchaseCost = canViewPurchaseCost(req.dbUser);
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const stockStatus = typeof req.query.stockStatus === 'string' ? req.query.stockStatus : 'all';
    const sortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy : 'name';
    const includeInactive = req.query.includeInactive === 'true';

    const rawPage = req.query.page !== undefined ? Number(req.query.page) : null;
    const rawPageSize = req.query.pageSize !== undefined ? Number(req.query.pageSize) : null;

    const [allProducts, allSuppliers] = await Promise.all([
      db.select().from(products),
      db.select().from(suppliers),
    ]);

    const supplierMap = new Map(allSuppliers.map((s) => [s.id, s]));
    const today = todayIsoDate();

    let list = allProducts.map((p) => {
      const qty = toNum(p.stockQuantity);
      const min = toNum(p.minStockThreshold);
      const supplier = p.supplierId ? supplierMap.get(p.supplierId) : undefined;
      const { isExpired, isExpiringSoon } = getProductExpiryFlags(p.expiryDate, today, 30);
      return {
        ...p,
        purchasePrice: showPurchaseCost ? toNum(p.purchasePrice) : 0,
        sellingPrice: toNum(p.sellingPrice),
        stockQuantity: qty,
        minStockThreshold: min,
        recommendedReorderQty: toNum(p.recommendedReorderQty, 20),
        supplierName: supplier?.name ?? '',
        supplierPhone: supplier?.phone ?? '',
        stockStatus: qty <= 0 ? 'out' : qty <= min ? 'low' : 'in_stock',
        isExpiringSoon,
        isExpired,
      };
    });

    if (!includeInactive) {
      list = list.filter((p) => p.isActive);
    }
    if (q) {
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.skuBarcode.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q)
      );
    }
    if (category && category !== 'all') {
      list = list.filter((p) => p.category === category);
    }
    if (stockStatus === 'out') list = list.filter((p) => p.stockStatus === 'out');
    else if (stockStatus === 'low') list = list.filter((p) => p.stockStatus === 'low');
    else if (stockStatus === 'in_stock') list = list.filter((p) => p.stockStatus === 'in_stock');
    else if (stockStatus === 'expiring') list = list.filter((p) => p.isExpiringSoon);

    list.sort((a, b) => {
      switch (sortBy) {
        case 'stock_asc':
          return a.stockQuantity - b.stockQuantity;
        case 'stock_desc':
          return b.stockQuantity - a.stockQuantity;
        case 'price_asc':
          return a.sellingPrice - b.sellingPrice;
        case 'price_desc':
          return b.sellingPrice - a.sellingPrice;
        case 'updated':
          return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
        default:
          return a.name.localeCompare(b.name);
      }
    });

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

    const categories = Array.from(new Set(allProducts.map((p) => p.category))).sort();
    res.json({
      products: paged,
      categories,
      pagination: { page, pageSize, total, totalPages },
    });
  } catch (error) {
    handleRouteError(res, 'Failed to list products', error);
  }
});

router.get(
  '/products/:id',
  requireAuth,
  requireAnyPermission('canManageInventory', 'canBill'),
  async (req: AuthRequest, res) => {
  try {
    const showPurchaseCost = canViewPurchaseCost(req.dbUser);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid product ID');

    const [rows, movements] = await Promise.all([
      db.select().from(products).where(eq(products.id, id)).limit(1),
      db
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.productId, id))
        .orderBy(desc(stockMovements.createdAt))
        .limit(30),
    ]);

    if (rows.length === 0) throw new HttpError(404, 'Product not found');

    const p = rows[0];
    let supplierName = '';
    if (p.supplierId) {
      const sup = await db.select().from(suppliers).where(eq(suppliers.id, p.supplierId)).limit(1);
      supplierName = sup[0]?.name ?? '';
    }

    res.json({
      product: {
        ...p,
        purchasePrice: showPurchaseCost ? toNum(p.purchasePrice) : 0,
        sellingPrice: toNum(p.sellingPrice),
        stockQuantity: toNum(p.stockQuantity),
        minStockThreshold: toNum(p.minStockThreshold),
        recommendedReorderQty: toNum(p.recommendedReorderQty, 20),
        supplierName,
      },
      movements: showPurchaseCost
        ? movements.map((m) => ({
            ...m,
            quantityChange: toNum(m.quantityChange),
            previousStock: toNum(m.previousStock),
            newStock: toNum(m.newStock),
          }))
        : [],
    });
  } catch (error) {
    handleRouteError(res, 'Failed to fetch product details', error);
  }
});

router.post(
  '/products',
  requireAuth,
  requirePermission('canManageInventory'),
  async (req: AuthRequest, res) => {
    let attemptedSku = '';
    try {
      const b = req.body ?? {};
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (!name) throw new HttpError(400, 'Product name is required');

      const purchasePrice = parseStrictNumber(b.purchasePrice, 'Purchase price', {
        required: true,
        min: 0,
      });
      const allowZeroSellingPrice = Boolean(b.allowZeroSellingPrice && req.dbUser!.role === 'admin');
      const sellingPrice = parseStrictNumber(b.sellingPrice, 'Selling price', {
        required: true,
        min: 0,
        gtZero: !allowZeroSellingPrice,
      });
      const stockQuantity = parseStrictNumber(b.stockQuantity, 'Opening stock quantity', {
        defaultValue: 0,
        min: 0,
      });
      const minStockThreshold = parseStrictNumber(b.minStockThreshold, 'Minimum stock threshold', {
        defaultValue: 5,
        min: 0,
      });
      const recommendedReorderQty = parseStrictNumber(
        b.recommendedReorderQty,
        'Recommended reorder quantity',
        {
          defaultValue: 20,
          gtZero: true,
        }
      );

      const skuBarcode = normalizeBarcode(b.skuBarcode);
      attemptedSku = skuBarcode;
      const supplierId = parseOptionalSupplierId(b.supplierId);
      const expiryDate = validateIsoDate(b.expiryDate, 'Expiry date');

      const created = await db.transaction(async (tx) => {
        if (supplierId !== null) {
          await assertActiveSupplier(tx, supplierId);
        }

        if (skuBarcode) {
          const activeExisting = await tx
            .select({ id: products.id, name: products.name, skuBarcode: products.skuBarcode })
            .from(products)
            .where(eq(products.isActive, true));
          const dup = activeExisting.find(
            (p) => p.skuBarcode.trim().toLowerCase() === skuBarcode.toLowerCase()
          );
          if (dup) {
            throw new HttpError(
              400,
              `Barcode / SKU "${skuBarcode}" is already assigned to "${dup.name}".`
            );
          }
        }

        const [inserted] = await tx
          .insert(products)
          .values({
            name,
            imageUrl: typeof b.imageUrl === 'string' ? b.imageUrl.trim() : '',
            category:
              typeof b.category === 'string' && b.category.trim() ? b.category.trim() : 'General',
            skuBarcode,
            purchasePrice: toMoneyStr(purchasePrice),
            sellingPrice: toMoneyStr(sellingPrice),
            stockQuantity: toQtyStr(stockQuantity),
            unit: typeof b.unit === 'string' && b.unit.trim() ? b.unit.trim() : 'piece',
            minStockThreshold: toQtyStr(minStockThreshold),
            recommendedReorderQty: toQtyStr(recommendedReorderQty),
            supplierId,
            expiryDate,
            isActive: true,
          })
          .returning();

        if (stockQuantity > 0) {
          await tx.insert(stockMovements).values({
            productId: inserted.id,
            movementType: 'initial',
            quantityChange: toQtyStr(stockQuantity),
            previousStock: '0.000',
            newStock: toQtyStr(stockQuantity),
            referenceType: 'manual',
            notes: 'Initial opening stock',
            createdByUserId: req.dbUser!.id,
          });
        }

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'CREATE_PRODUCT',
          entityType: 'product',
          entityId: inserted.id,
          newValues: { name: inserted.name, skuBarcode, purchasePrice, sellingPrice, stockQuantity },
        });

        return inserted;
      });

      res.status(201).json({ product: created });
    } catch (error) {
      const pgErr = getPgErrorInfo(error);
      if (
        pgErr.code === '23505' &&
        (pgErr.constraint === 'products_active_sku_barcode_unique_idx' ||
          pgErr.message?.includes('products_active_sku_barcode_unique_idx') ||
          pgErr.detail?.toLowerCase().includes('sku_barcode'))
      ) {
        handleRouteError(
          res,
          'Failed to create product',
          new HttpError(
            409,
            `Barcode / SKU "${attemptedSku}" is already assigned to another active product.`
          )
        );
        return;
      }
      if (pgErr.code === '23503') {
        handleRouteError(
          res,
          'Failed to create product',
          new HttpError(400, 'Selected supplier does not exist')
        );
        return;
      }
      if (pgErr.code === '22P02') {
        handleRouteError(
          res,
          'Failed to create product',
          new HttpError(400, 'Invalid numeric or reference input format')
        );
        return;
      }
      handleRouteError(res, 'Failed to create product', error);
    }
  }
);

router.put(
  '/products/:id',
  requireAuth,
  requirePermission('canManageInventory'),
  async (req: AuthRequest, res) => {
    let attemptedSku = '';
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid product ID');
      const b = req.body ?? {};
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (!name) throw new HttpError(400, 'Product name is required');

      const purchasePrice = parseStrictNumber(b.purchasePrice, 'Purchase price', {
        required: true,
        min: 0,
      });
      const allowZeroSellingPrice = Boolean(b.allowZeroSellingPrice && req.dbUser!.role === 'admin');
      const sellingPrice = parseStrictNumber(b.sellingPrice, 'Selling price', {
        required: true,
        min: 0,
        gtZero: !allowZeroSellingPrice,
      });
      const minStockThreshold = parseStrictNumber(b.minStockThreshold, 'Minimum stock threshold', {
        defaultValue: 5,
        min: 0,
      });
      const recommendedReorderQty = parseStrictNumber(
        b.recommendedReorderQty,
        'Recommended reorder quantity',
        {
          defaultValue: 20,
          gtZero: true,
        }
      );

      if (b.isActive !== undefined && typeof b.isActive !== 'boolean') {
        throw new HttpError(400, 'isActive must be a boolean');
      }

      const hasSupplierField = b.supplierId !== undefined;
      const parsedSupplierId = hasSupplierField ? parseOptionalSupplierId(b.supplierId) : null;
      const nextExpiryDate =
        b.expiryDate !== undefined ? validateIsoDate(b.expiryDate, 'Expiry date') : undefined;

      const updated = await db.transaction(async (tx) => {
        const existing = await tx
          .select()
          .from(products)
          .where(eq(products.id, id))
          .for('update')
          .limit(1);
        if (existing.length === 0) throw new HttpError(404, 'Product not found');

        if (hasSupplierField && parsedSupplierId !== null) {
          await assertActiveSupplier(tx, parsedSupplierId);
        }

        const nextIsActive = typeof b.isActive === 'boolean' ? b.isActive : existing[0].isActive;
        const nextSku =
          b.skuBarcode !== undefined ? normalizeBarcode(b.skuBarcode) : existing[0].skuBarcode;
        attemptedSku = nextSku;

        if (nextIsActive && nextSku) {
          const activeExisting = await tx
            .select({ id: products.id, name: products.name, skuBarcode: products.skuBarcode })
            .from(products)
            .where(eq(products.isActive, true));
          const dup = activeExisting.find(
            (p) => p.id !== id && p.skuBarcode.trim().toLowerCase() === nextSku.toLowerCase()
          );
          if (dup) {
            throw new HttpError(
              400,
              `Barcode / SKU "${nextSku}" is already assigned to "${dup.name}".`
            );
          }
        }

        const [row] = await tx
          .update(products)
          .set({
            name,
            imageUrl: typeof b.imageUrl === 'string' ? b.imageUrl.trim() : existing[0].imageUrl,
            category:
              typeof b.category === 'string' && b.category.trim()
                ? b.category.trim()
                : existing[0].category,
            skuBarcode: nextSku,
            purchasePrice: toMoneyStr(purchasePrice),
            sellingPrice: toMoneyStr(sellingPrice),
            unit: typeof b.unit === 'string' && b.unit.trim() ? b.unit.trim() : existing[0].unit,
            minStockThreshold: toQtyStr(minStockThreshold),
            recommendedReorderQty: toQtyStr(recommendedReorderQty),
            supplierId: hasSupplierField ? parsedSupplierId : existing[0].supplierId,
            expiryDate: nextExpiryDate !== undefined ? nextExpiryDate : existing[0].expiryDate,
            isActive: nextIsActive,
            updatedAt: new Date(),
          })
          .where(eq(products.id, id))
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'UPDATE_PRODUCT',
          entityType: 'product',
          entityId: id,
          oldValues: {
            name: existing[0].name,
            skuBarcode: existing[0].skuBarcode,
            purchasePrice: toNum(existing[0].purchasePrice),
            sellingPrice: toNum(existing[0].sellingPrice),
          },
          newValues: {
            name: row.name,
            skuBarcode: row.skuBarcode,
            purchasePrice,
            sellingPrice,
          },
        });

        return row;
      });

      res.json({ product: updated });
    } catch (error) {
      const pgErr = getPgErrorInfo(error);
      if (
        pgErr.code === '23505' &&
        (pgErr.constraint === 'products_active_sku_barcode_unique_idx' ||
          pgErr.message?.includes('products_active_sku_barcode_unique_idx') ||
          pgErr.detail?.toLowerCase().includes('sku_barcode'))
      ) {
        handleRouteError(
          res,
          'Failed to update product',
          new HttpError(
            409,
            `Barcode / SKU "${attemptedSku}" is already assigned to another active product.`
          )
        );
        return;
      }
      if (pgErr.code === '23503') {
        handleRouteError(
          res,
          'Failed to update product',
          new HttpError(400, 'Selected supplier does not exist')
        );
        return;
      }
      if (pgErr.code === '22P02') {
        handleRouteError(
          res,
          'Failed to update product',
          new HttpError(400, 'Invalid numeric or reference input format')
        );
        return;
      }
      handleRouteError(res, 'Failed to update product', error);
    }
  }
);

router.delete('/products/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid product ID');

    const updated = await db.transaction(async (tx) => {
      const existing = await tx
        .select()
        .from(products)
        .where(eq(products.id, id))
        .for('update')
        .limit(1);
      if (existing.length === 0) throw new HttpError(404, 'Product not found');

      const [row] = await tx
        .update(products)
        .set({ isActive: false, updatedAt: new Date() })
        .where(eq(products.id, id))
        .returning();

      await logAudit(tx, {
        userId: req.dbUser!.id,
        userEmail: req.dbUser!.email,
        action: 'DEACTIVATE_PRODUCT',
        entityType: 'product',
        entityId: id,
        oldValues: { isActive: existing[0].isActive },
        newValues: { isActive: false },
        details: { name: existing[0].name },
      });

      return row;
    });

    res.json({ product: updated, message: 'Product deactivated (historical records preserved).' });
  } catch (error) {
    handleRouteError(res, 'Failed to deactivate product', error);
  }
});

router.post(
  '/products/:id/adjust-stock',
  requireAuth,
  requirePermission('canManageInventory'),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid product ID');

      const { type, quantity, notes, allowNegative } = req.body ?? {};
      const qty = parseStrictNumber(quantity, 'Adjustment quantity', {
        required: true,
        gtZero: true,
      });
      if (type !== 'in' && type !== 'out') {
        throw new HttpError(400, 'Adjustment type must be "in" or "out"');
      }

      const reason = typeof notes === 'string' && notes.trim() ? notes.trim() : '';

      const result = await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(products)
          .where(eq(products.id, id))
          .for('update')
          .limit(1);
        if (rows.length === 0) throw new HttpError(404, 'Product not found');

        const product = rows[0];
        const prevStock = toNum(product.stockQuantity);
        const delta = type === 'in' ? qty : -qty;
        const nextStock = prevStock + delta;

        if (nextStock < 0) {
          if (!(allowNegative && req.dbUser!.role === 'admin')) {
            throw new HttpError(
              400,
              `Insufficient stock for ${product.name}. Available: ${prevStock} ${product.unit}`
            );
          }
          if (!reason) {
            throw new HttpError(
              400,
              'A reason note is required when an admin authorizes negative stock.'
            );
          }
        }

        const [updated] = await tx
          .update(products)
          .set({
            stockQuantity: toQtyStr(nextStock),
            updatedAt: new Date(),
          })
          .where(eq(products.id, id))
          .returning();

        const [movement] = await tx
          .insert(stockMovements)
          .values({
            productId: id,
            movementType: type === 'in' ? 'adjustment_in' : 'adjustment_out',
            quantityChange: toQtyStr(delta),
            previousStock: toQtyStr(prevStock),
            newStock: toQtyStr(nextStock),
            referenceType: 'manual',
            notes: reason || 'Manual stock adjustment',
            createdByUserId: req.dbUser!.id,
          })
          .returning();

        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'ADJUST_STOCK',
          entityType: 'product',
          entityId: id,
          oldValues: { stockQuantity: prevStock },
          newValues: { stockQuantity: nextStock },
          reason: reason || 'Manual stock adjustment',
          details: { productName: product.name, type, quantity: qty },
        });

        return { product: updated, movement };
      });

      res.json(result);
    } catch (error) {
      handleRouteError(res, 'Failed to adjust stock', error);
    }
  }
);

router.get(
  '/inventory/movements',
  requireAuth,
  requirePermission('canManageInventory'),
  async (req: AuthRequest, res) => {
  try {
    const productIdFilter = req.query.productId ? Number(req.query.productId) : null;
    const movementTypeFilter =
      typeof req.query.movementType === 'string' ? req.query.movementType : 'all';

    const [movements, allProducts, allUsers] = await Promise.all([
      db.select().from(stockMovements).orderBy(desc(stockMovements.createdAt)).limit(200),
      db.select().from(products),
      db.select().from(users),
    ]);

    const productMap = new Map(allProducts.map((p) => [p.id, p]));
    const userMap = new Map(allUsers.map((u) => [u.id, u]));

    let rows = movements.map((m) => {
      const p = productMap.get(m.productId);
      const u = m.createdByUserId ? userMap.get(m.createdByUserId) : undefined;
      return {
        ...m,
        productName: p?.name ?? `Product #${m.productId}`,
        unit: p?.unit ?? '',
        userEmail: u?.email ?? 'System',
        quantityChange: toNum(m.quantityChange),
        previousStock: toNum(m.previousStock),
        newStock: toNum(m.newStock),
      };
    });

    if (productIdFilter) {
      rows = rows.filter((r) => r.productId === productIdFilter);
    }
    if (movementTypeFilter !== 'all') {
      rows = rows.filter((r) => r.movementType === movementTypeFilter);
    }

    res.json({ movements: rows });
  } catch (error) {
    handleRouteError(res, 'Failed to load stock movements', error);
  }
});

router.get(
  '/reorder',
  requireAuth,
  requirePermission('canManageInventory'),
  async (_req: AuthRequest, res) => {
  try {
    const [allProducts, allSuppliers, savedReorder] = await Promise.all([
      db.select().from(products).where(eq(products.isActive, true)).orderBy(products.name),
      db.select().from(suppliers),
      db.select().from(reorderItems),
    ]);

    const supplierMap = new Map(allSuppliers.map((s) => [s.id, s]));
    const savedMap = new Map(savedReorder.map((r) => [r.productId, r]));

    const needingReorder = allProducts
      .filter((p) => toNum(p.stockQuantity) <= toNum(p.minStockThreshold))
      .map((p) => {
        const qty = toNum(p.stockQuantity);
        const min = toNum(p.minStockThreshold);
        const supplier = p.supplierId ? supplierMap.get(p.supplierId) : undefined;
        const saved = savedMap.get(p.id);
        return {
          productId: p.id,
          name: p.name,
          category: p.category,
          unit: p.unit,
          availableStock: qty,
          minStockThreshold: min,
          recommendedOrderQty: toNum(p.recommendedReorderQty, 20),
          purchasePrice: toNum(p.purchasePrice),
          supplierId: p.supplierId,
          supplierName: supplier?.name ?? 'Unassigned Supplier',
          supplierPhone: supplier?.phone ?? '',
          status: qty <= 0 ? 'Out of Stock' : 'Low Stock',
          inReorderList: Boolean(saved),
          orderQty: saved ? toNum(saved.orderQty) : toNum(p.recommendedReorderQty, 20),
          reorderStatus: saved?.status ?? null,
        };
      });

    const productMap = new Map(allProducts.map((p) => [p.id, p]));
    const draftList = savedReorder.map((r) => {
      const p = productMap.get(r.productId);
      const supplier = (r.supplierId ?? p?.supplierId)
        ? supplierMap.get((r.supplierId ?? p?.supplierId)!)
        : undefined;
      return {
        id: r.id,
        productId: r.productId,
        productName: p?.name ?? `Product #${r.productId}`,
        unit: p?.unit ?? 'piece',
        purchasePrice: toNum(p?.purchasePrice),
        availableStock: toNum(p?.stockQuantity),
        suggestedQty: toNum(r.suggestedQty),
        orderQty: toNum(r.orderQty),
        supplierId: r.supplierId ?? p?.supplierId ?? null,
        supplierName: supplier?.name ?? 'Unassigned Supplier',
        supplierPhone: supplier?.phone ?? '',
        status: r.status,
      };
    });

    res.json({ needingReorder, draftList });
  } catch (error) {
    handleRouteError(res, 'Failed to fetch reorder list', error);
  }
});

router.post(
  '/reorder',
  requireAuth,
  requirePermission('canManageInventory'),
  async (req: AuthRequest, res) => {
    try {
      const { productId, orderQty, supplierId } = req.body ?? {};
      const pid = parseStrictNumber(productId, 'Product ID', { required: true, gtZero: true });
      if (!Number.isInteger(pid)) {
        throw new HttpError(400, 'Invalid productId');
      }
      const qty = parseStrictNumber(orderQty, 'Order quantity', { required: true, gtZero: true });
      const explicitSupplierId = parseOptionalSupplierId(supplierId);

      const pRows = await db.select().from(products).where(eq(products.id, pid)).limit(1);
      if (pRows.length === 0) throw new HttpError(404, 'Product not found');
      const product = pRows[0];

      if (explicitSupplierId !== null) {
        await assertActiveSupplier(db, explicitSupplierId);
      }
      const resolvedSupplierId = explicitSupplierId ?? product.supplierId;

      const [saved] = await db
        .insert(reorderItems)
        .values({
          productId: pid,
          supplierId: resolvedSupplierId ?? null,
          suggestedQty: product.recommendedReorderQty,
          orderQty: toQtyStr(qty),
          status: 'pending',
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: reorderItems.productId,
          set: {
            supplierId: resolvedSupplierId ?? null,
            orderQty: toQtyStr(qty),
            status: 'pending',
            updatedAt: new Date(),
          },
        })
        .returning();

      res.json({ item: saved });
    } catch (error) {
      handleRouteError(res, 'Failed to add product to reorder list', error);
    }
  }
);

router.delete(
  '/reorder/:productId',
  requireAuth,
  requirePermission('canManageInventory'),
  async (req: AuthRequest, res) => {
    try {
      const pid = Number(req.params.productId);
      if (!Number.isInteger(pid)) throw new HttpError(400, 'Invalid productId');
      await db.delete(reorderItems).where(eq(reorderItems.productId, pid));
      res.json({ removed: true });
    } catch (error) {
      handleRouteError(res, 'Failed to remove reorder item', error);
    }
  }
);

router.post(
  '/reorder/mark-shared',
  requireAuth,
  requirePermission('canManageInventory'),
  async (req: AuthRequest, res) => {
    try {
      const { productIds } = req.body ?? {};
      if (!Array.isArray(productIds) || productIds.length === 0) {
        throw new HttpError(400, 'Select at least one product to mark as shared');
      }

      await db.transaction(async (tx) => {
        for (const id of productIds) {
          await tx
            .update(reorderItems)
            .set({ status: 'shared', updatedAt: new Date() })
            .where(eq(reorderItems.productId, Number(id)));
        }
        await logAudit(tx, {
          userId: req.dbUser!.id,
          userEmail: req.dbUser!.email,
          action: 'SHARE_SUPPLIER_PO',
          entityType: 'reorder',
          details: { productIds },
        });
      });

      res.json({ ok: true });
    } catch (error) {
      handleRouteError(res, 'Failed to update reorder status', error);
    }
  }
);

export default router;
