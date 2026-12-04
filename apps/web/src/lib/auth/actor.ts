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
}

/** Current user, resolved once per request. Null if not signed in. */
export const getActor = cache(async (): Promise<Actor | null> => {
  const s = await readSession();
  if (!s) return null;
  const [u] = await db()
    .select()
    .from(users)
    .where(and(eq(users.id, s.userId), isNull(users.disabledAt)))
    .limit(1);
  if (!u) return null;
  const [ids] = rowsOf<{ ids: string[] | string }>(await db().execute(sql`SELECT auth_org_ids(${u.id}) AS ids`));
  const directory = rowsOf<BusinessRef>(await db().execute(sql`SELECT * FROM group_directory(${u.id})`));
  const ms = await db().select().from(memberships).where(eq(memberships.userId, u.id));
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
  };
});

/** Drivers return uuid[] either as a JS array or as the text form '{a,b}'. */
function parsePgArray(v: string[] | string | undefined): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  return v.replace(/^\{|\}$/g, '').split(',').filter(Boolean);
}

export async function requireActor(): Promise<Actor> {
  const a = await getActor();
  if (!a) redirect('/login');
  return a;
}

export function tenantContext(actor: Actor, orgIds: readonly string[]): TenantContext {
  for (const id of orgIds) if (!actor.orgIds.includes(id)) throw new Error('No access to this business');
  return { userId: actor.userId, groupId: actor.groupId, orgIds };
}
