import { csvCell } from './csv';

/**
 * One model for every report table: the page renders it (sortable, client side) and the CSV export
 * writes it, so the download always matches what is on screen. Pure; unit tested.
 */
export type ColType = 'text' | 'int' | 'pct' | 'num' | 'hours' | 'pts' | 'spark' | 'biz' | 'date';

export interface Col {
  key: string;
  label: string;
  type: ColType;
  /** Muted (indicative) column, e.g. bot clicks. */
  muted?: boolean;
  /** pts/pct colouring: which direction is good. */
  good?: 'up' | 'down';
  /** Emphasise (genuine metrics). */
  strong?: boolean;
  tip?: string;
}

export interface BizCell { name: string; color: string }
export type Cell = string | number | null | number[] | BizCell;
export type Row = Record<string, Cell> & { _href?: string; _sub?: string };

export interface TableData {
  id: string;
  title: string;
  sub?: string;
  cols: Col[];
  rows: Row[];
  sort?: { key: string; dir: 'asc' | 'desc' };
  empty?: string;
}

export const rate = (n: number, d: number): number | null => (d > 0 ? n / d : null);
export const ptsDelta = (cur: number | null, prev: number | null): number | null => (cur == null || prev == null ? null : cur - prev);

/** Cell → display text (also used for print). */
export function fmtCell(c: Col, v: Cell): string {
  if (v == null) return '—';
  switch (c.type) {
    case 'int': return typeof v === 'number' ? Math.round(v).toLocaleString('en-GB') : String(v);
    case 'num': return typeof v === 'number' ? v.toLocaleString('en-GB', { maximumFractionDigits: 1 }) : String(v);
    case 'pct': return typeof v === 'number' ? `${(v * 100).toFixed(v > 0 && v < 0.01 ? 2 : 1)}%` : String(v);
    case 'pts': {
      if (typeof v !== 'number') return String(v);
      const p = v * 100;
      return Math.abs(p) < 0.05 ? '±0.0 pts' : `${p > 0 ? '+' : '−'}${Math.abs(p).toFixed(1)} pts`;
    }
    case 'hours': {
      if (typeof v !== 'number') return String(v);
      return v < 1 ? `${Math.round(v * 60)} min` : v < 48 ? `${v.toFixed(1)} h` : `${(v / 24).toFixed(1)} d`;
    }
    case 'spark': return Array.isArray(v) ? v.join(' ') : String(v);
    case 'biz': return typeof v === 'object' && !Array.isArray(v) ? v.name : String(v);
    default: return String(v);
  }
}

/** Cell → CSV value: numbers stay numbers (rates as percentages with 2 decimals) for spreadsheets. */
function csvValue(c: Col, v: Cell): unknown {
  if (v == null) return '';
  switch (c.type) {
    case 'pct': case 'pts': return typeof v === 'number' ? Math.round(v * 10000) / 100 : v;
    case 'hours': case 'num': return typeof v === 'number' ? Math.round(v * 10) / 10 : v;
    case 'spark': return Array.isArray(v) ? v.join(' ') : v;
    case 'biz': return typeof v === 'object' && !Array.isArray(v) ? v.name : v;
    default: return v;
  }
}

const csvHeader = (c: Col) => (c.type === 'pct' ? `${c.label} (%)` : c.type === 'pts' ? `${c.label} (pts)` : c.type === 'hours' ? `${c.label} (hours)` : c.label);

/** CSV with formula-injection protection (see csv.ts). Preamble lines (# ...) describe the report. */
export function tableToCsv(t: TableData, preamble: string[] = []): string {
  const lines = preamble.map((p) => csvCell(`# ${p}`));
  lines.push(t.cols.map((c) => csvCell(csvHeader(c))).join(','));
  // Numbers are written as is (a negative change is not a formula); text goes through csvCell.
  const cell = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : csvCell(v));
  for (const r of t.rows) lines.push(t.cols.map((c) => cell(csvValue(c, r[c.key] ?? null))).join(','));
  return lines.join('\r\n') + '\r\n';
}

/** Value used for sorting a column. */
export function sortValue(c: Col | undefined, v: Cell): number | string {
  if (v == null) return Number.NEGATIVE_INFINITY;
  if (c?.type === 'biz' && typeof v === 'object' && !Array.isArray(v)) return v.name.toLowerCase();
  if (Array.isArray(v)) return v.reduce((a, b) => a + b, 0);
  return typeof v === 'string' ? v.toLowerCase() : (v as number);
}

export function sortRows(t: Pick<TableData, 'cols' | 'rows'>, key: string, dir: 'asc' | 'desc'): Row[] {
  const col = t.cols.find((c) => c.key === key);
  const m = dir === 'asc' ? 1 : -1;
  return [...t.rows].sort((a, b) => {
    const x = sortValue(col, a[key] ?? null), y = sortValue(col, b[key] ?? null);
    if (x === y) return 0;
    if (x === Number.NEGATIVE_INFINITY) return 1; // empty values last either way
    if (y === Number.NEGATIVE_INFINITY) return -1;
    return (x > y ? 1 : -1) * m;
  });
}

/** Safe file name part. */
export const fileSlug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'report';
