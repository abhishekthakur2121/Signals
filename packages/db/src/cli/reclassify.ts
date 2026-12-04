// Classifies all events under the current ruleset and rebuilds its rollups, business by business.
// Run once after deploying a new ruleset version: npm run db:reclassify
import { CURRENT_RULESET } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { createDb } from '../client';
import { reclassifyOrg } from '../reclassify';
import { rowsOf, withTenant } from '../tenant';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const { db, close } = createDb(url, { max: 1 });
try {
  const orgs = await withTenant(db, { userId: null, groupId: null, orgIds: [] }, async (tx) =>
    rowsOf<{ organization_id: string }>(await tx.execute(sql`SELECT organization_id FROM all_org_scopes()`)));
  for (const { organization_id } of orgs) {
    const n = await reclassifyOrg(db, organization_id);
    console.log(`${organization_id}: ${n} events classified under v${CURRENT_RULESET.version}`);
  }
} finally {
  await close();
}
