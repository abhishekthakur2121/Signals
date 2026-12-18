import { getSavedReport, withTenant } from '@signal/db';
import { notFound } from 'next/navigation';
import { ReportBuilder } from '@/components/reports/builder';
import { ReportsHeader } from '@/components/reports/chrome';
import { Empty } from '@/components/ui';
import { db } from '@/lib/db';
import { FORBIDDEN, UUID } from '@/lib/org';
import { parseBuilder, type SearchParams } from '@/lib/report-params';
import { canExportReports, loadFilterOptions } from '@/lib/reports';
import { loadDataScope } from '@/lib/scope';
import { saveReportAction } from '../../../actions';
import { Flash, ReportResult, runReport } from '../../shared';

export const metadata = { title: 'Edit report' };

export default async function EditReport({ params, searchParams }: { params: Promise<{ biz: string; id: string }>; searchParams: Promise<SearchParams> }) {
  const { biz, id } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { actor, scope, ctx } = s;
  const org = scope.kind === 'org' ? scope.org : null;
  if (!canExportReports(actor, scope)) return <div className="page"><div className="card"><Empty icon="lock" title="Editing reports is not allowed" body={FORBIDDEN} /></div></div>;
  if (!UUID.test(id)) notFound();
  const rep = await withTenant(db(), ctx, (tx) => getSavedReport(tx, id));
  if (!rep || rep.orgId !== (org?.id ?? null)) notFound();

  const b = parseBuilder(sp);
  const config = b.touched ? b.config : rep.config;
  const name = b.touched ? b.name : rep.name;
  const description = b.touched ? b.description : rep.description ?? '';
  const opts = await loadFilterOptions(ctx);
  const preview = config ? await runReport(ctx, config) : null;
  const error = typeof sp.error === 'string' ? sp.error : b.touched && !config ? 'config' : undefined;

  return (
    <div className="page reports">
      <ReportsHeader biz={biz} org={org} title={`Edit “${rep.name}”`} sub={rep.schedules ? 'Email schedules keep running with the new definition.' : undefined} />
      <Flash error={error} />
      <ReportBuilder biz={biz} id={rep.id} config={config ?? rep.config} name={name} description={description} opts={opts}
        businesses={scope.kind === 'group' ? scope.businesses : []} group={scope.kind === 'group'} save={saveReportAction} cancel={`/b/${biz}/reports/saved/${rep.id}`} />
      {preview && config && <>
        <h2 className="sec-h">Preview · {preview.range.label} ({preview.range.from} → {preview.range.to})</h2>
        <ReportResult config={config} result={preview} csv={null} />
      </>}
    </div>
  );
}
