import Link from 'next/link';
import { notFound } from 'next/navigation';
import { indexSteps, parseSteps0, STEP_TEXT, stepTitle } from '@signal/db/workflow-graph';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { contactWorkflows } from '@/lib/custom-workflows';
import { getLead, listOwners, STATUS_LABEL, type Activity } from '@/lib/leads';
import { ago, FORBIDDEN, fmtWhen, UUID } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { addNoteAction, reassignLeadAction, setLeadStatusAction } from '../actions';
import { completeTaskAction, unenrollAction } from '../../workflows/custom-actions';

const BASIS: Record<string, string> = { consent: 'Consent', legitimate_interests: 'Legitimate interests', contract: 'Contract', soft_opt_in: 'Soft opt-in' };
const DONE: Record<string, string> = { status: 'Status updated.', owner: 'Owner changed. They have been emailed.', note: 'Note added.', task: 'Task marked as done.', unenroll: 'Removed from the workflow.' };
const WF_STATUS: Record<string, [string, string]> = { active: ['In workflow', 'ok'], completed: ['Completed', ''], goal_met: ['Goal met', 'ok'], exited: ['Left', ''], failed: ['Failed', 'fail'] };

function describe(a: Activity): { text: string; tone: 'good' | 'bad' | 'info' | '' } {
  const d = a.detail as Record<string, string | number | boolean | string[] | null>;
  switch (a.kind) {
    case 'genuine_click': return { text: `Genuinely clicked "${d.linkLabel ?? 'a link'}"${d.campaign ? ` in ${d.campaign}` : ''}`, tone: 'good' };
    case 'human_open': return { text: `Opened${d.campaign ? ` ${d.campaign}` : ' an email'} (person, not a pre-load)`, tone: 'good' };
    case 'reply': return { text: `Replied${d.snippet ? `: “${String(d.snippet).slice(0, 400)}”` : ''}`, tone: 'good' };
    case 'inbound_form': return { text: `Filled in the website form "${d.form}"${d.message ? `: “${String(d.message).slice(0, 400)}”` : ''}${d.consent ? ' (agreed to marketing)' : ''}`, tone: 'good' };
    case 'bot_click': return { text: `Clicks by a scanner or bot were ignored${Array.isArray(d.reasons) && d.reasons.length ? ` (${d.reasons.join(', ').replace(/_/g, ' ')})` : ''}`, tone: 'bad' };
    case 'auto_reply': return { text: 'Automatic reply (out of office); not counted', tone: '' };
    case 'assigned': return { text: `Assigned to ${d.owner} · ${d.reason}`, tone: 'info' };
    case 'status': return { text: `Status: ${STATUS_LABEL[d.from as keyof typeof STATUS_LABEL] ?? d.from} → ${STATUS_LABEL[d.to as keyof typeof STATUS_LABEL] ?? d.to}`, tone: 'info' };
    case 'note': return { text: String(d.text ?? ''), tone: '' };
    case 'notified': return { text: `Emailed ${d.to} about this lead${d.workflow ? ` (workflow "${d.workflow}")` : ''}`, tone: '' };
    case 'followup_sent': return { text: d.workflow ? `Workflow email sent (${d.workflow}): ${d.subject ?? ''}` : `Automatic follow-up sent: ${d.subject ?? ''}`, tone: 'info' };
    case 'unsubscribed': return { text: 'Unsubscribed. No more marketing email will be sent.', tone: 'bad' };
    case 'bounce': return { text: 'Email bounced', tone: 'bad' };
    default: return { text: a.kind, tone: '' };
  }
}

export default async function LeadPage({ params, searchParams }: { params: Promise<{ biz: string; id: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz, id } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s || !UUID.test(id)) notFound();
  if (s.scope.kind !== 'org') notFound();
  const org = s.scope.org;
  if (!can(s.actor, org.id, 'work_leads')) {
    return <div className="page"><div className="card"><Empty icon="lock" title="Leads need a sales or admin role" body={FORBIDDEN} /></div></div>;
  }
  const data = await getLead(s.ctx, id);
  if (!data) notFound();
  const { lead: l, activities, emails, waiting } = data;
  const wf = await contactWorkflows(s.ctx, org.id, l.contact_id);
  const manageWf = can(s.actor, org.id, 'manage');
  const owners = (await listOwners(s.ctx, org.id)).filter((o) => o.active || o.id === l.owner_id);
  const name = [l.first_name, l.last_name].filter(Boolean).join(' ') || l.email;
  const hot = l.score >= l.hot_threshold;

  return (
    <div className="page">
      <div className="ph">
        <div>
          <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} /><Link href={`/b/${biz}/leads`}>Leads</Link><Icon n="chevR" s={12} />{name}</div>
          <h1 style={{ display: 'flex', gap: 10, alignItems: 'center' }}>{name}<span className={`score ${hot ? 'hot' : l.score >= l.lead_threshold ? 'warm' : ''}`}>{l.score}</span>{hot && <span className="pill ok">Hot</span>}</h1>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <a className="btn primary" href={`mailto:${encodeURIComponent(l.email)}`}><Icon n="campaign" s={14} />Email {l.first_name ?? 'them'}</a>
        </div>
      </div>
      {sp.done && DONE[sp.done] && <div className="banner ok"><Icon n="check" s={14} /><span>{DONE[sp.done]}</span></div>}
      {sp.error && <div className="banner warn"><Icon n="alert" s={14} /><span>{sp.error === 'forbidden' ? FORBIDDEN : 'That change could not be made.'}</span></div>}
      {l.contact_status !== 'active' && <div className="banner warn"><Icon n="alert" s={14} /><span>This person is <b>{l.contact_status}</b>. Do not send them marketing email; reply only to direct questions.</span></div>}

      <div className="row">
        <div className="stack">
          <Card title="Status and owner">
            <div className="stack">
              <div>
                <div className="faint" style={{ fontSize: 12, marginBottom: 6 }}>Status: <b style={{ color: 'var(--text)' }}>{STATUS_LABEL[l.status]}</b>{l.status !== 'new' && l.status !== 'engaged' ? ' · automatic follow-ups are stopped' : ''}</div>
                <div className="filters">
                  {(['new', 'contacted', 'qualified', 'won', 'lost'] as const).map((st) => (
                    <form key={st} action={setLeadStatusAction}>
                      <input type="hidden" name="biz" value={biz} /><input type="hidden" name="lead" value={l.id} /><input type="hidden" name="status" value={st} />
                      <button type="submit" className={`chip ${l.status === st ? 'on' : ''}`} aria-pressed={l.status === st}>{STATUS_LABEL[st]}</button>
                    </form>
                  ))}
                </div>
              </div>
              <form action={reassignLeadAction} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <input type="hidden" name="biz" value={biz} /><input type="hidden" name="lead" value={l.id} />
                <label className="field" style={{ flex: '1 1 200px' }}><span>Owner</span>
                  <select className="input" name="owner" defaultValue={l.owner_id ?? ''} required>
                    <option value="" disabled>Choose an owner</option>
                    {owners.map((o) => <option key={o.id} value={o.id}>{o.name} ({o.email})</option>)}
                  </select>
                </label>
                <button className="btn" type="submit">Assign and email them</button>
              </form>
              {owners.length === 0 && <div className="faint" style={{ fontSize: 12 }}>No owners yet. <Link href={`/b/${biz}/leads/setup`}>Add Jonathan or another owner</Link>.</div>}
              {l.assigned_at && <div className="faint" style={{ fontSize: 12 }}>Assigned {fmtWhen(l.assigned_at)} to {l.owner_name} ({l.owner_email})</div>}
            </div>
          </Card>

          <Card title="Timeline" sub="Newest first. Bot activity is shown so you can see it was filtered, but it never adds points.">
            <form action={addNoteAction} style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <input type="hidden" name="biz" value={biz} /><input type="hidden" name="lead" value={l.id} />
              <input className="input" name="note" placeholder="Add a note (call outcome, next step…)" aria-label="Note" maxLength={2000} style={{ flex: 1 }} required />
              <button className="btn" type="submit">Add note</button>
            </form>
            <ul className="timeline">
              {activities.map((a) => {
                const d = describe(a);
                return (
                  <li key={a.id}>
                    <span className={`dot ${d.tone}`} aria-hidden="true" />
                    <span>{d.text}{a.points ? <b style={{ color: 'var(--human)' }}> +{a.points}</b> : null}{a.actor ? <span className="faint"> · {a.actor}</span> : null}</span>
                    <span className="when" title={fmtWhen(a.at)}>{ago(a.at)}</span>
                  </li>
                );
              })}
            </ul>
          </Card>
        </div>

        <div className="stack">
          <Card title="Person">
            <dl className="kv">
              <dt>Email</dt><dd>{l.email}</dd>
              <dt>Company</dt><dd>{l.company ?? '—'}</dd>
              {l.custom_fields?.phone && <><dt>Phone</dt><dd>{l.custom_fields.phone}</dd></>}
              <dt>Source</dt><dd style={{ textTransform: 'capitalize' }}>{l.source}{l.first_campaign ? ` · ${l.first_campaign}` : ''}{l.source_detail ? ` · ${l.source_detail}` : ''}</dd>
              <dt>Lawful basis</dt><dd>{l.lawful_basis ? BASIS[l.lawful_basis] ?? l.lawful_basis : '—'} · {l.recipient_type}</dd>
              <dt>Tags</dt><dd>{l.tags.length ? l.tags.map((t) => <span key={t} className="tag" style={{ marginRight: 4 }}>{t}</span>) : '—'}</dd>
            </dl>
          </Card>
          <Card title="Score" sub={`Lead at ${l.lead_threshold} points, hot at ${l.hot_threshold}.`}>
            <dl className="kv">
              <dt>Genuine clicks</dt><dd>{l.genuine_clicks} <span className="faint">(30 for the first, 10 for each other link)</span></dd>
              <dt>Replies</dt><dd>{l.replies} <span className="faint">(50 each)</span></dd>
              <dt>Bot clicks</dt><dd>{l.bot_clicks} <span className="faint">(ignored)</span></dd>
            </dl>
          </Card>
          <Card title="Emails to this person" pad={false}>
            {emails.length ? (
              <table className="t"><tbody>
                {emails.map((m) => (
                  <tr key={m.id}>
                    <td style={{ whiteSpace: 'normal' }}>{m.subject ?? m.campaign ?? 'Email'}{m.kind === 'followup' && <span className="tag" style={{ marginLeft: 6 }}>follow-up</span>}
                      {m.blocked_reason && <div className="faint" style={{ fontSize: 11.5 }}>Blocked: {m.blocked_reason}</div>}</td>
                    <td className="faint">{m.status}</td>
                    <td className="faint">{ago(m.accepted_at ?? m.created_at)}</td>
                  </tr>
                ))}
              </tbody></table>
            ) : <div className="card-b faint">None yet.</div>}
          </Card>
          {(wf.enrollments.length > 0 || wf.tasks.length > 0) && (
            <Card title="Workflows" sub="Custom workflows this person is in or has been through." pad={false}>
              {wf.enrollments.map((e) => {
                const [label, tone] = WF_STATUS[e.status] ?? [e.status, ''];
                const st = e.currentStep ? indexSteps(parseSteps0(e.steps).steps).get(e.currentStep)?.step : null;
                return (
                  <div key={e.enrollmentId} className="wf" style={{ gridTemplateColumns: '1fr auto' }}>
                    <h4><Link href={`/b/${biz}/workflows/${e.workflowId}`}>{e.name}</Link>{e.folder && <span className="tag">{e.folder}</span>}<span className={`pill ${tone}`}>{label}</span></h4>
                    <div style={{ gridRow: 'span 2' }}>
                      {manageWf && e.status === 'active' && (
                        <form action={unenrollAction}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="workflow" value={e.workflowId} />
                          <input type="hidden" name="enrollment" value={e.enrollmentId} /><input type="hidden" name="back" value={`/b/${biz}/leads/${l.id}?done=unenroll`} />
                          <button className="btn" type="submit">Unenroll</button></form>
                      )}
                    </div>
                    <p className="faint" style={{ fontSize: 12 }}>
                      {e.status === 'active'
                        ? <>Now: {st ? `${STEP_TEXT[st.type].label}${stepTitle(st) !== STEP_TEXT[st.type].label ? ` · ${stepTitle(st)}` : ''}` : 'starting'} · next {new Date(e.nextRunAt).getTime() <= Date.now() ? 'now' : fmtWhen(e.nextRunAt)}</>
                        : e.exitReason ?? 'Reached the end'} · enrolled {ago(e.enrolledAt)}
                    </p>
                  </div>
                );
              })}
              {wf.tasks.length > 0 && (
                <div className="card-b">
                  <div className="sec-t">Tasks</div>
                  <ul className="steps">{wf.tasks.map((t) => (
                    <li key={t.id} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span style={{ textDecoration: t.status === 'done' ? 'line-through' : undefined }}><b>{t.title}</b></span>
                      <span className="faint" style={{ fontSize: 12 }}>{t.owner ?? 'No owner'} · due {fmtWhen(t.due_at)}{t.workflow ? ` · ${t.workflow}` : ''}</span>
                      {t.status === 'open'
                        ? <form action={completeTaskAction} style={{ marginLeft: 'auto' }}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="lead" value={l.id} /><input type="hidden" name="task" value={t.id} /><button className="btn" type="submit"><Icon n="check" s={13} />Done</button></form>
                        : <span className="pill ok" style={{ marginLeft: 'auto' }}>Done</span>}
                    </li>
                  ))}</ul>
                </div>
              )}
            </Card>
          )}
          {waiting.length > 0 && (
            <Card title="Waiting automations">
              <ul className="steps">{waiting.map((w, i) => <li key={i}><b>{w.name}</b> · checks {fmtWhen(w.due_at)}</li>)}</ul>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
