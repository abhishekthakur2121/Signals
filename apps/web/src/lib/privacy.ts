import 'server-only';
import { normalizeEmail, rowsOf, type Tx } from '@signal/db';
import { sql } from 'drizzle-orm';

/** UK GDPR data-subject tooling. All functions run inside withTenant narrowed to one business. */

export interface ContactSummary {
  id: string; email: string; firstName: string | null; lastName: string | null; company: string | null;
  status: string; recipientType: string; lawfulBasis: string | null; source: string | null;
  collectedAt: string | null; privacyNoticeVersion: string | null; createdAt: string;
  messages: number; events: number; suppressed: boolean;
}

export async function findContact(tx: Tx, orgId: string, email: string): Promise<ContactSummary | null> {
  const norm = normalizeEmail(email);
  const [c] = rowsOf<ContactSummary>(await tx.execute(sql`
    SELECT c.id, c.email, c.first_name AS "firstName", c.last_name AS "lastName", c.company, c.status,
      c.recipient_type AS "recipientType", c.lawful_basis AS "lawfulBasis", c.source,
      c.collected_at::text AS "collectedAt", c.privacy_notice_version AS "privacyNoticeVersion", c.created_at::text AS "createdAt",
      (SELECT count(*)::int FROM messages m WHERE m.contact_id = c.id) AS messages,
      (SELECT count(*)::int FROM raw_events e JOIN messages m ON m.id = e.message_id WHERE m.contact_id = c.id AND e.organization_id = ${orgId}) AS events,
      EXISTS (SELECT 1 FROM suppressions s WHERE s.organization_id = ${orgId} AND s.email_hash = sha256(convert_to(c.email_normalized, 'UTF8'))) AS suppressed
    FROM contacts c WHERE c.organization_id = ${orgId} AND c.email_normalized = ${norm}`));
  return c ?? null;
}

/**
 * Subject access request (Art. 15): everything held about one contact in one business, as JSON.
 * Includes the reasons behind every engagement classification, so the person can see how
 * automated decisions about their clicks were made.
 */
export async function exportContactData(tx: Tx, orgId: string, contactId: string) {
  const one = async <R>(q: ReturnType<typeof sql>) => rowsOf<R>(await tx.execute(q));
  const [contact] = await one<Record<string, unknown>>(sql`
    SELECT id, email, first_name, last_name, company, status, recipient_type, lawful_basis, consent_evidence, source,
      collected_at, privacy_notice_version, custom_fields, tags, created_at, updated_at
    FROM contacts WHERE organization_id = ${orgId} AND id = ${contactId}`);
  if (!contact) return null;
  const messages = await one(sql`
    SELECT m.id, c.name AS campaign, m.status, m.accepted_at, m.created_at, m.bounce_type
    FROM messages m LEFT JOIN campaigns c ON c.id = m.campaign_id
    WHERE m.organization_id = ${orgId} AND m.contact_id = ${contactId} ORDER BY m.created_at`);
  const events = await one(sql`
    SELECT e.id, e.message_id, e.type, l.url AS link, e.occurred_at, host(e.ip) AS ip, e.user_agent, e.accept_language,
      e.asn_org AS network, e.browser_check_served, (cc.event_id IS NOT NULL) AS browser_check_reported,
      k.ruleset_version, k.class, k.confidence, k.reasons
    FROM raw_events e
    JOIN messages m ON m.id = e.message_id
    LEFT JOIN links l ON l.id = e.link_id
    LEFT JOIN click_checks cc ON cc.event_id = e.id
    LEFT JOIN event_classifications k ON k.event_id = e.id
    WHERE e.organization_id = ${orgId} AND m.contact_id = ${contactId} ORDER BY e.occurred_at, k.ruleset_version`);
  const inbound = await one(sql`
    SELECT i.type, i.occurred_at FROM inbound_events i JOIN messages m ON m.id = i.message_id
    WHERE i.organization_id = ${orgId} AND m.contact_id = ${contactId} ORDER BY i.occurred_at`);
  const suppressions = await one(sql`
    SELECT s.reason, s.created_at FROM suppressions s, contacts c
    WHERE c.id = ${contactId} AND s.organization_id = ${orgId} AND s.email_hash = sha256(convert_to(c.email_normalized, 'UTF8'))`);
  return {
    generated_at: new Date().toISOString(),
    notes: [
      'Engagement classes estimate whether an email open or link click was made by a person or by automated software (for example an email security scanner). They are used only to report campaign results; they do not produce legal or similarly significant effects.',
      'IP address and browser details are removed automatically after the retention period set for this business.',
    ],
    contact, messages, tracking_events: events, replies_and_other_events: inbound, suppressions,
  };
}
