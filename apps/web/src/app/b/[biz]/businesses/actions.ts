'use server';

import { randomUUID } from 'node:crypto';
import {
  archiveBusiness, BusinessValidationError, createBusiness, markWorkflowsReviewed, rowsOf, slugProblem, SLUG_PROBLEMS, unarchiveBusiness,
  validateBasics, validateCompliance, validateProfile, withTenant, type FieldErrors, type OrgRole, type Tx,
} from '@signal/db';
import { sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { requireActor, tenantContext, type Actor } from '@/lib/auth/actor';
import { canArchiveBusiness, canCreateBusiness, canEditBusiness, resolveScope } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { isOrgRole } from '@/lib/auth/team-rules';
import { db } from '@/lib/db';

export interface FormState {
  errors?: FieldErrors;
  /** Error not tied to one field. */
  error?: string;
  /** Saved: short confirmation. */
  ok?: string;
  /** Bumped on every successful save so the client can tell two saves apart. */
  savedAt?: number;
}

const FORBIDDEN = 'Your role does not allow that. Business owners and admins, and group admins, can edit a business.';
const fields = (form: FormData, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, form.get(k) == null ? undefined : String(form.get(k))]));
const PROFILE_KEYS = [
  'initials', 'website', 'industry', 'description', 'employeeRange', 'foundedYear', 'phone', 'linkedinUrl', 'currency', 'country',
  'legalName', 'companyNumber', 'addressLine1', 'addressLine2', 'city', 'region', 'postalCode', 'senderName', 'replyTo', 'signature',
] as const;

/** The business named by the form's biz field, re-checked against the signed-in user (never trusts ids from the form). */
async function businessFor(form: FormData, check: (actor: Actor, orgId: string) => boolean) {
  const actor = await requireActor();
  const biz = String(form.get('biz') ?? '');
  const scope = resolveScope(actor, biz);
  if (scope.kind !== 'org' || !check(actor, scope.org.id)) return null;
  return { actor, biz, org: scope.org, ctx: tenantContext(actor, [scope.org.id]), ip: await clientIp() };
}
type Ctx = NonNullable<Awaited<ReturnType<typeof businessFor>>>;

const log = (tx: Tx, a: Pick<Ctx, 'actor' | 'ip'>, orgId: string, action: string, metadata: Record<string, unknown> = {}) =>
  audit(tx, { groupId: a.actor.groupId, organizationId: orgId, actorUserId: a.actor.userId, action, entityType: 'organization', entityId: orgId, metadata, ip: a.ip });

// ───────────────────────── slug availability (live check) ─────────────────────────

export async function checkSlugAction(slug: string, ownBiz: string | null): Promise<{ ok: boolean; message: string }> {
  const actor = await requireActor();
  const clean = slug.trim().toLowerCase().slice(0, 60);
  let ownId: string | undefined;
  if (ownBiz) {
    const scope = resolveScope(actor, ownBiz);
    if (scope.kind !== 'org' || !canEditBusiness(actor, scope.org.id)) return { ok: false, message: FORBIDDEN };
    ownId = scope.org.id;
  } else if (!canCreateBusiness(actor)) {
    return { ok: false, message: 'Only group admins can create businesses.' };
  }
  const p = await withTenant(db(), tenantContext(actor, ownId ? [ownId] : []), (tx) => slugProblem(tx, clean, ownId));
  return p ? { ok: false, message: SLUG_PROBLEMS[p] } : { ok: true, message: `Available: /b/${clean}` };
}

// ───────────────────────── create (wizard) ─────────────────────────

export async function createBusinessAction(_prev: FormState, form: FormData): Promise<FormState> {
  const actor = await requireActor();
  if (!canCreateBusiness(actor)) return { error: 'Only group admins can create businesses.' };
  const errors: FieldErrors = {};
  const basics = validateBasics(fields(form, ['name', 'slug', 'color', 'timezone']), errors);
  const compliance = validateCompliance({
    openTracking: form.get('openTracking') === 'on', clickTracking: form.get('clickTracking') === 'on',
    requireMfa: form.get('requireMfa') === 'on', autoPause: form.get('autoPause') === 'on',
    retentionMonths: String(form.get('retentionMonths') ?? ''), networkDataRetentionDays: String(form.get('networkDataRetentionDays') ?? ''),
  }, errors);
  const profile = validateProfile(fields(form, ['industry', 'country', 'currency', 'website']), errors);
  if (!profile.industry) errors.industry = 'Choose an industry.';

  // Team: member:<userId> = role (empty = not added). Only people of this group, checked again in createBusiness.
  const members: { userId: string; role: OrgRole }[] = [];
  for (const [k, v] of form.entries()) {
    if (!k.startsWith('member:') || !v) continue;
    const role = String(v);
    if (!isOrgRole(role)) { errors.members = 'Choose a valid role for each person.'; continue; }
    members.push({ userId: k.slice(7), role });
  }
  if (members.length > 200) errors.members = 'Add at most 200 people here; invite more later.';
  if (Object.keys(errors).length) return { errors };

  const id = randomUUID();
  const ip = await clientIp();
  let slug: string;
  try {
    const created = await withTenant(db(), { userId: actor.userId, groupId: actor.groupId, orgIds: [id] }, async (tx) => {
      const r = await createBusiness(tx, { ...basics, id, groupId: actor.groupId, createdBy: actor.userId, compliance, profile, members });
      await log(tx, { actor, ip }, id, 'business.create', {
        slug: r.slug, name: basics.name, members: members.map((m) => ({ user: m.userId, role: m.role })), compliance,
      });
      return r;
    });
    slug = created.slug;
  } catch (e) {
    if (e instanceof BusinessValidationError) return { errors: e.errors };
    if (isUniqueViolation(e)) return { errors: { slug: SLUG_PROBLEMS.taken } };
    throw e;
  }
  revalidatePath('/', 'layout');
  redirect(`/b/${slug}/businesses?created=1`);
}

function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string; message?: string }; message?: string };
  return err?.code === '23505' || err?.cause?.code === '23505' || /duplicate key|reserved by another business/i.test(`${err?.message} ${err?.cause?.message}`);
}

// ───────────────────────── profile ─────────────────────────

export async function saveProfileAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await businessFor(form, canEditBusiness);
  if (!a) return { error: FORBIDDEN };
  const errors: FieldErrors = {};
  const basics = validateBasics(fields(form, ['name', 'slug', 'color', 'timezone']), errors);
  const p = validateProfile(fields(form, PROFILE_KEYS), errors);
  if (Object.keys(errors).length) return { errors };

  let changed: string[] = [];
  try {
    changed = await withTenant(db(), a.ctx, async (tx) => {
      const [before] = rowsOf<Record<string, unknown>>(await tx.execute(sql`
        SELECT o.slug, o.name, o.color, COALESCE(ds.timezone, 'Europe/London') AS timezone, p.*
        FROM organizations o LEFT JOIN business_profiles p ON p.organization_id = o.id
        LEFT JOIN deliverability_settings ds ON ds.organization_id = o.id WHERE o.id = ${a.org.id}`));
      if (basics.slug !== before?.slug) {
        const problem = await slugProblem(tx, basics.slug, a.org.id);
        if (problem) throw new BusinessValidationError({ slug: SLUG_PROBLEMS[problem] });
      }
      await tx.execute(sql`UPDATE organizations SET name = ${basics.name}, slug = ${basics.slug}, color = ${basics.color} WHERE id = ${a.org.id}`);
      await tx.execute(sql`
        INSERT INTO deliverability_settings (organization_id, timezone) VALUES (${a.org.id}, ${basics.timezone})
        ON CONFLICT (organization_id) DO UPDATE SET timezone = EXCLUDED.timezone`);
      await tx.execute(sql`
        INSERT INTO business_profiles (organization_id, initials, website, industry, description, employee_range, founded_year, phone, linkedin_url,
          currency, country, legal_name, company_number, address_line1, address_line2, city, region, postal_code, sender_name, reply_to, signature, updated_by)
        VALUES (${a.org.id}, ${p.initials}, ${p.website}, ${p.industry}, ${p.description}, ${p.employeeRange}, ${p.foundedYear}, ${p.phone}, ${p.linkedinUrl},
          ${p.currency}, ${p.country}, ${p.legalName}, ${p.companyNumber}, ${p.addressLine1}, ${p.addressLine2}, ${p.city}, ${p.region}, ${p.postalCode},
          ${p.senderName}, ${p.replyTo}, ${p.signature}, ${a.actor.userId})
        ON CONFLICT (organization_id) DO UPDATE SET initials = EXCLUDED.initials, website = EXCLUDED.website, industry = EXCLUDED.industry,
          description = EXCLUDED.description, employee_range = EXCLUDED.employee_range, founded_year = EXCLUDED.founded_year, phone = EXCLUDED.phone,
          linkedin_url = EXCLUDED.linkedin_url, currency = EXCLUDED.currency, country = EXCLUDED.country, legal_name = EXCLUDED.legal_name,
          company_number = EXCLUDED.company_number, address_line1 = EXCLUDED.address_line1, address_line2 = EXCLUDED.address_line2,
          city = EXCLUDED.city, region = EXCLUDED.region, postal_code = EXCLUDED.postal_code, sender_name = EXCLUDED.sender_name,
          reply_to = EXCLUDED.reply_to, signature = EXCLUDED.signature, updated_by = EXCLUDED.updated_by`);
      const after: Record<string, unknown> = {
        slug: basics.slug, name: basics.name, color: basics.color, timezone: basics.timezone, initials: p.initials, website: p.website,
        industry: p.industry, description: p.description, employee_range: p.employeeRange, founded_year: p.foundedYear, phone: p.phone,
        linkedin_url: p.linkedinUrl, currency: p.currency, country: p.country, legal_name: p.legalName, company_number: p.companyNumber,
        address_line1: p.addressLine1, address_line2: p.addressLine2, city: p.city, region: p.region, postal_code: p.postalCode,
        sender_name: p.senderName, reply_to: p.replyTo, signature: p.signature,
      };
      const diff = Object.keys(after).filter((k) => String(after[k] ?? '') !== String(before?.[k] ?? ''));
      if (diff.length) {
        await log(tx, a, a.org.id, 'business.profile', { changed: diff, ...(diff.includes('slug') ? { from: before?.slug, to: basics.slug } : {}) });
      }
      return diff;
    });
  } catch (e) {
    if (e instanceof BusinessValidationError) return { errors: e.errors };
    if (isUniqueViolation(e)) return { errors: { slug: SLUG_PROBLEMS.taken } };
    throw e;
  }
  revalidatePath('/', 'layout');
  if (changed.includes('slug')) redirect(`/b/${basics.slug}/businesses/settings?tab=profile&done=slug`);
  return { ok: changed.length ? 'Profile saved.' : 'No changes to save.', savedAt: Date.now() };
}

// ───────────────────────── logo ─────────────────────────

const LOGO_TYPES: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};
const MAX_LOGO_BYTES = 256 * 1024;

export async function uploadLogoAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await businessFor(form, canEditBusiness);
  if (!a) return { error: FORBIDDEN };
  const file = form.get('logo');
  if (!(file instanceof File) || file.size === 0) return { errors: { logo: 'Choose an image file.' } };
  if (file.size > MAX_LOGO_BYTES) return { errors: { logo: 'The logo must be 256 KB or smaller.' } };
  const bytes = Buffer.from(await file.arrayBuffer());
  // Trust the file's content, not its name or declared type. SVG is refused (it can carry script).
  const type = Object.keys(LOGO_TYPES).find((t) => LOGO_TYPES[t]!(bytes));
  if (!type) return { errors: { logo: 'Use a PNG, JPEG, WebP or GIF image.' } };
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`
      INSERT INTO business_profiles (organization_id, logo, logo_type, logo_updated_at, updated_by)
      VALUES (${a.org.id}, ${bytes}, ${type}, now(), ${a.actor.userId})
      ON CONFLICT (organization_id) DO UPDATE SET logo = EXCLUDED.logo, logo_type = EXCLUDED.logo_type, logo_updated_at = now(), updated_by = EXCLUDED.updated_by`);
    await log(tx, a, a.org.id, 'business.logo', { type, bytes: bytes.length });
  });
  revalidatePath('/', 'layout');
  return { ok: 'Logo updated.', savedAt: Date.now() };
}

export async function removeLogoAction(form: FormData): Promise<void> {
  const a = await businessFor(form, canEditBusiness);
  if (!a) redirect(`/b/${encodeURIComponent(String(form.get('biz') ?? ''))}/businesses/settings?error=forbidden`);
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`UPDATE business_profiles SET logo = NULL, logo_type = NULL, logo_updated_at = now(), updated_by = ${a.actor.userId} WHERE organization_id = ${a.org.id}`);
    await log(tx, a, a.org.id, 'business.logo', { removed: true });
  });
  revalidatePath('/', 'layout');
  redirect(`/b/${a.biz}/businesses/settings?tab=profile&done=logo_removed`);
}

// ───────────────────────── compliance ─────────────────────────

export async function saveComplianceAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await businessFor(form, canEditBusiness);
  if (!a) return { error: FORBIDDEN };
  const errors: FieldErrors = {};
  const c = validateCompliance({
    openTracking: form.get('openTracking') === 'on', clickTracking: form.get('clickTracking') === 'on',
    retentionMonths: String(form.get('retentionMonths') ?? ''), networkDataRetentionDays: String(form.get('networkDataRetentionDays') ?? ''),
  }, errors);
  if (Object.keys(errors).length) return { errors };
  await withTenant(db(), a.ctx, async (tx) => {
    const [before] = rowsOf<{ open_tracking_enabled: boolean; click_tracking_enabled: boolean; retention_months: number; network_data_retention_days: number }>(await tx.execute(sql`
      SELECT open_tracking_enabled, click_tracking_enabled, retention_months, network_data_retention_days FROM organizations WHERE id = ${a.org.id}`));
    await tx.execute(sql`
      UPDATE organizations SET open_tracking_enabled = ${c.openTracking}, click_tracking_enabled = ${c.clickTracking},
        retention_months = ${c.retentionMonths}, network_data_retention_days = ${c.networkDataRetentionDays}
      WHERE id = ${a.org.id}`);
    await log(tx, a, a.org.id, 'business.compliance', {
      from: before && { openTracking: before.open_tracking_enabled, clickTracking: before.click_tracking_enabled, retentionMonths: before.retention_months, networkDataRetentionDays: before.network_data_retention_days },
      to: { openTracking: c.openTracking, clickTracking: c.clickTracking, retentionMonths: c.retentionMonths, networkDataRetentionDays: c.networkDataRetentionDays },
    });
  });
  revalidatePath(`/b/${a.biz}`, 'layout');
  return { ok: 'Compliance settings saved.', savedAt: Date.now() };
}

// ───────────────────────── archive ─────────────────────────

export async function archiveAction(_prev: FormState, form: FormData): Promise<FormState> {
  const a = await businessFor(form, canArchiveBusiness);
  if (!a) return { error: 'Only an owner of this business or a group admin can archive it.' };
  const confirm = String(form.get('confirm') ?? '').trim();
  if (confirm.toLowerCase() !== a.org.slug.toLowerCase()) return { errors: { confirm: `Type ${a.org.slug} to confirm.` } };
  const reason = String(form.get('reason') ?? '').trim().slice(0, 300) || null;
  const r = await withTenant(db(), a.ctx, async (tx) => {
    const res = await archiveBusiness(tx, a.org.id, a.actor.userId);
    if (res) await log(tx, a, a.org.id, 'business.archive', { ...res, reason });
    return res;
  });
  if (!r) return { error: 'This business is already archived.' };
  revalidatePath('/', 'layout');
  redirect(`/b/${a.biz}/businesses/settings?tab=danger&done=archived`);
}

export async function unarchiveAction(form: FormData): Promise<void> {
  const a = await businessFor(form, canArchiveBusiness);
  if (!a) redirect(`/b/${encodeURIComponent(String(form.get('biz') ?? ''))}/businesses/settings?tab=danger&error=forbidden`);
  await withTenant(db(), a.ctx, async (tx) => {
    if (await unarchiveBusiness(tx, a.org.id)) await log(tx, a, a.org.id, 'business.unarchive');
  });
  revalidatePath('/', 'layout');
  redirect(`/b/${a.biz}/businesses/settings?tab=danger&done=unarchived`);
}

// ───────────────────────── onboarding ─────────────────────────

export async function markWorkflowsReviewedAction(form: FormData): Promise<void> {
  const a = await businessFor(form, canEditBusiness);
  if (!a) redirect(`/b/${encodeURIComponent(String(form.get('biz') ?? ''))}/businesses?error=forbidden`);
  await withTenant(db(), a.ctx, async (tx) => {
    await markWorkflowsReviewed(tx, a.org.id);
    await log(tx, a, a.org.id, 'business.workflows_reviewed');
  });
  revalidatePath(`/b/${a.biz}/businesses`);
  redirect(`/b/${a.biz}/businesses`);
}
