import 'server-only';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { requireActor, tenantContext, type Actor } from './auth/actor';
import { resolveScope, type Scope } from './auth/permissions';

/** Actor + resolved business scope for a /b/[biz]/... route. 404s on unknown businesses. */
export const loadScope = cache(async (biz: string): Promise<{ actor: Actor; scope: Exclude<Scope, { kind: 'not_found' }> }> => {
  const actor = await requireActor();
  const scope = resolveScope(actor, decodeURIComponent(biz));
  if (scope.kind === 'not_found') notFound();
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
