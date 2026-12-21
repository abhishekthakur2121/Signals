import { rowsOf, type Tx } from '@signal/db';
import { sql, type SQL } from 'drizzle-orm';

/**
 * Keyset (cursor) pagination for the big lists. Pages are 50 rows; a page is found by "rows after
 * this key" on an index, so page 2,000 costs the same as page 1 (OFFSET would read every row before it).
 *
 * Cursors are the sort key of the first or last row on the page, base64url-encoded JSON. They are
 * validated against the expected column kinds before use and only ever travel as bound parameters.
 */
export const PAGE_SIZE = 50;
/** Counts stop at this many rows; beyond it the planner's estimate is shown ("about 120,000"). */
export const COUNT_CAP = 10_000;

export type KeyKind = 'ts' | 'uuid' | 'int' | 'bool';
export type KeyValue = string | number | boolean;
export type Dir = 'next' | 'prev';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Postgres timestamptz text output (e.g. 2026-12-15 10:04:05.123456+00) or ISO 8601.
const TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;

export function encodeCursor(values: readonly KeyValue[]): string {
  return Buffer.from(JSON.stringify(values), 'utf8').toString('base64url');
}

/** Returns the key values, or null if the cursor is missing, malformed or of the wrong shape. */
export function decodeCursor(cursor: string | undefined | null, kinds: readonly KeyKind[]): KeyValue[] | null {
  if (!cursor || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  let v: unknown;
  try { v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { return null; }
  if (!Array.isArray(v) || v.length !== kinds.length) return null;
  for (let i = 0; i < kinds.length; i++) {
    const x = v[i], k = kinds[i];
    const ok = k === 'ts' ? typeof x === 'string' && TS.test(x)
      : k === 'uuid' ? typeof x === 'string' && UUID.test(x)
      : k === 'int' ? Number.isSafeInteger(x)
      : typeof x === 'boolean';
    if (!ok) return null;
  }
  return v as KeyValue[];
}

const CAST: Record<KeyKind, string> = { ts: 'timestamptz', uuid: 'uuid', int: 'int', bool: 'boolean' };

/**
 * WHERE and ORDER BY for a list sorted by `cols`, all descending (newest/highest first).
 * 'next' reads rows after the cursor; 'prev' reads the rows before it in reverse, which
 * finishPage() puts back in display order.
 */
export function keyset(cols: readonly SQL[], kinds: readonly KeyKind[], cursor: KeyValue[] | null, dir: Dir) {
  const back = dir === 'prev' && cursor !== null;
  const order = sql.join(cols.map((c) => sql`${c} ${sql.raw(back ? 'ASC' : 'DESC')}`), sql`, `);
  if (!cursor) return { where: sql`TRUE`, order, back };
  const vals = sql.join(cursor.map((v, i) => sql`${v}::${sql.raw(CAST[kinds[i]!])}`), sql`, `);
  return { where: sql`(${sql.join([...cols], sql`, `)}) ${sql.raw(back ? '>' : '<')} (${vals})`, order, back };
}

export interface Page<T> { rows: T[]; next: string | null; prev: string | null }

/** Trims the extra look-ahead row, restores display order and builds the neighbour cursors. */
export function finishPage<T>(fetched: T[], limit: number, cursor: KeyValue[] | null, dir: Dir, keyOf: (r: T) => KeyValue[]): Page<T> {
  const more = fetched.length > limit;
  const rows = fetched.slice(0, limit);
  const back = dir === 'prev' && cursor !== null;
  if (back) rows.reverse();
  const first = rows[0], last = rows.at(-1);
  return {
    rows,
    next: last && (back || more) ? encodeCursor(keyOf(last)) : null,
    prev: first && (back ? more : cursor !== null) ? encodeCursor(keyOf(first)) : null,
  };
}

export interface Count { n: number; exact: boolean }

/**
 * Cheap total: exact up to COUNT_CAP (an index-only count of at most 10,001 rows), otherwise the
 * planner's row estimate for the same query. `from` is the FROM ... WHERE ... part of the list query.
 */
export async function countCapped(tx: Tx, from: SQL, cap = COUNT_CAP): Promise<Count> {
  const [r] = rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM (SELECT 1 ${from} LIMIT ${cap + 1}) s`));
  const n = r?.n ?? 0;
  if (n <= cap) return { n, exact: true };
  const plan = rowsOf<Record<string, unknown>>(await tx.execute(sql`EXPLAIN (FORMAT JSON) SELECT 1 ${from}`));
  const est = planRows(plan[0] ? Object.values(plan[0])[0] : null);
  return { n: Math.max(est ?? 0, cap + 1), exact: false };
}

function planRows(v: unknown): number | null {
  const j = typeof v === 'string' ? JSON.parse(v) : v;
  const rows = Array.isArray(j) ? (j[0] as { Plan?: { 'Plan Rows'?: number } })?.Plan?.['Plan Rows'] : null;
  return typeof rows === 'number' ? Math.round(rows) : null;
}

/** "1,234" or "about 120,000" (rounded to 2 significant figures). */
export function fmtCount(c: Count): string {
  if (c.exact) return c.n.toLocaleString('en-GB');
  const mag = 10 ** Math.max(0, Math.floor(Math.log10(c.n)) - 1);
  return `about ${(Math.round(c.n / mag) * mag).toLocaleString('en-GB')}`;
}

/** Short form for tab chips: "1,234" or "10,000+". */
export function fmtTab(c: Count | undefined, cap = COUNT_CAP): string {
  if (!c) return '0';
  return c.exact ? c.n.toLocaleString('en-GB') : `${cap.toLocaleString('en-GB')}+`;
}

/** LIKE pattern for a substring search, with the user's % _ \ escaped. */
export const likePattern = (q: string | undefined | null) => (q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null);

/** Query string for a list page: keeps the filters, drops empty values. */
export function pageHref(path: string, params: Record<string, string | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `${path}?${s}` : path;
}
