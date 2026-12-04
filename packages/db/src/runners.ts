import type { PGlite } from '@electric-sql/pglite';
import type { Sql } from 'postgres';
import type { SqlRunner } from './migrate';

export function pgliteRunner(pg: PGlite): SqlRunner {
  return {
    exec: async (s) => {
      await pg.exec(s);
    },
    query: async <R>(text: string, params?: unknown[]) => (await pg.query<R>(text, params)).rows,
  };
}

export function postgresRunner(client: Sql): SqlRunner {
  return {
    exec: async (s) => {
      await client.unsafe(s);
    },
    query: async <R>(text: string, params?: unknown[]) =>
      (await client.unsafe(text, (params ?? []) as never[])) as unknown as R[],
  };
}

/** Multi-row INSERT in chunks, fully parameterised. Table/column names are code constants. */
export async function insertMany(
  run: SqlRunner,
  table: string,
  cols: readonly string[],
  rows: readonly unknown[][],
  chunk = 400,
): Promise<void> {
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const params: unknown[] = [];
    const values = part
      .map((r) => `(${r.map((v) => (params.push(v), `$${params.length}`)).join(',')})`)
      .join(',');
    await run.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES ${values}`, params);
  }
}
