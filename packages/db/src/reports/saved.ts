import { sql } from 'drizzle-orm';
import { rowsOf, type Tx } from '../tenant';
import { parseReportConfig, type ReportConfig } from './config';
import { nextRunAt, validTimezone, type Frequency, type ScheduleTiming } from './schedule';

/**
 * Saved reports and their schedules. Every function runs inside withTenant(); RLS decides which
 * rows exist for the caller (business reports in scope; group reports for group admins/analysts).
 * Role checks (who may create, edit or delete) are the caller's job.
 */

export interface SavedReport {
  id: string; orgId: string | null; groupId: string; name: string; description: string | null;
  config: ReportConfig; createdBy: string | null; createdByName: string | null; createdAt: string; updatedAt: string; schedules: number;
}

type Row = Omit<SavedReport, 'config'> & { config: unknown };
const toReport = (r: Row): SavedReport | null => {
  const config = parseReportConfig(typeof r.config === 'string' ? JSON.parse(r.config) : r.config);
  return config ? { ...r, schedules: Number(r.schedules ?? 0), config } : null;
};
const SELECT = sql`
  SELECT r.id, r.organization_id AS "orgId", r.group_id AS "groupId", r.name, r.description, r.config,
    r.created_by AS "createdBy", u.name AS "createdByName", r.created_at::text AS "createdAt", r.updated_at::text AS "updatedAt",
    (SELECT count(*)::int FROM report_schedules s WHERE s.organization_id = r.organization_id AND s.report_id = r.id) AS schedules
  FROM saved_reports r LEFT JOIN users u ON u.id = r.created_by`;

/** Saved reports of one business, or the group-level ones (orgId null). */
export async function listSavedReports(tx: Tx, orgId: string | null): Promise<SavedReport[]> {
  const rows = rowsOf<Row>(await tx.execute(sql`${SELECT}
    WHERE ${orgId ? sql`r.organization_id = ${orgId}` : sql`r.organization_id IS NULL`} ORDER BY lower(r.name), r.id LIMIT 500`));
  return rows.map(toReport).filter((r): r is SavedReport => !!r);
}

export async function getSavedReport(tx: Tx, id: string): Promise<SavedReport | null> {
  const [r] = rowsOf<Row>(await tx.execute(sql`${SELECT} WHERE r.id = ${id}`));
  return r ? toReport(r) : null;
}

export async function createSavedReport(tx: Tx, a: {
  groupId: string; orgId: string | null; name: string; description: string | null; config: ReportConfig; userId: string | null;
}): Promise<string> {
  const [r] = rowsOf<{ id: string }>(await tx.execute(sql`
    INSERT INTO saved_reports (group_id, organization_id, name, description, config, created_by)
    VALUES (${a.groupId}, ${a.orgId}, ${a.name}, ${a.description}, ${JSON.stringify(a.config)}::jsonb, ${a.userId})
    RETURNING id`));
  return r!.id;
}

export async function updateSavedReport(tx: Tx, id: string, a: { name: string; description: string | null; config: ReportConfig }): Promise<boolean> {
  const r = rowsOf(await tx.execute(sql`
    UPDATE saved_reports SET name = ${a.name}, description = ${a.description}, config = ${JSON.stringify(a.config)}::jsonb
    WHERE id = ${id} RETURNING id`));
  return r.length > 0;
}

/** Deletes the report (its schedules cascade). */
export async function deleteSavedReport(tx: Tx, id: string): Promise<boolean> {
  return rowsOf(await tx.execute(sql`DELETE FROM saved_reports WHERE id = ${id} RETURNING id`)).length > 0;
}

// ───────────────────────── schedules ─────────────────────────

export interface ReportSchedule extends ScheduleTiming {
  id: string; orgId: string; reportId: string; recipients: string[]; active: boolean;
  nextRunAt: string; lastRunAt: string | null; lastPeriod: string | null; lastError: string | null;
}

export async function listSchedules(tx: Tx, reportId: string): Promise<ReportSchedule[]> {
  const rows = rowsOf<Omit<ReportSchedule, 'recipients'> & { recipients: string[] | string }>(await tx.execute(sql`
    SELECT id, organization_id AS "orgId", report_id AS "reportId", frequency, weekday, month_day AS "monthDay", hour, timezone,
      recipients, active, next_run_at::text AS "nextRunAt", last_run_at::text AS "lastRunAt", last_period AS "lastPeriod", last_error AS "lastError"
    FROM report_schedules WHERE report_id = ${reportId} ORDER BY created_at`));
  return rows.map((s) => ({
    ...s, weekday: Number(s.weekday), monthDay: Number(s.monthDay), hour: Number(s.hour),
    recipients: Array.isArray(s.recipients) ? s.recipients : s.recipients.replace(/^\{|\}$/g, '').split(',').filter(Boolean),
  }));
}

export interface ScheduleInput { frequency: Frequency; weekday: number; monthDay: number; hour: number; timezone: string; recipients: string[]; active: boolean }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates schedule input from a form; null when invalid. */
export function parseScheduleInput(i: Partial<Record<keyof ScheduleInput, unknown>>): ScheduleInput | null {
  const frequency = i.frequency === 'monthly' ? 'monthly' : i.frequency === 'weekly' ? 'weekly' : null;
  const weekday = Number(i.weekday ?? 1), monthDay = Number(i.monthDay ?? 1), hour = Number(i.hour ?? 8);
  const timezone = String(i.timezone ?? 'Europe/London').trim();
  const recipients = [...new Set((Array.isArray(i.recipients) ? i.recipients : []).map(String).filter((r) => UUID.test(r)).map((r) => r.toLowerCase()))];
  if (!frequency || !Number.isInteger(weekday) || weekday < 1 || weekday > 7 || !Number.isInteger(monthDay) || monthDay < 1 || monthDay > 28
    || !Number.isInteger(hour) || hour < 0 || hour > 23 || !validTimezone(timezone) || recipients.length < 1 || recipients.length > 50) return null;
  return { frequency, weekday, monthDay, hour, timezone, recipients, active: i.active !== false };
}

export async function createSchedule(tx: Tx, a: ScheduleInput & { orgId: string; reportId: string; userId: string | null }, now = new Date()): Promise<string> {
  const next = nextRunAt(a, now);
  const [r] = rowsOf<{ id: string }>(await tx.execute(sql`
    INSERT INTO report_schedules (organization_id, report_id, frequency, weekday, month_day, hour, timezone, recipients, active, next_run_at, created_by)
    VALUES (${a.orgId}, ${a.reportId}, ${a.frequency}, ${a.weekday}, ${a.monthDay}, ${a.hour}, ${a.timezone},
      ${`{${a.recipients.join(',')}}`}::uuid[], ${a.active}, ${next.toISOString()}::timestamptz, ${a.userId})
    RETURNING id`));
  return r!.id;
}

export async function updateSchedule(tx: Tx, id: string, a: ScheduleInput, now = new Date()): Promise<boolean> {
  const next = nextRunAt(a, now);
  return rowsOf(await tx.execute(sql`
    UPDATE report_schedules SET frequency = ${a.frequency}, weekday = ${a.weekday}, month_day = ${a.monthDay}, hour = ${a.hour},
      timezone = ${a.timezone}, recipients = ${`{${a.recipients.join(',')}}`}::uuid[], active = ${a.active},
      next_run_at = ${next.toISOString()}::timestamptz, last_error = NULL
    WHERE id = ${id} RETURNING id`)).length > 0;
}

export async function deleteSchedule(tx: Tx, id: string): Promise<boolean> {
  return rowsOf(await tx.execute(sql`DELETE FROM report_schedules WHERE id = ${id} RETURNING id`)).length > 0;
}

export interface ReportRecipient { userId: string; name: string; email: string; role: string }

/** People a business's scheduled report may go to: active members of it, and group admins/analysts. */
export async function scheduleRecipients(tx: Tx, orgId: string, groupId: string): Promise<ReportRecipient[]> {
  return rowsOf<ReportRecipient>(await tx.execute(sql`
    SELECT u.id AS "userId", u.name, u.email,
           COALESCE(m.role, CASE u.group_role WHEN 'group_admin' THEN 'Group admin' ELSE 'Group analyst' END) AS role
      FROM users u
      LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = ${orgId} AND m.deactivated_at IS NULL
     WHERE u.group_id = ${groupId} AND u.disabled_at IS NULL AND (u.group_role IS NOT NULL OR m.user_id IS NOT NULL)
     ORDER BY u.name`));
}
