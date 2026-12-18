import { DIMENSION_LABEL, listSavedReports, METRICS, PRESET_LABEL, withTenant } from '@signal/db';
import Link from 'next/link';
import { ReportsHeader } from '@/components/reports/chrome';
import { Card, Empty, Icon } from '@/components/ui';
import { db } from '@/lib/db';
import { ago, FORBIDDEN } from '@/lib/org';
import { canExportReports, canViewReports } from '@/lib/reports';
import { loadDataScope } from '@/lib/scope';
import { Flash } from './shared';

export const metadata = { title: 'Saved reports' };

export default async function SavedReports({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { actor, scope, ctx } = s;
  const org = scope.kind === 'org' ? scope.org : null;
  const header = (actions?: React.ReactNode) => <ReportsHeader biz={biz} org={org} title="Saved reports"
    sub={org ? `Reports saved for ${org.name}. Everyone with reporting access here can open them.` : 'Group reports across every business. Only group admins and analysts can see them.'} actions={actions} />;
  if (!canViewReports(actor, scope)) return <div className="page">{header()}<div className="card"><Empty icon="lock" title="No access to reports" body={FORBIDDEN} /></div></div>;
  const canEdit = canExportReports(actor, scope);
  const reports = await withTenant(db(), ctx, (tx) => listSavedReports(tx, org?.id ?? null));

  return (
    <div className="page reports">
      {header(canEdit ? <Link className="btn primary" href={`/b/${biz}/reports/saved/new`}><Icon n="plus" s={14} />Build a report</Link> : undefined)}
      <Flash done={sp.done} error={sp.error} />
      {reports.length === 0 ? (
        <div className="card"><Empty icon="reports" title="No saved reports yet"
          body={canEdit ? 'Pick metrics, a breakdown (by week, campaign, mailbox, tag, owner…), filters and a date range, then save it to open again or email it on a schedule.' : 'Owners, admins and analysts can build and save reports here.'}
          action={canEdit ? <Link className="btn primary" href={`/b/${biz}/reports/saved/new`}><Icon n="plus" s={14} />Build a report</Link> : undefined} /></div>
      ) : (
        <Card pad={false} title={`${reports.length} saved report${reports.length === 1 ? '' : 's'}`}>
          <div className="scroll-x">
            <table className="t">
              <thead><tr><th>Report</th><th>Shows</th><th>Range</th><th>Emailed</th><th>Updated</th></tr></thead>
              <tbody>{reports.map((r) => (
                <tr key={r.id} className="row-link">
                  <td><Link className="stretch" href={`/b/${biz}/reports/saved/${r.id}`} style={{ color: 'var(--text)', fontWeight: 500 }}>{r.name}</Link>
                    {r.description && <div className="faint ell" style={{ fontSize: 12, maxWidth: 360 }}>{r.description}</div>}</td>
                  <td className="faint" style={{ fontSize: 12.5 }}>{r.config.metrics.slice(0, 3).map((m) => METRICS[m].label).join(', ')}{r.config.metrics.length > 3 ? ` +${r.config.metrics.length - 3}` : ''}
                    <div>by {DIMENSION_LABEL[r.config.dimension].toLowerCase()}</div></td>
                  <td style={{ whiteSpace: 'nowrap' }}>{PRESET_LABEL[r.config.range.preset]}</td>
                  <td>{r.schedules > 0 ? <span className="pill ok"><Icon n="cal" s={11} />{r.schedules} schedule{r.schedules === 1 ? '' : 's'}</span> : <span className="faint">—</span>}</td>
                  <td className="faint" style={{ whiteSpace: 'nowrap' }}>{ago(r.updatedAt)}{r.createdByName ? ` · ${r.createdByName}` : ''}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
