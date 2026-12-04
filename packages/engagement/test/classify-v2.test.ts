import { describe, expect, it } from 'vitest';
import { buildContext, classify, CURRENT_RULESET } from '../src/classify';
import type { BrowserCheck, TrackedEvent } from '../src/types';

const T0 = new Date('2026-11-17T09:00:00Z');
const at = (s: number) => new Date(T0.getTime() + s * 1000);
let n = 0;
const PASSED: BrowserCheck = { served: true, passed: true, automationFlag: false };
const SILENT: BrowserCheck = { served: true, passed: false, automationFlag: false };
const ev = (p: Partial<TrackedEvent>): TrackedEvent => ({
  id: `v${++n}`, messageId: 'm1', type: 'click', linkId: 'L1', occurredAt: at(4 * 3600),
  ip: '86.142.31.207',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  httpMethod: 'GET', acceptLanguage: 'en-GB', asn: 2856, asnOrg: 'British Telecommunications PLC',
  browserCheck: PASSED, ...p,
});
const one = (e: TrackedEvent, extra = {}) => classify(e, buildContext([e], { acceptedAt: T0, ...extra }));

describe('ruleset v2: strict genuine clicks', () => {
  it('is the current ruleset', () => {
    expect(CURRENT_RULESET.version).toBe(2);
  });

  it('a person on a home/office ISP whose browser ran the check is genuine', () => {
    const r = one(ev({}));
    expect(r.class).toBe('likely_human');
    expect(r.confidence).toBeGreaterThanOrEqual(0.75);
    expect(r.reasons.map((x) => x.rule)).toContain('browser_check_passed');
  });

  it('a scanner that fetches the link but never runs the script is not genuine, even with a browser UA', () => {
    const r = one(ev({ browserCheck: SILENT }));
    expect(r.class).not.toBe('likely_human');
    expect(r.reasons.map((x) => x.rule)).toContain('browser_check_missing');
  });

  it('a headless browser that admits automation is decisively automated', () => {
    const r = one(ev({ browserCheck: { served: true, passed: true, automationFlag: true } }));
    expect(r.class).toBe('known_automated');
    expect(r.confidence).toBe(0.99);
  });

  it('weak signals alone (browser UA, slow timing, no network data) are not enough', () => {
    const r = one(ev({ asn: null, asnOrg: null, browserCheck: null, occurredAt: at(30 * 3600) }));
    expect(r.class).toBe('uncertain');
  });

  it('datacentre traffic stays out even if its script ran', () => {
    const r = one(ev({ ip: '3.8.1.1', asn: 16509, asnOrg: 'Amazon.com, Inc.' }));
    expect(r.class).not.toBe('likely_human');
  });

  it('a click on the hidden trap link is automated regardless of the check', () => {
    const e = ev({ linkId: 'HP' });
    expect(one(e, { honeypotLinkIds: new Set(['HP']) }).class).toBe('known_automated');
  });

  it('the browser check passing on an unknown network still needs to clear the higher threshold', () => {
    const r = one(ev({ asn: null, asnOrg: null }));
    // 0.35 base + 0.35 check + 0.1 browser UA + time bonus → genuine only with all of it
    expect(r.humanScore).toBeGreaterThanOrEqual(0.75);
    expect(r.class).toBe('likely_human');
    const fast = one(ev({ asn: null, asnOrg: null, occurredAt: at(90) }));
    expect(fast.class).toBe('uncertain');
  });
});
