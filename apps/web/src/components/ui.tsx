import type { CSSProperties, ReactNode } from 'react';

const ICONS = {
  overview: 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z',
  biz: 'M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16M16 9h2a2 2 0 0 1 2 2v10M8 7h4M8 11h4M8 15h4M2 21h20',
  contacts: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  campaign: 'M22 2 11 13M22 2l-7 20-4-9-9-4z',
  template: 'M4 4h16v16H4zM4 9h16M9 9v11',
  flow: 'M6 3v6M18 15v6M6 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6M18 9a3 3 0 1 0 0-6M6 15c0 3 3 3 6 3s6 0 6-3',
  reports: 'M3 3v18h18M7 15l4-4 3 3 5-6',
  domain: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20',
  deliver: 'M22 12h-4l-3 9L9 3l-3 9H2',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1',
  audit: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16M21 21l-4.3-4.3',
  bell: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0',
  cal: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2',
  chev: 'M6 9l6 6 6-6',
  chevR: 'M9 18l6-6-6-6',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 16v-4M12 8h.01',
  x: 'M18 6 6 18M6 6l12 12',
  check: 'M20 6 9 17l-5-5',
  alert: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0M12 9v4M12 17h.01',
  octa: 'M7.9 2h8.2L22 7.9v8.2L16.1 22H7.9L2 16.1V7.9zM12 8v4M12 16h.01',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  panel: 'M3 3h18v18H3zM9 3v18',
  copy: 'M9 9h11v11H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  target: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4',
  inbox: 'M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11',
  plus: 'M12 5v14M5 12h14',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l4 2',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10M12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8',
  menu: 'M4 6h16M4 12h16M4 18h16',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
} as const;
export type IconName = keyof typeof ICONS;

export function Icon({ n, s = 16, w = 1.75, style }: { n: IconName; s?: number; w?: number; style?: CSSProperties }) {
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={w}
      strokeLinecap="round" strokeLinejoin="round" style={style} aria-hidden="true">
      <path d={ICONS[n]} />
    </svg>
  );
}

export const fmt = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('en-GB'));
export const pct = (a: number, b: number, d = 1) => (b ? `${((a / b) * 100).toFixed(d)}%` : '—');

export function Tip({ title, children, num, den }: { title: string; children?: ReactNode; num?: string; den?: string }) {
  return (
    <span className="tip" tabIndex={0} aria-label={title}>
      <Icon n="info" s={12} />
      <span className="tip-b" role="tooltip">
        <b>{title}</b>
        {children && <div style={{ marginTop: 3 }}>{children}</div>}
        {num && (
          <div className="f">
            <span>num</span><span>{num}</span><span>den</span><span>{den}</span>
          </div>
        )}
      </span>
    </span>
  );
}

export type Cls = 'likely_human' | 'known_automated' | 'uncertain' | 'unknown' | 'machine_open';
export const CLS_LABEL: Record<Cls, string> = {
  likely_human: 'Likely human',
  known_automated: 'Known automated',
  uncertain: 'Uncertain',
  unknown: 'Unknown',
  machine_open: 'Machine open',
};
export const CLS_COLOR: Record<Cls, string> = {
  likely_human: 'var(--human)',
  known_automated: 'var(--auto)',
  machine_open: 'var(--auto)',
  uncertain: 'var(--unc)',
  unknown: 'var(--unk)',
};

export function ClassBadge({ c, conf }: { c: Cls | null; conf?: number | null }) {
  const k: Cls = c ?? 'unknown';
  const glyph = {
    likely_human: <svg width="8" height="8"><circle cx="4" cy="4" r="4" fill="currentColor" /></svg>,
    known_automated: <svg width="8" height="8"><rect width="8" height="8" rx="1.5" fill="currentColor" /></svg>,
    machine_open: <svg width="8" height="8"><rect width="8" height="8" rx="1.5" fill="currentColor" /></svg>,
    uncertain: <svg width="9" height="8"><path d="M4.5 0 9 8H0z" fill="currentColor" /></svg>,
    unknown: <svg width="8" height="8"><circle cx="4" cy="4" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2 1.5" /></svg>,
  }[k];
  return (
    <span className={`cb ${k}`}>
      {glyph}
      {CLS_LABEL[k]}
      {conf != null && <span className="num" style={{ opacity: 0.75, marginLeft: 2 }}>{conf.toFixed(2)}</span>}
    </span>
  );
}

export function Confidence({ v, c, w = 120 }: { v: number | null; c: Cls; w?: number }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <div style={{ position: 'relative', width: w, height: 6, borderRadius: 3, background: 'var(--sunk)', boxShadow: 'inset 0 0 0 1px var(--line)' }}>
        {v != null
          ? <div style={{ position: 'absolute', inset: 0, width: `${v * 100}%`, background: CLS_COLOR[c], borderRadius: 3 }} />
          : <div className="hatch" style={{ position: 'absolute', inset: 0, borderRadius: 3 }} />}
        {[0.3, 0.7].map((t) => (
          <div key={t} style={{ position: 'absolute', left: `${t * 100}%`, top: -2, bottom: -2, width: 1, background: 'var(--line2)' }} />
        ))}
      </div>
      <span className="num" style={{ fontWeight: 600 }}>{v != null ? v.toFixed(2) : 'n/a'}</span>
    </div>
  );
}

export function Spark({ data, color = 'var(--text2)', w = 84, h = 22 }: { data: number[]; color?: string; w?: number; h?: number }) {
  if (data.length < 2) return null;
  const mn = Math.min(...data), mx = Math.max(...data);
  const pts = data.map((v, i) => [(i / (data.length - 1)) * w, h - 2 - ((v - mn) / (mx - mn || 1)) * (h - 4)] as const);
  const last = pts[pts.length - 1]!;
  return (
    <svg width={w} height={h} style={{ display: 'block' }} aria-hidden="true">
      <polyline points={pts.map((p) => p.join(',')).join(' ')} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx={last[0]} cy={last[1]} r="2" fill={color} />
    </svg>
  );
}

export function KPI({ label, value, sub, tip }: { label: string; value: ReactNode; sub?: ReactNode; tip?: ReactNode }) {
  return (
    <div className="kpi">
      <div className="kpi-l">{label}{tip}</div>
      <div className="kpi-v">{value}</div>
      {sub && <div className="kpi-s">{sub}</div>}
    </div>
  );
}

/** Raw-vs-human pairing: the human estimate is primary, raw is muted and labelled indicative. */
export function PairKPI(p: { label: string; human: string; humanLabel: string; raw: string; rawLabel: string; tipH?: ReactNode; tipR?: ReactNode; gap?: ReactNode }) {
  return (
    <div className="kpi wide">
      <div className="kpi-l">{p.label}</div>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 18, flexWrap: 'wrap' }}>
        <div>
          <span className="kpi-v" style={{ color: 'var(--human)' }}>{p.human}</span>
          <div className="kpi-s" style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap', color: 'var(--text2)' }}>{p.humanLabel}{p.tipH}</div>
        </div>
        <div style={{ opacity: 0.72 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="num" style={{ fontSize: 15, fontWeight: 500, color: 'var(--text2)' }}>{p.raw}</span>
            <span className="tag">indicative</span>
          </div>
          <div className="kpi-s" style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>{p.rawLabel}{p.tipR}</div>
        </div>
      </div>
      {p.gap && <div style={{ marginTop: 4 }}>{p.gap}</div>}
    </div>
  );
}

export function Card({ title, right, children, pad = true, sub, style }: { title?: ReactNode; right?: ReactNode; children: ReactNode; pad?: boolean; sub?: ReactNode; style?: CSSProperties }) {
  return (
    <section className="card" style={style}>
      {title && (
        <div className="card-h">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
            <h3>{title}</h3>
            {sub && <div className="faint" style={{ fontSize: 11.5 }}>{sub}</div>}
          </div>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>{right}</div>
        </div>
      )}
      {pad ? <div className="card-b">{children}</div> : children}
    </section>
  );
}

export function Empty({ icon = 'campaign', title, body, action }: { icon?: IconName; title: string; body: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="ic"><Icon n={icon} s={18} /></div>
      <h4>{title}</h4>
      <p>{body}</p>
      {action}
    </div>
  );
}

export function BizDot({ color, s = 8 }: { color: string; s?: number }) {
  return <span className="dot" style={{ background: color, width: s, height: s }} />;
}

/** A business's brand mark: its uploaded logo, else its initials on its brand colour. */
export function BizMark({ b, s = 20 }: { b: { name: string; color: string; initials?: string | null; logo?: string | null }; s?: number }) {
  const initials = (b.initials || b.name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2) || '?').toUpperCase();
  if (b.logo) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className="bizmark" src={b.logo} alt="" width={s} height={s} style={{ width: s, height: s, borderRadius: Math.round(s / 4) }} />;
  }
  return (
    <span className="bizmark" aria-hidden="true"
      style={{ width: s, height: s, borderRadius: Math.round(s / 4), background: b.color, fontSize: Math.max(8, Math.round(s * (initials.length > 2 ? 0.34 : 0.42))) }}>
      {initials}
    </span>
  );
}

export function StatusPill({ s }: { s: string }) {
  const cls = s === 'pass' ? 'ok' : s === 'fail' ? 'fail' : 'warn';
  const icon: IconName = s === 'pass' ? 'check' : s === 'fail' ? 'x' : 'alert';
  const label = s === 'pass' ? 'Pass' : s === 'fail' ? 'Fail' : s === 'unknown' ? 'Unchecked' : 'Check';
  return <span className={`pill ${cls}`}><Icon n={icon} s={11} w={2.5} />{label}</span>;
}

export function fmtDuration(s: number | null): string {
  if (s == null) return '—';
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} m ${s % 60} s`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m`;
  return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
}
