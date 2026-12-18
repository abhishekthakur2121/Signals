import { describe, expect, it } from 'vitest';
import { envInt, MailboxGate, runPerKey } from '../src/schedule';

const NOW = Date.parse('2026-12-15T12:00:00Z');

describe('MailboxGate', () => {
  it('smtp spacing: one email per mailbox per tick, none until the gap has passed', () => {
    const g = new MailboxGate({ gapMs: 20_000, now: NOW });
    expect(g.canTake('a', null)).toBe(true);
    g.take('a');
    expect(g.canTake('a', null)).toBe(false);                                   // already sent one this tick
    expect(g.canTake('b', new Date(NOW - 5_000))).toBe(false);                  // sent 5 s ago
    expect(g.canTake('b', null)).toBe(false);                                   // and stays closed for the tick
    expect(g.canTake('c', new Date(NOW - 25_000).toISOString())).toBe(true);    // gap passed
  });

  it('capture mode (no gap): many per mailbox, optionally capped', () => {
    const g = new MailboxGate({ gapMs: 0, now: NOW, maxPerMailbox: 3 });
    for (let i = 0; i < 3; i++) { expect(g.canTake('a', new Date(NOW))).toBe(true); g.take('a'); }
    expect(g.canTake('a', null)).toBe(false);
    const free = new MailboxGate({ gapMs: 0, now: NOW });
    for (let i = 0; i < 100; i++) { expect(free.canTake('a', null)).toBe(true); free.take('a'); }
  });

  it('a mailbox at its daily limit is skipped for the rest of the tick', () => {
    const g = new MailboxGate({ gapMs: 0, now: NOW });
    g.close('a');
    expect(g.canTake('a', null)).toBe(false);
    expect(g.canTake('b', null)).toBe(true);
  });
});

describe('runPerKey', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it('runs different mailboxes in parallel, each mailbox strictly in order, within the concurrency cap', async () => {
    const items = ['a1', 'b1', 'a2', 'c1', 'b2', 'a3', 'd1'];
    let running = 0, peak = 0;
    const active = new Set<string>();
    const order: string[] = [];
    const out = await runPerKey(items, (s) => s[0]!, async (s) => {
      const k = s[0]!;
      expect(active.has(k)).toBe(false); // never two sends from one mailbox at once
      active.add(k); running++; peak = Math.max(peak, running);
      await tick();
      order.push(s);
      active.delete(k); running--;
      return s.toUpperCase();
    }, { concurrency: 2 });
    expect(out).toEqual(items.map((s) => s.toUpperCase())); // results in input order
    expect(peak).toBe(2);
    for (const k of 'abcd') expect(order.filter((s) => s[0] === k)).toEqual(items.filter((s) => s[0] === k));
  });

  it('is faster than serial when several mailboxes have mail', async () => {
    const items = Array.from({ length: 8 }, (_, i) => `m${i % 4}-${i}`);
    const t0 = Date.now();
    await runPerKey(items, (s) => s.split('-')[0]!, () => new Promise((r) => setTimeout(r, 25)), { concurrency: 4 });
    expect(Date.now() - t0).toBeLessThan(8 * 25); // 2 rounds of 4, not 8 in a row
  });

  it('an error stops that mailbox only, the others finish, and the error is reported', async () => {
    const done: string[] = [];
    await expect(runPerKey(['a1', 'a2', 'b1', 'b2'], (s) => s[0]!, async (s) => {
      if (s === 'a1') throw new Error('smtp down');
      done.push(s);
    }, { concurrency: 2 })).rejects.toThrow('smtp down');
    expect(done.sort()).toEqual(['b1', 'b2']);
  });

  it('handles empty input and silly concurrency values', async () => {
    expect(await runPerKey([], () => 'x', async () => 1, { concurrency: 4 })).toEqual([]);
    expect(await runPerKey([1, 2], () => 'x', async (n) => n * 2, { concurrency: 0 })).toEqual([2, 4]);
  });
});

describe('envInt', () => {
  it('parses, clamps and falls back', () => {
    expect(envInt(undefined, 4, 1, 64)).toBe(4);
    expect(envInt('', 4, 1, 64)).toBe(4);
    expect(envInt('abc', 4, 1, 64)).toBe(4);
    expect(envInt('8', 4, 1, 64)).toBe(8);
    expect(envInt('1000', 4, 1, 64)).toBe(64);
    expect(envInt('0', 4, 1, 64)).toBe(1);
  });
});
