import { bucketLabel, METRICS, type MetricCounts } from '@signal/db/reports';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { reportQuery, type ReportParams, type TabKey } from '@/lib/report-params';
import { rate, type TableData } from '@/lib/report-tables';
import {
  DOW, fillSeries, funnelSteps, sourceLabel, statusLabel,
  type AudienceData, type BusinessData, type CampaignsData, type FunnelData, type LeadsData, type MailboxData, type PerformanceData,
  type SendTimeData, type TabDataMap, type WorkflowData,
} from '@/lib/reports';
import { Funnel, LineChart, type Series } from '../charts';
import { Card, Empty, Icon, Tip } from '../ui';
import { Heatmap, SortTable } from './client';
import { BarList, deltaOf, FilteredBanner, fmtHours, fmtInt, fmtPct, MetricKpi, RKpi, StackBars } from './kit';

export interface TabProps {
  biz: string;
  p: ReportParams;
  tables: TableData[];
  /** CSV link for a table id, or null when the user may not export. */
  csv: (tableId: string) => string | null;
  group: boolean;
  print?: boolean;
}

/** A report table in a card, with its CSV download. */
export function TableCard({ t, csv, right }: { t: TableData; csv: string | null; right?: ReactNode }) {
  return (
    <Card title={t.title} sub={t.sub} pad={false}
      right={<>{right}{csv && t.rows.length > 0 && <a className="btn no-print" href={csv} download><Icon n="download" s={13} />CSV</a>}</>}>
      <SortTable table={t} />
    </Card>
  );
}

const tbl = (tables: TableData[], id: string) => tables.find((t) => t.id === id)!;
const label = (p: ReportParams, unit: 'day' | 'week' | 'month') => (unit === 'day' ? '' : unit === 'week' ? 'Week of ' : '');

function NoSends({ p, biz, what = 'emails sent' }: { p: ReportParams; biz: string; what?: string }) {
  return (
    <div className="card"><Empty icon="reports" title={`No ${what} in this period`}
      body={<>Nothing matches {p.range.label.toLowerCase()} with these filters. Try a longer date range{p.filters.campaignId || p.filters.tag || p.filters.mailboxId || p.filters.ownerId ? ' or clear the filters' : ''}.</>}
      action={<Link className="btn" href={`/b/${biz}/reports${reportQuery(p, { range: '90d', from: null, to: null })}`}>Show the last 90 days</Link>} /></div>
  );
}

// ───────────────────────── Email performance ─────────────────────────

function Performance({ d, ...t }: TabProps & { d: PerformanceData }) {
  const { cur, prev } = d;
  if (cur.sent === 0) return <NoSends p={t.p} biz={t.biz} />;
  const series = fillSeries(d.trend, t.p.range, d.unit);
  const labels = series.map((s) => bucketLabel(s.key, d.unit));
  const pctS = (n: (c: MetricCounts) => number, den: (c: MetricCounts) => number) => series.map((s) => { const v = rate(n(s), den(s)); return v == null ? 0 : Math.round(v * 1000) / 10; });
  const rates: Series[] = [
    { name: 'Genuine click rate', data: pctS((c) => c.genuineClicks, (c) => c.delivered), color: 'var(--human)', area: true },
    { name: 'Reply rate', data: pctS((c) => c.replies, (c) => c.delivered), color: 'var(--accent)' },
    { name: 'Bounce rate', data: pctS((c) => c.bounces, (c) => c.sent), color: 'var(--crit)', muted: true },
  ];
  const volume: Series[] = [
    { name: 'Delivered', data: series.map((s) => s.delivered), color: 'var(--text2)', area: true },
    { name: 'Bot clicks filtered out', data: series.map((s) => s.botClicks), color: 'var(--auto)', muted: true },
  ];
  const openOff = d.open.on === 0;
  return (
    <>
      <div className="kpis">
        <MetricKpi k="sent" cur={cur} prev={prev} />
        <MetricKpi k="delivered" cur={cur} prev={prev} sub={`${fmtPct(rate(cur.delivered, cur.sent))} of sent`} />
        <MetricKpi k="genuineClickRate" cur={cur} prev={prev} accent sub={`${fmtInt(cur.genuineClicks)} emails`} />
        {openOff
          ? <RKpi label="Genuine open rate" value={<span className="faint" style={{ fontSize: 15, fontWeight: 500 }}>Open tracking off</span>}
              sub={t.group ? 'Off for every business in view' : 'Switch it on in business settings'}
              tip={<Tip title="Open rate">Opens are only measured for businesses with open tracking switched on. Clicks and replies are measured either way.</Tip>} />
          : <MetricKpi k="genuineOpenRate" cur={cur} prev={prev} sub={d.open.on < d.open.total ? `${d.open.on} of ${d.open.total} businesses track opens` : 'Apple MPP excluded'} />}
        <MetricKpi k="replyRate" cur={cur} prev={prev} accent sub={`${fmtInt(cur.replies)} replies`} />
        <MetricKpi k="bounceRate" cur={cur} prev={prev} sub={`${fmtInt(cur.hardBounces)} hard`} />
        <MetricKpi k="unsubscribeRate" cur={cur} prev={prev} sub={`${fmtInt(cur.unsubscribes)} people`} />
        <MetricKpi k="complaintRate" cur={cur} prev={prev} sub="Target under 0.1%" />
      </div>
      <FilteredBanner bots={cur.botClicks} uncertain={cur.uncertainClicks} />
      <div className="split2">
        <Card title="Rates over time" sub={`Per ${d.unit} of sending · genuine engagement only`}>
          <LineChart labels={labels} series={rates} tipPrefix={label(t.p, d.unit)} />
          <div className="legend" style={{ marginTop: 8 }}>{rates.map((s) => <span key={s.name}><span className="sw" style={{ background: s.color }} />{s.name}</span>)}</div>
        </Card>
        <Card title="Volume over time" sub="Delivered emails, and bot clicks that were filtered out">
          <LineChart labels={labels} series={volume} unit="" tipPrefix={label(t.p, d.unit)} />
          <div className="legend" style={{ marginTop: 8 }}>{volume.map((s) => <span key={s.name}><span className="sw" style={{ background: s.color }} />{s.name}</span>)}</div>
        </Card>
      </div>
      <TableCard t={tbl(t.tables, 'trend')} csv={t.csv('trend')} />
    </>
  );
}

// ───────────────────────── Campaigns ─────────────────────────

function Campaigns({ d, ...t }: TabProps & { d: CampaignsData }) {
  if (d.rows.length === 0) return <NoSends p={t.p} biz={t.biz} what="campaign emails" />;
  const withRate = d.rows.filter((r) => r.delivered >= 20).map((r) => ({ ...r, gcr: rate(r.genuineClicks, r.delivered) ?? 0 })).sort((a, b) => b.gcr - a.gcr);
  const best = withRate[0];
  const sent = d.rows.reduce((s, r) => s + r.sent, 0);
  const tests = d.rows.filter((r) => r.variants.length > 1).length;
  return (
    <>
      <div className="kpis">
        <RKpi label="Campaigns with sends" value={fmtInt(d.rows.filter((r) => r.key !== 'none').length)} sub={`${fmtInt(sent)} emails`} />
        <RKpi label="Best genuine click rate" value={best ? fmtPct(best.gcr) : '—'} accent sub={best ? best.label : 'Needs 20+ delivered'} />
        <RKpi label="Replies" value={fmtInt(d.rows.reduce((s, r) => s + r.replies, 0))} sub="Across these campaigns" />
        <RKpi label="A/B subject tests" value={fmtInt(tests)} sub={tests ? 'Results below' : 'None in this period'} />
      </div>
      <Card title="Genuine click rate by campaign" sub="Campaigns with at least 20 delivered emails">
        <BarList rows={withRate.slice(0, 10).map((r) => ({ label: r.label, value: r.gcr, color: t.group && r.color ? r.color : 'var(--human)', hint: `${fmtInt(r.genuineClicks)} of ${fmtInt(r.delivered)} delivered` }))}
          format="pct" empty="No campaign has 20 delivered emails in this period yet." />
      </Card>
      <TableCard t={tbl(t.tables, 'campaigns')} csv={t.csv('campaigns')} />
      <TableCard t={tbl(t.tables, 'ab-tests')} csv={t.csv('ab-tests')} />
    </>
  );
}

// ───────────────────────── Funnel ─────────────────────────

function FunnelTab({ d, ...t }: TabProps & { d: FunnelData }) {
  if (d.cur.delivered === 0) return <NoSends p={t.p} biz={t.biz} what="delivered emails" />;
  const steps = funnelSteps(d.cur);
  const prevSteps = d.prev ? funnelSteps(d.prev) : null;
  const top = steps[0]!.n;
  const pctOf = (n: number, of: number) => fmtPct(rate(n, of));
  return (
    <>
      <div className="kpis">
        {steps.slice(1).map((s, i) => {
          const prevRate = prevSteps ? rate(prevSteps[i + 1]!.n, prevSteps[0]!.n) : null;
          return <RKpi key={s.key} label={s.label} value={fmtInt(s.n)} accent={s.key === 'clicked' || s.key === 'won'}
            delta={deltaOf('rate', 'up', rate(s.n, top), prevRate)} sub={`${pctOf(s.n, top)} of delivered`} />;
        })}
      </div>
      <Card title="Delivered → genuine click → reply → lead → qualified → won" sub="People who received an email sent in this period. Bot clicks never move anyone down the funnel.">
        <Funnel steps={steps.map((s, i) => ({ l: s.label, v: s.n, p: i === 0 ? '100%' : `${pctOf(s.n, top)} · ${pctOf(s.n, steps[i - 1]!.n)} of previous` }))} />
        {d.cur.inboundLeads > 0 && <div className="faint" style={{ marginTop: 12, fontSize: 12 }}>
          Not in this funnel: <b className="num" style={{ color: 'var(--text)' }}>{fmtInt(d.cur.inboundLeads)}</b> website-form leads in the same period (they did not come from an email).</div>}
      </Card>
      <TableCard t={tbl(t.tables, 'funnel')} csv={t.csv('funnel')} />
    </>
  );
}

// ───────────────────────── Leads & owners ─────────────────────────

function Leads({ d, ...t }: TabProps & { d: LeadsData }) {
  const { cur, prev } = d;
  const open = cur.aging.reduce((s, a) => s + a.new + a.contacted + a.qualified, 0);
  const statuses = ['engaged', 'new', 'contacted', 'qualified', 'won', 'lost'];
  const colors: Record<string, string> = { engaged: 'var(--unk)', new: 'var(--accent)', contacted: 'var(--info)', qualified: 'var(--unc)', won: 'var(--human)', lost: 'var(--auto)' };
  return (
    <>
      <div className="kpis">
        <RKpi label="New leads" value={fmtInt(cur.created)} delta={prev ? deltaOf('count', 'up', cur.created, prev.created) : null} sub="Created in this period" />
        <RKpi label="Won" value={fmtInt(cur.won)} accent delta={prev ? deltaOf('count', 'up', cur.won, prev.won) : null} sub="Marked won in this period" />
        <RKpi label="Median response time" value={fmtHours(cur.medianResponseHours)}
          delta={prev && cur.medianResponseHours != null && prev.medianResponseHours != null ? deltaOf('count', 'down', cur.medianResponseHours, prev.medianResponseHours) : null}
          sub="Assignment → first status change" tip={<Tip title="Response time">Time from a lead being assigned to its owner changing its status for the first time.</Tip>} />
        <RKpi label="Open leads now" value={fmtInt(open)} sub={`${fmtInt(cur.aging[4]?.new ?? 0)} new for over 30 days`} />
      </div>
      <div className="split3">
        <Card title="Leads by source" sub="New leads in this period">
          <BarList rows={cur.bySource.map((s) => ({ label: sourceLabel(s.source), value: s.n }))} empty="No new leads in this period." />
        </Card>
        <Card title="Leads by status" sub="Leads created in this period, status now">
          <BarList rows={statuses.map((s) => ({ label: statusLabel(s), value: cur.byStatus.find((b) => b.status === s)?.n ?? 0, color: colors[s] }))} empty="No leads in this period." />
        </Card>
        <Card title="Open lead aging" sub="Days since assignment">
          {open ? <StackBars rows={cur.aging.map((a) => ({ label: a.bucket, values: [a.new, a.contacted, a.qualified] }))}
            parts={[{ label: 'New', color: colors.new! }, { label: 'Contacted', color: colors.contacted! }, { label: 'Qualified', color: colors.qualified! }]} />
            : <div className="faint">No open leads.</div>}
        </Card>
      </div>
      <TableCard t={tbl(t.tables, 'owners')} csv={t.csv('owners')} />
      <div className="split2">
        <TableCard t={tbl(t.tables, 'sources')} csv={t.csv('sources')} />
        <TableCard t={tbl(t.tables, 'aging')} csv={t.csv('aging')} />
      </div>
    </>
  );
}

// ───────────────────────── Audience ─────────────────────────

function Audience({ d, tags, ...t }: TabProps & { d: AudienceData; tags: string[] }) {
  const { cur, prev } = d;
  const now = cur.startContacts + cur.added;
  const keys = t.tables.find((x) => x.id === 'growth')!.rows.map((r) => String(r.period));
  const labels = keys.map((k) => bucketLabel(k, d.unit));
  const g = t.tables.find((x) => x.id === 'growth')!.rows;
  const series: Series[] = [
    { name: 'Contacts added', data: g.map((r) => Number(r.added ?? 0)), color: 'var(--accent)', area: true },
    { name: 'Unsubscribes', data: g.map((r) => Number(r.uns ?? 0)), color: 'var(--crit)', muted: true },
  ];
  const topTags = d.tags.filter((x) => x.key !== '(no tag)' && x.delivered > 0).slice(0, 8);
  return (
    <>
      <div className="kpis">
        <RKpi label="Contacts" value={fmtInt(now)} sub={`${fmtInt(cur.startContacts)} at the start`} />
        <RKpi label="Added" value={fmtInt(cur.added)} delta={prev ? deltaOf('count', 'up', cur.added, prev.added) : null} sub="In this period" />
        <RKpi label="Unsubscribed" value={fmtInt(cur.unsubscribed)} delta={prev ? deltaOf('count', 'down', cur.unsubscribed, prev.unsubscribed) : null} sub="In this period" />
        <RKpi label="Net growth" value={`${cur.added - cur.unsubscribed >= 0 ? '+' : ''}${fmtInt(cur.added - cur.unsubscribed)}`} sub={fmtPct(rate(cur.added - cur.unsubscribed, Math.max(1, cur.startContacts)))} />
      </div>
      <div className="split">
        <Card title="Contact growth and unsubscribes" sub={`Per ${d.unit}`}>
          <LineChart labels={labels} series={series} unit="" tipPrefix={label(t.p, d.unit)} />
          <div className="legend" style={{ marginTop: 8 }}>{series.map((s) => <span key={s.name}><span className="sw" style={{ background: s.color }} />{s.name}</span>)}</div>
        </Card>
        <Card title="Genuine click rate by tag" sub="Emails sent in this period">
          <BarList rows={topTags.map((x) => ({ label: x.label, value: rate(x.genuineClicks, x.delivered) ?? 0, color: 'var(--human)', hint: `${fmtInt(x.delivered)} delivered` }))}
            format="pct" empty="No tagged contacts were emailed in this period." />
        </Card>
      </div>
      <Card title="Compare a segment" sub="How contacts with one tag perform against everyone else"
        right={<form method="get" className="inline-form no-print">
          {Object.entries(Object.fromEntries(new URLSearchParams(reportQuery(t.p, { seg: null }).slice(1)))).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
          <select className="input" name="seg" defaultValue={t.p.seg ?? ''} aria-label="Tag to compare">
            <option value="">Choose a tag…</option>
            {tags.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
          <button className="btn" type="submit">Compare</button>
        </form>}>
        {d.split ? <SegmentCompare rows={d.split} /> : <div className="faint">Choose a tag, for example “pharmacy”, to see its genuine click, reply and unsubscribe rates next to everyone else.</div>}
      </Card>
      {d.split && <TableCard t={tbl(t.tables, 'segment')} csv={t.csv('segment')} />}
      <TableCard t={tbl(t.tables, 'tags')} csv={t.csv('tags')} />
      <div className="split2">
        <TableCard t={tbl(t.tables, 'timezones')} csv={t.csv('timezones')} />
        <TableCard t={tbl(t.tables, 'contact-status')} csv={t.csv('contact-status')} />
      </div>
    </>
  );
}

function SegmentCompare({ rows }: { rows: AudienceData['tags'] }) {
  const a = rows.find((r) => r.key === 'tagged'), b = rows.find((r) => r.key === 'others');
  const metrics = [['genuineClickRate', 'up'], ['replyRate', 'up'], ['unsubscribeRate', 'down'], ['bounceRate', 'down']] as const;
  if (!a) return <div className="faint">No contacts with this tag were emailed in this period.</div>;
  return (
    <div className="seg-cmp">
      {metrics.map(([k]) => {
        const def = METRICS[k];
        const va = def.value(a), vb = b ? def.value(b) : null;
        const d = deltaOf('rate', def.polarity, va, vb);
        return (
          <div key={k} className="seg-m">
            <div className="kpi-l">{def.label}</div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
              <span className="kpi-v" style={{ color: 'var(--human)' }}>{fmtPct(va)}</span>
              <span className="faint num">vs {fmtPct(vb)} everyone else</span>
            </div>
            {d && <span className={`kd ${d.tone}`}>{d.text.replace('pts', 'pts vs others')}</span>}
          </div>
        );
      })}
    </div>
  );
}

// ───────────────────────── Best send time ─────────────────────────

function SendTime({ d, ...t }: TabProps & { d: SendTimeData }) {
  const total = d.cells.reduce((s, c) => s + c.clicks + c.replies, 0);
  if (total === 0) return <NoSends p={t.p} biz={t.biz} what="genuine clicks or replies" />;
  const top = [...d.cells].sort((a, b) => (b.clicks + b.replies) - (a.clicks + a.replies)).slice(0, 3);
  const byDay = Array.from({ length: 7 }, (_, i) => d.cells.filter((c) => c.dow === i + 1).reduce((s, c) => s + c.clicks + c.replies, 0));
  const bestDay = byDay.indexOf(Math.max(...byDay));
  return (
    <>
      <div className="kpis">
        <RKpi label="Genuine clicks + replies" value={fmtInt(total)} delta={d.prevTotal != null ? deltaOf('count', 'up', total, d.prevTotal) : null} sub="In recipients’ local time" />
        {top.map((c, i) => (
          <RKpi key={i} label={i === 0 ? 'Best hour' : `Next best #${i + 1}`} value={`${DOW[c.dow - 1]} ${String(c.hour).padStart(2, '0')}:00`} accent={i === 0}
            sub={`${fmtInt(c.clicks)} clicks · ${fmtInt(c.replies)} replies`} />
        ))}
        <RKpi label="Best weekday" value={DOW[bestDay] ?? '—'} sub={`${fmtPct(rate(byDay[bestDay] ?? 0, total))} of engagement`} />
      </div>
      <Card title="When people genuinely engage" sub="Genuine clicks and human replies by weekday and hour, in each recipient’s own time zone. Scanner clicks (which arrive seconds after delivery) are excluded.">
        <Heatmap cells={d.cells} />
        <div className="faint" style={{ marginTop: 10, fontSize: 12 }}>Time zone: the contact’s own, else the business default (Deliverability settings). Send windows on campaigns use the same zones.</div>
      </Card>
      <TableCard t={tbl(t.tables, 'send-time')} csv={t.csv('send-time')} />
    </>
  );
}

// ───────────────────────── Mailboxes ─────────────────────────

function Mailboxes({ d, ...t }: TabProps & { d: MailboxData }) {
  if (d.rows.length === 0) return <div className="card"><Empty icon="domain" title="No mailboxes yet" body="Add a sending mailbox on the Mailboxes page." /></div>;
  const tb = t.tables.find((x) => x.id === 'mailboxes')!;
  const warming = tb.rows.filter((r) => String(r.warmup).startsWith('Day') || String(r.warmup).startsWith('Starts')).length;
  const sent = d.rows.reduce((s, r) => s + r.sent, 0);
  const worst = [...d.rows].filter((r) => r.sent >= 20).sort((a, b) => (rate(b.bounces, b.sent) ?? 0) - (rate(a.bounces, a.sent) ?? 0))[0];
  return (
    <>
      <div className="kpis">
        <RKpi label="Mailboxes" value={fmtInt(d.rows.length)} sub={`${fmtInt(d.rows.filter((r) => r.status === 'active').length)} active`} />
        <RKpi label="Paused" value={fmtInt(d.rows.filter((r) => r.status === 'paused').length)} sub={`${fmtInt(d.rows.filter((r) => r.pausedReason).length)} by auto-pause`} />
        <RKpi label="Warming up" value={fmtInt(warming)} sub="On a daily ramp" />
        <RKpi label="Highest bounce rate" value={worst ? fmtPct(rate(worst.bounces, worst.sent)) : '—'} sub={worst ? worst.address : 'Needs 20+ sent'} />
        <RKpi label="Sent" value={fmtInt(sent)} sub="From all mailboxes" />
      </div>
      <TableCard t={tb} csv={t.csv('mailboxes')} right={<Link className="btn ghost no-print" href={`/b/${t.biz}/deliverability`}>Deliverability</Link>} />
    </>
  );
}

// ───────────────────────── Workflow rules ─────────────────────────

function Workflows({ d, ...t }: TabProps & { d: WorkflowData }) {
  const fu = d.rows.reduce((s, r) => s + r.followups, 0), del = d.rows.reduce((s, r) => s + r.delivered, 0);
  const rep = d.rows.reduce((s, r) => s + r.replies, 0), en = d.rows.reduce((s, r) => s + r.enrolled, 0);
  const stopped = d.rows.reduce((s, r) => s + r.cancelled + r.skipped, 0);
  return (
    <>
      <div className="kpis">
        <RKpi label="Follow-ups sent" value={fmtInt(fu)} sub={`${fmtInt(del)} delivered`} />
        <RKpi label="Follow-up reply rate" value={fmtPct(rate(rep, del))} accent sub={`${fmtInt(rep)} replies`} />
        <RKpi label="Enrolled" value={fmtInt(en)} sub="Waiting for a timed rule" />
        <RKpi label="Not needed" value={fmtInt(stopped)} sub="Engaged, replied or opted out first"
          tip={<Tip title="Not needed">Enrolments that ended without a follow-up because the person engaged, replied, an owner took over, or they opted out.</Tip>} />
      </div>
      <TableCard t={tbl(t.tables, 'workflows')} csv={t.csv('workflows')} />
    </>
  );
}

// ───────────────────────── Businesses ─────────────────────────

function Businesses({ d, ...t }: TabProps & { d: BusinessData }) {
  const tot = d.rows.reduce((s, r) => ({ sent: s.sent + r.sent, del: s.del + r.delivered, gc: s.gc + r.genuineClicks, rep: s.rep + r.replies }), { sent: 0, del: 0, gc: 0, rep: 0 });
  const ranked = [...d.rows].filter((r) => r.delivered > 0).sort((a, b) => (rate(b.genuineClicks, b.delivered) ?? 0) - (rate(a.genuineClicks, a.delivered) ?? 0));
  return (
    <>
      <div className="kpis">
        <RKpi label="Businesses" value={fmtInt(d.rows.length)} sub={`${fmtInt(d.rows.filter((r) => r.sent > 0).length)} sent email`} />
        <RKpi label="Sent" value={fmtInt(tot.sent)} sub="All businesses" />
        <RKpi label="Genuine click rate" value={fmtPct(rate(tot.gc, tot.del))} accent sub="All businesses" />
        <RKpi label="Reply rate" value={fmtPct(rate(tot.rep, tot.del))} sub="All businesses" />
      </div>
      <Card title="Genuine click rate by business">
        <BarList rows={ranked.map((r) => ({ label: r.label, value: rate(r.genuineClicks, r.delivered) ?? 0, color: r.color ?? undefined, hint: `${fmtInt(r.delivered)} delivered` }))}
          format="pct" empty="No business sent email in this period." />
      </Card>
      <TableCard t={tbl(t.tables, 'businesses')} csv={t.csv('businesses')} />
    </>
  );
}

export function ReportTab<K extends TabKey>({ tab, data, tags, ...t }: TabProps & { tab: K; data: TabDataMap[K]; tags: string[] }) {
  switch (tab) {
    case 'performance': return <Performance d={data as PerformanceData} {...t} />;
    case 'campaigns': return <Campaigns d={data as CampaignsData} {...t} />;
    case 'funnel': return <FunnelTab d={data as FunnelData} {...t} />;
    case 'leads': return <Leads d={data as LeadsData} {...t} />;
    case 'audience': return <Audience d={data as AudienceData} tags={tags} {...t} />;
    case 'sendtime': return <SendTime d={data as SendTimeData} {...t} />;
    case 'mailboxes': return <Mailboxes d={data as MailboxData} {...t} />;
    case 'workflows': return <Workflows d={data as WorkflowData} {...t} />;
    case 'businesses': return <Businesses d={data as BusinessData} {...t} />;
  }
  return null;
}
