import { DEFAULT_REPORT } from '@signal/db';
import { ReportBuilder } from '@/components/reports/builder';
import { ReportsHeader } from '@/components/reports/chrome';
import { Empty } from '@/components/ui';
import { FORBIDDEN } from '@/lib/org';
import { parseBuilder, parseReportParams, type SearchParams } from '@/lib/report-params';
import { canExportReports, loadFilterOptions } from '@/lib/reports';
import { loadDataScope } from '@/lib/scope';
import { saveReportAction } from '../../actions';
import { Flash, ReportResult, runReport } from '../shared';

export const metadata = { title: 'Build a report' };

export default async function NewReport({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<SearchParams> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { actor, scope, ctx } = s;
  const org = scope.kind === 'org' ? scope.org : null;
  const header = <ReportsHeader biz={biz} org={org} title="Build a report"
    sub={org ? `Saved for ${org.name}` : 'Group report across all businesses'} />;
  if (!canExportReports(actor, scope)) return <div className="page">{header}<div className="card"><Empty icon="lock" title="Saving reports is not allowed" body={FORBIDDEN} /></div></div>;

  const b = parseBuilder(sp);
  // Coming from a report page ("Build a report"): start from its range and filters.
  let config = b.config;
  if (!b.touched) {
    const p = parseReportParams(sp);
    config = { ...DEFAULT_REPORT, range: p.range.preset === 'custom' ? { preset: 'custom', from: p.range.from, to: p.range.to } : { preset: p.range.preset }, compare: p.compare, filters: { ...p.filters } };
  }
  if (org && config) delete config.filters.orgId;
  const opts = await loadFilterOptions(ctx);
  const preview = b.touched && config ? await runReport(ctx, config) : null;
  const error = typeof sp.error === 'string' ? sp.error : b.touched && !config ? 'config' : undefined;

  return (
    <div className="page reports">
      {header}
      <Flash error={error} />
      <ReportBuilder biz={biz} config={config ?? DEFAULT_REPORT} name={b.name} description={b.description} opts={opts}
        businesses={scope.kind === 'group' ? scope.businesses : []} group={scope.kind === 'group'} save={saveReportAction} cancel={`/b/${biz}/reports/saved`} />
      {preview && config && <>
        <h2 className="sec-h">Preview · {preview.range.label} ({preview.range.from} → {preview.range.to})</h2>
        <ReportResult config={config} result={preview} csv={null} />
      </>}
    </div>
  );
}
