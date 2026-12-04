import { sql } from 'drizzle-orm';
import type { Tx } from './tenant';

/**
 * Recomputes rollup_campaign_daily for one campaign and ruleset version from raw data.
 * Idempotent (delete + insert in the caller's transaction), so it is safe to rerun after
 * worker crashes, duplicate jobs or a classification-rules upgrade.
 *
 * Metric definitions (see docs/metrics.md):
 *   attempted        messages that reached dispatch (excludes blocked/queued)
 *   accepted         receiving server returned 2xx; NOT inbox placement
 *   raw_opens        distinct messages with any open event (indicative only)
 *   human_opens      distinct messages with >=1 open classified likely_human
 *   machine_opens    distinct messages whose opens include a machine_open and no likely_human
 *   raw_clicks       all click events
 *   human_clicks     click events classified likely_human
 *   automated/uncertain/unknown_clicks  click events by class
 */
export async function rebuildCampaignRollups(
  tx: Tx,
  organizationId: string,
  campaignId: string,
  rulesetVersion: number,
): Promise<void> {
  await tx.execute(sql`
    DELETE FROM rollup_campaign_daily
    WHERE organization_id = ${organizationId} AND campaign_id = ${campaignId}
      AND ruleset_version = ${rulesetVersion}
  `);
  await tx.execute(sql`
    WITH msgs AS (
      SELECT id, status, bounce_type, created_at, accepted_at
      FROM messages WHERE organization_id = ${organizationId} AND campaign_id = ${campaignId}
    ),
    ev AS (
      SELECT e.message_id, e.type, e.occurred_at, c.class
      FROM raw_events e
      JOIN msgs m ON m.id = e.message_id
      LEFT JOIN event_classifications c
        ON c.event_id = e.id AND c.ruleset_version = ${rulesetVersion}
      WHERE e.organization_id = ${organizationId}
    ),
    open_msgs AS (
      SELECT message_id, min(occurred_at)::date AS day,
             bool_or(class = 'likely_human') AS any_human,
             bool_or(class = 'machine_open') AS any_machine
      FROM ev WHERE type = 'open' GROUP BY message_id
    ),
    inbound AS (
      SELECT i.type, i.occurred_at::date AS day FROM inbound_events i
      JOIN msgs m ON m.id = i.message_id
      WHERE i.organization_id = ${organizationId}
    ),
    rows AS (
      SELECT created_at::date AS day, 1 AS attempted, 0 AS accepted, 0 AS hard, 0 AS soft,
             0 AS ro, 0 AS ho, 0 AS mo, 0 AS rc, 0 AS hc, 0 AS ac, 0 AS uc, 0 AS kc,
             0 AS rep, 0 AS uns, 0 AS cmp, 0 AS conv
        FROM msgs WHERE status NOT IN ('queued', 'blocked')
      UNION ALL SELECT accepted_at::date, 0,1,0,0, 0,0,0, 0,0,0,0,0, 0,0,0,0 FROM msgs WHERE accepted_at IS NOT NULL
      UNION ALL SELECT created_at::date, 0,0,
             (bounce_type = 'hard')::int, (bounce_type = 'soft')::int,
             0,0,0, 0,0,0,0,0, 0,0,0,0 FROM msgs WHERE bounce_type IS NOT NULL
      UNION ALL SELECT day, 0,0,0,0, 1, any_human::int, (any_machine AND NOT any_human)::int,
             0,0,0,0,0, 0,0,0,0 FROM open_msgs
      UNION ALL SELECT occurred_at::date, 0,0,0,0, 0,0,0, 1,
             (class = 'likely_human')::int, (class = 'known_automated')::int,
             (class = 'uncertain')::int, (class IS NULL OR class = 'unknown')::int,
             0,0,0,0 FROM ev WHERE type = 'click'
      UNION ALL SELECT day, 0,0,0,0, 0,0,0, 0,0,0,0,0,
             (type = 'reply')::int, (type = 'unsubscribe')::int,
             (type = 'complaint')::int, (type = 'conversion')::int FROM inbound
    )
    INSERT INTO rollup_campaign_daily (
      organization_id, campaign_id, day, ruleset_version, attempted, accepted, hard_bounces,
      soft_bounces, raw_opens, human_opens, machine_opens, raw_clicks, human_clicks,
      automated_clicks, uncertain_clicks, unknown_clicks, replies, unsubscribes, complaints, conversions)
    SELECT ${organizationId}, ${campaignId}, day, ${rulesetVersion},
           sum(attempted), sum(accepted), sum(hard), sum(soft), sum(ro), sum(ho), sum(mo),
           sum(rc), sum(hc), sum(ac), sum(uc), sum(kc), sum(rep), sum(uns), sum(cmp), sum(conv)
    FROM rows GROUP BY day
  `);
}
