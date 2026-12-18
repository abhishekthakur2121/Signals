import type { OrgRole } from '@signal/db/schema';
import type { Actor } from './actor';

/**
 * Rules for managing who can use a business. Pure functions so they can be tested; the server
 * actions call them inside a transaction that has locked the business's memberships.
 */
export const ORG_ROLES: readonly OrgRole[] = ['owner', 'admin', 'analyst', 'member', 'viewer'];

export const ROLE_INFO: Record<OrgRole, string> = {
  owner: 'Everything, including managing owners',
  admin: 'Everything except changing owners',
  analyst: 'Reports, people-level data, leads and exports',
  member: 'Contacts, templates, draft campaigns and leads',
  viewer: 'Aggregate reports only',
};

export const isOrgRole = (v: string): v is OrgRole => (ORG_ROLES as readonly string[]).includes(v);

/** Owners of the business and group admins may grant, remove or act on the owner role. */
export function isOwnerLike(actor: Pick<Actor, 'groupRole' | 'roles'>, orgId: string): boolean {
  return actor.groupRole === 'group_admin' || actor.roles[orgId] === 'owner';
}

export interface MemberChange {
  actorOwnerLike: boolean;
  actorUserId: string;
  targetUserId: string;
  /** Target's current role and whether their access is active. */
  from: OrgRole;
  targetActive: boolean;
  /** Active owners of the business right now. */
  activeOwners: number;
}

export type TeamProblem = 'owner_only' | 'last_owner' | 'self';

export const TEAM_PROBLEMS: Record<TeamProblem, string> = {
  owner_only: 'Only an owner of this business or a group admin can grant, remove or deactivate the owner role.',
  last_owner: 'That is the last active owner of this business. Make someone else an owner first.',
  self: 'You cannot deactivate your own access.',
};

export function roleChangeProblem(c: MemberChange, to: OrgRole): TeamProblem | null {
  if (c.from === to) return null;
  if ((c.from === 'owner' || to === 'owner') && !c.actorOwnerLike) return 'owner_only';
  if (c.from === 'owner' && c.targetActive && c.activeOwners <= 1) return 'last_owner';
  return null;
}

export function deactivateProblem(c: MemberChange): TeamProblem | null {
  if (c.actorUserId === c.targetUserId) return 'self';
  if (!c.targetActive) return null;
  if (c.from === 'owner' && !c.actorOwnerLike) return 'owner_only';
  if (c.from === 'owner' && c.activeOwners <= 1) return 'last_owner';
  return null;
}

/** Reactivating an owner also needs owner rights (it grants the owner role back). */
export function reactivateProblem(c: Pick<MemberChange, 'actorOwnerLike' | 'from'>): TeamProblem | null {
  return c.from === 'owner' && !c.actorOwnerLike ? 'owner_only' : null;
}

export function inviteProblem(actorOwnerLike: boolean, role: OrgRole): TeamProblem | null {
  return role === 'owner' && !actorOwnerLike ? 'owner_only' : null;
}
