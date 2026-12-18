import { buildContext, classify, CURRENT_RULESET, type Classification, type Ruleset, type TrackedEvent } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { rowsOf, type Tx } from './tenant';

interface EvRow {
  id: string; message_id: string; type: 'open' | 'click'; link_id: string | null; occurred_at: Date | string;
  ip: string | null; user_agent: string | null; http_method: string; accept_language: string | null;
  asn: number | null; asn_org: string | null;
  browser_check_served: boolean; check_automation: boolean | null;
}
const toEvent = (r: EvRow): TrackedEvent => ({
  id: r.id, messageId: r.message_id, type: r.type, linkId: r.link_id, occurredAt: new Date(r.occurred_at),
  ip: r.ip, userAgent: r.user_agent, httpMethod: r.http_method, acceptLanguage: r.accept_language, asn: r.asn, asnOrg: r.asn_org,
  browserCheck: r.browser_check_served
    ? { served: true, passed: r.check_automation !== null, automationFlag: r.check_automation === true }
    : null,
});

/**
 * Loads everything the classifier needs for one event, classifies it and stores the result.
 * Idempotent: an existing (event, ruleset) classification is left untouched.
 * Returns null if the event does not exist in the current tenant scope.
 */
export async function classifyStoredEvent(
  tx: Tx,
  eventId: string,
  ruleset: Ruleset = CURRENT_RULESET,
): Promise<{ classification: Classification; campaignId: string | null; organizationId: string } | null> {
  const [ev] = rowsOf<EvRow & { organization_id: string }>(await tx.execute(sql`
    SELECT e.id, e.organization_id, e.message_id, e.type, e.link_id, e.occurred_at, host(e.ip) AS ip, e.user_agent, e.http_method,
           e.accept_language, e.asn, e.asn_org, e.browser_check_served, cc.automation_flag AS check_automation
    FROM raw_events e LEFT JOIN click_checks cc ON cc.event_id = e.id
    WHERE e.id = ${eventId} LIMIT 1`));
  if (!ev) return null;

  const [msg] = rowsOf<{ accepted_at: string | null; campaign_id: string | null; custom_workflow_id: string | null; reply_at: string | null }>(await tx.execute(sql`
    SELECT m.accepted_at, m.campaign_id, m.custom_workflow_id,
      (SELECT min(occurred_at) FROM inbound_events i WHERE i.message_id = m.id AND i.type = 'reply') AS reply_at
    FROM messages m WHERE m.id = ${ev.message_id}`));

  const siblings = rowsOf<EvRow>(await tx.execute(sql`
    SELECT e.id, e.organization_id, e.message_id, e.type, e.link_id, e.occurred_at, host(e.ip) AS ip, e.user_agent, e.http_method,
           e.accept_language, e.asn, e.asn_org, e.browser_check_served, cc.automation_flag AS check_automation
    FROM raw_events e LEFT JOIN click_checks cc ON cc.event_id = e.id
    WHERE e.organization_id = ${ev.organization_id} AND e.message_id = ${ev.message_id}`)).map(toEvent);

  const honeypots = rowsOf<{ id: string }>(await tx.execute(sql`
    SELECT id FROM links WHERE (campaign_id = ${msg?.campaign_id ?? null} OR custom_workflow_id = ${msg?.custom_workflow_id ?? null}) AND is_honeypot`));

  let nearby = 0;
  if (ev.type === 'click' && ev.ip) {
    const [n] = rowsOf<{ n: number }>(await tx.execute(sql`
      SELECT count(DISTINCT message_id)::int AS n FROM raw_events
      WHERE ip = ${ev.ip}::inet AND type = 'click' AND message_id <> ${ev.message_id}
        AND occurred_at BETWEEN ${new Date(ev.occurred_at)}::timestamptz - interval '60 seconds'
                            AND ${new Date(ev.occurred_at)}::timestamptz + interval '60 seconds'`));
    nearby = n?.n ?? 0;
  }

  const result = classify(toEvent(ev), buildContext(siblings, {
    acceptedAt: msg?.accepted_at ? new Date(msg.accepted_at) : null,
    honeypotLinkIds: new Set(honeypots.map((h) => h.id)),
    replyAt: msg?.reply_at ? new Date(msg.reply_at) : null,
    sameIpOtherMessagesNearby: nearby,
  }), ruleset);

  await tx.execute(sql`
    INSERT INTO event_classifications (event_id, occurred_at, organization_id, message_id, ruleset_version, class, confidence, reasons)
    VALUES (${ev.id}, ${new Date(ev.occurred_at)}, ${ev.organization_id}, ${ev.message_id}, ${ruleset.version},
            ${result.class}, ${result.confidence}, ${JSON.stringify(result.reasons)}::jsonb)
    ON CONFLICT (event_id, ruleset_version) DO NOTHING`);

  return { classification: result, campaignId: msg?.campaign_id ?? null, organizationId: ev.organization_id };
}
