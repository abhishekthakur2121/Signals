import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OPTIONAL_PERFORMANCE_INDEXES, PERFORMANCE_INDEXES } from '../src/schema';
import { freshDb } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
beforeAll(async () => { env = await freshDb(); }, 60_000);
afterAll(() => env.pg.close());

describe('0008_performance indexes', () => {
  it('creates every index listed in schema.ts, on the table it says', async () => {
    const { rows } = await env.pg.query<{ tablename: string; indexname: string }>(
      `SELECT tablename, indexname FROM pg_indexes WHERE schemaname = 'public'`);
    const have = new Set(rows.map((r) => `${r.tablename}.${r.indexname}`));
    for (const i of PERFORMANCE_INDEXES) expect(have, i.name).toContain(`${i.table}.${i.name}`);
  });

  it('lists in schema.ts every index the migration creates (no drift)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { MIGRATIONS_DIR } = await import('../src/migrate');
    const text = readFileSync(join(MIGRATIONS_DIR, '0008_performance.sql'), 'utf8');
    const names = [...text.matchAll(/INDEX IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
    const listed = [...PERFORMANCE_INDEXES, ...OPTIONAL_PERFORMANCE_INDEXES].map((i) => i.name);
    expect(names.sort()).toEqual(listed.sort());
  });

  it('indexes on partitioned raw_events reach new monthly partitions', async () => {
    await env.pg.query(`SELECT ensure_raw_events_partition(date_trunc('month', now() + interval '2 months')::date)`);
    const { rows } = await env.pg.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM pg_indexes
      WHERE tablename LIKE 'raw_events_2%' AND (indexdef LIKE '%(ip, occurred_at)%' OR indexdef LIKE '%(link_id)%')`);
    expect(rows[0]!.n).toBeGreaterThanOrEqual(2);
  });

  it('migrates cleanly without pg_trgm (search falls back to a scan)', async () => {
    const { rows } = await env.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'pg_trgm'`);
    const { rows: idx } = await env.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'contacts_search_trgm_idx'`);
    expect(idx[0]!.n).toBe(rows[0]!.n); // index exists exactly when the extension does
  });
});
