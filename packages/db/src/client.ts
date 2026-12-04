import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';
import type { Db } from './tenant';

/**
 * Application connection. DATABASE_URL must point at the signal_app role
 * (NOSUPERUSER, NOBYPASSRLS) so Row Level Security is enforced.
 */
export function createDb(url: string, opts: { max?: number } = {}): { db: Db; close: () => Promise<void> } {
  const client = postgres(url, {
    max: opts.max ?? (process.env.PGLITE ? 1 : 10),
    idle_timeout: 30,
    connect_timeout: 10,
    prepare: !process.env.PGLITE,
  });
  const db = drizzle(client, { schema }) as unknown as Db;
  return { db, close: () => client.end({ timeout: 5 }) };
}
