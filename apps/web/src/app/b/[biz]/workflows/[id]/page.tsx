import { flattenSteps, indexSteps, STEP_TEXT, stepTitle, type Step } from '@signal/db';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { listEnrollments, loadBuilder, WF_STATUS_LABEL, type BuilderData } from '@/lib/custom-workflows';
import { ago, fmtWhen, FORBIDDEN, UUID } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { discardChangesAction, enrollContactsAction, setWorkflowStatusAction, unenrollAction } from '../custom-actions';
import { WorkflowBuilder } from './builder';

type SP = { tab?: string; created?: string; done?: string; error?: string; status?: string; q?: string; enrolled?: string; skipped?: string; missing?: string };

const ENROLL_STATUS: Record<string, [string, string]> = {
  active: ['In workflow', 'ok'], completed: ['Completed', ''], goal_met: ['Goal met', 'ok'], exited: ['Left', ''], failed: ['Failed', 'fail'],
};

export default async function WorkflowPage({ params, searchParams }: { params: Promise<{ biz: string; id: string }>; searchParams: Promise<SP> }) {
  const { biz, id } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">Workflows</div><h1>Workflow</h1></div></div>
        <Card title="Choose a business" sub="Workflows belong to one business.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/workflows`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  if (!UUID.test(id)) notFound();
  const org = s.scope.org;
  const data = await loadBuilder(s.ctx, org.id, id);
  if (!data) notFound();
  const manage = can(s.actor, org.id, 'manage');
  const people = can(s.actor, org.id, 'view_recipients') || can(s.actor, org.id, 'work_leads');
  const tab = sp.tab === 'performance' ? 'performance' : sp.tab === 'history' ? 'history' : 'builder';
  const base = `/b/${biz}/workflows/${id}`;
  const hidden = <><input type="hidden" name="biz" value={biz} /><input type="hidden" name="workflow" value={id} /></>;
  const sm = data.summary;

  return (
    <div className="page">
      <div className="ph">
        <div>
          <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} /><Link href={`/b/${biz}/workflows`}>Workflows</Link>{data.meta.folder && <><Icon n="chevR" s={12} />{data.meta.folder}</>}</div>
          <h1 style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            {data.meta.name}
            <span className={`pill ${data.status === 'active' ? 'ok' : data.status === 'paused' ? 'warn' : ''}`}>{WF_STATUS_LABEL[data.status]}</span>
          </h1>
          <div className="faint" style={{ fontSize: 12, marginTop: 4 }}>
            {sm.active.toLocaleString('en-GB')} in it now · {sm.total.toLocaleString('en-GB')} enrolled · {sm.emailsSent.toLocaleString('en-GB')} emails sent
            {data.activatedAt && <> · on since {fmtWhen(data.activatedAt)}</>} · version {data.version}{data.createdBy && <> · created by {data.createdBy}</>}
          </div>
        </div>
        {manage && data.status !== 'archived' && (
          <div className="ph-r">
            {data.status === 'active' && <form action={setWorkflowStatusAction}>{hidden}<input type="hidden" name="op" value="pause" /><button className="btn" type="submit"><Icon n="octa" s={14} />Pause</button></form>}
            {data.hasPending && data.status !== 'draft' && <form action={discardChangesAction}>{hidden}<button className="btn" type="submit">Discard unpublished changes</button></form>}
          </div>
        )}
      </div>

      {sp.created && <div className="banner ok"><Icon n="check" s={14} /><span>{sp.created === 'copy' ? 'Copy created as a draft.' : 'Workflow created as a draft.'} Click the trigger or any step to edit it. Changes save automatically; nothing runs until you turn it on.</span></div>}
      {sp.done === 'pause' && <div className="banner ok"><Icon n="check" s={14} /><span>Paused. Nobody moves on and queued workflow emails wait until you resume.</span></div>}
      {sp.done === 'resume' && <div className="banner ok"><Icon n="check" s={14} /><span>Running again.</span></div>}
      {sp.done === 'discard' && <div className="banner ok"><Icon n="check" s={14} /><span>Unpublished changes discarded.</span></div>}
      {sp.done === 'unenroll' && <div className="banner ok"><Icon n="check" s={14} /><span>Unenrolled. Any queued email from this workflow to them will not be sent.</span></div>}
      {sp.error === 'forbidden' && <div className="banner warn"><Icon n="alert" s={14} /><span>{FORBIDDEN}</span></div>}
      {data.status === 'paused' && <div className="banner warn"><Icon n="alert" s={14} /><span>This workflow is paused. People stay where they are and no workflow emails go out until it is resumed.</span></div>}
      {data.status === 'archived' && <div className="banner"><Icon n="info" s={14} /><span>Archived. It no longer runs; duplicate it to reuse the steps.</span></div>}

      <div className="tabs" role="tablist">
        <Link role="tab" aria-selected={tab === 'builder'} className={`tab ${tab === 'builder' ? 'on' : ''}`} href={base}>Builder</Link>
        <Link role="tab" aria-selected={tab === 'performance'} className={`tab ${tab === 'performance' ? 'on' : ''}`} href={`${base}?tab=performance`}>Performance</Link>
        <Link role="tab" aria-selected={tab === 'history'} className={`tab ${tab === 'history' ? 'on' : ''}`} href={`${base}?tab=history`}>Enrollment history<span className="n">{sm.total}</span></Link>
      </div>

      {tab === 'builder' && (
        <WorkflowBuilder
          biz={biz} workflowId={id} canEdit={manage} status={data.status} hasPending={data.hasPending} meta={data.meta} def={data.def}
          mailboxes={data.mailboxes} templates={data.templates} owners={data.owners} workflows={data.workflows} campaigns={data.campaigns}
          tags={data.tags} fields={data.fields} timezones={data.timezones} audienceCount={data.audienceCount} stepStats={data.stepStats} />
      )}
      {tab === 'performance' && <Performance data={data} />}
      {tab === 'history' && (people
        ? <History biz={biz} id={id} data={data} manage={manage} sp={sp} hidden={hidden} orgId={org.id} ctx={s.ctx} />
        : <div className="card"><Empty icon="lock" title="People are hidden for your role" body="You can see the totals on the Performance tab. Ask an owner or admin for access to individual contacts." /></div>)}
    </div>
  );
}

function Performance({ data }: { data: BuilderData }) {
  const sm = data.summary;
  const rows: { st: Step; depth: number; path: string | null }[] = [];
  const walk = (seq: Step[], depth: number, path: string | null) => {
    for (const st of seq) {
      rows.push({ st, depth, path });
      if (st.type === 'branch') { walk(st.yes, depth + 1, 'Yes'); walk(st.no, depth + 1, 'No'); }
    }
  };
  walk(data.liveDef.steps, 0, null);
  const top = Math.max(1, sm.total);
  const totals = Object.values(data.stepStats).reduce((a, x) => ({ clicks: a.clicks + x.genuine_clicks, replies: a.replies + x.replies, sent: a.sent + x.sent }), { clicks: 0, replies: 0, sent: 0 });
  const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '—');
  return (
    <>
      <div className="kpis wf-kpis" style={{ gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))' }}>
        <div className="kpi"><div className="kpi-l">Enrolled</div><div className="kpi-v num">{sm.total.toLocaleString('en-GB')}</div><div className="kpi-s">{sm.active} in it now</div></div>
        <div className="kpi"><div className="kpi-l">Finished</div><div className="kpi-v num">{(sm.completed + sm.goalMet).toLocaleString('en-GB')}</div><div className="kpi-s">{sm.exited} left early</div></div>
        <div className="kpi"><div className="kpi-l">Goal met</div><div className="kpi-v num">{data.liveDef.goal.kind === 'none' ? '—' : pct(sm.goalMet, sm.total)}</div><div className="kpi-s">{data.liveDef.goal.kind === 'none' ? 'No goal set' : `${sm.goalMet} people`}</div></div>
        <div className="kpi"><div className="kpi-l">Emails sent</div><div className="kpi-v num">{totals.sent.toLocaleString('en-GB')}</div></div>
        <div className="kpi"><div className="kpi-l">Genuine clicks</div><div className="kpi-v num">{totals.clicks.toLocaleString('en-GB')}</div><div className="kpi-s">{pct(totals.clicks, totals.sent)} of sent · bots excluded</div></div>
        <div className="kpi"><div className="kpi-l">Replies</div><div className="kpi-v num">{totals.replies.toLocaleString('en-GB')}</div><div className="kpi-s">{pct(totals.replies, totals.sent)} of sent</div></div>
      </div>
      <Card title="Step by step" sub="How many people reached each step of the published version, and what happened there. Clicks count only genuine people, never scanners or bots." pad={false}>
        {rows.length === 0 ? <Empty icon="flow" title="No steps yet" body="Add steps in the Builder tab." /> : (
          <div className="wf-funnel">
            <div className="wf-frow h"><span>Step</span><span className="hide-sm">Reached</span><span className="r">Entered</span><span className="r">Completed</span><span className="r hide-sm">Sent</span><span className="r">Clicks</span><span className="r hide-sm">Replies</span></div>
            {rows.map(({ st, depth, path }) => {
              const x = data.stepStats[st.id];
              const entered = x?.entered ?? 0;
              return (
                <div key={st.id} className="wf-frow">
                  <span style={{ paddingLeft: depth * 14, minWidth: 0 }}>
                    {path && <span className={`wfb-badge ${path === 'Yes' ? 'yes' : 'no'}`} style={{ marginRight: 6, height: 17 }}>{path}</span>}
                    <b style={{ fontWeight: 500 }}>{STEP_TEXT[st.type].label}</b>
                    {stepTitle(st) !== STEP_TEXT[st.type].label && <span className="faint"> · {stepTitle(st)}</span>}
                    {st.type === 'branch' && x && <div className="faint" style={{ fontSize: 11.5 }}>{x.yes} yes · {x.no} no</div>}
                    {x && x.waiting > 0 && <div className="faint" style={{ fontSize: 11.5 }}>{x.waiting} waiting here</div>}
                    {st.type === 'send_email' && x && x.blocked > 0 && <div className="faint" style={{ fontSize: 11.5 }}>{x.blocked} stopped by the pre-send check</div>}
                  </span>
                  <span className="hide-sm"><span className="wf-bar"><i style={{ width: `${Math.min(100, (entered / top) * 100)}%` }} /></span></span>
                  <span className="r">{entered.toLocaleString('en-GB')}</span>
                  <span className="r">{(x?.done ?? 0).toLocaleString('en-GB')}</span>
                  <span className="r hide-sm">{st.type === 'send_email' ? (x?.sent ?? 0).toLocaleString('en-GB') : <span className="faint">—</span>}</span>
                  <span className="r">{st.type === 'send_email' ? (x?.genuine_clicks ?? 0).toLocaleString('en-GB') : <span className="faint">—</span>}</span>
                  <span className="r hide-sm">{st.type === 'send_email' ? (x?.replies ?? 0).toLocaleString('en-GB') : <span className="faint">—</span>}</span>
                </div>
              );
            })}
            <div className="wf-frow"><span><b style={{ fontWeight: 500 }}>Goal met</b><span className="faint"> · left the workflow because they reached the goal</span></span><span className="hide-sm"><span className="wf-bar"><i style={{ width: `${Math.min(100, (sm.goalMet / top) * 100)}%`, background: 'var(--human)' }} /></span></span><span className="r">{sm.goalMet}</span><span className="r" /><span className="r hide-sm" /><span className="r" /><span className="r hide-sm" /></div>
          </div>
        )}
      </Card>
      {flattenSteps(data.def.steps).length !== flattenSteps(data.liveDef.steps).length && data.hasPending && (
        <p className="faint" style={{ fontSize: 12 }}>Showing the published version. Your unpublished edits are not included until you publish them.</p>
      )}
    </>
  );
}

async function History({ biz, id, data, manage, sp, hidden, orgId, ctx }: {
  biz: string; id: string; data: BuilderData; manage: boolean; sp: SP; hidden: React.ReactNode; orgId: string; ctx: Parameters<typeof listEnrollments>[0];
}) {
  const { rows, counts } = await listEnrollments(ctx, orgId, id, { status: sp.status, q: sp.q });
  const idx = indexSteps(data.def.steps);
  const live = indexSteps(data.liveDef.steps);
  const stepName = (sid: string | null) => {
    if (!sid) return '—';
    const st = live.get(sid)?.step ?? idx.get(sid)?.step;
    return st ? `${STEP_TEXT[st.type].label}${stepTitle(st) !== STEP_TEXT[st.type].label ? `: ${stepTitle(st)}` : ''}` : 'Removed step';
  };
  const all = Object.values(counts).reduce((a, b) => a + b, 0);
  const base = `/b/${biz}/workflows/${id}?tab=history`;
  return (
    <>
      {sp.enrolled !== undefined && (
        <div className="banner ok"><Icon n="check" s={14} /><span>
          {sp.enrolled} enrolled.{Number(sp.skipped) > 0 && ` ${sp.skipped} skipped (already in it, excluded, opted out or not allowed to re-enroll).`}{Number(sp.missing) > 0 && ` ${sp.missing} not found in this business's contacts.`}
        </span></div>
      )}
      {sp.error === 'off' && <div className="banner warn"><Icon n="alert" s={14} /><span>Turn the workflow on before enrolling people.</span></div>}
      {manage && data.status !== 'archived' && (
        <details className="more">
          <summary>Enroll contacts by hand</summary>
          <div className="card-b">
            <form action={enrollContactsAction} className="stack">
              {hidden}
              <label className="field"><span>Email addresses (one per line or comma separated, up to 500)</span>
                <textarea className="input" name="emails" rows={4} required placeholder={'dana@northway.example\nsam@clinic.example'} style={{ height: 'auto', padding: 8 }} /></label>
              <div className="form-actions" style={{ marginTop: 0 }}>
                <button className="btn primary" type="submit" disabled={data.status !== 'active'}>Enroll</button>
                <span className="faint" style={{ fontSize: 12 }}>{data.status !== 'active' ? 'Turn the workflow on first.' : 'The audience filter is not applied; opted-out, suppressed and excluded people are still skipped.'}</span>
              </div>
            </form>
          </div>
        </details>
      )}
      <div className="wf-toolbar" style={{ marginTop: 12 }}>
        <form className="list-search" action={`/b/${biz}/workflows/${id}`}>
          <input type="hidden" name="tab" value="history" />{sp.status && <input type="hidden" name="status" value={sp.status} />}
          <Icon n="search" s={14} /><input className="input" name="q" defaultValue={sp.q ?? ''} placeholder="Search people" aria-label="Search people" />
        </form>
        <div className="filters">
          <Link className={`chip ${!sp.status ? 'on' : ''}`} href={`${base}${sp.q ? `&q=${encodeURIComponent(sp.q)}` : ''}`}>All<span className="n">{all}</span></Link>
          {Object.entries(ENROLL_STATUS).map(([k, [label]]) => (
            <Link key={k} className={`chip ${sp.status === k ? 'on' : ''}`} href={`${base}&status=${k}${sp.q ? `&q=${encodeURIComponent(sp.q)}` : ''}`}>{label}<span className="n">{counts[k] ?? 0}</span></Link>
          ))}
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="card"><Empty icon="contacts" title={all ? 'Nobody matches' : 'Nobody has been enrolled yet'} body={all ? 'Try another filter.' : data.status === 'active' ? 'People are enrolled within a minute when they match the trigger.' : 'Turn the workflow on to start enrolling people.'} /></div>
      ) : (
        <div className="card" style={{ overflow: 'hidden' }}>
          <div className="scroll-x">
            <table className="t wf-table">
              <thead><tr><th>Contact</th><th>Status</th><th>Current step / outcome</th><th>Enrolled</th><th>Next</th>{manage && <th aria-label="Actions" />}</tr></thead>
              <tbody>
                {rows.map((r) => {
                  const [label, tone] = ENROLL_STATUS[r.status] ?? [r.status, ''];
                  return (
                    <tr key={r.id}>
                      <td>
                        {r.leadId ? <Link className="wf-name" href={`/b/${biz}/leads/${r.leadId}`}>{r.name ?? r.email}</Link> : <span className="wf-name">{r.name ?? r.email}</span>}
                        <div className="wf-meta"><span className="faint">{r.email}</span>{r.company && <span className="faint">· {r.company}</span>}</div>
                      </td>
                      <td><span className={`pill ${tone}`}>{label}</span><div className="faint" style={{ fontSize: 11, marginTop: 3 }}>{r.source === 'segment' ? 'Audience' : r.source === 'event' ? 'Trigger event' : r.source === 'manual' ? 'Added by hand' : 'From another workflow'}</div></td>
                      <td style={{ whiteSpace: 'normal', minWidth: 200 }}>
                        {r.status === 'active' ? stepName(r.currentStep) : <span className="muted">{r.exitReason ?? (r.status === 'completed' ? 'Reached the end' : '—')}</span>}
                        {r.lastOutcome && <div className="faint" style={{ fontSize: 11.5 }}>Last: {r.lastOutcome}</div>}
                      </td>
                      <td className="faint" title={fmtWhen(r.enrolledAt)}>{ago(r.enrolledAt)}</td>
                      <td className="faint">{r.status === 'active' ? (new Date(r.nextRunAt).getTime() <= Date.now() ? 'now' : fmtWhen(r.nextRunAt)) : r.finishedAt ? `ended ${ago(r.finishedAt)}` : '—'}</td>
                      {manage && (
                        <td className="r">
                          {r.status === 'active' && (
                            <form action={unenrollAction}>{hidden}<input type="hidden" name="enrollment" value={r.id} />
                              <button className="btn" type="submit">Unenroll</button></form>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {rows.length >= 200 && <p className="faint" style={{ fontSize: 12 }}>Showing the 200 most recent. Search or filter to find someone.</p>}
    </>
  );
}
