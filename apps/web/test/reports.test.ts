import { describe, expect, it } from 'vitest';
import { reportKey, scopeTags } from '@/lib/cache-keys';
import { builderQuery, parseBuilder, parseReportParams, reportQuery } from '@/lib/report-params';
import { fmtCell, sortRows, tableToCsv, type TableData } from '@/lib/report-tables';

const NOW = new Date('2026-03-10T12:00:00Z');
const ORG = '11111111-1111-4111-8111-111111111111';

describe('report CSV export', () => {
  const t: TableData = {
    id: 'x', title: 'T',
    cols: [
      { key: 'name', label: 'Campaign', type: 'text' }, { key: 'biz', label: 'Business', type: 'biz' },
      { key: 'sent', label: 'Sent', type: 'int' }, { key: 'gcr', label: 'Genuine click rate', type: 'pct' },
      { key: 'd', label: 'vs previous', type: 'pts' }, { key: 'spark', label: 'Trend', type: 'spark' },
    ],
    rows: [
      { name: '=HYPERLINK("http://evil")', biz: { name: '+Acme, Ltd', color: '#000' }, sent: 1200, gcr: 0.12345, d: -0.015, spark: [1, 2, 3] },
      { name: 'Line\nbreak "quoted"', biz: { name: '@b', color: '#000' }, sent: 0, gcr: null, d: null, spark: [] },
      { name: '-1 trick', biz: { name: 'B', color: '#000' }, sent: 5, gcr: 0, d: 0.02, spark: [0] },
    ],
  };
  const csv = tableToCsv(t, ['Campaigns · =cmd', 'Generated now']);
  const lines = csv.split('\r\n');

  it('neutralises formulas, quotes commas/quotes/newlines and ends with CRLF', () => {
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(lines[0]).toBe('# Campaigns · =cmd');
    expect(lines[2]).toBe('Campaign,Business,Sent,Genuine click rate (%),vs previous (pts),Trend');
    expect(lines[3]).toBe(`"'=HYPERLINK(""http://evil"")","'+Acme, Ltd",1200,12.35,-1.5,1 2 3`);
    expect(csv).toContain(`"Line\nbreak ""quoted""",'@b,0,,,`);
    expect(csv).toContain(`'-1 trick,B,5,0,2,0`);
  });

  it('keeps negative numbers numeric (no quote prefix)', () => {
    expect(lines[3]!.split(',').includes('-1.5')).toBe(true);
  });
});

describe('report tables', () => {
  const t = {
    cols: [{ key: 'n', label: 'N', type: 'text' as const }, { key: 'v', label: 'V', type: 'pct' as const }],
    rows: [{ n: 'b', v: 0.2 }, { n: 'a', v: null }, { n: 'c', v: 0.5 }],
  };
  it('sorts both ways with empty values last', () => {
    expect(sortRows(t, 'v', 'desc').map((r) => r.n)).toEqual(['c', 'b', 'a']);
    expect(sortRows(t, 'v', 'asc').map((r) => r.n)).toEqual(['b', 'c', 'a']);
    expect(sortRows(t, 'n', 'asc').map((r) => r.n)).toEqual(['a', 'b', 'c']);
  });
  it('formats cells', () => {
    expect(fmtCell({ key: 'x', label: '', type: 'pct' }, 0.005)).toBe('0.50%');
    expect(fmtCell({ key: 'x', label: '', type: 'pts' }, -0.012)).toBe('−1.2 pts');
    expect(fmtCell({ key: 'x', label: '', type: 'hours' }, 0.5)).toBe('30 min');
    expect(fmtCell({ key: 'x', label: '', type: 'int' }, null)).toBe('—');
  });
});

describe('report URL parameters', () => {
  it('parses and validates', () => {
    const p = parseReportParams({ tab: 'funnel', range: '7d', cmp: '0', org: ORG, campaign: 'nope', tag: 'pharmacy', seg: '<script>' }, NOW);
    expect(p.tab).toBe('funnel');
    expect(p.range).toMatchObject({ from: '2026-03-04', to: '2026-03-10', days: 7 });
    expect(p.range.prev).toMatchObject({ from: '2026-02-25', to: '2026-03-03' });
    expect(p.compare).toBe(false);
    expect(p.filters).toEqual({ orgId: ORG, tag: 'pharmacy' });
    expect(p.seg).toBeNull();
    expect(parseReportParams({ tab: 'evil', range: 'forever' }, NOW)).toMatchObject({ tab: 'performance', compare: true, range: { preset: '30d' } });
  });
  it('round-trips through the query string', () => {
    const p = parseReportParams({ tab: 'audience', range: 'custom', from: '2026-01-01', to: '2026-01-31', tag: 'vip' }, NOW);
    const q = reportQuery(p, { seg: 'pharmacy' });
    const back = parseReportParams(Object.fromEntries(new URLSearchParams(q.slice(1))), NOW);
    expect(back).toMatchObject({ tab: 'audience', seg: 'pharmacy', filters: { tag: 'vip' }, range: { from: '2026-01-01', to: '2026-01-31' } });
  });
  it('builder fields: metrics, dimension, filters; invalid metrics rejected', () => {
    const b = parseBuilder({ m: ['sent', 'replyRate', 'bogus'], dim: 'tag', range: '90d', cmp: '1', tag: 'clinic', name: '  Clinics  ' });
    expect(b.config).toMatchObject({ metrics: ['sent', 'replyRate'], dimension: 'tag', range: { preset: '90d' }, compare: true, filters: { tag: 'clinic' } });
    expect(b.name).toBe('Clinics');
    const again = parseBuilder(Object.fromEntries([...new URLSearchParams(builderQuery(b.config!).slice(1))].reduce((m, [k, v]) => {
      m.set(k, m.has(k) ? [...[m.get(k)!].flat(), v] : v); return m;
    }, new Map<string, string | string[]>())));
    expect(again.config).toEqual(b.config);
    expect(parseBuilder({ m: [], dim: 'week' }).config).toBeNull();
  });
});

describe('report cache keys', () => {
  it('are per scope, kind and arguments, tagged per business', () => {
    const s = { groupId: null, orgIds: [ORG] };
    expect(reportKey(s, 'tab-funnel', { a: 1 })).not.toEqual(reportKey(s, 'tab-funnel', { a: 2 }));
    expect(reportKey(s, 'tab-funnel', { a: 1 })).not.toEqual(reportKey({ groupId: '22222222-2222-4222-8222-222222222222', orgIds: [ORG] }, 'tab-funnel', { a: 1 }));
    expect(() => reportKey(s, 'Bad Kind!', {})).toThrow();
    expect(scopeTags(s)).toEqual([`biz:${ORG}`]);
  });
});
