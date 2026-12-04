import { createDb } from '@signal/db';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import {
  ensurePartitions, relayOutbox, runClassify, scrubNetworkData, runRollup, runUnsubscribed, sweepUnclassified,
  type Enqueue, type QueuedJob, type Topic,
} from './jobs';

/**
 * Worker process: outbox relay, event classification, debounced rollups, safety sweeps and
 * partition maintenance. It does NOT send email: dispatch and provider adapters are not built yet.
 */
const { DATABASE_URL, REDIS_URL } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!REDIS_URL) throw new Error('REDIS_URL is required');

const { db, close } = createDb(DATABASE_URL, { max: 5 });
const connection = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
const QUEUE = 'signal-events';
const queue = new Queue<{ orgId: string; payload: Record<string, unknown> }, unknown, Topic>(QUEUE, { connection });

const enqueue: Enqueue = async (jobs: QueuedJob[]) => {
  if (jobs.length === 0) return;
  await queue.addBulk(jobs.map((j) => ({
    name: j.topic,
    data: { orgId: j.orgId, payload: j.payload },
    opts: {
      jobId: j.jobId,
      delay: j.delayMs,
      attempts: 8,
      backoff: { type: 'exponential', delay: 2_000 },
      // Rollup ids must be reusable after completion for debouncing to work.
      removeOnComplete: j.topic === 'campaign.rollup' ? true : { age: 24 * 3600, count: 10_000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  })));
};

const worker = new Worker<{ orgId: string; payload: Record<string, unknown> }, unknown, Topic>(QUEUE, async (job: Job<{ orgId: string; payload: Record<string, unknown> }, unknown, Topic>) => {
  const { orgId, payload } = job.data;
  switch (job.name) {
    case 'event.classify': {
      const next = await runClassify(db, orgId, payload);
      if (next) await enqueue([next]);
      return;
    }
    case 'campaign.rollup':
      return runRollup(db, orgId, payload);
    case 'contact.unsubscribed':
      return runUnsubscribed(db, orgId, payload);
    default:
      throw new Error(`Unknown topic ${String(job.name)}`);
  }
}, { connection, concurrency: 8 });
worker.on('failed', (job, err) => console.error(`[worker] ${job?.name} ${job?.id} failed: ${err.message}`));

/** Runs fn every intervalMs, never overlapping itself. */
function every(name: string, intervalMs: number, fn: () => Promise<unknown>) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await fn(); } catch (e) { console.error(`[worker] ${name}:`, e instanceof Error ? e.message : e); } finally { running = false; }
  };
  void tick();
  return setInterval(tick, intervalMs);
}

const timers = [
  every('outbox', 1_000, () => relayOutbox(db, enqueue)),
  every('sweep', 5 * 60_000, async () => enqueue(await sweepUnclassified(db))),
  every('partitions', 6 * 3600_000, () => ensurePartitions(db)),
  every('retention', 24 * 3600_000, () => scrubNetworkData(db)),
];
console.log('[worker] started (no email dispatch: send pipeline not built yet)');

async function shutdown() {
  timers.forEach(clearInterval);
  await worker.close();
  await queue.close();
  connection.disconnect();
  await close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

