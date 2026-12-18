import {
  cancelEnrollmentsForContact, checkEligibility, completeFinishedCampaigns, emailHash, enrollAfterSend, rebuildCampaignRollups, remindIdleLeads,
  rowsOf, runDueEnrollments, withTenant, type CrmEnv, type Db, type TenantContext, type Tx,
} from '@signal/db';
import { CURRENT_RULESET, signToken } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import type { Mailer } from './mailer';
import { renderEmail, replySubject, type RenderLink } from './render';

/**
 * Send pipeline, run by the worker on a timer for each business.
 *
 *   1. Claim due queued messages (row locks, SKIP LOCKED) and run the pre-send check on each in
 *      the same transaction. Failures are recorded as blocked with the reason.
 *   2. Mark the survivors 'dispatching' and commit BEFORE talking to the mail server.
 *   3. Render and send. Mark accepted / failed / retry.
 *
 * A crash during step 3 leaves the message 'dispatching'; after 15 minutes it becomes 'unknown'
 * and is never re-sent automatically, so nobody gets the same email twice.
 */

export interface DispatchEnv {
  mailer: Mailer;
  trackOrigin: string;
  secret: string;
  crm: CrmEnv;
  /** Minimum gap between two emails from the same mailbox (smtp mode). */
  minGapMs: number;
  batch: number;
  notifyFrom?: string;
}

const system = (orgId: string): TenantContext => ({ userId: null, groupId: null, orgIds: [orgId] });
const MAX_ATTEMPTS = 3;

export async function dispatchOrg(db: Db, orgId: string, env: DispatchEnv, now = new Date()) {
  const stats = { sent: 0, blocked: 0, failed: 0, deferred: 0 };
  const gap = env.mailer.mode === 'smtp' ? env.minGapMs : 0;

  const claimed = await withTenant(db, system(orgId), async (tx) => {
    // Messages stuck mid-send after a crash: mark unknown, never resend blindly.
    await tx.execute(sql`
      UPDATE messages SET status = 'unknown', last_error = 'No confirmation from the mail server before a restart; not re-sent automatically'
      WHERE organization_id = ${orgId} AND status = 'dispatching' AND dispatch_started_at < ${now}::timestamptz - interval '15 minutes'`);

    const rows = rowsOf<{ id: string; mailbox_id: string | null; last_sent_at: string | null }>(await tx.execute(sql`
      SELECT m.id, m.mailbox_id, mb.last_sent_at
      FROM messages m
      LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
      LEFT JOIN mailboxes mb ON mb.organization_id = m.organization_id AND mb.id = m.mailbox_id
      WHERE m.organization_id = ${orgId} AND m.status = 'queued'
        AND (m.scheduled_for IS NULL OR m.scheduled_for <= ${now})
        AND (m.campaign_id IS NULL OR cp.status = 'sending')
      ORDER BY COALESCE(m.scheduled_for, m.created_at), m.id
      LIMIT ${env.batch}
      FOR UPDATE OF m SKIP LOCKED`));

    const busy = new Set<string>();
    const out: string[] = [];
    for (const r of rows) {
      const mb = r.mailbox_id ?? '';
      if (busy.has(mb)) { stats.deferred++; continue; }
      if (gap && r.last_sent_at && new Date(r.last_sent_at).getTime() + gap > now.getTime()) { busy.add(mb); stats.deferred++; continue; }
      const ok = await checkEligibility(tx, r.id);
      if (!ok.ok) {
        if (ok.reason === 'daily_limit_reached') { busy.add(mb); stats.deferred++; continue; }
        if (ok.reason === 'campaign_not_active' && ok.detail === 'paused') { stats.deferred++; continue; }
        await tx.execute(sql`
          UPDATE messages SET status = 'blocked', blocked_reason = ${ok.detail ? `${ok.reason}: ${ok.detail}` : ok.reason}
          WHERE id = ${r.id}`);
        stats.blocked++;
        continue;
      }
      await tx.execute(sql`
        UPDATE messages SET status = 'dispatching', dispatch_started_at = ${now}, attempts = attempts + 1 WHERE id = ${r.id}`);
      if (r.mailbox_id) await tx.execute(sql`UPDATE mailboxes SET last_sent_at = ${now} WHERE id = ${r.mailbox_id}`);
      if (gap) busy.add(mb);
      out.push(r.id);
    }
    return out;
  });

  for (const id of claimed) {
    const r = await sendOne(db, orgId, id, env);
    stats[r]++;
  }
  return stats;
}

interface MsgRow {
  id: string; kind: 'campaign' | 'followup'; message_id_header: string; attempts: number; followup_text: string | null;
  contact_id: string; email: string; first_name: string | null; last_name: string | null; company: string | null;
  t_subject: string | null; t_format: 'multipart' | 'text' | 'html' | null; t_text: string | null; t_html: string | null;
  mb_address: string; mb_name: string; smtp_ref: string | null; campaign_id: string | null;
  parent_subject: string | null; parent_header: string | null; open_on: boolean;
}

async function sendOne(db: Db, orgId: string, messageId: string, env: DispatchEnv): Promise<'sent' | 'blocked' | 'failed' | 'deferred'> {
  const loaded = await withTenant(db, system(orgId), async (tx) => {
    const [m] = rowsOf<MsgRow>(await tx.execute(sql`
      SELECT m.id, m.kind, m.message_id_header, m.attempts, m.followup_text, m.contact_id, m.campaign_id,
             c.email, c.first_name, c.last_name, c.company,
             t.subject AS t_subject, t.format AS t_format, t.text_body AS t_text, t.html_body AS t_html,
             mb.address AS mb_address, mb.display_name AS mb_name, mb.smtp_ref,
             p.subject AS parent_subject, p.message_id_header AS parent_header, o.open_tracking_enabled AS open_on
      FROM messages m
      JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id
      JOIN mailboxes mb ON mb.organization_id = m.organization_id AND mb.id = m.mailbox_id
      JOIN organizations o ON o.id = m.organization_id
      LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
      LEFT JOIN templates t ON t.organization_id = cp.organization_id AND t.id = cp.template_id
      LEFT JOIN messages p ON p.organization_id = m.organization_id AND p.id = m.parent_message_id
      WHERE m.organization_id = ${orgId} AND m.id = ${messageId} AND m.status = 'dispatching'`));
    if (!m) return null;
    const links = rowsOf<{ id: string; url: string; is_honeypot: boolean }>(await tx.execute(sql`
      SELECT id, url, is_honeypot FROM links WHERE organization_id = ${orgId} AND campaign_id = ${m.campaign_id}`));
    return { m, links: links.map((l): RenderLink => ({ id: l.id, url: l.url, isHoneypot: l.is_honeypot })) };
  });
  if (!loaded) return 'deferred';
  const { m, links } = loaded;

  const track = env.trackOrigin.replace(/\/$/, '');
  const tok = (k: 'c' | 'o' | 'u', l?: string) => signToken({ o: orgId, m: m.id, ...(l ? { l } : {}), k }, env.secret);
  const isFollowup = m.kind === 'followup';
  const rendered = renderEmail({
    subject: isFollowup ? replySubject(m.parent_subject ?? m.t_subject ?? '') : (m.t_subject ?? ''),
    format: isFollowup ? 'multipart' : (m.t_format ?? 'multipart'),
    text: isFollowup ? m.followup_text : m.t_text,
    html: isFollowup ? null : m.t_html,
    contact: { email: m.email, first_name: m.first_name, last_name: m.last_name, company: m.company },
    senderName: m.mb_name,
    links,
    clickUrl: (l) => `${track}/c/${tok('c', l)}`,
    unsubscribeUrl: `${track}/u/${tok('u')}`,
    openPixelUrl: m.open_on ? `${track}/o/${tok('o')}.gif` : null,
  });

  const result = env.mailer.allowed(m.email)
    ? await env.mailer.send({
        orgId, messageId: m.id, from: { name: m.mb_name, address: m.mb_address }, to: m.email,
        subject: rendered.subject, text: rendered.text, html: rendered.html, headers: rendered.headers,
        messageIdHeader: m.message_id_header, ...(isFollowup && m.parent_header ? { inReplyTo: m.parent_header } : {}), smtpRef: m.smtp_ref,
      })
    : ({ ok: false, permanent: true, bounce: false, error: 'not_on_test_allowlist' } as const);

  return withTenant(db, system(orgId), async (tx) => {
    if (result.ok) {
      const at = new Date();
      await tx.execute(sql`
        UPDATE messages SET status = 'accepted', accepted_at = ${at}, sent_via = ${result.via}, subject = ${rendered.subject}, last_error = NULL
        WHERE id = ${m.id}`);
      await enrollAfterSend(tx, orgId, m.id, at);
      if (isFollowup) {
        await tx.execute(sql`
          INSERT INTO lead_activities (organization_id, lead_id, kind, detail)
          SELECT ${orgId}, l.id, 'followup_sent', ${JSON.stringify({ messageId: m.id, subject: rendered.subject })}::jsonb
          FROM leads l WHERE l.organization_id = ${orgId} AND l.contact_id = ${m.contact_id}`);
      }
      return 'sent';
    }
    if (result.error === 'not_on_test_allowlist') {
      await tx.execute(sql`UPDATE messages SET status = 'blocked', blocked_reason = 'not on EMAIL_ALLOWLIST (test safety)' WHERE id = ${m.id}`);
      return 'blocked';
    }
    if (result.permanent || m.attempts >= MAX_ATTEMPTS) {
      await tx.execute(sql`
        UPDATE messages SET status = 'failed', last_error = ${result.error}, bounce_type = ${result.bounce ? 'hard' : null}
        WHERE id = ${m.id}`);
      if (result.bounce) await hardBounce(tx, orgId, m.contact_id, m.email);
      return 'failed';
    }
    // Temporary problem (network, 4xx): retry later. Nothing was accepted, so this cannot duplicate.
    await tx.execute(sql`
      UPDATE messages SET status = 'queued', last_error = ${result.error},
        scheduled_for = now() + make_interval(mins => ${10 * m.attempts})
      WHERE id = ${m.id}`);
    return 'deferred';
  });
}

/** Hard bounce: the address does not exist. Suppress it and stop everything queued for it. */
export async function hardBounce(tx: Tx, orgId: string, contactId: string, email: string) {
  const [o] = rowsOf<{ group_id: string }>(await tx.execute(sql`SELECT group_id FROM organizations WHERE id = ${orgId}`));
  await tx.execute(sql`UPDATE contacts SET status = 'bounced' WHERE organization_id = ${orgId} AND id = ${contactId} AND status = 'active'`);
  if (o) {
    await tx.execute(sql`
      INSERT INTO suppressions (group_id, organization_id, email_hash, reason)
      VALUES (${o.group_id}, ${orgId}, ${emailHash(email)}, 'hard_bounce')
      ON CONFLICT (organization_id, email_hash) WHERE organization_id IS NOT NULL DO NOTHING`);
  }
  await tx.execute(sql`
    UPDATE messages SET status = 'blocked', blocked_reason = 'hard bounce'
    WHERE organization_id = ${orgId} AND contact_id = ${contactId} AND status = 'queued'`);
  await cancelEnrollmentsForContact(tx, orgId, contactId, 'bounced');
}

/**
 * Owner alerts and enquiry acknowledgements. Same test-mode safety as campaign email.
 * Each alert is claimed ('sending') and committed before the mail server is contacted, so two
 * workers never send the same alert; one stuck mid-send after a crash is marked failed, not resent.
 */
export async function sendNotifications(db: Db, orgId: string, env: DispatchEnv, limit = 20): Promise<number> {
  let sent = 0;
  await withTenant(db, system(orgId), (tx) => tx.execute(sql`
    UPDATE notifications SET status = 'failed', last_error = 'No confirmation from the mail server before a restart; not re-sent automatically'
    WHERE organization_id = ${orgId} AND status = 'sending' AND created_at < now() - interval '15 minutes'`));
  for (let i = 0; i < limit; i++) {
    const n = await withTenant(db, system(orgId), async (tx) => {
      const [row] = rowsOf<{ id: string; to_email: string; subject: string; text_body: string; attempts: number; from_addr: string | null; org_name: string; smtp_ref: string | null }>(await tx.execute(sql`
        SELECT n.id, n.to_email, n.subject, n.text_body, n.attempts, o.name AS org_name,
               (SELECT address FROM mailboxes WHERE organization_id = n.organization_id AND status = 'active' ORDER BY created_at LIMIT 1) AS from_addr,
               (SELECT smtp_ref FROM mailboxes WHERE organization_id = n.organization_id AND status = 'active' ORDER BY created_at LIMIT 1) AS smtp_ref
        FROM notifications n JOIN organizations o ON o.id = n.organization_id
        WHERE n.organization_id = ${orgId} AND n.status = 'queued'
        ORDER BY n.created_at LIMIT 1 FOR UPDATE OF n SKIP LOCKED`));
      if (!row) return null;
      if (!env.mailer.allowed(row.to_email)) {
        await tx.execute(sql`UPDATE notifications SET status = 'blocked', last_error = 'not on EMAIL_ALLOWLIST (test safety)' WHERE id = ${row.id}`);
        return { ...row, skip: true };
      }
      await tx.execute(sql`UPDATE notifications SET status = 'sending', attempts = attempts + 1 WHERE id = ${row.id}`);
      return { ...row, skip: false };
    });
    if (!n) break;
    if (n.skip) continue;
    const r = await env.mailer.send({
      orgId, notificationId: n.id, from: { name: `Signal · ${n.org_name}`, address: env.notifyFrom ?? n.from_addr ?? 'signal@localhost' },
      to: n.to_email, subject: n.subject, text: n.text_body, html: null, headers: { 'Auto-Submitted': 'auto-generated' }, smtpRef: n.smtp_ref,
    });
    const final = !r.ok && (r.permanent || n.attempts + 1 >= MAX_ATTEMPTS);
    await withTenant(db, system(orgId), (tx) => tx.execute(r.ok
      ? sql`UPDATE notifications SET status = 'sent', sent_at = now(), sent_via = ${r.via}, last_error = NULL WHERE id = ${n.id}`
      : sql`UPDATE notifications SET status = ${final ? 'failed' : 'queued'}, last_error = ${r.error} WHERE id = ${n.id}`));
    if (r.ok) sent++;
    else if (!final) break; // temporary problem: try again on the next tick
  }
  return sent;
}

/** Timed workflows, owner reminders and campaign completion for one business. */
export async function runAutomations(db: Db, orgId: string, crm: CrmEnv) {
  return withTenant(db, system(orgId), async (tx) => {
    const wf = await runDueEnrollments(tx, orgId, CURRENT_RULESET.version);
    const reminded = await remindIdleLeads(tx, orgId, crm);
    const completed = await completeFinishedCampaigns(tx, orgId);
    // Keep campaign reports current: rebuild the summary rows of campaigns that are still live,
    // finished recently, or had tracking activity in the last two days.
    const live = rowsOf<{ id: string }>(await tx.execute(sql`
      SELECT c.id FROM campaigns c
      WHERE c.organization_id = ${orgId} AND (
        c.status IN ('sending', 'paused')
        OR c.completed_at > now() - interval '14 days'
        OR EXISTS (SELECT 1 FROM messages m JOIN raw_events e ON e.organization_id = m.organization_id AND e.message_id = m.id
                   WHERE m.organization_id = c.organization_id AND m.campaign_id = c.id AND e.occurred_at > now() - interval '2 days'))
      ORDER BY c.started_at DESC NULLS LAST LIMIT 20`));
    for (const c of live) await rebuildCampaignRollups(tx, orgId, c.id, CURRENT_RULESET.version);
    return { ...wf, reminded, completed, reports: live.length };
  });
}
