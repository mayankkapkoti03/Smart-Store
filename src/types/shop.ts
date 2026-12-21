export type NavSection =
  | 'dashboard'
  | 'inventory'
  | 'products'
  | 'sales'
  | 'customers'
  | 'udhaar'
  | 'reminders'
  | 'purchases'
  | 'suppliers'
  | 'expenses'
  | 'reports'
  | 'settings';

export type PermissionKey =
  | 'canBill'
  | 'canViewSales'
  | 'canManageInventory'
  | 'canViewCustomers'
  | 'canManageCustomers'
  | 'canViewPurchases'
  | 'canManagePurchases'
  | 'canViewExpenses'
  | 'canManageExpenses'
  | 'canViewReports'
  | 'canOverridePrice'
  | 'canEditTransactions';

export type UserPermissions = Record<PermissionKey, boolean>;

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface ShopUser {
  id: number;
  uid: string;
  email: string;
  name: string;
  role: 'admin' | 'staff' | string;
  permissions?: UserPermissions;
  isActive: boolean;
  createdAt?: string;
}

export interface ShopSettings {
  id: number;
  shopName: string;
  ownerName: string;
  phone: string;
  address: string;
  gstin: string;
  preferredReminderDay: string;
  whatsappTemplate: string;
}

export interface Product {
  id: number;
  name: string;
  imageUrl: string;
  category: string;
  skuBarcode: string;
  purchasePrice: number;
  sellingPrice: number;
  stockQuantity: number;
  unit: string;
  minStockThreshold: number;
  recommendedReorderQty: number;
  supplierId: number | null;
  supplierName: string;
  supplierPhone?: string;
  expiryDate: string | null;
  isActive: boolean;
  stockStatus: 'in_stock' | 'low' | 'out';
  isExpiringSoon?: boolean;
  isExpired?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StockMovement {
  id: number;
  productId: number;
  productName?: string;
  unit?: string;
  movementType: string;
  quantityChange: number;
  previousStock: number;
  newStock: number;
  referenceType: string;
  referenceId: number | null;
  notes: string;
  userEmail?: string;
  createdAt: string;
}

export interface Customer {
  id: number;
  fullName: string;
  mobile: string;
  address: string;
  openingBalance: number;
  totalCredit: number;
  totalPaid: number;
  outstandingBalance: number;
  lastPaymentDate: string | null;
  notes: string;
  isActive: boolean;
  createdAt: string;
}

export interface CustomerSummary {
  totalCustomers: number;
  totalOutstandingUdhaar: number;
}

export interface CreditTransaction {
  id: number;
  customerId: number;
  transactionType: string;
  amount: number;
  paymentMode: string;
  description: string;
  saleId: number | null;
  transactionDate: string;
  isEdited: boolean;
  editedReason: string;
  previousAmount: number | null;
}

export interface SaleItem {
  id: number;
  saleId: number;
  productId: number;
  productNameSnapshot: string;
  unitSnapshot: string;
  quantity: number;
  unitPrice: number;
  originalUnitPrice?: number;
  isPriceOverridden?: boolean;
  overrideReason?: string;
  lineTotal: number;
}

export interface SalePayment {
  id: number;
  saleId: number;
  paymentMethod: 'cash' | 'upi' | 'credit';
  amount: number;
  reference: string;
  paymentDate: string;
  isReversed: boolean;
}

export interface SaleRefundItem {
  id: number;
  refundId: number;
  saleItemId: number | null;
  productId: number;
  quantity: number;
  restockAccepted: boolean;
}

export interface SaleRefund {
  id: number;
  saleId: number;
  amount: number;
  paymentMethod: 'cash' | 'upi';
  refundDate: string;
  reference: string;
  reason: string;
  items?: SaleRefundItem[];
}

export interface Sale {
  id: number;
  invoiceNumber: string;
  customerId: number | null;
  customerName: string;
  customerMobile: string;
  subtotal: number;
  discountAmount: number;
  totalAmount: number;
  paymentMethod: 'cash' | 'upi' | 'credit' | 'split';
  amountPaid: number;
  refundedAmount?: number;
  status: 'completed' | 'partially_refunded' | 'refunded' | 'cancelled';
  notes: string;
  saleDate: string;
  cancelReason?: string;
  items: SaleItem[];
  payments?: SalePayment[];
  refunds?: SaleRefund[];
}

export interface SupplierPayment {
  id: number;
  supplierId: number;
  purchaseId: number;
  purchaseNumber?: string;
  amount: number;
  paymentMethod: 'cash' | 'upi' | 'bank_transfer' | 'cheque';
  paymentDate: string;
  reference: string;
  description: string;
}

export interface Supplier {
  id: number;
  name: string;
  phone: string;
  address: string;
  notes: string;
  productCount: number;
  productsSupplied: Array<{ id: number; name: string; stockQuantity: number; unit: string }>;
  purchaseCount: number;
  totalPurchased: number;
  totalPaid: number;
  outstandingPayable: number;
  payments?: SupplierPayment[];
}

export interface PurchaseItem {
  id: number;
  productId: number;
  productNameSnapshot: string;
  quantity: number;
  purchasePrice: number;
  lineTotal: number;
}

export interface Purchase {
  id: number;
  purchaseNumber: string;
  supplierId: number;
  supplierName: string;
  totalAmount: number;
  amountPaid: number;
  balanceDue: number;
  paymentStatus: 'paid' | 'partial' | 'unpaid';
  status: 'confirmed' | 'draft';
  notes: string;
  purchaseDate: string;
  items: PurchaseItem[];
  payments?: SupplierPayment[];
}

export interface Expense {
  id: number;
  category: string;
  amount: number;
  paymentMode: 'cash' | 'upi';
  description: string;
  expenseDate: string;
}

export interface CloudBackupStatus {
  provider: 'Supabase Storage';
  configured: boolean;
  connected: boolean;
  status: 'connected' | 'not_configured' | 'error';
  bucket: string;
  isPrivate: boolean | null;
  cloudBackupCount: number | null;
  fileSizeLimitBytes?: number | null;
  message: string;
  checkedAt: string;
}

export interface BackupLog {
  id: number;
  backupType: string;
  status: string;
  fileName: string;
  checksumSha256: string;
  sizeBytes: number;
  rowCounts: Record<string, number>;
  retentionDays: number;
  errorMessage?: string;
  deletionState?: string;
  triggeredByEmail?: string;
  notes?: string;
  createdAt: string;
  storageProvider?: 'supabase' | 'local';
  storageLocation?: 'supabase+local' | 'supabase' | 'local' | 'missing';
  localAvailable?: boolean;
  cloudAvailable?: boolean;
  cloudBucket?: string | null;
  cloudSizeBytes?: number | null;
  cloudUploaded?: boolean;
  cloudSizeVerified?: boolean;
  cloudChecksumVerified?: boolean;
  cloudVerificationStatus?:
    | 'checksum_verified'
    | 'size_verified'
    | 'uploaded'
    | 'local_only'
    | 'failed';
}

export interface ScheduledBackupAlert {
  hasActiveFailure: boolean;
  failedAt: string | null;
  status: string | null;
  reason: string | null;
  localBackupRetained: boolean;
  lastFailureId: number | null;
  lastScheduledSuccessAt: string | null;
  lastBackupSuccessAt: string | null;
}

export interface DailyCashClosing {
  id: number;
  closingDate: string;
  cashSales: number;
  udhaarCashCollected: number;
  cashRefunds?: number;
  upiRefunds?: number;
  cashExpenses: number;
  cashSupplierPayments: number;
  expectedCash: number;
  countedCash: number;
  variance: number;
  expectedUpi: number;
  notes: string;
  createdAt: string;
}
