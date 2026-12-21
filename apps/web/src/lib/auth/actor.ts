import 'server-only';
import { memberships, rowsOf, users, type GroupRole, type OrgRole, type TenantContext } from '@signal/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { db } from '../db';
import { readSession } from './session';

export interface BusinessRef {
  id: string;
  slug: string;
  name: string;
  color: string;
  /** Archived: no sending, hidden from switchers; group admins still see it in Businesses. */
  archived?: boolean;
  /** Brand mark: 1-3 initials, and a cache key for the uploaded logo (null = no logo). */
  initials?: string | null;
  logoVersion?: string | null;
}

export interface Actor {
  userId: string;
  sessionId: string;
  name: string;
  email: string;
  groupId: string;
  groupRole: GroupRole | null;
  /** Businesses this user may act on (all of the group for group roles). */
  orgIds: string[];
  /** Per-business role from memberships (group roles have none). */
  roles: Record<string, OrgRole>;
  /** All businesses in the group: names/colours only, for the switcher. */
  directory: BusinessRef[];
  /** Two-factor login is switched on for this user. */
  mfaEnabled: boolean;
  /** A business this user can open requires two-factor login. */
  mfaRequired: boolean;
}

/**
 * Signed-in user, resolved once per request, whether or not they still have to set up two-factor
 * login. Only the two-factor setup page should use this directly.
 */
export const getActorForMfaSetup = cache(async (): Promise<Actor | null> => {
  const s = await readSession();
  if (!s) return null;
  const [u] = await db()
    .select()
    .from(users)
    .where(and(eq(users.id, s.userId), isNull(users.disabledAt)))
    .limit(1);
  if (!u) return null;
  const [ids] = rowsOf<{ ids: string[] | string }>(await db().execute(sql`SELECT auth_org_ids(${u.id}) AS ids`));
  const directory = rowsOf<{ id: string; slug: string; name: string; color: string; archived: boolean | null; initials: string | null; logo_version: string | null }>(
    await db().execute(sql`SELECT * FROM group_directory(${u.id})`),
  ).map((b): BusinessRef => ({
    id: b.id, slug: b.slug, name: b.name, color: b.color, archived: !!b.archived, initials: b.initials, logoVersion: b.logo_version,
  }));
  const ms = await db().select().from(memberships).where(and(eq(memberships.userId, u.id), isNull(memberships.deactivatedAt)));
  const [req] = rowsOf<{ r: boolean }>(await db().execute(sql`SELECT auth_mfa_required(${u.id}) AS r`));
  return {
    userId: u.id,
    sessionId: s.sessionId,
    name: u.name,
    email: u.email,
    groupId: u.groupId,
    groupRole: u.groupRole,
    orgIds: parsePgArray(ids?.ids),
    roles: Object.fromEntries(ms.map((m) => [m.organizationId, m.role])),
    directory,
    mfaEnabled: !!u.mfaEnabledAt,
    mfaRequired: !!req?.r,
  };
});

/** Must this user set up two-factor login before doing anything else? */
export const needsMfaSetup = (a: Pick<Actor, 'mfaEnabled' | 'mfaRequired'>) => a.mfaRequired && !a.mfaEnabled;

/**
 * Current user, resolved once per request. Null if not signed in, or if a business they belong to
 * requires two-factor login and they have not set it up yet (so API routes refuse them too).
 */
export const getActor = cache(async (): Promise<Actor | null> => {
  const a = await getActorForMfaSetup();
  return a && !needsMfaSetup(a) ? a : null;
});

/** Drivers return uuid[] either as a JS array or as the text form '{a,b}'. */
function parsePgArray(v: string[] | string | undefined): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  return v.replace(/^\{|\}$/g, '').split(',').filter(Boolean);
}

export async function requireActor(): Promise<Actor> {
  const a = await getActorForMfaSetup();
  if (!a) redirect('/login');
  if (needsMfaSetup(a)) redirect('/account/security?required=1');
  return a;
}

export function tenantContext(actor: Actor, orgIds: readonly string[]): TenantContext {
  for (const id of orgIds) if (!actor.orgIds.includes(id)) throw new Error('No access to this business');
  return { userId: actor.userId, groupId: actor.groupId, orgIds };
}
