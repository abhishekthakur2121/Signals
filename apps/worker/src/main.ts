import { createDb, createLogger, webhookAllowPrivate, type CrmEnv } from '@signal/db';
import { dnsEnvFrom, refreshDns, runSafety } from './deliverability';
import { dispatchOrg, runAutomations, sendNotifications, type DispatchEnv } from './dispatch';
import { runCustomWorkflows } from './custom-workflows';
import { pollImap } from './imap';
import {
  ensurePartitions, listOrgIds, processOutboxInline, relayOutbox, runClassify, runRollup, runUnsubscribed,
  scrubNetworkData, sweepUnclassified, type Enqueue, type Handler, type QueuedJob,
} from './jobs';
import { startHealthServer, type WorkerHealthState } from './health';
import { createMailer } from './mailer';
import { runReportSchedules } from './reports';
import { envInt } from './schedule';
import { deliverWebhooks } from './webhooks';

/**
 * Worker process: sending, owner alerts, workflows, reply reading, classification, rollups and
 * maintenance.
 *
 *   REDIS_URL set     jobs go through BullMQ (production, several workers).
 *   REDIS_URL unset   jobs run in-process straight from the outbox table (testing, one worker).
 *
 * SIGTERM / SIGINT: stop taking new work, let in-flight ticks and queue jobs finish (at most
 * SHUTDOWN_TIMEOUT_MS, default 25 s), close the queue and the database pool, exit 0.
 */
const env = process.env;
const log = createLogger({ name: 'worker' });
const { DATABASE_URL, REDIS_URL, TRACKING_SECRET, TRACK_ORIGIN, APP_ORIGIN, IMAP_URL } = env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!TRACKING_SECRET) throw new Error('TRACKING_SECRET is required');
if (!TRACK_ORIGIN) throw new Error('TRACK_ORIGIN is required (public URL of the tracking service)');

// Mailboxes sending in parallel per business; each mailbox is still serial and spaced.
const sendConcurrency = envInt(env.SEND_CONCURRENCY, 4, 1, 64);
// Every parallel send holds a connection briefly; keep a couple spare for the other timers.
const { db, close } = createDb(DATABASE_URL, { max: envInt(env.DB_POOL_MAX, Math.max(5, sendConcurrency + 2), 1, 200) });
const health: WorkerHealthState = { startedAt: new Date(), lastDispatchAt: null, stopping: false };
let stopping = false;
const crm: CrmEnv = { appOrigin: APP_ORIGIN ?? 'http://localhost:3000' };
const mailer = createMailer(db, env);
const dispatchEnv: DispatchEnv = {
  mailer, trackOrigin: TRACK_ORIGIN, secret: TRACKING_SECRET, crm,
  minGapMs: Math.max(0, Number(env.SEND_MIN_GAP_SECONDS ?? 20)) * 1000,
  batch: envInt(env.SEND_BATCH, 50, 1, 2000),
  concurrency: sendConcurrency,
  ...(env.NOTIFY_FROM ? { notifyFrom: env.NOTIFY_FROM } : {}),
  claimTimeoutMs: Math.max(1, Number(env.SEND_CLAIM_TIMEOUT_MINUTES ?? 15)) * 60_000,
  shouldStop: () => stopping,
};

const dnsEnv = dnsEnvFrom(env);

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
  worker.on('failed', (job, err) => log.error('queue job failed', { topic: job?.name, jobId: job?.id, attempts: job?.attemptsMade, err: errText(err) }));
  outboxTick = () => relayOutbox(db, enqueue);
  // worker.close() stops taking jobs and waits for the active ones to finish.
  stopQueue = async () => { await worker.close(); await queue.close(); await connection.quit().catch(() => connection.disconnect()); };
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

/** Ticks in progress, so shutdown can wait for them. */
const inFlight = new Set<Promise<void>>();

// First runs are staggered so the startup jobs do not all hit the same rows at once (deadlocks).
let startOffsetMs = 0;
const START_STAGGER_MS = 1_500;

function every(name: string, intervalMs: number, fn: () => Promise<unknown>) {
  let running = false;
  const tick = () => {
    if (running || stopping) return;
    running = true;
    const p = (async () => {
      try { await fn(); } catch (e) { log.error('tick failed', { task: name, err: errText(e) }); } finally { running = false; }
    })();
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  };
  const first = setTimeout(tick, startOffsetMs);
  first.unref();
  startOffsetMs += START_STAGGER_MS;
  return setInterval(tick, intervalMs);
}

const forEachOrg = async (fn: (orgId: string) => Promise<unknown>) => {
  for (const orgId of await listOrgIds(db)) {
    if (stopping) return;
    try { await fn(orgId); } catch (e) { log.error('org task failed', { org: orgId.slice(0, 8), err: errText(e) }); }
  }
};

const timers = [
  every('outbox', REDIS_URL ? 1_000 : 2_000, outboxTick),
  every('send', 5_000, async () => {
    await forEachOrg(async (o) => {
      const s = await dispatchOrg(db, o, dispatchEnv);
      if (s.sent || s.blocked || s.failed) log.info('dispatch', { org: o.slice(0, 8), ...s });
    });
    if (!stopping) health.lastDispatchAt = new Date();
  }),
  every('alerts', 10_000, () => forEachOrg((o) => sendNotifications(db, o, dispatchEnv))),
  every('webhooks', 5_000, () => forEachOrg((o) => deliverWebhooks(db, o, { allowPrivate: webhookAllowPrivate(env) }))),
  every('workflows', 60_000, () => forEachOrg((o) => runAutomations(db, o, crm))),
  // Custom (multi-step) workflows: events, audience triggers, goals and due steps.
  every('custom-workflows', envInt(env.CUSTOM_WORKFLOW_INTERVAL_SECONDS, 15, 5, 3600) * 1000, () => forEachOrg(async (o) => {
    const r = await runCustomWorkflows(db, o, { appOrigin: crm.appOrigin, trackOrigin: TRACK_ORIGIN });
    if (r.enrolled || r.steps.steps || r.goalMet || r.steps.failed) {
      log.info('custom workflows', { org: o.slice(0, 8), events: r.events, enrolled: r.enrolled, steps: r.steps.steps, emails: r.steps.emails, goalMet: r.goalMet, failed: r.steps.failed });
    }
  })),
  every('sweep', 5 * 60_000, async () => enqueue(await sweepUnclassified(db, 120_000, 500, crm))),
  every('partitions', 6 * 3600_000, () => ensurePartitions(db)),
  // Deliverability: auto-pause on bounce/complaint/unsubscribe limits, A/B winners, DNS health.
  every('safety', 60_000, () => forEachOrg(async (o) => {
    const r = await runSafety(db, o, crm.appOrigin);
    if (r.campaignsPaused || r.mailboxesPaused) log.warn('auto-paused sending', { campaigns: r.campaignsPaused, mailboxes: r.mailboxesPaused });
  })),
  every('dns', 3600_000, () => forEachOrg((o) => refreshDns(db, o, dnsEnv))),
  every('reports', 5 * 60_000, () => forEachOrg((o) => runReportSchedules(db, o, crm.appOrigin))),
  every('retention', 24 * 3600_000, () => scrubNetworkData(db)),
  ...(IMAP_URL ? [every('replies', 120_000, () => pollImap(db, { url: IMAP_URL }, crm, (m) => log.info(m)))] : []),
];
const healthServer = startHealthServer(
  { db, redisUrl: REDIS_URL, state: health },
  Number(env.WORKER_HEALTH_PORT ?? 8082),
  env.WORKER_HEALTH_HOST || '127.0.0.1',
  log,
);
log.info('worker started', { email: mailer.describe(), queue: REDIS_URL ? 'redis' : 'in-process (single worker)', replies: IMAP_URL ? 'imap' : 'off' });

const SHUTDOWN_TIMEOUT_MS = Math.max(1_000, Number(env.SHUTDOWN_TIMEOUT_MS ?? 25_000));
const deadline = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), ms).unref())]);

async function shutdown(signal: string) {
  if (stopping) {
    log.warn('second signal: exiting now', { signal });
    process.exit(1);
  }
  stopping = true;
  health.stopping = true;
  const started = Date.now();
  log.info('shutting down: no new work, finishing in-flight jobs', { signal, inFlight: inFlight.size, timeoutMs: SHUTDOWN_TIMEOUT_MS });
  timers.forEach(clearInterval);
  const left = () => Math.max(0, SHUTDOWN_TIMEOUT_MS - (Date.now() - started));
  const drained = await deadline(Promise.all([Promise.allSettled([...inFlight]), stopQueue()]), left());
  if (!drained) log.warn('shutdown timeout: some work was still running', { inFlight: inFlight.size });
  if (healthServer) {
    const closed = new Promise<void>((r) => healthServer.close(() => r()));
    healthServer.closeAllConnections();
    await closed;
  }
  await deadline(close(), 5_000);
  log.info('stopped', { ms: Date.now() - started });
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
