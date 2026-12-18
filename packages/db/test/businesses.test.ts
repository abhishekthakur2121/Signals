import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  archiveBusiness, BusinessValidationError, createBusiness, formatPostalAddress, initialsOf, markWorkflowsReviewed, onboardingStatus,
  slugFormatProblem, slugify, slugProblem, unarchiveBusiness, validateBasics, validateProfile, type CreateBusinessInput,
} from '../src/businesses';
import { startCampaign } from '../src/campaigns';
import { checkEligibility } from '../src/eligibility';
import { rowsOf, withTenant, type TenantContext } from '../src/tenant';
import { asApp, asOwner, freshDb, pgError } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const group = randomUUID(), otherGroup = randomUUID();
const admin = randomUUID(), analyst = randomUUID(), member = randomUUID(), outsider = randomUUID(), disabled = randomUUID();
const existing = randomUUID();

const q = async <R = Record<string, unknown>>(text: string, params: unknown[] = []) => {
  await asOwner(env.pg);
  const r = await env.pg.query<R>(text, params);
  await asApp(env.pg);
  return r.rows;
};
const as = (userId: string | null, orgIds: string[], groupId = group): TenantContext => ({ userId, groupId, orgIds });
const input = (over: Partial<CreateBusinessInput> = {}): CreateBusinessInput => ({
  id: randomUUID(), groupId: group, createdBy: admin, name: 'Phacilitate', slug: `biz-${randomUUID().slice(0, 8)}`,
  color: '#0E8A78', timezone: 'Europe/London', ...over,
});
const create = (i: CreateBusinessInput, userId: string | null = admin, groupId = group) =>
  withTenant(env.db, as(userId, [i.id], groupId), (tx) => createBusiness(tx, i));

beforeAll(async () => {
  env = await freshDb();
  const { pg } = env;
  await pg.query(`INSERT INTO groups (id, name) VALUES ($1, 'G'), ($2, 'Other group')`, [group, otherGroup]);
  await pg.query(`INSERT INTO users (id, group_id, email, name, password_hash, group_role, disabled_at) VALUES
    ($1, $6, 'admin@g.test', 'Admin', 'x', 'group_admin', NULL),
    ($2, $6, 'analyst@g.test', 'Analyst', 'x', 'group_analyst', NULL),
    ($3, $6, 'member@g.test', 'Member', 'x', NULL, NULL),
    ($4, $7, 'outsider@o.test', 'Outsider', 'x', 'group_admin', NULL),
    ($5, $6, 'gone@g.test', 'Gone', 'x', NULL, now())`, [admin, analyst, member, outsider, disabled, group, otherGroup]);
  await pg.query(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1, $2, 'existing', 'Existing')`, [existing, group]);
  await pg.query(`INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'owner')`, [member, existing]);
  await asApp(pg);
});
afterAll(() => env.pg.close());

describe('validation', () => {
  it('slugs: format, reserved words, slugify', () => {
    expect(slugFormatProblem('pqp-group')).toBeNull();
    expect(slugFormatProblem('a')).toBe('format');
    expect(slugFormatProblem('Bad Slug')).toBe('format');
    expect(slugFormatProblem('-x')).toBe('format');
    expect(slugFormatProblem('all')).toBe('reserved');
    expect(slugFormatProblem('new')).toBe('reserved');
    expect(slugify('PQP Group Ltd.')).toBe('pqp-group-ltd');
    expect(slugify('Café & Co')).toBe('cafe-and-co');
    expect(slugify('!')).toBe('');
    expect(initialsOf('PQP Group')).toBe('PG');
    expect(initialsOf('Escapaholics')).toBe('ES');
  });

  it('basics: name, colour and time zone are required and checked', () => {
    const errors = {};
    validateBasics({ name: ' ', slug: 'ok-slug', color: 'blue', timezone: 'Mars/Olympus' }, errors);
    expect(Object.keys(errors).sort()).toEqual(['color', 'name', 'timezone']);
    const ok: Record<string, string> = {};
    expect(validateBasics({ name: '  NXT  ', slug: 'nxt', color: '#4a5568', timezone: 'America/New_York' }, ok)).toEqual(
      { name: 'NXT', slug: 'nxt', color: '#4A5568', timezone: 'America/New_York' });
    expect(ok).toEqual({});
  });

  it('profile: normalises URLs, checks lists and needs a full address with a legal name', () => {
    const e1: Record<string, string> = {};
    const p = validateProfile({ website: 'example.com/about', linkedinUrl: 'linkedin.com/company/x', currency: 'eur', country: 'gb', replyTo: 'Hi@Example.com' }, e1);
    expect(e1).toEqual({});
    expect(p).toMatchObject({ website: 'https://example.com/about', linkedinUrl: 'https://linkedin.com/company/x', currency: 'EUR', country: 'GB', replyTo: 'hi@example.com' });

    const e2: Record<string, string> = {};
    validateProfile({ industry: 'Space piracy', currency: 'XXQ', country: 'QQ', phone: 'call me', foundedYear: '99', replyTo: 'nope', website: 'ftp://x' }, e2);
    expect(Object.keys(e2).sort()).toEqual(['country', 'currency', 'foundedYear', 'industry', 'phone', 'replyTo', 'website']);

    const e3: Record<string, string> = {};
    validateProfile({ addressLine1: '1 High St' }, e3);
    expect(Object.keys(e3).sort()).toEqual(['city', 'legalName', 'postalCode']);
  });

  it('formats the footer address only when it is complete', () => {
    const base = { legalName: 'PQP Group Ltd', addressLine1: '1 High St', addressLine2: null, city: 'Leeds', region: null, postalCode: 'LS1 4AP', country: 'GB' };
    expect(formatPostalAddress(base)).toBe('PQP Group Ltd, 1 High St, Leeds, LS1 4AP, United Kingdom');
    expect(formatPostalAddress({ ...base, legalName: null })).toBeNull();
    expect(formatPostalAddress({ ...base, postalCode: null })).toBeNull();
  });
});

describe('createBusiness', () => {
  it('creates every default a business needs in one go', async () => {
    const i = input({
      name: 'PQP Group', compliance: { openTracking: true, retentionMonths: 36, autoPause: false },
      profile: { industry: 'Wholesale', legalName: 'PQP Group Ltd', addressLine1: '1 High St', city: 'Leeds', postalCode: 'LS1 4AP' },
      members: [{ userId: member, role: 'admin' }, { userId: analyst, role: 'viewer' }],
      timezone: 'America/New_York',
    });
    const r = await create(i);
    expect(r).toMatchObject({ id: i.id, slug: i.slug, workflows: 9, members: 1 });

    const [org] = await q<Record<string, unknown>>(`SELECT * FROM organizations WHERE id = $1`, [i.id]);
    expect(org).toMatchObject({ group_id: group, name: 'PQP Group', color: '#0E8A78', open_tracking_enabled: true, click_tracking_enabled: true,
      retention_months: 36, created_by: admin, archived_at: null, onboarding_completed_at: null });
    const [prof] = await q<Record<string, unknown>>(`SELECT * FROM business_profiles WHERE organization_id = $1`, [i.id]);
    expect(prof).toMatchObject({ initials: 'PG', industry: 'Wholesale', currency: 'GBP', country: 'GB', sender_name: 'PQP Group', legal_name: 'PQP Group Ltd' });
    const [ds] = await q<Record<string, unknown>>(`SELECT timezone, auto_pause FROM deliverability_settings WHERE organization_id = $1`, [i.id]);
    expect(ds).toEqual({ timezone: 'America/New_York', auto_pause: false });
    const wf = await q<{ key: string; locked: boolean }>(`SELECT key, locked FROM workflows WHERE organization_id = $1`, [i.id]);
    expect(wf.map((w) => w.key)).toContain('unsubscribe_stop');
    expect(wf.find((w) => w.key === 'unsubscribe_stop')?.locked).toBe(true);
    expect(await q(`SELECT 1 FROM inbound_forms WHERE organization_id = $1 AND active`, [i.id])).toHaveLength(1);
    // Group users already reach every business: only the business user gets a membership.
    expect(await q(`SELECT user_id, role FROM memberships WHERE organization_id = $1`, [i.id])).toEqual([{ user_id: member, role: 'admin' }]);
    // It shows up in the switcher directory with its initials.
    const dir = rowsOf<{ slug: string; initials: string; archived: boolean }>(await env.db.execute(sql`SELECT * FROM group_directory(${member})`));
    expect(dir.find((d) => d.slug === i.slug)).toMatchObject({ initials: 'PG', archived: false });
  });

  it('is all-or-nothing: a failure part-way leaves no trace', async () => {
    const i = input({ members: [{ userId: outsider, role: 'member' }] });
    await expect(create(i)).rejects.toThrow(BusinessValidationError);
    const i2 = input({ members: [{ userId: disabled, role: 'member' }] });
    await expect(create(i2)).rejects.toThrow(/disabled/);
    for (const id of [i.id, i2.id]) {
      expect(await q(`SELECT 1 FROM organizations WHERE id = $1`, [id])).toHaveLength(0);
      expect(await q(`SELECT 1 FROM business_profiles WHERE organization_id = $1`, [id])).toHaveLength(0);
      expect(await q(`SELECT 1 FROM workflows WHERE organization_id = $1`, [id])).toHaveLength(0);
      expect(await q(`SELECT 1 FROM deliverability_settings WHERE organization_id = $1`, [id])).toHaveLength(0);
      expect(await q(`SELECT 1 FROM inbound_forms WHERE organization_id = $1`, [id])).toHaveLength(0);
    }
  });

  it('rejects invalid input before touching the database', async () => {
    const err = await create(input({ name: '', slug: 'all', color: 'red' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BusinessValidationError);
    expect(Object.keys((err as BusinessValidationError).errors).sort()).toEqual(['color', 'name', 'slug']);
  });

  it('keeps slugs unique, also against the database constraint', async () => {
    await expect(create(input({ slug: 'existing' }))).rejects.toThrow(/already uses/);
    expect(await withTenant(env.db, as(admin, [existing]), (tx) => slugProblem(tx, 'existing'))).toBe('taken');
    expect(await withTenant(env.db, as(admin, [existing]), (tx) => slugProblem(tx, 'existing', existing))).toBeNull();
    expect(await withTenant(env.db, as(admin, []), (tx) => slugProblem(tx, 'brand-new-one'))).toBeNull();
    // Bypassing the app check still fails on the unique index.
    const id = randomUUID();
    expect(await pgError(withTenant(env.db, as(admin, [id]), (tx) => tx.execute(sql`
      INSERT INTO organizations (id, group_id, slug, name) VALUES (${id}, ${group}, 'existing', 'Dup')`)))).toMatch(/duplicate|unique/i);
  });
});

describe('slug changes', () => {
  it('redirect the old slug, reserve it for that business, and can be taken back', async () => {
    const i = input({ slug: 'old-name' });
    await create(i);
    await withTenant(env.db, as(admin, [i.id]), (tx) => tx.execute(sql`UPDATE organizations SET slug = 'new-name' WHERE id = ${i.id}`));
    expect(rowsOf<{ s: string }>(await env.db.execute(sql`SELECT resolve_business_slug(${member}, 'old-name') AS s`))[0]?.s).toBe('new-name');
    expect(rowsOf<{ s: string | null }>(await env.db.execute(sql`SELECT resolve_business_slug(${outsider}, 'old-name') AS s`))[0]?.s).toBeNull();
    // Nobody else can claim the old slug while it redirects.
    expect(await withTenant(env.db, as(admin, []), (tx) => slugProblem(tx, 'old-name'))).toBe('taken');
    expect(await pgError(withTenant(env.db, as(admin, [existing]), (tx) => tx.execute(sql`UPDATE organizations SET slug = 'old-name' WHERE id = ${existing}`))))
      .toMatch(/reserved by another business/);
    // The business itself may switch back; then 'new-name' redirects instead.
    await withTenant(env.db, as(admin, [i.id]), (tx) => tx.execute(sql`UPDATE organizations SET slug = 'old-name' WHERE id = ${i.id}`));
    expect(await q(`SELECT old_slug FROM business_slug_redirects WHERE organization_id = $1`, [i.id])).toEqual([{ old_slug: 'new-name' }]);
  });
});

describe('permissions in the database', () => {
  it('only group admins (or system jobs) can create businesses, and only in their own group', async () => {
    expect(await pgError(create(input(), member))).toMatch(/row-level security/);
    expect(await pgError(create(input(), analyst))).toMatch(/row-level security/);
    // A group admin of another group cannot create a business in this group.
    expect(await pgError(create(input(), outsider, otherGroup))).toMatch(/row-level security/);
    expect(await pgError(create(input({ groupId: group }), outsider, group))).toMatch(/row-level security/);
    await expect(create(input(), null)).resolves.toMatchObject({ workflows: 9 });
  });

  it('a member cannot change a business outside their scope', async () => {
    const i = input();
    await create(i);
    const n = await withTenant(env.db, as(member, [existing]), async (tx) => rowsOf(await tx.execute(sql`
      UPDATE organizations SET name = 'Hijacked' WHERE id = ${i.id} RETURNING id`)).length);
    expect(n).toBe(0);
    const p = await withTenant(env.db, as(member, [existing]), async (tx) => rowsOf(await tx.execute(sql`
      UPDATE business_profiles SET legal_name = 'Hijacked' WHERE organization_id = ${i.id} RETURNING 1`)).length);
    expect(p).toBe(0);
    const [org] = await q<{ name: string }>(`SELECT name FROM organizations WHERE id = $1`, [i.id]);
    expect(org?.name).toBe('Phacilitate');
  });

  it('profiles are isolated per business (RLS)', async () => {
    const a = input(), b = input();
    await create(a);
    await create(b);
    const seen = await withTenant(env.db, as(admin, [a.id]), async (tx) =>
      rowsOf<{ organization_id: string }>(await tx.execute(sql`SELECT organization_id FROM business_profiles`)).map((r) => r.organization_id));
    expect(seen).toEqual([a.id]);
    expect(await pgError(withTenant(env.db, as(admin, [a.id]), (tx) => tx.execute(sql`
      INSERT INTO business_slug_redirects (old_slug, organization_id) VALUES ('sneaky', ${b.id})`)))).toMatch(/row-level security/);
    // Outside any scope: nothing at all.
    expect(await withTenant(env.db, as(admin, []), async (tx) => rowsOf(await tx.execute(sql`SELECT 1 FROM business_profiles`)).length)).toBe(0);
  });
});

describe('archiving', () => {
  it('stops sending and keeps the data; unarchiving lets it send again', async () => {
    const i = input();
    await create(i);
    const domain = randomUUID(), mailbox = randomUUID(), campaign = randomUUID(), draft = randomUUID(), template = randomUUID();
    const contact = randomUUID(), msg = randomUUID(), followup = randomUUID();
    await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1, $2, $3)`, [domain, i.id, `${i.slug}.test`]);
    await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider) VALUES ($1, $2, $3, $4, 'S', 'smtp')`,
      [mailbox, i.id, domain, `s@${i.slug}.test`]);
    await q(`INSERT INTO templates (id, organization_id, name, subject, format, text_body) VALUES ($1, $2, 'T', 'Hi', 'text', 'Hello')`, [template, i.id]);
    await q(`INSERT INTO campaigns (id, organization_id, name, status, domain_id, mailbox_id, template_id) VALUES
      ($1, $3, 'Live', 'sending', $4, $5, $6), ($2, $3, 'Draft', 'draft', $4, $5, $6)`, [campaign, draft, i.id, domain, mailbox, template]);
    await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, recipient_type, lawful_basis) VALUES ($1, $2, 'p@corp.test', 'p@corp.test', 'corporate', 'legitimate_interests')`, [contact, i.id]);
    await q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header) VALUES
      ($1, $3, $4, $5, $6, $7, $8), ($2, $3, NULL, $5, $6, $9, $10)`,
    [msg, followup, i.id, campaign, contact, mailbox, `k-${msg}`, `<${msg}@t>`, `k-${followup}`, `<${followup}@t>`]);

    const ctx = as(admin, [i.id]);
    expect(await withTenant(env.db, ctx, (tx) => checkEligibility(tx, msg))).toEqual({ ok: true });
    const r = await withTenant(env.db, ctx, (tx) => archiveBusiness(tx, i.id, admin));
    expect(r).toEqual({ campaignsPaused: 1, followupsCancelled: 0, queuedFollowupsHeld: 1 });
    expect(await withTenant(env.db, ctx, (tx) => archiveBusiness(tx, i.id, admin))).toBeNull(); // already archived

    // The pre-send gate refuses, campaigns cannot start, and the directory marks it archived.
    await q(`UPDATE campaigns SET status = 'sending' WHERE id = $1`, [campaign]);
    expect(await withTenant(env.db, ctx, (tx) => checkEligibility(tx, msg))).toEqual({ ok: false, reason: 'business_archived' });
    expect(await withTenant(env.db, ctx, (tx) => startCampaign(tx, { orgId: i.id, campaignId: draft, tag: null, trackOrigin: 'http://t' })))
      .toEqual({ error: expect.stringMatching(/archived/) });
    expect(rowsOf<{ a: boolean }>(await env.db.execute(sql`SELECT business_is_archived(${i.id}) AS a`))[0]?.a).toBe(true);
    const dir = rowsOf<{ slug: string; archived: boolean }>(await env.db.execute(sql`SELECT * FROM group_directory(${admin})`));
    expect(dir.find((d) => d.slug === i.slug)?.archived).toBe(true);
    // Data stays.
    expect(await q(`SELECT 1 FROM contacts WHERE organization_id = $1`, [i.id])).toHaveLength(1);
    expect(await q(`SELECT status, blocked_reason FROM messages WHERE id = $1`, [followup])).toEqual([{ status: 'blocked', blocked_reason: 'business archived' }]);

    expect(await withTenant(env.db, ctx, (tx) => unarchiveBusiness(tx, i.id))).toBe(true);
    expect(await withTenant(env.db, ctx, (tx) => checkEligibility(tx, msg))).toEqual({ ok: true });
  });
});

describe('onboarding', () => {
  it('ticks items from real data and completes itself', async () => {
    const i = input();
    await create(i);
    const ctx = as(admin, [i.id]);
    let s = await withTenant(env.db, ctx, (tx) => onboardingStatus(tx, i.id));
    expect(s).toMatchObject({ done: 0, total: 6, completedAt: null });

    const domain = randomUUID(), mailbox = randomUUID(), contact = randomUUID();
    await q(`INSERT INTO sending_domains (id, organization_id, domain, spf_status, dkim_status, dmarc_status, dns_checked_at)
             VALUES ($1, $2, $3, 'pass', 'pass', 'warn', now())`, [domain, i.id, `ob-${i.slug}.test`]);
    await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider) VALUES ($1, $2, $3, $4, 'S', 'smtp')`,
      [mailbox, i.id, domain, `s@ob-${i.slug}.test`]);
    await q(`INSERT INTO contacts (id, organization_id, email, email_normalized) VALUES ($1, $2, 'o@corp.test', 'o@corp.test')`, [contact, i.id]);
    await q(`INSERT INTO lead_owners (organization_id, name, email) VALUES ($1, 'Jo', 'jo@corp.test')`, [i.id]);
    s = await withTenant(env.db, ctx, (tx) => onboardingStatus(tx, i.id));
    expect(s.items.filter((x) => x.done).map((x) => x.key)).toEqual(['domain', 'mailbox', 'contacts', 'owners']);

    await withTenant(env.db, ctx, (tx) => markWorkflowsReviewed(tx, i.id));
    await q(`INSERT INTO messages (organization_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, accepted_at)
             VALUES ($1, $2, $3, $4, $4, 'accepted', now())`, [i.id, contact, mailbox, `t-${i.id}`]);
    s = await withTenant(env.db, ctx, (tx) => onboardingStatus(tx, i.id));
    expect(s.done).toBe(6);
    expect(s.completedAt).not.toBeNull();
    const [org] = await q<{ onboarding_completed_at: string | null }>(`SELECT onboarding_completed_at FROM organizations WHERE id = $1`, [i.id]);
    expect(org?.onboarding_completed_at).not.toBeNull();
  });
});
