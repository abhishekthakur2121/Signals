import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate, type SqlRunner } from '../src/migrate';
import * as schema from '../src/schema';
import type { Db } from '../src/tenant';

export function pgliteRunner(pg: PGlite): SqlRunner {
  return {
    exec: async (s) => {
      await pg.exec(s);
    },
    query: async <R>(text: string, params?: unknown[]) => (await pg.query<R>(text, params)).rows,
  };
}

/** Fresh in-memory Postgres with migrations applied. Superuser session (postgres). */
export async function freshDb() {
  const pg = new PGlite();
  await migrate(pgliteRunner(pg));
  const db = drizzle(pg, { schema }) as unknown as Db;
  return { pg, db };
}

/** Switch the single PGlite session to the RLS-restricted application role. */
export async function asApp(pg: PGlite) {
  await pg.exec('SET ROLE signal_app');
}
export async function asOwner(pg: PGlite) {
  await pg.exec('RESET ROLE');
}

/** Drizzle wraps driver errors ("Failed query: ..."); return the underlying Postgres message. */
export async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { message?: string; cause?: { message?: string } };
    return `${err.cause?.message ?? ''} ${err.message ?? ''}`;
  }
  return 'NO ERROR';
}
