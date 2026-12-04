import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emailHash } from '../src/email';
import { checkEligibility } from '../src/eligibility';
import { withTenant } from '../src/tenant';
import { asApp, asOwner, freshDb } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const group = randomUUID();
const org = randomUUID();
const ctx = { userId: null, groupId: group, orgIds: [org] };
let mailbox = '';
let campaign = '';

async function makeMessage(over: { email?: string; recipientType?: string; lawfulBasis?: string | null } = {}) {
  await asOwner(env.pg);
  const contact = randomUUID();
  const email = over.email ?? `${contact}@corp.test`;
  await env.pg.query(
    `INSERT INTO contacts (id, organization_id, email, email_normalized, recipient_type, lawful_basis)
     VALUES ($1, $2, $3, lower($3), $4, $5)`,
    [contact, org, email, over.recipientType ?? 'corporate', over.lawfulBasis === undefined ? 'legitimate_interests' : over.lawfulBasis],
  );
  const id = randomUUID();
  await env.pg.query(
    `INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, org, campaign, contact, mailbox, `key-${id}`, `<${id}@test>`],
  );
  await asApp(env.pg);
  return { id, email };
}

const check = (id: string) => withTenant(env.db, ctx, (tx) => checkEligibility(tx, id));

beforeAll(async () => {
  env = await freshDb();
  const { pg } = env;
  await pg.query(`INSERT INTO groups (id, name) VALUES ($1, 'G')`, [group]);
  await pg.query(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1, $2, 'biz', 'Biz')`, [org, group]);
  const domain = randomUUID();
  mailbox = randomUUID();
  campaign = randomUUID();
  await pg.query(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1, $2, 'mail.biz.test')`, [domain, org]);
  await pg.query(
    `INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit)
     VALUES ($1, $2, $3, 'sam@mail.biz.test', 'Sam', 'google', 50)`,
    [mailbox, org, domain],
  );
  await pg.query(
    `INSERT INTO campaigns (id, organization_id, name, status, domain_id, mailbox_id) VALUES ($1, $2, 'C', 'sending', $3, $4)`,
    [campaign, org, domain, mailbox],
  );
  await asApp(pg);
});

afterAll(() => env.pg.close());

describe('pre-send eligibility', () => {
  it('allows an eligible corporate recipient', async () => {
    const m = await makeMessage();
    expect(await check(m.id)).toEqual({ ok: true });
  });

  it('blocks a business-level suppression', async () => {
    const m = await makeMessage();
    await asOwner(env.pg);
    await env.pg.query(`INSERT INTO suppressions (group_id, organization_id, email_hash, reason) VALUES ($1, $2, $3, 'unsubscribe')`, [
      group, org, emailHash(m.email),
    ]);
    await asApp(env.pg);
    expect(await check(m.id)).toMatchObject({ ok: false, reason: 'suppressed', detail: 'unsubscribe' });
  });

  it('blocks a group-wide suppression, even with different casing', async () => {
    const m = await makeMessage({ email: `Mixed.${randomUUID()}@Corp.test` });
    await asOwner(env.pg);
    await env.pg.query(`INSERT INTO suppressions (group_id, email_hash, reason) VALUES ($1, $2, 'complaint')`, [
      group, emailHash(m.email.toLowerCase()),
    ]);
    await asApp(env.pg);
    expect(await check(m.id)).toMatchObject({ ok: false, reason: 'suppressed' });
  });

  it('blocks unknown recipient types (PECR default)', async () => {
    const m = await makeMessage({ recipientType: 'unknown' });
    expect(await check(m.id)).toMatchObject({ ok: false, reason: 'recipient_type_unknown' });
  });

  it('blocks individual subscribers on legitimate interests alone', async () => {
    const m = await makeMessage({ recipientType: 'individual', lawfulBasis: 'legitimate_interests' });
    expect(await check(m.id)).toMatchObject({ ok: false, reason: 'no_lawful_basis' });
  });

  it('blocks when the campaign is paused', async () => {
    const m = await makeMessage();
    await asOwner(env.pg);
    await env.pg.query(`UPDATE campaigns SET status = 'paused' WHERE id = $1`, [campaign]);
    await asApp(env.pg);
    expect(await check(m.id)).toMatchObject({ ok: false, reason: 'campaign_not_active' });
    await asOwner(env.pg);
    await env.pg.query(`UPDATE campaigns SET status = 'sending' WHERE id = $1`, [campaign]);
    await asApp(env.pg);
  });

  it("cannot see another business's message at all", async () => {
    const m = await makeMessage();
    const other = { userId: null, groupId: group, orgIds: [randomUUID()] };
    const r = await withTenant(env.db, other, (tx) => checkEligibility(tx, m.id));
    expect(r).toMatchObject({ ok: false, reason: 'message_not_found' });
  });
});
