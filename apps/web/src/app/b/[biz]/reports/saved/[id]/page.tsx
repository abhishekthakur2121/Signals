import { getSavedReport, listSchedules, PRESET_LABEL, scheduleRecipients, withTenant, DIMENSION_LABEL, type ReportSchedule } from '@signal/db';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { keepParams, PrintHeader, ReportRange, ReportsHeader } from '@/components/reports/chrome';
import { AutoPrint, ConfirmButton, PrintButton } from '@/components/reports/client';
import { Card, Empty, Icon } from '@/components/ui';
import { audit } from '@/lib/audit';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { ago, FORBIDDEN, fmtWhen, UUID } from '@/lib/org';
import { builderQuery, parseReportParams, type SearchParams } from '@/lib/report-params';
import { canExportReports, canViewReports, describeFilters, loadFilterOptions, namesOf } from '@/lib/reports';
import { loadDataScope } from '@/lib/scope';
import { deleteReportAction, deleteScheduleAction, saveScheduleAction } from '../../actions';
import { Flash, ReportResult, runReport } from '../shared';

export const metadata = { title: 'Saved report' };

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const ZONES = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return ['UTC', 'Europe/London']; } })();
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
const when = (s: Pick<ReportSchedule, 'frequency' | 'weekday' | 'monthDay' | 'hour' | 'timezone'>) =>
  s.frequency === 'weekly' ? `Every ${WEEKDAYS[s.weekday - 1]} at ${hh(s.hour)}` : `Monthly on day ${s.monthDay} at ${hh(s.hour)}`;

export default async function SavedReportPage({ params, searchParams }: { params: Promise<{ biz: string; id: string }>; searchParams: Promise<SearchParams> }) {
  const { biz, id } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { actor, scope, ctx } = s;
  const org = scope.kind === 'org' ? scope.org : null;
  if (!canViewReports(actor, scope)) return <div className="page"><div className="card"><Empty icon="lock" title="No access to reports" body={FORBIDDEN} /></div></div>;
  if (!UUID.test(id)) notFound();
  const rep = await withTenant(db(), ctx, (tx) => getSavedReport(tx, id));
  // A business report opens under its business; a group report only in the group view.
  if (!rep || rep.orgId !== (org?.id ?? null)) notFound();

  const canEdit = canExportReports(actor, scope);
  const printing = sp.print === '1' && canEdit;
  // The date picker on this page overrides the saved range without changing the report.
  const override = typeof sp.range === 'string' ? parseReportParams(sp) : null;
  const result = await runReport(ctx, rep.config, override ? { preset: override.range.preset, from: override.range.from, to: override.range.to } : undefined);
  const p = parseReportParams({ range: result.range.preset, from: result.range.from, to: result.range.to, cmp: rep.config.compare ? '1' : '0' });
  const opts = await loadFilterOptions(ctx);
  const filters = describeFilters(rep.config.filters, opts, namesOf(actor));
  const rangeQ = override ? `&range=${result.range.preset}${result.range.preset === 'custom' ? `&from=${result.range.from}&to=${result.range.to}` : ''}` : '';
  const csv = canEdit ? `/api/reports/export?biz=${encodeURIComponent(biz)}&report=${rep.id}${rangeQ}` : null;
  const [schedules, people] = org && canEdit
    ? await withTenant(db(), ctx, async (tx) => [await listSchedules(tx, rep.id), await scheduleRecipients(tx, org.id, actor.groupId)] as const)
    : [[], []] as const;
  if (printing) {
    const ip = await clientIp();
    await withTenant(db(), ctx, (tx) => audit(tx, {
      groupId: actor.groupId, organizationId: org?.id ?? null, actorUserId: actor.userId, action: 'report.exported_pdf',
      entityType: 'saved_report', entityId: rep.id, metadata: { name: rep.name, from: result.range.from, to: result.range.to }, ip,
    }));
  }

  return (
    <div className={`page reports${printing ? ' print-view' : ''}`}>
      <PrintHeader title={rep.name} scopeName={org?.name ?? 'All businesses'} p={p} generatedBy={actor.name} filters={filters} />
      <ReportsHeader biz={biz} org={org} title={rep.name}
        sub={[rep.description, `${rep.config.metrics.length} metric${rep.config.metrics.length === 1 ? '' : 's'} by ${DIMENSION_LABEL[rep.config.dimension].toLowerCase()}`, `saved range: ${PRESET_LABEL[rep.config.range.preset]}`, rep.createdByName ? `by ${rep.createdByName}, updated ${ago(rep.updatedAt)}` : `updated ${ago(rep.updatedAt)}`].filter(Boolean).join(' · ')}
        actions={<>
          <Link className="btn ghost" href={`/b/${biz}/reports/saved`}>All saved reports</Link>
          {canEdit && <Link className="btn" href={`/b/${biz}/reports/saved/${rep.id}/edit${builderQuery(rep.config, { name: rep.name, desc: rep.description ?? '' })}`}>Edit</Link>}
          {canEdit && (printing ? <PrintButton /> : <a className="btn primary" href={`?print=1${rangeQ}`} target="_blank" rel="noopener"><Icon n="download" s={14} />PDF / print</a>)}
        </>} />
      <Flash done={typeof sp.done === 'string' ? sp.done : undefined} error={typeof sp.error === 'string' ? sp.error : undefined} />
      {!printing && <ReportRange p={p} keep={keepParams(p, { tab: null })} />}
      {filters.length > 0 && <div className="filter-tags no-print">{filters.map((f) => <span key={f} className="tag">{f}</span>)}</div>}
      <ReportResult config={rep.config} result={result} csv={csv} />

      {org && canEdit && !printing && (
        <Card title="Email this report" sub="A plain summary with the headline numbers and a link back here, sent to the people you choose. In test mode it lands in the Test inbox." style={{ scrollMarginTop: 80 }}>
          <div id="schedules" />
          {schedules.length > 0 && (
            <div className="sched-list">
              {schedules.map((x) => (
                <details key={x.id} className="more sched">
                  <summary>
                    <span className={`pill ${x.active ? 'ok' : ''}`}>{x.active ? 'On' : 'Paused'}</span>
                    <b>{when(x)}</b><span className="faint">({x.timezone})</span>
                    <span className="faint">→ {x.recipients.length} recipient{x.recipients.length === 1 ? '' : 's'}</span>
                    <span className="faint" style={{ marginLeft: 'auto' }}>{x.active ? `Next ${fmtWhen(x.nextRunAt)}` : ''}{x.lastRunAt ? ` · last ${ago(x.lastRunAt)}` : ''}</span>
                  </summary>
                  {x.lastError && <div className="banner warn"><Icon n="alert" s={14} /><span>Last run: {x.lastError}</span></div>}
                  <ScheduleForm biz={biz} reportId={rep.id} s={x} people={people} />
                  <form action={deleteScheduleAction} style={{ padding: '0 14px 14px' }}>
                    <input type="hidden" name="biz" value={biz} /><input type="hidden" name="report" value={rep.id} /><input type="hidden" name="schedule" value={x.id} />
                    <ConfirmButton className="btn danger" message="Stop emailing this report on this schedule?">Remove schedule</ConfirmButton>
                  </form>
                </details>
              ))}
            </div>
          )}
          <details className="more" open={schedules.length === 0}>
            <summary><Icon n="plus" s={13} />Add a schedule</summary>
            <ScheduleForm biz={biz} reportId={rep.id} people={people} defaultRecipient={actor.userId} />
          </details>
        </Card>
      )}
      {!org && canEdit && !printing && <div className="banner info no-print"><Icon n="info" s={14} /><span>Group reports cannot be emailed on a schedule yet. Save the report in a business to schedule it.</span></div>}

      {canEdit && !printing && (
        <form action={deleteReportAction} className="no-print" style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <input type="hidden" name="biz" value={biz} /><input type="hidden" name="id" value={rep.id} />
          <ConfirmButton className="btn danger" message={`Delete “${rep.name}”${schedules.length ? ' and its email schedules' : ''}? This cannot be undone.`}>Delete report</ConfirmButton>
        </form>
      )}
      {printing && <AutoPrint />}
    </div>
  );
}

function ScheduleForm({ biz, reportId, s, people, defaultRecipient }: {
  biz: string; reportId: string; s?: ReportSchedule; people: readonly { userId: string; name: string; email: string; role: string }[]; defaultRecipient?: string;
}) {
  const sel = new Set(s?.recipients ?? (defaultRecipient ? [defaultRecipient] : []));
  return (
    <form action={saveScheduleAction} className="sched-form">
      <input type="hidden" name="biz" value={biz} /><input type="hidden" name="report" value={reportId} />
      {s && <input type="hidden" name="schedule" value={s.id} />}
      <div className="form-grid">
        <label className="field"><span>How often</span>
          <select className="input" name="frequency" defaultValue={s?.frequency ?? 'weekly'}>
            <option value="weekly">Weekly (covers the previous 7 days)</option>
            <option value="monthly">Monthly (covers the previous month)</option>
          </select></label>
        <label className="field"><span>Weekly: day</span>
          <select className="input" name="weekday" defaultValue={s?.weekday ?? 1}>{WEEKDAYS.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}</select></label>
        <label className="field"><span>Monthly: day of month</span>
          <select className="input" name="month_day" defaultValue={s?.monthDay ?? 1}>{Array.from({ length: 28 }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}</select></label>
        <label className="field"><span>Time</span>
          <select className="input" name="hour" defaultValue={s?.hour ?? 8}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hh(h)}</option>)}</select></label>
        <label className="field"><span>Time zone</span>
          <select className="input" name="timezone" defaultValue={s?.timezone ?? 'Europe/London'}>{ZONES.map((z) => <option key={z} value={z}>{z}</option>)}</select></label>
        {s && <label className="field"><span>State</span>
          <select className="input" name="active" defaultValue={s.active ? '1' : '0'}><option value="1">On</option><option value="0">Paused</option></select></label>}
      </div>
      <fieldset className="recips">
        <legend>Send to</legend>
        {people.length === 0 ? <div className="faint">No team members found.</div> : people.map((u) => (
          <label key={u.userId} className="check">
            <input type="checkbox" name="recipients" value={u.userId} defaultChecked={sel.has(u.userId)} />
            <span>{u.name} <span className="faint">· {u.email} · {u.role}</span></span>
          </label>
        ))}
      </fieldset>
      <div><button className="btn primary" type="submit">{s ? 'Save schedule' : 'Add schedule'}</button></div>
    </form>
  );
}
