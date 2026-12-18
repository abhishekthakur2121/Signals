import { WEBHOOK_EVENTS } from '@signal/db/schema';
import Link from 'next/link';
import { OnceForm } from '@/components/once-form';
import { Card } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { ago, FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { listWebhooks } from '@/lib/team';
import { createWebhookAction, deleteWebhookAction, rotateWebhookSecretAction, sendTestEventAction, toggleWebhookAction } from '../actions';
import { ChooseBusiness, NeedsManage, Notice, SettingsHeader } from '../tabs';

const EVENT_INFO: Record<string, string> = {
  'lead.created': 'A contact becomes a lead (reaches the lead score, replies or uses a website form)',
  'lead.hot': 'A lead reaches the hot score',
  'lead.assigned': 'A lead is given an owner, or reassigned',
  'reply.received': 'Someone replies to an email',
  'contact.unsubscribed': 'Someone unsubscribes',
  'form.submitted': 'A website enquiry form is submitted',
};
const DONE: Record<string, string> = { deleted: 'Endpoint deleted, with its delivery log.' };
const ERR: Record<string, string> = { forbidden: FORBIDDEN };

export default async function WebhooksPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') return <ChooseBusiness businesses={s.scope.businesses} path="settings/webhooks" />;
  const org = s.scope.org;
  const header = <SettingsHeader biz={biz} org={org} tab="webhooks" title="Webhooks" />;
  if (!can(s.actor, org.id, 'manage')) return <div className="page">{header}<NeedsManage /></div>;
  const hooks = await listWebhooks(s.ctx, org.id);
  const hidden = <input type="hidden" name="biz" value={biz} />;

  return (
    <div className="page">
      {header}
      <Notice done={sp.done} error={sp.error} doneText={DONE} errorText={ERR} />

      <Card title="Add an endpoint" sub="Signal POSTs a JSON event to your URL when these things happen. HTTPS only; private and internal network addresses are refused.">
        <OnceForm action={createWebhookAction} submitLabel="Add endpoint" className="form-grid">
          {hidden}
          <label className="field wide"><span>URL</span><input className="input" name="url" type="url" required maxLength={2000} placeholder="https://hooks.yourcompany.com/signal" /></label>
          <label className="field"><span>Description (optional)</span><input className="input" name="description" maxLength={200} placeholder="Zapier: new leads to Slack" /></label>
          <fieldset className="field wide" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend style={{ fontSize: 12, marginBottom: 6 }}>Events</legend>
            {WEBHOOK_EVENTS.map((e) => (
              <label key={e} className="check" style={{ display: 'flex', gap: 6, alignItems: 'baseline', fontSize: 12.5 }}>
                <input type="checkbox" name="events" value={e} defaultChecked={e === 'lead.created'} />
                <span><code>{e}</code> <span className="faint">{EVENT_INFO[e]}</span></span>
              </label>
            ))}
          </fieldset>
        </OnceForm>
      </Card>

      {hooks.map((h) => (
        <Card key={h.id} title={<span style={{ overflowWrap: 'anywhere' }}>{h.url}</span>}
          sub={`${h.description ? `${h.description} · ` : ''}${h.events.join(', ')}`}
          right={<span className={`pill ${h.active ? 'ok' : 'warn'}`}>{h.active ? 'On' : 'Paused'}</span>}>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12, marginBottom: 12 }} className="faint">
            <span>Last 7 days: <b style={{ color: 'var(--text)' }}>{h.delivered}</b> delivered, <b style={{ color: h.failed ? 'var(--crit)' : 'var(--text)' }}>{h.failed}</b> failed</span>
            <span>Waiting or retrying: {h.pending}</span>
            <span>Last response: {h.lastStatus ?? '—'} {h.lastAt ? `(${ago(h.lastAt)})` : ''}</span>
            <span>Secret {h.rotatedAt ? `rotated ${ago(h.rotatedAt)}` : `created ${ago(h.createdAt)}`}</span>
          </div>
          <div className="form-actions" style={{ marginTop: 0 }}>
            <Link className="btn" href={`/b/${biz}/settings/webhooks/${h.id}`}>Delivery log</Link>
            <form action={sendTestEventAction}>{hidden}<input type="hidden" name="endpoint" value={h.id} /><button className="btn" type="submit">Send test event</button></form>
            <form action={toggleWebhookAction}>{hidden}<input type="hidden" name="endpoint" value={h.id} /><button className="btn" type="submit">{h.active ? 'Pause' : 'Resume'}</button></form>
            <form action={deleteWebhookAction}>{hidden}<input type="hidden" name="endpoint" value={h.id} /><button className="btn" type="submit">Delete</button></form>
          </div>
          <div style={{ marginTop: 12 }}>
            <OnceForm action={rotateWebhookSecretAction} submitLabel="Rotate signing secret" primary={false}
              confirm="Rotate the signing secret? The current secret stops working straight away." style={{ display: 'flex', gap: 8 }}>
              {hidden}<input type="hidden" name="endpoint" value={h.id} />
            </OnceForm>
          </div>
        </Card>
      ))}

      <Card title="Checking the signature" sub="Every request has an X-Signal-Signature header. Reject requests whose signature does not match or whose time is more than 5 minutes old.">
        <pre className="pre">{`X-Signal-Signature: t=1765800000,v1=5f2b…            (HMAC-SHA256, hex)
X-Signal-Event: lead.created
X-Signal-Delivery: <event id>                        (same on retries: use it to de-duplicate)

// Node.js
const [t, v1] = header.split(',').map((p) => p.split('=')[1]);
const expected = crypto.createHmac('sha256', SECRET).update(\`\${t}.\${rawBody}\`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected))
  && Math.abs(Date.now() / 1000 - Number(t)) < 300;`}</pre>
        <p className="faint" style={{ fontSize: 12, marginTop: 10 }}>
          Answer with any 2xx status within 10 seconds. Timeouts, 408, 429 and 5xx responses are retried up to 8 times over about 15 hours
          (30 s, 2 min, 8 min, 32 min, 2 h, then every 6 h). Other 4xx responses are not retried. Redirects are not followed.
        </p>
      </Card>
    </div>
  );
}
