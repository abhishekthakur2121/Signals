'use server';

import {
  createSavedReport, createSchedule, deleteSavedReport, deleteSchedule, getSavedReport, listSchedules, parseScheduleInput, scheduleRecipients,
  updateSavedReport, updateSchedule, withTenant,
} from '@signal/db';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { requireActor, tenantContext } from '@/lib/auth/actor';
import { resolveScope } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { str, UUID } from '@/lib/org';
import { builderQuery, parseBuilder } from '@/lib/report-params';
import { canExportReports } from '@/lib/reports';

/**
 * Saved reports and schedules. The business comes from the URL slug the form posts back ('all' =
 * group-level report) and is re-checked against the signed-in user; ids from the form are only ever
 * looked up through RLS, so a report of another business simply does not exist for this user.
 */
async function reportAction(form: FormData, back: string) {
  const actor = await requireActor();
  const biz = str(form, 'biz', 60);
  const scope = resolveScope(actor, biz);
  if ((scope.kind !== 'org' && scope.kind !== 'group') || !canExportReports(actor, scope)) {
    redirect(`/b/${encodeURIComponent(biz)}/${back}${back.includes('?') ? '&' : '?'}error=forbidden`);
  }
  const ctx = tenantContext(actor, scope.orgIds);
  return { actor, biz, scope, ctx, orgId: scope.kind === 'org' ? scope.org.id : null, ip: await clientIp() };
}

/** The report must belong to the scope of the page (a business report there, or a group report in the group view). */
const inScope = (rep: { orgId: string | null } | null, orgId: string | null) => !!rep && rep.orgId === orgId;

export async function saveReportAction(form: FormData) {
  const id = str(form, 'id', 40);
  const editing = UUID.test(id);
  const a = await reportAction(form, editing ? `reports/saved/${id}/edit` : 'reports/saved/new');
  const { config, name, description } = parseBuilder(form);
  const back = (err: string) => redirect(`/b/${a.biz}/reports/saved/${editing ? `${id}/edit` : 'new'}${builderQuery(config ?? { metrics: [], dimension: 'week', range: { preset: '30d' }, compare: true, filters: {} }, { name, desc: description, error: err })}`);
  if (!config) back('config');
  if (!name) back('name');
  const cfg = config!;
  // Group reports may narrow to one business of the group; business reports never carry a business filter.
  if (a.orgId) delete cfg.filters.orgId;
  else if (cfg.filters.orgId && !a.ctx.orgIds.includes(cfg.filters.orgId)) delete cfg.filters.orgId;

  const saved = await withTenant(db(), a.ctx, async (tx) => {
    if (editing) {
      const rep = await getSavedReport(tx, id);
      if (!inScope(rep, a.orgId)) return null;
      await updateSavedReport(tx, id, { name, description: description || null, config: cfg });
      await audit(tx, { groupId: a.actor.groupId, organizationId: a.orgId, actorUserId: a.actor.userId, action: 'report.updated', entityType: 'saved_report', entityId: id, metadata: { name, config: cfg }, ip: a.ip });
      return id;
    }
    const newId = await createSavedReport(tx, { groupId: a.actor.groupId, orgId: a.orgId, name, description: description || null, config: cfg, userId: a.actor.userId });
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.orgId, actorUserId: a.actor.userId, action: 'report.created', entityType: 'saved_report', entityId: newId, metadata: { name, config: cfg }, ip: a.ip });
    return newId;
  });
  if (!saved) redirect(`/b/${a.biz}/reports/saved?error=notfound`);
  redirect(`/b/${a.biz}/reports/saved/${saved}?done=${editing ? 'updated' : 'created'}`);
}

export async function deleteReportAction(form: FormData) {
  const id = str(form, 'id', 40);
  const a = await reportAction(form, 'reports/saved');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/reports/saved?error=notfound`);
  const ok = await withTenant(db(), a.ctx, async (tx) => {
    const rep = await getSavedReport(tx, id);
    if (!inScope(rep, a.orgId)) return false;
    await deleteSavedReport(tx, id);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.orgId, actorUserId: a.actor.userId, action: 'report.deleted', entityType: 'saved_report', entityId: id, metadata: { name: rep!.name, schedules: rep!.schedules }, ip: a.ip });
    return true;
  });
  redirect(`/b/${a.biz}/reports/saved?${ok ? 'done=deleted' : 'error=notfound'}`);
}

export async function saveScheduleAction(form: FormData) {
  const reportId = str(form, 'report', 40);
  const scheduleId = str(form, 'schedule', 40);
  const a = await reportAction(form, `reports/saved/${reportId}`);
  const page = `/b/${a.biz}/reports/saved/${reportId}`;
  if (!a.orgId || !UUID.test(reportId)) redirect(`${page}?error=schedule`);
  const input = parseScheduleInput({
    frequency: str(form, 'frequency', 10), weekday: Number(str(form, 'weekday', 2) || 1), monthDay: Number(str(form, 'month_day', 2) || 1),
    hour: Number(str(form, 'hour', 2)), timezone: str(form, 'timezone', 64), recipients: form.getAll('recipients').map(String), active: str(form, 'active', 2) !== '0',
  });
  if (!input) redirect(`${page}?error=schedule#schedules`);
  const orgId = a.orgId!;
  const result = await withTenant(db(), a.ctx, async (tx) => {
    const rep = await getSavedReport(tx, reportId);
    if (!inScope(rep, orgId)) return 'notfound';
    // Recipients must be people who can open this business.
    const allowed = new Set((await scheduleRecipients(tx, orgId, a.actor.groupId)).map((r) => r.userId));
    if (!input!.recipients.every((r) => allowed.has(r))) return 'recipients';
    const meta = { report: rep!.name, frequency: input!.frequency, weekday: input!.weekday, monthDay: input!.monthDay, hour: input!.hour, timezone: input!.timezone, recipients: input!.recipients.length, active: input!.active };
    if (UUID.test(scheduleId)) {
      const mine = (await listSchedules(tx, reportId)).some((s) => s.id === scheduleId);
      if (!mine || !(await updateSchedule(tx, scheduleId, input!))) return 'notfound';
      await audit(tx, { groupId: a.actor.groupId, organizationId: orgId, actorUserId: a.actor.userId, action: 'report.schedule_updated', entityType: 'report_schedule', entityId: scheduleId, metadata: meta, ip: a.ip });
    } else {
      const sid = await createSchedule(tx, { ...input!, orgId, reportId, userId: a.actor.userId });
      await audit(tx, { groupId: a.actor.groupId, organizationId: orgId, actorUserId: a.actor.userId, action: 'report.schedule_created', entityType: 'report_schedule', entityId: sid, metadata: meta, ip: a.ip });
    }
    return 'ok';
  });
  redirect(result === 'ok' ? `${page}?done=schedule#schedules` : `${page}?error=${result === 'recipients' ? 'recipients' : 'schedule'}#schedules`);
}

export async function deleteScheduleAction(form: FormData) {
  const reportId = str(form, 'report', 40);
  const scheduleId = str(form, 'schedule', 40);
  const a = await reportAction(form, `reports/saved/${reportId}`);
  const page = `/b/${a.biz}/reports/saved/${reportId}`;
  if (!a.orgId || !UUID.test(reportId) || !UUID.test(scheduleId)) redirect(`${page}?error=schedule`);
  await withTenant(db(), a.ctx, async (tx) => {
    const mine = (await listSchedules(tx, reportId)).some((s) => s.id === scheduleId);
    if (!mine) return;
    await deleteSchedule(tx, scheduleId);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.orgId, actorUserId: a.actor.userId, action: 'report.schedule_deleted', entityType: 'report_schedule', entityId: scheduleId, metadata: { report: reportId }, ip: a.ip });
  });
  redirect(`${page}?done=schedule_deleted#schedules`);
}
