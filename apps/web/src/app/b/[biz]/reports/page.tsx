import Link from 'next/link';
import { FilterBar, keepParams, ReportRange, ReportsHeader, ReportTabs } from '@/components/reports/chrome';
import { ReportTab } from '@/components/reports/tabs';
import { Empty, Icon } from '@/components/ui';
import { FORBIDDEN } from '@/lib/org';
import { parseReportParams, reportQuery, type SearchParams } from '@/lib/report-params';
import { canViewReports } from '@/lib/reports';
import { loadDataScope } from '@/lib/scope';
import { loadReportPage } from './load';

export const metadata = { title: 'Analytics & reports' };

export default async function ReportsPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<SearchParams> }) {
  const { biz } = await params;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { actor, scope, ctx } = s;
  const org = scope.kind === 'org' ? scope.org : null;
  if (!canViewReports(actor, scope)) {
    return <div className="page"><ReportsHeader biz={biz} org={org} title="Analytics & reports" />
      <div className="card"><Empty icon="lock" title="No access to reports" body={FORBIDDEN} /></div></div>;
  }
  const p = parseReportParams(await searchParams);
  const r = await loadReportPage(biz, actor, scope, ctx, p);
  const businesses = scope.kind === 'group' ? scope.businesses : [];

  return (
    <div className="page reports">
      <ReportsHeader biz={biz} org={org} title="Analytics & reports"
        sub="Genuine engagement only: clicks and opens from email scanners and bots are filtered out of every number."
        actions={<>
          <Link className="btn" href={`/b/${biz}/reports/saved`}><Icon n="reports" s={14} />Saved reports</Link>
          {r.canExport && <Link className="btn" href={`/b/${biz}/reports/saved/new${reportQuery(r.params, { tab: null, seg: null })}`}><Icon n="plus" s={14} />Build a report</Link>}
          {r.canExport && <a className="btn primary" href={`/b/${biz}/reports/print${reportQuery(r.params, { tab: r.tab })}`} target="_blank" rel="noopener">
            <Icon n="download" s={14} />PDF / print</a>}
        </>} />
      <ReportRange p={r.params} keep={keepParams(r.params)} />
      <FilterBar biz={biz} p={r.params} opts={r.opts} businesses={businesses} group={scope.kind === 'group'} />
      <ReportTabs biz={biz} p={r.params} tabs={r.tabs} />
      <ReportTab tab={r.tab} data={r.data} tags={r.opts.tags} biz={biz} p={r.params} tables={r.tables} csv={r.csv} group={scope.kind === 'group'} />
    </div>
  );
}
