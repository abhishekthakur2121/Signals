/**
 * Send scheduling, kept free of I/O so it can be tested on its own.
 *
 *   MailboxGate   decides, while claiming a batch, which messages a mailbox may send in this tick:
 *                 in smtp mode at most one per mailbox and only once SEND_MIN_GAP_SECONDS have passed
 *                 since its last send; a mailbox at its daily limit is skipped for the rest of the tick.
 *   runPerKey     sends the claimed messages: different mailboxes in parallel (up to SEND_CONCURRENCY
 *                 at once), each mailbox's messages strictly one after another, in claim order.
 */

export interface GateOptions {
  /** Minimum gap between two sends from one mailbox (0 = no spacing, e.g. capture mode). */
  gapMs: number;
  /** Tick time in ms since epoch. */
  now: number;
  /** Cap on messages per mailbox per tick when there is no gap (default: no cap). */
  maxPerMailbox?: number;
}

export class MailboxGate {
  private readonly taken = new Map<string, number>();
  private readonly closed = new Set<string>();
  constructor(private readonly o: GateOptions) {}

  /** May this mailbox send one more message in this tick? */
  canTake(mailbox: string, lastSentAt: string | Date | null): boolean {
    if (this.closed.has(mailbox)) return false;
    const n = this.taken.get(mailbox) ?? 0;
    if (this.o.gapMs > 0) {
      if (n >= 1) return false;
      if (lastSentAt && new Date(lastSentAt).getTime() + this.o.gapMs > this.o.now) {
        this.closed.add(mailbox);
        return false;
      }
    }
    return !(this.o.maxPerMailbox && n >= this.o.maxPerMailbox);
  }

  /** Record a claimed message for this mailbox. */
  take(mailbox: string): void {
    this.taken.set(mailbox, (this.taken.get(mailbox) ?? 0) + 1);
  }

  /** No more messages from this mailbox this tick (e.g. daily limit reached). */
  close(mailbox: string): void {
    this.closed.add(mailbox);
  }
}

/**
 * Runs fn for every item. Items with the same key run sequentially in their original order; up to
 * `concurrency` keys run at the same time. Results come back in input order. If any call throws,
 * the remaining items of that key are skipped, other keys finish, and the first error is rethrown.
 */
export async function runPerKey<T, R>(
  items: readonly T[], key: (item: T) => string, fn: (item: T) => Promise<R>, opts: { concurrency: number },
): Promise<R[]> {
  const groups = new Map<string, number[]>();
  items.forEach((it, i) => {
    const k = key(it);
    const g = groups.get(k);
    if (g) g.push(i); else groups.set(k, [i]);
  });
  const queue = [...groups.values()];
  const results = new Array<R>(items.length);
  let failure: { error: unknown } | null = null;
  const lane = async () => {
    for (let g = queue.shift(); g; g = queue.shift()) {
      try {
        for (const i of g) results[i] = await fn(items[i]!);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  const lanes = Math.max(1, Math.min(Math.floor(opts.concurrency) || 1, queue.length));
  await Promise.all(Array.from({ length: lanes }, lane));
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}

/** Positive integer from an env value, else the default, clamped to [min, max]. */
export function envInt(v: string | undefined, def: number, min: number, max: number): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && v !== undefined && v !== '' ? Math.min(Math.max(n, min), max) : def;
}
