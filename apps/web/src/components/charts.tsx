'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { fmt, pct } from './ui';

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver((e) => setW(e[0]!.contentRect.width));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg" role="radiogroup">
      {options.map(([v, l]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} onClick={() => onChange(v)}>{l}</button>
      ))}
    </div>
  );
}

export interface Series { name: string; data: number[]; color: string; muted?: boolean; area?: boolean }

/** Show every n-th x-axis label so labels never overlap (about 56px each). */
function labelStep(count: number, width: number): number {
  const fit = Math.max(2, Math.floor(width / 56));
  return Math.max(1, Math.ceil(count / fit));
}

export function LineChart({ labels, series, h = 220, unit = '%', max, tipPrefix = 'Week of ' }: { labels: string[]; series: Series[]; h?: number; unit?: string; max?: number; tipPrefix?: string }) {
  const [ref, W] = useWidth();
  const [hov, setHov] = useState<number | null>(null);
  const L = 36, R = 12, T = 12, B = 26, w = Math.max(W, 200), iw = w - L - R, ih = h - T - B;
  const all = series.flatMap((s) => s.data);
  const mx = max ?? Math.max(10, Math.ceil(Math.max(0, ...all) / 10) * 10);
  const x = (i: number) => L + (labels.length > 1 ? (i / (labels.length - 1)) * iw : iw / 2);
  const y = (v: number) => T + ih - (v / mx) * ih;
  const ticks = [0, mx / 4, mx / 2, (mx * 3) / 4, mx];
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <svg width={w} height={h} style={{ display: 'block' }} role="img" aria-label={series.map((s) => s.name).join(', ')}
        onMouseLeave={() => setHov(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const i = Math.round(((e.clientX - r.left - L) / iw) * (labels.length - 1));
          setHov(Math.max(0, Math.min(labels.length - 1, i)));
        }}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={w - R} y1={y(t)} y2={y(t)} stroke="var(--line)" />
            <text x={L - 8} y={y(t) + 4} textAnchor="end" fontSize="10.5" fill="var(--text3)" className="num">{Math.round(t)}{unit}</text>
          </g>
        ))}
        {labels.map((l, i) => i % labelStep(labels.length, iw) === 0 && (
          <text key={l} x={x(i)} y={h - 8} textAnchor="middle" fontSize="10.5" fill="var(--text3)">{l}</text>
        ))}
        {series.map((s) => (
          <g key={s.name}>
            {s.area && <path d={`M${x(0)},${y(0)} ` + s.data.map((v, i) => `L${x(i)},${y(v)}`).join(' ') + ` L${x(s.data.length - 1)},${y(0)}Z`} fill={s.color} opacity=".08" />}
            <polyline points={s.data.map((v, i) => `${x(i)},${y(v)}`).join(' ')} fill="none" stroke={s.color}
              strokeWidth={s.muted ? 1.5 : 2.25} strokeDasharray={s.muted ? '4 4' : ''} opacity={s.muted ? 0.8 : 1} strokeLinejoin="round" />
          </g>
        ))}
        {hov != null && (
          <g>
            <line x1={x(hov)} x2={x(hov)} y1={T} y2={T + ih} stroke="var(--line2)" />
            {series.map((s) => <circle key={s.name} cx={x(hov)} cy={y(s.data[hov] ?? 0)} r="3.5" fill="var(--panel)" stroke={s.color} strokeWidth="2" />)}
          </g>
        )}
      </svg>
      {hov != null && (
        <div className="chart-tip" style={{ position: 'absolute', top: 4, left: Math.min(x(hov) + 12, w - 170), background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: 8, padding: '8px 10px', boxShadow: 'var(--shadow)', fontSize: 11.5, pointerEvents: 'none', minWidth: 150 }}>
          <div className="faint" style={{ marginBottom: 4 }}>{tipPrefix}{labels[hov]}</div>
          {series.map((s) => (
            <div key={s.name} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span className="sw" style={{ background: s.color, opacity: s.muted ? 0.6 : 1 }} />{s.name}
              <b className="num" style={{ marginLeft: 'auto', paddingLeft: 10 }}>{s.data[hov]}{unit}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface TruthRow { id: string; name: string; color: string; human: number; auto: number; unc: number }

export function TruthBars({ rows, mode }: { rows: TruthRow[]; mode: 'share' | 'abs' }) {
  const max = Math.max(1, ...rows.map((r) => r.human + r.auto + r.unc));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {rows.map((r) => {
        const tot = r.human + r.auto + r.unc;
        const base = mode === 'share' ? tot || 1 : max;
        return (
          <div key={r.id} style={{ display: 'grid', gridTemplateColumns: '112px 1fr 64px', alignItems: 'center', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span className="dot" style={{ background: r.color }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
            </div>
            <div style={{ display: 'flex', height: 14, borderRadius: 3, overflow: 'hidden', width: `${(tot / base) * 100}%`, gap: 1 }}
              title={`${r.name}: ${r.human} human · ${r.auto} automated · ${r.unc} uncertain`}>
              <div style={{ flex: r.human, background: 'var(--human)' }} />
              <div style={{ flex: r.auto, background: 'var(--auto)', opacity: 0.45 }} />
              <div style={{ flex: r.unc, background: 'var(--unc)' }} />
            </div>
            <div className="num" style={{ textAlign: 'right' }}>
              <b style={{ color: 'var(--human)' }}>{pct(r.human, tot, 0)}</b><span className="faint"> human</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface FunnelStep { l: string; v: number; p: string; tip?: ReactNode; fail?: boolean; parts?: { l: string; v: number; c: string }[] }

export function Funnel({ steps }: { steps: FunnelStep[] }) {
  const max = Math.max(1, steps[0]?.v ?? 1);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {steps.map((s, i) => (
        <div key={s.l} style={{ display: 'grid', gridTemplateColumns: 'minmax(110px,150px) minmax(40px,1fr) auto', alignItems: 'center', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: s.fail ? 'var(--crit)' : 'var(--text)' }}>{s.l}{s.tip}</div>
          <div style={{ height: 24, background: 'var(--sunk)', borderRadius: 4, position: 'relative', overflow: 'hidden' }}>
            {s.parts
              ? <div style={{ display: 'flex', height: '100%', width: `${(s.v / max) * 100}%`, minWidth: s.v ? 6 : 0, gap: 1 }}>{s.parts.map((p) => <div key={p.l} style={{ flex: p.v, background: p.c }} />)}</div>
              : <div style={{ height: '100%', width: `${(s.v / max) * 100}%`, background: s.fail ? 'var(--crit)' : i === 2 ? 'var(--accent)' : 'var(--text2)', opacity: s.fail ? 0.85 : i === 2 ? 1 : 0.5 - i * 0.04 }} />}
          </div>
          <div className="num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}><b>{fmt(s.v)}</b> <span className="faint">{s.p}</span></div>
        </div>
      ))}
    </div>
  );
}

export interface TimelinePoint { h: string; a: number; u: number; h2: number }

/** Stacked columns by hours since delivery: automated / uncertain / human. */
export function TimelineChart({ data, h = 220 }: { data: TimelinePoint[]; h?: number }) {
  const [ref, W] = useWidth();
  const [hov, setHov] = useState<number | null>(null);
  const L = 34, R = 8, T = 10, B = 34, w = Math.max(W, 240), iw = w - L - R, ih = h - T - B;
  const mx = Math.max(20, Math.ceil(Math.max(0, ...data.map((d) => d.a + d.u + d.h2)) / 20) * 20);
  const bw = iw / Math.max(1, data.length);
  const y = (v: number) => (v / mx) * ih;
  const segs: [keyof TimelinePoint, string, number][] = [['h2', 'var(--human)', 1], ['u', 'var(--unc)', 1], ['a', 'var(--auto)', 0.5]];
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <svg width={w} height={h} style={{ display: 'block' }} onMouseLeave={() => setHov(null)} role="img" aria-label="Clicks by hours since delivery">
        {[0, 0.25, 0.5, 0.75, 1].map((t) => (
          <g key={t}>
            <line x1={L} x2={w - R} y1={T + ih - t * ih} y2={T + ih - t * ih} stroke="var(--line)" />
            <text x={L - 6} y={T + ih - t * ih + 4} textAnchor="end" fontSize="10.5" fill="var(--text3)" className="num">{Math.round(mx * t)}</text>
          </g>
        ))}
        <rect x={L} y={T} width={bw * 2} height={ih} fill="var(--auto)" opacity=".06" />
        <text x={L + 6} y={T + 12} fontSize="10.5" fill="var(--text2)">Security-scanner window</text>
        {data.map((d, i) => {
          const x0 = L + i * bw + bw * 0.18, bww = bw * 0.64;
          let yy = T + ih;
          return (
            <g key={d.h} onMouseEnter={() => setHov(i)}>
              <rect x={L + i * bw} y={T} width={bw} height={ih} fill={hov === i ? 'var(--hover)' : 'transparent'} />
              {segs.map(([k, c, o]) => {
                const hh = y(d[k] as number);
                yy -= hh;
                return <rect key={k} x={x0} y={yy} width={bww} height={Math.max(hh - 1, 0)} fill={c} opacity={o} rx="1.5" />;
              })}
              <text x={L + i * bw + bw / 2} y={h - 18} textAnchor="middle" fontSize="10.5" fill="var(--text3)" className="num">{d.h}h</text>
            </g>
          );
        })}
        <text x={L + iw / 2} y={h - 2} textAnchor="middle" fontSize="10.5" fill="var(--text3)">Hours since delivery (uneven buckets)</text>
      </svg>
      {hov != null && data[hov] && (
        <div style={{ position: 'absolute', top: 6, left: Math.min(L + hov * bw + bw, w - 170), background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: 8, padding: '8px 10px', boxShadow: 'var(--shadow)', fontSize: 11.5, pointerEvents: 'none', minWidth: 150 }}>
          <div className="faint" style={{ marginBottom: 4 }}>{data[hov].h}h after delivery</div>
          {([['Likely human', 'h2', 'var(--human)'], ['Uncertain', 'u', 'var(--unc)'], ['Known automated', 'a', 'var(--auto)']] as const).map(([l, k, c]) => (
            <div key={k} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span className="sw" style={{ background: c }} />{l}<b className="num" style={{ marginLeft: 'auto', paddingLeft: 10 }}>{data[hov]![k]}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
