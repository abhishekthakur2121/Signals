import { createHash } from 'node:crypto';

/**
 * A/B subject tests. Recipients are ordered by a hash of (campaign, contact), which is
 * deterministic and independent of list order, then dealt out round-robin so every variant gets
 * the same number of recipients (±1). With an auto-winner test portion, only the first
 * `testPct`% (in hash order) are dealt; the rest are held until a winner is chosen.
 */
export const MIN_VARIANTS = 2;
export const MAX_VARIANTS = 4;

const rank = (campaignId: string, contactId: string) =>
  createHash('sha256').update(`${campaignId}:${contactId}`).digest('hex');

export interface Split {
  /** contactId → variant index (0-based). */
  assigned: Map<string, number>;
  /** Contacts held back for the winner (auto-winner only). */
  held: string[];
}

export function splitRecipients(campaignId: string, contactIds: string[], variants: number, testPct: number | null = null): Split {
  if (!(variants >= MIN_VARIANTS && variants <= MAX_VARIANTS)) throw new Error(`variants must be ${MIN_VARIANTS}–${MAX_VARIANTS}`);
  const ordered = [...new Set(contactIds)].map((id) => ({ id, r: rank(campaignId, id) })).sort((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : 0));
  // The test portion is at least one recipient per variant (when there are that many).
  const testN = testPct == null
    ? ordered.length
    : Math.min(ordered.length, Math.max(variants, Math.ceil((ordered.length * testPct) / 100)));
  const assigned = new Map<string, number>();
  ordered.slice(0, testN).forEach((x, i) => assigned.set(x.id, i % variants));
  return { assigned, held: ordered.slice(testN).map((x) => x.id) };
}

export interface VariantStats {
  variant: number;
  /** Emails accepted by the receiving server. */
  sent: number;
  /** Recipients with at least one genuine (likely_human) click. */
  genuineClicks: number;
  replies: number;
}

export const clickRate = (s: VariantStats) => (s.sent > 0 ? s.genuineClicks / s.sent : 0);
const replyRate = (s: VariantStats) => (s.sent > 0 ? s.replies / s.sent : 0);

/**
 * Best genuine-click rate wins; ties go to the better reply rate, then the lower variant number
 * (the original subject). Variants with nothing sent cannot win unless none were sent.
 */
export function chooseWinner(stats: VariantStats[]): number {
  if (stats.length === 0) return 0;
  const pool = stats.some((s) => s.sent > 0) ? stats.filter((s) => s.sent > 0) : stats;
  return pool.slice().sort((a, b) => clickRate(b) - clickRate(a) || replyRate(b) - replyRate(a) || a.variant - b.variant)[0]!.variant;
}

/** Cleans subject lines from a form: trimmed, non-empty, distinct, at most MAX_VARIANTS. */
export function cleanVariants(subjects: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const s of subjects) {
    const v = (s ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 250);
    if (v && !out.includes(v) && out.length < MAX_VARIANTS) out.push(v);
  }
  return out;
}
