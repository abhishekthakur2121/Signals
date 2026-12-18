import type { Actor, BusinessRef } from './actor';

/**
 * view_aggregates  reports
 * view_recipients  person-level engagement
 * work_leads       see and update leads (sales owners such as Jonathan)
 * edit             contacts, templates, draft campaigns
 * manage           start/stop sending, workflows, owners, mailboxes, privacy requests
 */
export type Permission = 'view_aggregates' | 'view_recipients' | 'work_leads' | 'edit' | 'export' | 'manage';

const ORG_ROLE_PERMS: Record<string, readonly Permission[]> = {
  owner: ['view_aggregates', 'view_recipients', 'work_leads', 'edit', 'export', 'manage'],
  admin: ['view_aggregates', 'view_recipients', 'work_leads', 'edit', 'export', 'manage'],
  analyst: ['view_aggregates', 'view_recipients', 'work_leads', 'export'],
  member: ['view_aggregates', 'work_leads', 'edit'],
  viewer: ['view_aggregates'],
};

const GROUP_ROLE_PERMS: Record<string, readonly Permission[]> = {
  group_admin: ['view_aggregates', 'view_recipients', 'work_leads', 'edit', 'export', 'manage'],
  group_analyst: ['view_aggregates', 'export'],
};

/** Pure permission check: deny unless a role explicitly grants it. */
export function can(actor: Pick<Actor, 'groupRole' | 'roles' | 'orgIds'>, orgId: string, perm: Permission): boolean {
  if (!actor.orgIds.includes(orgId)) return false;
  if (actor.groupRole && GROUP_ROLE_PERMS[actor.groupRole]?.includes(perm)) return true;
  const role = actor.roles[orgId];
  return !!role && (ORG_ROLE_PERMS[role]?.includes(perm) ?? false);
}

/** Create businesses (onboarding wizard): group admins only. The database enforces this too. */
export function canCreateBusiness(actor: Pick<Actor, 'groupRole'>): boolean {
  return actor.groupRole === 'group_admin';
}

/** Edit a business's profile and settings: its owners and admins, and group admins (all businesses). */
export function canEditBusiness(actor: Pick<Actor, 'groupRole' | 'roles' | 'orgIds'>, orgId: string): boolean {
  if (!actor.orgIds.includes(orgId)) return false;
  if (actor.groupRole === 'group_admin') return true;
  const role = actor.roles[orgId];
  return role === 'owner' || role === 'admin';
}

/** Archive or unarchive a business: its owners and group admins. */
export function canArchiveBusiness(actor: Pick<Actor, 'groupRole' | 'roles' | 'orgIds'>, orgId: string): boolean {
  if (!actor.orgIds.includes(orgId)) return false;
  return actor.groupRole === 'group_admin' || actor.roles[orgId] === 'owner';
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
      // Archived businesses are left out of the consolidated group view (their data is kept).
      orgIds: actor.orgIds.filter((id) => !actor.directory.find((b) => b.id === id)?.archived),
      businesses: actor.directory.filter((b) => actor.orgIds.includes(b.id) && !b.archived),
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
  return actor.directory.find((b) => actor.orgIds.includes(b.id) && !b.archived)?.slug ?? null;
}
