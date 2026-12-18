import { createDb, type CrmEnv } from '@signal/db';
import { dispatchOrg, runAutomations, sendNotifications, type DispatchEnv } from './dispatch';
import { pollImap } from './imap';
import {
  ensurePartitions, listOrgIds, processOutboxInline, relayOutbox, runClassify, runRollup, runUnsubscribed,
  scrubNetworkData, sweepUnclassified, type Enqueue, type Handler, type QueuedJob,
} from './jobs';
import { createMailer } from './mailer';

/**
 * Worker process: sending, owner alerts, workflows, reply reading, classification, rollups and
 * maintenance.
 *
 *   REDIS_URL set     jobs go through BullMQ (production, several workers).
 *   REDIS_URL unset   jobs run in-process straight from the outbox table (testing, one worker).
 */
const env = process.env;
const { DATABASE_URL, REDIS_URL, TRACKING_SECRET, TRACK_ORIGIN, APP_ORIGIN, IMAP_URL } = env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!TRACKING_SECRET) throw new Error('TRACKING_SECRET is required');
if (!TRACK_ORIGIN) throw new Error('TRACK_ORIGIN is required (public URL of the tracking service)');

const { db, close } = createDb(DATABASE_URL, { max: 5 });
const crm: CrmEnv = { appOrigin: APP_ORIGIN ?? 'http://localhost:3000' };
const mailer = createMailer(db, env);
const dispatchEnv: DispatchEnv = {
  mailer, trackOrigin: TRACK_ORIGIN, secret: TRACKING_SECRET, crm,
  minGapMs: Math.max(0, Number(env.SEND_MIN_GAP_SECONDS ?? 20)) * 1000,
  batch: Math.min(Math.max(Number(env.SEND_BATCH ?? 50), 1), 500),
  ...(env.NOTIFY_FROM ? { notifyFrom: env.NOTIFY_FROM } : {}),
};

const handle: Handler = async (job: QueuedJob) => {
  switch (job.topic) {
    case 'event.classify': {
      const next = await runClassify(db, job.orgId, job.payload, crm);
      return next ? [next] : [];
    }
    case 'campaign.rollup':
      return void (await runRollup(db, job.orgId, job.payload));
    case 'contact.unsubscribed':
      return void (await runUnsubscribed(db, job.orgId, job.payload));
    default:
      throw new Error(`Unknown topic ${String(job.topic)}`);
  }
};

let enqueue: Enqueue;
let stopQueue: () => Promise<void> = async () => undefined;
let outboxTick: () => Promise<unknown>;

if (REDIS_URL) {
  const { Queue, Worker } = await import('bullmq');
  const { Redis } = await import('ioredis');
  const connection = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  const QUEUE = 'signal-events';
  const queue = new Queue(QUEUE, { connection });
  enqueue = async (jobs) => {
    if (jobs.length === 0) return;
    await queue.addBulk(jobs.map((j) => ({
      name: j.topic,
      data: { orgId: j.orgId, payload: j.payload },
      opts: {
        jobId: j.jobId, delay: j.delayMs, attempts: 8, backoff: { type: 'exponential', delay: 2_000 },
        removeOnComplete: j.topic === 'campaign.rollup' ? true : { age: 24 * 3600, count: 10_000 },
        removeOnFail: { age: 7 * 24 * 3600 },
      },
    })));
  };
  const worker = new Worker(QUEUE, async (job) => {
    const next = await handle({ topic: job.name as QueuedJob['topic'], orgId: job.data.orgId, payload: job.data.payload, jobId: String(job.id) });
    if (next?.length) await enqueue(next);
  }, { connection, concurrency: 8 });
  worker.on('failed', (job, err) => console.error(`[worker] ${job?.name} ${job?.id} failed: ${errText(err)}`));
  outboxTick = () => relayOutbox(db, enqueue);
  stopQueue = async () => { await worker.close(); await queue.close(); connection.disconnect(); };
} else {
  enqueue = async (jobs) => { for (const j of jobs) await handle(j); };
  outboxTick = () => processOutboxInline(db, handle);
}

/** Runs fn every intervalMs, never overlapping itself. */
/** Drizzle wraps database errors as "Failed query: ..."; the useful reason is in .cause. */
const errText = (e: unknown): string => {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as { cause?: unknown }).cause;
  return cause instanceof Error ? `${cause.message} (in: ${e.message.split(/\r?\n/)[0]!.slice(0, 120)})` : e.message;
};

function every(name: string, intervalMs: number, fn: () => Promise<unknown>) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await fn(); } catch (e) { console.error(`[worker] ${name}:`, errText(e)); } finally { running = false; }
  };
  void tick();
  return setInterval(tick, intervalMs);
}

const forEachOrg = async (fn: (orgId: string) => Promise<unknown>) => {
  for (const orgId of await listOrgIds(db)) {
    try { await fn(orgId); } catch (e) { console.error(`[worker] org ${orgId.slice(0, 8)}:`, errText(e)); }
  }
};

const timers = [
  every('outbox', REDIS_URL ? 1_000 : 2_000, outboxTick),
  every('send', 5_000, () => forEachOrg(async (o) => {
    const s = await dispatchOrg(db, o, dispatchEnv);
    if (s.sent || s.blocked || s.failed) console.log(`[worker] sent ${s.sent}, blocked ${s.blocked}, failed ${s.failed}`);
  })),
  every('alerts', 10_000, () => forEachOrg((o) => sendNotifications(db, o, dispatchEnv))),
  every('workflows', 60_000, () => forEachOrg((o) => runAutomations(db, o, crm))),
  every('sweep', 5 * 60_000, async () => enqueue(await sweepUnclassified(db, 120_000, 500, crm))),
  every('partitions', 6 * 3600_000, () => ensurePartitions(db)),
  every('retention', 24 * 3600_000, () => scrubNetworkData(db)),
  ...(IMAP_URL ? [every('replies', 120_000, () => pollImap(db, { url: IMAP_URL }, crm))] : []),
];
console.log(`[worker] started · email: ${mailer.describe()} · queue: ${REDIS_URL ? 'redis' : 'in-process (single worker)'} · replies: ${IMAP_URL ? 'IMAP' : 'off (set IMAP_URL)'}`);

async function shutdown() {
  timers.forEach(clearInterval);
  await stopQueue();
  await close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
