'use server';

import { consumeRecoveryCode, loginAttempts, users, withTenant } from '@signal/db';
import { and, eq, gt, sql } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { claimTotpStep, closeMfaChallenge, countMfaAttempt, MAX_CODE_ATTEMPTS, openTotpSecret, readMfaChallenge } from '@/lib/auth/mfa';
import { clientIp, userAgent } from '@/lib/auth/request';
import { createSession, readSession, revokeSession } from '@/lib/auth/session';
import { verifyTotp } from '@/lib/auth/totp';
import { db } from '@/lib/db';

export interface MfaState { error?: string }

// Same limits as the password step (login/actions.ts).
const MAX_FAILS_PER_ACCOUNT = 5;
const LOCK_MINUTES = 15;
const MAX_FAILS_PER_IP = 20;
const GENERIC = 'That code is not right, or it has already been used. Try the newest code from your app.';

export async function verifyMfaAction(_prev: MfaState, form: FormData): Promise<MfaState> {
  const code = String(form.get('code') ?? '').trim().slice(0, 40);
  const challenge = await readMfaChallenge();
  if (!challenge) redirect('/login?expired=1');
  const ip = await clientIp();

  if (ip) {
    const [r] = await db()
      .select({ n: sql<number>`count(*)::int` })
      .from(loginAttempts)
      .where(and(eq(loginAttempts.ip, ip), eq(loginAttempts.success, false), gt(loginAttempts.at, sql`now() - interval '15 minutes'`)));
    if ((r?.n ?? 0) >= MAX_FAILS_PER_IP) return { error: 'Too many attempts from this network. Try again in 15 minutes.' };
  }

  const [user] = await db().select().from(users).where(eq(users.id, challenge.userId)).limit(1);
  const locked = !!user?.lockedUntil && user.lockedUntil > new Date();
  if (!user || user.disabledAt || !user.mfaEnabledAt || !user.mfaSecretEnc || locked) {
    await closeMfaChallenge(challenge.id);
    redirect('/login?expired=1');
  }
  if (!code) return { error: 'Enter the 6-digit code from your authenticator app, or a recovery code.' };
  if (!(await countMfaAttempt(challenge.id))) {
    await closeMfaChallenge(challenge.id);
    redirect('/login?expired=1');
  }

  let method: 'totp' | 'recovery_code' | null = null;
  if (/^\d[\d\s]{5,7}$/.test(code)) {
    const step = verifyTotp(openTotpSecret(user.id, user.mfaSecretEnc), code, { lastStep: user.mfaLastStep });
    if (step !== null && (await claimTotpStep(user.id, step))) method = 'totp';
  } else if (await consumeRecoveryCode(db(), user.id, code)) {
    method = 'recovery_code';
  }

  const email = user.email.toLowerCase();
  await db().insert(loginAttempts).values({ emailLower: email, ip, success: !!method });
  const ctx = { userId: user.id, groupId: user.groupId, orgIds: [] as string[] };

  if (!method) {
    const fails = user.failedLogins + 1;
    await db().update(users)
      .set(fails >= MAX_FAILS_PER_ACCOUNT ? { failedLogins: 0, lockedUntil: sql`now() + make_interval(mins => ${LOCK_MINUTES})` } : { failedLogins: fails })
      .where(eq(users.id, user.id));
    await withTenant(db(), ctx, (tx) => audit(tx, {
      groupId: user.groupId, organizationId: null, actorUserId: user.id, action: 'auth.mfa_failed', metadata: { attempt: challenge.attempts + 1 }, ip,
    }));
    if (fails >= MAX_FAILS_PER_ACCOUNT || challenge.attempts + 1 >= MAX_CODE_ATTEMPTS) {
      await closeMfaChallenge(challenge.id);
      redirect('/login?expired=1');
    }
    return { error: GENERIC };
  }

  await closeMfaChallenge(challenge.id);
  const existing = await readSession();
  if (existing) await revokeSession(existing.sessionId);
  await db().update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, user.id));
  await createSession(user.id, { ip, userAgent: await userAgent() });
  await withTenant(db(), ctx, (tx) => audit(tx, {
    groupId: user.groupId, organizationId: null, actorUserId: user.id, action: 'auth.login', metadata: { mfa: method }, ip,
  }));
  redirect(method === 'recovery_code' ? '/account/security?used=recovery' : '/');
}

export async function cancelMfaAction(): Promise<void> {
  const c = await readMfaChallenge();
  if (c) await closeMfaChallenge(c.id);
  redirect('/login');
}
