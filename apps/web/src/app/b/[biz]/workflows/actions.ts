'use server';

import { rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { db } from '@/lib/db';
import { orgAction, str, UUID } from '@/lib/org';

export async function toggleWorkflowAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'workflows?tab=prebuilt');
  const id = str(form, 'workflow');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/workflows`);
  await withTenant(db(), a.ctx, async (tx) => {
    // Locked compliance workflows cannot be switched off (the CHECK constraint enforces it too).
    const [w] = rowsOf<{ key: string; is_active: boolean }>(await tx.execute(sql`
      UPDATE workflows SET is_active = NOT is_active
      WHERE organization_id = ${a.org.id} AND id = ${id} AND NOT locked RETURNING key, is_active`));
    if (w) {
      if (!w.is_active) {
        // Switching a follow-up off also drops anything waiting on it.
        await tx.execute(sql`
          UPDATE workflow_enrollments SET status = 'cancelled', outcome = 'workflow switched off', finished_at = now()
          WHERE organization_id = ${a.org.id} AND workflow_id = ${id} AND status = 'waiting'`);
      }
      await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'workflow.toggle', entityType: 'workflow', entityId: id, metadata: { key: w.key, active: w.is_active }, ip: a.ip });
    }
  });
  redirect(`/b/${a.biz}/workflows?tab=prebuilt&done=toggle`);
}

export async function saveWorkflowAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'workflows?tab=prebuilt');
  const id = str(form, 'workflow');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/workflows`);
  const hoursRaw = form.get('hours');
  const hours = hoursRaw === null ? null : Math.round(Number(hoursRaw));
  const body = form.get('body') === null ? null : str(form, 'body', 5000);
  if ((hours !== null && !(hours >= 1 && hours <= 24 * 60)) || (body !== null && body.length < 10)) redirect(`/b/${a.biz}/workflows?tab=prebuilt&error=invalid`);
  await withTenant(db(), a.ctx, async (tx) => {
    const [w] = rowsOf<{ key: string; config: Record<string, unknown> }>(await tx.execute(sql`
      SELECT key, config FROM workflows WHERE organization_id = ${a.org.id} AND id = ${id} FOR UPDATE`));
    if (!w) return;
    const cfg = { ...w.config };
    const hoursKey = w.key === 'lead_reminder' ? 'after_hours' : 'delay_hours';
    if (hours !== null && hoursKey in cfg) cfg[hoursKey] = hours;
    if (body !== null && 'body' in cfg) cfg.body = body;
    await tx.execute(sql`UPDATE workflows SET config = ${JSON.stringify(cfg)}::jsonb WHERE id = ${id}`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'workflow.settings', entityType: 'workflow', entityId: id, metadata: { key: w.key, hours }, ip: a.ip });
  });
  redirect(`/b/${a.biz}/workflows?tab=prebuilt&done=saved`);
}
