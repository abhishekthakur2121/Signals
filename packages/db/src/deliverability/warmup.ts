/**
 * Mailbox warm-up ramp. A new mailbox starts at a low daily volume and grows by a fixed percentage
 * each day until it reaches its target. The dispatcher's effective daily limit is
 * min(configured daily limit, ramp value for today).
 *
 * Days are counted in UTC, the same clock the daily-limit check uses.
 */
export interface Warmup {
  /** First day of the ramp (YYYY-MM-DD or Date). null = no warm-up. */
  startDate: string | Date | null;
  /** Emails allowed on day 1, e.g. 20. */
  startVolume: number;
  /** Daily growth in percent, e.g. 20 means +20% a day. */
  growthPct: number;
  /** Where the ramp stops. null = the mailbox's daily limit. */
  target: number | null;
}

const DAY = 86_400_000;
const utcDay = (d: Date) => Math.floor(d.getTime() / DAY);
function parseDay(v: string | Date): number {
  if (v instanceof Date) return utcDay(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (!m) return utcDay(new Date(v));
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY);
}

/** Zero-based day of the ramp (0 = start day). Negative before the start date. */
export function warmupDay(w: Pick<Warmup, 'startDate'>, now: Date): number | null {
  if (!w.startDate) return null;
  return utcDay(now) - parseDay(w.startDate);
}

/**
 * Today's ramp value, or null when there is no warm-up. Before the start date the start volume
 * applies (conservative). The value never exceeds the target.
 */
export function warmupLimit(w: Warmup, now: Date, dailyLimit: number): number | null {
  const day = warmupDay(w, now);
  if (day === null) return null;
  const target = Math.max(1, Math.min(w.target ?? dailyLimit, dailyLimit));
  const start = Math.max(1, Math.min(w.startVolume, target));
  if (day <= 0) return start;
  const g = Math.max(0, w.growthPct) / 100;
  // Compare in log space first so a long ramp cannot overflow.
  if (Math.log(target / start) <= day * Math.log1p(g)) return target;
  return Math.min(target, Math.max(start, Math.floor(start * Math.pow(1 + g, day))));
}

/** min(configured daily limit, ramp value). */
export function effectiveDailyLimit(dailyLimit: number, w: Warmup | null, now: Date): number {
  const ramp = w ? warmupLimit(w, now, dailyLimit) : null;
  return ramp === null ? dailyLimit : Math.min(dailyLimit, ramp);
}

/** Days until the ramp reaches its target (0 if already there, null without warm-up). */
export function warmupDaysLeft(w: Warmup, now: Date, dailyLimit: number): number | null {
  const day = warmupDay(w, now);
  if (day === null) return null;
  for (let d = Math.max(day, 0), i = 0; i < 3650; d++, i++) {
    if ((warmupLimit(w, new Date((parseDay(w.startDate!) + d) * DAY), dailyLimit) ?? 0) >= Math.min(w.target ?? dailyLimit, dailyLimit)) {
      return d - Math.max(day, 0);
    }
  }
  return null;
}
