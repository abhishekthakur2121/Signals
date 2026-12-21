import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Card, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { ago, fmtWhen, UUID } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { listDeliveries, listWebhooks } from '@/lib/team';
import { sendTestEventAction } from '../../actions';
import { ChooseBusiness, NeedsManage, SettingsHeader } from '../../tabs';

const PILL: Record<string, string> = { delivered: 'ok', failed: 'fail', pending: 'warn', sending: '' };

export default async function DeliveryLogPage({ params, searchParams }: { params: Promise<{ biz: string; id: string }>; searchParams: Promise<{ done?: string }> }) {
  const { biz, id } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') return <ChooseBusiness businesses={s.scope.businesses} path="settings/webhooks" />;
  const org = s.scope.org;
  const header = <SettingsHeader biz={biz} org={org} tab="webhooks" title="Webhook delivery log" />;
  if (!can(s.actor, org.id, 'manage')) return <div className="page">{header}<NeedsManage /></div>;
  if (!UUID.test(id)) notFound();
  const hook = (await listWebhooks(s.ctx, org.id)).find((h) => h.id === id);
  if (!hook) notFound();
  const rows = await listDeliveries(s.ctx, org.id, id);

  return (
    <div className="page">
      {header}
      {sp.done === 'test' && <div className="banner ok"><Icon n="check" s={14} /><span>Test event queued. The worker sends it within a few seconds{hook.active ? '' : ' once the endpoint is resumed'}; refresh to see the result.</span></div>}
      <Card pad={false} title={<span style={{ overflowWrap: 'anywhere' }}>{hook.url}</span>} sub="The newest 100 deliveries. Retries keep the same event id."
        right={<div style={{ display: 'flex', gap: 8 }}>
          <Link className="btn" href={`/b/${biz}/settings/webhooks`}>Back</Link>
          <form action={sendTestEventAction}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="endpoint" value={id} />
            <button className="btn" type="submit">Send test event</button></form>
        </div>}>
        {rows.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Event</th><th>Status</th><th className="r">Attempts</th><th>Response</th><th>Created</th><th>Last try / next try</th></tr></thead>
            <tbody>{rows.map((d) => (
              <tr key={d.id}>
                <td><code>{d.eventType}</code><div className="faint mono" style={{ fontSize: 11 }}>{d.eventId}</div></td>
                <td><span className={`pill ${PILL[d.status] ?? ''}`}>{d.status === 'pending' && d.attempts > 0 ? 'retrying' : d.status}</span></td>
                <td className="r num">{d.attempts}</td>
                <td>{d.lastStatusCode != null ? <span className="mono">HTTP {d.lastStatusCode}</span> : null}
                  {d.lastError && <div className="faint" style={{ fontSize: 11.5, maxWidth: 360, overflowWrap: 'anywhere' }}>{d.lastError}</div>}</td>
                <td className="faint" title={fmtWhen(d.createdAt)}>{ago(d.createdAt)}</td>
                <td className="faint">{d.lastAttemptAt ? ago(d.lastAttemptAt) : '—'}
                  {d.status === 'pending' && <div style={{ fontSize: 11.5 }}>next {fmtWhen(d.nextAttemptAt)}</div>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <div className="faint" style={{ padding: 16, fontSize: 12 }}>Nothing sent yet. Use “Send test event” to try the endpoint.</div>}
      </Card>
    </div>
  );
}
