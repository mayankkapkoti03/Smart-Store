import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { count, eq, sql } from 'drizzle-orm';
import { adminAuth, isFirebaseAdminConfigured } from '../lib/firebase-admin.ts';
import { ADMIN_BOOTSTRAP_LOCK_KEY } from '../db/advisoryLocks.ts';
import { db } from '../db/index.ts';
import { shopSettings, users } from '../db/schema.ts';
import {
  ADMIN_PERMISSIONS,
  HttpError,
  type PermissionKey,
  type UserPermissions,
  logAudit,
  parseUserPermissions,
} from '../server/helpers.ts';

export interface DbUser {
  id: number;
  uid: string;
  email: string;
  name: string;
  role: string;
  permissions: UserPermissions;
  isActive: boolean;
}

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
  dbUser?: DbUser;
}

export interface VerifiedIdentity {
  uid: string;
  email: string;
  email_verified?: boolean;
  name?: string;
}

export type TokenVerifier = (token: string) => Promise<VerifiedIdentity>;

let customTestTokenVerifier: TokenVerifier | null = null;

const defaultTokenVerifier: TokenVerifier = async (token: string) => {
  if (!isFirebaseAdminConfigured || !adminAuth) {
    throw new HttpError(
      503,
      'Firebase authentication is not configured on the server.',
      'FIREBASE_CONFIG_ERROR'
    );
  }
  // Do NOT pass checkRevoked=true: revocation lookup requires IAM/Identity Toolkit access on the runtime service account.
  // Account deactivation is enforced directly on every request via PostgreSQL users.is_active.
  const decoded = await adminAuth.verifyIdToken(token);
  return {
    uid: decoded.uid,
    email: decoded.email ?? '',
    email_verified: decoded.email_verified,
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
  };
};

export function setTokenVerifierForTest(verifier: TokenVerifier | null): void {
  customTestTokenVerifier = verifier;
}

function toDbUser(row: typeof users.$inferSelect): DbUser {
  return {
    id: row.id,
    uid: row.uid,
    email: row.email,
    name: row.name,
    role: row.role,
    permissions: parseUserPermissions(row.role, row.permissions),
    isActive: row.isActive,
  };
}

export function assertVerifiedEmail(identity: VerifiedIdentity): string {
  const email = (identity.email ?? '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new HttpError(
      403,
      'A valid Google email address is required to access Coco Smart Store.',
      'EMAIL_NOT_VERIFIED'
    );
  }
  if (identity.email_verified !== true) {
    throw new HttpError(
      403,
      'Your email address must be verified before accessing this shop.',
      'EMAIL_NOT_VERIFIED'
    );
  }
  return email;
}

export async function resolveAuthorizedUser(identity: VerifiedIdentity): Promise<DbUser> {
  const uid = (identity.uid ?? '').trim();
  if (!uid) {
    throw new HttpError(401, 'Unauthorized: Invalid authentication identity.', 'INVALID_TOKEN');
  }
  const email = assertVerifiedEmail(identity);
  const displayName =
    typeof identity.name === 'string' && identity.name.trim()
      ? identity.name.trim()
      : email.split('@')[0] || 'Shop User';

  const existingByUid = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
  if (existingByUid.length > 0) {
    const userRow = existingByUid[0];
    if (userRow.email.toLowerCase() !== email) {
      throw new HttpError(
        403,
        'Account email mismatch detected. Contact the shop admin to update your access.',
        'EMAIL_MISMATCH'
      );
    }
    if (!userRow.isActive) {
      throw new HttpError(
        403,
        'This user account has been deactivated by the shop admin.',
        'ACCOUNT_DEACTIVATED'
      );
    }
    return toDbUser(userRow);
  }

  // Only allow linking by email if the record was explicitly created as a pending invite for this email
  const existingByEmail = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (existingByEmail.length > 0) {
    const invitedId = existingByEmail[0].id;
    const expectedPendingUid = `pending:${email}`;

    const linkedRow = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(users)
        .where(eq(users.id, invitedId))
        .for('update')
        .limit(1);

      if (!locked) {
        throw new HttpError(403, 'User invite record could not be found.', 'NOT_INVITED');
      }
      if (!locked.isActive) {
        throw new HttpError(
          403,
          'This user account has been deactivated by the shop admin.',
          'ACCOUNT_DEACTIVATED'
        );
      }
      if (locked.uid === uid) {
        return locked;
      }
      if (locked.uid !== expectedPendingUid) {
        throw new HttpError(
          403,
          'This email is already linked to a different login identity. Unauthorized account linking is blocked.',
          'ACCOUNT_LINK_CONFLICT'
        );
      }

      const [updated] = await tx
        .update(users)
        .set({
          uid,
          name: locked.name && locked.name !== email.split('@')[0] ? locked.name : displayName,
        })
        .where(eq(users.id, locked.id))
        .returning();

      await logAudit(tx, {
        userId: updated.id,
        userEmail: updated.email,
        action: 'LINK_INVITED_ACCOUNT',
        entityType: 'user',
        entityId: updated.id,
        newValues: { email: updated.email, role: updated.role },
      });
      return updated;
    });

    return toDbUser(linkedRow);
  }

  const [{ total }] = await db.select({ total: count() }).from(users);
  if (total === 0) {
    throw new HttpError(
      403,
      'Shop admin setup is required before signing in. Complete the one-time admin bootstrap first.',
      'BOOTSTRAP_REQUIRED'
    );
  }

  throw new HttpError(
    403,
    `Access denied for ${email}. Only approved family members invited by the shop admin can access Coco Smart Store.`,
    'NOT_INVITED'
  );
}

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export async function bootstrapInitialAdmin(params: {
  identity: VerifiedIdentity;
  shopName?: string;
  ownerName?: string;
  bootstrapCode?: string;
}): Promise<DbUser> {
  const email = assertVerifiedEmail(params.identity);
  const uid = (params.identity.uid ?? '').trim();
  if (!uid) {
    throw new HttpError(401, 'Unauthorized: Invalid authentication identity.', 'INVALID_TOKEN');
  }

  const envAdminEmail = (process.env['ADMIN_EMAIL'] ?? '').trim().toLowerCase();
  const envBootstrapCode = (process.env['ADMIN_BOOTSTRAP_CODE'] ?? '').trim();
  if (!envAdminEmail || !envBootstrapCode) {
    throw new HttpError(
      403,
      'Initial admin setup is disabled until both ADMIN_EMAIL and ADMIN_BOOTSTRAP_CODE are configured on the server.',
      'BOOTSTRAP_CONFIG_MISSING'
    );
  }

  if (!constantTimeEquals(email, envAdminEmail)) {
    throw new HttpError(
      403,
      'This Google account is not authorized to perform initial shop admin setup.',
      'NOT_INVITED'
    );
  }

  const provided = (params.bootstrapCode ?? '').trim();
  if (!provided || !constantTimeEquals(provided, envBootstrapCode)) {
    throw new HttpError(403, 'Invalid admin bootstrap verification code.', 'INVALID_BOOTSTRAP_CODE');
  }

  const displayName =
    (typeof params.ownerName === 'string' && params.ownerName.trim()) ||
    (typeof params.identity.name === 'string' && params.identity.name.trim()) ||
    email.split('@')[0] ||
    'Shop Owner';

  return db.transaction(async (tx) => {
    // PostgreSQL transaction-scoped advisory lock prevents concurrent first-admin creation races
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${sql.raw(String(ADMIN_BOOTSTRAP_LOCK_KEY))})`);

    const [{ total }] = await tx.select({ total: count() }).from(users);
    if (total > 0) {
      throw new HttpError(
        409,
        'Shop admin already exists. One-time admin bootstrap can only be used on an empty store.'
      );
    }

    const [createdAdmin] = await tx
      .insert(users)
      .values({
        uid,
        email,
        name: displayName,
        role: 'admin',
        permissions: JSON.stringify(ADMIN_PERMISSIONS),
        isActive: true,
      })
      .returning();

    const existingSettings = await tx.select().from(shopSettings).limit(1);
    const trimmedShopName = typeof params.shopName === 'string' ? params.shopName.trim() : '';
    if (existingSettings.length === 0) {
      await tx.insert(shopSettings).values({
        shopName: trimmedShopName || 'Coco Smart Store',
        ownerName: displayName,
        preferredReminderDay: 'Sunday',
      });
    } else if (trimmedShopName) {
      await tx
        .update(shopSettings)
        .set({ shopName: trimmedShopName, ownerName: displayName, updatedAt: new Date() })
        .where(eq(shopSettings.id, existingSettings[0].id));
    }

    await logAudit(tx, {
      userId: createdAdmin.id,
      userEmail: createdAdmin.email,
      action: 'BOOTSTRAP_ADMIN',
      entityType: 'user',
      entityId: createdAdmin.id,
      newValues: { email: createdAdmin.email, role: 'admin' },
      reason: 'Initial one-time shop admin bootstrap',
    });

    return toDbUser(createdAdmin);
  });
}

export async function verifyBearerToken(req: AuthRequest): Promise<VerifiedIdentity> {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    throw new HttpError(401, 'Unauthorized: Missing Authorization header', 'MISSING_TOKEN');
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match ? match[1].trim() : '';
  if (!token) {
    throw new HttpError(401, 'Unauthorized: Missing or malformed Bearer token', 'MISSING_TOKEN');
  }

  const verifier = customTestTokenVerifier ?? defaultTokenVerifier;
  try {
    return await verifier(token);
  } catch (error) {
    if (error instanceof HttpError) throw error;

    const fbCode = typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code
      : '';
    const fbMessage = error instanceof Error ? error.message : 'Token verification failed';

    console.error('Firebase ID token verification failed:', {
      code: fbCode || 'unknown',
      message: fbMessage,
    });

    if (fbCode === 'auth/id-token-expired') {
      throw new HttpError(
        401,
        'Your sign-in session has expired. Refreshing or signing in again is required.',
        'TOKEN_EXPIRED'
      );
    }

    if (
      fbCode === 'auth/internal-error' ||
      fbCode === 'auth/insufficient-permission' ||
      fbCode.startsWith('app/')
    ) {
      throw new HttpError(
        503,
        'Backend authentication service is temporarily unavailable or misconfigured.',
        'FIREBASE_AUTH_UNAVAILABLE'
      );
    }

    throw new HttpError(
      401,
      'Unauthorized: Invalid or expired session token. Please sign in again.',
      'INVALID_TOKEN'
    );
  }
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const identity = await verifyBearerToken(req);
    const dbUser = await resolveAuthorizedUser(identity);
    req.user = identity as unknown as DecodedIdToken;
    req.dbUser = dbUser;
    next();
  } catch (error) {
    if (error instanceof HttpError) {
      res.status(error.status).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      });
      return;
    }
    console.error('Error in requireAuth:', error);
    res.status(500).json({
      error: 'Unable to verify authentication right now. Please try again.',
      code: 'AUTH_BACKEND_ERROR',
    });
  }
};

export const requireAdmin = (req: AuthRequest, res: Response, next: NextFunction): void => {
  if (!req.dbUser) {
    res.status(401).json({ error: 'Unauthorized', code: 'MISSING_TOKEN' });
    return;
  }
  if (req.dbUser.role !== 'admin') {
    res.status(403).json({
      error: 'Admin privileges required for this action.',
      code: 'FORBIDDEN',
    });
    return;
  }
  next();
};

export const requirePermission = (permission: PermissionKey) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.dbUser) {
      res.status(401).json({ error: 'Unauthorized', code: 'MISSING_TOKEN' });
      return;
    }
    if (req.dbUser.role === 'admin' || req.dbUser.permissions[permission] === true) {
      next();
      return;
    }
    res.status(403).json({
      error: `Permission denied: "${permission}" access is required. Ask the shop admin to enable it.`,
      code: 'PERMISSION_DENIED',
    });
  };
};

export const requireAnyPermission = (...permissions: PermissionKey[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.dbUser) {
      res.status(401).json({ error: 'Unauthorized', code: 'MISSING_TOKEN' });
      return;
    }
    if (
      req.dbUser.role === 'admin' ||
      permissions.some((permission) => req.dbUser!.permissions[permission] === true)
    ) {
      next();
      return;
    }
    res.status(403).json({
      error: `Permission denied: one of [${permissions.join(', ')}] is required. Ask the shop admin to enable it.`,
      code: 'PERMISSION_DENIED',
    });
  };
};
