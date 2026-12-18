import { parseReportConfig, resolveRange, type ReportConfig, type TenantContext } from '@signal/db';
import { SortTable } from '@/components/reports/client';
import { MetricKpi } from '@/components/reports/kit';
import { Card, Icon } from '@/components/ui';
import { customTable, loadCustomReport } from '@/lib/reports';
import type { TableData } from '@/lib/report-tables';

export const DONE: Record<string, string> = {
  created: 'Report saved. Find it any time under Saved reports.',
  updated: 'Changes saved.',
  deleted: 'Report deleted.',
  schedule: 'Schedule saved. Emails queue at the chosen time; in test mode they appear in the Test inbox.',
  schedule_deleted: 'Schedule removed.',
};
export const ERR: Record<string, string> = {
  forbidden: 'Your role does not allow saving or scheduling reports. Owners, admins and analysts can.',
  config: 'Choose at least one metric.',
  name: 'Give the report a name.',
  notfound: 'That report does not exist here any more.',
  schedule: 'Check the schedule: choose when to send it and at least one recipient.',
  recipients: 'Recipients must be people who can open this business.',
};

export function Flash({ done, error }: { done?: string; error?: string }) {
  return <>
    {done && DONE[done] && <div className="banner ok no-print"><Icon n="check" s={14} /><span>{DONE[done]}</span></div>}
    {error && ERR[error] && <div className="banner warn no-print" role="alert"><Icon n="alert" s={14} /><span>{ERR[error]}</span></div>}
  </>;
}

/** Run a report definition: KPI tiles for the chosen metrics and the breakdown table. */
export async function runReport(ctx: TenantContext, config: ReportConfig, override?: { preset?: string; from?: string; to?: string }) {
  const r = override?.preset
    ? resolveRange(override.preset, override.from, override.to)
    : resolveRange(config.range.preset, config.range.from, config.range.to);
  const data = await loadCustomReport(ctx, config, r);
  return { range: r, data, table: customTable(config, data, r) };
}

export function ReportResult({ config, result, csv }: { config: ReportConfig; result: Awaited<ReturnType<typeof runReport>>; csv: string | null }) {
  const { data, table } = result;
  return (
    <>
      <div className="kpis">
        {config.metrics.slice(0, 8).map((k) => <MetricKpi key={k} k={k} cur={data.total} prev={data.prevTotal} accent={k === 'genuineClickRate' || k === 'replyRate'} />)}
      </div>
      <ResultTable table={table} csv={csv} />
    </>
  );
}

export function ResultTable({ table, csv }: { table: TableData; csv: string | null }) {
  return (
    <Card title={table.title} sub="Genuine engagement only; change columns compare with the previous period" pad={false}
      right={csv && table.rows.length > 0 ? <a className="btn no-print" href={csv} download><Icon n="download" s={13} />CSV</a> : undefined}>
      <SortTable table={table} />
    </Card>
  );
}

export const configOrNull = (c: unknown): ReportConfig | null => parseReportConfig(c);
