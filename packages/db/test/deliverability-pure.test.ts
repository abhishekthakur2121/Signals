import { describe, expect, it } from 'vitest';
import {
  chooseWinner, checkDomainDns, cleanVariants, effectiveDailyLimit, evaluateDkim, evaluateDmarc, evaluateMx, evaluateSafety,
  evaluateSpf, isValidTimezone, localTime, nextWindowStart, parseSendWindow, resolveTimezone, settingsFromRow, splitRecipients,
  warmupDaysLeft, warmupLimit, zonedTime, DEFAULT_SAFETY, type DnsResolver,
} from '../src/deliverability';

// ───────────────────────── DNS fixtures (no network) ─────────────────────────
const KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA' + 'x'.repeat(300) + 'IDAQAB';
const txt = (...records: string[]) => records.map((r) => r.match(/.{1,255}/g)!); // split like real TXT chunks

describe('SPF', () => {
  it('passes with the provider include and ~all', () => {
    expect(evaluateSpf(txt('v=spf1 include:_spf.google.com ~all'), ['_spf.google.com']).status).toBe('pass');
  });
  it('fails without a record, with instructions naming the include', () => {
    const r = evaluateSpf(txt('google-site-verification=abc'), ['_spf.google.com']);
    expect(r.status).toBe('fail');
    expect(r.fix).toContain('include:_spf.google.com');
  });
  it('fails when the provider include is missing', () => {
    const r = evaluateSpf(txt('v=spf1 include:spf.protection.outlook.com -all'), ['_spf.google.com']);
    expect(r).toMatchObject({ status: 'fail' });
    expect(r.fix).toContain('include:_spf.google.com');
  });
  it('fails on two SPF records and on +all', () => {
    expect(evaluateSpf(txt('v=spf1 -all', 'v=spf1 include:a.test ~all'), []).status).toBe('fail');
    expect(evaluateSpf(txt('v=spf1 include:_spf.google.com +all'), ['_spf.google.com']).status).toBe('fail');
  });
  it('warns on ?all, a missing all, and more than 10 lookups', () => {
    expect(evaluateSpf(txt('v=spf1 include:_spf.google.com ?all'), ['_spf.google.com']).status).toBe('warn');
    expect(evaluateSpf(txt('v=spf1 include:_spf.google.com'), ['_spf.google.com']).status).toBe('warn');
    const many = Array.from({ length: 11 }, (_, i) => `include:s${i}.test`).join(' ');
    expect(evaluateSpf(txt(`v=spf1 ${many} ~all`), []).status).toBe('warn');
  });
  it('joins long records split into 255-character chunks', () => {
    const long = `v=spf1 ${Array.from({ length: 9 }, (_, i) => `ip4:10.0.${i}.0/24`).join(' ')} include:${'x'.repeat(200)}.test include:_spf.google.com ~all`;
    expect(evaluateSpf(txt(long), ['_spf.google.com']).status).toBe('pass');
  });
});

describe('DKIM', () => {
  it('passes with a published key', () => {
    expect(evaluateDkim(txt(`v=DKIM1; k=rsa; p=${KEY}`), 'google', 'a.test')).toMatchObject({ status: 'pass', selector: 'google' });
  });
  it('fails with no key, or an empty (revoked) key', () => {
    expect(evaluateDkim(null, 's1', 'a.test').status).toBe('fail');
    expect(evaluateDkim(txt('v=DKIM1; p='), 's1', 'a.test').status).toBe('fail');
  });
  it('warns on test mode and short keys, and when no selector is known', () => {
    expect(evaluateDkim(txt(`v=DKIM1; t=y; p=${KEY}`), 's1', 'a.test').status).toBe('warn');
    expect(evaluateDkim(txt('v=DKIM1; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC'), 's1', 'a.test').status).toBe('warn');
    expect(evaluateDkim(null, null, 'a.test').status).toBe('warn');
  });
});

describe('DMARC', () => {
  it('passes on quarantine / reject', () => {
    expect(evaluateDmarc(txt('v=DMARC1; p=reject; rua=mailto:d@a.test'), 'a.test')).toMatchObject({ status: 'pass', policy: 'reject' });
    expect(evaluateDmarc(txt('v=DMARC1;p=quarantine'), 'a.test')).toMatchObject({ status: 'pass', policy: 'quarantine' });
  });
  it('warns on p=none and on pct < 100', () => {
    expect(evaluateDmarc(txt('v=DMARC1; p=none; rua=mailto:d@a.test'), 'a.test')).toMatchObject({ status: 'warn', policy: 'none' });
    expect(evaluateDmarc(txt('v=DMARC1; p=quarantine; pct=25'), 'a.test').status).toBe('warn');
  });
  it('fails when missing, duplicated or without a policy', () => {
    expect(evaluateDmarc(null, 'a.test').fix).toContain('_dmarc.a.test');
    expect(evaluateDmarc(txt('v=DMARC1; p=none', 'v=DMARC1; p=reject'), 'a.test').status).toBe('fail');
    expect(evaluateDmarc(txt('v=DMARC1; rua=mailto:x@a.test'), 'a.test').status).toBe('fail');
  });
});

describe('MX', () => {
  it('passes with records, fails with none or a null MX', () => {
    expect(evaluateMx([{ exchange: 'aspmx.l.google.com', priority: 1 }]).status).toBe('pass');
    expect(evaluateMx(null).status).toBe('fail');
    expect(evaluateMx([{ exchange: '', priority: 0 }]).status).toBe('fail');
  });
});

describe('checkDomainDns with a fixture resolver', () => {
  const zone: Record<string, string[][] | Error> = {
    'a.test': txt('v=spf1 include:_spf.google.com ~all'),
    '_dmarc.a.test': txt('v=DMARC1; p=quarantine; rua=mailto:d@a.test'),
    'google._domainkey.a.test': txt(`v=DKIM1; k=rsa; p=${KEY}`),
  };
  const fake = (delayMs = 0): DnsResolver => ({
    resolveTxt: async (n) => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const v = zone[n];
      if (!v) throw Object.assign(new Error('nodata'), { code: 'ENODATA' });
      if (v instanceof Error) throw v;
      return v;
    },
    resolveMx: async (n) => (n === 'a.test' ? [{ exchange: 'aspmx.l.google.com', priority: 1 }] : Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))),
  });

  it('checks every record, guessing the provider DKIM selector', async () => {
    const r = await checkDomainDns({ domain: 'A.test', dkimSelector: null, spfInclude: null, providers: ['google'] }, fake());
    expect([r.spf.status, r.dkim.status, r.dmarc.status, r.mx.status]).toEqual(['pass', 'pass', 'pass', 'pass']);
    expect(r.dkim.selector).toBe('google');
  });
  it('reports a configured selector even when missing, and uses the configured SPF include', async () => {
    const r = await checkDomainDns({ domain: 'a.test', dkimSelector: 's2024', spfInclude: 'spf.brevo.com', providers: ['google'] }, fake());
    expect(r.dkim).toMatchObject({ status: 'fail', selector: 's2024' });
    expect(r.spf.status).toBe('fail');
  });
  it('turns timeouts into warnings instead of throwing', async () => {
    const r = await checkDomainDns({ domain: 'a.test', dkimSelector: 'google', spfInclude: null, providers: [] }, fake(200), 20);
    expect(r.spf.status).toBe('warn');
    expect(r.spf.summary).toMatch(/ETIMEOUT/);
    expect(r.dkim.status).toBe('warn');
    expect(r.mx.status).toBe('pass');
  });
});

// ───────────────────────── warm-up ─────────────────────────
describe('warm-up ramp', () => {
  const w = { startDate: '2026-03-01', startVolume: 20, growthPct: 20, target: 100 };
  const on = (d: string) => new Date(`${d}T12:00:00Z`);
  it('starts at the start volume and grows by the percentage each day', () => {
    expect(warmupLimit(w, on('2026-03-01'), 200)).toBe(20);
    expect(warmupLimit(w, on('2026-03-02'), 200)).toBe(24);
    expect(warmupLimit(w, on('2026-03-03'), 200)).toBe(28);
    expect(warmupLimit(w, on('2026-03-11'), 200)).toBe(100); // 20·1.2^10 = 123, capped
  });
  it('never exceeds the target or the daily limit, and holds the start volume before the start date', () => {
    expect(warmupLimit(w, on('2027-01-01'), 200)).toBe(100);
    expect(warmupLimit(w, on('2027-01-01'), 60)).toBe(60);
    expect(warmupLimit(w, on('2026-02-01'), 200)).toBe(20);
    expect(warmupLimit({ ...w, startVolume: 500 }, on('2026-03-01'), 200)).toBe(100);
  });
  it('effective limit = min(configured limit, ramp)', () => {
    expect(effectiveDailyLimit(30, w, on('2026-03-01'))).toBe(20);
    expect(effectiveDailyLimit(30, w, on('2026-04-01'))).toBe(30);
    expect(effectiveDailyLimit(30, null, on('2026-03-01'))).toBe(30);
    expect(effectiveDailyLimit(30, { ...w, startDate: null }, on('2026-03-01'))).toBe(30);
  });
  it('a long ramp never overflows', () => {
    expect(warmupLimit({ ...w, target: null }, on('2099-01-01'), 5000)).toBe(5000);
  });
  it('days left until the target', () => {
    expect(warmupDaysLeft(w, on('2026-03-01'), 200)).toBe(9); // 20·1.2^9 = 103 ≥ 100
    expect(warmupDaysLeft(w, on('2026-05-01'), 200)).toBe(0);
  });
});

// ───────────────────────── send windows ─────────────────────────
describe('send windows (DST-safe)', () => {
  const office = parseSendWindow({ days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' })!;
  it('validates windows and time zones', () => {
    expect(parseSendWindow({ days: [1], start: '17:00', end: '09:00' })).toBeNull();
    expect(parseSendWindow({ days: [], start: '09:00', end: '17:00' })).toBeNull();
    expect(parseSendWindow({ days: [9], start: '9:00', end: '17:00' })).toBeNull();
    expect(isValidTimezone('America/New_York')).toBe(true);
    expect(isValidTimezone('Mars/Olympus')).toBe(false);
    expect(resolveTimezone('Nope/Zone', 'Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(resolveTimezone(null, null)).toBe('UTC');
  });
  it('sends now inside the window', () => {
    expect(nextWindowStart(new Date('2026-06-10T10:00:00Z'), office, 'Europe/London')).toBeNull(); // Wed 11:00 BST
  });
  it('defers to the same day start when early, next weekday when late, Monday at the weekend', () => {
    // Wed 2026-06-10 06:00 BST → 09:00 BST = 08:00Z
    expect(nextWindowStart(new Date('2026-06-10T05:00:00Z'), office, 'Europe/London')?.toISOString()).toBe('2026-06-10T08:00:00.000Z');
    // Wed 18:00 BST → Thu 09:00 BST
    expect(nextWindowStart(new Date('2026-06-10T17:00:00Z'), office, 'Europe/London')?.toISOString()).toBe('2026-06-11T08:00:00.000Z');
    // Sat → Mon
    expect(nextWindowStart(new Date('2026-06-13T10:00:00Z'), office, 'Europe/London')?.toISOString()).toBe('2026-06-15T08:00:00.000Z');
  });
  it('uses the recipient zone: New York is still asleep when London is at work', () => {
    // 2026-06-10 10:00Z = 06:00 EDT → 09:00 EDT = 13:00Z
    expect(nextWindowStart(new Date('2026-06-10T10:00:00Z'), office, 'America/New_York')?.toISOString()).toBe('2026-06-10T13:00:00.000Z');
    // Friday 17:30 IST (12:00Z) → Monday 09:00 IST = 03:30Z
    expect(nextWindowStart(new Date('2026-06-12T12:00:00Z'), office, 'Asia/Kolkata')?.toISOString()).toBe('2026-06-15T03:30:00.000Z');
  });
  it('crosses the spring-forward change correctly (London, Sun 29 Mar 2026)', () => {
    // Fri 27 Mar 18:00 GMT → Mon 30 Mar 09:00 BST = 08:00Z (offset changed over the weekend)
    expect(nextWindowStart(new Date('2026-03-27T18:00:00Z'), office, 'Europe/London')?.toISOString()).toBe('2026-03-30T08:00:00.000Z');
  });
  it('crosses the fall-back change correctly (New York, Sun 1 Nov 2026)', () => {
    // Fri 30 Oct 18:00 EDT (22:00Z) → Mon 2 Nov 09:00 EST = 14:00Z
    expect(nextWindowStart(new Date('2026-10-30T22:00:00Z'), office, 'America/New_York')?.toISOString()).toBe('2026-11-02T14:00:00.000Z');
  });
  it('a window start inside the skipped hour resolves to just after the gap', () => {
    const t = zonedTime(2026, 3, 29, 1, 30, 'Europe/London'); // 01:30 does not exist that night
    expect(localTime(t, 'Europe/London')).toMatchObject({ h: 2, mi: 30 });
    const sunday = parseSendWindow({ days: [0], start: '01:30', end: '05:00' })!;
    expect(nextWindowStart(new Date('2026-03-28T12:00:00Z'), sunday, 'Europe/London')?.toISOString()).toBe('2026-03-29T01:30:00.000Z');
  });
});

// ───────────────────────── A/B tests ─────────────────────────
describe('A/B subject split', () => {
  const ids = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  it('splits evenly (±1) across 2–4 variants', () => {
    for (const k of [2, 3, 4]) {
      const s = splitRecipients('camp-1', ids, k);
      const counts = Array.from({ length: k }, (_, v) => [...s.assigned.values()].filter((x) => x === v).length);
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
      expect(counts.reduce((a, b) => a + b, 0)).toBe(101);
      expect(s.held).toEqual([]);
    }
  });
  it('is deterministic and independent of input order, but differs per campaign', () => {
    const a = splitRecipients('camp-1', ids, 3);
    const b = splitRecipients('camp-1', [...ids].reverse(), 3);
    expect([...a.assigned].sort()).toEqual([...b.assigned].sort());
    const c = splitRecipients('camp-2', ids, 3);
    expect([...a.assigned].sort()).not.toEqual([...c.assigned].sort());
  });
  it('auto-winner: deals only the test portion and holds the rest', () => {
    const s = splitRecipients('camp-1', ids, 2, 20);
    expect(s.assigned.size).toBe(21); // ceil(101 · 20%)
    expect(s.held).toHaveLength(80);
    expect(new Set([...s.assigned.keys(), ...s.held]).size).toBe(101);
    expect(splitRecipients('camp-1', ids.slice(0, 3), 4, 10).assigned.size).toBe(3);
  });
  it('rejects unsupported variant counts and cleans subject lines', () => {
    expect(() => splitRecipients('c', ids, 1)).toThrow();
    expect(() => splitRecipients('c', ids, 5)).toThrow();
    expect(cleanVariants([' A ', '', 'A', 'B\nC', null, 'D', 'E', 'F'])).toEqual(['A', 'B C', 'D', 'E']);
  });
});

describe('A/B winner', () => {
  it('picks the best genuine-click rate', () => {
    expect(chooseWinner([
      { variant: 0, sent: 100, genuineClicks: 5, replies: 3 },
      { variant: 1, sent: 50, genuineClicks: 4, replies: 0 },
      { variant: 2, sent: 100, genuineClicks: 7, replies: 0 },
    ])).toBe(1);
  });
  it('breaks ties on reply rate, then the lower variant', () => {
    expect(chooseWinner([{ variant: 0, sent: 10, genuineClicks: 1, replies: 0 }, { variant: 1, sent: 10, genuineClicks: 1, replies: 1 }])).toBe(1);
    expect(chooseWinner([{ variant: 0, sent: 10, genuineClicks: 1, replies: 0 }, { variant: 1, sent: 10, genuineClicks: 1, replies: 0 }])).toBe(0);
  });
  it('ignores variants with nothing sent; defaults to variant 0', () => {
    expect(chooseWinner([{ variant: 0, sent: 0, genuineClicks: 0, replies: 0 }, { variant: 1, sent: 5, genuineClicks: 0, replies: 0 }])).toBe(1);
    expect(chooseWinner([])).toBe(0);
  });
});

// ───────────────────────── auto-pause ─────────────────────────
describe('auto-pause thresholds', () => {
  const t = DEFAULT_SAFETY;
  it('does nothing below the minimum number of sends', () => {
    expect(evaluateSafety({ sent: 49, hardBounces: 20, complaints: 5, unsubscribes: 5 }, t)).toBeNull();
  });
  it('pauses on hard bounces above 5% after 50 sends', () => {
    expect(evaluateSafety({ sent: 100, hardBounces: 5, complaints: 0, unsubscribes: 0 }, t)).toBeNull();
    expect(evaluateSafety({ sent: 100, hardBounces: 6, complaints: 0, unsubscribes: 0 }, t)).toMatchObject({ metric: 'bounce', count: 6 });
  });
  it('pauses on complaints above 0.3%, which outranks bounces', () => {
    expect(evaluateSafety({ sent: 1000, hardBounces: 0, complaints: 3, unsubscribes: 0 }, t)).toBeNull();
    expect(evaluateSafety({ sent: 1000, hardBounces: 90, complaints: 4, unsubscribes: 0 }, t)?.metric).toBe('complaint');
  });
  it('pauses on unsubscribes above the limit', () => {
    expect(evaluateSafety({ sent: 100, hardBounces: 0, complaints: 0, unsubscribes: 3 }, t)?.metric).toBe('unsubscribe');
  });
  it('reads settings rows with defaults', () => {
    expect(settingsFromRow(undefined)).toEqual(DEFAULT_SAFETY);
    expect(settingsFromRow({ auto_pause: false, max_bounce_rate: '0.08000', min_sends: 20 })).toMatchObject({ autoPause: false, maxBounceRate: 0.08, minSends: 20, maxComplaintRate: 0.003 });
  });
});
