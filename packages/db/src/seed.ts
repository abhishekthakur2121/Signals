// Development seed: the group, six businesses, users, domains, mailboxes and synthetic campaigns.
// Tracking events are SIMULATED (scanner bursts, Apple MPP prefetches, real-looking human clicks)
// and then classified by the real engagement engine, so every number in the UI is computed by
// the same code paths production uses. Never run against a production database.
import { randomUUID } from 'node:crypto';
import { buildContext, classify, CURRENT_RULESET, type TrackedEvent } from '@signal/engagement';
import { createBusiness } from './businesses';
import { backfillLeads } from './crm';
import { createSavedReport, createSchedule, type ReportConfig } from './reports';
import { seedCustomWorkflowDemo } from './custom-workflows/seed-demo';
import { rebuildCampaignRollups } from './rollups';
import { insertMany } from './runners';
import type { SqlRunner } from './migrate';
import { withTenant, type Db } from './tenant';

function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Demo company details are fictional (example addresses, no real registration numbers).
const BUSINESSES = [
  { slug: 'gempro', name: 'Gempro', color: '#3B6FD8', domain: 'mail.gempro.co.uk', contacts: 1400, industry: 'Professional services', website: 'https://gempro.co.uk', employees: '51-200', city: 'London', postcode: 'EC2A 4NE' },
  { slug: 'aivaco', name: 'AiVACO', color: '#7B5BD6', domain: 'outreach.aivaco.com', contacts: 1240, industry: 'Software & SaaS', website: 'https://aivaco.com', employees: '11-50', city: 'Manchester', postcode: 'M1 3HU' },
  { slug: 'escapaholics', name: 'Escapaholics', color: '#E0703C', domain: 'hello.escapaholics.com', contacts: 1600, industry: 'Leisure & travel', website: 'https://escapaholics.com', employees: '11-50', city: 'Bristol', postcode: 'BS1 4DJ' },
  { slug: 'triark', name: 'Triark', color: '#C2477E', domain: 'mail.triark.io', contacts: 700, industry: 'IT services', website: 'https://triark.io', employees: '1-10', city: 'Leeds', postcode: 'LS1 4AP' },
  { slug: 'pqp', name: 'PQP Group', color: '#5E8A3A', domain: 'news.pqpgroup.com', contacts: 900, industry: 'Wholesale', website: 'https://pqpgroup.com', employees: '201-500', city: 'Birmingham', postcode: 'B3 2HJ' },
  { slug: 'nxt', name: 'NXT', color: '#4A5568', domain: 'team.nxt.ai', contacts: 500, industry: 'Software & SaaS', website: 'https://nxt.ai', employees: '1-10', city: 'Cambridge', postcode: 'CB2 1TN' },
] as const;

const CAMPAIGNS: Record<string, { name: string; status: string; links: [string, string][] }[]> = {
  gempro: [{ name: 'Board-pack automation webinar', status: 'completed', links: [['Register', 'https://gempro.co.uk/webinar'], ['Agenda', 'https://gempro.co.uk/agenda']] }],
  aivaco: [{ name: 'Q1 Ops Leaders Outreach', status: 'completed', links: [['Benchmark report', 'https://aivaco.com/ops-benchmark-2026'], ['Book a 20-min call', 'https://aivaco.com/book-a-call'], ['Logistics case study', 'https://aivaco.com/case-studies/logistics'], ['LinkedIn (footer)', 'https://linkedin.com/company/aivaco']] }],
  escapaholics: [{ name: 'Winter escape: city breaks', status: 'completed', links: [['City breaks', 'https://escapaholics.com/city-breaks'], ['Deals', 'https://escapaholics.com/deals']] }],
  triark: [{ name: 'Partner programme launch', status: 'paused', links: [['Programme details', 'https://triark.io/partners']] }],
  pqp: [{ name: 'Supplier onboarding nudge', status: 'completed', links: [['Start onboarding', 'https://pqpgroup.com/onboard']] }],
  nxt: [{ name: 'NXT design-partner intro', status: 'completed', links: [['Apply', 'https://nxt.ai/design-partners']] }],
};

const FIRST = ['Dana', 'Ravi', 'Chloe', 'Tom', 'Aisha', 'Ben', 'Priya', 'Owen', 'Maya', 'Lewis', 'Zara', 'Sam'];
const LAST = ['Okafor', 'Hughes', 'Patel', 'Mensah', 'Clarke', 'Evans', 'Shah', 'Murphy', 'Khan', 'Reid'];
const COMPANIES = ['Northway Logistics', 'Meridian Freight', 'Castellan Group', 'Hartwell DC', 'Brookfield Stores', 'Lattice Ops', 'Fenwick Foods', 'Arden Health', 'Kestrel Build', 'Holloway Retail'];

const SCANNERS = [
  { ip: '40.107.22.', asnOrg: 'Microsoft Corporation', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0', lang: null },
  { ip: '148.163.150.', asnOrg: 'Proofpoint, Inc.', ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/119.0', lang: null },
  { ip: '205.139.110.', asnOrg: 'Mimecast Ltd', ua: 'python-requests/2.31.0', lang: null },
];
const ISPS = [
  { ip: '86.142.', asnOrg: 'British Telecommunications PLC' },
  { ip: '212.58.', asnOrg: 'TalkTalk Communications Limited' },
  { ip: '81.2.', asnOrg: 'Andrews & Arnold Ltd' },
  { ip: '82.132.', asnOrg: 'Virgin Media Limited' },
  { ip: '31.94.', asnOrg: 'EE Limited' },
];
const HUMAN_UA = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1',
];

export interface SeedResult {
  groupId: string;
  adminEmail: string;
  businessUserEmail: string;
}

export async function seed(
  run: SqlRunner,
  db: Db,
  opts: { passwordHash: string; now?: Date },
): Promise<SeedResult> {
  const rnd = prng(20261202);
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!;
  const now = opts.now ?? new Date();
  const groupId = randomUUID();
  await run.query(`INSERT INTO groups (id, name) VALUES ($1, 'Gempro / AiVACO')`, [groupId]);

  const adminId = randomUUID();
  const bizUserId = randomUUID();
  await insertMany(run, 'users', ['id', 'group_id', 'email', 'name', 'password_hash', 'group_role'], [
    [adminId, groupId, 'admin@signal.test', 'Harriet Lowe', opts.passwordHash, 'group_admin'],
    [bizUserId, groupId, 'sam@signal.test', 'Sam Patel', opts.passwordHash, null],
  ]);

  const orgIds: Record<string, string> = {};
  for (const [bi, b] of BUSINESSES.entries()) {
    const orgId = randomUUID();
    orgIds[b.slug] = orgId;
    // Same code path as the onboarding wizard: profile, settings, prebuilt workflows, website form, team.
    await withTenant(db, { userId: null, groupId, orgIds: [orgId] }, (tx) => createBusiness(tx, {
      id: orgId, groupId, createdBy: adminId, slug: b.slug, name: b.name, color: b.color, timezone: 'Europe/London',
      compliance: { openTracking: true },
      profile: {
        industry: b.industry, website: b.website, employeeRange: b.employees, country: 'GB', currency: 'GBP',
        legalName: `${b.name} Ltd`, addressLine1: `${10 + bi} Example Street`, city: b.city, postalCode: b.postcode,
        senderName: `${b.name} team`, replyTo: `hello@${b.domain}`,
      },
      members: b.slug === 'aivaco' || b.slug === 'gempro' ? [{ userId: bizUserId, role: 'analyst' }] : [],
    }));

    const domainId = randomUUID();
    const tri = b.slug === 'triark';
    await run.query(
      `INSERT INTO sending_domains (id, organization_id, domain, tracking_domain, spf_status, dkim_status, dmarc_status,
         tracking_status, reputation, dns_checked_at)
       VALUES ($1,$2,$3,$4,'pass',$5,$6,'pass',$7, now())`,
      [domainId, orgId, b.domain, `t.${b.domain}`, tri ? 'fail' : 'pass', tri || b.slug === 'gempro' ? 'warn' : 'pass',
        tri ? 'low' : b.slug === 'nxt' ? null : bi % 2 ? 'medium' : 'high'],
    );
    const mailboxId = randomUUID();
    await run.query(
      `INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit, status)
       VALUES ($1,$2,$3,$4,$5,'google',60,$6)`,
      [mailboxId, orgId, domainId, `outreach@${b.domain}`, `${b.name} team`, tri ? 'paused' : 'active'],
    );
    if (tri) {
      await insertMany(run, 'deliverability_alerts', ['organization_id', 'severity', 'title', 'target', 'action'], [
        [orgId, 'critical', 'DKIM signature failing', b.domain, 'Re-publish the selector TXT record. Sending is paused for this domain until it validates.'],
        [orgId, 'warning', 'Complaint rate above target', `${b.domain} · 0.17%`, 'Review the last two sends. Target 0.1%, hard limit 0.3%.'],
      ]);
    }
    if (b.slug === 'gempro') {
      await run.query(`INSERT INTO deliverability_alerts (organization_id, severity, title, target, action) VALUES ($1,'info',$2,$3,$4)`, [
        orgId, 'DMARC policy is p=none', b.domain, 'Move to p=quarantine once aggregate reports are clean for 14 days.',
      ]);
    }

    const templateId = randomUUID();
    await run.query(
      `INSERT INTO templates (id, organization_id, name, subject, format, html_body, text_body) VALUES ($1,$2,$3,$4,'multipart',$5,$6)`,
      [templateId, orgId, `${b.name} intro v1`, 'Quick question, {{contact.first_name}}',
        '<p>Hi {{contact.first_name | default: "there"}},</p><p>…</p>', 'Hi {{contact.first_name | default: "there"}},\n\n…'],
    );

    // contacts
    const contactRows: unknown[][] = [];
    const contactIds: { id: string }[] = [];
    for (let i = 0; i < b.contacts; i++) {
      const id = randomUUID();
      const fn = pick(FIRST), ln = pick(LAST), co = pick(COMPANIES);
      const email = `${fn}.${ln}.${i}@${co.toLowerCase().replace(/[^a-z]/g, '')}.example`.toLowerCase();
      contactRows.push([id, orgId, email, email, fn, ln, co, 'corporate', 'legitimate_interests', 'CSV import', now.toISOString(), 'v2.1']);
      contactIds.push({ id });
    }
    await insertMany(run, 'contacts', ['id', 'organization_id', 'email', 'email_normalized', 'first_name', 'last_name',
      'company', 'recipient_type', 'lawful_basis', 'source', 'collected_at', 'privacy_notice_version'], contactRows);
    // Demo segments for the reports (tags and recipient time zones), assigned deterministically.
    await run.query(
      `WITH n AS (SELECT id, row_number() OVER (ORDER BY email) AS rn FROM contacts WHERE organization_id = $1)
       UPDATE contacts c SET
         tags = CASE WHEN n.rn % 5 = 0 THEN ARRAY['pharmacy'] WHEN n.rn % 7 = 0 THEN ARRAY['clinic', 'vip']
                     WHEN n.rn % 3 = 0 THEN ARRAY['retail'] ELSE '{}'::text[] END,
         timezone = CASE n.rn % 6 WHEN 0 THEN 'America/New_York' WHEN 1 THEN 'Europe/Berlin' WHEN 2 THEN 'Asia/Dubai' ELSE NULL END
       FROM n WHERE c.id = n.id`, [orgId]);

    for (const c of CAMPAIGNS[b.slug] ?? []) {
      await seedCampaign({ run, db, rnd, pick, now, groupId, orgId, domainId, mailboxId, templateId, adminId, contactIds, c });
    }

    // CRM: two lead owners per business (example.com addresses: change them to real people in the app),
    // one website form, and leads built from the demo engagement above (no alert emails for demo data).
    await insertMany(run, 'lead_owners', ['organization_id', 'name', 'email'], [
      [orgId, 'Jonathan', 'jonathan@example.com'],
      [orgId, 'Priya (sales desk)', 'sales-desk@example.com'],
    ]);
    await withTenant(db, { userId: null, groupId, orgIds: [orgId] }, (tx) =>
      backfillLeads(tx, orgId, CURRENT_RULESET.version, { appOrigin: 'http://localhost:3000' }, false));
    // The demo businesses are already set up, except NXT, which shows the onboarding checklist.
    if (b.slug !== 'nxt') {
      await run.query(`UPDATE organizations SET onboarding_completed_at = now(), workflows_reviewed_at = now() WHERE id = $1`, [orgId]);
    }
    // Custom workflows (Pharmacy nurture, Global nurture, ...) with ten days of simulated history.
    await seedCustomWorkflowDemo(db, { groupId, orgId, slug: b.slug, adminId, now, rnd, rulesetVersion: CURRENT_RULESET.version });
  }
  await seedReports(db, groupId, orgIds, adminId, bizUserId, now);
  return { groupId, adminEmail: 'admin@signal.test', businessUserEmail: 'sam@signal.test' };
}

async function seedCampaign(a: {
  run: SqlRunner; db: Db; rnd: () => number; pick: <T>(x: readonly T[]) => T; now: Date; groupId: string;
  orgId: string; domainId: string; mailboxId: string; templateId: string; adminId: string;
  contactIds: { id: string }[]; c: { name: string; status: string; links: [string, string][] };
}) {
  const { run, rnd, pick, orgId } = a;
  const campaignId = randomUUID();
  const start = new Date(a.now.getTime() - (14 + Math.floor(rnd() * 10)) * 86400_000);
  await run.query(
    `INSERT INTO campaigns (id, organization_id, name, status, domain_id, mailbox_id, template_id, created_by, started_at, completed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [campaignId, orgId, a.c.name, a.c.status, a.domainId, a.mailboxId, a.templateId, a.adminId, start.toISOString(),
      a.c.status === 'completed' ? new Date(start.getTime() + 4 * 86400_000).toISOString() : null],
  );
  const links = a.c.links.map(([label, url]) => ({ id: randomUUID(), label, url, hp: false }));
  links.push({ id: randomUUID(), label: 'Honeypot (hidden)', url: `https://${a.domainId.slice(0, 8)}.invalid/_hp`, hp: true });
  await insertMany(run, 'links', ['id', 'organization_id', 'campaign_id', 'url', 'label', 'is_honeypot'],
    links.map((l) => [l.id, orgId, campaignId, l.url.replace('.invalid', '.example'), l.label, l.hp]));
  const realLinks = links.filter((l) => !l.hp);
  const honeypots = new Set(links.filter((l) => l.hp).map((l) => l.id));

  const msgRows: unknown[][] = [];
  const events: (TrackedEvent & { org: string })[] = [];
  // Browser-check outcomes on the click landing page (simulated): people's browsers run the script;
  // link scanners only fetch; some headless scanners run it but declare automation.
  const PASSED = { served: true, passed: true, automationFlag: false } as const;
  const SILENT = { served: true, passed: false, automationFlag: false } as const;
  const HEADLESS = { served: true, passed: true, automationFlag: true } as const;
  const inbound: unknown[][] = [];
  const accepted = new Map<string, Date>();
  const replies = new Map<string, Date>();
  let seq = 0;
  const at = (base: Date, s: number) => new Date(base.getTime() + s * 1000);
  const mkEv = (m: string, p: Partial<TrackedEvent> & { occurredAt: Date }) =>
    events.push({ id: randomUUID(), messageId: m, type: 'click', linkId: null, ip: null, userAgent: null,
      httpMethod: 'GET', acceptLanguage: 'en-GB', asn: null, asnOrg: null, org: orgId, ...p });

  for (const contact of a.contactIds) {
    const id = randomUUID();
    const sentAt = new Date(start.getTime() + Math.floor(rnd() * 4 * 86400_000));
    const r = rnd();
    const bounce = r < 0.018 ? 'hard' : r < 0.031 ? 'soft' : null;
    const acceptedAt = bounce ? null : at(sentAt, 2 + rnd() * 20);
    msgRows.push([id, orgId, campaignId, contact.id, a.mailboxId, `seed-${campaignId}-${seq++}`,
      `<${id}@${a.domainId.slice(0, 8)}.signal>`, bounce ? 'failed' : 'accepted', bounce,
      acceptedAt?.toISOString() ?? null, sentAt.toISOString()]);
    if (!acceptedAt) continue;
    accepted.set(id, acceptedAt);

    const gw = rnd();
    if (gw < 0.32) {
      // security gateway: every link (incl. the honeypot) within ~2 s of delivery, from a scanner network
      const s = pick(SCANNERS);
      const t0 = 15 + rnd() * 50;
      const ip = `${s.ip}${Math.floor(rnd() * 8) + 1}`;
      const check = rnd() < 0.25 ? HEADLESS : SILENT;
      links.forEach((l, i) => mkEv(id, { linkId: l.id, occurredAt: at(acceptedAt, t0 + i * (0.2 + rnd() * 0.4)),
        ip, userAgent: s.ua, asnOrg: s.asnOrg, acceptLanguage: s.lang, browserCheck: check }));
    }
    if (gw >= 0.32 && gw < 0.52) {
      mkEv(id, { type: 'open', occurredAt: at(acceptedAt, 3 + rnd() * 30), ip: `17.58.${Math.floor(rnd() * 250)}.4`,
        asnOrg: 'Apple Inc.', userAgent: 'Mozilla/5.0' });
    }
    const h = rnd();
    const isp = pick(ISPS);
    const hip = `${isp.ip}${Math.floor(rnd() * 250)}.${Math.floor(rnd() * 250)}`;
    const ua = pick(HUMAN_UA);
    if (h < 0.28) {
      const openAt = at(acceptedAt, 1800 + rnd() * 72 * 3600);
      const viaGmail = rnd() < 0.4;
      mkEv(id, { type: 'open', occurredAt: openAt, ip: viaGmail ? '66.249.84.12' : hip,
        asnOrg: viaGmail ? 'Google LLC' : isp.asnOrg,
        userAgent: viaGmail ? 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)' : ua });
      if (rnd() < 0.22) {
        const l1 = pick(realLinks);
        const c1 = at(openAt, 20 + rnd() * 600);
        // ~4% of people block scripts on redirect pages; they get through via the no-script fallback
        const chk = rnd() < 0.96 ? PASSED : SILENT;
        mkEv(id, { linkId: l1.id, occurredAt: c1, ip: hip, asnOrg: isp.asnOrg, userAgent: ua, browserCheck: chk });
        if (rnd() < 0.3) mkEv(id, { linkId: pick(realLinks).id, occurredAt: at(c1, 30 + rnd() * 400), ip: hip, asnOrg: isp.asnOrg, userAgent: ua, browserCheck: chk });
        if (rnd() < 0.25) {
          const rAt = at(c1, 600 + rnd() * 7200);
          replies.set(id, rAt);
          inbound.push([orgId, id, 'reply', rAt.toISOString()]);
        }
      }
    } else if (h < 0.31) {
      // ambiguous: click with no network attribution
      mkEv(id, { linkId: pick(realLinks).id, occurredAt: at(acceptedAt, 900 + rnd() * 20000), ip: `100.64.${Math.floor(rnd() * 250)}.9`, userAgent: ua,
        browserCheck: rnd() < 0.5 ? PASSED : SILENT });
    } else if (h < 0.33) {
      // headless bot on a residential proxy: looks like a person, but its browser declares automation
      mkEv(id, { linkId: pick(realLinks).id, occurredAt: at(acceptedAt, 3600 + rnd() * 20000), ip: hip, asnOrg: isp.asnOrg, userAgent: ua, browserCheck: HEADLESS });
    }
    if (rnd() < 0.006) inbound.push([orgId, id, 'unsubscribe', at(acceptedAt, 3600 + rnd() * 86400).toISOString()]);
    if (rnd() < 0.0008) inbound.push([orgId, id, 'complaint', at(acceptedAt, 7200 + rnd() * 86400).toISOString()]);
    if (!replies.has(id) && rnd() < 0.008) {
      const rAt = at(acceptedAt, 3600 + rnd() * 86400 * 2);
      replies.set(id, rAt);
      inbound.push([orgId, id, 'reply', rAt.toISOString()]);
    }
  }

  await insertMany(run, 'messages', ['id', 'organization_id', 'campaign_id', 'contact_id', 'mailbox_id', 'idempotency_key',
    'message_id_header', 'status', 'bounce_type', 'accepted_at', 'created_at'], msgRows);
  await insertMany(run, 'raw_events', ['id', 'organization_id', 'message_id', 'link_id', 'type', 'occurred_at', 'ip',
    'user_agent', 'http_method', 'accept_language', 'asn_org', 'browser_check_served'],
    events.map((e) => [e.id, orgId, e.messageId, e.linkId, e.type, e.occurredAt.toISOString(), e.ip, e.userAgent,
      e.httpMethod, e.acceptLanguage, e.asnOrg, e.browserCheck?.served ?? false]));
  await insertMany(run, 'click_checks', ['event_id', 'organization_id', 'automation_flag'],
    events.filter((e) => e.browserCheck?.passed).map((e) => [e.id, orgId, e.browserCheck!.automationFlag]));
  await insertMany(run, 'inbound_events', ['organization_id', 'message_id', 'type', 'occurred_at'], inbound);

  // classify with the real engine
  const byMsg = new Map<string, TrackedEvent[]>();
  for (const e of events) (byMsg.get(e.messageId) ?? byMsg.set(e.messageId, []).get(e.messageId)!).push(e);
  const clicksByIp = new Map<string, TrackedEvent[]>();
  for (const e of events) if (e.type === 'click' && e.ip) (clicksByIp.get(e.ip) ?? clicksByIp.set(e.ip, []).get(e.ip)!).push(e);
  const cls: unknown[][] = [];
  for (const [mid, evs] of byMsg) {
    for (const e of evs) {
      const nearby = e.type === 'click' && e.ip
        ? new Set((clicksByIp.get(e.ip) ?? []).filter((o) => o.messageId !== mid &&
            Math.abs(o.occurredAt.getTime() - e.occurredAt.getTime()) <= 60_000).map((o) => o.messageId)).size
        : 0;
      const r = classify(e, buildContext(evs, { acceptedAt: accepted.get(mid) ?? null, honeypotLinkIds: honeypots,
        replyAt: replies.get(mid) ?? null, sameIpOtherMessagesNearby: nearby }));
      cls.push([e.id, e.occurredAt.toISOString(), orgId, mid, CURRENT_RULESET.version, r.class, r.confidence, JSON.stringify(r.reasons)]);
    }
  }
  await insertMany(run, 'event_classifications', ['event_id', 'occurred_at', 'organization_id', 'message_id',
    'ruleset_version', 'class', 'confidence', 'reasons'], cls);

  await withTenant(a.db, { userId: null, groupId: a.groupId, orgIds: [orgId] }, (tx) =>
    rebuildCampaignRollups(tx, orgId, campaignId, CURRENT_RULESET.version));
}

/** Demo saved reports (two per business for Gempro and AiVACO, one for the group) and one weekly schedule. */
async function seedReports(db: Db, groupId: string, orgIds: Record<string, string>, adminId: string, bizUserId: string, now: Date) {
  const byCampaign: ReportConfig = {
    metrics: ['sent', 'delivered', 'genuineClickRate', 'replyRate', 'bounceRate', 'botClicks'],
    dimension: 'campaign', range: { preset: '30d' }, compare: true, filters: {},
  };
  const pharmacy: ReportConfig = {
    metrics: ['sent', 'genuineClickRate', 'replyRate', 'unsubscribeRate', 'leads'],
    dimension: 'week', range: { preset: '90d' }, compare: true, filters: { tag: 'pharmacy' },
  };
  for (const slug of ['gempro', 'aivaco']) {
    const orgId = orgIds[slug]!;
    await withTenant(db, { userId: adminId, groupId, orgIds: [orgId] }, async (tx) => {
      const weekly = await createSavedReport(tx, { groupId, orgId, name: 'Campaign performance', description: 'Every campaign, genuine engagement only.', config: byCampaign, userId: adminId });
      await createSavedReport(tx, { groupId, orgId, name: 'Pharmacy contacts by week', description: 'How the pharmacy segment engages over time.', config: pharmacy, userId: adminId });
      if (slug === 'aivaco') {
        await createSchedule(tx, { orgId, reportId: weekly, userId: adminId, frequency: 'weekly', weekday: 1, monthDay: 1, hour: 8,
          timezone: 'Europe/London', recipients: [adminId, bizUserId], active: true }, now);
      }
    });
  }
  await withTenant(db, { userId: adminId, groupId, orgIds: Object.values(orgIds) }, (tx) => createSavedReport(tx, {
    groupId, orgId: null, name: 'Businesses side by side', description: 'Group KPIs per business.',
    config: { metrics: ['sent', 'genuineClickRate', 'replyRate', 'complaintRate', 'leads', 'won'], dimension: 'business', range: { preset: '30d' }, compare: true, filters: {} },
    userId: adminId,
  }));
}
