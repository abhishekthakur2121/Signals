import { sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type * as schema from './schema';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = PgDatabase<PgQueryResultHKT, typeof schema, any>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Who is acting and on which businesses. Every tenant-scoped database access goes through
 * withTenant(), which sets the Postgres settings that the RLS policies read. A query run
 * outside withTenant() on a tenant table returns zero rows (RLS default-deny), never another
 * business's data.
 */
export interface TenantContext {
  /** Acting user, or null for system jobs (workers, tracking ingest). */
  userId: string | null;
  /** Null only for system ingest paths that write org-scoped rows and never read group-level ones. */
  groupId: string | null;
  /** Businesses this transaction may read/write. Narrow it to one org whenever possible. */
  orgIds: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function assertUuid(v: string, what: string): void {
  if (!UUID.test(v)) throw new TenantError(`Invalid ${what}`);
}

export class TenantError extends Error {
  override name = 'TenantError';
}

export async function withTenant<T>(db: Db, ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (ctx.groupId) assertUuid(ctx.groupId, 'group id');
  if (ctx.userId) assertUuid(ctx.userId, 'user id');
  for (const id of ctx.orgIds) assertUuid(id, 'organization id');
  const orgs = `{${ctx.orgIds.join(',')}}`;
  return db.transaction(async (tx) => {
    // Defence in depth: even if DATABASE_URL were misconfigured to a privileged role, tenant
    // work runs as the RLS-restricted application role for the rest of this transaction.
    await tx.execute(sql`SET LOCAL ROLE signal_app`);
    // set_config(..., true) = transaction-local; values are bound parameters, never interpolated.
    await tx.execute(
      sql`select set_config('app.org_ids', ${orgs}, true),
                 set_config('app.group_id', ${ctx.groupId ?? ''}, true),
                 set_config('app.user_id', ${ctx.userId ?? ''}, true)`,
    );
    return fn(tx);
  });
}

/** Normalises tx.execute() results across drivers (postgres-js returns an array, PGlite returns { rows }). */
export function rowsOf<R>(result: unknown): R[] {
  if (Array.isArray(result)) return result as R[];
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as R[]) : [];
}

/** Narrow a context to a single business the actor already has access to. */
export function scopeTo(ctx: TenantContext, orgId: string): TenantContext {
  if (!ctx.orgIds.includes(orgId)) throw new TenantError('No access to this business');
  return { ...ctx, orgIds: [orgId] };
}
