import { runDueReportSchedules, withTenant, type Db, type ScheduleRunResult, type TenantContext } from '@signal/db';
import { CURRENT_RULESET } from '@signal/engagement';

/**
 * Scheduled report emails for one business. Due schedules become rows in the notifications outbox
 * (kind 'scheduled_report'), which the 'alerts' job sends through the normal mailer: capture mode
 * and the email allowlist apply exactly as for every other notification. A dedupe key per
 * schedule, send slot and recipient makes re-runs (or two workers) queue each email once.
 */
const system = (orgId: string): TenantContext => ({ userId: null, groupId: null, orgIds: [orgId] });

export function runReportSchedules(db: Db, orgId: string, appOrigin: string, now = new Date()): Promise<ScheduleRunResult> {
  return withTenant(db, system(orgId), (tx) => runDueReportSchedules(tx, orgId, now, { appOrigin, rs: CURRENT_RULESET.version }));
}
