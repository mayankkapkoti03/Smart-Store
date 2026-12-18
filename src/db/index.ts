import 'dotenv/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export function buildPostgresPoolConfig(overrides?: {
  pgSchema?: string;
  max?: number;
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
    max: overrides?.max ?? 15,
    connectionTimeoutMillis: 15000,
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
