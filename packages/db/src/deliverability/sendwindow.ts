/**
 * Recipient time-zone send windows, e.g. Monday–Friday 09:00–17:00 in the recipient's local time.
 * All time-zone maths goes through Intl, so daylight-saving changes are handled by the platform's
 * time-zone database (no fixed offsets).
 */
export interface SendWindow {
  /** Allowed local weekdays, 0 = Sunday … 6 = Saturday. */
  days: number[];
  /** Local start time "HH:MM" (inclusive). */
  start: string;
  /** Local end time "HH:MM" (exclusive). Must be after start. */
  end: string;
}

export const DEFAULT_WINDOW: SendWindow = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutes = (s: string) => { const m = HHMM.exec(s)!; return Number(m[1]) * 60 + Number(m[2]); };

export function isValidTimezone(tz: string | null | undefined): tz is string {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Validates an untrusted window (from JSON or a form). Returns null when invalid. */
export function parseSendWindow(v: unknown): SendWindow | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const days = Array.isArray(o.days) ? [...new Set(o.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() : [];
  const start = typeof o.start === 'string' ? o.start : '';
  const end = typeof o.end === 'string' ? o.end : '';
  if (days.length === 0 || !HHMM.test(start) || !HHMM.test(end) || minutes(end) <= minutes(start)) return null;
  return { days, start, end };
}

/** Uses the contact's zone when valid, otherwise the business's, otherwise UTC. */
export function resolveTimezone(contactTz: string | null | undefined, businessTz: string | null | undefined): string {
  if (isValidTimezone(contactTz)) return contactTz;
  if (isValidTimezone(businessTz)) return businessTz;
  return 'UTC';
}

interface Local { y: number; mo: number; d: number; h: number; mi: number; wd: number }
const fmtCache = new Map<string, Intl.DateTimeFormat>();
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock time of an instant in a zone. */
export function localTime(at: Date, tz: string): Local {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(at)) p[x.type] = x.value;
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), wd: WD[p.weekday!] ?? 0 };
}

/** Offset of the zone from UTC at an instant, in ms (local − UTC). */
function offsetMs(at: Date, tz: string): number {
  const l = localTime(at, tz);
  const asUtc = Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi);
  return asUtc - Math.floor(at.getTime() / 60_000) * 60_000;
}

/**
 * The instant at which the wall clock in `tz` shows the given local date and time. A time that
 * does not exist (skipped by a spring-forward change) resolves to the first valid instant after it.
 */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const o1 = offsetMs(new Date(guess), tz);
  let t = guess - o1;
  const o2 = offsetMs(new Date(t), tz);
  if (o2 !== o1) t = guess - o2;
  return new Date(t);
}

/**
 * null when `now` is inside the window (send now); otherwise the start of the next window in
 * the recipient's zone.
 */
export function nextWindowStart(now: Date, w: SendWindow, tz: string): Date | null {
  const l = localTime(now, tz);
  const cur = l.h * 60 + l.mi;
  const s = minutes(w.start), e = minutes(w.end);
  if (w.days.includes(l.wd) && cur >= s && cur < e) return null;
  const [sh, sm] = [Math.floor(s / 60), s % 60];
  for (let i = 0; i <= 7; i++) {
    // Walk local calendar days (UTC date arithmetic on the local Y-M-D is DST-free).
    const day = new Date(Date.UTC(l.y, l.mo - 1, l.d + i));
    const wd = day.getUTCDay();
    if (!w.days.includes(wd)) continue;
    if (i === 0 && cur >= s) continue; // today's window already started (and ended)
    const at = zonedTime(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), sh, sm, tz);
    if (at.getTime() > now.getTime()) return at;
  }
  return null; // unreachable for a valid window
}
