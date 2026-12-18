'use server';

import { randomBytes } from 'node:crypto';
import { assignOwner, cancelEnrollmentsForContact, queueNotification, rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { LEAD_STATUSES } from '@/lib/leads';
import { opt, orgAction, str, UUID } from '@/lib/org';

const EMAIL = /^[^@\s<>"']{1,64}@[^@\s<>"']+\.[^@\s<>"']{2,}$/;

export async function setLeadStatusAction(form: FormData) {
  const leadId = str(form, 'lead');
  const a = await orgAction(form, 'work_leads', `leads/${leadId}`);
  const status = str(form, 'status');
  if (!UUID.test(leadId) || !(LEAD_STATUSES as readonly string[]).includes(status) || status === 'engaged') redirect(`/b/${a.biz}/leads/${leadId}?error=invalid`);
  await withTenant(db(), a.ctx, async (tx) => {
    const [l] = rowsOf<{ status: string; contact_id: string }>(await tx.execute(sql`
      SELECT status, contact_id FROM leads WHERE organization_id = ${a.org.id} AND id = ${leadId} FOR UPDATE`));
    if (!l || l.status === status) return;
    await tx.execute(sql`UPDATE leads SET status = ${status}, last_activity_at = now() WHERE id = ${leadId}`);
    await tx.execute(sql`
      INSERT INTO lead_activities (organization_id, lead_id, kind, detail, actor_user_id)
      VALUES (${a.org.id}, ${leadId}, 'status', ${JSON.stringify({ from: l.status, to: status })}::jsonb, ${a.actor.userId})`);
    // Once a person is handling the lead, automatic follow-ups stop so the prospect is not double-contacted.
    if (status !== 'new') await cancelEnrollmentsForContact(tx, a.org.id, l.contact_id, `lead marked ${status}`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'lead.status', entityType: 'lead', entityId: leadId, metadata: { from: l.status, to: status }, ip: a.ip });
  });
  revalidatePath(`/b/${a.biz}/leads`);
  redirect(`/b/${a.biz}/leads/${leadId}?done=status`);
}

export async function reassignLeadAction(form: FormData) {
  const leadId = str(form, 'lead');
  const a = await orgAction(form, 'work_leads', `leads/${leadId}`);
  const ownerId = str(form, 'owner');
  if (!UUID.test(leadId) || !UUID.test(ownerId)) redirect(`/b/${a.biz}/leads/${leadId}?error=invalid`);
  await withTenant(db(), a.ctx, async (tx) => {
    const [l] = rowsOf<{ owner_id: string | null; email: string; first_name: string | null; company: string | null }>(await tx.execute(sql`
      SELECT l.owner_id, c.email, c.first_name, c.company FROM leads l JOIN contacts c ON c.organization_id = l.organization_id AND c.id = l.contact_id
      WHERE l.organization_id = ${a.org.id} AND l.id = ${leadId} FOR UPDATE OF l`));
    if (!l || l.owner_id === ownerId) return;
    const o = await assignOwner(tx, a.org.id, leadId, `reassigned by ${a.actor.name}`, ownerId, a.actor.userId);
    if (o) {
      await queueNotification(tx, {
        orgId: a.org.id, leadId, kind: 'lead_assigned', to: o.email, dedupeKey: `assigned:${leadId}:${o.id}:${Date.now()}`,
        subject: `[${a.org.name}] ${a.actor.name} passed you a lead: ${l.first_name ?? l.email}${l.company ? ` at ${l.company}` : ''}`,
        body: `Hi ${o.name},\n\n${a.actor.name} has assigned ${l.first_name ?? l.email}${l.company ? ` (${l.company})` : ''} to you.\n\nOpen the lead: ${env().APP_ORIGIN.replace(/\/$/, '')}/b/${a.biz}/leads/${leadId}\n\nSignal · ${a.org.name}`,
      });
    }
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'lead.reassign', entityType: 'lead', entityId: leadId, metadata: { ownerId }, ip: a.ip });
  });
  revalidatePath(`/b/${a.biz}/leads`);
  redirect(`/b/${a.biz}/leads/${leadId}?done=owner`);
}

export async function addNoteAction(form: FormData) {
  const leadId = str(form, 'lead');
  const a = await orgAction(form, 'work_leads', `leads/${leadId}`);
  const note = str(form, 'note', 2000);
  if (!UUID.test(leadId) || !note) redirect(`/b/${a.biz}/leads/${leadId}`);
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`
      INSERT INTO lead_activities (organization_id, lead_id, kind, detail, actor_user_id)
      SELECT ${a.org.id}, id, 'note', ${JSON.stringify({ text: note })}::jsonb, ${a.actor.userId} FROM leads
      WHERE organization_id = ${a.org.id} AND id = ${leadId}`);
    await tx.execute(sql`UPDATE leads SET last_activity_at = now() WHERE organization_id = ${a.org.id} AND id = ${leadId}`);
  });
  redirect(`/b/${a.biz}/leads/${leadId}?done=note`);
}

// ───────────── setup: owners, thresholds, website forms (manage) ─────────────

export async function addOwnerAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'leads/setup');
  const name = str(form, 'name', 120), email = str(form, 'email', 320).toLowerCase();
  if (!name || !EMAIL.test(email)) redirect(`/b/${a.biz}/leads/setup?error=owner`);
  await withTenant(db(), a.ctx, async (tx) => {
    // Link to a Signal login with the same email, if there is one (lets them filter "My leads").
    const [u] = rowsOf<{ id: string }>(await tx.execute(sql`SELECT id FROM users WHERE lower(email) = ${email} AND group_id = ${a.actor.groupId}`));
    await tx.execute(sql`
      INSERT INTO lead_owners (organization_id, name, email, user_id) VALUES (${a.org.id}, ${name}, ${email}, ${u?.id ?? null})
      ON CONFLICT (organization_id, lower(email)) DO UPDATE SET name = EXCLUDED.name, active = true`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'lead_owner.add', metadata: { name }, ip: a.ip });
  });
  redirect(`/b/${a.biz}/leads/setup?done=owner`);
}

export async function toggleOwnerAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'leads/setup');
  const id = str(form, 'owner');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/leads/setup`);
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`UPDATE lead_owners SET active = NOT active WHERE organization_id = ${a.org.id} AND id = ${id}`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'lead_owner.toggle', entityId: id, ip: a.ip });
  });
  redirect(`/b/${a.biz}/leads/setup`);
}

export async function saveThresholdsAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'leads/setup');
  const lead = Math.round(Number(form.get('lead_threshold'))), hot = Math.round(Number(form.get('hot_threshold')));
  if (!(lead >= 1 && lead <= 500 && hot >= 1 && hot <= 1000 && hot >= lead)) redirect(`/b/${a.biz}/leads/setup?error=threshold`);
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`UPDATE organizations SET lead_threshold = ${lead}, hot_threshold = ${hot} WHERE id = ${a.org.id}`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'lead.thresholds', metadata: { lead, hot }, ip: a.ip });
  });
  redirect(`/b/${a.biz}/leads/setup?done=threshold`);
}

export async function createFormAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'leads/setup');
  const name = str(form, 'name', 120) || 'Website contact form';
  const type = str(form, 'recipient_type');
  const success = opt(form, 'success_url', 500);
  if (!['corporate', 'individual', 'unknown'].includes(type) || (success && !/^https?:\/\/[^\s]+$/i.test(success))) redirect(`/b/${a.biz}/leads/setup?error=form`);
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`
      INSERT INTO inbound_forms (organization_id, name, public_key, recipient_type, success_url, send_ack)
      VALUES (${a.org.id}, ${name}, ${randomBytes(18).toString('base64url')}, ${type}, ${success}, ${form.get('send_ack') === 'on'})`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'inbound_form.create', metadata: { name }, ip: a.ip });
  });
  redirect(`/b/${a.biz}/leads/setup?done=form`);
}

export async function toggleFormAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'leads/setup');
  const id = str(form, 'form');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/leads/setup`);
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`UPDATE inbound_forms SET active = NOT active WHERE organization_id = ${a.org.id} AND id = ${id}`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'inbound_form.toggle', entityId: id, ip: a.ip });
  });
  redirect(`/b/${a.biz}/leads/setup`);
}
