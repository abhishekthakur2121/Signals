'use server';

import { consumeRecoveryCode, loginAttempts, replaceRecoveryCodes, sessions, users, withTenant } from '@signal/db';
import { and, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import type { OnceState } from '@/components/once-form';
import { audit } from '@/lib/audit';
import { getActorForMfaSetup, type Actor } from '@/lib/auth/actor';
import { claimTotpStep, openTotpSecret, sealTotpSecret } from '@/lib/auth/mfa';
import { clientIp } from '@/lib/auth/request';
import { newTotpSecret, verifyTotp } from '@/lib/auth/totp';
import { db } from '@/lib/db';

const MAX_FAILS = 5;

async function me(): Promise<Actor> {
  const a = await getActorForMfaSetup();
  if (!a) redirect('/login');
  return a;
}

async function log(a: Actor, action: string, metadata: Record<string, unknown> = {}) {
  const ip = await clientIp();
  await withTenant(db(), { userId: a.userId, groupId: a.groupId, orgIds: [] }, (tx) =>
    audit(tx, { groupId: a.groupId, organizationId: null, actorUserId: a.userId, action, entityType: 'user', entityId: a.userId, metadata, ip }));
}

/** Wrong codes on these pages count towards the same limit as sign-in (login_attempts). */
async function tooManyFailures(email: string): Promise<boolean> {
  const [r] = await db().select({ n: sql<number>`count(*)::int` }).from(loginAttempts)
    .where(and(eq(loginAttempts.emailLower, email.toLowerCase()), eq(loginAttempts.success, false), gt(loginAttempts.at, sql`now() - interval '15 minutes'`)));
  return (r?.n ?? 0) >= MAX_FAILS;
}
async function recordFailure(email: string) {
  await db().insert(loginAttempts).values({ emailLower: email.toLowerCase(), ip: await clientIp(), success: false });
}

/** Checks a code from the user's app (or, where allowed, a recovery code) against their active secret. */
async function checkCurrentCode(a: Actor, code: string, allowRecovery: boolean): Promise<string | null> {
  if (await tooManyFailures(a.email)) return 'Too many wrong codes. Wait 15 minutes and try again.';
  const [u] = await db().select().from(users).where(eq(users.id, a.userId)).limit(1);
  if (!u?.mfaEnabledAt || !u.mfaSecretEnc) return 'Two-factor login is not on.';
  const step = verifyTotp(openTotpSecret(u.id, u.mfaSecretEnc), code, { lastStep: u.mfaLastStep });
  if (step !== null && (await claimTotpStep(u.id, step))) return null;
  if (allowRecovery && (await consumeRecoveryCode(db(), u.id, code))) return null;
  await recordFailure(a.email);
  return 'That code is not right, or it has already been used.';
}

export async function startEnrollmentAction(): Promise<void> {
  const a = await me();
  if (a.mfaEnabled) redirect('/account/security');
  await db().update(users).set({ mfaSecretEnc: sealTotpSecret(a.userId, newTotpSecret()), mfaLastStep: null })
    .where(and(eq(users.id, a.userId), isNull(users.mfaEnabledAt)));
  redirect('/account/security?step=scan');
}

export async function cancelEnrollmentAction(): Promise<void> {
  const a = await me();
  await db().update(users).set({ mfaSecretEnc: null }).where(and(eq(users.id, a.userId), isNull(users.mfaEnabledAt)));
  redirect('/account/security');
}

export async function confirmEnrollmentAction(_prev: OnceState, form: FormData): Promise<OnceState> {
  const a = await me();
  if (await tooManyFailures(a.email)) return { error: 'Too many wrong codes. Wait 15 minutes and try again.' };
  const [u] = await db().select().from(users).where(eq(users.id, a.userId)).limit(1);
  if (!u?.mfaSecretEnc || u.mfaEnabledAt) return { error: 'Start the setup again.' };
  const step = verifyTotp(openTotpSecret(u.id, u.mfaSecretEnc), String(form.get('code') ?? ''));
  if (step === null) {
    await recordFailure(a.email);
    return { error: 'That code did not match. Check the time on your phone is set automatically, then enter the newest code.' };
  }
  const codes = await withTenant(db(), { userId: a.userId, groupId: a.groupId, orgIds: [] }, async (tx) => {
    const done = await tx.update(users).set({ mfaEnabledAt: new Date(), mfaLastStep: step })
      .where(and(eq(users.id, a.userId), isNull(users.mfaEnabledAt))).returning({ id: users.id });
    if (done.length === 0) return null;
    const c = await replaceRecoveryCodes(tx, a.userId);
    // Sessions signed in before two-factor was on are ended, except this one.
    await tx.update(sessions).set({ revokedAt: new Date() })
      .where(and(eq(sessions.userId, a.userId), isNull(sessions.revokedAt), ne(sessions.id, a.sessionId)));
    return c;
  });
  if (!codes) return { error: 'Two-factor login is already on.' };
  await log(a, 'auth.mfa_enabled');
  return {
    lines: codes, title: 'Two-factor login is on. Save your recovery codes',
    note: 'Each code works once if you lose your phone. Store them somewhere safe, such as a password manager. They are shown only now.',
  };
}

export async function regenerateCodesAction(_prev: OnceState, form: FormData): Promise<OnceState> {
  const a = await me();
  const problem = await checkCurrentCode(a, String(form.get('code') ?? ''), false);
  if (problem) return { error: problem };
  const codes = await replaceRecoveryCodes(db(), a.userId);
  await log(a, 'auth.mfa_recovery_codes_regenerated');
  return { lines: codes, title: 'New recovery codes', note: 'Your old codes no longer work. These are shown only now.' };
}

export async function disableMfaAction(_prev: OnceState, form: FormData): Promise<OnceState> {
  const a = await me();
  if (a.mfaRequired) return { error: 'A business you belong to requires two-factor login, so it cannot be turned off.' };
  const problem = await checkCurrentCode(a, String(form.get('code') ?? ''), true);
  if (problem) return { error: problem };
  await db().update(users).set({ mfaEnabledAt: null, mfaSecretEnc: null, mfaLastStep: null }).where(eq(users.id, a.userId));
  await db().execute(sql`DELETE FROM mfa_recovery_codes WHERE user_id = ${a.userId}`);
  await log(a, 'auth.mfa_disabled');
  redirect('/account/security?done=off');
}
