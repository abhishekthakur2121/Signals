import { describe, expect, it } from 'vitest';
import { buildContext, classify as classifyAny } from '../src/classify';
import { rulesetV1 } from '../src/rules/v1';
import type { MessageContext, TrackedEvent } from "../src/types";

// These cases pin ruleset v1 behaviour; v1 must never change once released (see classify-v2.test.ts).
const classify = (e: TrackedEvent, ctx: MessageContext) => classifyAny(e, ctx, rulesetV1);

const T0 = new Date('2026-11-17T09:00:00Z');
const at = (s: number) => new Date(T0.getTime() + s * 1000);
let n = 0;
const ev = (p: Partial<TrackedEvent>): TrackedEvent => ({
  id: `e${++n}`,
  messageId: 'm1',
  type: 'click',
  linkId: 'L1',
  occurredAt: at(0),
  ip: '86.142.31.207',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15',
  httpMethod: 'GET',
  acceptLanguage: 'en-GB',
  asn: 2856,
  asnOrg: 'British Telecommunications PLC',
  ...p,
});

describe('classify: clicks', () => {
  it('ISP browser click a day after delivery is likely human with explained reasons', () => {
    const e = ev({ occurredAt: at(23 * 3600) });
    const r = classify(e, buildContext([e], { acceptedAt: T0 }));
    expect(r.class).toBe('likely_human');
    expect(r.confidence).toBeGreaterThanOrEqual(0.7);
    expect(r.confidence).toBeLessThan(1);
    expect(r.reasons.map((x) => x.rule)).toEqual(
      expect.arrayContaining(['isp_network', 'time_since_delivery', 'browser_user_agent']),
    );
    expect(r.rulesetVersion).toBe(1);
  });

  it('security scanner bursting every link right after delivery is known automated', () => {
    const scanner = { ip: '40.107.22.81', asn: 8075, asnOrg: 'Microsoft Corporation', acceptLanguage: null };
    const events = [
      ev({ ...scanner, linkId: 'L1', occurredAt: at(38) }),
      ev({ ...scanner, linkId: 'L2', occurredAt: at(38.4) }),
      ev({ ...scanner, linkId: 'L3', occurredAt: at(38.9) }),
      ev({ ...scanner, linkId: 'L4', occurredAt: at(39.2) }),
    ];
    const ctx = buildContext(events, { acceptedAt: T0 });
    for (const e of events) {
      const r = classify(e, ctx);
      expect(r.class).toBe('known_automated');
      expect(r.reasons.map((x) => x.rule)).toEqual(
        expect.arrayContaining(['multi_link_burst', 'security_vendor_network', 'time_since_delivery']),
      );
    }
  });

  it('a honeypot click is decisive, and contaminates clicks around it', () => {
    const hp = ev({ linkId: 'HP', occurredAt: at(3600) });
    const other = ev({ linkId: 'L1', occurredAt: at(3630) });
    const ctx = buildContext([hp, other], { acceptedAt: T0, honeypotLinkIds: new Set(['HP']) });
    expect(classify(hp, ctx).class).toBe('known_automated');
    expect(classify(hp, ctx).confidence).toBe(0.99);
    expect(classify(other, ctx).reasons.some((r) => r.rule === 'honeypot_burst')).toBe(true);
    expect(classify(other, ctx).class).not.toBe('likely_human');
  });

  it('thin evidence stays uncertain instead of being promoted to human', () => {
    const e = ev({ asnOrg: null, asn: null, occurredAt: at(2 * 3600) });
    const r = classify(e, buildContext([e], { acceptedAt: T0 }));
    expect(r.class).toBe('uncertain');
  });

  it('missing request metadata is unknown, with no confidence', () => {
    const e = ev({ ip: null, userAgent: null });
    const r = classify(e, buildContext([e]));
    expect(r.class).toBe('unknown');
    expect(r.confidence).toBeNull();
  });

  it('HEAD request from a datacentre is automated', () => {
    const e = ev({ httpMethod: 'HEAD', asnOrg: 'Amazon.com, Inc.', userAgent: 'python-requests/2.31', occurredAt: at(4000) });
    expect(classify(e, buildContext([e], { acceptedAt: T0 })).class).toBe('known_automated');
  });

  it('a shared gateway clicking many recipients at once lowers the score', () => {
    const e = ev({ occurredAt: at(7200) });
    const alone = classify(e, buildContext([e], { acceptedAt: T0 }));
    const shared = classify(e, buildContext([e], { acceptedAt: T0, sameIpOtherMessagesNearby: 5 }));
    expect(shared.humanScore!).toBeLessThan(alone.humanScore!);
    expect(shared.reasons.some((r) => r.rule === 'shared_gateway_burst')).toBe(true);
  });

  it('is deterministic for the same input', () => {
    const e = ev({ occurredAt: at(5000) });
    const ctx = buildContext([e], { acceptedAt: T0 });
    expect(classify(e, ctx)).toEqual(classify(e, ctx));
  });
});

describe('classify: opens', () => {
  it('Apple Mail Privacy Protection opens are machine opens', () => {
    const e = ev({ type: 'open', linkId: null, ip: '17.58.1.4', asnOrg: 'Apple Inc.', userAgent: 'Mozilla/5.0', occurredAt: at(5) });
    const r = classify(e, buildContext([e], { acceptedAt: T0 }));
    expect(r.class).toBe('machine_open');
    expect(r.reasons[0]!.rule).toBe('apple_mpp');
  });

  it('Gmail image proxy open is counted as indicative human, not treated as a bot', () => {
    const e = ev({
      type: 'open',
      linkId: null,
      ip: '66.249.84.1',
      asnOrg: 'Google LLC',
      userAgent: 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)',
      occurredAt: at(3 * 3600),
    });
    const r = classify(e, buildContext([e], { acceptedAt: T0 }));
    expect(r.reasons.some((x) => x.rule === 'mail_image_proxy')).toBe(true);
    expect(r.reasons.some((x) => x.rule === 'bot_user_agent')).toBe(false);
    expect(r.class).toBe('likely_human');
  });
});
