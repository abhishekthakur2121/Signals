import { CURRENT_RULESET } from '@signal/engagement';
import Link from 'next/link';
import { BusinessTable, OverviewCharts } from '@/components/overview-client';
import { BizDot, Card, Empty, fmt, Icon, KPI, PairKPI, pct, StatusPill, Tip } from '@/components/ui';
import { cachedOverview } from '@/lib/cache';
import type { Totals } from '@/lib/queries';
import { loadDataScope } from '@/lib/scope';

const KEYS = ['sent', 'delivered', 'hard', 'soft', 'rawOpens', 'humanOpens', 'machineOpens', 'rawClicks', 'human', 'auto',
  'unc', 'unknown', 'replies', 'unsubs', 'complaints', 'conv'] as const satisfies readonly (keyof Totals)[];

export default async function OverviewPage({ params }: { params: Promise<{ biz: string }> }) {
  const { biz } = await params;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { scope, ctx } = s;
  const data = await cachedOverview(ctx);
  const cur = scope.kind === 'org' ? scope.org : null;

  const T = Object.fromEntries(KEYS.map((k) => [k, data.businesses.reduce((a, b) => a + b[k], 0)])) as Record<(typeof KEYS)[number], number>;
  const contacts = data.businesses.reduce((a, b) => a + b.contacts, 0);
  const uniq = data.businesses.reduce((a, b) => a + b.uniq, 0);
  const rawClickers = data.businesses.reduce((a, b) => a + b.rawClickers, 0);
  const colorOf = (id: string) => data.businesses.find((b) => b.id === id)?.color ?? '#888';

  const head = (
    <div className="ph">
      <div>
        <div className="crumb">{cur ? <><BizDot color={cur.color} />{cur.name}</> : 'Group'}<Icon n="chevR" s={12} />Overview</div>
        <h1>{cur ? `${cur.name} dashboard` : 'Group overview'}</h1>
      </div>
      <div className="faint num" style={{ marginLeft: 'auto', fontSize: 12 }}>{data.from} → {data.to} · classification rules v{CURRENT_RULESET.version}</div>
    </div>
  );

  if (T.sent === 0) {
    return (
      <div className="page">{head}
        <div className="card"><Empty title="No sends yet" body={`${cur ? cur.name : 'The group'} has no campaign sends in this date range. Metrics appear after the first email is accepted by a receiving server.`}
          action={<Link className="btn primary" href={`/b/${biz}/campaigns`} style={{ marginTop: 8 }}>View campaigns</Link>} /></div>
      </div>
    );
  }

  return (
    <div className="page">
      {head}
      <div className="kpis kpis-hero">
        <KPI label="Genuine clickers" value={<span style={{ color: 'var(--human)' }}>{fmt(uniq)}</span>} sub={<>people · {pct(uniq, T.delivered)} of delivered</>}
          tip={<Tip title="Genuine clickers" num="distinct people with a click that passed the genuine-click checks" den="—">A click counts only with strong evidence it was a person: the browser check on the link page ran, it came from a home or office network, or the person replied. Scanners and bots are excluded.</Tip>} />
        <KPI label="Genuine clicks" value={fmt(T.human)} sub={<>of {fmt(T.rawClicks)} recorded clicks</>} tip={<Tip title="Genuine clicks" num="clicks classed likely human" den="all tracked clicks" />} />
        <KPI label="Replies" value={fmt(T.replies)} sub={<>{pct(T.replies, T.delivered)} reply rate</>} tip={<Tip title="Replies" num="human replies" den="delivered">Auto-replies excluded.</Tip>} />
        <KPI label="Delivered" value={fmt(T.delivered)} sub={<>{pct(T.delivered, T.sent)} of {fmt(T.sent)} sent · not inbox</>} tip={<Tip title="Delivered (accepted by server)" num="2xx accepts" den="sent">Accepted by the receiving server. It may still be filtered to spam.</Tip>} />
      </div>
      <div className="banner filtered">
        <Icon n="shield" s={15} />
        <span><b className="num" style={{ color: 'var(--text)' }}>{fmt(T.auto)}</b> bot clicks filtered out ({pct(T.auto, T.rawClicks, 0)} of all clicks) from email security scanners, link checkers and headless browsers.
          {T.unc + T.unknown > 0 && <> <b className="num" style={{ color: 'var(--text)' }}>{fmt(T.unc + T.unknown)}</b> more lacked enough evidence and are not counted as genuine.</>}</span>
      </div>

      <details className="more">
      <summary>All metrics</summary>
      <div className="kpis">
        <KPI label="Contacts" value={fmt(contacts)} sub="Excludes erased" tip={<Tip title="Contacts">Contacts in scope, excluding erased records.</Tip>} />
        <KPI label="Sent" value={fmt(T.sent)} sub="Reached dispatch" tip={<Tip title="Sent" num="messages dispatched" den="—">Excludes messages blocked by the pre-send eligibility check.</Tip>} />
        <KPI label="Delivered (accepted by server)" value={fmt(T.delivered)} sub={<>{pct(T.delivered, T.sent)} delivery rate · not inbox</>}
          tip={<Tip title="Delivered (accepted by server)" num="2xx accepts" den="sent">The receiving server accepted the message. It may still be filtered to spam; inbox placement is not measured.</Tip>} />
        <KPI label="Bounces" value={<span>{fmt(T.hard)}<span className="faint" style={{ fontSize: 14, fontWeight: 500 }}> hard</span> · {fmt(T.soft)}<span className="faint" style={{ fontSize: 14, fontWeight: 500 }}> soft</span></span>}
          sub={<>{pct(T.hard, T.sent, 2)} hard bounce rate</>} tip={<Tip title="Bounces" num="hard / soft bounces" den="sent" />} />
        <PairKPI label="Opens" human={pct(T.humanOpens, T.delivered)} humanLabel="Est. human open rate" raw={pct(T.rawOpens, T.delivered)} rawLabel="Raw open rate"
          tipH={<Tip title="Est. human open rate" num="emails with an open classed likely human" den="delivered">Excludes Apple Mail Privacy Protection prefetches. Opens are indicative only.</Tip>}
          tipR={<Tip title="Raw open rate" num="emails with any pixel load" den="delivered">Includes machine opens.</Tip>}
          gap={<span className="faint" style={{ fontSize: 11.5 }}><b className="num" style={{ color: 'var(--text)' }}>{fmt(T.machineOpens)}</b> machine opens (Apple MPP) excluded</span>} />
        <PairKPI label="Clicks" human={pct(uniq, T.delivered)} humanLabel="Est. genuine click rate" raw={pct(rawClickers, T.delivered)} rawLabel="Raw click rate"
          tipH={<Tip title="Est. genuine click rate" num="unique likely-human clickers" den="delivered" />}
          tipR={<Tip title="Raw click rate" num="emails with any tracked click" den="delivered">Includes link scanners and security gateways, which click every link.</Tip>}
          gap={<span className="faint" style={{ fontSize: 11.5 }}><b className="num" style={{ color: 'var(--text)' }}>{pct(T.auto, T.rawClicks, 0)}</b> of raw clicks were known automated</span>} />
        <KPI label="Unique likely-human clickers" value={fmt(uniq)} sub={<>of {fmt(T.rawClicks)} raw clicks</>} tip={<Tip title="Unique likely-human clickers">Distinct contacts with at least one genuine click (score ≥ 0.75 with strong evidence).</Tip>} />
        <KPI label="Reply rate" value={pct(T.replies, T.delivered)} sub={<>{fmt(T.replies)} replies · auto-replies excluded</>} tip={<Tip title="Reply rate" num="human replies" den="delivered" />} />
        <KPI label="Unsubscribe rate" value={pct(T.unsubs, T.delivered, 2)} sub={<>{fmt(T.unsubs)} unsubscribes</>} tip={<Tip title="Unsubscribe rate" num="unsubscribes" den="delivered" />} />
        <KPI label="Complaint rate" value={<span style={{ color: T.delivered && T.complaints / T.delivered > 0.001 ? 'var(--unc)' : undefined }}>{pct(T.complaints, T.delivered, 3)}</span>} sub="Target 0.1% · limit 0.3%"
          tip={<Tip title="Complaint rate" num="feedback-loop complaints" den="delivered">Only from providers that send complaint reports; Gmail does not report individual complaints.</Tip>} />
        <KPI label="Conversion rate" value={T.conv ? pct(T.conv, T.delivered, 2) : '—'} sub={T.conv ? `${fmt(T.conv)} conversions` : 'Conversion tracking not connected'} />
      </div>
      </details>

      <OverviewCharts weeks={data.weeks} trend={data.trend}
        truth={data.businesses.map((b) => ({ id: b.id, name: b.name, color: b.color, human: b.human, auto: b.auto, unc: b.unc + b.unknown }))} />

      {scope.kind === 'group' && (
        <Card title="Business comparison" sub="Click a business to open its dashboard" pad={false} right={<span className="faint" style={{ fontSize: 11.5 }}>Rates use delivered as denominator</span>}>
          <BusinessTable rows={data.businesses} />
        </Card>
      )}

      <div className="split">
        <Card title="Sending-domain health" pad={false}>
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Domain</th><th>SPF</th><th>DKIM</th><th>DMARC</th><th>Tracking</th><th>Reputation</th><th className="r">Bounce</th><th className="r">Complaint</th></tr></thead>
            <tbody>{data.domains.map((d) => (
              <tr key={d.domain}>
                <td><span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><BizDot color={colorOf(d.orgId)} s={6} /><span className="mono">{d.domain}</span></span></td>
                <td><StatusPill s={d.spf} /></td><td><StatusPill s={d.dkim} /></td><td><StatusPill s={d.dmarc} /></td><td><StatusPill s={d.tracking} /></td>
                <td><span style={{ color: d.reputation === 'low' || d.reputation === 'bad' ? 'var(--crit)' : d.reputation === 'medium' ? 'var(--unc)' : d.reputation === 'high' ? 'var(--human)' : 'var(--text3)', textTransform: 'capitalize' }}>{d.reputation ?? 'Not enough volume'}</span></td>
                <td className="r">{d.bounceRate.toFixed(1)}%</td>
                <td className="r" style={{ color: d.complaintRate >= 0.1 ? 'var(--unc)' : undefined }}>{d.complaintRate.toFixed(2)}%</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
        <Card title="Active deliverability warnings" pad={false} right={<span className="faint num">{data.alerts.length}</span>}>
          {data.alerts.length ? data.alerts.map((a) => (
            <div key={a.id} className="alert">
              <div className={`sev ${a.severity}`}><Icon n={a.severity === 'critical' ? 'octa' : a.severity === 'warning' ? 'alert' : 'info'} s={13} /></div>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}><b style={{ fontWeight: 600 }}>{a.title}</b></div>
                <div className="mono faint" style={{ fontSize: 11.5, margin: '2px 0 4px', display: 'flex', gap: 6, alignItems: 'center' }}><BizDot color={colorOf(a.orgId)} s={6} />{a.target}</div>
                <div className="muted" style={{ fontSize: 12 }}>{a.action}</div>
              </div>
            </div>
          )) : <Empty icon="check" title="No active warnings" body="All sending domains and mailboxes are inside their thresholds." />}
        </Card>
      </div>
    </div>
  );
}
