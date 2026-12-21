import { METRICS, type MetricCounts, type MetricDef, type MetricKey } from '@signal/db/reports';
import type { ReactNode } from 'react';
import { Icon, Tip } from '../ui';

/** Presentational pieces for the report pages. No hooks: render on the server. */

export type Tone = 'good' | 'bad' | 'flat';
export interface Delta { text: string; tone: Tone; title: string }

/** Change vs the previous period, coloured by whether up is good for this metric. */
export function deltaOf(kind: 'rate' | 'count', polarity: 'up' | 'down' | 'neutral', cur: number | null, prev: number | null): Delta | null {
  if (cur == null || prev == null) return null;
  let text: string, dir: number;
  if (kind === 'rate') {
    const pts = (cur - prev) * 100;
    dir = Math.abs(pts) < 0.05 ? 0 : Math.sign(pts);
    text = dir === 0 ? 'No change' : `${dir > 0 ? '▲' : '▼'} ${Math.abs(pts).toFixed(1)} pts`;
  } else {
    if (prev === 0) { dir = cur === 0 ? 0 : 1; text = cur === 0 ? 'No change' : '▲ new'; }
    else {
      const p = ((cur - prev) / prev) * 100;
      dir = Math.abs(p) < 0.5 ? 0 : Math.sign(p);
      text = dir === 0 ? 'No change' : `${dir > 0 ? '▲' : '▼'} ${Math.abs(p) >= 1000 ? '999+' : Math.abs(p).toFixed(0)}%`;
    }
  }
  const tone: Tone = dir === 0 || polarity === 'neutral' ? 'flat' : (dir > 0) === (polarity === 'up') ? 'good' : 'bad';
  const prevText = kind === 'rate' ? `${(prev * 100).toFixed(1)}%` : Math.round(prev).toLocaleString('en-GB');
  return { text, tone, title: `Previous period: ${prevText}` };
}

export const metricDelta = (k: MetricKey, cur: MetricCounts, prev: MetricCounts | null): Delta | null => {
  if (!prev) return null;
  const d = METRICS[k] as MetricDef;
  return deltaOf(d.kind, d.polarity, d.value(cur), d.value(prev));
};

export const fmtPct = (v: number | null, digits?: number) => (v == null ? '—' : `${(v * 100).toFixed(digits ?? (v > 0 && v < 0.01 ? 2 : 1))}%`);
export const fmtInt = (v: number | null | undefined) => (v == null ? '—' : Math.round(v).toLocaleString('en-GB'));
export const fmtHours = (v: number | null) => (v == null ? '—' : v < 1 ? `${Math.round(v * 60)} min` : v < 48 ? `${v.toFixed(1)} h` : `${(v / 24).toFixed(1)} d`);

export function DeltaBadge({ d }: { d: Delta | null }) {
  if (!d) return null;
  return <span className={`kd ${d.tone}`} title={d.title}>{d.text}</span>;
}

/** KPI tile with an optional change vs the previous period. */
export function RKpi({ label, value, delta, sub, tip, accent }: { label: string; value: ReactNode; delta?: Delta | null; sub?: ReactNode; tip?: ReactNode; accent?: boolean }) {
  return (
    <div className="kpi">
      <div className="kpi-l">{label}{tip}</div>
      <div className="kpi-v" style={accent ? { color: 'var(--human)' } : undefined}>{value}</div>
      <div className="kpi-s kpi-row"><DeltaBadge d={delta ?? null} />{sub && <span>{sub}</span>}</div>
    </div>
  );
}

/** KPI tile for a catalogue metric. */
export function MetricKpi({ k, cur, prev, sub, accent }: { k: MetricKey; cur: MetricCounts; prev: MetricCounts | null; sub?: ReactNode; accent?: boolean }) {
  const d = METRICS[k] as MetricDef;
  const v = d.value(cur);
  return (
    <RKpi label={d.label} value={d.kind === 'rate' ? fmtPct(v) : fmtInt(v)} delta={metricDelta(k, cur, prev)} sub={sub} accent={accent}
      tip={<Tip title={d.label}>{d.help}</Tip>} />
  );
}

/** Horizontal bars for a small categorical breakdown. */
export function BarList({ rows, format = 'int', color = 'var(--accent)', empty = 'Nothing in this period.' }: {
  rows: { label: ReactNode; value: number; hint?: string; color?: string }[]; format?: 'int' | 'pct'; color?: string; empty?: string;
}) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  if (rows.length === 0 || max === 0) return <div className="faint" style={{ padding: '8px 0' }}>{empty}</div>;
  return (
    <div className="bars">
      {rows.map((r, i) => (
        <div key={i} className="bar-row" title={r.hint}>
          <div className="bar-l ell">{r.label}</div>
          <div className="bar-t"><div className="bar-f" style={{ width: `${(r.value / max) * 100}%`, background: r.color ?? color }} /></div>
          <div className="bar-v num">{format === 'pct' ? fmtPct(r.value) : fmtInt(r.value)}</div>
        </div>
      ))}
    </div>
  );
}

/** Stacked horizontal bars (e.g. lead aging by status). */
export function StackBars({ rows, parts }: { rows: { label: string; values: number[] }[]; parts: { label: string; color: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.values.reduce((a, b) => a + b, 0)));
  return (
    <div className="bars">
      {rows.map((r) => {
        const tot = r.values.reduce((a, b) => a + b, 0);
        return (
          <div key={r.label} className="bar-row" title={parts.map((p, i) => `${p.label}: ${r.values[i]}`).join(' · ')}>
            <div className="bar-l ell">{r.label}</div>
            <div className="bar-t"><div style={{ display: 'flex', gap: 1, height: '100%', width: `${(tot / max) * 100}%` }}>
              {r.values.map((v, i) => v > 0 && <div key={i} style={{ flex: v, background: parts[i]!.color, borderRadius: 2 }} />)}
            </div></div>
            <div className="bar-v num">{fmtInt(tot)}</div>
          </div>
        );
      })}
      <div className="legend" style={{ marginTop: 6 }}>{parts.map((p) => <span key={p.label}><span className="sw" style={{ background: p.color }} />{p.label}</span>)}</div>
    </div>
  );
}

/** Shown on email tabs when the bot filter removed clicks. */
export function FilteredBanner({ bots, uncertain }: { bots: number; uncertain: number }) {
  if (bots + uncertain === 0) return null;
  return (
    <div className="banner filtered">
      <Icon n="shield" s={15} />
      <span><b className="num" style={{ color: 'var(--text)' }}>{fmtInt(bots)}</b> bot clicks filtered out (email security scanners, link checkers, headless browsers).
        {uncertain > 0 && <> <b className="num" style={{ color: 'var(--text)' }}>{fmtInt(uncertain)}</b> more lacked enough evidence of a person and are not counted.</>}
        {' '}Every rate on this page counts genuine engagement only.</span>
    </div>
  );
}
