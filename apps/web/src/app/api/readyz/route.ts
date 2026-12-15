import { checkDb, pingRedis, readiness, type CheckState } from '@signal/db';
import { headers } from 'next/headers';
import { db } from '@/lib/db';
import { log } from '@/lib/log';

/**
 * Readiness: the database answers `select 1`, and Redis answers PING when REDIS_URL is set.
 * Public (see middleware.ts), so it reports only ok / fail per check: no hosts, errors or versions.
 */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  let dbState: CheckState = 'fail';
  try { dbState = await checkDb(db()); } catch { dbState = 'fail'; } // db() throws if the environment is invalid
  const body = readiness({ db: dbState, redis: await pingRedis(process.env.REDIS_URL) });
  if (body.status !== 'ok') log.warn('not ready', { requestId: (await headers()).get('x-request-id'), checks: body.checks });
  return Response.json(body, { status: body.status === 'ok' ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
}
