import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import dashboardRouter from './src/server/routes/dashboard.ts';
import inventoryRouter from './src/server/routes/inventory.ts';
import customersRouter from './src/server/routes/customers.ts';
import remindersRouter from './src/server/routes/reminders.ts';
import salesRouter from './src/server/routes/sales.ts';
import purchasesRouter from './src/server/routes/purchases.ts';
import expensesRouter from './src/server/routes/expenses.ts';
import reportsRouter from './src/server/routes/reports.ts';
import settingsRouter from './src/server/routes/settings.ts';
import { startScheduledBackupLoop } from './src/server/services/backupService.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createApiApp() {
  const app = express();
  app.set('trust proxy', true);
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'Coco Smart Store' });
  });

  app.use('/api/dashboard', dashboardRouter);
  app.use('/api', inventoryRouter);
  app.use('/api/customers', customersRouter);
  app.use('/api/reminders', remindersRouter);
  app.use('/api/sales', salesRouter);
  app.use('/api', purchasesRouter);
  app.use('/api/expenses', expensesRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api', settingsRouter);

  return app;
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Coco Smart Store running on http://0.0.0.0:${PORT}`);
    startScheduledBackupLoop();
  });
}

if (process.env['NODE_ENV'] !== 'test') {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
