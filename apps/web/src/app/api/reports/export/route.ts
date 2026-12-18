import { getSavedReport, resolveRange, withTenant } from '@signal/db';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getActor, tenantContext } from '@/lib/auth/actor';
import { resolveScope } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { parseReportParams, TABS } from '@/lib/report-params';
import { fileSlug, tableToCsv, type TableData } from '@/lib/report-tables';
import { canCompareBusinesses, canExportReports, customTable, describeFilters, loadCustomReport, loadFilterOptions, loadTab, namesOf, tablesFor } from '@/lib/reports';

export const dynamic = 'force-dynamic';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * CSV of one report table (?tab=…&table=…) or of a saved report (?report=<id>), with the same date
 * range and filters as the screen. Needs the export permission; every export is audited.
 */
export async function GET(req: Request) {
  const actor = await getActor();
  if (!actor) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const u = new URL(req.url);
  const sp = Object.fromEntries(u.searchParams);
  const biz = (sp.biz ?? '').slice(0, 60);
  const scope = resolveScope(actor, biz);
  if (scope.kind === 'not_found') return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (scope.kind === 'denied' || !canExportReports(actor, scope)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const ctx = tenantContext(actor, scope.orgIds);
  const names = namesOf(actor);
  const scopeName = scope.kind === 'org' ? scope.org.name : 'All businesses';
  const p = parseReportParams(sp);
  if (scope.kind === 'org' || (p.filters.orgId && !ctx.orgIds.includes(p.filters.orgId))) delete p.filters.orgId;

  let table: TableData | undefined;
  let title: string;
  let entity: { type: string; id: string };
  let range = p.range;
  let filters = p.filters;

  if (sp.report) {
    if (!UUID.test(sp.report)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    const rep = await withTenant(db(), ctx, (tx) => getSavedReport(tx, sp.report!));
    const belongs = rep && (scope.kind === 'org' ? rep.orgId === scope.org.id : rep.orgId === null);
    if (!rep || !belongs) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    // The URL may override the saved range (the screen's date picker); otherwise the saved one.
    range = sp.range ? p.range : resolveRange(rep.config.range.preset, rep.config.range.from, rep.config.range.to);
    filters = rep.config.filters;
    const data = await loadCustomReport(ctx, rep.config, range);
    table = customTable(rep.config, data, range);
    title = rep.name;
    entity = { type: 'saved_report', id: rep.id };
  } else {
    const tab = p.tab;
    if (tab === 'businesses' && !canCompareBusinesses(actor, scope)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    const tabCtx = tab === 'businesses' && scope.kind === 'org' ? tenantContext(actor, actor.orgIds) : ctx;
    const data = await loadTab(tabCtx, tab, p);
    table = tablesFor(tab, data, p, names, scope.kind === 'group', biz).find((t) => t.id === sp.table);
    if (!table) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    title = `${TABS.find((t) => t.key === tab)!.label} – ${table.title}`;
    entity = { type: 'report', id: `${tab}/${table.id}` };
  }

  const opts = await loadFilterOptions(ctx);
  const preamble = [
    `${title} · ${scopeName}`,
    `${range.from} to ${range.to} (UTC days)`,
    ...describeFilters(filters, opts, names),
    'Genuine engagement only: bot and scanner clicks are excluded from every rate',
    `Generated ${new Date().toISOString()}`,
  ];
  const csv = tableToCsv(table, preamble);

  await withTenant(db(), ctx, async (tx) => audit(tx, {
    groupId: actor.groupId, organizationId: scope.kind === 'org' ? scope.org.id : null, actorUserId: actor.userId,
    action: 'report.exported_csv', entityType: entity.type, entityId: entity.id,
    metadata: { rows: table!.rows.length, from: range.from, to: range.to, filters: { ...filters } }, ip: await clientIp(),
  }));

  const file = `${fileSlug(scope.kind === 'org' ? scope.org.slug : 'group')}-${fileSlug(title)}-${range.from}-${range.to}.csv`;
  return new NextResponse(csv, {
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' },
  });
}
