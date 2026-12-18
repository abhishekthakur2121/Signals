import 'server-only';
import { tenantContext, type Actor } from '@/lib/auth/actor';
import type { Scope } from '@/lib/auth/permissions';
import { reportQuery, TABS, type ReportParams, type TabKey } from '@/lib/report-params';
import { canCompareBusinesses, canExportReports, describeFilters, loadFilterOptions, loadTab, namesOf, tablesFor } from '@/lib/reports';
import type { TenantContext } from '@signal/db';

type DataScope = Exclude<Scope, { kind: 'not_found' | 'denied' }>;

/** Everything a report tab page (screen or print) needs. */
export async function loadReportPage(biz: string, actor: Actor, scope: DataScope, ctx: TenantContext, p: ReportParams) {
  const compare = canCompareBusinesses(actor, scope);
  const tabs = TABS.filter((t) => t.key !== 'businesses' || compare);
  const tab: TabKey = tabs.some((t) => t.key === p.tab) ? p.tab : 'performance';
  const params = { ...p, tab };
  // The Businesses tab spans every business the person can open (group view: the whole group).
  const tabCtx = tab === 'businesses' && scope.kind === 'org' ? tenantContext(actor, actor.orgIds) : ctx;
  const group = scope.kind === 'group' || tab === 'businesses';
  // In the group view a business filter narrows the data; it must be a business in scope.
  if (params.filters.orgId && !ctx.orgIds.includes(params.filters.orgId)) delete params.filters.orgId;
  if (scope.kind === 'org') delete params.filters.orgId;
  const [data, opts] = await Promise.all([loadTab(tabCtx, tab, params), loadFilterOptions(ctx)]);
  const names = namesOf(actor);
  const tables = tablesFor(tab, data, params, names, scope.kind === 'group', biz);
  const canExport = canExportReports(actor, scope);
  const csv = (tableId: string) => (canExport ? `/api/reports/export${reportQuery(params, { tab, table: tableId, biz })}` : null);
  return { tab, params, tabs, data, opts, tables, canExport, csv, group, filters: describeFilters(params.filters, opts, names) };
}
