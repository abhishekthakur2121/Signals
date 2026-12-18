import type { Db } from '@signal/db';
import { describe, expect, it } from 'vitest';
import { workerReadiness, type WorkerHealthState } from '../src/health';

const okDb = { execute: async () => [] } as unknown as Db;
const downDb = { execute: async () => { throw new Error('connection refused to db.internal:5432'); } } as unknown as Db;
const t0 = new Date('2026-01-01T00:00:00Z');
const at = (s: number) => () => new Date(t0.getTime() + s * 1000);

describe('worker readiness', () => {
  it('ready when the database answers and the send loop ticked recently; reports the last tick', async () => {
    const state: WorkerHealthState = { startedAt: t0, lastDispatchAt: new Date(t0.getTime() + 50_000), stopping: false };
    const r = await workerReadiness({ db: okDb, state, now: at(60) });
    expect(r).toEqual({
      status: 'ok',
      checks: { db: 'ok', redis: 'not_configured', dispatch: 'ok', accepting: 'ok' },
      lastDispatchAt: '2026-01-01T00:00:50.000Z',
    });
  });

  it('not ready when the database is down, the send loop is stale, or the worker is stopping; no error detail leaks', async () => {
    const state: WorkerHealthState = { startedAt: t0, lastDispatchAt: null, stopping: false };
    const down = await workerReadiness({ db: downDb, state, now: at(10) });
    expect(down.status).toBe('fail');
    expect(JSON.stringify(down)).not.toContain('db.internal');
    expect((await workerReadiness({ db: okDb, state, now: at(600) })).checks.dispatch).toBe('fail');
    expect((await workerReadiness({ db: okDb, state: { ...state, stopping: true }, now: at(1) })).status).toBe('fail');
  });
});
