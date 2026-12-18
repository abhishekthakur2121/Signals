import { withTenant } from '@signal/db';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { canExportAudit, parseAuditFilters, searchAudit } from '@/lib/audit-query';
import { getActor, tenantContext } from '@/lib/auth/actor';
import { resolveScope } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { toCsv } from '@/lib/csv';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';
const MAX_ROWS = 50_000;

/** Audit log as CSV, with the same filters as the screen. Needs the export permission; the export is itself audited. */
export async function GET(req: Request) {
  const actor = await getActor();
  if (!actor) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const u = new URL(req.url);
  const biz = (u.searchParams.get('biz') ?? '').slice(0, 60);
  const scope = resolveScope(actor, biz);
  if (scope.kind === 'not_found') return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (scope.kind === 'denied' || !canExportAudit(actor, scope)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });

  const f = parseAuditFilters(Object.fromEntries(u.searchParams));
  delete f.before;
  const ctx = tenantContext(actor, scope.orgIds);
  const group = scope.kind === 'group';
  const { rows } = await searchAudit(ctx, group, f, MAX_ROWS);
  const names = new Map(actor.directory.map((b) => [b.id, b.name]));

  const csv = toCsv(
    ['id', 'at_utc', 'business', 'actor_name', 'actor_email', 'action', 'entity_type', 'entity_id', 'ip', 'details_json'],
    rows.map((r) => [r.id, new Date(r.at).toISOString(), r.orgId ? names.get(r.orgId) ?? r.orgId : 'group', r.actorName, r.actorEmail,
      r.action, r.entityType, r.entityId, r.ip, JSON.stringify(r.metadata)]),
  );

  const ip = await clientIp();
  await withTenant(db(), { ...ctx, orgIds: scope.orgIds }, (tx) => audit(tx, {
    groupId: actor.groupId, organizationId: scope.kind === 'org' ? scope.org.id : null, actorUserId: actor.userId,
    action: 'audit.exported_csv', entityType: 'audit_log',
    metadata: { rows: rows.length, truncated: rows.length >= MAX_ROWS, filters: { ...f } }, ip,
  }));

  const file = `audit-${scope.kind === 'org' ? scope.org.slug : 'group'}-${new Date().toISOString().slice(0, 10)}.csv`;
  return new NextResponse(csv, {
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' },
  });
}
