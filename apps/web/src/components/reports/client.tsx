'use client';

import { PRESET_LABEL, RANGE_PRESETS, type RangePreset } from '@signal/db/reports';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { fmtCell, sortRows, type BizCell, type Col, type Row, type TableData } from '@/lib/report-tables';
import { Seg } from '../charts';
import { BizDot, Icon, Spark } from '../ui';

// ───────────────────────── sortable table ─────────────────────────

function CellView({ c, v }: { c: Col; v: Row[string] }) {
  if (c.type === 'biz' && v && typeof v === 'object' && !Array.isArray(v)) {
    const b = v as BizCell;
    return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}><BizDot color={b.color} />{b.name}</span>;
  }
  if (c.type === 'spark') return Array.isArray(v) && v.length > 1 ? <Spark data={v} color="var(--human)" /> : <span className="faint">—</span>;
  const text = fmtCell(c, v ?? null);
  if (c.type === 'pts' && typeof v === 'number' && Math.abs(v) >= 0.0005 && c.good) {
    const good = (v > 0) === (c.good === 'up');
    return <span style={{ color: good ? 'var(--human)' : 'var(--crit)', fontWeight: 500 }}>{text}</span>;
  }
  if (c.strong && v != null) return <span style={{ color: 'var(--human)', fontWeight: 600 }}>{text}</span>;
  return <>{text}</>;
}

/**
 * Report table: click a header to sort, scrolls inside its card on small screens. Rows with a link
 * open it from the first cell (the whole row is clickable).
 */
export function SortTable({ table }: { table: Pick<TableData, 'cols' | 'rows' | 'sort' | 'empty'> }) {
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' }>(table.sort ?? { key: table.cols[0]!.key, dir: 'asc' });
  const rows = useMemo(() => sortRows(table, sort.key, sort.dir), [table, sort]);
  if (table.rows.length === 0) return <div className="empty" style={{ padding: '28px 16px' }}><p>{table.empty ?? 'No data in this period.'}</p></div>;
  const numeric = (c: Col) => c.type !== 'text' && c.type !== 'biz' && c.type !== 'spark';
  return (
    <div className="scroll-x rtable">
      <table className="t">
        <thead><tr>{table.cols.map((c) => {
          const on = sort.key === c.key;
          return (
            <th key={c.key} className={`sort${numeric(c) ? ' r' : ''}${c.muted ? ' faint' : ''}`} title={c.tip}
              aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
              onClick={() => setSort({ key: c.key, dir: on ? (sort.dir === 'asc' ? 'desc' : 'asc') : numeric(c) ? 'desc' : 'asc' })}>
              <button type="button" className="th-btn">{c.label}{on && <span aria-hidden="true">{sort.dir === 'asc' ? ' ↑' : ' ↓'}</span>}</button>
            </th>
          );
        })}</tr></thead>
        <tbody>{rows.map((r, i) => (
          <tr key={i} className={r._href ? 'row-link' : undefined}>
            {table.cols.map((c, j) => {
              const v = r[c.key];
              const inner = j === 0 && r._sub ? <span title={String(v)}>{r._sub}</span> : <CellView c={c} v={v ?? null} />;
              return (
                <td key={c.key} className={`${numeric(c) ? 'r' : ''}${c.muted ? ' faint' : ''}`}>
                  {j === 0 && r._href ? <Link className="stretch" href={r._href} style={{ color: 'var(--text)' }}>{inner}</Link> : inner}
                </td>
              );
            })}
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

// ───────────────────────── date range ─────────────────────────

/**
 * Date-range picker. A plain GET form (works without JavaScript); choosing a preset submits at once.
 * `keep` carries the other parameters (tab, filters) through.
 */
export function RangeBar({ preset, from, to, compare, keep, label }: {
  preset: RangePreset; from: string; to: string; compare: boolean; keep: Record<string, string>; label: string;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const [p, setP] = useState<RangePreset>(preset);
  const today = new Date().toISOString().slice(0, 10);
  return (
    <form ref={ref} method="get" className="rbar no-print" aria-label="Date range">
      {Object.entries(keep).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      <label className="rbar-f"><Icon n="cal" s={14} />
        <span className="sr">Date range</span>
        <select className="input" name="range" value={p} onChange={(e) => {
          const v = e.target.value as RangePreset;
          setP(v);
          if (v !== 'custom') requestAnimationFrame(() => ref.current?.requestSubmit());
        }}>
          {RANGE_PRESETS.map((r) => <option key={r} value={r}>{PRESET_LABEL[r]}</option>)}
        </select>
      </label>
      {p === 'custom' ? (
        <>
          <label className="rbar-f"><span>From</span><input className="input" type="date" name="from" defaultValue={from} max={today} required /></label>
          <label className="rbar-f"><span>To</span><input className="input" type="date" name="to" defaultValue={to} max={today} required /></label>
        </>
      ) : <span className="faint num rbar-dates">{label}</span>}
      <label className="check rbar-c">
        <input type="checkbox" name="cmp" value="1" defaultChecked={compare} onChange={(e) => {
          // Unchecked boxes are not submitted: send cmp=0 explicitly.
          const f = ref.current!;
          let h = f.querySelector<HTMLInputElement>('input[name="cmp"][type="hidden"]');
          if (!e.target.checked) { if (!h) { h = document.createElement('input'); h.type = 'hidden'; h.name = 'cmp'; h.value = '0'; f.appendChild(h); } }
          else h?.remove();
          if (p !== 'custom') f.requestSubmit();
        }} />
        Compare with previous period
      </label>
      {!compare && <input type="hidden" name="cmp" value="0" />}
      <button className="btn" type="submit">{p === 'custom' ? 'Apply' : 'Update'}</button>
    </form>
  );
}

// ───────────────────────── heatmap ─────────────────────────

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Weekday × hour grid of genuine engagement (recipient local time). */
export function Heatmap({ cells }: { cells: { dow: number; hour: number; clicks: number; replies: number }[] }) {
  const [m, setM] = useState<'both' | 'clicks' | 'replies'>('both');
  const v = (c: { clicks: number; replies: number }) => (m === 'clicks' ? c.clicks : m === 'replies' ? c.replies : c.clicks + c.replies);
  const grid = DAYS.map((_, d) => Array.from({ length: 24 }, (_, h) => cells.find((c) => c.dow === d + 1 && c.hour === h) ?? { dow: d + 1, hour: h, clicks: 0, replies: 0 }));
  const max = Math.max(1, ...cells.map(v));
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }} className="no-print">
        <Seg value={m} onChange={setM} options={[['both', 'Clicks + replies'], ['clicks', 'Genuine clicks'], ['replies', 'Replies']]} />
      </div>
      <div className="scroll-x">
        <div className="heat" role="table" aria-label="Genuine engagement by weekday and local hour">
          <div className="heat-h" role="row"><span />{Array.from({ length: 24 }, (_, h) => <span key={h} className="faint num">{h % 3 === 0 ? String(h).padStart(2, '0') : ''}</span>)}</div>
          {grid.map((row, d) => (
            <div className="heat-r" key={d} role="row">
              <span className="faint">{DAYS[d]}</span>
              {row.map((c) => {
                const n = v(c);
                const a = n === 0 ? 0 : 0.12 + 0.88 * (n / max);
                return <span key={c.hour} role="cell" className="heat-c" title={`${DAYS[d]} ${String(c.hour).padStart(2, '0')}:00 – ${c.clicks} genuine clicks, ${c.replies} replies`}
                  style={{ background: n ? `color-mix(in oklab, var(--human) ${Math.round(a * 100)}%, var(--sunk))` : undefined }} />;
              })}
            </div>
          ))}
        </div>
      </div>
      <div className="legend" style={{ marginTop: 10 }}>
        <span>Less</span>
        {[0.15, 0.4, 0.65, 1].map((a) => <span key={a} className="sw" style={{ background: `color-mix(in oklab, var(--human) ${a * 100}%, var(--sunk))` }} />)}
        <span>More</span>
      </div>
    </div>
  );
}

// ───────────────────────── print ─────────────────────────

export function PrintButton({ label = 'Print / save as PDF' }: { label?: string }) {
  return <button type="button" className="btn primary no-print" onClick={() => window.print()}><Icon n="download" s={14} />{label}</button>;
}

/** Opens the browser print dialog once the print view has rendered (charts measure themselves first). */
export function AutoPrint() {
  useEffect(() => {
    const t = setTimeout(() => window.print(), 600);
    return () => clearTimeout(t);
  }, []);
  return null;
}

/** Submit button that asks for confirmation first (deleting a report or schedule). */
export function ConfirmButton({ children, message, className = 'btn' }: { children: React.ReactNode; message: string; className?: string }) {
  return <button type="submit" className={className} onClick={(e) => { if (!window.confirm(message)) e.preventDefault(); }}>{children}</button>;
}
