import 'server-only';
import { rowsOf, withTenant, type TenantContext } from '@signal/db';
import { sql } from 'drizzle-orm';
import type { Actor } from './auth/actor';
import { can, type Scope } from './auth/permissions';
import { db } from './db';

/**
 * Read-only audit log search. Business view: that business's entries. Group view (group admins):
 * every business plus group-level entries such as sign-ins. RLS (audit_scope) enforces the same.
 */
export interface AuditFilters { actor?: string; action?: string; from?: string; to?: string; q?: string; before?: number }

export interface AuditRow {
  id: number; at: string; action: string; entityType: string | null; entityId: string | null; metadata: Record<string, unknown>;
  ip: string | null; orgId: string | null; actorName: string | null; actorEmail: string | null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function parseAuditFilters(sp: Record<string, string | undefined>): AuditFilters {
  const t = (v: string | undefined, n: number) => v?.trim().slice(0, n) || undefined;
  const before = Number(sp.before);
  return {
    actor: t(sp.actor, 200), action: t(sp.action, 100), q: t(sp.q, 200),
    from: sp.from && DATE.test(sp.from) ? sp.from : undefined,
    to: sp.to && DATE.test(sp.to) ? sp.to : undefined,
    before: Number.isSafeInteger(before) && before > 0 ? before : undefined,
  };
}

/** Who may read the audit log for this scope. */
export function canReadAudit(actor: Actor, scope: Exclude<Scope, { kind: 'not_found' | 'denied' }>): boolean {
  return scope.kind === 'group' ? actor.groupRole === 'group_admin' : can(actor, scope.org.id, 'manage');
}
export function canExportAudit(actor: Actor, scope: Exclude<Scope, { kind: 'not_found' | 'denied' }>): boolean {
  return canReadAudit(actor, scope) && (scope.kind === 'group' ? true : can(actor, scope.org.id, 'export'));
}

export async function searchAudit(ctx: TenantContext, includeGroupRows: boolean, f: AuditFilters, limit: number) {
  const actor = f.actor ? like(f.actor) : null;
  const action = f.action ? like(f.action) : null;
  const q = f.q ? like(f.q) : null;
  return withTenant(db(), ctx, async (tx) => {
    const rows = rowsOf<{
      id: string | number; at: string; action: string; entity_type: string | null; entity_id: string | null; metadata: Record<string, unknown>;
      ip: string | null; organization_id: string | null; actor_name: string | null; actor_email: string | null;
    }>(await tx.execute(sql`
      SELECT a.id, a.at, a.action, a.entity_type, a.entity_id, a.metadata, host(a.ip) AS ip, a.organization_id,
             u.name AS actor_name, u.email AS actor_email
      FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE (a.organization_id = ANY (${`{${ctx.orgIds.join(',')}}`}::uuid[]) OR (${includeGroupRows}::boolean AND a.organization_id IS NULL))
        AND (${actor}::text IS NULL OR u.email ILIKE ${actor} OR u.name ILIKE ${actor})
        AND (${action}::text IS NULL OR a.action ILIKE ${action})
        AND (${f.from ?? null}::date IS NULL OR a.at >= (${f.from ?? null}::date)::timestamp AT TIME ZONE 'Europe/London')
        AND (${f.to ?? null}::date IS NULL OR a.at < ((${f.to ?? null}::date) + 1)::timestamp AT TIME ZONE 'Europe/London')
        AND (${q}::text IS NULL OR a.action ILIKE ${q} OR a.entity_type ILIKE ${q} OR a.entity_id ILIKE ${q}
             OR a.metadata::text ILIKE ${q} OR host(a.ip) ILIKE ${q})
        AND (${f.before ?? null}::bigint IS NULL OR a.id < ${f.before ?? null}::bigint)
      ORDER BY a.id DESC
      LIMIT ${limit + 1}`));
    const page = rows.slice(0, limit).map((r): AuditRow => ({
      id: Number(r.id), at: r.at, action: r.action, entityType: r.entity_type, entityId: r.entity_id, metadata: r.metadata ?? {},
      ip: r.ip, orgId: r.organization_id, actorName: r.actor_name, actorEmail: r.actor_email,
    }));
    return { rows: page, next: rows.length > limit ? page.at(-1)?.id ?? null : null };
  });
}

/** Distinct action names seen in scope (for the filter suggestions). */
export async function auditActions(ctx: TenantContext, includeGroupRows: boolean): Promise<string[]> {
  return withTenant(db(), ctx, async (tx) => rowsOf<{ action: string }>(await tx.execute(sql`
    SELECT DISTINCT action FROM audit_log
    WHERE organization_id = ANY (${`{${ctx.orgIds.join(',')}}`}::uuid[]) OR (${includeGroupRows}::boolean AND organization_id IS NULL)
    ORDER BY action LIMIT 200`)).map((r) => r.action));
}
