import 'server-only';
import { rowsOf } from '@signal/db';
import { sql } from 'drizzle-orm';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { cache } from 'react';
import { requireActor, tenantContext, type Actor } from './auth/actor';
import { resolveScope, type Scope } from './auth/permissions';
import { db } from './db';

/**
 * Actor + resolved business scope for a /b/[biz]/... route. 404s on unknown businesses; an old
 * slug of a renamed business (in the user's group) redirects to the same page under the new one.
 */
export const loadScope = cache(async (biz: string): Promise<{ actor: Actor; scope: Exclude<Scope, { kind: 'not_found' }> }> => {
  const actor = await requireActor();
  const slug = decodeURIComponent(biz);
  const scope = resolveScope(actor, slug);
  if (scope.kind === 'not_found') {
    const moved = /^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)
      ? rowsOf<{ s: string | null }>(await db().execute(sql`SELECT resolve_business_slug(${actor.userId}, ${slug}) AS s`))[0]?.s
      : null;
    if (moved) {
      const path = (await headers()).get('x-pathname') ?? '';
      const prefix = `/b/${slug}`;
      redirect(path.startsWith(`${prefix}/`) ? `/b/${moved}${path.slice(prefix.length)}` : `/b/${moved}/overview`);
    }
    notFound();
  }
  return { actor, scope };
});

/** For pages that need data: throws a denied scope back to the layout (which renders the denied state). */
export async function loadDataScope(biz: string) {
  const { actor, scope } = await loadScope(biz);
  if (scope.kind === 'denied') return null;
  return { actor, scope, ctx: tenantContext(actor, scope.orgIds) };
}

export function roleLabel(actor: Actor, orgId?: string): string {
  if (actor.groupRole === 'group_admin') return 'Group admin';
  if (actor.groupRole === 'group_analyst') return 'Group analyst';
  const r = orgId ? actor.roles[orgId] : undefined;
  return r ? r[0]!.toUpperCase() + r.slice(1) : 'Member';
}
