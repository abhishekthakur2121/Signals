import type { Rule, Ruleset } from '../types';
import { rulesetV1 } from './v1';

/**
 * Ruleset v2: stricter "genuine click" standard.
 *
 * Changes from v1 (v1 itself is never edited, so historical numbers stay reproducible):
 *  - Clicks now pass through a landing page that runs a tiny script before redirecting. Link
 *    scanners that only fetch URLs never run it; a person's browser does, invisibly.
 *  - A browser that declares itself automated (navigator.webdriver) is decisive.
 *  - likely_human needs STRONG positive evidence (browser check passed, residential/business ISP,
 *    or a reply). A normal-looking user agent or slow timing alone is no longer enough.
 *  - Threshold raised from 0.70 to 0.75.
 *
 * Bias is deliberate: a real person is sometimes counted as 'uncertain', but a scanner should
 * almost never be counted as genuine.
 */

const v1 = (id: string): Rule => {
  const r = rulesetV1.rules.find((x) => x.id === id);
  if (!r) throw new Error(`v1 rule ${id} missing`);
  return r;
};

const browserCheckPassed: Rule = {
  id: 'browser_check_passed',
  appliesTo: ['click'],
  strong: true,
  evaluate: (e) =>
    e.browserCheck?.served && e.browserCheck.passed && !e.browserCheck.automationFlag
      ? { rule: 'browser_check_passed', weight: 0.35, detail: 'Landing-page script ran in a real browser before the redirect' }
      : null,
};

const browserCheckMissing: Rule = {
  id: 'browser_check_missing',
  appliesTo: ['click'],
  evaluate: (e) =>
    e.browserCheck?.served && !e.browserCheck.passed
      ? { rule: 'browser_check_missing', weight: -0.3, detail: 'Fetched the link but never ran the landing-page script (typical of link scanners)' }
      : null,
};

const automationFlag: Rule = {
  id: 'automation_flag',
  appliesTo: ['click'],
  decisive: true,
  evaluate: (e) =>
    e.browserCheck?.automationFlag
      ? { rule: 'automation_flag', weight: -1, detail: 'Browser reported it is under automation (navigator.webdriver)' }
      : null,
};

const strong = (r: Rule): Rule => ({ ...r, strong: true });

export const rulesetV2: Ruleset = {
  version: 2,
  description: 'Strict genuine clicks: landing-page browser check, automation flag, strong evidence required',
  baseScore: 0.35,
  humanThreshold: 0.75,
  automatedThreshold: 0.3,
  requireStrongEvidence: true,
  rules: [
    v1('honeypot_clicked'),
    automationFlag,
    v1('honeypot_burst'),
    v1('security_vendor_network'),
    v1('datacenter_network'),
    strong(v1('isp_network')),
    v1('bot_user_agent'),
    v1('browser_user_agent'),
    v1('head_request'),
    v1('no_accept_language'),
    v1('multi_link_burst'),
    v1('time_since_delivery'),
    v1('paced_navigation'),
    v1('shared_gateway_burst'),
    strong(v1('recipient_replied')),
    browserCheckPassed,
    browserCheckMissing,
    v1('apple_mpp'),
    v1('mail_image_proxy'),
  ],
};
