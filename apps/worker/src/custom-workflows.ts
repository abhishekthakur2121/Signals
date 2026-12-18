import {
  consumeWorkflowEvents, rowsOf, runWorkflowSteps, scanAudienceTriggers, sweepGoals, withTenant,
  type Db, type EngineEnv, type RunStats, type TenantContext,
} from '@signal/db';
import { sql } from 'drizzle-orm';
import { CURRENT_RULESET } from '@signal/engagement';

/**
 * Custom workflows for one business, in small separate transactions so no lock is held long:
 *   1. consume CRM events (genuine clicks, replies, new leads, tags, forms) -> event-triggered enrollments
 *   2. scan audience triggers -> enroll new matches
 *   3. take people who met their goal out
 *   4. run due steps (batches of `batch` enrollments, FOR UPDATE SKIP LOCKED, so several workers can share)
 * Emails are only queued here; the send job delivers them through the pre-send eligibility check.
 */
const system = (orgId: string): TenantContext => ({ userId: null, groupId: null, orgIds: [orgId] });

export interface CustomWorkflowTick { events: number; enrolled: number; goalMet: number; steps: RunStats }

export async function runCustomWorkflows(db: Db, orgId: string, env: EngineEnv, opts: { batch?: number; rounds?: number } = {}): Promise<CustomWorkflowTick> {
  const e: EngineEnv = { rulesetVersion: CURRENT_RULESET.version, ...env };
  const empty: RunStats = { processed: 0, steps: 0, emails: 0, completed: 0, exited: 0, goalMet: 0, failed: 0 };
  // An archived business is frozen: nobody moves through its workflows until it is unarchived.
  const [o] = await withTenant(db, system(orgId), async (tx) => rowsOf<{ archived: boolean }>(await tx.execute(sql`SELECT archived_at IS NOT NULL AS archived FROM organizations WHERE id = ${orgId}`)));
  if (o?.archived) return { events: 0, enrolled: 0, goalMet: 0, steps: empty };
  const ev = await withTenant(db, system(orgId), (tx) => consumeWorkflowEvents(tx, orgId, e));
  const aud = await withTenant(db, system(orgId), (tx) => scanAudienceTriggers(tx, orgId, e));
  const goalMet = await withTenant(db, system(orgId), (tx) => sweepGoals(tx, orgId));
  const steps: RunStats = { processed: 0, steps: 0, emails: 0, completed: 0, exited: 0, goalMet: 0, failed: 0 };
  for (let i = 0; i < (opts.rounds ?? 5); i++) {
    const r = await withTenant(db, system(orgId), (tx) => runWorkflowSteps(tx, orgId, e, opts.batch ?? 50));
    for (const k of Object.keys(steps) as (keyof RunStats)[]) steps[k] += r[k];
    if (r.processed < (opts.batch ?? 50)) break;
  }
  return { events: ev.events, enrolled: ev.enrolled + aud.enrolled, goalMet: goalMet + steps.goalMet, steps };
}
