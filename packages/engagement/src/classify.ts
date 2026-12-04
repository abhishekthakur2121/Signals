import { rulesetV1 } from './rules/v1';
import { rulesetV2 } from './rules/v2';
import type { Classification, MessageContext, Reason, Ruleset, TrackedEvent } from './types';

export const RULESETS: Readonly<Record<number, Ruleset>> = { 1: rulesetV1, 2: rulesetV2 };
export const CURRENT_RULESET = rulesetV2;

/** Never claim certainty that a person acted: the score is capped below 1. */
const MAX_HUMAN_SCORE = 0.97;

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Classifies one tracking event. Pure and deterministic: the same event, context and ruleset
 * always give the same result, so historical classifications can be reproduced and compared.
 *
 * Bias: when evidence is thin the answer is 'uncertain', never 'likely_human'. An event only
 * counts as likely human when the score clears the threshold AND at least one rule supplied
 * positive evidence.
 */
export function classify(event: TrackedEvent, ctx: MessageContext, ruleset: Ruleset = CURRENT_RULESET): Classification {
  const base = { rulesetVersion: ruleset.version };

  if (!event.ip && !event.userAgent) {
    return {
      ...base,
      class: 'unknown',
      confidence: null,
      humanScore: null,
      reasons: [{ rule: 'missing_metadata', weight: null, detail: 'Request metadata missing; nothing to classify on' }],
    };
  }

  const reasons: Reason[] = [];
  let decisive = false;
  let strong = false;
  for (const rule of ruleset.rules) {
    if (!rule.appliesTo.includes(event.type)) continue;
    const r = rule.evaluate(event, ctx);
    if (!r) continue;
    reasons.push(r);
    if (rule.decisive) decisive = true;
    if (rule.strong && (r.weight ?? 0) > 0) strong = true;
  }
  reasons.sort((a, b) => Math.abs(b.weight ?? 0) - Math.abs(a.weight ?? 0));

  const sum = reasons.reduce((acc, r) => acc + (r.weight ?? 0), 0);
  const score = round(Math.min(MAX_HUMAN_SCORE, Math.max(0, ruleset.baseScore + sum)));
  const hasPositive = ruleset.requireStrongEvidence ? strong : reasons.some((r) => (r.weight ?? 0) > 0);

  if (event.type === 'open' && reasons.some((r) => r.rule === 'apple_mpp')) {
    return { ...base, class: 'machine_open', confidence: 0.95, humanScore: score, reasons };
  }
  if (decisive) {
    return { ...base, class: 'known_automated', confidence: 0.99, humanScore: score, reasons };
  }
  if (score >= ruleset.humanThreshold && hasPositive) {
    return { ...base, class: 'likely_human', confidence: score, humanScore: score, reasons };
  }
  if (score <= ruleset.automatedThreshold) {
    return {
      ...base,
      class: event.type === 'open' ? 'machine_open' : 'known_automated',
      confidence: round(1 - score),
      humanScore: score,
      reasons,
    };
  }
  return { ...base, class: 'uncertain', confidence: score, humanScore: score, reasons };
}

/** Builds the per-message context from the message's events. */
export function buildContext(
  events: readonly TrackedEvent[],
  opts: Partial<Omit<MessageContext, 'events'>> = {},
): MessageContext {
  return {
    acceptedAt: opts.acceptedAt ?? null,
    events: [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()),
    honeypotLinkIds: opts.honeypotLinkIds ?? new Set(),
    replyAt: opts.replyAt ?? null,
    sameIpOtherMessagesNearby: opts.sameIpOtherMessagesNearby ?? 0,
  };
}
