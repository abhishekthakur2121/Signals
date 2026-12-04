import type { Actor, BusinessRef } from './actor';

export type Permission = 'view_aggregates' | 'view_recipients' | 'export' | 'manage';

const ORG_ROLE_PERMS: Record<string, readonly Permission[]> = {
  owner: ['view_aggregates', 'view_recipients', 'export', 'manage'],
  admin: ['view_aggregates', 'view_recipients', 'export', 'manage'],
  analyst: ['view_aggregates', 'view_recipients', 'export'],
  member: ['view_aggregates'],
  viewer: ['view_aggregates'],
};

const GROUP_ROLE_PERMS: Record<string, readonly Permission[]> = {
  group_admin: ['view_aggregates', 'view_recipients', 'export', 'manage'],
  group_analyst: ['view_aggregates', 'export'],
};

/** Pure permission check: deny unless a role explicitly grants it. */
export function can(actor: Pick<Actor, 'groupRole' | 'roles' | 'orgIds'>, orgId: string, perm: Permission): boolean {
  if (!actor.orgIds.includes(orgId)) return false;
  if (actor.groupRole && GROUP_ROLE_PERMS[actor.groupRole]?.includes(perm)) return true;
  const role = actor.roles[orgId];
  return !!role && (ORG_ROLE_PERMS[role]?.includes(perm) ?? false);
}

export type Scope =
  | { kind: 'group'; orgIds: string[]; businesses: BusinessRef[] }
  | { kind: 'org'; org: BusinessRef; orgIds: [string] }
  | { kind: 'denied'; org: BusinessRef }
  | { kind: 'not_found' };

/** Resolves the URL business segment ('all' or a slug) against what the actor may see. */
export function resolveScope(actor: Pick<Actor, 'groupRole' | 'orgIds' | 'directory'>, biz: string): Scope {
  if (biz === 'all') {
    if (!actor.groupRole) return { kind: 'not_found' };
    return {
      kind: 'group',
      orgIds: [...actor.orgIds],
      businesses: actor.directory.filter((b) => actor.orgIds.includes(b.id)),
    };
  }
  const org = actor.directory.find((b) => b.slug === biz);
  if (!org) return { kind: 'not_found' };
  if (!actor.orgIds.includes(org.id)) return { kind: 'denied', org };
  return { kind: 'org', org, orgIds: [org.id] };
}

/** Default landing scope: group view for group roles, otherwise the first accessible business. */
export function defaultBiz(actor: Pick<Actor, 'groupRole' | 'orgIds' | 'directory'>): string | null {
  if (actor.groupRole) return 'all';
  return actor.directory.find((b) => actor.orgIds.includes(b.id))?.slug ?? null;
}
