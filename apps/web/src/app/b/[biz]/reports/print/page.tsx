import { withTenant } from '@signal/db';
import Link from 'next/link';
import { AutoPrint, PrintButton } from '@/components/reports/client';
import { PrintHeader } from '@/components/reports/chrome';
import { ReportTab } from '@/components/reports/tabs';
import { Empty, Icon } from '@/components/ui';
import { audit } from '@/lib/audit';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { FORBIDDEN } from '@/lib/org';
import { parseReportParams, reportQuery, TABS, type SearchParams } from '@/lib/report-params';
import { canExportReports } from '@/lib/reports';
import { loadDataScope } from '@/lib/scope';
import { loadReportPage } from '../load';

export const metadata = { title: 'Print report' };
export const dynamic = 'force-dynamic';

/**
 * Print-optimised view of one report tab: the browser's print dialog saves it as a PDF (no PDF
 * library needed). Opening it counts as an export and is audited.
 */
export default async function PrintReport({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<SearchParams> }) {
  const { biz } = await params;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { actor, scope, ctx } = s;
  if (!canExportReports(actor, scope)) {
    return <div className="page"><div className="card"><Empty icon="lock" title="Export not allowed" body={FORBIDDEN} /></div></div>;
  }
  const p = parseReportParams(await searchParams);
  const r = await loadReportPage(biz, actor, scope, ctx, p);
  const scopeName = scope.kind === 'org' ? scope.org.name : 'All businesses';
  const title = TABS.find((t) => t.key === r.tab)!.label;
  await withTenant(db(), ctx, async (tx) => audit(tx, {
    groupId: actor.groupId, organizationId: scope.kind === 'org' ? scope.org.id : null, actorUserId: actor.userId,
    action: 'report.exported_pdf', entityType: 'report', entityId: r.tab,
    metadata: { tab: r.tab, from: r.params.range.from, to: r.params.range.to, filters: { ...r.params.filters } }, ip: await clientIp(),
  }));

  return (
    <div className="page reports print-view">
      <div className="print-toolbar no-print">
        <Link className="btn" href={`/b/${biz}/reports${reportQuery(r.params)}`}><Icon n="chevR" s={14} style={{ transform: 'rotate(180deg)' }} />Back to report</Link>
        <span className="faint" style={{ fontSize: 12 }}>In the print dialog choose “Save as PDF”. Landscape fits wide tables best.</span>
        <PrintButton />
      </div>
      <PrintHeader title={title} scopeName={scopeName} p={r.params} generatedBy={actor.name} filters={r.filters} />
      <div className="screen-title no-print"><h1 style={{ margin: 0, fontSize: 20 }}>{title}</h1>
        <div className="faint">{scopeName} · {r.params.range.label} ({r.params.range.from} → {r.params.range.to})</div></div>
      <ReportTab tab={r.tab} data={r.data} tags={r.opts.tags} biz={biz} p={r.params} tables={r.tables} csv={() => null} group={scope.kind === 'group'} print />
      <AutoPrint />
    </div>
  );
}
