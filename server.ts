import type { Server } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { createServer as createViteServer } from 'vite';
import { pool } from './src/db/index.ts';
import dashboardRouter from './src/server/routes/dashboard.ts';
import inventoryRouter from './src/server/routes/inventory.ts';
import customersRouter from './src/server/routes/customers.ts';
import remindersRouter from './src/server/routes/reminders.ts';
import salesRouter from './src/server/routes/sales.ts';
import purchasesRouter from './src/server/routes/purchases.ts';
import expensesRouter from './src/server/routes/expenses.ts';
import reportsRouter from './src/server/routes/reports.ts';
import settingsRouter from './src/server/routes/settings.ts';
import { HttpError } from './src/server/helpers.ts';
import {
  startScheduledBackupLoop,
  stopScheduledBackupLoop,
} from './src/server/services/backupService.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type TrustProxySetting = boolean | number | string | string[];

export interface CreateApiAppOptions {
  allowedOrigins?: string[];
  trustProxy?: TrustProxySetting;
  rateLimitWindowMs?: number;
  generalRateLimitMax?: number;
  expensiveRateLimitMax?: number;
  bootstrapRateLimitMax?: number;
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function parsePositiveIntEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  const normalized = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  return normalized === '127.0.0.1' || normalized === '::1';
}

function parseForwardedForIp(headerValue: string | string[] | undefined, hops = 1): string | null {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  if (!raw || typeof raw !== 'string') return null;

  const entries = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (entries.length === 0) return null;

  const targetIndex = Math.max(0, entries.length - Math.max(1, hops));
  const entry = entries[targetIndex];
  const match = /(?:^|;)\s*for=([^;]+)/i.exec(entry);
  if (!match) return null;

  let value = match[1].trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1).trim();
  }
  if (!value || value.startsWith('_') || value.toLowerCase() === 'unknown') {
    return null;
  }

  if (value.startsWith('[')) {
    const endBracket = value.indexOf(']');
    if (endBracket <= 1) return null;
    value = value.slice(1, endBracket);
  } else if (net.isIP(value) === 0) {
    const colonIdx = value.lastIndexOf(':');
    if (colonIdx > 0 && /^\d+$/.test(value.slice(colonIdx + 1))) {
      value = value.slice(0, colonIdx);
    }
  }

  return net.isIP(value) !== 0 ? value : null;
}

export function resolveTrustProxy(override?: TrustProxySetting): TrustProxySetting {
  if (override !== undefined) return override;

  const isProd = process.env['NODE_ENV'] === 'production';
  const isTest = process.env['NODE_ENV'] === 'test';
  const hasCloudReverseProxy =
    !isTest &&
    (Boolean(process.env['GOOGLE_RUNTIME']?.trim()) ||
      Boolean(process.env['K_SERVICE']?.trim()) ||
      /^https:\/\//i.test((process.env['APP_URL'] ?? '').trim()));
  const defaultTrustProxy: TrustProxySetting = isProd || hasCloudReverseProxy ? 1 : 'loopback';

  const raw = process.env['TRUST_PROXY']?.trim();
  if (!raw || raw.toLowerCase() === 'auto') {
    return defaultTrustProxy;
  }
  const lower = raw.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'off') {
    return false;
  }
  // Never blindly trust all forwarded headers ('true'), which allows IP spoofing
  if (lower === 'true') {
    return defaultTrustProxy;
  }
  if (lower === 'loopback' || lower === 'linklocal' || lower === 'uniquelocal') {
    return lower;
  }
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    if (Number.isInteger(hops) && hops >= 0 && hops <= 10) {
      return hops;
    }
  }
  const entries = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : defaultTrustProxy;
}

export function buildAllowedOriginSet(extraOrigins: string[] = []): Set<string> {
  const allowed = new Set<string>();
  const port = Number(process.env['PORT']) || 3000;
  const isProd = process.env['NODE_ENV'] === 'production';

  const candidates = [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    ...(isProd ? [] : ['http://localhost:5173', 'http://127.0.0.1:5173']),
  ];

  const appUrl = process.env['APP_URL'];
  if (appUrl) {
    candidates.push(appUrl);
  }

  for (const envKey of ['CORS_ALLOWED_ORIGINS', 'ALLOWED_ORIGINS'] as const) {
    const rawList = process.env[envKey];
    if (rawList) {
      for (const item of rawList.split(',')) {
        candidates.push(item);
      }
    }
  }

  for (const item of extraOrigins) {
    candidates.push(item);
  }

  for (const candidate of candidates) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  return allowed;
}

export function createApiApp(options: CreateApiAppOptions = {}) {
  const app = express();
  const isProd = process.env['NODE_ENV'] === 'production';
  const trustProxySetting = resolveTrustProxy(options.trustProxy);
  app.set('trust proxy', trustProxySetting);

  const allowedOrigins = buildAllowedOriginSet(options.allowedOrigins);

  app.use(
    helmet({
      // Preserve Firebase Auth signInWithPopup flow while still isolating cross-origin contexts
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginEmbedderPolicy: false,
      // AI Studio renders the preview app in an iframe; restrict framing via CSP frame-ancestors instead
      xFrameOptions: false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: isProd ? { maxAge: 15552000, includeSubDomains: true } : false,
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          baseUri: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'self'", 'https://aistudio.google.com', 'https://*.google.com'],
          scriptSrc: isProd
            ? ["'self'", 'https://apis.google.com', 'https://www.gstatic.com']
            : ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https://apis.google.com', 'https://www.gstatic.com'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          frameSrc: ["'self'", 'https://*.firebaseapp.com', 'https://accounts.google.com'],
          connectSrc: [
            "'self'",
            'https://identitytoolkit.googleapis.com',
            'https://securetoken.googleapis.com',
            'https://www.googleapis.com',
            'https://apis.google.com',
            'https://*.firebaseio.com',
            'https://*.cloudfunctions.net',
            ...(isProd ? [] : ['ws:', 'wss:']),
          ],
        },
      },
    })
  );

  app.use(
    cors({
      origin(origin, callback) {
        // Allow same-origin / server-to-server / health check requests with no Origin header
        if (!origin) {
          callback(null, true);
          return;
        }
        const normalized = normalizeOrigin(origin);
        if (normalized && allowedOrigins.has(normalized)) {
          callback(null, true);
          return;
        }
        callback(
          new HttpError(403, 'Cross-origin request blocked by CORS policy', 'CORS_FORBIDDEN')
        );
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })
  );

  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'Coco Smart Store' });
  });

  const windowMs = options.rateLimitWindowMs ?? 15 * 60 * 1000;
  const generalMax =
    options.generalRateLimitMax ?? parsePositiveIntEnv('API_RATE_LIMIT_MAX', 600);
  const expensiveMax =
    options.expensiveRateLimitMax ?? parsePositiveIntEnv('EXPENSIVE_API_RATE_LIMIT_MAX', 30);
  const bootstrapMax =
    options.bootstrapRateLimitMax ?? parsePositiveIntEnv('BOOTSTRAP_RATE_LIMIT_MAX', 5);

  const resolveClientIpKey = (req: express.Request): string => {
    const socketIp = req.socket?.remoteAddress;
    let clientIp = req.ip || socketIp || '127.0.0.1';

    // When Express did not already unwrap X-Forwarded-For, safely inspect RFC 7239 Forwarded
    // ONLY if trust proxy is explicitly enabled for this hop (never when trustProxy === false).
    if (trustProxySetting !== false && clientIp === socketIp && req.headers['forwarded']) {
      const canTrustForwarded =
        (typeof trustProxySetting === 'number' && trustProxySetting >= 1) ||
        (trustProxySetting === 'loopback' && isLoopbackIp(socketIp));
      if (canTrustForwarded) {
        const hops = typeof trustProxySetting === 'number' ? trustProxySetting : 1;
        const forwardedIp = parseForwardedForIp(req.headers['forwarded'], hops);
        if (forwardedIp) {
          clientIp = forwardedIp;
        }
      }
    }

    return ipKeyGenerator(clientIp, 56);
  };

  const createLimiter = (max: number, message: string, skip?: (req: express.Request) => boolean) =>
    rateLimit({
      windowMs,
      max,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: resolveClientIpKey,
      skip,
      handler: (_req, res) => {
        res.status(429).json({ error: message, code: 'RATE_LIMITED' });
      },
    });

  const generalApiLimiter = createLimiter(
    generalMax,
    'Too many API requests. Please slow down and try again shortly.',
    (req) => req.path === '/health'
  );
  const expensiveApiLimiter = createLimiter(
    expensiveMax,
    'Too many report or backup requests. Please wait a few minutes and try again.'
  );
  const bootstrapAdminLimiter = createLimiter(
    bootstrapMax,
    'Too many admin bootstrap attempts. Please wait 15 minutes before retrying.'
  );

  app.use('/api', generalApiLimiter);
  app.post('/api/bootstrap-admin', bootstrapAdminLimiter);
  app.use(['/api/reports', '/api/backups', '/api/backup', '/api/seed-sample-data'], expensiveApiLimiter);

  app.use('/api/dashboard', dashboardRouter);
  app.use('/api', inventoryRouter);
  app.use('/api/customers', customersRouter);
  app.use('/api/reminders', remindersRouter);
  app.use('/api/sales', salesRouter);
  app.use('/api', purchasesRouter);
  app.use('/api/expenses', expensesRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api', settingsRouter);

  // Return JSON 404 for unknown /api/* routes so they never fall through to the SPA HTML fallback.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found', code: 'API_NOT_FOUND' });
  });

  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (err instanceof HttpError) {
        res.status(err.status).json({
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
        });
        return;
      }
      if (
        err instanceof SyntaxError &&
        'status' in err &&
        (err as SyntaxError & { status?: unknown }).status === 400
      ) {
        res.status(400).json({ error: 'Invalid JSON request body' });
        return;
      }
      console.error('Unhandled API middleware error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  );

  return app;
}


export function isScheduledBackupsDisabled(): boolean {
  return (process.env['DISABLE_SCHEDULED_BACKUPS'] ?? '').trim().toLowerCase() === 'true';
}

export function maybeStartScheduledBackupLoop(
  starter: () => unknown = startScheduledBackupLoop
): boolean {
  if (isScheduledBackupsDisabled()) {
    console.log(
      'Scheduled backups and startup deletion recovery are disabled (DISABLE_SCHEDULED_BACKUPS=true).'
    );
    return false;
  }
  starter();
  return true;
}

export interface GracefulShutdownOptions {
  server: Pick<Server, 'close'> & {
    closeIdleConnections?: () => void;
    closeAllConnections?: () => void;
  };
  closePool?: () => Promise<void>;
  stopBackgroundTasks?: () => void;
  timeoutMs?: number;
  exit?: (code: number) => void;
  logger?: Pick<typeof console, 'log' | 'error'>;
}

export function createGracefulShutdownHandler(
  options: GracefulShutdownOptions
): (signal: string) => Promise<void> {
  const {
    server,
    closePool = () => pool.end(),
    stopBackgroundTasks = stopScheduledBackupLoop,
    timeoutMs = 10_000,
    exit,
    logger = console,
  } = options;

  let shutdownPromise: Promise<void> | null = null;

  return (signal: string): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      let exitCode = 0;
      logger.log(`Received ${signal}. Starting graceful shutdown...`);

      // Stop recurring scheduler timer only; never trigger backup/restore/delete/prune during shutdown.
      try {
        stopBackgroundTasks();
      } catch (err) {
        logger.error('Error stopping background tasks during shutdown:', err);
        exitCode = 1;
      }

      let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
      let idleSweepTimer: ReturnType<typeof setInterval> | null = null;
      try {
        await new Promise<void>((resolve, reject) => {
          forceCloseTimer = setTimeout(() => {
            logger.error(
              `Graceful HTTP drain exceeded ${timeoutMs}ms; closing remaining connections.`
            );
            exitCode = 1;
            server.closeAllConnections?.();
            resolve();
          }, timeoutMs);
          if (typeof forceCloseTimer.unref === 'function') {
            forceCloseTimer.unref();
          }

          server.close((err) => {
            if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
              reject(err);
              return;
            }
            resolve();
          });

          // Close idle keep-alive sockets immediately and re-sweep so sockets that become idle
          // after an in-flight HTTP/1.1 response finishes do not stall server.close().
          server.closeIdleConnections?.();
          if (typeof server.closeIdleConnections === 'function') {
            idleSweepTimer = setInterval(() => {
              server.closeIdleConnections?.();
            }, 50);
            if (typeof idleSweepTimer.unref === 'function') {
              idleSweepTimer.unref();
            }
          }
        });
      } catch (err) {
        logger.error('Error closing HTTP server during shutdown:', err);
        exitCode = 1;
      } finally {
        if (idleSweepTimer) {
          clearInterval(idleSweepTimer);
        }
        if (forceCloseTimer) {
          clearTimeout(forceCloseTimer);
        }
      }

      try {
        await closePool();
      } catch (err) {
        logger.error('Error closing PostgreSQL pool during shutdown:', err);
        exitCode = 1;
      }

      logger.log(`Graceful shutdown completed (exitCode=${exitCode}).`);
      if (exit) {
        exit(exitCode);
      }
    })();

    return shutdownPromise;
  };
}

async function startServer() {
  const app = createApiApp();
  const PORT = Number(process.env['PORT']) || 3000;
  const isProd = process.env['NODE_ENV'] === 'production';

  if (isProd) {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Coco Smart Store running on http://0.0.0.0:${PORT}`);
    maybeStartScheduledBackupLoop();
  });

  const shutdown = createGracefulShutdownHandler({
    server,
    exit: (code) => process.exit(code),
  });

  // Use process.on (not process.once) so duplicate signals are absorbed by the idempotency guard
  // instead of triggering Node's default abrupt termination mid-drain.
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

if (process.env['NODE_ENV'] !== 'test') {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
