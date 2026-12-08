import { randomUUID } from 'node:crypto';
import type { Classification } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { audiencePreview, extractUrls, startCampaign } from '../src/campaigns';
import { leadSignalFromEvent, leadSignalFromReply, recordInboundSubmission } from '../src/crm';
import { rowsOf, withTenant, type Tx } from '../src/tenant';
import { enrollAfterSend, runDueEnrollments } from '../src/workflows';
import { asApp, freshDb } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const id = () => randomUUID();
const g = id(), a = id(), b = id(), dom = id(), mb = id(), camp = id(), linkA = id(), linkB = id(), hp = id();
const c1 = id(), c2 = id(), c3 = id(), m1 = id(), m2 = id(), m3 = id(), own1 = id(), own2 = id();
const ctxA = { userId: null, groupId: g, orgIds: [a] };
const ctxB = { userId: null, groupId: g, orgIds: [b] };
const crm = { appOrigin: 'http://app.test' };
const human: Classification = { class: 'likely_human', confidence: 0.8, humanScore: 0.8, reasons: [], rulesetVersion: 2 };
const bot: Classification = { class: 'known_automated', confidence: 0.9, humanScore: 0.1, reasons: [{ rule: 'honeypot_clicked', weight: -1, detail: 'x' }], rulesetVersion: 2 };
const q = (s: string, p: unknown[] = []) => env.pg.query(s, p);
const inA = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(env.db, ctxA, fn);

let evN = 0;
async function click(msg: string, link: string, cls: Classification['class'] = 'likely_human', type: 'click' | 'open' = 'click') {
  const ev = id();
  await env.pg.query(`SET ROLE NONE`).catch(() => undefined);
  await withTenant(env.db, ctxA, async (tx) => {
    await tx.execute(sql`INSERT INTO raw_events (id, organization_id, message_id, link_id, type, occurred_at)
      VALUES (${ev}, ${a}, ${msg}, ${type === 'click' ? link : null}, ${type}, now() - make_interval(secs => ${100 - evN++}))`);
    await tx.execute(sql`INSERT INTO event_classifications (event_id, occurred_at, organization_id, message_id, ruleset_version, class, confidence, reasons)
      SELECT id, occurred_at, organization_id, message_id, 2, ${cls}, 0.8, '[]'::jsonb FROM raw_events WHERE id = ${ev}`);
  });
  return ev;
}

beforeAll(async () => {
  env = await freshDb();
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$3,'biz-a','A'), ($2,$3,'biz-b','B')`, [a, b, g]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider) VALUES ($1,$2,$3,'x@m.a.test','Xavier','smtp')`, [mb, a, dom]);
  await q(`INSERT INTO campaigns (id, organization_id, name, status, mailbox_id) VALUES ($1,$2,'Spring','sending',$3)`, [camp, a, mb]);
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, company, recipient_type, lawful_basis) VALUES
           ($1,$4,'pat@corp.test','pat@corp.test','Pat','Corp','corporate','legitimate_interests'),
           ($2,$4,'kim@corp.test','kim@corp.test','Kim','Corp','corporate','legitimate_interests'),
           ($3,$4,'bo@corp.test','bo@corp.test','Bo','Corp','corporate','legitimate_interests')`, [c1, c2, c3, a]);
  await q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, accepted_at, subject) VALUES
           ($1,$4,$5,$6,$9,'k1','<k1@m.a.test>','accepted', now() - interval '5 days','Hello'),
           ($2,$4,$5,$7,$9,'k2','<k2@m.a.test>','accepted', now() - interval '5 days','Hello'),
           ($3,$4,$5,$8,$9,'k3','<k3@m.a.test>','accepted', now() - interval '5 days','Hello')`, [m1, m2, m3, a, camp, c1, c2, c3, mb]);
  await q(`INSERT INTO links (id, organization_id, campaign_id, url, label, is_honeypot) VALUES
           ($1,$4,$5,'https://a.example/pricing','Pricing',false), ($2,$4,$5,'https://a.example/case','Case study',false),
           ($3,$4,$5,'https://t.test/hp','Hidden bot trap',true)`, [linkA, linkB, hp, a, camp]);
  await q(`INSERT INTO lead_owners (id, organization_id, name, email, created_at) VALUES
           ($1,$3,'Jonathan','jonathan@a.test', now() - interval '2 minutes'), ($2,$3,'Priya','priya@a.test', now() - interval '1 minute')`, [own1, own2, a]);
  await asApp(env.pg);
});
afterAll(() => env.pg.close());

describe('prebuilt workflows', () => {
  it('every business gets the nine prebuilt workflows automatically, compliance stop is locked on', async () => {
    const rows = await inA(async (tx) => rowsOf<{ key: string; is_active: boolean; locked: boolean }>(await tx.execute(sql`SELECT key, is_active, locked FROM workflows ORDER BY sort`)));
    expect(rows).toHaveLength(9);
    expect(rows.find((r) => r.key === 'unsubscribe_stop')).toMatchObject({ is_active: true, locked: true });
    expect(rows.find((r) => r.key === 'clicked_no_reply_followup')?.is_active).toBe(false);
  });
});

describe('lead scoring and assignment', () => {
  it('a genuine click creates a lead, assigns the first owner and queues an alert to them', async () => {
    const ev = await click(m1, linkA);
    const r = await inA((tx) => leadSignalFromEvent(tx, ev, human, crm));
    expect(r?.assignedTo?.name).toBe('Jonathan');
    const [lead] = await inA(async (tx) => rowsOf<{ score: number; status: string; genuine_clicks: number }>(await tx.execute(sql`SELECT score, status, genuine_clicks FROM leads WHERE contact_id = ${c1}`)));
    expect(lead).toMatchObject({ score: 30, status: 'new', genuine_clicks: 1 });
    const [n] = await inA(async (tx) => rowsOf<{ to_email: string; subject: string; text_body: string }>(await tx.execute(sql`SELECT to_email, subject, text_body FROM notifications`)));
    expect(n?.to_email).toBe('jonathan@a.test');
    expect(n?.text_body).toContain('http://app.test/b/biz-a/leads/');
    expect(n?.text_body).toContain('Pricing');
  });

  it('the same link again adds nothing; another link adds 10; a retried job never double-scores', async () => {
    const again = await click(m1, linkA);
    expect(await inA((tx) => leadSignalFromEvent(tx, again, human, crm))).toBeNull();
    const other = await click(m1, linkB);
    await inA((tx) => leadSignalFromEvent(tx, other, human, crm));
    const dup = await inA((tx) => leadSignalFromEvent(tx, other, human, crm));
    expect(dup).toBeNull(); // already scored for this link
    const [lead] = await inA(async (tx) => rowsOf<{ score: number }>(await tx.execute(sql`SELECT score FROM leads WHERE contact_id = ${c1}`)));
    expect(lead?.score).toBe(40);
  });

  it('round robin: the next lead goes to the owner assigned least recently', async () => {
    const ev = await click(m2, linkA);
    const r = await inA((tx) => leadSignalFromEvent(tx, ev, human, crm));
    expect(r?.assignedTo?.name).toBe('Priya');
  });

  it('bot clicks never create a lead and tag the contact as bot-only', async () => {
    const ev = await click(m3, hp, 'known_automated');
    expect(await inA((tx) => leadSignalFromEvent(tx, ev, bot, crm))).toBeNull();
    const [c] = await inA(async (tx) => rowsOf<{ tags: string[]; leads: number }>(await tx.execute(sql`
      SELECT tags, (SELECT count(*)::int FROM leads WHERE contact_id = ${c3}) AS leads FROM contacts WHERE id = ${c3}`)));
    expect(c?.leads).toBe(0);
    expect(c?.tags).toContain('bot-clicks-only');
  });

  it('other businesses cannot see the leads', async () => {
    const rows = await withTenant(env.db, ctxB, async (tx) => rowsOf(await tx.execute(sql`SELECT * FROM leads`)));
    expect(rows).toHaveLength(0);
  });
});

describe('timed follow-ups', () => {
  it('enrols delivered campaign emails in the active follow-up workflows', async () => {
    const n = await inA(async (tx) => (await enrollAfterSend(tx, a, m1, new Date(Date.now() - 5 * 86400_000)))
      + (await enrollAfterSend(tx, a, m3, new Date(Date.now() - 5 * 86400_000))));
    expect(n).toBe(4); // no-engagement + opened-no-click for each (clicked-no-reply is off by default)
  });

  it('bot-only engagement still gets the no-engagement follow-up; genuine clickers do not', async () => {
    const r = await inA((tx) => runDueEnrollments(tx, a, 2));
    expect(r.queued).toBe(1);
    const f = await inA(async (tx) => rowsOf<{ contact_id: string; kind: string; parent_message_id: string; followup_text: string }>(await tx.execute(sql`
      SELECT contact_id, kind, parent_message_id, followup_text FROM messages WHERE kind = 'followup'`)));
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ contact_id: c3, parent_message_id: m3 });
    expect(f[0]!.followup_text).toContain('{{first_name|there}}');
  });

  it('a reply stops waiting follow-ups and alerts the owner', async () => {
    await inA((tx) => enrollAfterSend(tx, a, m2, new Date()));
    const [ins] = await inA(async (tx) => rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO inbound_events (organization_id, message_id, type, occurred_at) VALUES (${a}, ${m2}, 'reply', now()) RETURNING id`)));
    const r = await inA((tx) => leadSignalFromReply(tx, { orgId: a, messageId: m2, inboundId: ins!.id, subject: 'Re: Hello', snippet: 'Yes please, call me', at: new Date(), auto: false }, crm));
    expect(r?.duplicate).toBe(false);
    const rows = await inA(async (tx) => rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM workflow_enrollments WHERE message_id = ${m2}`)));
    expect(rows.every((x) => x.status === 'cancelled')).toBe(true);
    const n = await inA(async (tx) => rowsOf<{ text_body: string }>(await tx.execute(sql`SELECT text_body FROM notifications WHERE kind = 'lead_reply'`)));
    expect(n[0]?.text_body).toContain('Yes please, call me');
  });
});

describe('inbound website form', () => {
  it('creates the contact with consent evidence and an inbound lead assigned straight away', async () => {
    const at = new Date();
    const r = await inA((tx) => recordInboundSubmission(tx, {
      orgId: a, formId: id(), formName: 'Contact us', recipientType: 'corporate', sendAck: true, email: 'New.Person@Buyer.test',
      firstName: 'New', lastName: 'Person', company: 'Buyer', phone: null, message: 'Please send pricing', consent: true, at,
    }, crm));
    expect(r?.assignedTo).not.toBeNull();
    const [c] = await inA(async (tx) => rowsOf<{ lawful_basis: string; consent_evidence: { method: string }; source: string; status: string }>(await tx.execute(sql`
      SELECT c.lawful_basis, c.consent_evidence, l.source, l.status FROM contacts c JOIN leads l ON l.contact_id = c.id WHERE c.email_normalized = 'new.person@buyer.test'`)));
    expect(c).toMatchObject({ lawful_basis: 'consent', source: 'inbound', status: 'new' });
    expect(c?.consent_evidence.method).toBe('web_form');
    const acks = await inA(async (tx) => rowsOf(await tx.execute(sql`SELECT 1 FROM notifications WHERE kind = 'inbound_ack'`)));
    expect(acks).toHaveLength(1);
  });

  it('erasure removes the lead and its timeline', async () => {
    await inA((tx) => tx.execute(sql`SELECT * FROM erase_contact(${a}, ${c1})`));
    const rows = await inA(async (tx) => rowsOf(await tx.execute(sql`SELECT 1 FROM leads WHERE contact_id = ${c1}`)));
    expect(rows).toHaveLength(0);
  });
});

describe('campaign start', () => {
  it('finds tracked links in text and HTML, ignoring trailing punctuation', () => {
    expect(extractUrls('See https://x.test/a. And https://x.test/b, ok', '<a href="https://x.test/c?a=1&amp;b=2">c</a>'))
      .toEqual(['https://x.test/c?a=1&b=2', 'https://x.test/a', 'https://x.test/b']);
  });

  it('queues only eligible contacts and adds one hidden bot-trap link', async () => {
    const t = id(), cp = id(), unknown = id(), indiv = id();
    await inA(async (tx) => {
      await tx.execute(sql`INSERT INTO templates (id, organization_id, name, subject, format, text_body) VALUES (${t}, ${a}, 'T', 'Hi', 'text', 'Read https://a.example/new')`);
      await tx.execute(sql`INSERT INTO campaigns (id, organization_id, name, status, mailbox_id, template_id) VALUES (${cp}, ${a}, 'New', 'draft', ${mb}, ${t})`);
      await tx.execute(sql`INSERT INTO contacts (id, organization_id, email, email_normalized, recipient_type, lawful_basis, tags) VALUES
        (${unknown}, ${a}, 'u@x.test', 'u@x.test', 'unknown', 'legitimate_interests', '{test}'),
        (${indiv}, ${a}, 'i@x.test', 'i@x.test', 'individual', 'legitimate_interests', '{test}')`);
      await tx.execute(sql`UPDATE contacts SET tags = '{test}' WHERE id = ${c2}`);
    });
    const preview = await inA((tx) => audiencePreview(tx, a, 'test'));
    expect(preview).toMatchObject({ total: 3, eligible: 1, excluded: { unknownType: 1, individualNoConsent: 1 } });
    const r = await inA((tx) => startCampaign(tx, { orgId: a, campaignId: cp, tag: 'test', trackOrigin: 'https://t.test' }));
    expect(r).toEqual({ queued: 1, links: 1 });
    const links = await inA(async (tx) => rowsOf<{ is_honeypot: boolean; url: string }>(await tx.execute(sql`SELECT is_honeypot, url FROM links WHERE campaign_id = ${cp} ORDER BY is_honeypot`)));
    expect(links).toEqual([{ is_honeypot: false, url: 'https://a.example/new' }, { is_honeypot: true, url: 'https://t.test/hp' }]);
  });
});
