import { listDeadOutbox, listFailedMessages, maskEmail, scrub, withTenant } from '@signal/db';
import Link from 'next/link';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { db } from '@/lib/db';
import { ago, FORBIDDEN, fmtWhen } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { retryAllMessagesAction, retryMessageAction, retryOutboxAction } from './actions';

const DONE: Record<string, string> = {
  retried: 'Put back in the queue. The worker checks it again before sending (opt-outs, suppressions, daily limits).',
  retried_all: 'Put back in the queue. The worker checks each one again before sending (opt-outs, suppressions, daily limits).',
  jobs: 'Background jobs queued again.',
  skipped: 'Nothing to retry: it was already retried, sent, or cannot be retried.',
};

const STATUS: Record<string, { label: string; pill: string; hint: string }> = {
  failed: { label: 'Failed', pill: 'fail', hint: 'The mail server refused it, or it kept failing after several attempts.' },
  unknown: { label: 'Unknown', pill: 'warn', hint: 'The worker stopped while sending, so it may or may not have gone out. It is never re-sent automatically.' },
};

export default async function FailedSendsPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string; n?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">Failed sends</div><h1>Failed sends</h1></div></div>
        <Card title="Choose a business" sub="Failed sends are listed and retried per business.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/failed`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  const manage = can(s.actor, org.id, 'manage');
  const showAddress = can(s.actor, org.id, 'view_recipients');
  const { messages, jobs } = await withTenant(db(), s.ctx, async (tx) => ({
    messages: await listFailedMessages(tx, org.id, 200),
    jobs: await listDeadOutbox(tx, org.id, 100),
  }));
  const retryable = messages.filter((m) => m.retryable).length;
  const hidden = <input type="hidden" name="biz" value={biz} />;
  const doneText = sp.done === 'retried_all' && sp.n ? `${Number(sp.n) || 0} emails put back in the queue. The worker checks each one again before sending.` : sp.done ? DONE[sp.done] : null;

  return (
    <div className="page">
      <div className="ph"><div><div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} />Failed sends</div><h1>Failed sends</h1></div>
        {manage && retryable > 0 && (
          <form action={retryAllMessagesAction} style={{ marginLeft: 'auto' }}>{hidden}
            <button className="btn primary" type="submit"><Icon n="history" s={14} />Retry all ({retryable})</button>
          </form>
        )}
      </div>
      {doneText && <div className="banner ok"><Icon n="check" s={14} /><span>{doneText}</span></div>}
      {sp.error && <div className="banner warn"><Icon n="alert" s={14} /><span>{sp.error === 'forbidden' ? FORBIDDEN : 'Something went wrong. Try again.'}</span></div>}
      <div className="banner info"><Icon n="info" s={14} /><span>
        <b>Retry only puts an email back in the queue.</b> Before sending, the worker runs the full pre-send check again, so anyone who has since unsubscribed, bounced or been suppressed is still skipped.
        A retried email keeps its Message-ID, so it is the same email, not a second one. Hard bounces and emails from cancelled campaigns cannot be retried.
      </span></div>
      {!manage && <div className="banner"><Icon n="lock" s={14} /><span>Only owners and admins can retry failed sends.</span></div>}

      <Card title="Emails" sub="Emails that failed for good, or whose outcome is unknown after the worker stopped mid-send." pad={false}>
        {messages.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Recipient</th><th>Email</th><th>Status</th><th>Error</th><th className="r">Attempts</th><th>When</th>{manage && <th />}</tr></thead>
            <tbody>{messages.map((m) => {
              const st = STATUS[m.status] ?? STATUS.failed!;
              return (
                <tr key={m.id}>
                  <td>{showAddress ? m.email : maskEmail(m.email)}</td>
                  <td>
                    <div style={{ fontWeight: 500 }}>{m.subject ?? '(no subject)'}</div>
                    <div className="faint" style={{ fontSize: 12 }}>
                      {m.kind === 'followup' ? 'Follow-up' : 'Campaign'}{m.campaign_id && m.campaign_name ? <> · <Link href={`/b/${biz}/campaigns/${m.campaign_id}`}>{m.campaign_name}</Link></> : null}
                      {m.campaign_status === 'cancelled' ? ' (cancelled)' : ''}
                    </div>
                  </td>
                  <td><span className={`pill ${st.pill}`} title={st.hint}>{st.label}</span>{m.bounce_type === 'hard' && <span className="pill fail" style={{ marginLeft: 4 }}>Hard bounce</span>}</td>
                  <td style={{ maxWidth: 360 }}><span className="faint" style={{ fontSize: 12, wordBreak: 'break-word' }}>{m.last_error ? (showAddress ? m.last_error : scrub(m.last_error)) : '—'}</span></td>
                  <td className="r">{m.attempts}{m.retry_count ? <span className="faint" title="Times retried by hand"> · {m.retry_count}×</span> : null}</td>
                  <td title={fmtWhen(m.dispatch_started_at ?? m.created_at)}>{ago(m.dispatch_started_at ?? m.created_at)}</td>
                  {manage && (
                    <td className="r">{m.retryable ? (
                      <form action={retryMessageAction}>{hidden}<input type="hidden" name="message" value={m.id} />
                        <button className="btn" type="submit">Retry</button>
                      </form>
                    ) : <span className="faint" style={{ fontSize: 12 }}>Not retryable</span>}</td>
                  )}
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <Empty icon="check" title="No failed emails" body="Every email was sent, is waiting in the queue, or was held back by the pre-send check on purpose." />}
      </Card>

      <Card title="Background jobs" sub="Jobs (classification, report updates, unsubscribe follow-through) that gave up after 5 attempts. They are safe to run again."
        right={manage && jobs.length > 0 ? <form action={retryOutboxAction}>{hidden}<input type="hidden" name="job" value="all" /><button className="btn" type="submit">Retry all</button></form> : undefined}
        pad={false}>
        {jobs.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Job</th><th>Error</th><th className="r">Attempts</th><th>Queued</th>{manage && <th />}</tr></thead>
            <tbody>{jobs.map((j) => (
              <tr key={j.id}>
                <td><code>{j.topic}</code> <span className="faint">#{j.id}</span></td>
                <td style={{ maxWidth: 420 }}><span className="faint" style={{ fontSize: 12, wordBreak: 'break-word' }}>{j.last_error ?? '—'}</span></td>
                <td className="r">{j.attempts}</td>
                <td title={fmtWhen(j.created_at)}>{ago(j.created_at)}</td>
                {manage && (
                  <td className="r"><form action={retryOutboxAction}>{hidden}<input type="hidden" name="job" value={j.id} /><button className="btn" type="submit">Retry</button></form></td>
                )}
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty icon="check" title="No failed jobs" body="Background jobs are running normally. (With Redis, failed queue jobs are retried by the queue itself.)" />}
      </Card>
    </div>
  );
}
