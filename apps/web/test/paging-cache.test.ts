import { describe, expect, it } from 'vitest';
import { bizTag, campaignReportKey, campaignTag, overviewKey, reportTtl, scopeKey, scopeTags } from '../src/lib/cache-keys';
import { decodeCursor, encodeCursor, finishPage, fmtCount, fmtTab, likePattern, pageHref } from '../src/lib/paging';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const G = '33333333-3333-4333-8333-333333333333';
const C = '44444444-4444-4444-8444-444444444444';

describe('keyset cursors', () => {
  it('round-trips and validates against the expected key kinds', () => {
    const c = encodeCursor(['2026-12-15 10:04:05.123456+00', A]);
    expect(decodeCursor(c, ['ts', 'uuid'])).toEqual(['2026-12-15 10:04:05.123456+00', A]);
    expect(decodeCursor(encodeCursor([true, 42, '2026-12-15T10:04:05Z', A]), ['bool', 'int', 'ts', 'uuid'])).not.toBeNull();
  });

  it('rejects tampered, wrong-shaped or hostile cursors (they never reach SQL)', () => {
    expect(decodeCursor(undefined, ['ts', 'uuid'])).toBeNull();
    expect(decodeCursor('not base64!', ['ts', 'uuid'])).toBeNull();
    expect(decodeCursor(encodeCursor(['2026-12-15', A]), ['ts', 'uuid'])).toBeNull();                       // not a timestamp
    expect(decodeCursor(encodeCursor(["2026-12-15 10:00:00'); DROP TABLE x;--", A]), ['ts', 'uuid'])).toBeNull();
    expect(decodeCursor(encodeCursor(['2026-12-15 10:00:00+00', 'abc']), ['ts', 'uuid'])).toBeNull();      // not a uuid
    expect(decodeCursor(encodeCursor(['2026-12-15 10:00:00+00']), ['ts', 'uuid'])).toBeNull();             // wrong length
    expect(decodeCursor(encodeCursor([1.5, '2026-12-15 10:00:00+00', A]), ['int', 'ts', 'uuid'])).toBeNull();
    expect(decodeCursor('A'.repeat(600), ['ts'])).toBeNull();
  });
});

describe('finishPage', () => {
  const key = (n: number) => [n];
  const rows = (from: number, count: number, step = -1) => Array.from({ length: count }, (_, i) => from + i * step);
  const dec = (c: string | null) => (c ? JSON.parse(Buffer.from(c, 'base64url').toString()) : null);

  it('first page: no previous, next starts after the last row', () => {
    const p = finishPage(rows(100, 51), 50, null, 'next', key);
    expect(p.rows).toHaveLength(50);
    expect(p.rows[0]).toBe(100);
    expect(dec(p.next)).toEqual([51]);
    expect(p.prev).toBeNull();
  });

  it('middle page reached going forward: both links', () => {
    const p = finishPage(rows(50, 51), 50, [51], 'next', key);
    expect(dec(p.prev)).toEqual([50]);
    expect(dec(p.next)).toEqual([1]);
  });

  it('last page: no next', () => {
    const p = finishPage(rows(10, 10), 50, [11], 'next', key);
    expect(p.next).toBeNull();
    expect(dec(p.prev)).toEqual([10]);
  });

  it('going back: rows come back in display order; first page has no previous', () => {
    // Fetched ascending (reverse scan) from the cursor 50: 51, 52, ... 100 (exactly 50 => at the start)
    const p = finishPage(rows(51, 50, 1), 50, [50], 'prev', key);
    expect(p.rows[0]).toBe(100);
    expect(p.rows.at(-1)).toBe(51);
    expect(p.prev).toBeNull();
    expect(dec(p.next)).toEqual([51]);
    const q = finishPage(rows(51, 51, 1), 50, [50], 'prev', key);
    expect(dec(q.prev)).toEqual([100]);
  });
});

describe('counts and links', () => {
  it('formats exact and estimated totals', () => {
    expect(fmtCount({ n: 1234, exact: true })).toBe('1,234');
    expect(fmtCount({ n: 123_456, exact: false })).toBe('about 120,000');
    expect(fmtTab({ n: 10_001, exact: false })).toBe('10,000+');
    expect(fmtTab(undefined)).toBe('0');
  });

  it('keeps filters in page links and escapes LIKE wildcards', () => {
    expect(pageHref('/b/x/contacts', { status: 'active', q: 'a b', tag: undefined, cursor: 'abc' })).toBe('/b/x/contacts?status=active&q=a+b&cursor=abc');
    expect(likePattern('50%_off\\')).toBe('%50\\%\\_off\\\\%');
    expect(likePattern('')).toBeNull();
  });
});

describe('report cache keys are tenant-safe', () => {
  it('the key is the exact data scope, independent of order', () => {
    expect(scopeKey({ groupId: G, orgIds: [B, A] })).toBe(scopeKey({ groupId: G, orgIds: [A, B, A] }));
    expect(scopeKey({ groupId: G, orgIds: [A] })).not.toBe(scopeKey({ groupId: G, orgIds: [A, B] }));
    expect(overviewKey({ groupId: G, orgIds: [A] }, 30)).not.toEqual(overviewKey({ groupId: G, orgIds: [B] }, 30));
    expect(campaignReportKey({ groupId: G, orgIds: [A] }, C)).not.toEqual(campaignReportKey({ groupId: G, orgIds: [A, B] }, C));
  });

  it('refuses anything that is not an id (no key injection)', () => {
    expect(() => scopeKey({ groupId: G, orgIds: ['a|o:*'] })).toThrow();
    expect(() => campaignReportKey({ groupId: G, orgIds: [A] }, '../x')).toThrow();
  });

  it('tags every business in scope so a change in any of them drops group dashboards too', () => {
    expect(scopeTags({ groupId: G, orgIds: [B, A] })).toEqual([bizTag(A), bizTag(B)]);
    expect(campaignTag(C)).toBe(`campaign:${C}`);
  });

  it('TTL defaults to 30 s, 0 turns caching off, and is bounded', () => {
    expect(reportTtl({})).toBe(30);
    expect(reportTtl({ REPORT_CACHE_SECONDS: '0' })).toBe(0);
    expect(reportTtl({ REPORT_CACHE_SECONDS: '60' })).toBe(60);
    expect(reportTtl({ REPORT_CACHE_SECONDS: '99999' })).toBe(600);
    expect(reportTtl({ REPORT_CACHE_SECONDS: 'x' })).toBe(30);
  });
});
