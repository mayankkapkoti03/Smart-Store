import 'dotenv/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const DEFAULT_PG_POOL_MAX = 5;
export const DEFAULT_PG_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_PG_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_PG_STATEMENT_TIMEOUT_MS = 30_000;

function resolveConfiguredPoolMax(): number {
  const raw = (process.env['PG_POOL_MAX'] ?? '').trim();
  if (!raw) return DEFAULT_PG_POOL_MAX;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
    return DEFAULT_PG_POOL_MAX;
  }
  return parsed;
}

export function buildPostgresPoolConfig(overrides?: {
  pgSchema?: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  statementTimeoutMs?: number;
}): PoolConfig {
  const pgSchema = (overrides?.pgSchema ?? process.env['PG_SEARCH_SCHEMA'])?.trim();
  if (pgSchema && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(pgSchema)) {
    throw new Error(`Invalid PG_SEARCH_SCHEMA identifier: ${pgSchema}`);
  }

  const startupOptions = pgSchema
    ? `-c search_path=${pgSchema} -c TimeZone=UTC`
    : '-c TimeZone=UTC';

  return {
    host: process.env['SQL_HOST'],
    user: process.env['SQL_USER'],
    password: process.env['SQL_PASSWORD'],
    database: process.env['SQL_DB_NAME'],
    // Default 5 connections/instance keeps Cloud Run scaling well within Cloud SQL max_connections=50.
    max: overrides?.max ?? resolveConfiguredPoolMax(),
    idleTimeoutMillis: overrides?.idleTimeoutMillis ?? DEFAULT_PG_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: overrides?.connectionTimeoutMillis ?? DEFAULT_PG_CONNECTION_TIMEOUT_MS,
    statement_timeout: overrides?.statementTimeoutMs ?? DEFAULT_PG_STATEMENT_TIMEOUT_MS,
    options: startupOptions,
    onConnect: async (client) => {
      await client.query("SET TIME ZONE 'UTC'");
    },
  };
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildPostgresPoolConfig());

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

const pool = createPool();
export { pool };
export const db = drizzle(pool, { schema });
