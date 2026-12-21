import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { assignAbVariants, migrate, pgliteRunner, rowsOf, withTenant, type Db } from '@signal/db';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSafety } from '../src/deliverability';
import { dispatchOrg, type DispatchEnv } from '../src/dispatch';
import { createMailer } from '../src/mailer';

const id = () => randomUUID();
const g = id(), a = id(), dom = id(), mb = id(), mbPaused = id(), tpl = id();
let pg: PGlite;
let db: Db;
const ctx = { userId: null, groupId: g, orgIds: [a] };
const SECRET = Buffer.alloc(32, 7).toString('base64');
const env = (): DispatchEnv => ({
  mailer: createMailer(db, { EMAIL_MODE: 'capture' }), trackOrigin: 'https://t.test', secret: SECRET, crm: { appOrigin: 'http://app.test' }, minGapMs: 0, batch: 50,
});
const asOwner = async <T>(fn: () => Promise<T>) => { await pg.exec('RESET ROLE'); try { return await fn(); } finally { await pg.exec('SET ROLE signal_app'); } };

async function campaignWith(over: { window?: object; variants?: string[]; mailbox?: string }, contacts: { tz?: string }[]) {
  const camp = id();
  await asOwner(async () => {
    await pg.query(`INSERT INTO campaigns (id, organization_id, name, status, mailbox_id, template_id, send_window, subject_variants, started_at)
                    VALUES ($1,$2,'C','sending',$3,$4,$5,$6, now())`,
    [camp, a, over.mailbox ?? mb, tpl, over.window ? JSON.stringify(over.window) : null, over.variants ?? null]);
    for (const c of contacts) {
      const cid = id(), mid = id();
      await pg.query(`INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, recipient_type, lawful_basis, timezone)
                      VALUES ($1,$2,$3,$3,'Pat','corporate','legitimate_interests',$4)`, [cid, a, `${cid}@corp.test`, c.tz ?? null]);
      await pg.query(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,'queued')`, [mid, a, camp, cid, over.mailbox ?? mb, `k-${mid}`, `<${mid}@m.a.test>`]);
    }
  });
  return camp;
}
const msgs = (camp: string) => withTenant(db, ctx, async (tx) => rowsOf<{ status: string; subject: string | null; ab_variant: number | null; scheduled_for: string | null; blocked_reason: string | null }>(
  await tx.execute(sql`SELECT status, subject, ab_variant, scheduled_for::text, blocked_reason FROM messages WHERE campaign_id = ${camp} ORDER BY ab_variant NULLS LAST, id`)));

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  await pg.query(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await pg.query(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$2,'biz-a','A')`, [a, g]);
  await pg.query(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await pg.query(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit, status, paused_reason)
                  VALUES ($1,$3,$4,'jon@m.a.test','Jonathan','smtp',500,'active',NULL), ($2,$3,$4,'p@m.a.test','P','smtp',500,'paused','Auto-paused: test')`, [mb, mbPaused, a, dom]);
  await pg.query(`INSERT INTO templates (id, organization_id, name, subject, format, text_body) VALUES ($1,$2,'T','Template subject','text','Hello {{first_name}}')`, [tpl, a]);
  await pg.exec('SET ROLE signal_app');
});
afterAll(() => pg.close());

describe('dispatch with deliverability hooks', () => {
  it('sends each A/B variant with its own subject', async () => {
    const camp = await campaignWith({ variants: ['Hi {{first_name}} (A)', 'Quick one (B)'] }, [{}, {}, {}, {}]);
    expect(await withTenant(db, ctx, (tx) => assignAbVariants(tx, a, camp))).toEqual({ assigned: 4, held: 0 });
    await dispatchOrg(db, a, env());
    const rows = await msgs(camp);
    expect(rows.map((r) => [r.ab_variant, r.status, r.subject])).toEqual([
      [0, 'accepted', 'Hi Pat (A)'], [0, 'accepted', 'Hi Pat (A)'], [1, 'accepted', 'Quick one (B)'], [1, 'accepted', 'Quick one (B)'],
    ]);
  });

  it('defers mail outside the recipient-local send window to the next window start', async () => {
    const camp = await campaignWith({ window: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' } }, [{ tz: 'America/New_York' }, { tz: 'Europe/London' }]);
    // Wed 2026-06-10 10:00Z: 11:00 in London (send), 06:00 in New York (wait until 13:00Z).
    const s = await dispatchOrg(db, a, env(), new Date('2026-06-10T10:00:00Z'));
    expect(s).toMatchObject({ sent: 1, deferred: 1 });
    const rows = await msgs(camp);
    const waiting = rows.find((r) => r.status === 'queued');
    expect(new Date(waiting!.scheduled_for!).toISOString()).toBe('2026-06-10T13:00:00.000Z');
  });

  it('leaves mail for a paused mailbox queued instead of blocking it', async () => {
    const camp = await campaignWith({ mailbox: mbPaused }, [{}]);
    await dispatchOrg(db, a, env());
    expect((await msgs(camp)).map((r) => [r.status, r.blocked_reason])).toEqual([['queued', null]]);
  });

  it('the safety job pauses a campaign with too many hard bounces', async () => {
    const camp = await campaignWith({}, Array.from({ length: 50 }, () => ({})));
    await dispatchOrg(db, a, env());
    await asOwner(() => pg.query(`UPDATE messages SET bounce_type = 'hard' WHERE id IN (SELECT id FROM messages WHERE campaign_id = $1 LIMIT 5)`, [camp]));
    const r = await runSafety(db, a, 'http://app.test');
    expect(r.campaignsPaused).toBe(1);
    const [c] = await withTenant(db, ctx, async (tx) => rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM campaigns WHERE id = ${camp}`)));
    expect(c?.status).toBe('paused');
  });
});
