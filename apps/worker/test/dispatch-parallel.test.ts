import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrate, pgliteRunner, rowsOf, withTenant, type Db } from '@signal/db';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchOrg } from '../src/dispatch';
import { createMailer } from '../src/mailer';

const id = () => randomUUID();
const g = id(), a = id(), dom = id(), mb1 = id(), mb2 = id(), tpl = id(), c1 = id(), c2 = id();
let pg: PGlite;
let db: Db;
const ctx = { userId: null, groupId: g, orgIds: [a] };
const N = 12;

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  const q = (s: string, p: unknown[] = []) => pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$2,'biz-a','A')`, [a, g]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit) VALUES
    ($1,$3,$4,'one@m.a.test','One','smtp',1000), ($2,$3,$4,'two@m.a.test','Two','smtp',4)`, [mb1, mb2, a, dom]);
  await q(`INSERT INTO templates (id, organization_id, name, subject, format, text_body) VALUES ($1,$2,'T','Hi','text','Hello')`, [tpl, a]);
  await q(`INSERT INTO campaigns (id, organization_id, name, status, mailbox_id, template_id) VALUES ($1,$3,'C1','sending',$4,$5), ($2,$3,'C2','sending',$6,$5)`, [c1, c2, a, mb1, tpl, mb2]);
  for (let i = 0; i < N; i++) {
    const ct = id(), mb = i % 2 ? mb2 : mb1, cp = i % 2 ? c2 : c1;
    await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, recipient_type, lawful_basis) VALUES ($1,$2,$3,$3,'corporate','legitimate_interests')`, [ct, a, `p${i}@corp.test`]);
    await q(`INSERT INTO messages (organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header) VALUES ($1,$2,$3,$4,$5,$6)`,
      [a, cp, ct, mb, `k${i}`, `<k${i}@m.a.test>`]);
  }
  await pg.exec('SET ROLE signal_app');
});
afterAll(() => pg.close());

describe('parallel dispatch (SEND_CONCURRENCY > 1)', () => {
  it('sends several mailboxes at once in capture mode and still enforces each mailbox\'s daily limit', async () => {
    const mailer = createMailer(db, { EMAIL_MODE: 'capture' });
    const s = await dispatchOrg(db, a, { mailer, trackOrigin: 'https://t.test', secret: Buffer.alloc(32, 7).toString('base64'), crm: { appOrigin: 'http://app.test' }, minGapMs: 0, batch: 100, concurrency: 4 });
    expect(s).toMatchObject({ sent: N / 2 + 4, blocked: 0, failed: 0, deferred: N / 2 - 4 });
    const rows = await withTenant(db, ctx, async (tx) => rowsOf<{ mailbox_id: string; status: string; n: number }>(await tx.execute(sql`
      SELECT mailbox_id, status, count(*)::int AS n FROM messages GROUP BY 1, 2 ORDER BY 1, 2`)));
    expect(rows).toEqual(expect.arrayContaining([
      { mailbox_id: mb1, status: 'accepted', n: N / 2 },
      { mailbox_id: mb2, status: 'accepted', n: 4 },
      { mailbox_id: mb2, status: 'queued', n: N / 2 - 4 },
    ]));
    const [cap] = await withTenant(db, ctx, async (tx) => rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM mail_captures`)));
    expect(cap?.n).toBe(N / 2 + 4);
  });
});
