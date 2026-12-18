import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';
import type { Db } from './tenant';

/**
 * Application connection. DATABASE_URL must point at the signal_app role
 * (NOSUPERUSER, NOBYPASSRLS) so Row Level Security is enforced.
 *
 * Pool size: opts.max (the worker derives it from DB_POOL_MAX), else DB_POOL_MAX, else 10.
 * PGLITE=1 always uses one connection (PGlite serves only one).
 */
export function createDb(url: string, opts: { max?: number } = {}): { db: Db; close: () => Promise<void> } {
  const envMax = Math.floor(Number(process.env.DB_POOL_MAX));
  const client = postgres(url, {
    max: process.env.PGLITE ? 1 : opts.max ?? (envMax > 0 ? Math.min(envMax, 200) : 10),
    idle_timeout: 30,
    connect_timeout: 10,
    prepare: !process.env.PGLITE,
  });
  const db = drizzle(client, { schema }) as unknown as Db;
  acceptDates(client);
  return { db, close: () => client.end({ timeout: 5 }) };
}

/**
 * Drizzle turns off postgres-js's date serializers (it formats its own columns as strings), so a
 * JavaScript Date passed into a raw sql`` query would fail on real PostgreSQL. Call after drizzle().
 */
export function acceptDates(client: postgres.Sql): void {
  const toIso = (v: unknown) => (v instanceof Date ? v.toISOString() : v);
  for (const t of ['1082', '1083', '1114', '1184', '1182', '1185', '1115']) {
    (client.options.serializers as Record<string, (v: unknown) => unknown>)[t] = toIso;
  }
}
