import { fmtRate, type DnsCheck } from '@signal/db';
import Link from 'next/link';
import { LineChart } from '@/components/charts';
import { BizDot, Card, Empty, Icon, StatusPill, fmt } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { loadDeliverability, type DomainHealth, type TrendPoint } from '@/lib/deliverability';
import { ago, FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { acknowledgeAlertAction, checkDnsAction, saveDomainDnsAction, saveSettingsAction, saveWarmupAction } from './actions';

const DONE: Record<string, string> = {
  checked: 'DNS checked.', saved: 'Domain settings saved. Select "Check now" to re-check.', settings: 'Settings saved.',
  warmup: 'Warm-up saved. The new limit applies to the next email.', ack: 'Alert acknowledged.',
};
const ERR: Record<string, string> = {
  dns: 'The DKIM selector or SPF include is not valid. Use letters, numbers, dots, dashes and underscores only.',
  timezone: 'Choose a time zone such as Europe/London or America/New_York.',
  settings: 'Check the thresholds: percentages above 0 and up to 100, minimum sends 1–100,000, rolling window 1–90 days.',
  email: 'Enter a valid alert email address, or leave it empty.',
  warmup: 'Warm-up needs a start date, a start volume of 1–5,000, growth above 0% and up to 100%, and a target of 1–5,000 (or empty).',
  forbidden: FORBIDDEN,
};
const SEV: Record<string, string> = { critical: 'fail', warning: 'warn', info: '' };
const CHECKS = [['spf', 'SPF'], ['dkim', 'DKIM'], ['dmarc', 'DMARC'], ['mx', 'MX']] as const;
const pctInput = (r: number) => String(Math.round(r * 100_000) / 1000);
const rate = (n: number, d: number) => (d ? fmtRate(n / d) : '—');

/** Last 30 days with gaps filled, rates per 1,000 accepted emails. */
function trendSeries(points: TrendPoint[], now = new Date()) {
  const labels: string[] = [], hard: number[] = [], complaints: number[] = [], unsubs: number[] = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    const key = d.toISOString().slice(0, 10);
    const p = points.find((x) => x.day === key);
    const per = (n: number) => (p && p.accepted ? Math.round((n / p.accepted) * 10_000) / 10 : 0);
    labels.push(d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }));
    hard.push(per(p?.hard ?? 0)); complaints.push(per(p?.complaints ?? 0)); unsubs.push(per(p?.unsubs ?? 0));
  }
  return { labels, hard, complaints, unsubs };
}

function CheckRow({ label, status, check }: { label: string; status: string; check: DnsCheck | undefined }) {
  return (
    <tr>
      <td style={{ width: 70, fontWeight: 500 }}>{label}</td>
      <td style={{ width: 100 }}><StatusPill s={status} /></td>
      <td style={{ whiteSpace: 'normal', padding: '8px 12px' }}>
        <div>{check?.summary ?? 'Not checked yet.'}</div>
        {check?.fix && <div style={{ marginTop: 4, fontSize: 12 }}><b>Fix:</b> {check.fix}</div>}
        {check?.records.length ? <div className="faint mono" style={{ marginTop: 4, fontSize: 11, wordBreak: 'break-all' }}>{check.records.slice(0, 2).join(' · ')}</div> : null}
      </td>
    </tr>
  );
}

function DomainCard({ d, biz, manage }: { d: DomainHealth; biz: string; manage: boolean }) {
  const r = d.report;
  return (
    <Card title={d.domain} pad={false}
      sub={d.checkedAt ? `Checked ${ago(d.checkedAt)}` : 'Not checked yet.'}
      right={manage && (
        <form action={checkDnsAction}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="domain" value={d.id} />
          <button className="btn" type="submit">Check now</button></form>
      )}>
      <div className="scroll-x"><table className="t"><tbody>
        {CHECKS.map(([k, l]) => <CheckRow key={k} label={l} status={d.status[k]} check={r?.[k]} />)}
      </tbody></table></div>
      {manage && (
        <form action={saveDomainDnsAction} style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', padding: '10px var(--pad)', borderTop: '1px solid var(--line)' }}>
          <input type="hidden" name="biz" value={biz} /><input type="hidden" name="domain" value={d.id} />
          <label className="field"><span>DKIM selector</span>
            <input className="input" name="dkim_selector" maxLength={63} defaultValue={d.dkimSelector ?? ''} placeholder={r?.dkim.selector ?? 'e.g. google, selector1, brevo'} style={{ width: 180 }} /></label>
          <label className="field"><span>SPF include for your provider</span>
            <input className="input" name="spf_include" maxLength={253} defaultValue={d.spfInclude ?? ''} placeholder="e.g. spf.brevo.com" style={{ width: 220 }} /></label>
          <button className="btn" type="submit">Save</button>
          <small className="faint" style={{ flex: '1 1 260px' }}>Leave empty to use the usual values for Google Workspace, Microsoft 365 and Amazon SES mailboxes.</small>
        </form>
      )}
    </Card>
  );
}

export default async function DeliverabilityPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">All businesses</div><h1>Deliverability</h1></div></div>
        <Card title="Choose a business" sub="Domains, mailboxes and safety limits are set per business.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/deliverability`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  const manage = can(s.actor, org.id, 'manage');
  const d = await loadDeliverability(s.ctx, org.id);
  const t = trendSeries(d.trend);
  const st = d.settings;
  const hidden = <input type="hidden" name="biz" value={biz} />;
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div className="page">
      <div className="ph">
        <div>
          <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} />Deliverability</div>
          <h1>Deliverability</h1>
        </div>
        {manage && d.domains.length > 0 && (
          <form action={checkDnsAction} style={{ marginLeft: 'auto' }}>{hidden}<button className="btn" type="submit"><Icon n="history" s={14} />Check all domains now</button></form>
        )}
      </div>
      {sp.done && DONE[sp.done] && <div className="banner ok"><Icon n="check" s={14} /><span>{DONE[sp.done]}</span></div>}
      {sp.error && ERR[sp.error] && <div className="banner warn"><Icon n="alert" s={14} /><span>{ERR[sp.error]}</span></div>}
      <div className={`banner ${st.autoPause ? 'info' : 'warn'}`}><Icon n="shield" s={14} />
        {st.autoPause
          ? <span><b>Auto-pause is on.</b> After {fmt(st.minSends)} emails, a campaign or mailbox is paused if hard bounces pass {fmtRate(st.maxBounceRate)}, spam complaints pass {fmtRate(st.maxComplaintRate)} or unsubscribes pass {fmtRate(st.maxUnsubscribeRate)}. You get an alert here and by email.</span>
          : <span><b>Auto-pause is off</b> for this business. Bad lists can damage your domain&apos;s reputation before anyone notices. Switch it on below.</span>}
      </div>

      <Card title="Alerts" sub="Open problems, most serious first. Acknowledge once dealt with." pad={false}>
        {d.alerts.length ? (
          <div className="scroll-x"><table className="t"><tbody>
            {d.alerts.map((a) => (
              <tr key={a.id}>
                <td style={{ width: 90 }}><span className={`pill ${SEV[a.severity] ?? ''}`} style={{ textTransform: 'capitalize' }}>{a.severity}</span></td>
                <td style={{ whiteSpace: 'normal', padding: '8px 12px' }}>
                  <div style={{ fontWeight: 500 }}>{a.title}</div>
                  <div className="faint" style={{ fontSize: 12 }}>{a.target}</div>
                  <div style={{ fontSize: 12, marginTop: 2 }}>{a.action}</div>
                </td>
                <td className="faint" style={{ width: 90 }}>{ago(a.createdAt)}</td>
                <td className="r" style={{ width: 130 }}>{manage && (
                  <form action={acknowledgeAlertAction}>{hidden}<input type="hidden" name="alert" value={a.id} /><button className="btn" type="submit">Acknowledge</button></form>
                )}</td>
              </tr>
            ))}
          </tbody></table></div>
        ) : <Empty icon="check" title="No open alerts" body="Auto-pauses and failing DNS checks appear here." />}
      </Card>

      <Card title="Bounce and complaint trend" sub="Last 30 days, per 1,000 emails accepted that day (‰). 10‰ = 1%."
        right={<div className="legend">
          <span><span className="sw" style={{ background: 'var(--crit)' }} />Hard bounces</span>
          <span><span className="sw" style={{ background: 'var(--unc)' }} />Complaints</span>
          <span><span className="sw" style={{ background: 'var(--text3)' }} />Unsubscribes</span></div>}>
        {d.trend.length ? (
          <LineChart labels={t.labels} unit="‰" tipPrefix="" series={[
            { name: 'Hard bounces', data: t.hard, color: 'var(--crit)', area: true },
            { name: 'Complaints', data: t.complaints, color: 'var(--unc)' },
            { name: 'Unsubscribes', data: t.unsubs, color: 'var(--text3)', muted: true },
          ]} />
        ) : <Empty icon="deliver" title="No sending in the last 30 days" body="The trend appears once campaigns have sent." />}
      </Card>

      <h2 style={{ fontSize: 15, margin: '8px 0 0' }}>Domain health</h2>
      {d.domains.length ? d.domains.map((x) => <DomainCard key={x.id} d={x} biz={biz} manage={manage} />)
        : <div className="card"><Empty icon="domain" title="No sending domains yet" body={<>Add a mailbox on the <Link href={`/b/${biz}/domains`}>Mailboxes</Link> page; its domain appears here.</>} /></div>}

      <Card title="Mailboxes: warm-up and safety" pad={false}
        sub={`Today's limit is the lower of the daily limit and the warm-up ramp. Rates cover the last ${st.rollingDays} days.`}>
        {d.mailboxes.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Mailbox</th><th>Status</th><th className="r">Sent today</th><th>Warm-up</th><th className="r">Sent ({st.rollingDays} d)</th><th className="r">Hard bounces</th><th className="r">Complaints</th><th className="r">Unsubscribes</th></tr></thead>
            <tbody>{d.mailboxes.map((m) => (
              <tr key={m.id}>
                <td>{m.address}</td>
                <td style={{ whiteSpace: 'normal' }}><span className={`pill ${m.status === 'active' ? 'ok' : m.status === 'paused' ? 'warn' : 'fail'}`} style={{ textTransform: 'capitalize' }}>{m.status}</span>
                  {m.pausedReason && <div className="faint" style={{ fontSize: 11.5, maxWidth: 260 }}>{m.pausedReason}</div>}</td>
                <td className="r"><b>{fmt(m.sentToday)}</b><span className="faint"> / {fmt(m.limitToday)}</span></td>
                <td style={{ whiteSpace: 'normal', minWidth: 220 }}>
                  {m.warmup
                    ? <div style={{ fontSize: 12 }}>Day {m.warmup.day > 0 ? m.warmup.day : 'not started'} · {fmt(m.limitToday)}/day today{m.warmup.daysLeft ? ` · ${m.warmup.daysLeft} days to ${fmt(Math.min(m.warmup.target ?? m.dailyLimit, m.dailyLimit))}/day` : ' · at target'}</div>
                    : <div className="faint" style={{ fontSize: 12 }}>Off · daily limit {fmt(m.dailyLimit)}</div>}
                  {manage && (
                    <details style={{ marginTop: 4 }}>
                      <summary className="faint" style={{ cursor: 'pointer', fontSize: 12 }}>Warm-up settings</summary>
                      <form action={saveWarmupAction} className="form-grid" style={{ marginTop: 6, gridTemplateColumns: 'repeat(2,minmax(110px,1fr))' }}>
                        {hidden}<input type="hidden" name="mailbox" value={m.id} />
                        <label className="check field wide"><input type="checkbox" name="enabled" defaultChecked={!!m.warmup} /> Warm up this mailbox</label>
                        <label className="field"><span>Start date</span><input className="input" type="date" name="start_date" defaultValue={m.warmup?.startDate ?? today} /></label>
                        <label className="field"><span>Day-1 volume</span><input className="input" type="number" name="start_volume" min={1} max={5000} defaultValue={m.warmup?.startVolume ?? 20} /></label>
                        <label className="field"><span>Daily growth %</span><input className="input" type="number" name="growth_pct" min={1} max={100} step="0.5" defaultValue={m.warmup?.growthPct ?? 20} /></label>
                        <label className="field"><span>Target per day</span><input className="input" type="number" name="target" min={1} max={5000} defaultValue={m.warmup?.target ?? ''} placeholder={String(m.dailyLimit)} /></label>
                        <div className="field wide"><button className="btn" type="submit">Save warm-up</button></div>
                      </form>
                    </details>
                  )}
                </td>
                <td className="r">{fmt(m.rolling.sent)}</td>
                <td className="r">{fmt(m.rolling.hard)} <span className="faint">{rate(m.rolling.hard, m.rolling.sent)}</span></td>
                <td className="r">{fmt(m.rolling.complaints)} <span className="faint">{rate(m.rolling.complaints, m.rolling.sent)}</span></td>
                <td className="r">{fmt(m.rolling.unsubs)} <span className="faint">{rate(m.rolling.unsubs, m.rolling.sent)}</span></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty icon="inbox" title="No mailboxes" body={<>Add one on the <Link href={`/b/${biz}/domains`}>Mailboxes</Link> page.</>} />}
      </Card>

      <Card title="Safety settings" sub="Applies to every campaign and mailbox in this business.">
        {manage ? (
          <form action={saveSettingsAction} className="form-grid">
            {hidden}
            <label className="check field wide"><input type="checkbox" name="auto_pause" defaultChecked={st.autoPause} /> Pause campaigns and mailboxes automatically when a limit is passed (recommended)</label>
            <label className="field"><span>Hard bounce limit %</span><input className="input" name="max_bounce_pct" type="number" step="0.01" min={0.01} max={100} required defaultValue={pctInput(st.maxBounceRate)} /></label>
            <label className="field"><span>Spam complaint limit %</span><input className="input" name="max_complaint_pct" type="number" step="0.01" min={0.01} max={100} required defaultValue={pctInput(st.maxComplaintRate)} />
              <small>Gmail and Yahoo require under 0.3%.</small></label>
            <label className="field"><span>Unsubscribe limit %</span><input className="input" name="max_unsubscribe_pct" type="number" step="0.01" min={0.01} max={100} required defaultValue={pctInput(st.maxUnsubscribeRate)} /></label>
            <label className="field"><span>Only judge after this many emails</span><input className="input" name="min_sends" type="number" min={1} max={100000} required defaultValue={st.minSends} /></label>
            <label className="field"><span>Mailbox window (days)</span><input className="input" name="rolling_days" type="number" min={1} max={90} required defaultValue={st.rollingDays} /></label>
            <label className="field"><span>Business time zone</span><input className="input" name="timezone" required maxLength={64} defaultValue={st.timezone} placeholder="Europe/London" />
              <small>Used for send windows when a contact has no time zone.</small></label>
            <label className="field"><span>Alert email (optional)</span><input className="input" name="alert_email" type="email" maxLength={320} defaultValue={st.alertEmail ?? ''} placeholder="Owners and admins" /></label>
            <div className="form-actions"><button className="btn primary" type="submit">Save settings</button></div>
          </form>
        ) : <div className="faint">Owners and admins can change these. {FORBIDDEN}</div>}
      </Card>
      <div className="faint" style={{ fontSize: 12 }}>Send windows (for example Mon–Fri 09:00–17:00 in each recipient&apos;s time zone) and A/B subject tests are set when you <Link href={`/b/${biz}/campaigns/new`}>create a campaign</Link>.</div>
    </div>
  );
}
