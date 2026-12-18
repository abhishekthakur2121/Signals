'use server';

import { rowsOf, startCampaign, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { orgAction, opt, str, UUID } from '@/lib/org';

/** Create a campaign and queue it for every eligible contact in one transaction. */
export async function createCampaignAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'campaigns/new');
  const name = str(form, 'name', 200);
  const template = str(form, 'template');
  const mailbox = str(form, 'mailbox');
  const tag = opt(form, 'tag', 100);
  const back = `/b/${a.biz}/campaigns/new?tag=${encodeURIComponent(tag ?? '')}`;
  if (!name || !UUID.test(template) || !UUID.test(mailbox)) redirect(`${back}&error=missing`);
  if (form.get('confirm') !== 'yes') redirect(`${back}&error=confirm`);
  const trackOrigin = env().TRACK_ORIGIN;
  if (!trackOrigin) redirect(`${back}&error=track`);

  const out = await withTenant(db(), a.ctx, async (tx) => {
    const [mb] = rowsOf<{ domain_id: string }>(await tx.execute(sql`
      SELECT domain_id FROM mailboxes WHERE organization_id = ${a.org.id} AND id = ${mailbox}`));
    if (!mb) return { error: 'Choose a sending mailbox' };
    const [cp] = rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO campaigns (organization_id, name, status, domain_id, mailbox_id, template_id, created_by)
      SELECT ${a.org.id}, ${name}, 'draft', ${mb.domain_id}, ${mailbox}, t.id, ${a.actor.userId}
      FROM templates t WHERE t.organization_id = ${a.org.id} AND t.id = ${template}
      RETURNING id`));
    if (!cp) return { error: 'Choose a template' };
    const r = await startCampaign(tx, { orgId: a.org.id, campaignId: cp.id, tag, trackOrigin });
    if ('error' in r) throw new StartError(r.error);
    if (r.queued === 0) throw new StartError('Nobody in this audience can be emailed yet. Check the reasons shown under the audience.');
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'campaign.start', entityType: 'campaign', entityId: cp.id, metadata: { tag, queued: r.queued, links: r.links }, ip: a.ip });
    return { id: cp.id };
  }).catch((e: unknown) => {
    if (e instanceof StartError) return { error: e.message };
    throw e;
  });
  if ('error' in out) redirect(`${back}&error=${encodeURIComponent(String(out.error))}`);
  redirect(`/b/${a.biz}/campaigns/${out.id}?done=started`);
}

class StartError extends Error {}

const MOVES: Record<string, { from: string[]; to: string }> = {
  pause: { from: ['sending'], to: 'paused' },
  resume: { from: ['paused'], to: 'sending' },
  cancel: { from: ['sending', 'paused', 'draft', 'scheduled'], to: 'cancelled' },
};

export async function campaignControlAction(form: FormData) {
  const id = str(form, 'campaign');
  const move = MOVES[str(form, 'move')];
  const a = await orgAction(form, 'manage', `campaigns/${UUID.test(id) ? id : ''}`);
  if (!UUID.test(id) || !move) redirect(`/b/${a.biz}/campaigns`);
  await withTenant(db(), a.ctx, async (tx) => {
    const [c] = rowsOf<{ id: string }>(await tx.execute(sql`
      UPDATE campaigns SET status = ${move.to}
      WHERE organization_id = ${a.org.id} AND id = ${id} AND status = ANY (${`{${move.from.join(',')}}`}::text[]) RETURNING id`));
    if (!c) return;
    if (move.to === 'cancelled') {
      // Nothing more goes out: unsent emails are blocked and waiting follow-ups are dropped.
      await tx.execute(sql`
        UPDATE messages SET status = 'blocked', blocked_reason = 'campaign_cancelled'
        WHERE organization_id = ${a.org.id} AND campaign_id = ${id} AND status = 'queued'`);
      await tx.execute(sql`
        UPDATE workflow_enrollments e SET status = 'cancelled', outcome = 'campaign cancelled', finished_at = now()
        FROM messages m WHERE m.organization_id = e.organization_id AND m.id = e.message_id
          AND e.organization_id = ${a.org.id} AND m.campaign_id = ${id} AND e.status = 'waiting'`);
    }
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: `campaign.${move.to}`, entityType: 'campaign', entityId: id, ip: a.ip });
  });
  redirect(`/b/${a.biz}/campaigns/${id}?done=${move.to}`);
}
