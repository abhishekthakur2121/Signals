import { createServer, type Server } from 'node:http';
import { checkDb, pingRedis, readiness, type Db, type Logger } from '@signal/db';

/**
 * Tiny health endpoint for the worker (it has no other HTTP surface).
 *
 *   GET /healthz  200 while the process is up (liveness).
 *   GET /readyz   200 when the database answers, Redis answers (if REDIS_URL is set), the send loop
 *                 has completed a tick recently and the worker is not shutting down; 503 otherwise.
 *                 Also reports when the last successful dispatch tick finished.
 *
 * Bound to WORKER_HEALTH_HOST (default 127.0.0.1) : WORKER_HEALTH_PORT (default 8082; 0 disables).
 * Responses carry no hostnames, errors or configuration.
 */

export interface WorkerHealthState {
  startedAt: Date;
  lastDispatchAt: Date | null;
  stopping: boolean;
}

export interface HealthDeps {
  db: Db;
  redisUrl?: string | undefined;
  state: WorkerHealthState;
  /** A dispatch tick older than this makes the worker not ready (default 2 minutes). */
  staleAfterMs?: number;
  now?: () => Date;
}

export async function workerReadiness(d: HealthDeps) {
  const now = d.now?.() ?? new Date();
  const stale = d.staleAfterMs ?? 120_000;
  const ref = d.state.lastDispatchAt ?? d.state.startedAt;
  const dispatchFresh = now.getTime() - ref.getTime() <= stale;
  const [db, redis] = await Promise.all([checkDb(d.db), pingRedis(d.redisUrl)]);
  const body = readiness(
    { db, redis, dispatch: dispatchFresh ? 'ok' : 'fail', accepting: d.state.stopping ? 'fail' : 'ok' },
    { lastDispatchAt: d.state.lastDispatchAt?.toISOString() ?? null },
  );
  return body;
}

export function startHealthServer(d: HealthDeps, port: number, host: string, log: Logger): Server | null {
  if (!port) return null;
  const server = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { status: 'fail' });
      if (path === '/healthz') return json(200, { status: 'ok' });
      if (path === '/readyz') {
        const body = await workerReadiness(d);
        return json(body.status === 'ok' ? 200 : 503, body);
      }
      return json(404, { status: 'fail' });
    } catch (e) {
      log.error('health check failed', { err: e });
      if (!res.headersSent) json(503, { status: 'fail' });
    }
  });
  server.on('error', (e) => log.error('health server error', { err: e }));
  server.listen(port, host, () => log.info('health server listening', { host, port }));
  return server;
}
