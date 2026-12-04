import 'server-only';
import { createDb, type Db } from '@signal/db';
import { env } from './env';

const g = globalThis as unknown as { __signalDb?: Db };

/** Process-wide connection pool (reused across hot reloads in dev). */
export function db(): Db {
  if (!g.__signalDb) g.__signalDb = createDb(env().DATABASE_URL).db;
  return g.__signalDb;
}
