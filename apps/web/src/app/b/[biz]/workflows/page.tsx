import { rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import Link from 'next/link';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { db } from '@/lib/db';
import { FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { saveWorkflowAction, toggleWorkflowAction } from './actions';

interface Wf {
  id: string; key: string; name: string; description: string; trigger: string; is_active: boolean; locked: boolean;
  config: { delay_hours?: number; after_hours?: number; body?: string }; waiting: number; done: number; skipped: number;
}

const GROUPS: { title: string; sub: string; keys: string[] }[] = [
  { title: 'Leads and owners', sub: 'Turn genuine engagement into leads for your sales owners.', keys: ['genuine_click_lead', 'reply_hot_lead', 'inbound_lead', 'lead_reminder'] },
  { title: 'Follow-ups', sub: 'One automatic follow-up per email, in the same thread, only when the condition is met. Every follow-up still goes through the pre-send check.', keys: ['no_engagement_followup', 'opened_no_click_followup', 'clicked_no_reply_followup'] },
  { title: 'Bots and compliance', sub: 'Keep bot activity out of your numbers and respect opt-outs.', keys: ['bot_only_tag', 'unsubscribe_stop'] },
];

export default async function WorkflowsPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">Workflows</div><h1>Workflows</h1></div></div>
        <Card title="Choose a business" sub="Each business has its own copy of the prebuilt workflows.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/workflows`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  const manage = can(s.actor, org.id, 'manage');
  const { rows, openTracking } = await withTenant(db(), s.ctx, async (tx) => ({
    rows: rowsOf<Wf>(await tx.execute(sql`
      SELECT w.id, w.key, w.name, w.description, w.trigger, w.is_active, w.locked, w.config,
        (SELECT count(*)::int FROM workflow_enrollments e WHERE e.organization_id = w.organization_id AND e.workflow_id = w.id AND e.status = 'waiting') AS waiting,
        (SELECT count(*)::int FROM workflow_enrollments e WHERE e.organization_id = w.organization_id AND e.workflow_id = w.id AND e.status = 'done') AS done,
        (SELECT count(*)::int FROM workflow_enrollments e WHERE e.organization_id = w.organization_id AND e.workflow_id = w.id AND e.status IN ('skipped', 'cancelled')) AS skipped
      FROM workflows w WHERE w.organization_id = ${org.id} ORDER BY w.sort`)),
    openTracking: rowsOf<{ on: boolean }>(await tx.execute(sql`SELECT open_tracking_enabled AS on FROM organizations WHERE id = ${org.id}`))[0]?.on ?? false,
  }));
  const hidden = <input type="hidden" name="biz" value={biz} />;

  return (
    <div className="page">
      <div className="ph"><div><div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} />Workflows</div><h1>Workflows</h1></div></div>
      {sp.done && <div className="banner ok"><Icon n="check" s={14} /><span>{sp.done === 'toggle' ? 'Workflow updated.' : 'Settings saved. They apply to emails sent from now on.'}</span></div>}
      {sp.error && <div className="banner warn"><Icon n="alert" s={14} /><span>{sp.error === 'forbidden' ? FORBIDDEN : 'Check the hours (1 to 1440) and that the message is not empty.'}</span></div>}
      <div className="banner info"><Icon n="info" s={14} /><span>These run on their own. <b>Genuine</b> means a real person: clicks by email scanners and bots (including the hidden trap link in every email) never count as engagement, never create a lead and never stop a follow-up.</span></div>
      {!manage && <div className="banner"><Icon n="lock" s={14} /><span>Only owners and admins can change workflows.</span></div>}

      {GROUPS.map((g) => (
        <Card key={g.title} title={g.title} sub={g.sub} pad={false}>
          {rows.filter((w) => g.keys.includes(w.key)).map((w) => {
            const hoursKey = w.key === 'lead_reminder' ? 'after_hours' : 'delay_hours';
            const hours = w.config[hoursKey];
            return (
              <div key={w.id} className="wf">
                <h4>
                  {w.name}
                  <span className={`pill ${w.is_active ? 'ok' : ''}`}>{w.locked ? 'Always on' : w.is_active ? 'On' : 'Off'}</span>
                  <span className="tag">When: {w.trigger}</span>
                  {w.key === 'opened_no_click_followup' && !openTracking && <span className="pill warn">Open tracking is off for {org.name}, so this never fires</span>}
                </h4>
                <div style={{ gridRow: 'span 2', display: 'flex', alignItems: 'flex-start' }}>
                  {manage && !w.locked && (
                    <form action={toggleWorkflowAction}>{hidden}<input type="hidden" name="workflow" value={w.id} />
                      <button className={`btn ${w.is_active ? '' : 'primary'}`} type="submit">{w.is_active ? 'Switch off' : 'Switch on'}</button></form>
                  )}
                </div>
                <p>{w.description}</p>
                {(w.waiting + w.done + w.skipped > 0) && (
                  <p className="faint" style={{ fontSize: 12 }}>{w.waiting} waiting · {w.done} follow-ups sent · {w.skipped} not needed (they engaged, replied or opted out)</p>
                )}
                {manage && (hours !== undefined || w.config.body !== undefined) && (
                  <details>
                    <summary>Settings</summary>
                    <form action={saveWorkflowAction} className="form-grid" style={{ marginTop: 10 }}>
                      {hidden}<input type="hidden" name="workflow" value={w.id} />
                      {hours !== undefined && (
                        <label className="field"><span>{w.key === 'lead_reminder' ? 'Remind after (hours)' : 'Wait after delivery (hours)'}</span>
                          <input className="input" type="number" name="hours" min={1} max={1440} defaultValue={hours} required />
                          <small>{Math.round((hours / 24) * 10) / 10} days</small></label>
                      )}
                      {w.config.body !== undefined && (
                        <label className="field wide"><span>Follow-up message (sent as a reply in the same thread)</span>
                          <textarea className="input" name="body" rows={6} defaultValue={w.config.body} maxLength={5000} required />
                          <small>{'Placeholders: {{first_name|there}}, {{company}}, {{sender_name}}. An unsubscribe link and the hidden bot-trap link are added automatically.'}</small></label>
                      )}
                      <div className="field"><button className="btn" type="submit">Save</button></div>
                    </form>
                  </details>
                )}
              </div>
            );
          })}
        </Card>
      ))}
      {rows.length === 0 && <div className="card"><Empty icon="flow" title="No workflows" body="The prebuilt workflows are created with each business. Run the database migrations." /></div>}
    </div>
  );
}
