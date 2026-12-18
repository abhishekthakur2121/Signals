import { WORKFLOW_TEMPLATES } from '@signal/db';
import Link from 'next/link';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { listCustomWorkflows, WF_STATUS_LABEL, type WfStatus, type WorkflowListRow } from '@/lib/custom-workflows';
import { ago, FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { duplicateWorkflowAction, setWorkflowStatusAction } from './custom-actions';
import { PrebuiltRules } from './prebuilt';

type SP = { tab?: string; q?: string; folder?: string; status?: string; done?: string; error?: string };

const STATUS_PILL: Record<WfStatus, string> = { active: 'ok', paused: 'warn', draft: '', archived: '' };

export default async function WorkflowsPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<SP> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">Workflows</div><h1>Workflows</h1></div></div>
        <Card title="Choose a business" sub="Each business has its own workflows: custom ones for each audience, plus the prebuilt rules.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/workflows`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  const manage = can(s.actor, org.id, 'manage');
  const tab = sp.tab === 'prebuilt' ? 'prebuilt' : 'custom';

  return (
    <div className="page">
      <div className="ph">
        <div><div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} />Workflows</div><h1>Workflows</h1></div>
        {tab === 'custom' && manage && <div className="ph-r"><Link className="btn primary" href={`/b/${biz}/workflows/new`}><Icon n="plus" s={14} />Create workflow</Link></div>}
      </div>
      <div className="tabs" role="tablist">
        <Link role="tab" aria-selected={tab === 'custom'} className={`tab ${tab === 'custom' ? 'on' : ''}`} href={`/b/${biz}/workflows`}>Custom workflows</Link>
        <Link role="tab" aria-selected={tab === 'prebuilt'} className={`tab ${tab === 'prebuilt' ? 'on' : ''}`} href={`/b/${biz}/workflows?tab=prebuilt`}>Prebuilt rules</Link>
      </div>
      {tab === 'prebuilt'
        ? <PrebuiltRules biz={biz} org={org} actor={s.actor} ctx={s.ctx} sp={sp} />
        : <CustomList biz={biz} rows={await listCustomWorkflows(s.ctx, org.id)} manage={manage} sp={sp} />}
    </div>
  );
}

function CustomList({ biz, rows, manage, sp }: { biz: string; rows: WorkflowListRow[]; manage: boolean; sp: SP }) {
  const folders = [...new Set(rows.map((r) => r.folder).filter((f): f is string => !!f))].sort();
  const q = (sp.q ?? '').trim().toLowerCase();
  const status = sp.status && ['draft', 'active', 'paused', 'archived'].includes(sp.status) ? sp.status : null;
  const shown = rows.filter((r) =>
    (status ? r.status === status : r.status !== 'archived')
    && (!sp.folder || (sp.folder === '-' ? !r.folder : r.folder === sp.folder))
    && (!q || `${r.name} ${r.description} ${r.folder ?? ''} ${r.audience}`.toLowerCase().includes(q)));
  const count = (st: string) => rows.filter((r) => r.status === st).length;
  const href = (patch: Partial<SP>) => {
    const u = new URLSearchParams();
    const next = { q: sp.q, folder: sp.folder, status: sp.status, ...patch };
    for (const [k, v] of Object.entries(next)) if (v) u.set(k, v);
    const qs = u.toString();
    return `/b/${biz}/workflows${qs ? `?${qs}` : ''}`;
  };
  const totals = rows.reduce((a, r) => ({ active: a.active + r.active, sent: a.sent + r.emailsSent, goal: a.goal + r.goalMet, total: a.total + r.total }), { active: 0, sent: 0, goal: 0, total: 0 });
  const done: Record<string, string> = { pause: 'Workflow paused. Emails already queued wait until you resume it.', resume: 'Workflow running again.', archive: 'Workflow archived and everyone in it was unenrolled.' };

  return (
    <>
      {sp.done && done[sp.done] && <div className="banner ok"><Icon n="check" s={14} /><span>{done[sp.done]}</span></div>}
      {sp.error === 'forbidden' && <div className="banner warn"><Icon n="alert" s={14} /><span>{FORBIDDEN}</span></div>}
      {!manage && <div className="banner"><Icon n="lock" s={14} /><span>You can look at workflows and their results. Only owners and admins can create or change them.</span></div>}

      {rows.length > 0 && (
        <div className="kpis wf-kpis">
          <div className="kpi"><div className="kpi-l">Workflows on</div><div className="kpi-v num">{count('active')}<span className="faint" style={{ fontSize: 13 }}> / {rows.filter((r) => r.status !== 'archived').length}</span></div></div>
          <div className="kpi"><div className="kpi-l">People in a workflow now</div><div className="kpi-v num">{totals.active.toLocaleString('en-GB')}</div></div>
          <div className="kpi"><div className="kpi-l">Workflow emails sent</div><div className="kpi-v num">{totals.sent.toLocaleString('en-GB')}</div></div>
          <div className="kpi"><div className="kpi-l">Reached the goal</div><div className="kpi-v num">{totals.total ? `${Math.round((totals.goal / totals.total) * 100)}%` : '—'}</div></div>
        </div>
      )}

      <form className="wf-toolbar" action={`/b/${biz}/workflows`}>
        <div className="list-search"><Icon n="search" s={14} /><input className="input" name="q" defaultValue={sp.q ?? ''} placeholder="Search workflows" aria-label="Search workflows" /></div>
        {sp.folder && <input type="hidden" name="folder" value={sp.folder} />}
        {sp.status && <input type="hidden" name="status" value={sp.status} />}
        <div className="filters">
          {([['', 'All', rows.filter((r) => r.status !== 'archived').length], ['active', 'On', count('active')], ['paused', 'Paused', count('paused')], ['draft', 'Drafts', count('draft')], ['archived', 'Archived', count('archived')]] as const).map(([v, l, n]) => (
            <Link key={v} className={`chip ${(status ?? '') === v ? 'on' : ''}`} href={href({ status: v || undefined })}>{l}<span className="n">{n}</span></Link>
          ))}
        </div>
      </form>
      {folders.length > 0 && (
        <div className="filters" style={{ marginBottom: 12 }}>
          <span className="faint" style={{ fontSize: 12, alignSelf: 'center' }}>Folder</span>
          <Link className={`chip ${!sp.folder ? 'on' : ''}`} href={href({ folder: undefined })}>Any</Link>
          {folders.map((f) => <Link key={f} className={`chip ${sp.folder === f ? 'on' : ''}`} href={href({ folder: f })}>{f}<span className="n">{rows.filter((r) => r.folder === f && r.status !== 'archived').length}</span></Link>)}
          {rows.some((r) => !r.folder) && <Link className={`chip ${sp.folder === '-' ? 'on' : ''}`} href={href({ folder: '-' })}>No folder</Link>}
        </div>
      )}

      {rows.length === 0 ? (
        <div className="card">
          <Empty icon="flow" title="No custom workflows yet"
            body="Build a separate journey for each audience: a nurture series for pharmacy contacts, another for everyone else, a fast track for hot leads. Start from a template or a blank canvas."
            action={manage ? <Link className="btn primary" href={`/b/${biz}/workflows/new`}><Icon n="plus" s={14} />Create workflow</Link> : undefined} />
          {manage && (
            <div className="wf-gallery" style={{ padding: '0 16px 16px' }}>
              {WORKFLOW_TEMPLATES.slice(0, 3).map((t) => (
                <Link key={t.key} className="wf-tpl" href={`/b/${biz}/workflows/new?template=${t.key}`}>
                  <b>{t.name}</b><span>{t.description}</span>
                </Link>
              ))}
            </div>
          )}
        </div>
      ) : shown.length === 0 ? (
        <div className="card"><Empty icon="search" title="Nothing matches" body={<>No workflows match these filters. <Link href={`/b/${biz}/workflows`}>Clear filters</Link></>} /></div>
      ) : (
        <div className="card" style={{ overflow: 'hidden' }}>
          <div className="scroll-x">
            <table className="t wf-table">
              <thead><tr>
                <th>Workflow</th><th>Status</th><th className="r">In it now</th><th className="r">Enrolled</th><th className="r">Goal met</th><th className="r">Emails sent</th><th>Last activity</th><th aria-label="Actions" />
              </tr></thead>
              <tbody>
                {shown.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <Link className="wf-name" href={`/b/${biz}/workflows/${w.id}`}>{w.name}</Link>
                      <div className="wf-meta">
                        {w.folder && <span className="tag">{w.folder}</span>}
                        <span className="faint">{w.trigger}</span>
                        <span className="faint">· {w.audience}</span>
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${STATUS_PILL[w.status]}`}>{WF_STATUS_LABEL[w.status]}</span>
                      {w.hasPending && w.status !== 'draft' && <div className="faint" style={{ fontSize: 11, marginTop: 3 }}>Unpublished edits</div>}
                    </td>
                    <td className="r num">{w.active.toLocaleString('en-GB')}</td>
                    <td className="r num">{w.total.toLocaleString('en-GB')}</td>
                    <td className="r num">{w.goalKind === 'none' ? <span className="faint">No goal</span> : w.total ? `${Math.round((w.goalMet / w.total) * 100)}%` : '—'}</td>
                    <td className="r num">{w.emailsSent.toLocaleString('en-GB')}</td>
                    <td className="faint">{w.lastActivity ? ago(w.lastActivity) : `edited ${ago(w.updatedAt)}`}</td>
                    <td className="r">
                      <div className="wf-actions">
                        <Link className="btn" href={`/b/${biz}/workflows/${w.id}`}>{manage && w.status !== 'archived' ? 'Edit' : 'Open'}</Link>
                        {manage && (
                          <details className="wf-more">
                            <summary className="btn icon" aria-label={`More actions for ${w.name}`}>⋯</summary>
                            <div className="wf-more-m">
                              <Link className="menu-i" href={`/b/${biz}/workflows/${w.id}?tab=performance`}><Icon n="reports" s={13} />Performance</Link>
                              <Link className="menu-i" href={`/b/${biz}/workflows/${w.id}?tab=history`}><Icon n="history" s={13} />Enrollment history</Link>
                              <form action={duplicateWorkflowAction}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="workflow" value={w.id} />
                                <button className="menu-i" type="submit"><Icon n="copy" s={13} />Duplicate</button></form>
                              {(w.status === 'active' || w.status === 'paused') && (
                                <form action={setWorkflowStatusAction}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="workflow" value={w.id} /><input type="hidden" name="back" value="list" />
                                  <input type="hidden" name="op" value={w.status === 'active' ? 'pause' : 'resume'} />
                                  <button className="menu-i" type="submit"><Icon n={w.status === 'active' ? 'octa' : 'check'} s={13} />{w.status === 'active' ? 'Pause' : 'Resume'}</button></form>
                              )}
                              {w.status !== 'archived' && (
                                <form action={setWorkflowStatusAction}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="workflow" value={w.id} /><input type="hidden" name="back" value="list" />
                                  <input type="hidden" name="op" value="archive" />
                                  <button className="menu-i" type="submit" style={{ color: 'var(--crit)' }}><Icon n="x" s={13} />Archive</button></form>
                              )}
                            </div>
                          </details>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <p className="faint" style={{ fontSize: 12, marginTop: 12 }}>
        Each workflow follows its own audience, so you can run a separate journey for every segment. People always leave every workflow when they unsubscribe, bounce or are erased, and every workflow email passes the same pre-send check as campaigns.
      </p>
    </>
  );
}
