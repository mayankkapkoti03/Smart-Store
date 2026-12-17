import 'dotenv/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    const pgSchema = process.env['PG_SEARCH_SCHEMA']?.trim();
    if (pgSchema && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(pgSchema)) {
      throw new Error(`Invalid PG_SEARCH_SCHEMA identifier: ${pgSchema}`);
    }
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 15,
      connectionTimeoutMillis: 15000,
      ...(pgSchema ? { options: `-c search_path=${pgSchema}` } : {}),
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

const pool = createPool();
export { pool };
export const db = drizzle(pool, { schema });
