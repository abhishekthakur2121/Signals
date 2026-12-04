'use client';

import { useEffect, useState } from 'react';
import { Seg } from './charts';
import { ClassBadge, Confidence, Empty, fmtDuration, Icon, type Cls } from './ui';

interface LinkRow { id: string; label: string; url: string; honeypot: boolean; raw: number; human: number; uniq: number; autoPct: number; first: number; repeat: number }

export function LinkTable({ links }: { links: LinkRow[] }) {
  const [by, setBy] = useState<'raw' | 'human'>('human');
  const rows = [...links].sort((a, b) => b[by] - a[by]);
  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '8px var(--pad)' }}>
        <Seg value={by} onChange={setBy} options={[['human', 'By genuine'], ['raw', 'By raw']]} />
      </div>
      <div className="scroll-x"><table className="t">
        <thead><tr><th>Link</th><th className="r">Genuine clicks</th><th className="r">Genuine people</th><th>Filtered out as bots</th><th className="r faint">Raw clicks</th><th className="r">First</th><th className="r">Repeat</th></tr></thead>
        <tbody>{rows.map((l) => (
          <tr key={l.id}>
            <td><div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.25 }}>
              <span style={{ fontWeight: 500, display: 'flex', gap: 6, alignItems: 'center' }}>{l.label}{l.honeypot && <span className="tag">trap · invisible to people</span>}</span>
              <span className="mono faint" style={{ fontSize: 11 }}>{l.url.replace(/^https?:\/\//, '')}</span>
            </div></td>
            <td className="r" style={{ color: 'var(--human)', fontWeight: 600 }}>{l.human}</td>
            <td className="r">{l.uniq}</td>
            <td><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ width: 80, height: 6, background: 'var(--sunk)', borderRadius: 3, overflow: 'hidden' }}><div style={{ width: `${l.autoPct}%`, height: '100%', background: 'var(--auto)', opacity: 0.6 }} /></div>
              <span className="num">{l.autoPct}%</span>
            </div></td>
            <td className="r faint">{l.raw}</td>
            <td className="r">{l.first}</td><td className="r">{l.repeat}</td>
          </tr>
        ))}</tbody>
      </table></div>
    </>
  );
}

interface RecipientRow { id: string; email: string; company: string | null; link: string | null; cls: string | null; conf: number | null; sinceDelivery: number | null; asnOrg: string | null }

type Filter = 'genuine' | 'review' | 'bots' | 'all';
const FILTER: Record<Filter, (c: string | null) => boolean> = {
  genuine: (c) => c === 'likely_human',
  review: (c) => c === 'uncertain' || c === 'unknown' || c === null,
  bots: (c) => c === 'known_automated',
  all: () => true,
};

export function RecipientTable({ rows }: { rows: RecipientRow[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const [f, setF] = useState<Filter>('genuine');
  if (!rows.length) return <Empty title="No clicks recorded" body="No tracked clicks for this campaign yet." />;
  const n = (k: Filter) => rows.filter((r) => FILTER[k](r.cls)).length;
  const shown = rows.filter((r) => FILTER[f](r.cls));
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '0 var(--pad) 10px', flexWrap: 'wrap' }}>
        <Seg value={f} onChange={setF} options={[['genuine', `Genuine ${n('genuine')}`], ['review', `Needs review ${n('review')}`], ['bots', `Bots filtered ${n('bots')}`], ['all', `All ${rows.length}`]]} />
        <span className="faint" style={{ fontSize: 11.5 }}>Latest {rows.length} clicks</span>
      </div>
      {!shown.length && <Empty title="Nothing here" body={f === 'genuine' ? 'No clicks in this list passed the genuine-click checks.' : 'No clicks in this group.'} />}
      {shown.length > 0 && <div className="scroll-x"><table className="t">
        <thead><tr><th>Recipient</th><th>Event</th><th>Classification</th><th className="r">Since delivery</th><th>Network</th><th /></tr></thead>
        <tbody>{shown.map((e) => (
          <tr key={e.id} className="click" tabIndex={0} onClick={() => setOpen(e.id)} onKeyDown={(k) => k.key === 'Enter' && setOpen(e.id)}>
            <td><div style={{ lineHeight: 1.25 }}><div style={{ fontWeight: 500 }}>{e.email}</div><div className="faint" style={{ fontSize: 11.5 }}>{e.company}</div></div></td>
            <td>Click · {e.link}</td>
            <td><ClassBadge c={e.cls as Cls | null} conf={e.conf} /></td>
            <td className="r">{fmtDuration(e.sinceDelivery)}</td>
            <td className="faint" style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.asnOrg ?? 'Unattributed network'}</td>
            <td className="r"><Icon n="chevR" s={14} style={{ color: 'var(--text3)' }} /></td>
          </tr>
        ))}</tbody>
      </table></div>}
      {open && <EventInspector id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

interface Detail {
  id: string; type: string; occurredAt: string; ip: string | null; userAgent: string | null; httpMethod: string; asnOrg: string | null;
  email: string; company: string | null; link: string | null; campaign: string | null; sinceDelivery: number | null;
  history: { version: number; cls: Cls; conf: number | null; reasons: { rule: string; weight: number | null; detail: string }[]; classifiedAt: string; current: boolean }[];
}

function Weight({ w }: { w: number | null }) {
  const col = w == null || w === 0 ? 'var(--text3)' : w > 0 ? 'var(--human)' : 'var(--auto)';
  const v = Math.max(-1, Math.min(1, w ?? 0));
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: 110 }}>
      <span className="num mono" style={{ width: 40, textAlign: 'right', color: col, fontWeight: 600 }}>{w == null ? 'n/a' : `${w > 0 ? '+' : w < 0 ? '−' : ''}${Math.abs(w).toFixed(2)}`}</span>
      <div style={{ flex: 1, height: 6, position: 'relative', background: 'var(--sunk)', borderRadius: 2 }}>
        <div style={{ position: 'absolute', left: '50%', top: -2, bottom: -2, width: 1, background: 'var(--line2)' }} />
        {v !== 0 && <div style={{ position: 'absolute', top: 0, bottom: 0, borderRadius: 2, background: col, left: v > 0 ? '50%' : `${50 + v * 50}%`, width: `${Math.abs(v) * 50}%` }} />}
      </div>
    </div>
  );
}

export function EventInspector({ id, onClose }: { id: string; onClose: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    fetch(`/api/events/${encodeURIComponent(id)}`, { signal: ac.signal, credentials: 'same-origin' })
      .then(async (r) => (r.ok ? setD(await r.json()) : setErr(r.status === 403 ? 'You do not have access to this event.' : 'Could not load the event.')))
      .catch((e) => { if (e.name !== 'AbortError') setErr('Could not load the event.'); });
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => { ac.abort(); window.removeEventListener('keydown', k); };
  }, [id, onClose]);
  const cur = d?.history.find((h) => h.current) ?? d?.history[0];
  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Event inspector">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 16px', borderBottom: '1px solid var(--line)' }}>
          <div style={{ minWidth: 0 }}><div className="faint" style={{ fontSize: 11.5 }}>Event inspector · {d?.type ?? '…'}</div><div className="mono" style={{ fontSize: 12, color: 'var(--text)' }}>{id}</div></div>
          <button type="button" className="btn icon ghost" style={{ marginLeft: 'auto' }} onClick={onClose} aria-label="Close"><Icon n="x" /></button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 22 }}>
          {err && <div className="banner warn">{err}</div>}
          {!d && !err && <div className="skel" style={{ height: 120 }} />}
          {d && cur && <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}><ClassBadge c={cur.cls} /><span className="tag">Rules v{cur.version}</span></div>
              <div>
                <div className="faint" style={{ fontSize: 11.5, marginBottom: 4 }}>Confidence {cur.cls === 'likely_human' ? 'that this was a person' : cur.cls === 'known_automated' ? 'that this was automated' : 'score'}</div>
                <Confidence v={cur.conf} c={cur.cls} w={260} />
                <div className="faint" style={{ fontSize: 11, marginTop: 4, display: 'flex', gap: 10, flexWrap: 'wrap' }}>{cur.version >= 2
                  ? <><span>≤ 0.30 automated</span><span>0.30–0.75 uncertain</span><span>≥ 0.75 with strong evidence (browser check, ISP or reply): genuine</span></>
                  : <><span>≤ 0.30 automated</span><span>0.30–0.70 uncertain</span><span>≥ 0.70 with positive evidence: likely human</span></>}</div>
              </div>
              <div style={{ fontSize: 12.5 }}><b>{d.email}</b><span className="faint"> · {d.company}</span><br /><span className="muted">Clicked <b style={{ fontWeight: 500, color: 'var(--text)' }}>{d.link}</b> in {d.campaign}</span></div>
            </div>
            <div>
              <h4 className="sec-t">Reasons</h4>
              <div style={{ border: '1px solid var(--line)', borderRadius: 8 }}>
                {cur.reasons.map((r, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 10px', borderBottom: i < cur.reasons.length - 1 ? '1px solid var(--line)' : 0 }}>
                    <div style={{ flex: 'none' }}><Weight w={r.weight} /></div>
                    <span style={{ fontSize: 12.5, flex: 1, minWidth: 0 }}>{r.detail}<span className="faint mono" style={{ fontSize: 10.5, marginLeft: 6 }}>{r.rule}</span></span>
                  </div>
                ))}
              </div>
              <div className="faint" style={{ fontSize: 11.5, marginTop: 6 }}>Positive weights point to a person; negative weights point to automation. Base score 0.35, clamped to 0–0.97.</div>
            </div>
            <div>
              <h4 className="sec-t">Raw request</h4>
              <dl className="kv">
                <dt>IP address</dt><dd className="mono">{d.ip ?? '—'}</dd>
                <dt>Network</dt><dd>{d.asnOrg ?? 'Unattributed'}</dd>
                <dt>User agent</dt><dd className="mono" style={{ fontSize: 11.5 }}>{d.userAgent ?? '—'}</dd>
                <dt>Method</dt><dd className="mono">{d.httpMethod}</dd>
                <dt>Timestamp (UTC)</dt><dd className="num">{d.occurredAt}</dd>
                <dt>Since delivery</dt><dd className="num">{fmtDuration(d.sinceDelivery)}</dd>
              </dl>
            </div>
            <div>
              <h4 className="sec-t">Classification history</h4>
              <table className="t" style={{ border: '1px solid var(--line)', borderRadius: 8, borderCollapse: 'separate', borderSpacing: 0 }}>
                <thead><tr><th>Rule set</th><th>Result</th><th className="r">Score</th></tr></thead>
                <tbody>{d.history.map((h) => (
                  <tr key={h.version}><td>v{h.version}{h.current && <span className="tag" style={{ marginLeft: 6 }}>current</span>}</td><td><ClassBadge c={h.cls} /></td><td className="r">{h.conf != null ? h.conf.toFixed(2) : '—'}</td></tr>
                ))}</tbody>
              </table>
            </div>
          </>}
        </div>
        <div style={{ display: 'flex', gap: 8, padding: 12, borderTop: '1px solid var(--line)' }}>
          <button type="button" className="btn" disabled={!d} onClick={() => d && navigator.clipboard?.writeText(JSON.stringify(d, null, 2))}><Icon n="copy" s={14} />Copy JSON</button>
        </div>
      </aside>
    </>
  );
}
