import { withTenant } from '@signal/db';
import { notFound } from 'next/navigation';
import { Funnel, TimelineChart } from '@/components/charts';
import { LinkTable, RecipientTable } from '@/components/campaign-client';
import { BizDot, Card, Empty, fmt, Icon, pct, Tip } from '@/components/ui';
import { audit } from '@/lib/audit';
import { can } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { loadCampaignDeliverability } from '@/lib/deliverability';
import { cachedCampaignReport } from '@/lib/cache';
import { getRecipientEvents } from '@/lib/queries';
import { loadDataScope, roleLabel } from '@/lib/scope';
import { campaignControlAction } from '../actions';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fmtDate = (s: string | null) => (s ? new Date(s).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/London' }) : '—');

export default async function CampaignReportPage({ params, searchParams }: { params: Promise<{ biz: string; id: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz, id } = await params;
  const sp = await searchParams;
  if (!UUID.test(id)) notFound();
  const s = await loadDataScope(biz);
  if (!s) return null;
  const c = await cachedCampaignReport(s.ctx, id);
  if (!c) notFound();
  const b = s.actor.directory.find((x) => x.id === c.orgId)!;
  const t = c.totals;
  const failed = t.hard + t.soft;
  const canRecipients = can(s.actor, c.orgId, 'view_recipients');
  const canExport = can(s.actor, c.orgId, 'export');
  const canManage = can(s.actor, c.orgId, 'manage');
  const dlv = await loadCampaignDeliverability(s.ctx, c.orgId, c.id);

  let recipients = null;
  if (canRecipients) {
    const ctx = { ...s.ctx, orgIds: [c.orgId] };
    const ip = await clientIp();
    recipients = await withTenant(db(), ctx, async (tx) => {
      const rows = await getRecipientEvents(tx, c.id);
      await audit(tx, { groupId: s.actor.groupId, organizationId: c.orgId, actorUserId: s.actor.userId,
        action: 'campaign.recipients_viewed', entityType: 'campaign', entityId: c.id, metadata: { rows: rows.length }, ip });
      return rows;
    });
  }

  return (
    <div className="page">
      <div className="ph">
        <div style={{ minWidth: 0 }}>
          <div className="crumb"><BizDot color={b.color} />{b.name}<Icon n="chevR" s={12} />Campaigns<Icon n="chevR" s={12} />Report</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}><h1>{c.name}</h1><span className={`pill ${({ sending: 'ok', completed: 'ok', paused: 'warn', cancelled: 'fail' } as Record<string, string>)[c.status] ?? ''}`} style={{ textTransform: 'capitalize' }}>{c.status}</span></div>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          {canManage && (['sending', 'paused'].includes(c.status)) && (
            <>
              <form action={campaignControlAction}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="campaign" value={c.id} />
                <input type="hidden" name="move" value={c.status === 'sending' ? 'pause' : 'resume'} />
                <button className={`btn ${c.status === 'paused' ? 'primary' : ''}`} type="submit">{c.status === 'sending' ? 'Pause sending' : 'Resume sending'}</button></form>
              <details className="confirm-cancel" style={{ position: 'relative' }}>
                <summary className="btn">Cancel campaign</summary>
                <form action={campaignControlAction} className="card" style={{ position: 'absolute', right: 0, top: 38, zIndex: 5, padding: 12, width: 260 }}>
                  <input type="hidden" name="biz" value={biz} /><input type="hidden" name="campaign" value={c.id} /><input type="hidden" name="move" value="cancel" />
                  <p style={{ margin: '0 0 8px', fontSize: 13 }}>Unsent emails and waiting follow-ups are dropped. This cannot be undone.</p>
                  <button className="btn danger" type="submit">Yes, cancel it</button></form>
              </details>
            </>
          )}
          {canExport && <a className="btn" href={`/api/campaigns/${c.id}/export`} download><Icon n="download" s={14} />Export CSV</a>}
          <span className="btn" aria-disabled="true" title="PDF export is not built yet" style={{ opacity: 0.6 }}><Icon n="download" s={14} />PDF (not built yet)</span>
        </div>
      </div>
      {sp.done && <div className="banner ok"><Icon n="check" s={14} /><span>{({ started: 'Campaign started. Emails go out in the background at the mailbox pace. In test mode they appear in the Test inbox.', paused: 'Sending paused. Nothing more goes out until you resume.', sending: 'Sending resumed.', cancelled: 'Campaign cancelled. Unsent emails were dropped.' } as Record<string, string>)[sp.done] ?? 'Done.'}</span></div>}
      {sp.error === 'forbidden' && <div className="banner warn"><Icon n="alert" s={14} /><span>Only owners and admins can change a campaign.</span></div>}
      {c.status === 'paused' && dlv?.pausedReason && <div className="banner warn"><Icon n="shield" s={14} /><span><b>{dlv.pausedReason}.</b> Fix the cause before resuming; after a resume only new sends count towards the limits. See <a href={`/b/${biz}/deliverability`}>Deliverability</a>.</span></div>}
      {dlv?.sendWindow && <div className="banner"><Icon n="cal" s={14} /><span>Sends only {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].filter((_, i) => dlv.sendWindow!.days.includes(i)).join(', ')} {dlv.sendWindow.start}–{dlv.sendWindow.end} in each recipient&apos;s time zone.</span></div>}
      {dlv?.ab && (
        <Card title="Subject test" pad={false}
          sub={dlv.ab.testPct == null
            ? 'Recipients were split evenly between the subject lines.'
            : dlv.ab.decidedAt
              ? `Tested on ${dlv.ab.testPct}% of recipients; the winner was sent to the rest. Winner totals include those emails.`
              : `Testing on ${dlv.ab.testPct}% of recipients. ${fmt(dlv.ab.held)} more get the winner ${dlv.ab.waitHours} h after the test emails have gone out.`}>
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Subject</th><th className="r">Sent</th><th className="r">Genuine clicks</th><th className="r">Genuine click rate</th><th className="r">Replies</th></tr></thead>
            <tbody>{dlv.ab.variants.map((v) => (
              <tr key={v.variant}>
                <td style={{ whiteSpace: 'normal' }}><b>{String.fromCharCode(65 + v.variant)}.</b> {v.subject} {v.winner && <span className="pill ok">Winner</span>}</td>
                <td className="r">{fmt(v.sent)}</td>
                <td className="r">{fmt(v.genuineClicks)}</td>
                <td className="r">{pct(v.genuineClicks, v.sent)}</td>
                <td className="r">{fmt(v.replies)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
      )}

      <div className="card" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))' }}>
        {([['Business', <span key="b" style={{ display: 'flex', gap: 6, alignItems: 'center' }}><BizDot color={b.color} />{b.name}</span>],
          ['Sending domain', <span key="d" className="mono">{c.domain ?? '—'}</span>], ['Sender mailbox', <span key="m" className="mono">{c.mailbox ?? '—'}</span>],
          ['Template', c.template ?? '—'], ['Started', fmtDate(c.startedAt)], ['Completed', fmtDate(c.completedAt)]] as const).map(([k, v]) => (
          <div key={k} style={{ padding: '10px 14px', borderRight: '1px solid var(--line)', minWidth: 0 }}>
            <div className="faint" style={{ fontSize: 11.5 }}>{k}</div>
            <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{v}</div>
          </div>
        ))}
      </div>

      <div className="split2">
        <Card title="Delivery" sub="What happened at the receiving server">
          <Funnel steps={[
            { l: 'Recipients', v: c.recipients, p: '' },
            { l: 'Attempted', v: t.sent, p: c.blocked ? `${c.blocked} blocked pre-send` : '', tip: <Tip title="Attempted">Recipients minus those blocked by the eligibility check (suppressed, unsubscribed, no lawful basis…).</Tip> },
            { l: 'Accepted by server', v: t.delivered, p: pct(t.delivered, t.sent), tip: <Tip title="Accepted by server" num="2xx accepts" den="attempted">Accepted ≠ inbox. Spam-folder placement is not visible to us.</Tip> },
            { l: 'Failed', v: failed, p: pct(failed, t.sent), fail: true, parts: [{ l: 'hard', v: t.hard, c: 'var(--crit)' }, { l: 'soft', v: t.soft, c: 'color-mix(in oklab,var(--crit) 45%,transparent)' }] },
          ]} />
          <div className="banner" style={{ marginTop: 14 }}><Icon n="info" s={14} /><span><b style={{ color: 'var(--text)' }}>Accepted ≠ inbox.</b> The receiving server took the message. It can still be filtered to spam or quarantined, and inbox placement is not measured.</span></div>
        </Card>

        <Card title="Engagement" sub="Genuine activity first; bots filtered out">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                <span className="faint" style={{ fontSize: 12, width: 56 }}>Clicks</span>
                <span className="num" style={{ fontSize: 15, color: 'var(--text2)' }}>{fmt(t.rawClicks)} raw</span>
                <Icon n="chevR" s={14} style={{ color: 'var(--text3)', alignSelf: 'center' }} />
                <span className="num" style={{ fontSize: 26, fontWeight: 600, color: 'var(--human)', letterSpacing: '-.02em' }}>{fmt(t.human)}</span>
                <span style={{ color: 'var(--human)', fontWeight: 500 }}>genuine</span>
                <span className="faint num" style={{ marginLeft: 'auto' }}>{fmt(c.uniqHuman)} unique people</span>
              </div>
              <div style={{ display: 'flex', height: 28, borderRadius: 5, overflow: 'hidden', gap: 2, marginTop: 8 }}>
                <div className="num" style={{ flex: t.human, background: 'var(--human)', color: '#fff', display: 'flex', alignItems: 'center', paddingLeft: t.human ? 8 : 0, fontSize: 11.5, fontWeight: 600 }}>{t.human || ''}</div>
                <div className="num" style={{ flex: t.auto, background: 'var(--auto-soft)', color: 'var(--auto)', display: 'flex', alignItems: 'center', paddingLeft: 8, fontSize: 11.5, fontWeight: 500, boxShadow: 'inset 0 0 0 1px var(--line)', overflow: 'hidden', whiteSpace: 'nowrap' }}>{t.auto} known automated · {pct(t.auto, t.rawClicks, 0)}</div>
                <div className="num" style={{ flex: t.unc + t.unknown, background: 'var(--unc)', color: '#fff', display: 'flex', alignItems: 'center', paddingLeft: t.unc + t.unknown ? 8 : 0, fontSize: 11.5, fontWeight: 600 }}>{t.unc + t.unknown || ''}</div>
              </div>
              <div className="legend" style={{ marginTop: 8 }}>
                <span><span className="sw" style={{ background: 'var(--human)' }} />Likely human {t.human}</span>
                <span><span className="sw" style={{ background: 'var(--auto)', opacity: 0.45 }} />Known automated {t.auto}</span>
                <span><span className="sw" style={{ background: 'var(--unc)' }} />Uncertain {t.unc}{t.unknown ? ` · unknown ${t.unknown}` : ''}</span>
              </div>
            </div>
            <div style={{ borderTop: '1px solid var(--line)', paddingTop: 14 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                <span className="faint" style={{ fontSize: 12, width: 56 }}>Opens</span>
                <span className="num" style={{ fontSize: 15, color: 'var(--text2)' }}>{fmt(t.rawOpens)} raw</span><span className="tag">indicative</span>
                <Icon n="chevR" s={14} style={{ color: 'var(--text3)', alignSelf: 'center' }} />
                <span className="num" style={{ fontSize: 20, fontWeight: 600, color: 'var(--human)' }}>{fmt(t.humanOpens)}</span><span style={{ color: 'var(--human)', fontWeight: 500 }}>est. human</span>
                <span className="faint num" style={{ marginLeft: 'auto' }}>{pct(t.humanOpens, t.delivered)} of accepted</span>
              </div>
              <div className="faint" style={{ fontSize: 11.5, marginTop: 6 }}><b className="num" style={{ color: 'var(--text2)' }}>{fmt(t.machineOpens)}</b> emails were only &ldquo;opened&rdquo; by Apple Mail Privacy Protection, which preloads images on delivery whether or not the email is read. They are excluded from estimated human opens.</div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 1, background: 'var(--line)', border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden' }}>
              {([['Replies', t.replies, pct(t.replies, t.delivered)], ['Unsubscribes', t.unsubs, pct(t.unsubs, t.delivered, 2)], ['Complaints', t.complaints, pct(t.complaints, t.delivered, 2)]] as const).map(([l, v, p]) => (
                <div key={l} style={{ background: 'var(--panel)', padding: '8px 12px' }}><div className="faint" style={{ fontSize: 11.5 }}>{l}</div><div className="num"><b style={{ fontSize: 16 }}>{v}</b> <span className="faint">{p}</span></div></div>
              ))}
            </div>
          </div>
        </Card>
      </div>

      <Card title="Engagement timeline" sub="Clicks by hours since delivery. Security scanners fire within minutes; people arrive later."
        right={<div className="legend"><span><span className="sw" style={{ background: 'var(--human)' }} />Likely human</span><span><span className="sw" style={{ background: 'var(--unc)' }} />Uncertain</span><span><span className="sw" style={{ background: 'var(--auto)', opacity: 0.5 }} />Known automated</span></div>}>
        <TimelineChart data={c.timeline} />
      </Card>

      <Card title="Link performance" pad={false}>
        <LinkTable links={c.links} />
      </Card>

      <Card title="Who clicked" sub="Genuine clicks shown first. Click a row to see why it was counted or filtered." pad={false}
        right={canRecipients && <span className="tag"><Icon n="shield" s={11} />Access logged</span>}>
        {recipients ? (
          <>
            <div className="banner" style={{ margin: '12px var(--pad)' }}><Icon n="shield" s={14} /><span>Individual-level data. Your role ({roleLabel(s.actor, c.orgId)}) permits viewing. Every view and export is recorded in the audit log.</span></div>
            <RecipientTable rows={recipients} />
          </>
        ) : (
          <Empty icon="lock" title="Recipient-level data is restricted" body={`Your role can see aggregate results for this campaign but not individual recipients. Ask a ${b.name} admin for the Analyst role.`} />
        )}
      </Card>
    </div>
  );
}
