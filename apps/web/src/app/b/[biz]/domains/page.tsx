import Link from 'next/link';
import { BizDot, Card, Empty, Icon, StatusPill, fmt } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { emailMode, envVarSet, listDomains } from '@/lib/mailboxes';
import { ago, FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { addMailboxAction, toggleMailboxAction, updateMailboxAction } from './actions';

const DONE: Record<string, string> = { added: 'Mailbox added. Pick it when you create a campaign.', saved: 'Mailbox saved.' };
const ERR: Record<string, string> = {
  address: 'Enter a valid sending address (like jonathan@yourcompany.com) and a sender name.',
  limit: 'The daily limit must be a whole number from 1 to 5,000.',
  smtp_ref: 'The SMTP setting name must be capital letters, numbers and underscores, starting with a letter (like SMTP_URL_SALES).',
  domain_taken: 'That domain is already set up by another business in Signal. Each domain belongs to one business.',
  address_taken: 'That address is already a mailbox (here or in another business).',
  forbidden: FORBIDDEN,
};
const STATUS_PILL: Record<string, string> = { active: 'ok', paused: 'warn', restricted: 'fail', disconnected: 'fail' };

export default async function MailboxesPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">All businesses</div><h1>Mailboxes</h1></div></div>
        <Card title="Choose a business" sub="Each business sends from its own domains and mailboxes.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/domains`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  if (!can(s.actor, org.id, 'manage')) return <div className="page"><div className="card"><Empty icon="lock" title="Owner or Admin role needed" body={FORBIDDEN} /></div></div>;
  const domains = await listDomains(s.ctx, org.id);
  const mode = emailMode();
  const hidden = <input type="hidden" name="biz" value={biz} />;

  return (
    <div className="page">
      <div className="ph"><div>
        <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} />Mailboxes</div>
        <h1>Domains & mailboxes</h1>
      </div></div>

      {mode.mode === 'capture' ? (
        <div className="banner info"><Icon n="shield" s={14} />
          <span><b>Test mode:</b> no email leaves this computer. Everything is kept in the <Link href={`/b/${biz}/mail`}>Test inbox</Link> so you can read it and click its links. To send for real, set <code>EMAIL_MODE=smtp</code>, <code>SMTP_URL</code> and <code>EMAIL_ALLOWLIST</code> on the server and restart.</span></div>
      ) : (
        <div className="banner warn"><Icon n="alert" s={14} />
          <span><b>Sending for real</b> through SMTP. {mode.allowAll ? 'Every contact can be emailed (EMAIL_ALLOW_ALL=1).' : `Only ${mode.allowlist} allow-listed ${mode.allowlist === 1 ? 'address or domain' : 'addresses or domains'} can receive email; everyone else is held back.`}</span></div>
      )}
      {sp.done && DONE[sp.done] && <div className="banner ok"><Icon n="check" s={14} /><span>{DONE[sp.done]}</span></div>}
      {sp.error && ERR[sp.error] && <div className="banner warn"><Icon n="alert" s={14} /><span>{ERR[sp.error]}</span></div>}

      {domains.length ? domains.map((d) => (
        <Card key={d.id} title={d.domain} pad={false}
          right={<span style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>SPF <StatusPill s={d.spf} /> DKIM <StatusPill s={d.dkim} /> DMARC <StatusPill s={d.dmarc} /></span>}
          sub={<>{d.checkedAt ? `DNS checked ${ago(d.checkedAt)}. ` : 'DNS not checked yet. Set up SPF, DKIM and DMARC with your email provider before sending at volume. '}
            <Link href={`/b/${biz}/deliverability`}>Details, fixes and warm-up</Link></>}>
          {d.mailboxes.length ? (
            <div className="scroll-x"><table className="t">
              <thead><tr><th>Mailbox</th><th>Status</th><th>Sends through</th><th className="r">Sent today / today&apos;s limit</th><th>Daily limit & SMTP setting</th><th>Last sent</th><th /></tr></thead>
              <tbody>{d.mailboxes.map((m) => {
                const ref = m.smtpRef ?? 'SMTP_URL';
                return (
                  <tr key={m.id}>
                    <td><div style={{ fontWeight: 500 }}>{m.displayName}</div><div className="faint" style={{ fontSize: 11.5 }}>{m.address}</div></td>
                    <td><span className={`pill ${STATUS_PILL[m.status] ?? ''}`} style={{ textTransform: 'capitalize' }}>{m.status}</span>
                      {m.pausedReason && <div className="faint" style={{ fontSize: 11, maxWidth: 220, whiteSpace: 'normal' }}>{m.pausedReason}</div>}</td>
                    <td>
                      <code>{m.smtpRef ?? 'SMTP_URL'}</code>{!m.smtpRef && <span className="faint"> (default)</span>}
                      {mode.mode === 'smtp' && !envVarSet(ref) && <div><span className="pill warn" title="Not set on the web server; the worker may still have it">not set here</span></div>}
                    </td>
                    <td className="r"><b>{fmt(m.sentToday)}</b><span className="faint"> / {fmt(m.limitToday)}</span>
                      {m.warmupDay !== null && <div className="faint" style={{ fontSize: 11 }} title="Warm-up: today's limit is the lower of the daily limit and the ramp. Change it on the Deliverability page.">
                        warm-up {m.warmupDay > 0 ? `day ${m.warmupDay}` : 'not started'} · {fmt(m.limitToday)} today</div>}</td>
                    <td>
                      <form action={updateMailboxAction} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        {hidden}<input type="hidden" name="mailbox" value={m.id} />
                        <input className="input" name="daily_limit" type="number" min={1} max={5000} required defaultValue={m.dailyLimit} aria-label={`Daily limit for ${m.address}`} style={{ width: 80 }} />
                        <input className="input" name="smtp_ref" maxLength={64} pattern="[A-Za-z][A-Za-z0-9_]{0,63}" defaultValue={m.smtpRef ?? ''} placeholder="SMTP_URL" aria-label={`SMTP setting name for ${m.address}`} style={{ width: 150 }} />
                        <button className="btn" type="submit">Save</button>
                      </form>
                    </td>
                    <td className="faint">{ago(m.lastSentAt)}</td>
                    <td className="r">
                      {(m.status === 'active' || m.status === 'paused') && (
                        <form action={toggleMailboxAction}>{hidden}<input type="hidden" name="mailbox" value={m.id} />
                          <button className="btn" type="submit">{m.status === 'active' ? 'Pause' : 'Resume'}</button></form>
                      )}
                    </td>
                  </tr>
                );
              })}</tbody>
            </table></div>
          ) : <Empty icon="inbox" title="No mailboxes on this domain" body="Add one below." />}
        </Card>
      )) : (
        <div className="card"><Empty icon="domain" title="No sending domains yet" body="Add a mailbox below: its domain is set up for you." /></div>
      )}

      <Card title="Add a mailbox" sub="The address emails are sent from and replies go to. Start low (about 30 a day) on a new mailbox and raise it slowly to protect your reputation.">
        <form action={addMailboxAction} className="form-grid">
          {hidden}
          <label className="field"><span>Email address</span><input className="input" name="address" type="email" required maxLength={320} placeholder="jonathan@yourcompany.com" /></label>
          <label className="field"><span>Sender name</span><input className="input" name="display_name" required maxLength={120} placeholder="Jonathan Smith" />
            <small>Shown as "From" and used for {'{{sender_name}}'}.</small></label>
          <label className="field"><span>Emails per day</span><input className="input" name="daily_limit" type="number" min={1} max={5000} defaultValue={30} required /></label>
          <label className="field"><span>SMTP setting name (optional)</span><input className="input" name="smtp_ref" maxLength={64} pattern="[A-Za-z][A-Za-z0-9_]{0,63}" placeholder="SMTP_URL" />
            <small>Leave empty to use <code>SMTP_URL</code>. To send this mailbox through a different account, put its SMTP address in a server setting such as <code>SMTP_URL_SALES</code> and type that name here. Passwords are never stored in Signal.</small></label>
          <div className="field" style={{ justifyContent: 'flex-end' }}><button className="btn primary" type="submit"><Icon n="plus" s={14} />Add mailbox</button></div>
        </form>
      </Card>
    </div>
  );
}
