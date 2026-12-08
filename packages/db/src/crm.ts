import type { Classification } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { normalizeEmail } from './email';
import { rowsOf, type Tx } from './tenant';

/**
 * Lead CRM: scoring from GENUINE engagement only, round-robin owner assignment and owner alerts.
 *
 * Every function here runs inside withTenant() narrowed to one business. Scoring is idempotent:
 * each signal carries a dedupe key, so a retried job or a re-run never adds points twice.
 */

export const POINTS = {
  genuine_click: 30,   // first genuine click on an email
  extra_link: 10,      // genuine click on another link in the same email
  human_open: 5,       // open classified as a person (needs open tracking)
  reply: 50,
  inbound_form: 60,
} as const;

export interface CrmEnv {
  /** Base URL of the web app, used in owner emails (e.g. http://localhost:3000). */
  appOrigin: string;
  /** Set false to assign owners without emailing them (backfills). Default true. */
  notify?: boolean;
}

type SignalKind = 'genuine_click' | 'human_open' | 'bot_click' | 'reply' | 'auto_reply' | 'bounce' | 'inbound_form' | 'unsubscribed';

export interface LeadSignal {
  orgId: string;
  contactId: string;
  kind: SignalKind;
  points: number;
  /** Unique per business; the same key is only ever recorded once. */
  dedupeKey: string;
  detail: Record<string, unknown>;
  source: 'outbound' | 'inbound' | 'manual';
  campaignId?: string | null;
  at?: Date;
  /** Create the lead if it does not exist (false for bot clicks: bots never create leads). */
  createLead: boolean;
  /** Assign an owner now, whatever the score (replies and website enquiries). */
  forceAssign?: boolean;
  /** Which prebuilt workflow controls assignment and alerts for this signal. */
  workflowKey: 'genuine_click_lead' | 'reply_hot_lead' | 'inbound_lead' | null;
}

export interface SignalResult {
  leadId: string;
  duplicate: boolean;
  assignedTo: { id: string; name: string; email: string } | null;
}

async function workflowActive(tx: Tx, orgId: string, key: string): Promise<boolean> {
  const [w] = rowsOf<{ is_active: boolean }>(await tx.execute(sql`
    SELECT is_active FROM workflows WHERE organization_id = ${orgId} AND key = ${key}`));
  return !!w?.is_active;
}

export async function recordLeadSignal(tx: Tx, s: LeadSignal, env: CrmEnv): Promise<SignalResult | null> {
  const at = s.at ?? new Date();
  if (s.createLead) {
    await tx.execute(sql`
      INSERT INTO leads (organization_id, contact_id, source, first_campaign_id, last_activity_at)
      VALUES (${s.orgId}, ${s.contactId}, ${s.source}, ${s.campaignId ?? null}, ${at})
      ON CONFLICT (organization_id, contact_id) DO NOTHING`);
  }
  const [lead] = rowsOf<{ id: string; score: number; owner_id: string | null; status: string; lead_threshold: number }>(await tx.execute(sql`
    SELECT l.id, l.score, l.owner_id, l.status, o.lead_threshold
    FROM leads l JOIN organizations o ON o.id = l.organization_id
    WHERE l.organization_id = ${s.orgId} AND l.contact_id = ${s.contactId}
    FOR UPDATE OF l`));
  if (!lead) return null;

  const inserted = rowsOf<{ id: string }>(await tx.execute(sql`
    INSERT INTO lead_activities (organization_id, lead_id, kind, points, detail, dedupe_key, at)
    VALUES (${s.orgId}, ${lead.id}, ${s.kind}, ${s.points}, ${JSON.stringify(s.detail)}::jsonb, ${s.dedupeKey}, ${at})
    ON CONFLICT (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id`));
  if (inserted.length === 0) return { leadId: lead.id, duplicate: true, assignedTo: null };

  const positive = s.points > 0 || s.kind === 'reply' || s.kind === 'inbound_form';
  const score = lead.score + s.points;
  await tx.execute(sql`
    UPDATE leads SET
      score = ${score},
      genuine_clicks = genuine_clicks + ${s.kind === 'genuine_click' ? 1 : 0},
      bot_clicks = bot_clicks + ${s.kind === 'bot_click' ? 1 : 0},
      replies = replies + ${s.kind === 'reply' ? 1 : 0},
      status = CASE WHEN status = 'engaged' AND ${score >= lead.lead_threshold || !!s.forceAssign} THEN 'new' ELSE status END,
      last_activity_at = CASE WHEN ${positive} THEN greatest(last_activity_at, ${at}::timestamptz) ELSE last_activity_at END
    WHERE id = ${lead.id}`);

  let assignedTo: SignalResult['assignedTo'] = null;
  const enabled = s.workflowKey ? await workflowActive(tx, s.orgId, s.workflowKey) : false;
  if (enabled && !lead.owner_id && (s.forceAssign || score >= lead.lead_threshold)) {
    assignedTo = await assignOwner(tx, s.orgId, lead.id, `round robin (${s.kind.replace('_', ' ')})`, null);
    if (assignedTo && env.notify !== false) await notifyOwner(tx, env, s.orgId, lead.id, 'lead_assigned', `assigned:${lead.id}:${assignedTo.id}`, s);
  } else if (enabled && env.notify !== false && lead.owner_id && s.kind === 'reply') {
    await notifyOwner(tx, env, s.orgId, lead.id, 'lead_reply', `reply:${s.dedupeKey}`, s);
  }
  return { leadId: lead.id, duplicate: false, assignedTo };
}

/**
 * Round robin: the active owner who was assigned a lead least recently. Pass ownerId to assign a
 * specific person (manual reassignment from the CRM).
 */
export async function assignOwner(
  tx: Tx, orgId: string, leadId: string, reason: string, ownerId: string | null, actorUserId: string | null = null,
): Promise<{ id: string; name: string; email: string } | null> {
  const [owner] = ownerId
    ? rowsOf<{ id: string; name: string; email: string }>(await tx.execute(sql`
        SELECT id, name, email FROM lead_owners WHERE organization_id = ${orgId} AND id = ${ownerId} AND active FOR UPDATE`))
    : rowsOf<{ id: string; name: string; email: string }>(await tx.execute(sql`
        SELECT id, name, email FROM lead_owners WHERE organization_id = ${orgId} AND active
        ORDER BY last_assigned_at NULLS FIRST, created_at LIMIT 1 FOR UPDATE`));
  if (!owner) return null;
  await tx.execute(sql`UPDATE lead_owners SET last_assigned_at = now() WHERE id = ${owner.id}`);
  await tx.execute(sql`
    UPDATE leads SET owner_id = ${owner.id}, assigned_at = now(), reminded_at = NULL,
      status = CASE WHEN status = 'engaged' THEN 'new' ELSE status END
    WHERE organization_id = ${orgId} AND id = ${leadId}`);
  await tx.execute(sql`
    INSERT INTO lead_activities (organization_id, lead_id, kind, detail, actor_user_id)
    VALUES (${orgId}, ${leadId}, 'assigned', ${JSON.stringify({ owner: owner.name, ownerId: owner.id, reason })}::jsonb, ${actorUserId})`);
  return owner;
}

interface LeadSummary {
  lead_id: string; score: number; genuine_clicks: number; bot_clicks: number; replies: number; status: string;
  email: string; first_name: string | null; last_name: string | null; company: string | null;
  org_slug: string; org_name: string; owner_name: string | null; owner_email: string | null; source: string;
}

async function leadSummary(tx: Tx, orgId: string, leadId: string): Promise<LeadSummary | null> {
  const [r] = rowsOf<LeadSummary>(await tx.execute(sql`
    SELECT l.id AS lead_id, l.score, l.genuine_clicks, l.bot_clicks, l.replies, l.status, l.source,
           c.email, c.first_name, c.last_name, c.company, o.slug AS org_slug, o.name AS org_name,
           lo.name AS owner_name, lo.email AS owner_email
    FROM leads l
    JOIN contacts c ON c.organization_id = l.organization_id AND c.id = l.contact_id
    JOIN organizations o ON o.id = l.organization_id
    LEFT JOIN lead_owners lo ON lo.organization_id = l.organization_id AND lo.id = l.owner_id
    WHERE l.organization_id = ${orgId} AND l.id = ${leadId}`));
  return r ?? null;
}

const personName = (s: LeadSummary) => [s.first_name, s.last_name].filter(Boolean).join(' ') || s.email;
const oneLine = (v: unknown, max = 300) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, max);

function whatHappened(s: LeadSignal): string {
  const d = s.detail;
  switch (s.kind) {
    case 'genuine_click':
      return `Genuinely clicked "${oneLine(d.linkLabel, 120)}"${d.campaign ? ` in the campaign "${oneLine(d.campaign, 120)}"` : ''}. Our bot checks passed (real browser, not a security scanner).`;
    case 'human_open':
      return `Opened${d.campaign ? ` "${oneLine(d.campaign, 120)}"` : ' your email'} (classified as a person, not an automatic image load).`;
    case 'reply':
      return `Replied${d.subject ? ` to "${oneLine(d.subject, 150)}"` : ''}:\n\n${String(d.snippet ?? '(no text)').slice(0, 1500)}`;
    case 'inbound_form':
      return `Submitted the website form "${oneLine(d.form, 120)}"${d.message ? `:\n\n${String(d.message).slice(0, 2000)}` : '.'}`;
    default:
      return s.kind.replace('_', ' ');
  }
}

async function notifyOwner(
  tx: Tx, env: CrmEnv, orgId: string, leadId: string, kind: 'lead_assigned' | 'lead_reply', dedupeKey: string, s: LeadSignal,
): Promise<void> {
  const l = await leadSummary(tx, orgId, leadId);
  if (!l?.owner_email) return;
  const url = `${env.appOrigin.replace(/\/$/, '')}/b/${l.org_slug}/leads/${l.lead_id}`;
  const who = `${personName(l)}${l.company ? ` at ${l.company}` : ''}`;
  const subject = kind === 'lead_reply'
    ? `[${l.org_name}] ${who} replied`
    : `[${l.org_name}] New ${l.source === 'inbound' ? 'inbound ' : ''}lead for you: ${who}`;
  const body = [
    `Hi ${l.owner_name ?? 'there'},`,
    '',
    kind === 'lead_reply' ? `${who} has replied. Automatic follow-ups to them have stopped.` : `${who} has been assigned to you.`,
    '',
    whatHappened(s),
    '',
    `Name:     ${personName(l)}`,
    `Email:    ${l.email}`,
    `Company:  ${l.company ?? '-'}`,
    `Score:    ${l.score} (${l.genuine_clicks} genuine click${l.genuine_clicks === 1 ? '' : 's'}, ${l.replies} repl${l.replies === 1 ? 'y' : 'ies'}; ${l.bot_clicks} bot click${l.bot_clicks === 1 ? '' : 's'} ignored)`,
    '',
    `Open the lead: ${url}`,
    '',
    'Please update its status in Signal once you have been in touch.',
    '',
    `Signal · ${l.org_name}`,
  ].join('\n');
  await queueNotification(tx, { orgId, leadId, kind, to: l.owner_email, subject, body, dedupeKey });
  await tx.execute(sql`
    INSERT INTO lead_activities (organization_id, lead_id, kind, detail)
    VALUES (${orgId}, ${leadId}, 'notified', ${JSON.stringify({ to: l.owner_name, kind })}::jsonb)`);
}

export async function queueNotification(tx: Tx, n: {
  orgId: string; leadId: string | null; kind: 'lead_assigned' | 'lead_reply' | 'lead_reminder' | 'inbound_ack';
  to: string; subject: string; body: string; dedupeKey: string;
}): Promise<boolean> {
  const r = rowsOf(await tx.execute(sql`
    INSERT INTO notifications (organization_id, lead_id, kind, to_email, subject, text_body, dedupe_key)
    VALUES (${n.orgId}, ${n.leadId}, ${n.kind}, ${n.to}, ${n.subject.slice(0, 300)}, ${n.body}, ${n.dedupeKey})
    ON CONFLICT (organization_id, dedupe_key) DO NOTHING RETURNING id`));
  return r.length > 0;
}

/**
 * Turns one classified tracking event into CRM signals. Only GENUINE (likely_human) engagement
 * scores. Bot clicks are logged on an existing lead for transparency and never create one.
 */
export async function leadSignalFromEvent(
  tx: Tx, eventId: string, c: Classification, env: CrmEnv,
): Promise<SignalResult | null> {
  const [ev] = rowsOf<{
    organization_id: string; message_id: string; type: 'open' | 'click'; link_id: string | null; occurred_at: string;
    contact_id: string; campaign_id: string | null; campaign: string | null; link_label: string | null; link_url: string | null; honeypot: boolean | null;
  }>(await tx.execute(sql`
    SELECT e.organization_id, e.message_id, e.type, e.link_id, e.occurred_at, m.contact_id, m.campaign_id,
           cp.name AS campaign, l.label AS link_label, l.url AS link_url, l.is_honeypot AS honeypot
    FROM raw_events e
    JOIN messages m ON m.organization_id = e.organization_id AND m.id = e.message_id
    LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
    LEFT JOIN links l ON l.organization_id = e.organization_id AND l.id = e.link_id
    WHERE e.id = ${eventId} LIMIT 1`));
  if (!ev) return null;
  const base = { orgId: ev.organization_id, contactId: ev.contact_id, campaignId: ev.campaign_id, source: 'outbound' as const, at: new Date(ev.occurred_at) };

  if (c.class === 'likely_human' && ev.type === 'click' && !ev.honeypot) {
    const prior = rowsOf<{ link_id: string | null }>(await tx.execute(sql`
      SELECT a.detail->>'linkId' AS link_id FROM lead_activities a
      JOIN leads l ON l.organization_id = a.organization_id AND l.id = a.lead_id
      WHERE a.organization_id = ${ev.organization_id} AND l.contact_id = ${ev.contact_id}
        AND a.kind = 'genuine_click' AND a.detail->>'messageId' = ${ev.message_id}`));
    if (prior.some((p) => p.link_id === ev.link_id)) return null; // same link again: no extra points
    await tx.execute(sql`
      UPDATE contacts SET tags = array_remove(tags, 'bot-clicks-only')
      WHERE organization_id = ${ev.organization_id} AND id = ${ev.contact_id} AND 'bot-clicks-only' = ANY (tags)`);
    return recordLeadSignal(tx, {
      ...base, kind: 'genuine_click', points: prior.length === 0 ? POINTS.genuine_click : POINTS.extra_link,
      dedupeKey: `click:${eventId}`, createLead: true, workflowKey: 'genuine_click_lead',
      detail: { messageId: ev.message_id, linkId: ev.link_id, linkLabel: ev.link_label, url: ev.link_url, campaign: ev.campaign, confidence: c.confidence },
    }, env);
  }
  if (c.class === 'likely_human' && ev.type === 'open') {
    return recordLeadSignal(tx, {
      ...base, kind: 'human_open', points: POINTS.human_open, dedupeKey: `open:${ev.message_id}`,
      createLead: true, workflowKey: 'genuine_click_lead', detail: { messageId: ev.message_id, campaign: ev.campaign },
    }, env);
  }
  if (c.class === 'known_automated' && ev.type === 'click') {
    if (await workflowActive(tx, ev.organization_id, 'bot_only_tag')) {
      // Tag only if this person has never genuinely engaged.
      await tx.execute(sql`
        UPDATE contacts SET tags = array_append(tags, 'bot-clicks-only')
        WHERE organization_id = ${ev.organization_id} AND id = ${ev.contact_id}
          AND NOT ('bot-clicks-only' = ANY (tags))
          AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.organization_id = ${ev.organization_id}
                            AND l.contact_id = ${ev.contact_id} AND (l.genuine_clicks > 0 OR l.replies > 0 OR l.source <> 'outbound'))`);
    }
    return recordLeadSignal(tx, {
      ...base, kind: 'bot_click', points: 0, dedupeKey: `bot:${ev.message_id}`, createLead: false, workflowKey: null,
      detail: { messageId: ev.message_id, campaign: ev.campaign, reasons: c.reasons.filter((r) => (r.weight ?? -1) < 0).slice(0, 3).map((r) => r.rule) },
    }, env);
  }
  return null;
}

/** A reply was received for one of our messages: score it, stop follow-ups, tell the owner. */
export async function leadSignalFromReply(tx: Tx, r: {
  orgId: string; messageId: string; inboundId: string; subject: string | null; snippet: string | null; at: Date; auto: boolean;
}, env: CrmEnv): Promise<SignalResult | null> {
  const [m] = rowsOf<{ contact_id: string; campaign_id: string | null; campaign: string | null }>(await tx.execute(sql`
    SELECT m.contact_id, m.campaign_id, cp.name AS campaign FROM messages m
    LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
    WHERE m.organization_id = ${r.orgId} AND m.id = ${r.messageId}`));
  if (!m) return null;
  if (r.auto) {
    return recordLeadSignal(tx, {
      orgId: r.orgId, contactId: m.contact_id, kind: 'auto_reply', points: 0, dedupeKey: `auto:${r.inboundId}`,
      source: 'outbound', campaignId: m.campaign_id, at: r.at, createLead: false, workflowKey: null,
      detail: { messageId: r.messageId, subject: r.subject },
    }, env);
  }
  await cancelEnrollmentsForContact(tx, r.orgId, m.contact_id, 'replied');
  return recordLeadSignal(tx, {
    orgId: r.orgId, contactId: m.contact_id, kind: 'reply', points: POINTS.reply, dedupeKey: `reply:${r.inboundId}`,
    source: 'outbound', campaignId: m.campaign_id, at: r.at, createLead: true, forceAssign: true, workflowKey: 'reply_hot_lead',
    detail: { messageId: r.messageId, subject: r.subject, snippet: r.snippet, campaign: m.campaign },
  }, env);
}

export async function cancelEnrollmentsForContact(tx: Tx, orgId: string, contactId: string, reason: string): Promise<number> {
  return rowsOf(await tx.execute(sql`
    UPDATE workflow_enrollments SET status = 'cancelled', outcome = ${reason}, finished_at = now()
    WHERE organization_id = ${orgId} AND contact_id = ${contactId} AND status = 'waiting'
    RETURNING id`)).length;
}

export interface InboundSubmission {
  orgId: string;
  formId: string;
  formName: string;
  recipientType: 'corporate' | 'individual' | 'unknown';
  sendAck: boolean;
  email: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  phone: string | null;
  message: string | null;
  consent: boolean;
  at: Date;
}

/**
 * Website enquiry: create or update the contact (never downgrading an opt-out), record consent
 * evidence if given, create a lead with an owner and alert them.
 */
export async function recordInboundSubmission(tx: Tx, f: InboundSubmission, env: CrmEnv): Promise<SignalResult | null> {
  const email = normalizeEmail(f.email);
  const evidence = f.consent ? JSON.stringify({ method: 'web_form', formId: f.formId, form: f.formName, at: f.at.toISOString() }) : null;
  const [c] = rowsOf<{ id: string }>(await tx.execute(sql`
    INSERT INTO contacts (organization_id, email, email_normalized, first_name, last_name, company, recipient_type,
                          lawful_basis, consent_evidence, source, collected_at, custom_fields)
    VALUES (${f.orgId}, ${f.email.trim()}, ${email}, ${f.firstName}, ${f.lastName}, ${f.company}, ${f.recipientType},
            ${f.consent ? 'consent' : 'legitimate_interests'}, ${evidence}::jsonb, ${`Web form: ${f.formName}`}, ${f.at},
            ${JSON.stringify(f.phone ? { phone: f.phone } : {})}::jsonb)
    ON CONFLICT (organization_id, email_normalized) DO UPDATE SET
      first_name = COALESCE(contacts.first_name, EXCLUDED.first_name),
      last_name = COALESCE(contacts.last_name, EXCLUDED.last_name),
      company = COALESCE(contacts.company, EXCLUDED.company),
      recipient_type = CASE WHEN contacts.recipient_type = 'unknown' THEN EXCLUDED.recipient_type ELSE contacts.recipient_type END,
      lawful_basis = CASE WHEN ${f.consent} THEN 'consent' ELSE COALESCE(contacts.lawful_basis, EXCLUDED.lawful_basis) END,
      consent_evidence = CASE WHEN ${f.consent} THEN EXCLUDED.consent_evidence ELSE contacts.consent_evidence END
    RETURNING id`));
  if (!c) return null;
  const res = await recordLeadSignal(tx, {
    orgId: f.orgId, contactId: c.id, kind: 'inbound_form', points: POINTS.inbound_form,
    dedupeKey: `form:${f.formId}:${email}:${f.at.toISOString().slice(0, 16)}`, source: 'inbound', at: f.at,
    createLead: true, forceAssign: true, workflowKey: 'inbound_lead',
    detail: { form: f.formName, formId: f.formId, message: f.message?.slice(0, 4000) ?? null, phone: f.phone, consent: f.consent },
  }, env);
  if (res && !res.duplicate && f.sendAck) {
    const [org] = rowsOf<{ name: string }>(await tx.execute(sql`SELECT name FROM organizations WHERE id = ${f.orgId}`));
    await queueNotification(tx, {
      orgId: f.orgId, leadId: res.leadId, kind: 'inbound_ack', to: f.email.trim(), dedupeKey: `ack:${res.leadId}:${f.at.toISOString().slice(0, 13)}`,
      subject: `Thanks for getting in touch with ${org?.name ?? 'us'}`,
      body: `Hi ${f.firstName ?? 'there'},\n\nThanks for your message. ${res.assignedTo ? `${res.assignedTo.name} will` : 'Someone from our team will'} get back to you shortly.\n\n${org?.name ?? ''}`,
    });
  }
  return res;
}

/** Owners who have not acted on a New lead get one reminder. */
export async function remindIdleLeads(tx: Tx, orgId: string, env: CrmEnv): Promise<number> {
  const [w] = rowsOf<{ is_active: boolean; after: number | null }>(await tx.execute(sql`
    SELECT is_active, (config->>'after_hours')::int AS after FROM workflows WHERE organization_id = ${orgId} AND key = 'lead_reminder'`));
  if (!w?.is_active) return 0;
  const hours = Math.min(Math.max(w.after ?? 24, 1), 24 * 30);
  const due = rowsOf<{ id: string }>(await tx.execute(sql`
    SELECT id FROM leads
    WHERE organization_id = ${orgId} AND status = 'new' AND owner_id IS NOT NULL AND reminded_at IS NULL
      AND assigned_at < now() - make_interval(hours => ${hours})
    ORDER BY assigned_at LIMIT 100 FOR UPDATE SKIP LOCKED`));
  for (const d of due) {
    const l = await leadSummary(tx, orgId, d.id);
    if (l?.owner_email) {
      const url = `${env.appOrigin.replace(/\/$/, '')}/b/${l.org_slug}/leads/${l.lead_id}`;
      await queueNotification(tx, {
        orgId, leadId: d.id, kind: 'lead_reminder', to: l.owner_email, dedupeKey: `remind:${d.id}:${new Date().toISOString().slice(0, 10)}`,
        subject: `[${l.org_name}] Reminder: ${personName(l)} is waiting`,
        body: `Hi ${l.owner_name ?? 'there'},\n\n${personName(l)}${l.company ? ` at ${l.company}` : ''} was assigned to you more than ${hours} hours ago and is still marked New (score ${l.score}).\n\nOpen the lead: ${url}\n\nSignal · ${l.org_name}`,
      });
    }
    await tx.execute(sql`UPDATE leads SET reminded_at = now() WHERE id = ${d.id}`);
  }
  return due.length;
}

/**
 * Builds leads from engagement that already exists (for example demo data or a newly connected
 * business). Notifications are off by default so nobody gets a flood of emails.
 */
export async function backfillLeads(tx: Tx, orgId: string, rulesetVersion: number, env: CrmEnv, notify = false): Promise<number> {
  const evs = rowsOf<{ event_id: string; class: Classification['class']; confidence: number | null; reasons: Classification['reasons'] }>(await tx.execute(sql`
    SELECT ec.event_id, ec.class, ec.confidence::float AS confidence, ec.reasons FROM event_classifications ec
    WHERE ec.organization_id = ${orgId} AND ec.ruleset_version = ${rulesetVersion} AND ec.class IN ('likely_human', 'known_automated')
    ORDER BY ec.occurred_at`));
  let n = 0;
  for (const e of evs) {
    const c: Classification = { class: e.class, confidence: e.confidence, humanScore: null, reasons: e.reasons, rulesetVersion };
    const r = await leadSignalFromEvent(tx, e.event_id, c, { ...env, notify });
    if (r && !r.duplicate) n++;
  }
  return n;
}
