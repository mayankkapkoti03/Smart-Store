import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  integer,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull().unique(),
  name: text('name').notNull().default(''),
  role: text('role').notNull().default('staff'),
  permissions: text('permissions').notNull().default('{}'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const shopSettings = pgTable('shop_settings', {
  id: serial('id').primaryKey(),
  shopName: text('shop_name').notNull().default('Coco Smart Store'),
  ownerName: text('owner_name').notNull().default('Shop Owner'),
  phone: text('phone').notNull().default(''),
  address: text('address').notNull().default(''),
  gstin: text('gstin').notNull().default(''),
  preferredReminderDay: text('preferred_reminder_day').notNull().default('Sunday'),
  whatsappTemplate: text('whatsapp_template')
    .notNull()
    .default(
      'Namaste {name} ji, aapka {shop} mein ₹{amount} ka baki balance hai. Kripya apni suvidha ke anusar payment kar dein. Dhanyavaad!'
    ),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const suppliers = pgTable('suppliers', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone').notNull().default(''),
  address: text('address').notNull().default(''),
  notes: text('notes').notNull().default(''),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const products = pgTable(
  'products',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    imageUrl: text('image_url').notNull().default(''),
    category: text('category').notNull().default('General'),
    skuBarcode: text('sku_barcode').notNull().default(''),
    purchasePrice: numeric('purchase_price', { precision: 12, scale: 2 }).notNull().default('0.00'),
    sellingPrice: numeric('selling_price', { precision: 12, scale: 2 }).notNull().default('0.00'),
    stockQuantity: numeric('stock_quantity', { precision: 12, scale: 3 }).notNull().default('0'),
    unit: text('unit').notNull().default('piece'),
    minStockThreshold: numeric('min_stock_threshold', { precision: 12, scale: 3 })
      .notNull()
      .default('5'),
    recommendedReorderQty: numeric('recommended_reorder_qty', { precision: 12, scale: 3 })
      .notNull()
      .default('20'),
    supplierId: integer('supplier_id').references(() => suppliers.id, { onDelete: 'set null' }),
    expiryDate: text('expiry_date'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('products_active_sku_barcode_unique_idx')
      .on(sql`LOWER(TRIM(${table.skuBarcode}))`)
      .where(sql`${table.isActive} = true AND TRIM(${table.skuBarcode}) <> ''`),
  ]
);

export const stockMovements = pgTable('stock_movements', {
  id: serial('id').primaryKey(),
  productId: integer('product_id')
    .references(() => products.id)
    .notNull(),
  movementType: text('movement_type').notNull(),
  quantityChange: numeric('quantity_change', { precision: 12, scale: 3 }).notNull(),
  previousStock: numeric('previous_stock', { precision: 12, scale: 3 }).notNull(),
  newStock: numeric('new_stock', { precision: 12, scale: 3 }).notNull(),
  referenceType: text('reference_type').notNull().default('manual'),
  referenceId: integer('reference_id'),
  notes: text('notes').notNull().default(''),
  createdByUserId: integer('created_by_user_id').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const customers = pgTable('customers', {
  id: serial('id').primaryKey(),
  fullName: text('full_name').notNull(),
  mobile: text('mobile').notNull(),
  address: text('address').notNull().default(''),
  openingBalance: numeric('opening_balance', { precision: 12, scale: 2 }).notNull().default('0.00'),
  totalCredit: numeric('total_credit', { precision: 12, scale: 2 }).notNull().default('0.00'),
  totalPaid: numeric('total_paid', { precision: 12, scale: 2 }).notNull().default('0.00'),
  outstandingBalance: numeric('outstanding_balance', { precision: 12, scale: 2 })
    .notNull()
    .default('0.00'),
  lastPaymentDate: timestamp('last_payment_date'),
  notes: text('notes').notNull().default(''),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const creditTransactions = pgTable('credit_transactions', {
  id: serial('id').primaryKey(),
  customerId: integer('customer_id')
    .references(() => customers.id)
    .notNull(),
  transactionType: text('transaction_type').notNull(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  paymentMode: text('payment_mode').notNull().default('na'),
  description: text('description').notNull().default(''),
  saleId: integer('sale_id'),
  transactionDate: timestamp('transaction_date').notNull().defaultNow(),
  isEdited: boolean('is_edited').notNull().default(false),
  editedReason: text('edited_reason').notNull().default(''),
  previousAmount: numeric('previous_amount', { precision: 12, scale: 2 }),
  createdByUserId: integer('created_by_user_id').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const paymentReminders = pgTable('payment_reminders', {
  id: serial('id').primaryKey(),
  customerId: integer('customer_id')
    .references(() => customers.id)
    .notNull(),
  amountDue: numeric('amount_due', { precision: 12, scale: 2 }).notNull(),
  messageText: text('message_text').notNull(),
  channel: text('channel').notNull().default('whatsapp'),
  status: text('status').notNull().default('sent'),
  sentAt: timestamp('sent_at').notNull().defaultNow(),
  sentByUserId: integer('sent_by_user_id').references(() => users.id),
});

export const sales = pgTable(
  'sales',
  {
    id: serial('id').primaryKey(),
    invoiceNumber: text('invoice_number').notNull().unique(),
    idempotencyKey: text('idempotency_key'),
    customerId: integer('customer_id').references(() => customers.id),
    subtotal: numeric('subtotal', { precision: 12, scale: 2 }).notNull(),
    discountAmount: numeric('discount_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    totalAmount: numeric('total_amount', { precision: 12, scale: 2 }).notNull(),
    paymentMethod: text('payment_method').notNull(),
    amountPaid: numeric('amount_paid', { precision: 12, scale: 2 }).notNull().default('0.00'),
    status: text('status').notNull().default('completed'),
    notes: text('notes').notNull().default(''),
    saleDate: timestamp('sale_date').notNull().defaultNow(),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    cancelledAt: timestamp('cancelled_at'),
    cancelReason: text('cancel_reason').notNull().default(''),
  },
  (table) => [
    uniqueIndex('sales_idempotency_key_unique_idx')
      .on(table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL AND ${table.idempotencyKey} <> ''`),
  ]
);

export const saleItems = pgTable('sale_items', {
  id: serial('id').primaryKey(),
  saleId: integer('sale_id')
    .references(() => sales.id)
    .notNull(),
  productId: integer('product_id')
    .references(() => products.id)
    .notNull(),
  productNameSnapshot: text('product_name_snapshot').notNull(),
  unitSnapshot: text('unit_snapshot').notNull().default('piece'),
  quantity: numeric('quantity', { precision: 12, scale: 3 }).notNull(),
  unitPrice: numeric('unit_price', { precision: 12, scale: 2 }).notNull(),
  originalUnitPrice: numeric('original_unit_price', { precision: 12, scale: 2 }),
  isPriceOverridden: boolean('is_price_overridden').notNull().default(false),
  overrideReason: text('override_reason').notNull().default(''),
  purchasePriceAtSale: numeric('purchase_price_at_sale', { precision: 12, scale: 2 })
    .notNull()
    .default('0.00'),
  lineTotal: numeric('line_total', { precision: 12, scale: 2 }).notNull(),
});

export const salePayments = pgTable('sale_payments', {
  id: serial('id').primaryKey(),
  saleId: integer('sale_id')
    .references(() => sales.id)
    .notNull(),
  paymentMethod: text('payment_method').notNull(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  reference: text('reference').notNull().default(''),
  paymentDate: timestamp('payment_date').notNull().defaultNow(),
  recordedByUserId: integer('recorded_by_user_id').references(() => users.id),
  isReversed: boolean('is_reversed').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const saleRefunds = pgTable('sale_refunds', {
  id: serial('id').primaryKey(),
  saleId: integer('sale_id')
    .references(() => sales.id)
    .notNull(),
  refundNumber: text('refund_number').notNull().unique(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  paymentMethod: text('payment_method').notNull(),
  reference: text('reference').notNull().default(''),
  idempotencyKey: text('idempotency_key').notNull().default(''),
  reason: text('reason').notNull().default(''),
  refundDate: timestamp('refund_date').notNull().defaultNow(),
  restocked: boolean('restocked').notNull().default(false),
  recordedByUserId: integer('recorded_by_user_id').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const saleRefundItems = pgTable('sale_refund_items', {
  id: serial('id').primaryKey(),
  refundId: integer('refund_id')
    .references(() => saleRefunds.id)
    .notNull(),
  saleItemId: integer('sale_item_id').references(() => saleItems.id),
  productId: integer('product_id')
    .references(() => products.id)
    .notNull(),
  quantity: numeric('quantity', { precision: 12, scale: 3 }).notNull(),
  restockAccepted: boolean('restock_accepted').notNull().default(false),
  refundLineAmount: numeric('refund_line_amount', { precision: 12, scale: 2 })
    .notNull()
    .default('0.00'),
});

export const purchases = pgTable('purchases', {
  id: serial('id').primaryKey(),
  purchaseNumber: text('purchase_number').notNull().unique(),
  supplierId: integer('supplier_id')
    .references(() => suppliers.id)
    .notNull(),
  totalAmount: numeric('total_amount', { precision: 12, scale: 2 }).notNull(),
  amountPaid: numeric('amount_paid', { precision: 12, scale: 2 }).notNull().default('0.00'),
  paymentStatus: text('payment_status').notNull().default('paid'),
  status: text('status').notNull().default('confirmed'),
  notes: text('notes').notNull().default(''),
  purchaseDate: timestamp('purchase_date').notNull().defaultNow(),
  createdByUserId: integer('created_by_user_id').references(() => users.id),
});

export const purchaseItems = pgTable('purchase_items', {
  id: serial('id').primaryKey(),
  purchaseId: integer('purchase_id')
    .references(() => purchases.id)
    .notNull(),
  productId: integer('product_id')
    .references(() => products.id)
    .notNull(),
  productNameSnapshot: text('product_name_snapshot').notNull(),
  quantity: numeric('quantity', { precision: 12, scale: 3 }).notNull(),
  purchasePrice: numeric('purchase_price', { precision: 12, scale: 2 }).notNull(),
  lineTotal: numeric('line_total', { precision: 12, scale: 2 }).notNull(),
});

export const supplierPayments = pgTable('supplier_payments', {
  id: serial('id').primaryKey(),
  supplierId: integer('supplier_id')
    .references(() => suppliers.id)
    .notNull(),
  purchaseId: integer('purchase_id')
    .references(() => purchases.id)
    .notNull(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  paymentMethod: text('payment_method').notNull().default('cash'),
  paymentDate: timestamp('payment_date').notNull().defaultNow(),
  reference: text('reference').notNull().default(''),
  description: text('description').notNull().default(''),
  recordedByUserId: integer('recorded_by_user_id').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const reorderItems = pgTable('reorder_items', {
  id: serial('id').primaryKey(),
  productId: integer('product_id')
    .references(() => products.id)
    .notNull()
    .unique(),
  supplierId: integer('supplier_id').references(() => suppliers.id, { onDelete: 'set null' }),
  suggestedQty: numeric('suggested_qty', { precision: 12, scale: 3 }).notNull(),
  orderQty: numeric('order_qty', { precision: 12, scale: 3 }).notNull(),
  status: text('status').notNull().default('pending'),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const expenses = pgTable('expenses', {
  id: serial('id').primaryKey(),
  category: text('category').notNull(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  paymentMode: text('payment_mode').notNull().default('cash'),
  description: text('description').notNull().default(''),
  expenseDate: text('expense_date').notNull(),
  createdByUserId: integer('created_by_user_id').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').references(() => users.id),
  userEmail: text('user_email').notNull().default(''),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull().default(''),
  details: text('details').notNull().default(''),
  oldValues: text('old_values').notNull().default(''),
  newValues: text('new_values').notNull().default(''),
  reason: text('reason').notNull().default(''),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const backupLogs = pgTable('backup_logs', {
  id: serial('id').primaryKey(),
  backupType: text('backup_type').notNull().default('manual'),
  status: text('status').notNull().default('success'),
  fileName: text('file_name').notNull().default(''),
  checksumSha256: text('checksum_sha256').notNull().default(''),
  sizeBytes: integer('size_bytes').notNull().default(0),
  rowCounts: text('row_counts').notNull().default('{}'),
  retentionDays: integer('retention_days').notNull().default(30),
  errorMessage: text('error_message').notNull().default(''),
  deletionState: text('deletion_state').notNull().default(''),
  triggeredByUserId: integer('triggered_by_user_id').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const dailyCashClosings = pgTable('daily_cash_closings', {
  id: serial('id').primaryKey(),
  closingDate: text('closing_date').notNull().unique(),
  cashSales: numeric('cash_sales', { precision: 12, scale: 2 }).notNull().default('0.00'),
  udhaarCashCollected: numeric('udhaar_cash_collected', { precision: 12, scale: 2 })
    .notNull()
    .default('0.00'),
  cashExpenses: numeric('cash_expenses', { precision: 12, scale: 2 }).notNull().default('0.00'),
  cashSupplierPayments: numeric('cash_supplier_payments', { precision: 12, scale: 2 })
    .notNull()
    .default('0.00'),
  cashRefunds: numeric('cash_refunds', { precision: 12, scale: 2 }).notNull().default('0.00'),
  upiRefunds: numeric('upi_refunds', { precision: 12, scale: 2 }).notNull().default('0.00'),
  expectedCash: numeric('expected_cash', { precision: 12, scale: 2 }).notNull().default('0.00'),
  countedCash: numeric('counted_cash', { precision: 12, scale: 2 }).notNull().default('0.00'),
  variance: numeric('variance', { precision: 12, scale: 2 }).notNull().default('0.00'),
  expectedUpi: numeric('expected_upi', { precision: 12, scale: 2 }).notNull().default('0.00'),
  notes: text('notes').notNull().default(''),
  closedByUserId: integer('closed_by_user_id').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const suppliersRelations = relations(suppliers, ({ many }) => ({
  products: many(products),
  purchases: many(purchases),
  payments: many(supplierPayments),
}));

export const productsRelations = relations(products, ({ one, many }) => ({
  supplier: one(suppliers, {
    fields: [products.supplierId],
    references: [suppliers.id],
  }),
  stockMovements: many(stockMovements),
}));

export const customersRelations = relations(customers, ({ many }) => ({
  creditTransactions: many(creditTransactions),
  paymentReminders: many(paymentReminders),
  sales: many(sales),
}));

export const salesRelations = relations(sales, ({ one, many }) => ({
  customer: one(customers, {
    fields: [sales.customerId],
    references: [customers.id],
  }),
  items: many(saleItems),
  payments: many(salePayments),
  refunds: many(saleRefunds),
}));

export const saleItemsRelations = relations(saleItems, ({ one }) => ({
  sale: one(sales, {
    fields: [saleItems.saleId],
    references: [sales.id],
  }),
  product: one(products, {
    fields: [saleItems.productId],
    references: [products.id],
  }),
}));

export const salePaymentsRelations = relations(salePayments, ({ one }) => ({
  sale: one(sales, {
    fields: [salePayments.saleId],
    references: [sales.id],
  }),
}));

export const saleRefundsRelations = relations(saleRefunds, ({ one, many }) => ({
  sale: one(sales, {
    fields: [saleRefunds.saleId],
    references: [sales.id],
  }),
  items: many(saleRefundItems),
}));

export const saleRefundItemsRelations = relations(saleRefundItems, ({ one }) => ({
  refund: one(saleRefunds, {
    fields: [saleRefundItems.refundId],
    references: [saleRefunds.id],
  }),
  product: one(products, {
    fields: [saleRefundItems.productId],
    references: [products.id],
  }),
}));

export const purchasesRelations = relations(purchases, ({ one, many }) => ({
  supplier: one(suppliers, {
    fields: [purchases.supplierId],
    references: [suppliers.id],
  }),
  items: many(purchaseItems),
  payments: many(supplierPayments),
}));

export const purchaseItemsRelations = relations(purchaseItems, ({ one }) => ({
  purchase: one(purchases, {
    fields: [purchaseItems.purchaseId],
    references: [purchases.id],
  }),
  product: one(products, {
    fields: [purchaseItems.productId],
    references: [products.id],
  }),
}));

export const supplierPaymentsRelations = relations(supplierPayments, ({ one }) => ({
  supplier: one(suppliers, {
    fields: [supplierPayments.supplierId],
    references: [suppliers.id],
  }),
  purchase: one(purchases, {
    fields: [supplierPayments.purchaseId],
    references: [purchases.id],
  }),
}));
