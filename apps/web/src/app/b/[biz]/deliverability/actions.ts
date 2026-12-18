'use server';

import { checkDomainDns, domainsToCheck, isValidTimezone, rowsOf, saveDnsReport, systemResolver, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { db } from '@/lib/db';
import { opt, orgAction, str, UUID } from '@/lib/org';

const back = (biz: string, q = '') => `/b/${biz}/deliverability${q ? `?${q}` : ''}`;
const SELECTOR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** "Check now": DNS lookups run outside any database transaction, each with a timeout. */
export async function checkDnsAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'deliverability');
  const domainId = str(form, 'domain');
  if (domainId && !UUID.test(domainId)) redirect(back(a.biz));
  const targets = await withTenant(db(), a.ctx, (tx) => domainsToCheck(tx, a.org.id, domainId ? { domainId } : {}));
  const timeoutMs = Math.min(Math.max(Number(process.env.DNS_TIMEOUT_MS ?? 4000) || 4000, 500), 30_000);
  const servers = (process.env.DNS_SERVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const resolver = systemResolver({ timeoutMs, servers });
  for (const d of targets) {
    const report = await checkDomainDns(d, resolver, timeoutMs + 1000);
    await withTenant(db(), a.ctx, async (tx) => {
      await saveDnsReport(tx, a.org.id, d.id, report);
      await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'domain.dns_check', entityType: 'sending_domain', entityId: d.id,
        metadata: { spf: report.spf.status, dkim: report.dkim.status, dmarc: report.dmarc.status, mx: report.mx.status }, ip: a.ip });
    });
  }
  revalidatePath(back(a.biz));
  redirect(back(a.biz, `done=checked&n=${targets.length}`));
}

export async function saveDomainDnsAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'deliverability');
  const id = str(form, 'domain');
  const selector = opt(form, 'dkim_selector', 63);
  const include = opt(form, 'spf_include', 253)?.toLowerCase().replace(/^include:/, '') ?? null;
  if (!UUID.test(id)) redirect(back(a.biz));
  if ((selector && !SELECTOR.test(selector)) || (include && !HOST.test(include))) redirect(back(a.biz, 'error=dns'));
  await withTenant(db(), a.ctx, async (tx) => {
    const [r] = rowsOf(await tx.execute(sql`
      UPDATE sending_domains SET dkim_selector = ${selector}, spf_include = ${include} WHERE organization_id = ${a.org.id} AND id = ${id} RETURNING id`));
    if (r) await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'domain.dns_settings', entityType: 'sending_domain', entityId: id, metadata: { dkimSelector: selector, spfInclude: include }, ip: a.ip });
  });
  revalidatePath(back(a.biz));
  redirect(back(a.biz, 'done=saved'));
}

/** Percent from a form ("5" or "0.3") → fraction, within (0, 100]. */
const pctField = (form: FormData, k: string): number | null => {
  const v = Number(str(form, k, 12).replace('%', ''));
  return Number.isFinite(v) && v > 0 && v <= 100 ? Math.round(v * 1000) / 100_000 : null;
};

export async function saveSettingsAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'deliverability');
  const timezone = str(form, 'timezone', 64);
  const autoPause = form.get('auto_pause') === 'on';
  const minSends = Math.round(Number(str(form, 'min_sends')));
  const rollingDays = Math.round(Number(str(form, 'rolling_days')));
  const bounce = pctField(form, 'max_bounce_pct');
  const complaint = pctField(form, 'max_complaint_pct');
  const unsub = pctField(form, 'max_unsubscribe_pct');
  const alertEmail = opt(form, 'alert_email', 320);
  if (!isValidTimezone(timezone)) redirect(back(a.biz, 'error=timezone'));
  if (!(minSends >= 1 && minSends <= 100000) || !(rollingDays >= 1 && rollingDays <= 90) || bounce === null || complaint === null || unsub === null) {
    redirect(back(a.biz, 'error=settings'));
  }
  if (alertEmail && !EMAIL.test(alertEmail)) redirect(back(a.biz, 'error=email'));
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`
      INSERT INTO deliverability_settings (organization_id, timezone, auto_pause, min_sends, max_bounce_rate, max_complaint_rate, max_unsubscribe_rate, rolling_days, alert_email)
      VALUES (${a.org.id}, ${timezone}, ${autoPause}, ${minSends}, ${bounce}, ${complaint}, ${unsub}, ${rollingDays}, ${alertEmail})
      ON CONFLICT (organization_id) DO UPDATE SET timezone = EXCLUDED.timezone, auto_pause = EXCLUDED.auto_pause, min_sends = EXCLUDED.min_sends,
        max_bounce_rate = EXCLUDED.max_bounce_rate, max_complaint_rate = EXCLUDED.max_complaint_rate,
        max_unsubscribe_rate = EXCLUDED.max_unsubscribe_rate, rolling_days = EXCLUDED.rolling_days, alert_email = EXCLUDED.alert_email`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'deliverability.settings', entityType: 'organization', entityId: a.org.id,
      metadata: { timezone, autoPause, minSends, rollingDays, maxBounceRate: bounce, maxComplaintRate: complaint, maxUnsubscribeRate: unsub, alertEmail: alertEmail ? 'set' : null }, ip: a.ip });
  });
  revalidatePath(back(a.biz));
  redirect(back(a.biz, 'done=settings'));
}

export async function saveWarmupAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'deliverability');
  const id = str(form, 'mailbox');
  if (!UUID.test(id)) redirect(back(a.biz));
  const enabled = form.get('enabled') === 'on';
  const start = str(form, 'start_date', 10);
  const volume = Math.round(Number(str(form, 'start_volume')));
  const growth = Number(str(form, 'growth_pct'));
  const targetRaw = str(form, 'target');
  const target = targetRaw ? Math.round(Number(targetRaw)) : null;
  if (enabled && (!DATE.test(start) || Number.isNaN(Date.parse(start)) || !(volume >= 1 && volume <= 5000) || !(growth > 0 && growth <= 100)
    || (target !== null && !(target >= 1 && target <= 5000)))) {
    redirect(back(a.biz, 'error=warmup'));
  }
  await withTenant(db(), a.ctx, async (tx) => {
    const [r] = rowsOf(await tx.execute(enabled
      ? sql`UPDATE mailboxes SET warmup_start_date = ${start}::date, warmup_start_volume = ${volume}, warmup_growth_pct = ${growth}, warmup_target = ${target}
            WHERE organization_id = ${a.org.id} AND id = ${id} RETURNING id`
      : sql`UPDATE mailboxes SET warmup_start_date = NULL WHERE organization_id = ${a.org.id} AND id = ${id} RETURNING id`));
    if (r) await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: enabled ? 'mailbox.warmup' : 'mailbox.warmup_off', entityType: 'mailbox', entityId: id,
      metadata: enabled ? { startDate: start, startVolume: volume, growthPct: growth, target } : {}, ip: a.ip });
  });
  revalidatePath(back(a.biz));
  revalidatePath(`/b/${a.biz}/domains`);
  redirect(back(a.biz, 'done=warmup'));
}

export async function acknowledgeAlertAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'deliverability');
  const id = str(form, 'alert');
  if (!UUID.test(id)) redirect(back(a.biz));
  await withTenant(db(), a.ctx, async (tx) => {
    const [r] = rowsOf(await tx.execute(sql`
      UPDATE deliverability_alerts SET resolved_at = now(), acknowledged_by = ${a.actor.userId}
      WHERE organization_id = ${a.org.id} AND id = ${id} AND resolved_at IS NULL RETURNING id`));
    if (r) await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'deliverability.alert_ack', entityType: 'deliverability_alert', entityId: id, ip: a.ip });
  });
  revalidatePath(back(a.biz));
  redirect(back(a.biz, 'done=ack'));
}
