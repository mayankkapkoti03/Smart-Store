import { useEffect, useState, type FormEvent } from 'react';
import { Plus, Search, SlidersHorizontal, ArrowUpDown, Eye, Edit3, Trash2, Camera } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { PaginationMeta, Product, StockMovement, Supplier } from '../types/shop.ts';
import { formatDate, formatDateTime, formatINR, formatQty } from '../utils/format.ts';
import { BarcodeScannerModal } from '../components/BarcodeScannerModal.tsx';

const UNITS = ['piece', 'packet', 'kg', 'gram', 'litre', 'ml', 'box', 'dozen'];
const DEFAULT_CATEGORIES = [
  'Groceries & Staples',
  'Instant Food',
  'Dairy & Bakery',
  'Cooking Oil',
  'Snacks & Biscuits',
  'Beverages',
  'Home Care',
  'Personal Care',
  'General',
];

export function ProductsPage({ userRole }: { userRole: string }) {
  const [products, setProducts] = useState<Product[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sortBy, setSortBy] = useState('name');
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState<PaginationMeta>({
    page: 1,
    pageSize: 25,
    total: 0,
    totalPages: 1,
  });
  const [scannerMode, setScannerMode] = useState<'search' | 'form' | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [detailProduct, setDetailProduct] = useState<{
    product: Product;
    movements: StockMovement[];
  } | null>(null);
  const [adjustTarget, setAdjustTarget] = useState<Product | null>(null);
  const [deactivateTarget, setDeactivateTarget] = useState<Product | null>(null);
  const [deactivating, setDeactivating] = useState(false);

  // Product Form fields
  const [name, setName] = useState('');
  const [category, setCategory] = useState('Groceries & Staples');
  const [skuBarcode, setSkuBarcode] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [purchasePrice, setPurchasePrice] = useState('');
  const [sellingPrice, setSellingPrice] = useState('');
  const [stockQuantity, setStockQuantity] = useState('');
  const [unit, setUnit] = useState('packet');
  const [minStockThreshold, setMinStockThreshold] = useState('10');
  const [recommendedReorderQty, setRecommendedReorderQty] = useState('25');
  const [supplierId, setSupplierId] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [saving, setSaving] = useState(false);

  // Stock adjustment fields
  const [adjType, setAdjType] = useState<'in' | 'out'>('in');
  const [adjQty, setAdjQty] = useState('');
  const [adjNotes, setAdjNotes] = useState('');

  async function loadProducts(targetPage = page, overrideQuery?: string) {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({
        q: overrideQuery ?? search,
        category: categoryFilter,
        stockStatus: statusFilter,
        sortBy,
        page: String(targetPage),
        pageSize: '25',
      });
      const [prodRes, supRes] = await Promise.all([
        authFetch(`/api/products?${params.toString()}`),
        authFetch('/api/suppliers'),
      ]);
      const prodJson = await prodRes.json();
      if (!prodRes.ok) throw new Error(prodJson.error || 'Failed to load products');
      setProducts(prodJson.products ?? []);
      setCategories(prodJson.categories ?? []);
      if (prodJson.pagination) {
        setPagination(prodJson.pagination);
      }
      if (supRes.ok) {
        const supJson = await supRes.json();
        setSuppliers(supJson.suppliers ?? []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load products');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadProducts(page);
  }, [categoryFilter, statusFilter, sortBy, page]);

  function openCreateForm() {
    setEditingProduct(null);
    setName('');
    setCategory('Groceries & Staples');
    setSkuBarcode('');
    setImageUrl('');
    setPurchasePrice('');
    setSellingPrice('');
    setStockQuantity('0');
    setUnit('packet');
    setMinStockThreshold('10');
    setRecommendedReorderQty('25');
    setSupplierId('');
    setExpiryDate('');
    setShowForm(true);
  }

  function openEditForm(p: Product) {
    setEditingProduct(p);
    setName(p.name);
    setCategory(p.category);
    setSkuBarcode(p.skuBarcode);
    setImageUrl(p.imageUrl);
    setPurchasePrice(String(p.purchasePrice));
    setSellingPrice(String(p.sellingPrice));
    setStockQuantity(String(p.stockQuantity));
    setUnit(p.unit);
    setMinStockThreshold(String(p.minStockThreshold));
    setRecommendedReorderQty(String(p.recommendedReorderQty));
    setSupplierId(p.supplierId ? String(p.supplierId) : '');
    setExpiryDate(p.expiryDate ?? '');
    setShowForm(true);
  }

  function parseFormNumber(
    raw: string,
    label: string,
    opts: { required?: boolean; defaultValue?: number; min?: number; gtZero?: boolean } = {}
  ): number {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (opts.required || opts.defaultValue === undefined) {
        throw new Error(`${label} is required.`);
      }
      return opts.defaultValue;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new Error(`${label} must be a valid number.`);
    }
    if (opts.min !== undefined && parsed < opts.min) {
      throw new Error(`${label} cannot be less than ${opts.min}.`);
    }
    if (opts.gtZero && parsed <= 0) {
      throw new Error(`${label} must be greater than zero.`);
    }
    return parsed;
  }

  async function handleSaveProduct(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const trimmedName = name.trim();
      if (!trimmedName) {
        throw new Error('Product name is required.');
      }

      const payload = {
        name: trimmedName,
        category: category.trim(),
        skuBarcode: skuBarcode.trim(),
        imageUrl: imageUrl.trim(),
        purchasePrice: parseFormNumber(purchasePrice, 'Purchase price', {
          required: true,
          min: 0,
        }),
        sellingPrice: parseFormNumber(sellingPrice, 'Selling price', {
          required: true,
          min: 0,
          gtZero: true,
        }),
        stockQuantity: parseFormNumber(stockQuantity, 'Opening stock quantity', {
          defaultValue: 0,
          min: 0,
        }),
        unit,
        minStockThreshold: parseFormNumber(minStockThreshold, 'Minimum stock threshold', {
          defaultValue: 5,
          min: 0,
        }),
        recommendedReorderQty: parseFormNumber(recommendedReorderQty, 'Recommended reorder qty', {
          defaultValue: 20,
          gtZero: true,
        }),
        supplierId: supplierId ? Number(supplierId) : null,
        expiryDate: expiryDate || null,
      };
      const url = editingProduct ? `/api/products/${editingProduct.id}` : '/api/products';
      const method = editingProduct ? 'PUT' : 'POST';
      const res = await authFetch(url, { method, body: JSON.stringify(payload) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to save product');
      setShowForm(false);
      await loadProducts();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save product');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeactivate(p: Product) {
    setDeactivating(true);
    setError('');
    try {
      const res = await authFetch(`/api/products/${p.id}`, { method: 'DELETE' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to deactivate product');
      setDeactivateTarget(null);
      await loadProducts();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to deactivate product');
    } finally {
      setDeactivating(false);
    }
  }

  async function openDetails(id: number) {
    try {
      const res = await authFetch(`/api/products/${id}`);
      if (!res.ok) throw new Error('Failed to load product details');
      const json = await res.json();
      setDetailProduct(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load details');
    }
  }

  async function handleAdjustStock(e: FormEvent) {
    e.preventDefault();
    if (!adjustTarget) return;
    setSaving(true);
    setError('');
    try {
      const parsedQty = parseFormNumber(adjQty, 'Adjustment quantity', {
        required: true,
        gtZero: true,
      });
      const res = await authFetch(`/api/products/${adjustTarget.id}/adjust-stock`, {
        method: 'POST',
        body: JSON.stringify({
          type: adjType,
          quantity: parsedQty,
          notes: adjNotes,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to adjust stock');
      setAdjustTarget(null);
      setAdjQty('');
      setAdjNotes('');
      await loadProducts();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to adjust stock');
    } finally {
      setSaving(false);
    }
  }

  const allCategoryOptions = Array.from(new Set([...DEFAULT_CATEGORIES, ...categories])).sort();

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Products Catalog</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Manage prices, units, suppliers, expiry dates, and stock thresholds.
          </p>
        </div>
        <button
          type="button"
          onClick={openCreateForm}
          className="inline-flex items-center gap-2 px-4 py-2.5 bg-blue-900 hover:bg-blue-800 text-white text-sm font-medium rounded-lg cursor-pointer whitespace-nowrap shrink-0"
        >
          <Plus className="h-4 w-4" />
          <span>Add Product</span>
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {/* Search & Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 grid grid-cols-1 md:grid-cols-4 gap-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setPage(1);
            void loadProducts(1);
          }}
          className="flex items-center gap-1.5"
        >
          <div className="relative flex-1 flex items-center">
            <Search className="h-4 w-4 text-slate-400 absolute left-3" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name or barcode..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-700"
            />
          </div>
          <button
            type="button"
            onClick={() => setScannerMode('search')}
            title="Scan Barcode"
            className="p-2 border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 cursor-pointer shrink-0"
          >
            <Camera className="h-4 w-4" />
          </button>
        </form>

        <div className="flex items-center gap-2">
          <SlidersHorizontal className="h-4 w-4 text-slate-400 shrink-0" />
          <select
            value={categoryFilter}
            onChange={(e) => {
              setPage(1);
              setCategoryFilter(e.target.value);
            }}
            className="w-full py-2 px-3 text-sm border border-slate-200 rounded-lg bg-white"
          >
            <option value="all">All Categories</option>
            {allCategoryOptions.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>

        <select
          value={statusFilter}
          onChange={(e) => {
            setPage(1);
            setStatusFilter(e.target.value);
          }}
          className="w-full py-2 px-3 text-sm border border-slate-200 rounded-lg bg-white"
        >
          <option value="all">All Stock Levels</option>
          <option value="in_stock">Healthy Stock</option>
          <option value="low">Low Stock Warning</option>
          <option value="out">Out of Stock</option>
          <option value="expiring">Expiring Soon</option>
        </select>

        <div className="flex items-center gap-2">
          <ArrowUpDown className="h-4 w-4 text-slate-400 shrink-0" />
          <select
            value={sortBy}
            onChange={(e) => {
              setPage(1);
              setSortBy(e.target.value);
            }}
            className="w-full py-2 px-3 text-sm border border-slate-200 rounded-lg bg-white"
          >
            <option value="name">Sort: Name (A–Z)</option>
            <option value="stock_asc">Stock: Low to High</option>
            <option value="stock_desc">Stock: High to Low</option>
            <option value="price_asc">Selling Price: Low to High</option>
            <option value="price_desc">Selling Price: High to Low</option>
            <option value="updated">Recently Updated</option>
          </select>
        </div>
      </div>

      {/* Product Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading products...</div>
        ) : products.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm text-slate-600">No products match your search or filters.</p>
            <button
              type="button"
              onClick={openCreateForm}
              className="mt-3 px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
            >
              Add First Product
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs font-medium text-slate-500">
                <tr>
                  <th className="py-3 px-4">Product</th>
                  <th className="py-3 px-4">Category · Supplier</th>
                  <th className="py-3 px-4 text-right">Purchase</th>
                  <th className="py-3 px-4 text-right">Selling</th>
                  <th className="py-3 px-4 text-right">Stock</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {products.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50">
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900">{p.name}</div>
                      <div className="text-xs text-slate-500 flex items-center gap-1.5 mt-0.5">
                        {p.skuBarcode && <span className="font-mono-num">{p.skuBarcode}</span>}
                        {p.skuBarcode && p.expiryDate && <span>·</span>}
                        {p.expiryDate && (
                          <span className={p.isExpired ? 'text-rose-700 font-medium' : ''}>
                            Exp {p.expiryDate}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-600">
                      <div>{p.category}</div>
                      <div className="text-slate-400">{p.supplierName || 'No supplier'}</div>
                    </td>
                    <td className="py-3 px-4 text-right font-mono-num text-slate-600">
                      {formatINR(p.purchasePrice)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono-num font-semibold text-slate-900">
                      {formatINR(p.sellingPrice)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono-num">
                      <span className="font-semibold text-slate-900">
                        {formatQty(p.stockQuantity)}
                      </span>{' '}
                      <span className="text-xs text-slate-500">{p.unit}</span>
                      <div className="text-[11px] text-slate-400">
                        Min: {formatQty(p.minStockThreshold)}
                      </div>
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      {p.stockStatus === 'out' ? (
                        <span className="text-xs font-semibold text-rose-700">Out of Stock</span>
                      ) : p.stockStatus === 'low' ? (
                        <span className="text-xs font-semibold text-amber-700">Low Stock</span>
                      ) : (
                        <span className="text-xs font-medium text-emerald-700">In Stock</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setAdjustTarget(p);
                            setAdjType('in');
                            setAdjQty('');
                            setAdjNotes('');
                          }}
                          className="px-2.5 py-1 text-xs font-medium border border-slate-200 rounded hover:bg-slate-100 text-slate-700 cursor-pointer"
                        >
                          Stock +/-
                        </button>
                        <button
                          type="button"
                          onClick={() => void openDetails(p.id)}
                          title="View Details & History"
                          className="p-1.5 text-slate-500 hover:text-blue-800 cursor-pointer"
                        >
                          <Eye className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditForm(p)}
                          title="Edit Product"
                          className="p-1.5 text-slate-500 hover:text-blue-800 cursor-pointer"
                        >
                          <Edit3 className="h-4 w-4" />
                        </button>
                        {userRole === 'admin' && (
                          <button
                            type="button"
                            onClick={() => setDeactivateTarget(p)}
                            title="Deactivate Product"
                            className="p-1.5 text-slate-400 hover:text-rose-700 cursor-pointer"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pagination.total > 0 && (
          <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between text-xs text-slate-600">
            <span className="font-mono-num">
              Page {pagination.page} of {pagination.totalPages} · {pagination.total} products
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={pagination.page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 border border-slate-200 bg-white rounded hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={pagination.page >= pagination.totalPages}
                onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                className="px-3 py-1 border border-slate-200 bg-white rounded hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Add / Edit Product Modal */}
      {showForm && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl p-6 shadow-lg my-8">
            <h2 className="text-lg font-bold text-slate-900 mb-4">
              {editingProduct ? `Edit: ${editingProduct.name}` : 'Add New Product'}
            </h2>
            <form onSubmit={handleSaveProduct} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Product Name *
                  </label>
                  <input
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Maggi 2-Minute Noodles 70g"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Category</label>
                  <input
                    list="coco-categories"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                  <datalist id="coco-categories">
                    {allCategoryOptions.map((c) => (
                      <option key={c} value={c} />
                    ))}
                  </datalist>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Barcode / SKU (Optional)
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      value={skuBarcode}
                      onChange={(e) => setSkuBarcode(e.target.value)}
                      placeholder="8901058000290"
                      className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                    />
                    <button
                      type="button"
                      onClick={() => setScannerMode('form')}
                      title="Scan Barcode"
                      className="px-2.5 py-2 border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 cursor-pointer shrink-0"
                    >
                      <Camera className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Purchase Price (₹) *
                  </label>
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0"
                    value={purchasePrice}
                    onChange={(e) => setPurchasePrice(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Selling Price (₹) *
                  </label>
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={sellingPrice}
                    onChange={(e) => setSellingPrice(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                  />
                </div>

                {!editingProduct && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Opening Stock Quantity
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={stockQuantity}
                      onChange={(e) => setStockQuantity(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Unit</label>
                  <select
                    value={unit}
                    onChange={(e) => setUnit(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    {UNITS.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Minimum Stock Threshold
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={minStockThreshold}
                    onChange={(e) => setMinStockThreshold(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Recommended Reorder Qty
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="1"
                    value={recommendedReorderQty}
                    onChange={(e) => setRecommendedReorderQty(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Supplier</label>
                  <select
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="">No supplier assigned</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Expiry Date (Optional)
                  </label>
                  <input
                    type="date"
                    value={expiryDate}
                    onChange={(e) => setExpiryDate(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowForm(false)}
                  className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium bg-blue-900 hover:bg-blue-800 text-white rounded-lg cursor-pointer"
                >
                  {saving ? 'Saving...' : editingProduct ? 'Save Changes' : 'Create Product'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Stock Adjustment Modal */}
      {adjustTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg">
            <h2 className="text-lg font-bold text-slate-900">Adjust Stock</h2>
            <p className="text-sm text-slate-500 mt-0.5">
              {adjustTarget.name} · Current: {formatQty(adjustTarget.stockQuantity)}{' '}
              {adjustTarget.unit}
            </p>
            <form onSubmit={handleAdjustStock} className="space-y-4 mt-4">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setAdjType('in')}
                  className={`py-2 text-sm font-medium rounded-lg border cursor-pointer ${
                    adjType === 'in'
                      ? 'bg-emerald-700 text-white border-emerald-700'
                      : 'bg-white text-slate-700 border-slate-200'
                  }`}
                >
                  Increase Stock (+)
                </button>
                <button
                  type="button"
                  onClick={() => setAdjType('out')}
                  className={`py-2 text-sm font-medium rounded-lg border cursor-pointer ${
                    adjType === 'out'
                      ? 'bg-rose-700 text-white border-rose-700'
                      : 'bg-white text-slate-700 border-slate-200'
                  }`}
                >
                  Decrease Stock (-)
                </button>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Quantity ({adjustTarget.unit}) *
                </label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={adjQty}
                  onChange={(e) => setAdjQty(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Reason / Note</label>
                <input
                  value={adjNotes}
                  onChange={(e) => setAdjNotes(e.target.value)}
                  placeholder="e.g. Damaged pack, physical stock count"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAdjustTarget(null)}
                  className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium bg-blue-900 text-white rounded-lg cursor-pointer"
                >
                  {saving ? 'Updating...' : 'Apply Adjustment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Product Details & Movement History Modal */}
      {detailProduct && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl p-6 shadow-lg my-8">
            <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-4">
              <div>
                <h2 className="text-lg font-bold text-slate-900">{detailProduct.product.name}</h2>
                <div className="text-xs text-slate-500 mt-1 flex items-center gap-2 flex-wrap">
                  <span>{detailProduct.product.category}</span>
                  <span>·</span>
                  <span>Supplier: {detailProduct.product.supplierName || 'None'}</span>
                  <span>·</span>
                  <span>Added {formatDate(detailProduct.product.createdAt)}</span>
                  <span>·</span>
                  <span>Updated {formatDate(detailProduct.product.updatedAt)}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDetailProduct(null)}
                className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg text-slate-600 cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 my-4 text-sm">
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-xs text-slate-500">Purchase Price</div>
                <div className="font-bold font-mono-num mt-0.5">
                  {formatINR(detailProduct.product.purchasePrice)}
                </div>
              </div>
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-xs text-slate-500">Selling Price</div>
                <div className="font-bold font-mono-num mt-0.5">
                  {formatINR(detailProduct.product.sellingPrice)}
                </div>
              </div>
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-xs text-slate-500">Current Stock</div>
                <div className="font-bold font-mono-num mt-0.5">
                  {formatQty(detailProduct.product.stockQuantity)} {detailProduct.product.unit}
                </div>
              </div>
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-xs text-slate-500">Min Threshold</div>
                <div className="font-bold font-mono-num mt-0.5">
                  {formatQty(detailProduct.product.minStockThreshold)} {detailProduct.product.unit}
                </div>
              </div>
            </div>

            <h3 className="text-sm font-semibold text-slate-900 mb-2">Stock Movement History</h3>
            {detailProduct.movements.length === 0 ? (
              <p className="text-sm text-slate-500 py-4">No stock movements logged yet.</p>
            ) : (
              <div className="max-h-64 overflow-x-auto overflow-y-auto border border-slate-200 rounded-lg">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2 px-3 text-left">Date</th>
                      <th className="py-2 px-3 text-left">Type</th>
                      <th className="py-2 px-3 text-right">Change</th>
                      <th className="py-2 px-3 text-right">Balance</th>
                      <th className="py-2 px-3 text-left">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {detailProduct.movements.map((m) => (
                      <tr key={m.id}>
                        <td className="py-2 px-3 whitespace-nowrap">{formatDateTime(m.createdAt)}</td>
                        <td className="py-2 px-3 capitalize">
                          {m.movementType.replaceAll('_', ' ')}
                        </td>
                        <td
                          className={`py-2 px-3 text-right font-mono-num font-semibold ${
                            m.quantityChange >= 0 ? 'text-emerald-700' : 'text-rose-700'
                          }`}
                        >
                          {m.quantityChange >= 0 ? '+' : ''}
                          {formatQty(m.quantityChange)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num">
                          {formatQty(m.newStock)}
                        </td>
                        <td className="py-2 px-3 text-slate-600">{m.notes}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Deactivate Product Confirmation Modal */}
      {deactivateTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 shadow-lg space-y-4">
            <div className="space-y-1">
              <h2 className="text-lg font-bold text-slate-900">Deactivate Product</h2>
              <p className="text-sm font-medium text-slate-800">{deactivateTarget.name}</p>
              <p className="text-xs text-slate-500 font-mono-num">
                {deactivateTarget.skuBarcode ? `Barcode: ${deactivateTarget.skuBarcode} · ` : ''}
                Current Stock: {formatQty(deactivateTarget.stockQuantity)} {deactivateTarget.unit}
              </p>
            </div>
            <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs text-rose-800">
              Deactivating hides this product from POS billing and active product lists while
              preserving historical invoices and stock movement logs.
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deactivating}
                onClick={() => setDeactivateTarget(null)}
                className="px-4 py-2 text-sm border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deactivating}
                onClick={() => void handleDeactivate(deactivateTarget)}
                className="px-4 py-2 text-sm font-medium bg-rose-700 hover:bg-rose-600 disabled:opacity-60 text-white rounded-lg cursor-pointer"
              >
                {deactivating ? 'Deactivating...' : 'Deactivate Product'}
              </button>
            </div>
          </div>
        </div>
      )}

      {scannerMode && (
        <BarcodeScannerModal
          title={scannerMode === 'form' ? 'Scan Product Barcode' : 'Search by Barcode'}
          onDetected={(code) => {
            if (scannerMode === 'form') {
              setSkuBarcode(code);
            } else {
              setSearch(code);
              setPage(1);
              void loadProducts(1, code);
            }
            setScannerMode(null);
          }}
          onClose={() => setScannerMode(null)}
        />
      )}
    </div>
  );
}
