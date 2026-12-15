'use server';

import { retryMessages, retryOutbox, withTenant } from '@signal/db';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { db } from '@/lib/db';
import { log } from '@/lib/log';
import { orgAction, str, UUID } from '@/lib/org';

/**
 * Retry puts failed sends back in the queue; it never sends anything itself. The worker runs the
 * full pre-send check again (opt-outs, suppressions, lawful basis, daily limits) and claims each
 * message atomically, so a retry cannot bypass a suppression or double-send.
 */

export async function retryMessageAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'failed');
  const id = str(form, 'message');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/failed`);
  const r = await withTenant(db(), a.ctx, async (tx) => {
    const res = await retryMessages(tx, a.org.id, [id]);
    if (res.requeued.length) {
      await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'message.retry', entityType: 'message', entityId: id, ip: a.ip });
    }
    return res;
  });
  log.info('failed send retried', { org: a.org.id, requeued: r.requeued.length, skipped: r.skipped });
  redirect(`/b/${a.biz}/failed?done=${r.requeued.length ? 'retried' : 'skipped'}`);
}

export async function retryAllMessagesAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'failed');
  const r = await withTenant(db(), a.ctx, async (tx) => {
    const res = await retryMessages(tx, a.org.id, 'all');
    if (res.requeued.length) {
      await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'message.retry_all', entityType: 'message', metadata: { count: res.requeued.length, ids: res.requeued.slice(0, 500) }, ip: a.ip });
    }
    return res;
  });
  log.info('failed sends retried', { org: a.org.id, requeued: r.requeued.length });
  redirect(`/b/${a.biz}/failed?done=retried_all&n=${r.requeued.length}`);
}

export async function retryOutboxAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'failed');
  const id = str(form, 'job');
  const all = id === 'all';
  if (!all && !/^\d{1,18}$/.test(id)) redirect(`/b/${a.biz}/failed`);
  const r = await withTenant(db(), a.ctx, async (tx) => {
    const res = await retryOutbox(tx, a.org.id, all ? 'all' : [id]);
    if (res.requeued.length) {
      await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: all ? 'outbox.retry_all' : 'outbox.retry', entityType: 'outbox', ...(all ? {} : { entityId: id }), metadata: { count: res.requeued.length }, ip: a.ip });
    }
    return res;
  });
  redirect(`/b/${a.biz}/failed?done=${r.requeued.length ? 'jobs' : 'skipped'}`);
}
