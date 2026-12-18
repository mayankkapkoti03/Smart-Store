# Coco Smart Store — Complete Shop Management System

A full-stack inventory, POS billing, customer credit (udhaar), supplier purchase, expense, and financial reporting application built for small family-owned retail shops in India.

## Tech Stack

- **Frontend**: React 19, TypeScript, Tailwind CSS v4, Vite, Lucide Icons
- **Backend**: Express (`server.ts`) on Node.js 22
- **Database**: PostgreSQL (Cloud SQL) with Drizzle ORM (`src/db/schema.ts`), row-level locking (`SELECT ... FOR UPDATE`), and atomic transactions
- **Authentication & Authorization**: Firebase Authentication (Google Sign-In) with server-side ID token verification (`firebase-admin`), strict invite-only family access, verified email enforcement, and granular per-user RBAC permissions

## Security Architecture

- **Invite-Only Access**: Unknown Google accounts receive HTTP `403`. Only explicitly invited family/staff emails (stored with `pending:<email>` until first sign-in) or the primary bootstrapped Shop Admin can authenticate.
- **Mandatory One-Time Admin Bootstrap**:
  - Initial admin setup (`POST /api/bootstrap-admin`) requires **both** `ADMIN_EMAIL` and `ADMIN_BOOTSTRAP_CODE` to be configured in server environment variables. If either secret is missing, bootstrap is rejected (`403`).
  - The authenticated verified Google email must match `ADMIN_EMAIL`, and the submitted bootstrap code is verified in constant time via SHA-256 + `crypto.timingSafeEqual`.
  - Protected by PostgreSQL advisory lock `pg_advisory_xact_lock(904215)` and permanently disabled once the `users` table has at least one row (`409`).
  - Bootstrap secrets are never exposed in frontend code or API responses.
- **Granular Read & Write RBAC**:
  - Every `GET` and write route enforces explicit permissions (`canBill`, `canViewSales`, `canManageInventory`, `canViewCustomers`, `canManageCustomers`, `canViewPurchases`, `canManagePurchases`, `canViewExpenses`, `canManageExpenses`, `canViewReports`, `canOverridePrice`, `canEditTransactions`).
  - `GET /api/dashboard` scopes financial totals, customer balances, transactions, and charts to the caller's granted permissions.
  - Admin role exclusively governs shop settings, user access management, database backups, and audit logs.
- **Financial, Inventory & Refund Accounting Integrity**:
  - Duplicate product IDs in POS bills and purchases are consolidated before sorted row-level locking (`FOR UPDATE`).
  - POS split payments (`Cash + UPI + Udhaar`) are recorded in `sale_payments` and server-validated to match the recalculated invoice total.
  - **Sale Cancellation / Void (`POST /api/sales/:id/cancel`)**: Voids an unrefunded bill, restores all sold stock, reverses `sale_payments`, and reverses customer udhaar credit with an audit trail.
  - **Actual Refunds (`POST /api/sales/:id/refund`)**: Records cash or UPI refund payouts (`sale_refunds` + `sale_refund_items`) linked to the original invoice with `refundDate`, `reference`, `reason`, and optional `idempotencyKey` duplicate protection. Preserves original `sale_payments` receipts, supports partial refunds without exceeding eligible cash/UPI collected, restores stock **only** when returned items have `restockAccepted: true`, and reflects refunds on their actual `refundDate` in reports and Daily Cash Closing.
  - Supplier payments are recorded in `supplier_payments` and reported by actual `payment_date`.
  - Audit logs execute inside the mutating database transaction so audit failures roll back the operation atomically.

## Database Backups & Disaster Recovery

- **Startup & 24-Hour Automated Backups**:
  - The first scheduled backup runs immediately after `server.ts` starts listening and repeats every 24 hours.
  - Duplicate jobs within the same process are prevented by an in-memory promise mutex, and multi-instance concurrency is coordinated via PostgreSQL advisory locks `pg_try_advisory_lock(904218)` (scheduled deduplication) -> `pg_advisory_lock(904217)` (backup mutation serialization) plus a 23-hour recent-backup deduplication check.
- **Checksums & Retention Safety**:
  - Every snapshot computes and stores a SHA-256 digest in `backup_logs`, logs failures if any step errors, and preserves `BACKUP_RETENTION_DAYS` (default `30`).
  - Retention pruning **never** deletes the last verified/successful backup on disk.
- **Production Persistent / Encrypted Storage**:
  - Ephemeral container storage is **not** durable across redeploys. In production:
    1. Mount a persistent, access-controlled volume and set `BACKUP_DIR=/var/backups/coco-smart-store` (never store production backups only inside container ephemeral disk), and/or replicate encrypted snapshots to a private Google Cloud Storage bucket (`BACKUP_GCS_BUCKET`, CMEK/Google-managed AES-256 encryption at rest, bucket-level IAM).
    2. Enable **Cloud SQL Automated Backups** and **Point-in-Time Recovery (PITR)** in Google Cloud SQL (`asia-south1`).
- **Safe Restoration & Disaster Recovery Runbook**:
  1. Never overwrite production blindly. Take a fresh safety snapshot (`POST /api/backups/run`) first if the database is reachable.
  2. Verify the candidate backup file's SHA-256 digest and relational integrity via **Settings → Database Backups → Verify Integrity** (`POST /api/backups/:id/verify-restore`).
  3. Restore first into an isolated staging/recovery schema (`restoreBackupIntoIsolatedSchema(payload, 'coco_restore_verify')`) or a new Cloud SQL clone instance using Cloud SQL PITR.
  4. Validate row counts (`users`, `products`, `customers`, `sales`, `saleRefunds`, `creditTransactions`, `purchases`) and daily cash closing totals before cutting traffic over.

## Local Installation, Safe Dev Bootstrap & Testing

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure `.env` safely for local development (never commit `.env` or secrets):
   - `PORT=3000`
   - `SQL_HOST`, `SQL_USER`, `SQL_PASSWORD`, `SQL_DB_NAME`
   - `SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD` (for Drizzle schema migrations and isolated test schemas)
   - Set **both** mandatory bootstrap variables before creating the very first Admin user locally:
     ```bash
     # Generate a one-time random bootstrap secret locally:
     openssl rand -hex 24
     ```
     Add to `.env`:
     ```env
     ADMIN_EMAIL=your-google-account@gmail.com
     ADMIN_BOOTSTRAP_CODE=<paste-generated-secret>
     BACKUP_RETENTION_DAYS=30
     BACKUP_DIR=./backups
     ```
     Once the initial admin account is bootstrapped, bootstrap is permanently locked (`409`), and you can optionally remove `ADMIN_BOOTSTRAP_CODE` from `.env` or leave it set.
3. Push the Drizzle PostgreSQL schema:
   ```bash
   npx drizzle-kit push --config=src/db/drizzle.config.ts --force
   ```
4. Run the automated test suite (runs against an isolated `coco_test` schema so production `public` data is never modified):
   ```bash
   npm test
   ```
5. Start the development server on port 3000:
   ```bash
   npm run dev
   ```
6. Build & start for production:
   ```bash
   npm run build
   NODE_ENV=production npm start
   ```
