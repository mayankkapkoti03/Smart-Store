import { Router } from 'express';
import { and, asc, count, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { LAST_ACTIVE_ADMIN_LOCK_KEY } from '../../db/advisoryLocks.ts';
import {
  auditLogs,
  backupLogs,
  creditTransactions,
  customers,
  expenses,
  products,
  saleItems,
  salePayments,
  sales,
  shopSettings,
  stockMovements,
  suppliers,
  users,
} from '../../db/schema.ts';
import {
  bootstrapInitialAdmin,
  requireAdmin,
  requireAuth,
  verifyBearerToken,
  type AuthRequest,
} from '../../middleware/auth.ts';
import {
  ADMIN_PERMISSIONS,
  DEFAULT_STAFF_PERMISSIONS,
  HttpError,
  addDaysToIsoDate,
  getOrCreateShopSettings,
  handleRouteError,
  logAudit,
  parseUserPermissions,
  sanitizePermissionsInput,
  todayIsoDate,
} from '../helpers.ts';
import {
  buildBackupPayload,
  createDatabaseBackup,
  deleteBackupById,
  getScheduledBackupAlert,
  listBackupsWithCloudStatus,
  readBackupBytesByFileName,
  restoreDatabaseFromBackupById,
  sanitizeBackupErrorMessage,
  verifyBackupFileById,
} from '../services/backupService.ts';
import { verifyDatabaseSchema } from '../services/schemaHealthService.ts';

const router = Router();

// One-time admin bootstrap (only succeeds when users table is completely empty; advisory locked)
router.post('/bootstrap-admin', async (req: AuthRequest, res) => {
  try {
    const identity = await verifyBearerToken(req);
    const b = req.body ?? {};
    const adminUser = await bootstrapInitialAdmin({
      identity,
      shopName: typeof b.shopName === 'string' ? b.shopName : undefined,
      ownerName: typeof b.ownerName === 'string' ? b.ownerName : undefined,
      bootstrapCode: typeof b.bootstrapCode === 'string' ? b.bootstrapCode : undefined,
    });
    const settings = await getOrCreateShopSettings();
    res.status(201).json({ user: adminUser, shopSettings: settings });
  } catch (error) {
    handleRouteError(res, 'Admin bootstrap failed', error);
  }
});

router.get('/me', requireAuth, async (req: AuthRequest, res) => {
  try {
    const settings = await getOrCreateShopSettings();
    res.json({
      user: req.dbUser,
      shopSettings: settings,
    });
  } catch (error) {
    handleRouteError(res, 'Failed to load profile', error);
  }
});

router.get('/health/db', requireAuth, async (req: AuthRequest, res) => {
  try {
    const started = Date.now();
    await db.execute(sql`SELECT 1`);
    const latencyMs = Date.now() - started;

    if (req.dbUser!.role !== 'admin') {
      res.json({ status: 'healthy' });
      return;
    }

    const [[uCount], [pCount], [cCount], [sCount], latestBackup, scheduledBackupAlert] =
      await Promise.all([
        db.select({ total: count() }).from(users),
        db.select({ total: count() }).from(products),
        db.select({ total: count() }).from(customers),
        db.select({ total: count() }).from(sales),
        db
          .select()
          .from(backupLogs)
          .orderBy(desc(backupLogs.createdAt), desc(backupLogs.id))
          .limit(1),
        getScheduledBackupAlert(),
      ]);

    const latestRow = latestBackup[0]
      ? {
          ...latestBackup[0],
          errorMessage: latestBackup[0].errorMessage
            ? sanitizeBackupErrorMessage(latestBackup[0].errorMessage)
            : '',
        }
      : null;

    res.json({
      status: 'healthy',
      latencyMs,
      counts: {
        users: uCount.total,
        products: pCount.total,
        customers: cCount.total,
        sales: sCount.total,
      },
      latestBackup: latestRow,
      scheduledBackupAlert,
    });
  } catch (error) {
    handleRouteError(res, 'Database health check failed', error);
  }
});

// Admin-only read-only production schema verification using PostgreSQL catalog metadata
router.get('/health/schema', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
  try {
    const report = await verifyDatabaseSchema();
    res.json(report);
  } catch (error) {
    handleRouteError(res, 'Schema verification failed', error);
  }
});

router.get('/settings', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
  try {
    const settings = await getOrCreateShopSettings();
    const [staffList, logs, backupSummary] = await Promise.all([
      db.select().from(users).orderBy(users.id),
      db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(100),
      listBackupsWithCloudStatus(30),
    ]);

    res.json({
      settings,
      users: staffList.map((u) => ({
        ...u,
        permissions: parseUserPermissions(u.role, u.permissions),
      })),
      auditLogs: logs,
      backups: backupSummary.backups,
      backupRetentionDays: backupSummary.retentionDays,
      backupStorageInfo: backupSummary.backupStorageInfo,
      cloudStatus: backupSummary.cloudStatus,
      lastSuccessfulBackup: backupSummary.lastSuccessfulBackup,
      latestBackup: backupSummary.latestBackup,
      scheduledBackupAlert: backupSummary.scheduledBackupAlert,
    });
  } catch (error) {
    handleRouteError(res, 'Failed to load settings', error);
  }
});

router.put('/settings', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const b = req.body ?? {};
    const current = await getOrCreateShopSettings();

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(shopSettings)
        .set({
          shopName:
            typeof b.shopName === 'string' && b.shopName.trim()
              ? b.shopName.trim()
              : current.shopName,
          ownerName:
            typeof b.ownerName === 'string' && b.ownerName.trim()
              ? b.ownerName.trim()
              : current.ownerName,
          phone: typeof b.phone === 'string' ? b.phone.trim() : current.phone,
          address: typeof b.address === 'string' ? b.address.trim() : current.address,
          gstin: typeof b.gstin === 'string' ? b.gstin.trim() : current.gstin,
          preferredReminderDay:
            typeof b.preferredReminderDay === 'string' && b.preferredReminderDay.trim()
              ? b.preferredReminderDay.trim()
              : current.preferredReminderDay,
          whatsappTemplate:
            typeof b.whatsappTemplate === 'string' && b.whatsappTemplate.trim()
              ? b.whatsappTemplate.trim()
              : current.whatsappTemplate,
          updatedAt: new Date(),
        })
        .where(eq(shopSettings.id, current.id))
        .returning();

      await logAudit(tx, {
        userId: req.dbUser!.id,
        userEmail: req.dbUser!.email,
        action: 'UPDATE_SHOP_SETTINGS',
        entityType: 'shop_settings',
        entityId: row.id,
        oldValues: {
          shopName: current.shopName,
          preferredReminderDay: current.preferredReminderDay,
        },
        newValues: {
          shopName: row.shopName,
          preferredReminderDay: row.preferredReminderDay,
        },
      });
      return row;
    });

    res.json({ settings: updated });
  } catch (error) {
    handleRouteError(res, 'Failed to update settings', error);
  }
});

router.post('/users', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const b = req.body ?? {};
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    const role = b.role === 'admin' ? 'admin' : 'staff';

    if (!email || !email.includes('@')) {
      throw new HttpError(400, 'Valid family/staff email address is required');
    }

    const permissions =
      role === 'admin'
        ? ADMIN_PERMISSIONS
        : sanitizePermissionsInput(b.permissions, DEFAULT_STAFF_PERMISSIONS);

    const created = await db.transaction(async (tx) => {
      const existing = await tx.select().from(users).where(eq(users.email, email)).limit(1);
      if (existing.length > 0) {
        throw new HttpError(400, 'User with this email already exists');
      }

      const [row] = await tx
        .insert(users)
        .values({
          uid: `pending:${email}`,
          email,
          name: name || email.split('@')[0],
          role,
          permissions: JSON.stringify(permissions),
          isActive: true,
        })
        .returning();

      await logAudit(tx, {
        userId: req.dbUser!.id,
        userEmail: req.dbUser!.email,
        action: 'INVITE_FAMILY_USER',
        entityType: 'user',
        entityId: row.id,
        newValues: { email, role, permissions },
      });

      return row;
    });

    res.status(201).json({
      user: {
        ...created,
        permissions: parseUserPermissions(created.role, created.permissions),
      },
    });
  } catch (error) {
    handleRouteError(res, 'Failed to add user', error);
  }
});

export { LAST_ACTIVE_ADMIN_LOCK_KEY };

export async function updateUserAccessRecord(params: {
  actorId: number;
  actorEmail: string;
  targetUserId: number;
  role?: 'admin' | 'staff';
  isActive?: boolean;
  permissions?: unknown;
  dbExecutor?: Pick<typeof db, 'transaction'>;
  hooks?: { afterLockAcquired?: () => Promise<void> | void };
}) {
  const { actorId, actorEmail, targetUserId: id } = params;
  const executor = params.dbExecutor ?? db;

  return executor.transaction(async (tx) => {
    // Serialize concurrent admin role/status changes across admins using dedicated lock key
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${sql.raw(String(LAST_ACTIVE_ADMIN_LOCK_KEY))})`
    );
    if (params.hooks?.afterLockAcquired) {
      await params.hooks.afterLockAcquired();
    }

    const activeAdmins = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, 'admin'), eq(users.isActive, true)))
      .orderBy(asc(users.id))
      .for('update');

    const existing = await tx
      .select()
      .from(users)
      .where(eq(users.id, id))
      .for('update')
      .limit(1);
    if (existing.length === 0) throw new HttpError(404, 'User not found');

    if (id === actorId && params.isActive === false) {
      throw new HttpError(400, 'You cannot deactivate your own active admin account');
    }
    if (id === actorId && params.role === 'staff') {
      throw new HttpError(400, 'You cannot demote your own active admin account');
    }

    const nextRole =
      params.role === 'admin' || params.role === 'staff' ? params.role : existing[0].role;
    const nextIsActive =
      typeof params.isActive === 'boolean' ? params.isActive : existing[0].isActive;

    const isCurrentlyActiveAdmin = existing[0].role === 'admin' && existing[0].isActive;
    const willRemainActiveAdmin = nextRole === 'admin' && nextIsActive;
    if (isCurrentlyActiveAdmin && !willRemainActiveAdmin) {
      const remainingAdmins = activeAdmins.filter((adminRow) => adminRow.id !== id);
      if (remainingAdmins.length < 1) {
        throw new HttpError(
          409,
          'Cannot demote or deactivate the last active Shop Admin. At least one active Admin account must remain.',
          'LAST_ADMIN_PROTECTED'
        );
      }
    }

    const currentPerms = parseUserPermissions(existing[0].role, existing[0].permissions);
    const nextPerms =
      nextRole === 'admin'
        ? ADMIN_PERMISSIONS
        : params.permissions !== undefined
          ? sanitizePermissionsInput(params.permissions, currentPerms)
          : currentPerms;

    const [row] = await tx
      .update(users)
      .set({
        role: nextRole,
        permissions: JSON.stringify(nextPerms),
        isActive: nextIsActive,
      })
      .where(eq(users.id, id))
      .returning();

    await logAudit(tx, {
      userId: actorId,
      userEmail: actorEmail,
      action: 'UPDATE_USER_ACCESS',
      entityType: 'user',
      entityId: id,
      oldValues: {
        role: existing[0].role,
        isActive: existing[0].isActive,
        permissions: currentPerms,
      },
      newValues: {
        role: row.role,
        isActive: row.isActive,
        permissions: nextPerms,
      },
    });

    return row;
  });
}

router.patch('/users/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid user ID');

    const b = req.body ?? {};
    if (b.role !== undefined && b.role !== 'admin' && b.role !== 'staff') {
      throw new HttpError(400, 'Role must be either admin or staff');
    }
    if (b.isActive !== undefined && typeof b.isActive !== 'boolean') {
      throw new HttpError(400, 'isActive must be a boolean');
    }

    const updated = await updateUserAccessRecord({
      actorId: req.dbUser!.id,
      actorEmail: req.dbUser!.email,
      targetUserId: id,
      role: b.role,
      isActive: b.isActive,
      permissions: b.permissions,
    });

    res.json({
      user: {
        ...updated,
        permissions: parseUserPermissions(updated.role, updated.permissions),
      },
    });
  } catch (error) {
    handleRouteError(res, 'Failed to update user access', error);
  }
});

router.get('/backups', requireAuth, requireAdmin, async (_req: AuthRequest, res) => {
  try {
    const summary = await listBackupsWithCloudStatus(50);
    res.json({
      retentionDays: summary.retentionDays,
      backupStorageInfo: summary.backupStorageInfo,
      cloudStatus: summary.cloudStatus,
      lastSuccessfulBackup: summary.lastSuccessfulBackup,
      latestBackup: summary.latestBackup,
      scheduledBackupAlert: summary.scheduledBackupAlert,
      backups: summary.backups,
    });
  } catch (error) {
    handleRouteError(res, 'Failed to load backup history', error);
  }
});

router.post('/backups/run', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const result = await createDatabaseBackup({
      backupType: 'manual',
      triggeredByUserId: req.dbUser!.id,
      triggeredByEmail: req.dbUser!.email,
    });
    res.status(201).json({
      backup: {
        ...result.backupLog,
        rowCounts: result.payload.rowCounts,
        localSaved: result.localSaved,
        cloud: result.cloud,
      },
    });
  } catch (error) {
    handleRouteError(res, 'Failed to create database backup', error);
  }
});

router.get('/backups/:id/download', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid backup ID');

    const rows = await db.select().from(backupLogs).where(eq(backupLogs.id, id)).limit(1);
    if (rows.length === 0 || !rows[0].fileName) {
      throw new HttpError(404, 'Backup file not found');
    }
    if (
      rows[0].status === 'deleting' ||
      rows[0].status === 'delete_partial' ||
      rows[0].status === 'deleted'
    ) {
      throw new HttpError(400, 'Backup entry is deleting or deleted and cannot be downloaded.');
    }

    const preferCloud = req.query['source'] === 'cloud';
    const { buffer, source } = await readBackupBytesByFileName(rows[0].fileName, { preferCloud });

    await logAudit(db, {
      userId: req.dbUser!.id,
      userEmail: req.dbUser!.email,
      action: 'DOWNLOAD_DATABASE_BACKUP',
      entityType: 'backup',
      entityId: id,
      details: { fileName: rows[0].fileName, source, sizeBytes: buffer.byteLength },
    });

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${rows[0].fileName}"`);
    res.setHeader('Content-Length', String(buffer.byteLength));
    res.send(buffer);
  } catch (error) {
    handleRouteError(res, 'Failed to download backup file', error);
  }
});

router.post(
  '/backups/:id/verify-restore',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid backup ID');

      const verification = await verifyBackupFileById(id);

      await logAudit(db, {
        userId: req.dbUser!.id,
        userEmail: req.dbUser!.email,
        action: 'VERIFY_BACKUP_INTEGRITY',
        entityType: 'backup',
        entityId: id,
        newValues: {
          source: verification.source,
          checksumValid: verification.checksumValid,
          integrityValid: verification.integrityValid,
          errors: verification.errors,
        },
      });

      res.json({
        backupId: verification.backupId,
        fileName: verification.fileName,
        source: verification.source,
        checksumValid: verification.checksumValid,
        integrityValid: verification.integrityValid,
        errors: verification.errors,
        rowCounts: verification.rowCounts,
      });
    } catch (error) {
      handleRouteError(res, 'Backup verification failed', error);
    }
  }
);

router.post(
  '/backups/:id/restore',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid backup ID');

      const b = req.body ?? {};
      const confirmFileName = typeof b.confirmFileName === 'string' ? b.confirmFileName : '';
      if (!b.confirmRestore || !confirmFileName.trim()) {
        throw new HttpError(
          400,
          'Explicit restore confirmation and matching backup filename are required.'
        );
      }

      const restored = await restoreDatabaseFromBackupById({
        backupId: id,
        confirmFileName,
        triggeredByUserId: req.dbUser!.id,
        triggeredByEmail: req.dbUser!.email,
      });

      res.json({
        ok: true,
        ...restored,
      });
    } catch (error) {
      handleRouteError(res, 'Database restore failed', error);
    }
  }
);

router.delete('/backups/:id', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid backup ID');

    const deleted = await deleteBackupById({
      backupId: id,
      triggeredByUserId: req.dbUser!.id,
      triggeredByEmail: req.dbUser!.email,
    });

    res.json({
      ok: true,
      ...deleted,
    });
  } catch (error) {
    handleRouteError(res, 'Failed to delete backup', error);
  }
});

router.get('/backup', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const payload = await buildBackupPayload();
    await logAudit(db, {
      userId: req.dbUser!.id,
      userEmail: req.dbUser!.email,
      action: 'EXPORT_DATABASE_BACKUP',
      entityType: 'system',
      details: { timestamp: payload.exportedAt, rowCounts: payload.rowCounts },
    });
    res.json(payload);
  } catch (error) {
    handleRouteError(res, 'Failed to generate database backup', error);
  }
});

router.post('/seed-sample-data', requireAuth, requireAdmin, async (req: AuthRequest, res) => {
  try {
    const [{ total }] = await db.select({ total: count() }).from(products);
    if (total > 0) {
      throw new HttpError(400, 'Sample data can only be loaded when the product catalog is empty.');
    }

    const today = todayIsoDate();
    const soonDateStr = addDaysToIsoDate(today, 14);

    await db.transaction(async (tx) => {
      const [sup1, sup2, sup3] = await tx
        .insert(suppliers)
        .values([
          {
            name: 'Mahalaxmi Wholesale Traders',
            phone: '9876543210',
            address: 'Sadar Bazaar, Delhi',
            notes: 'FMCG & Packaged Snacks',
          },
          {
            name: 'Shree Ganesh Dairy & Foods',
            phone: '9811223344',
            address: 'Mandi Road, Jaipur',
            notes: 'Dairy, Oil & Staples',
          },
          {
            name: 'Bharat Home Care Distributors',
            phone: '9822334455',
            address: 'MIDC Industrial Area, Pune',
            notes: 'Soaps, Detergents & Cleaning',
          },
        ])
        .returning();

      const insertedProducts = await tx
        .insert(products)
        .values([
          {
            name: 'Maggi 2-Minute Noodles 70g',
            category: 'Instant Food',
            skuBarcode: '8901058000290',
            purchasePrice: '11.50',
            sellingPrice: '14.00',
            stockQuantity: '4.000',
            unit: 'packet',
            minStockThreshold: '10.000',
            recommendedReorderQty: '30.000',
            supplierId: sup1.id,
          },
          {
            name: 'Tata Salt Iodized 1kg',
            category: 'Groceries & Staples',
            skuBarcode: '8904043901015',
            purchasePrice: '23.00',
            sellingPrice: '28.00',
            stockQuantity: '38.000',
            unit: 'packet',
            minStockThreshold: '10.000',
            recommendedReorderQty: '25.000',
            supplierId: sup2.id,
          },
          {
            name: 'Amul Butter Pasteurised 100g',
            category: 'Dairy & Bakery',
            skuBarcode: '8901262010016',
            purchasePrice: '51.00',
            sellingPrice: '58.00',
            stockQuantity: '6.000',
            unit: 'packet',
            minStockThreshold: '8.000',
            recommendedReorderQty: '20.000',
            supplierId: sup2.id,
            expiryDate: soonDateStr,
          },
          {
            name: 'Fortune Sunlite Refined Oil 1L',
            category: 'Cooking Oil',
            skuBarcode: '8906007280112',
            purchasePrice: '128.00',
            sellingPrice: '145.00',
            stockQuantity: '18.000',
            unit: 'litre',
            minStockThreshold: '6.000',
            recommendedReorderQty: '15.000',
            supplierId: sup2.id,
          },
          {
            name: 'Aashirvaad Shudh Chakki Atta 5kg',
            category: 'Groceries & Staples',
            skuBarcode: '8901725121105',
            purchasePrice: '205.00',
            sellingPrice: '235.00',
            stockQuantity: '0.000',
            unit: 'packet',
            minStockThreshold: '5.000',
            recommendedReorderQty: '15.000',
            supplierId: sup2.id,
          },
          {
            name: 'Surf Excel Easy Wash 1kg',
            category: 'Home Care',
            skuBarcode: '8901030831234',
            purchasePrice: '112.00',
            sellingPrice: '132.00',
            stockQuantity: '14.000',
            unit: 'packet',
            minStockThreshold: '5.000',
            recommendedReorderQty: '12.000',
            supplierId: sup3.id,
          },
          {
            name: 'Parle-G Gold Biscuits 100g',
            category: 'Snacks & Biscuits',
            skuBarcode: '8901719110016',
            purchasePrice: '8.50',
            sellingPrice: '10.00',
            stockQuantity: '55.000',
            unit: 'packet',
            minStockThreshold: '15.000',
            recommendedReorderQty: '40.000',
            supplierId: sup1.id,
          },
          {
            name: 'Taj Mahal Tea 250g',
            category: 'Beverages',
            skuBarcode: '8901030702105',
            purchasePrice: '142.00',
            sellingPrice: '165.00',
            stockQuantity: '11.000',
            unit: 'box',
            minStockThreshold: '5.000',
            recommendedReorderQty: '12.000',
            supplierId: sup1.id,
          },
        ])
        .returning();

      for (const p of insertedProducts) {
        const qty = Number(p.stockQuantity);
        if (qty > 0) {
          await tx.insert(stockMovements).values({
            productId: p.id,
            movementType: 'initial',
            quantityChange: p.stockQuantity,
            previousStock: '0.000',
            newStock: p.stockQuantity,
            referenceType: 'manual',
            notes: 'Sample catalog opening stock',
            createdByUserId: req.dbUser!.id,
          });
        }
      }

      const [cust1, cust2, cust3] = await tx
        .insert(customers)
        .values([
          {
            fullName: 'Rahul Sharma',
            mobile: '9898765432',
            address: 'House 14, Shanti Nagar',
            openingBalance: '350.00',
            totalCredit: '500.00',
            totalPaid: '0.00',
            outstandingBalance: '850.00',
            notes: 'Settles every Sunday',
          },
          {
            fullName: 'Sunita Devi',
            mobile: '9812345678',
            address: 'Gali No. 3, Near Temple',
            openingBalance: '0.00',
            totalCredit: '1240.00',
            totalPaid: '600.00',
            outstandingBalance: '640.00',
            lastPaymentDate: new Date(),
            notes: 'Monthly household grocery account',
          },
          {
            fullName: 'Amit Verma',
            mobile: '9765432109',
            address: 'Station Road',
            openingBalance: '0.00',
            totalCredit: '420.00',
            totalPaid: '420.00',
            outstandingBalance: '0.00',
            lastPaymentDate: new Date(),
            notes: 'Regular UPI customer',
          },
        ])
        .returning();

      await tx.insert(creditTransactions).values([
        {
          customerId: cust1.id,
          transactionType: 'opening_balance',
          amount: '350.00',
          paymentMode: 'na',
          description: 'Previous register balance carried forward',
          createdByUserId: req.dbUser!.id,
        },
        {
          customerId: cust1.id,
          transactionType: 'credit_sale',
          amount: '500.00',
          paymentMode: 'na',
          description: 'Monthly rations and oil on udhaar',
          createdByUserId: req.dbUser!.id,
        },
        {
          customerId: cust2.id,
          transactionType: 'credit_sale',
          amount: '1240.00',
          paymentMode: 'na',
          description: 'Grocery items on credit',
          createdByUserId: req.dbUser!.id,
        },
        {
          customerId: cust2.id,
          transactionType: 'payment_partial',
          amount: '600.00',
          paymentMode: 'upi',
          description: 'UPI part payment received',
          createdByUserId: req.dbUser!.id,
        },
        {
          customerId: cust3.id,
          transactionType: 'credit_sale',
          amount: '420.00',
          paymentMode: 'na',
          description: 'Tea & snacks',
          createdByUserId: req.dbUser!.id,
        },
        {
          customerId: cust3.id,
          transactionType: 'payment_full',
          amount: '420.00',
          paymentMode: 'cash',
          description: 'Full cash payment settled',
          createdByUserId: req.dbUser!.id,
        },
      ]);

      const [sampleSale] = await tx
        .insert(sales)
        .values({
          invoiceNumber: `INV-${today.replaceAll('-', '')}-1001`,
          customerId: cust3.id,
          subtotal: '310.00',
          discountAmount: '10.00',
          totalAmount: '300.00',
          paymentMethod: 'upi',
          amountPaid: '300.00',
          status: 'completed',
          createdByUserId: req.dbUser!.id,
        })
        .returning();

      await tx.insert(saleItems).values([
        {
          saleId: sampleSale.id,
          productId: insertedProducts[3].id,
          productNameSnapshot: insertedProducts[3].name,
          unitSnapshot: insertedProducts[3].unit,
          quantity: '1.000',
          unitPrice: '145.00',
          originalUnitPrice: '145.00',
          purchasePriceAtSale: '128.00',
          lineTotal: '145.00',
        },
        {
          saleId: sampleSale.id,
          productId: insertedProducts[7].id,
          productNameSnapshot: insertedProducts[7].name,
          unitSnapshot: insertedProducts[7].unit,
          quantity: '1.000',
          unitPrice: '165.00',
          originalUnitPrice: '165.00',
          purchasePriceAtSale: '142.00',
          lineTotal: '165.00',
        },
      ]);

      await tx.insert(salePayments).values({
        saleId: sampleSale.id,
        paymentMethod: 'upi',
        amount: '300.00',
        reference: 'Sample UPI Ref',
        recordedByUserId: req.dbUser!.id,
      });

      await tx.insert(expenses).values([
        {
          category: 'Electricity',
          amount: '450.00',
          paymentMode: 'upi',
          description: 'Shop refrigerator & lights bill share',
          expenseDate: today,
          createdByUserId: req.dbUser!.id,
        },
        {
          category: 'Transport',
          amount: '180.00',
          paymentMode: 'cash',
          description: 'Auto-rickshaw goods delivery from mandi',
          expenseDate: today,
          createdByUserId: req.dbUser!.id,
        },
      ]);

      await logAudit(tx, {
        userId: req.dbUser!.id,
        userEmail: req.dbUser!.email,
        action: 'SEED_SAMPLE_DATA',
        entityType: 'system',
        details: { products: insertedProducts.length, customers: 3, suppliers: 3 },
      });
    });

    res.json({ ok: true, message: 'Sample shop data loaded successfully.' });
  } catch (error) {
    handleRouteError(res, 'Failed to seed sample data', error);
  }
});

export default router;
