'use client';

import Link from 'next/link';
import { useState } from 'react';
import { LineChart, Seg, TruthBars, type Series, type TruthRow } from './charts';
import { BizDot, Card, fmt, pct, Spark } from './ui';

export function OverviewCharts({ weeks, trend, truth }: {
  weeks: string[];
  trend: { rawOpen: number[]; humanOpen: number[]; rawClick: number[]; humanClick: number[] };
  truth: TruthRow[];
}) {
  const [metric, setMetric] = useState<'opens' | 'clicks'>('clicks');
  const [line, setLine] = useState<'human' | 'raw' | 'both'>('both');
  const [mode, setMode] = useState<'share' | 'abs'>('share');
  const rawS = metric === 'opens' ? trend.rawOpen : trend.rawClick;
  const humS = metric === 'opens' ? trend.humanOpen : trend.humanClick;
  const series: Series[] = [];
  if (line !== 'human') series.push({ name: metric === 'opens' ? 'Raw open rate' : 'Raw click rate', data: rawS, color: 'var(--auto)', muted: true });
  if (line !== 'raw') series.push({ name: metric === 'opens' ? 'Est. human open rate' : 'Est. genuine click rate', data: humS, color: 'var(--human)', area: true });
  const labels = weeks.map((w) => new Date(`${w}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }));
  return (
    <div className="split">
      <Card title="Campaign performance over time" sub="Weekly; click rates count each email once"
        right={<><Seg value={metric} onChange={setMetric} options={[['opens', 'Opens'], ['clicks', 'Clicks']]} /><Seg value={line} onChange={setLine} options={[['human', 'Human'], ['raw', 'Raw'], ['both', 'Both']]} /></>}>
        <LineChart labels={labels} series={series} />
        <div className="legend" style={{ marginTop: 8 }}>
          <span><span className="sw" style={{ background: 'var(--human)' }} />Estimated human</span>
          <span><span style={{ width: 14, borderTop: '2px dashed var(--auto)' }} />Raw (indicative)</span>
        </div>
      </Card>
      <Card title="Engagement truth" sub="Raw clicks by classification" right={<Seg value={mode} onChange={setMode} options={[['share', 'Share'], ['abs', 'Volume']]} />}>
        <TruthBars rows={truth} mode={mode} />
        <div className="legend" style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
          <span><span className="sw" style={{ background: 'var(--human)' }} />Likely human</span>
          <span><span className="sw" style={{ background: 'var(--auto)', opacity: 0.45 }} />Known automated</span>
          <span><span className="sw" style={{ background: 'var(--unc)' }} />Uncertain / unknown</span>
        </div>
      </Card>
    </div>
  );
}

export interface CompareRow {
  id: string; slug: string; name: string; color: string; contacts: number; sent: number; delivered: number;
  humanOpens: number; rawOpens: number; uniq: number; rawClickers: number; replies: number; complaints: number; spark: number[];
}

type Key = 'name' | 'contacts' | 'sent' | 'hr' | 'replies';

export function BusinessTable({ rows }: { rows: CompareRow[] }) {
  const [sort, setSort] = useState<[Key, 1 | -1]>(['sent', -1]);
  const val = (r: CompareRow, k: Key) => (k === 'hr' ? (r.delivered ? r.uniq / r.delivered : 0) : k === 'name' ? r.name : r[k]);
  const sorted = [...rows].sort((a, b) => (val(a, sort[0]) > val(b, sort[0]) ? 1 : -1) * sort[1]);
  const th = (k: Key, l: string, right = true) => (
    <th className={`sort${right ? ' r' : ''}`} onClick={() => setSort([k, sort[0] === k ? (-sort[1] as 1 | -1) : -1])}
      aria-sort={sort[0] === k ? (sort[1] < 0 ? 'descending' : 'ascending') : undefined}>
      {l}{sort[0] === k && <span style={{ marginLeft: 4 }}>{sort[1] < 0 ? '↓' : '↑'}</span>}
    </th>
  );
  return (
    <div className="scroll-x">
      <table className="t">
        <thead><tr>{th('name', 'Business', false)}{th('contacts', 'Contacts')}{th('sent', 'Sent')}<th className="r">Delivery</th><th className="r">Est. human open</th><th className="r faint">Raw open</th>{th('hr', 'Est. genuine click')}<th className="r faint">Raw click</th>{th('replies', 'Reply')}<th className="r">Complaint</th><th>Sent · 12 wks</th></tr></thead>
        <tbody>
          {sorted.map((b) => (
            <tr key={b.id} className="row-link">
              <td><Link className="stretch" href={`/b/${b.slug}/overview`} style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text)' }}><BizDot color={b.color} /><b style={{ fontWeight: 500 }}>{b.name}</b></Link></td>
              <td className="r">{fmt(b.contacts)}</td><td className="r">{fmt(b.sent)}</td><td className="r">{pct(b.delivered, b.sent)}</td>
              <td className="r" style={{ color: 'var(--human)', fontWeight: 600 }}>{pct(b.humanOpens, b.delivered)}</td><td className="r faint">{pct(b.rawOpens, b.delivered)}</td>
              <td className="r" style={{ color: 'var(--human)', fontWeight: 600 }}>{pct(b.uniq, b.delivered)}</td><td className="r faint">{pct(b.rawClickers, b.delivered)}</td>
              <td className="r">{pct(b.replies, b.delivered)}</td>
              <td className="r" style={{ color: b.delivered && b.complaints / b.delivered > 0.001 ? 'var(--unc)' : undefined }}>{pct(b.complaints, b.delivered, 2)}</td>
              <td><Spark data={b.spark} color={b.color} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
