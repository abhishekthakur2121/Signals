import { describe, expect, it } from 'vitest';
import { canArchiveBusiness, canCreateBusiness, canEditBusiness, defaultBiz, resolveScope } from '../src/lib/auth/permissions';
import { businessHealth, ONBOARDING_STEPS, worstDns, type HealthInput } from '../src/lib/business-health';

const A = '11111111-1111-4111-8111-111111111111';
const G = '22222222-2222-4222-8222-222222222222';
const X = '44444444-4444-4444-8444-444444444444';
const directory = [
  { id: X, slug: 'archived-co', name: 'Archived Co', color: '#000000', archived: true },
  { id: A, slug: 'aivaco', name: 'AiVACO', color: '#000000' },
  { id: G, slug: 'gempro', name: 'Gempro', color: '#000000' },
];
const groupAdmin = { groupRole: 'group_admin' as const, roles: {}, orgIds: [A, G, X], directory };
const groupAnalyst = { groupRole: 'group_analyst' as const, roles: {}, orgIds: [A, G, X], directory };
const owner = { groupRole: null, roles: { [A]: 'owner' as const, [G]: 'member' as const }, orgIds: [A, G], directory };
const admin = { groupRole: null, roles: { [A]: 'admin' as const }, orgIds: [A], directory };
const archivedMember = { groupRole: null, roles: { [X]: 'owner' as const, [G]: 'viewer' as const }, orgIds: [X, G], directory };

describe('business permissions', () => {
  it('only group admins create businesses', () => {
    expect(canCreateBusiness(groupAdmin)).toBe(true);
    expect(canCreateBusiness(groupAnalyst)).toBe(false);
    expect(canCreateBusiness(owner)).toBe(false);
  });
  it('owners and admins edit their own business; group admins edit all', () => {
    expect(canEditBusiness(owner, A)).toBe(true);
    expect(canEditBusiness(admin, A)).toBe(true);
    expect(canEditBusiness(owner, G)).toBe(false); // member there
    expect(canEditBusiness(admin, G)).toBe(false); // no access at all
    expect(canEditBusiness(groupAnalyst, A)).toBe(false);
    expect(canEditBusiness(groupAdmin, G)).toBe(true);
  });
  it('a role recorded for a business outside the accessible list grants nothing', () => {
    expect(canEditBusiness({ ...admin, roles: { ...admin.roles, [G]: 'owner' } }, G)).toBe(false);
  });
  it('archiving needs an owner or a group admin', () => {
    expect(canArchiveBusiness(owner, A)).toBe(true);
    expect(canArchiveBusiness(admin, A)).toBe(false);
    expect(canArchiveBusiness(groupAdmin, G)).toBe(true);
    expect(canArchiveBusiness(groupAnalyst, G)).toBe(false);
  });
});

describe('archived businesses in scope', () => {
  it('drop out of the group view', () => {
    const s = resolveScope(groupAdmin, 'all');
    expect(s.kind).toBe('group');
    if (s.kind !== 'group') return;
    expect(s.orgIds).toEqual([A, G]);
    expect(s.businesses.map((b) => b.slug)).toEqual(['aivaco', 'gempro']);
  });
  it('can still be opened directly (to view or unarchive)', () => {
    expect(resolveScope(groupAdmin, 'archived-co')).toMatchObject({ kind: 'org', orgIds: [X] });
  });
  it('are never the default landing business', () => {
    expect(defaultBiz(archivedMember)).toBe('gempro');
    expect(defaultBiz({ ...archivedMember, orgIds: [X] })).toBeNull();
  });
});

describe('business health', () => {
  const base: HealthInput = {
    archived: false, onboardingDone: 6, onboardingTotal: 6, onboardingCompleted: true, dns: 'pass', mailboxesActive: 2,
    autoPaused: 0, alertsCritical: 0, alertsWarning: 0, delivered: 1000, complaints: 0, hardBounces: 0,
  };
  it('worstDns rolls up every check', () => {
    expect(worstDns([])).toBe('none');
    expect(worstDns(['pass', 'pass'])).toBe('pass');
    expect(worstDns(['pass', 'unknown'])).toBe('unknown');
    expect(worstDns(['unknown', 'warn', 'pass'])).toBe('warn');
    expect(worstDns(['warn', 'fail', 'pass'])).toBe('fail');
    expect(worstDns(['pass', 'weird'])).toBe('unknown');
  });
  it('is healthy when everything is fine', () => {
    expect(businessHealth(base).health).toBe('healthy');
  });
  it('archived wins over everything', () => {
    expect(businessHealth({ ...base, archived: true, alertsCritical: 3 }).health).toBe('archived');
  });
  it('critical problems come first, even during onboarding', () => {
    expect(businessHealth({ ...base, onboardingCompleted: false, onboardingDone: 1, dns: 'fail' }).health).toBe('critical');
    expect(businessHealth({ ...base, autoPaused: 1 }).health).toBe('critical');
    expect(businessHealth({ ...base, complaints: 4 }).reasons).toContain('Complaint rate above 0.3%');
    expect(businessHealth({ ...base, hardBounces: 60 }).health).toBe('critical');
  });
  it('small volumes do not trip the rate limits', () => {
    expect(businessHealth({ ...base, delivered: 10, complaints: 1 }).health).toBe('healthy');
  });
  it('unfinished onboarding shows as setting up', () => {
    const v = businessHealth({ ...base, onboardingCompleted: false, onboardingDone: 2 });
    expect(v).toEqual({ health: 'setup', reasons: ['Onboarding 2/6 done'] });
  });
  it('warnings need attention', () => {
    expect(businessHealth({ ...base, dns: 'none' }).reasons).toContain('No sending domain');
    expect(businessHealth({ ...base, mailboxesActive: 0 }).health).toBe('attention');
    expect(businessHealth({ ...base, alertsWarning: 1 }).health).toBe('attention');
  });
  it('the checklist has six steps, each linking somewhere', () => {
    expect(ONBOARDING_STEPS.map((s) => s.key)).toEqual(['domain', 'mailbox', 'contacts', 'owners', 'workflows', 'test_send']);
    for (const s of ONBOARDING_STEPS) expect(s.path).toMatch(/^[a-z]/);
  });
});
