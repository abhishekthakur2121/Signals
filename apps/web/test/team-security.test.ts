import { describe, expect, it } from 'vitest';
import { deactivateProblem, inviteProblem, isOwnerLike, reactivateProblem, roleChangeProblem, type MemberChange } from '../src/lib/auth/team-rules';
import { formatManualKey, newTotpSecret, totpCode, totpUri, verifyTotp } from '../src/lib/auth/totp';

describe('TOTP', () => {
  const secret = newTotpSecret();
  const t0 = Date.UTC(2026, 11, 15, 10, 0, 0); // a step boundary
  const step0 = t0 / 1000 / 30;

  it('creates 160-bit base32 secrets and an otpauth URI for the QR code', () => {
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(newTotpSecret()).not.toBe(secret);
    const uri = totpUri(secret, 'sam@signal.test');
    expect(uri).toMatch(/^otpauth:\/\/totp\/Signal:sam%40signal\.test\?/);
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('period=30');
    expect(formatManualKey('ABCDEFGHIJKL')).toBe('ABCD EFGH IJKL');
  });

  it('accepts the current code and one step either side, nothing further', () => {
    expect(verifyTotp(secret, totpCode(secret, t0), { nowMs: t0 })).toBe(step0);
    expect(verifyTotp(secret, totpCode(secret, t0 - 30_000), { nowMs: t0 })).toBe(step0 - 1);
    expect(verifyTotp(secret, totpCode(secret, t0 + 30_000), { nowMs: t0 })).toBe(step0 + 1);
    expect(verifyTotp(secret, totpCode(secret, t0 - 60_000), { nowMs: t0 })).toBeNull();
    expect(verifyTotp(secret, totpCode(secret, t0 + 60_000), { nowMs: t0 })).toBeNull();
  });

  it('never accepts a code for a step already used (replay)', () => {
    const code = totpCode(secret, t0);
    expect(verifyTotp(secret, code, { nowMs: t0, lastStep: step0 - 1 })).toBe(step0);
    expect(verifyTotp(secret, code, { nowMs: t0, lastStep: step0 })).toBeNull();
    // an older (still in-window) code after a newer one was used
    expect(verifyTotp(secret, totpCode(secret, t0 - 30_000), { nowMs: t0, lastStep: step0 })).toBeNull();
  });

  it('rejects malformed codes and codes for another secret', () => {
    expect(verifyTotp(secret, 'abcdef', { nowMs: t0 })).toBeNull();
    expect(verifyTotp(secret, '12345', { nowMs: t0 })).toBeNull();
    expect(verifyTotp(secret, totpCode(newTotpSecret(), t0), { nowMs: t0 })).toBeNull();
    const spaced = totpCode(secret, t0).replace(/^(\d{3})/, '$1 ');
    expect(verifyTotp(secret, spaced, { nowMs: t0 })).toBe(step0);
  });
});

describe('team rules', () => {
  const base: MemberChange = { actorOwnerLike: false, actorUserId: 'me', targetUserId: 'them', from: 'analyst', targetActive: true, activeOwners: 2 };

  it('only owners and group admins can grant, remove or invite the owner role', () => {
    expect(isOwnerLike({ groupRole: 'group_admin', roles: {} }, 'o')).toBe(true);
    expect(isOwnerLike({ groupRole: null, roles: { o: 'owner' } }, 'o')).toBe(true);
    expect(isOwnerLike({ groupRole: null, roles: { o: 'admin' } }, 'o')).toBe(false);
    expect(roleChangeProblem(base, 'owner')).toBe('owner_only');
    expect(roleChangeProblem({ ...base, from: 'owner' }, 'admin')).toBe('owner_only');
    expect(roleChangeProblem({ ...base, actorOwnerLike: true }, 'owner')).toBeNull();
    expect(roleChangeProblem(base, 'viewer')).toBeNull();
    expect(inviteProblem(false, 'owner')).toBe('owner_only');
    expect(inviteProblem(false, 'admin')).toBeNull();
    expect(reactivateProblem({ actorOwnerLike: false, from: 'owner' })).toBe('owner_only');
  });

  it('never removes or demotes the last active owner', () => {
    const lastOwner = { ...base, actorOwnerLike: true, from: 'owner' as const, activeOwners: 1 };
    expect(roleChangeProblem(lastOwner, 'admin')).toBe('last_owner');
    expect(deactivateProblem(lastOwner)).toBe('last_owner');
    expect(roleChangeProblem({ ...lastOwner, activeOwners: 2 }, 'admin')).toBeNull();
    expect(deactivateProblem({ ...lastOwner, activeOwners: 2 })).toBeNull();
    // the last owner demoting themselves is also refused
    expect(roleChangeProblem({ ...lastOwner, targetUserId: 'me' }, 'member')).toBe('last_owner');
  });

  it('nobody can deactivate themselves', () => {
    expect(deactivateProblem({ ...base, targetUserId: 'me' })).toBe('self');
    expect(deactivateProblem(base)).toBeNull();
  });
});
