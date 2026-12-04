import { CURRENT_RULESET, type Ruleset } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { classifyStoredEvent } from './classify-event';
import { rebuildCampaignRollups } from './rollups';
import { rowsOf, withTenant, type Db } from './tenant';

/**
 * Classifies every event of one business under a ruleset version it has not been classified
 * under yet, then rebuilds that version's rollups. Run after releasing a new ruleset. Earlier
 * versions' rows are untouched, so old and new numbers can be compared.
 */
export async function reclassifyOrg(db: Db, orgId: string, ruleset: Ruleset = CURRENT_RULESET, batch = 500): Promise<number> {
  const ctx = { userId: null, groupId: null, orgIds: [orgId] };
  let total = 0;
  for (;;) {
    const n = await withTenant(db, ctx, async (tx) => {
      const ids = rowsOf<{ id: string }>(await tx.execute(sql`
        SELECT e.id FROM raw_events e
        WHERE e.organization_id = ${orgId}
          AND NOT EXISTS (SELECT 1 FROM event_classifications c WHERE c.event_id = e.id AND c.ruleset_version = ${ruleset.version})
        ORDER BY e.occurred_at LIMIT ${batch}`));
      for (const { id } of ids) await classifyStoredEvent(tx, id, ruleset);
      return ids.length;
    });
    total += n;
    if (n < batch) break;
  }
  await withTenant(db, ctx, async (tx) => {
    const camps = rowsOf<{ id: string }>(await tx.execute(sql`SELECT id FROM campaigns WHERE organization_id = ${orgId}`));
    for (const c of camps) await rebuildCampaignRollups(tx, orgId, c.id, ruleset.version);
  });
  return total;
}
