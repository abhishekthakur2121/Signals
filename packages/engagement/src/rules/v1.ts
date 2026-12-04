import {
  APPLE_ORG,
  BOT_UA,
  BROWSER_UA,
  DATACENTER_ORG,
  ISP_ORG,
  MAIL_IMAGE_PROXY_UA,
  SECURITY_VENDOR_ORG,
} from '../networks';
import type { Rule, Ruleset, TrackedEvent } from '../types';

const secs = (a: Date, b: Date) => (a.getTime() - b.getTime()) / 1000;
const fmtSecs = (s: number): string => {
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} m`;
  return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
};
const clicks = (events: readonly TrackedEvent[]) => events.filter((e) => e.type === 'click');

const honeypotClicked: Rule = {
  id: 'honeypot_clicked',
  appliesTo: ['click'],
  decisive: true,
  evaluate: (e, ctx) =>
    e.linkId && ctx.honeypotLinkIds.has(e.linkId)
      ? { rule: 'honeypot_clicked', weight: -1, detail: 'This is the invisible trap link; a person cannot see it' }
      : null,
};

const honeypotNearby: Rule = {
  id: 'honeypot_burst',
  appliesTo: ['click'],
  evaluate: (e, ctx) => {
    if (e.linkId && ctx.honeypotLinkIds.has(e.linkId)) return null;
    const hit = clicks(ctx.events).some(
      (o) => o.linkId && ctx.honeypotLinkIds.has(o.linkId) && Math.abs(secs(o.occurredAt, e.occurredAt)) <= 120,
    );
    return hit
      ? { rule: 'honeypot_burst', weight: -0.6, detail: 'Hidden trap link was clicked within 2 min of this click' }
      : null;
  },
};

const securityVendor: Rule = {
  id: 'security_vendor_network',
  appliesTo: ['click', 'open'],
  evaluate: (e) =>
    e.asnOrg && SECURITY_VENDOR_ORG.test(e.asnOrg)
      ? { rule: 'security_vendor_network', weight: -0.5, detail: `Email security network (${e.asnOrg})` }
      : null,
};

const datacenter: Rule = {
  id: 'datacenter_network',
  appliesTo: ['click', 'open'],
  evaluate: (e) =>
    e.asnOrg && !SECURITY_VENDOR_ORG.test(e.asnOrg) && DATACENTER_ORG.test(e.asnOrg) &&
    !MAIL_IMAGE_PROXY_UA.test(e.userAgent ?? '')
      ? { rule: 'datacenter_network', weight: -0.35, detail: `Datacentre / cloud IP (${e.asnOrg})` }
      : null,
};

const ispNetwork: Rule = {
  id: 'isp_network',
  appliesTo: ['click', 'open'],
  evaluate: (e) =>
    e.asnOrg && ISP_ORG.test(e.asnOrg) && !DATACENTER_ORG.test(e.asnOrg)
      ? { rule: 'isp_network', weight: 0.3, detail: `Residential / business ISP (${e.asnOrg})` }
      : null,
};

const botUa: Rule = {
  id: 'bot_user_agent',
  appliesTo: ['click', 'open'],
  evaluate: (e) => {
    const ua = e.userAgent ?? '';
    if (e.type === 'open' && MAIL_IMAGE_PROXY_UA.test(ua)) return null;
    if (!ua) return { rule: 'bot_user_agent', weight: -0.3, detail: 'No user agent sent' };
    return BOT_UA.test(ua) || MAIL_IMAGE_PROXY_UA.test(ua)
      ? { rule: 'bot_user_agent', weight: -0.5, detail: 'Automated client user agent' }
      : null;
  },
};

const browserUa: Rule = {
  id: 'browser_user_agent',
  appliesTo: ['click'],
  evaluate: (e) =>
    e.userAgent && BROWSER_UA.test(e.userAgent) && !BOT_UA.test(e.userAgent)
      ? { rule: 'browser_user_agent', weight: 0.1, detail: 'Normal browser user agent (easily spoofed, weak signal)' }
      : null,
};

const headRequest: Rule = {
  id: 'head_request',
  appliesTo: ['click', 'open'],
  evaluate: (e) =>
    e.httpMethod.toUpperCase() === 'HEAD'
      ? { rule: 'head_request', weight: -0.4, detail: 'HEAD request (link checkers, not browsers)' }
      : null,
};

const noLanguage: Rule = {
  id: 'no_accept_language',
  appliesTo: ['click'],
  evaluate: (e) =>
    !e.acceptLanguage ? { rule: 'no_accept_language', weight: -0.1, detail: 'No Accept-Language header' } : null,
};

const multiLinkBurst: Rule = {
  id: 'multi_link_burst',
  appliesTo: ['click'],
  evaluate: (e, ctx) => {
    const near = clicks(ctx.events).filter((o) => Math.abs(secs(o.occurredAt, e.occurredAt)) <= 10);
    const links = new Set(near.map((o) => o.linkId));
    if (links.size >= 3) {
      const span = Math.max(...near.map((o) => o.occurredAt.getTime())) - Math.min(...near.map((o) => o.occurredAt.getTime()));
      return { rule: 'multi_link_burst', weight: -0.6, detail: `${links.size} links clicked in ${(span / 1000).toFixed(1)} s` };
    }
    const tight = clicks(ctx.events).some(
      (o) => o.id !== e.id && o.linkId !== e.linkId && Math.abs(secs(o.occurredAt, e.occurredAt)) <= 2,
    );
    return tight ? { rule: 'multi_link_burst', weight: -0.3, detail: '2 different links within 2 s' } : null;
  },
};

const timing: Rule = {
  id: 'time_since_delivery',
  appliesTo: ['click', 'open'],
  evaluate: (e, ctx) => {
    if (!ctx.acceptedAt) return null;
    const s = secs(e.occurredAt, ctx.acceptedAt);
    if (s < 0) return { rule: 'time_since_delivery', weight: null, detail: 'Event precedes recorded delivery (clock skew)' };
    if (s < 60) return { rule: 'time_since_delivery', weight: -0.35, detail: `${fmtSecs(s)} after delivery` };
    if (s < 300) return { rule: 'time_since_delivery', weight: -0.15, detail: `${fmtSecs(s)} after delivery` };
    if (s >= 6 * 3600) return { rule: 'time_since_delivery', weight: 0.25, detail: `${fmtSecs(s)} after delivery` };
    if (s >= 1800) return { rule: 'time_since_delivery', weight: 0.15, detail: `${fmtSecs(s)} after delivery` };
    return { rule: 'time_since_delivery', weight: 0, detail: `${fmtSecs(s)} after delivery` };
  },
};

const humanNavigation: Rule = {
  id: 'paced_navigation',
  appliesTo: ['click'],
  evaluate: (e, ctx) => {
    const other = clicks(ctx.events).find((o) => {
      const d = Math.abs(secs(o.occurredAt, e.occurredAt));
      return o.id !== e.id && o.linkId !== e.linkId && d > 10 && d < 1800;
    });
    return other
      ? { rule: 'paced_navigation', weight: 0.1, detail: 'Another link opened at a human pace (10 s – 30 min apart)' }
      : null;
  },
};

const sharedGateway: Rule = {
  id: 'shared_gateway_burst',
  appliesTo: ['click'],
  evaluate: (_e, ctx) =>
    ctx.sameIpOtherMessagesNearby >= 3
      ? {
          rule: 'shared_gateway_burst',
          weight: -0.35,
          detail: `Same IP clicked ${ctx.sameIpOtherMessagesNearby} other recipients' emails within 60 s`,
        }
      : null,
};

const replied: Rule = {
  id: 'recipient_replied',
  appliesTo: ['click', 'open'],
  evaluate: (_e, ctx) =>
    ctx.replyAt ? { rule: 'recipient_replied', weight: 0.15, detail: 'Recipient replied to this email' } : null,
};

const appleMpp: Rule = {
  id: 'apple_mpp',
  appliesTo: ['open'],
  evaluate: (e) =>
    (e.asnOrg && APPLE_ORG.test(e.asnOrg)) || (e.ip?.startsWith('17.') ?? false)
      ? {
          rule: 'apple_mpp',
          weight: -1,
          detail: 'Apple Mail Privacy Protection preloads images on delivery whether or not the email is read',
        }
      : null,
};

const imageProxy: Rule = {
  id: 'mail_image_proxy',
  appliesTo: ['open'],
  evaluate: (e) =>
    MAIL_IMAGE_PROXY_UA.test(e.userAgent ?? '')
      ? {
          rule: 'mail_image_proxy',
          weight: 0.35,
          detail: 'Fetched through a webmail image proxy when the message was displayed; usually a real view, not verifiable',
        }
      : null,
};

export const rulesetV1: Ruleset = {
  version: 1,
  description: 'Initial rules: scanner networks, bursts, honeypot, timing, proxies, MPP',
  baseScore: 0.35,
  humanThreshold: 0.7,
  automatedThreshold: 0.3,
  rules: [
    honeypotClicked,
    honeypotNearby,
    securityVendor,
    datacenter,
    ispNetwork,
    botUa,
    browserUa,
    headRequest,
    noLanguage,
    multiLinkBurst,
    timing,
    humanNavigation,
    sharedGateway,
    replied,
    appleMpp,
    imageProxy,
  ],
};
