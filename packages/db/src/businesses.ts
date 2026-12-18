import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { OrgRole } from './schema';
import { rowsOf, type Tx } from './tenant';

/**
 * Businesses (organizations): validation, creation, archiving and onboarding.
 *
 * createBusiness() is the ONE way a business comes into existence: the onboarding wizard in the
 * app and the development seed both call it, so a business created either way has exactly the
 * same defaults. It must run inside withTenant() with the new business's id already in scope
 * (orgIds: [id]); the database then also checks the actor is a group admin of that group.
 */

// ───────────────────────── reference lists ─────────────────────────

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
export const RESERVED_SLUGS: readonly string[] = ['all', 'new', 'api', 'admin'];
export const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const BUSINESS_ROLES: readonly OrgRole[] = ['owner', 'admin', 'analyst', 'member', 'viewer'];

export const INDUSTRIES: readonly string[] = [
  'Accounting', 'Advertising & marketing', 'Automotive', 'Construction', 'Consulting', 'Education', 'Energy & utilities',
  'Events & entertainment', 'Financial services', 'Food & beverage', 'Healthcare', 'Hospitality', 'Insurance',
  'IT services', 'Legal', 'Leisure & travel', 'Logistics & supply chain', 'Manufacturing', 'Media & publishing',
  'Non-profit', 'Professional services', 'Property & real estate', 'Recruitment', 'Retail & e-commerce', 'Software & SaaS',
  'Telecommunications', 'Wholesale', 'Other',
];
export const EMPLOYEE_RANGES: readonly string[] = ['1-10', '11-50', '51-200', '201-500', '501-1000', '1001-5000', '5000+'];
export const COMMON_CURRENCIES: readonly string[] = ['GBP', 'EUR', 'USD', 'AUD', 'CAD', 'CHF', 'INR', 'AED', 'NZD', 'SGD', 'ZAR', 'JPY'];
/** Colour suggestions for new businesses (all readable as a small dot on light and dark backgrounds). */
export const BRAND_SWATCHES: readonly string[] = ['#3B6FD8', '#7B5BD6', '#E0703C', '#C2477E', '#5E8A3A', '#0E8A78', '#B87A06', '#4A5568'];

const NOT_COUNTRIES = new Set(['EU', 'EZ', 'QO', 'UN', 'XA', 'XB', 'ZZ']);
let countryCache: { code: string; name: string }[] | null = null;
/** ISO 3166-1 alpha-2 countries and territories, named in English, sorted by name. */
export function countries(): { code: string; name: string }[] {
  if (countryCache) return countryCache;
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  const out: { code: string; name: string }[] = [];
  for (let a = 65; a < 91; a++) {
    for (let b = 65; b < 91; b++) {
      const code = String.fromCharCode(a, b);
      if (NOT_COUNTRIES.has(code)) continue;
      try {
        const name = names.of(code);
        if (name && name !== code) out.push({ code, name });
      } catch { /* not a region */ }
    }
  }
  countryCache = out.sort((x, y) => x.name.localeCompare(y.name));
  return countryCache;
}
export const isCountry = (c: string) => countries().some((x) => x.code === c);
export const countryName = (c: string | null | undefined) => (c ? countries().find((x) => x.code === c)?.name ?? c : '');

export function timeZones(): string[] {
  const list = Intl.supportedValuesOf('timeZone');
  return list.includes('UTC') ? list : ['UTC', ...list];
}
export function isTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
export function currencies(): string[] {
  const all = new Set(Intl.supportedValuesOf('currency'));
  return [...COMMON_CURRENCIES.filter((c) => all.has(c)), ...[...all].filter((c) => !COMMON_CURRENCIES.includes(c)).sort()];
}
export const isCurrency = (c: string) => /^[A-Z]{3}$/.test(c) && Intl.supportedValuesOf('currency').includes(c);

// ───────────────────────── slugs & initials ─────────────────────────

/** "PQP Group Ltd." -> "pqp-group-ltd" (valid slug, or '' if nothing usable). */
export function slugify(name: string): string {
  const s = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41).replace(/-+$/, '');
  return s.length >= 2 ? s : '';
}

export type SlugProblem = 'format' | 'reserved' | 'taken';
export const SLUG_PROBLEMS: Record<SlugProblem, string> = {
  format: '2–41 characters: lowercase letters, numbers and dashes, starting with a letter or number.',
  reserved: 'That word is used by the app itself. Choose another.',
  taken: 'Another business already uses (or used) that address.',
};
export function slugFormatProblem(slug: string): SlugProblem | null {
  if (!SLUG_RE.test(slug)) return 'format';
  if (RESERVED_SLUGS.includes(slug)) return 'reserved';
  return null;
}

/** Live availability check (also counts old slugs that still redirect to another business). */
export async function slugProblem(tx: Tx, slug: string, ownOrgId?: string): Promise<SlugProblem | null> {
  const f = slugFormatProblem(slug);
  if (f) return f;
  if (ownOrgId) {
    // Taking back one of your own old slugs is fine.
    const [own] = rowsOf<{ ok: boolean }>(await tx.execute(sql`
      SELECT EXISTS (SELECT 1 FROM organizations WHERE id = ${ownOrgId} AND slug = ${slug})
          OR EXISTS (SELECT 1 FROM business_slug_redirects WHERE organization_id = ${ownOrgId} AND old_slug = ${slug}) AS ok`));
    if (own?.ok) return null;
  }
  const [r] = rowsOf<{ ok: boolean }>(await tx.execute(sql`SELECT business_slug_available(${slug}) AS ok`));
  return r?.ok ? null : 'taken';
}

export function initialsOf(name: string): string {
  const words = name.normalize('NFKD').replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

// ───────────────────────── validation ─────────────────────────

export interface ProfileFields {
  initials: string | null;
  website: string | null;
  industry: string | null;
  description: string | null;
  employeeRange: string | null;
  foundedYear: number | null;
  phone: string | null;
  linkedinUrl: string | null;
  currency: string;
  country: string;
  legalName: string | null;
  companyNumber: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  senderName: string | null;
  replyTo: string | null;
  signature: string | null;
}

export interface BusinessBasics {
  name: string;
  slug: string;
  color: string;
  timezone: string;
}

export interface ComplianceFields {
  openTracking: boolean;
  clickTracking: boolean;
  retentionMonths: number;
  networkDataRetentionDays: number;
  requireMfa: boolean;
  autoPause: boolean;
}

export const COMPLIANCE_DEFAULTS: ComplianceFields = {
  // UK PECR: open pixels are storage/access on the recipient's device; off unless the business opts in.
  openTracking: false,
  clickTracking: true,
  retentionMonths: 24,
  networkDataRetentionDays: 90,
  requireMfa: false,
  autoPause: true,
};

export type FieldErrors = Record<string, string>;
export class BusinessValidationError extends Error {
  override name = 'BusinessValidationError';
  constructor(public readonly errors: FieldErrors) {
    super(`Invalid business: ${Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join('; ')}`);
  }
}

const URL_RE = /^https?:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?(\/\S*)?$/i;
const clean = (v: unknown, max: number): string | null => {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max + 1) : null;
};
const cleanBlock = (v: unknown): string | null => {
  if (v == null) return null;
  const s = String(v).replace(/\r\n/g, '\n').trim();
  return s || null;
};

export function validateBasics(raw: Partial<Record<keyof BusinessBasics, unknown>>, errors: FieldErrors = {}): BusinessBasics {
  const name = clean(raw.name, 80) ?? '';
  if (!name) errors.name = 'Enter the business name.';
  else if (name.length > 80) errors.name = 'Keep the name to 80 characters or fewer.';
  const slug = String(raw.slug ?? '').trim().toLowerCase();
  const sp = slugFormatProblem(slug);
  if (sp) errors.slug = SLUG_PROBLEMS[sp];
  const color = String(raw.color ?? '').trim();
  if (!COLOR_RE.test(color)) errors.color = 'Choose a colour such as #3B6FD8.';
  const timezone = String(raw.timezone ?? '').trim();
  if (!isTimeZone(timezone)) errors.timezone = 'Choose a time zone from the list.';
  return { name, slug, color: color.toUpperCase(), timezone };
}

export function validateCompliance(raw: Partial<Record<keyof ComplianceFields, unknown>>, errors: FieldErrors = {}): ComplianceFields {
  const bool = (v: unknown, d: boolean) => (v == null ? d : v === true || v === 'on' || v === '1' || v === 'true');
  const int = (v: unknown, d: number) => (v == null || v === '' ? d : Number(v));
  const retentionMonths = int(raw.retentionMonths, COMPLIANCE_DEFAULTS.retentionMonths);
  if (!Number.isInteger(retentionMonths) || retentionMonths < 1 || retentionMonths > 120) errors.retentionMonths = 'Between 1 and 120 months.';
  const networkDataRetentionDays = int(raw.networkDataRetentionDays, COMPLIANCE_DEFAULTS.networkDataRetentionDays);
  if (!Number.isInteger(networkDataRetentionDays) || networkDataRetentionDays < 1 || networkDataRetentionDays > 3650) {
    errors.networkDataRetentionDays = 'Between 1 and 3650 days.';
  }
  return {
    openTracking: bool(raw.openTracking, COMPLIANCE_DEFAULTS.openTracking),
    clickTracking: bool(raw.clickTracking, COMPLIANCE_DEFAULTS.clickTracking),
    retentionMonths, networkDataRetentionDays,
    requireMfa: bool(raw.requireMfa, COMPLIANCE_DEFAULTS.requireMfa),
    autoPause: bool(raw.autoPause, COMPLIANCE_DEFAULTS.autoPause),
  };
}

export function validateProfile(raw: Partial<Record<keyof ProfileFields, unknown>>, errors: FieldErrors = {}): ProfileFields {
  const text = (k: keyof ProfileFields, max: number, label: string) => {
    const v = clean(raw[k], max);
    if (v && v.length > max) errors[k] = `${label}: ${max} characters at most.`;
    return v;
  };
  const initials = clean(raw.initials, 3)?.toUpperCase() ?? null;
  if (initials && !/^[A-Z0-9]{1,3}$/.test(initials)) errors.initials = 'One to three letters or numbers.';

  let website = clean(raw.website, 300);
  if (website && !/^https?:\/\//i.test(website)) website = `https://${website}`;
  if (website && (website.length > 300 || !URL_RE.test(website))) errors.website = 'Enter a web address such as https://example.com.';

  const industry = clean(raw.industry, 80);
  if (industry && !INDUSTRIES.includes(industry)) errors.industry = 'Choose an industry from the list.';
  const description = cleanBlock(raw.description);
  if (description && description.length > 2000) errors.description = 'Keep the description to 2000 characters.';
  const employeeRange = clean(raw.employeeRange, 20);
  if (employeeRange && !EMPLOYEE_RANGES.includes(employeeRange)) errors.employeeRange = 'Choose a range from the list.';

  const fy = clean(raw.foundedYear, 4);
  const foundedYear = fy ? Number(fy) : null;
  if (foundedYear != null && (!Number.isInteger(foundedYear) || foundedYear < 1800 || foundedYear > new Date().getUTCFullYear())) {
    errors.foundedYear = 'Enter a four-digit year.';
  }
  const phone = clean(raw.phone, 40);
  if (phone && !/^\+?[0-9 ()./-]{5,40}$/.test(phone)) errors.phone = 'Digits, spaces and + ( ) - only.';
  let linkedinUrl = clean(raw.linkedinUrl, 300);
  if (linkedinUrl && !/^https?:\/\//i.test(linkedinUrl)) linkedinUrl = `https://${linkedinUrl}`;
  if (linkedinUrl) linkedinUrl = linkedinUrl.replace(/^http:/i, 'https:');
  if (linkedinUrl && !/^https:\/\/([a-z]{2,3}\.)?linkedin\.com\//i.test(linkedinUrl)) errors.linkedinUrl = 'Enter a linkedin.com address.';

  const currency = (clean(raw.currency, 3) ?? 'GBP').toUpperCase();
  if (!isCurrency(currency)) errors.currency = 'Choose a currency from the list.';
  const country = (clean(raw.country, 2) ?? 'GB').toUpperCase();
  if (!isCountry(country)) errors.country = 'Choose a country from the list.';

  const legalName = text('legalName', 160, 'Legal name');
  const companyNumber = clean(raw.companyNumber, 30);
  if (companyNumber && !/^[A-Za-z0-9 -]{2,30}$/.test(companyNumber)) errors.companyNumber = 'Letters, numbers, spaces and dashes.';
  const addressLine1 = text('addressLine1', 120, 'Address');
  const addressLine2 = text('addressLine2', 120, 'Address line 2');
  const city = text('city', 80, 'Town or city');
  const region = text('region', 80, 'County / state');
  const postalCode = clean(raw.postalCode, 12)?.toUpperCase() ?? null;
  if (postalCode && !/^[A-Za-z0-9 -]{2,12}$/.test(postalCode)) errors.postalCode = 'Enter a valid postcode.';
  // A partial address is worse than none in a footer: if any part is given, require the essentials.
  if (addressLine1 || addressLine2 || city || region || postalCode) {
    const need = 'Needed for the email footer address.';
    if (!addressLine1) errors.addressLine1 ??= need;
    if (!city) errors.city ??= need;
    if (!postalCode) errors.postalCode ??= need;
    if (!legalName) errors.legalName ??= 'Emails must name the sender: add the legal company name with the address.';
  }

  const senderName = text('senderName', 80, 'Sender name');
  const replyTo = clean(raw.replyTo, 320)?.toLowerCase() ?? null;
  if (replyTo && !EMAIL_RE.test(replyTo)) errors.replyTo = 'Enter a valid email address.';
  const signature = cleanBlock(raw.signature);
  if (signature && signature.length > 2000) errors.signature = 'Keep the signature to 2000 characters.';

  return {
    initials, website, industry, description, employeeRange, foundedYear, phone, linkedinUrl, currency, country,
    legalName, companyNumber, addressLine1, addressLine2, city, region, postalCode, senderName, replyTo, signature,
  };
}

/**
 * The sender identification line for marketing email footers: "Legal Name, address, postcode,
 * country". Null until the business has filled in a legal name and full postal address.
 */
export function formatPostalAddress(p: Pick<ProfileFields, 'legalName' | 'addressLine1' | 'addressLine2' | 'city' | 'region' | 'postalCode' | 'country'>): string | null {
  if (!p.legalName || !p.addressLine1 || !p.city || !p.postalCode) return null;
  return [p.legalName, p.addressLine1, p.addressLine2, p.city, p.region, p.postalCode, countryName(p.country)]
    .filter((x) => x && String(x).trim()).join(', ');
}

// ───────────────────────── creation ─────────────────────────

export interface CreateBusinessInput extends BusinessBasics {
  /** Pre-generated id: the caller's withTenant() scope must already contain it. */
  id: string;
  groupId: string;
  /** Acting user (group admin), or null for system/seed. */
  createdBy: string | null;
  compliance?: Partial<ComplianceFields>;
  profile?: Partial<ProfileFields>;
  /** Existing users of the group and their role in the new business. */
  members?: { userId: string; role: OrgRole }[];
}

export interface CreatedBusiness {
  id: string;
  slug: string;
  workflows: number;
  members: number;
  inboundFormKey: string;
}

/**
 * Creates a business with everything it needs, in the caller's transaction (so it is all-or-nothing):
 *   organization row (compliance settings), company profile, deliverability settings (time zone,
 *   auto-pause), the prebuilt workflows, a website enquiry form and the initial team.
 * Sending domains, mailboxes, contacts and lead owners are added afterwards from the onboarding
 * checklist, because they need real details from the business.
 */
export async function createBusiness(tx: Tx, input: CreateBusinessInput): Promise<CreatedBusiness> {
  const errors: FieldErrors = {};
  const basics = validateBasics(input, errors);
  const compliance = validateCompliance({ ...COMPLIANCE_DEFAULTS, ...input.compliance }, errors);
  const profile = validateProfile({ ...input.profile, initials: input.profile?.initials || initialsOf(input.name) }, errors);
  const members = input.members ?? [];
  const seen = new Set<string>();
  for (const m of members) {
    if (!BUSINESS_ROLES.includes(m.role)) errors.members = `Unknown role ${m.role}.`;
    if (seen.has(m.userId)) errors.members = 'Each person can be added once.';
    seen.add(m.userId);
  }
  if (Object.keys(errors).length) throw new BusinessValidationError(errors);
  const taken = await slugProblem(tx, basics.slug);
  if (taken) throw new BusinessValidationError({ slug: SLUG_PROBLEMS[taken] });

  await tx.execute(sql`
    INSERT INTO organizations (id, group_id, slug, name, color, open_tracking_enabled, click_tracking_enabled,
      retention_months, network_data_retention_days, require_mfa, created_by)
    VALUES (${input.id}, ${input.groupId}, ${basics.slug}, ${basics.name}, ${basics.color}, ${compliance.openTracking},
      ${compliance.clickTracking}, ${compliance.retentionMonths}, ${compliance.networkDataRetentionDays}, ${compliance.requireMfa},
      ${input.createdBy})`);
  // The insert trigger already creates them; calling again is a no-op and keeps this explicit.
  await tx.execute(sql`SELECT ensure_prebuilt_workflows(${input.id})`);
  await tx.execute(sql`
    INSERT INTO deliverability_settings (organization_id, timezone, auto_pause)
    VALUES (${input.id}, ${basics.timezone}, ${compliance.autoPause})`);
  await tx.execute(sql`
    INSERT INTO business_profiles (organization_id, initials, website, industry, description, employee_range, founded_year, phone,
      linkedin_url, currency, country, legal_name, company_number, address_line1, address_line2, city, region, postal_code,
      sender_name, reply_to, signature, updated_by)
    VALUES (${input.id}, ${profile.initials || null}, ${profile.website}, ${profile.industry}, ${profile.description}, ${profile.employeeRange},
      ${profile.foundedYear}, ${profile.phone}, ${profile.linkedinUrl}, ${profile.currency}, ${profile.country}, ${profile.legalName},
      ${profile.companyNumber}, ${profile.addressLine1}, ${profile.addressLine2}, ${profile.city}, ${profile.region}, ${profile.postalCode},
      ${profile.senderName ?? basics.name}, ${profile.replyTo}, ${profile.signature}, ${input.createdBy})`);
  const inboundFormKey = randomBytes(18).toString('base64url');
  await tx.execute(sql`
    INSERT INTO inbound_forms (organization_id, name, public_key, recipient_type)
    VALUES (${input.id}, 'Website contact form', ${inboundFormKey}, 'corporate')`);

  for (const m of members) {
    const [u] = rowsOf<{ group_id: string; group_role: string | null; disabled_at: string | null }>(await tx.execute(sql`
      SELECT group_id, group_role, disabled_at FROM users WHERE id = ${m.userId}`));
    if (!u || u.group_id !== input.groupId) throw new BusinessValidationError({ members: 'Only people in your group can be added.' });
    if (u.disabled_at) throw new BusinessValidationError({ members: 'A disabled account cannot be added.' });
    if (u.group_role) continue; // group users can already open every business
    await tx.execute(sql`
      INSERT INTO memberships (user_id, organization_id, role, invited_by)
      VALUES (${m.userId}, ${input.id}, ${m.role}, ${input.createdBy})`);
  }
  const [wf] = rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM workflows WHERE organization_id = ${input.id}`));
  const [mc] = rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM memberships WHERE organization_id = ${input.id}`));
  return { id: input.id, slug: basics.slug, workflows: wf?.n ?? 0, members: mc?.n ?? 0, inboundFormKey };
}

// ───────────────────────── archiving ─────────────────────────

export interface ArchiveResult { campaignsPaused: number; followupsCancelled: number; queuedFollowupsHeld: number }

/**
 * Archive: stop all sending, keep all data. Live campaigns are paused (they keep their queue, so
 * they can be resumed after unarchiving), waiting workflow follow-ups are cancelled and queued
 * follow-up emails are held. The worker also skips archived businesses (defence in depth).
 */
export async function archiveBusiness(tx: Tx, orgId: string, by: string | null): Promise<ArchiveResult | null> {
  const [o] = rowsOf<{ id: string }>(await tx.execute(sql`
    UPDATE organizations SET archived_at = now(), archived_by = ${by}
    WHERE id = ${orgId} AND archived_at IS NULL RETURNING id`));
  if (!o) return null;
  const paused = rowsOf<{ id: string }>(await tx.execute(sql`
    UPDATE campaigns SET status = 'paused', paused_reason = 'Business archived'
    WHERE organization_id = ${orgId} AND status IN ('sending', 'scheduled') RETURNING id`));
  const cancelled = rowsOf<{ id: string }>(await tx.execute(sql`
    UPDATE workflow_enrollments SET status = 'cancelled', outcome = 'business_archived', finished_at = now()
    WHERE organization_id = ${orgId} AND status = 'waiting' RETURNING id`));
  const held = rowsOf<{ id: string }>(await tx.execute(sql`
    UPDATE messages SET status = 'blocked', blocked_reason = 'business archived'
    WHERE organization_id = ${orgId} AND status = 'queued' AND campaign_id IS NULL RETURNING id`));
  await tx.execute(sql`
    UPDATE notifications SET status = 'blocked', last_error = 'Business archived'
    WHERE organization_id = ${orgId} AND status = 'queued'`);
  return { campaignsPaused: paused.length, followupsCancelled: cancelled.length, queuedFollowupsHeld: held.length };
}

/** Unarchive: the business can send again. Paused campaigns stay paused until someone resumes them. */
export async function unarchiveBusiness(tx: Tx, orgId: string): Promise<boolean> {
  const r = rowsOf<{ id: string }>(await tx.execute(sql`
    UPDATE organizations SET archived_at = NULL, archived_by = NULL WHERE id = ${orgId} AND archived_at IS NOT NULL RETURNING id`));
  return r.length > 0;
}

// ───────────────────────── onboarding ─────────────────────────

export type OnboardingKey = 'domain' | 'mailbox' | 'contacts' | 'owners' | 'workflows' | 'test_send';
export interface OnboardingItem { key: OnboardingKey; done: boolean }
export interface OnboardingStatus { items: OnboardingItem[]; done: number; total: number; completedAt: string | null }

/** Each item ticks itself from real data. Once all are done the business is marked onboarded. */
export async function onboardingStatus(tx: Tx, orgId: string): Promise<OnboardingStatus> {
  const [r] = rowsOf<{
    domain: boolean; mailbox: boolean; contacts: boolean; owners: boolean; workflows: boolean; test_send: boolean; completed_at: string | null;
  }>(await tx.execute(sql`
    SELECT
      EXISTS (SELECT 1 FROM sending_domains d WHERE d.organization_id = o.id AND d.dns_checked_at IS NOT NULL
              AND d.spf_status = 'pass' AND d.dkim_status = 'pass' AND d.dmarc_status <> 'fail') AS domain,
      EXISTS (SELECT 1 FROM mailboxes m WHERE m.organization_id = o.id AND m.status = 'active') AS mailbox,
      EXISTS (SELECT 1 FROM contacts c WHERE c.organization_id = o.id AND c.status <> 'erased') AS contacts,
      EXISTS (SELECT 1 FROM lead_owners l WHERE l.organization_id = o.id AND l.active) AS owners,
      (o.workflows_reviewed_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM workflows w WHERE w.organization_id = o.id AND w.updated_at > w.created_at + interval '1 second')) AS workflows,
      EXISTS (SELECT 1 FROM messages m WHERE m.organization_id = o.id AND m.status = 'accepted') AS test_send,
      o.onboarding_completed_at::text AS completed_at
    FROM organizations o WHERE o.id = ${orgId}`));
  const keys: OnboardingKey[] = ['domain', 'mailbox', 'contacts', 'owners', 'workflows', 'test_send'];
  const items = keys.map((key) => ({ key, done: !!r?.[key] }));
  const done = items.filter((i) => i.done).length;
  let completedAt = r?.completed_at ?? null;
  if (r && !completedAt && done === items.length) {
    const [u] = rowsOf<{ at: string }>(await tx.execute(sql`
      UPDATE organizations SET onboarding_completed_at = now()
      WHERE id = ${orgId} AND onboarding_completed_at IS NULL RETURNING onboarding_completed_at::text AS at`));
    completedAt = u?.at ?? new Date().toISOString();
  }
  return { items, done, total: items.length, completedAt };
}

export async function markWorkflowsReviewed(tx: Tx, orgId: string): Promise<void> {
  await tx.execute(sql`UPDATE organizations SET workflows_reviewed_at = COALESCE(workflows_reviewed_at, now()) WHERE id = ${orgId}`);
}
