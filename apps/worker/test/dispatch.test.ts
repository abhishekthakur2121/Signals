import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrate, pgliteRunner, rowsOf, withTenant, type Db } from '@signal/db';
import { verifyToken } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchOrg, sendNotifications, type DispatchEnv } from '../src/dispatch';
import { createMailer, type Mailer } from '../src/mailer';

const id = () => randomUUID();
const g = id(), a = id(), dom = id(), mb = id(), tpl = id(), camp = id(), link = id(), hp = id();
const ok = id(), blocked = id(), outsider = id(), m1 = id(), m2 = id(), m3 = id();
const SECRET = Buffer.alloc(32, 7).toString('base64');
let pg: PGlite;
let db: Db;
const ctx = { userId: null, groupId: g, orgIds: [a] };

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  const q = (s: string, p: unknown[] = []) => pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$2,'biz-a','A')`, [a, g]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit) VALUES ($1,$2,$3,'jon@m.a.test','Jonathan','smtp',100)`, [mb, a, dom]);
  await q(`INSERT INTO templates (id, organization_id, name, subject, format, text_body) VALUES ($1,$2,'T','Hi {{first_name|there}}','text','Hello {{first_name}}\n\nhttps://a.example/x')`, [tpl, a]);
  await q(`INSERT INTO campaigns (id, organization_id, name, status, mailbox_id, template_id) VALUES ($1,$2,'C','sending',$3,$4)`, [camp, a, mb, tpl]);
  await q(`INSERT INTO links (id, organization_id, campaign_id, url, label, is_honeypot) VALUES ($1,$3,$4,'https://a.example/x','x',false), ($2,$3,$4,'https://t.test/hp','trap',true)`, [link, hp, a, camp]);
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, recipient_type, lawful_basis, status) VALUES
    ($1,$4,'pat@corp.test','pat@corp.test','Pat','corporate','legitimate_interests','active'),
    ($2,$4,'gone@corp.test','gone@corp.test','Gone','corporate','legitimate_interests','unsubscribed'),
    ($3,$4,'boss@bigcorp.test','boss@bigcorp.test','Boss','corporate','legitimate_interests','active')`, [ok, blocked, outsider, a]);
  await q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status) VALUES
    ($1,$4,$5,$6,$9,'k1','<k1@m.a.test>','queued'), ($2,$4,$5,$7,$9,'k2','<k2@m.a.test>','queued'), ($3,$4,$5,$8,$9,'k3','<k3@m.a.test>','queued')`,
    [m1, m2, m3, a, camp, ok, blocked, outsider, mb]);
  await pg.exec('SET ROLE signal_app');
});
afterAll(() => pg.close());

const envWith = (mailer: Mailer): DispatchEnv => ({ mailer, trackOrigin: 'https://t.test', secret: SECRET, crm: { appOrigin: 'http://app.test' }, minGapMs: 0, batch: 50 });

describe('send pipeline', () => {
  it('capture mode: sends eligible mail into the test inbox, blocks ineligible mail with a reason', async () => {
    // Allowlist-style fake: capture everything except one outside domain (mirrors smtp mode).
    const capture = createMailer(db, { EMAIL_MODE: 'capture' });
    const safe: Mailer = { ...capture, allowed: (to) => !to.endsWith('@bigcorp.test') };
    const s = await dispatchOrg(db, a, envWith(safe));
    expect(s).toMatchObject({ sent: 1, blocked: 2 });
    const rows = await withTenant(db, ctx, async (tx) => rowsOf<{ id: string; status: string; blocked_reason: string | null; subject: string | null; sent_via: string | null }>(await tx.execute(sql`
      SELECT id, status, blocked_reason, subject, sent_via FROM messages ORDER BY idempotency_key`)));
    expect(rows[0]).toMatchObject({ status: 'accepted', subject: 'Hi Pat', sent_via: 'capture' });
    expect(rows[1]).toMatchObject({ status: 'blocked', blocked_reason: 'contact_status: unsubscribed' });
    expect(rows[2]).toMatchObject({ status: 'blocked', blocked_reason: 'not on EMAIL_ALLOWLIST (test safety)' });
  });

  it('the captured email has signed tracked links, the hidden trap link and one-click unsubscribe', async () => {
    const [c] = await withTenant(db, ctx, async (tx) => rowsOf<{ html_body: string; text_body: string; headers: Record<string, string>; to_addr: string }>(await tx.execute(sql`
      SELECT html_body, text_body, headers, to_addr FROM mail_captures WHERE message_id = ${m1}`)));
    expect(c?.to_addr).toBe('pat@corp.test');
    const tokens = [...c!.html_body.matchAll(/https:\/\/t\.test\/c\/([A-Za-z0-9_\-.]+)/g)].map((m) => verifyToken(m[1]!, SECRET));
    expect(tokens.map((t) => t?.l).sort()).toEqual([hp, link].sort());
    expect(c!.html_body).toMatch(/aria-hidden="true" tabindex="-1" style="display:none/);
    expect(c!.text_body).not.toContain('t.test/c/' + '"'); // text part has the visible link only
    expect(c!.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(c!.headers['Message-ID']).toBe('<k1@m.a.test>');
  });

  it('delivered campaign mail is enrolled in the follow-up workflows; follow-ups thread under the original', async () => {
    const e = await withTenant(db, ctx, async (tx) => rowsOf(await tx.execute(sql`SELECT 1 FROM workflow_enrollments WHERE message_id = ${m1}`)));
    expect(e).toHaveLength(2);
    const f = id();
    await withTenant(db, ctx, (tx) => tx.execute(sql`
      INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, kind, parent_message_id, followup_text)
      VALUES (${f}, ${a}, ${camp}, ${ok}, ${mb}, 'wf:test', '<f1@m.a.test>', 'queued', 'followup', ${m1}, 'Hi {{first_name}}, any thoughts?')`));
    await dispatchOrg(db, a, envWith(createMailer(db, { EMAIL_MODE: 'capture' })));
    const [c] = await withTenant(db, ctx, async (tx) => rowsOf<{ subject: string; text_body: string; headers: Record<string, string> }>(await tx.execute(sql`
      SELECT subject, text_body, headers FROM mail_captures WHERE message_id = ${f}`)));
    expect(c?.subject).toBe('Re: Hi Pat');
    expect(c?.text_body).toContain('Hi Pat, any thoughts?');
    expect(c?.headers['In-Reply-To']).toBe('<k1@m.a.test>');
  });

  it('smtp mode refuses to start without an allowlist', () => {
    expect(() => createMailer(db, { EMAIL_MODE: 'smtp', SMTP_URL: 'smtp://u:p@localhost:2525' })).toThrow(/EMAIL_ALLOWLIST/);
  });

  it('owner alerts go to the test inbox and are blocked for non-allowlisted owners', async () => {
    await withTenant(db, ctx, (tx) => tx.execute(sql`
      INSERT INTO notifications (organization_id, kind, to_email, subject, text_body, dedupe_key) VALUES
      (${a}, 'lead_assigned', 'jonathan@corp.test', 'New lead', 'x', 'n1'), (${a}, 'lead_assigned', 'someone@bigcorp.test', 'New lead', 'x', 'n2')`));
    const capture = createMailer(db, { EMAIL_MODE: 'capture' });
    const n = await sendNotifications(db, a, envWith({ ...capture, allowed: (to) => !to.endsWith('@bigcorp.test') }));
    expect(n).toBe(1);
    const rows = await withTenant(db, ctx, async (tx) => rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM notifications ORDER BY dedupe_key`)));
    expect(rows.map((r) => r.status)).toEqual(['sent', 'blocked']);
  });
});

describe('archived businesses', () => {
  const owner = async (s: string, p: unknown[] = []) => { await pg.exec('RESET ROLE'); await pg.query(s, p); await pg.exec('SET ROLE signal_app'); };

  it('send nothing while archived (mail and alerts wait), and send again once unarchived, with the footer address', async () => {
    const m = id(), c = id();
    await owner(`INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, recipient_type, lawful_basis) VALUES ($1,$2,'kim@corp.test','kim@corp.test','Kim','corporate','legitimate_interests')`, [c, a]);
    await owner(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status) VALUES ($1,$2,$3,$4,$5,'k-arch','<k-arch@m.a.test>','queued')`, [m, a, camp, c, mb]);
    await owner(`INSERT INTO notifications (organization_id, kind, to_email, subject, text_body, dedupe_key) VALUES ($1, 'lead_assigned', 'jonathan@corp.test', 'New lead', 'x', 'n-arch')`, [a]);
    await owner(`INSERT INTO business_profiles (organization_id, legal_name, address_line1, city, postal_code, country) VALUES ($1, 'A Ltd', '1 High St', 'Leeds', 'LS1 4AP', 'GB')
                 ON CONFLICT (organization_id) DO UPDATE SET legal_name = EXCLUDED.legal_name, address_line1 = EXCLUDED.address_line1, city = EXCLUDED.city, postal_code = EXCLUDED.postal_code`, [a]);
    await owner(`UPDATE organizations SET archived_at = now() WHERE id = $1`, [a]);

    const env = envWith(createMailer(db, { EMAIL_MODE: 'capture' }));
    expect(await dispatchOrg(db, a, env)).toMatchObject({ sent: 0, blocked: 0, failed: 0 });
    expect(await sendNotifications(db, a, env)).toBe(0);
    const state = () => withTenant(db, ctx, async (tx) => ({
      msg: rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM messages WHERE id = ${m}`))[0]?.status,
      alert: rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM notifications WHERE dedupe_key = 'n-arch'`))[0]?.status,
    }));
    expect(await state()).toEqual({ msg: 'queued', alert: 'queued' });

    await owner(`UPDATE organizations SET archived_at = NULL WHERE id = $1`, [a]);
    expect(await dispatchOrg(db, a, env)).toMatchObject({ sent: 1 });
    expect(await sendNotifications(db, a, env)).toBe(1);
    expect(await state()).toEqual({ msg: 'accepted', alert: 'sent' });
    const [cap] = await withTenant(db, ctx, async (tx) => rowsOf<{ text_body: string; html_body: string }>(await tx.execute(sql`
      SELECT text_body, html_body FROM mail_captures WHERE message_id = ${m}`)));
    expect(cap?.text_body).toContain('A Ltd, 1 High St, Leeds, LS1 4AP, United Kingdom');
    expect(cap?.html_body).toContain('A Ltd, 1 High St, Leeds, LS1 4AP, United Kingdom<br>');
  });
});
