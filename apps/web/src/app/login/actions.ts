'use server';

import { loginAttempts, users, withTenant } from '@signal/db';
import { and, eq, gt, sql } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { audit } from '@/lib/audit';
import { getActor } from '@/lib/auth/actor';
import { startMfaChallenge } from '@/lib/auth/mfa';
import { verifyPassword } from '@/lib/auth/password';
import { clientIp, userAgent } from '@/lib/auth/request';
import { createSession, readSession, revokeSession } from '@/lib/auth/session';
import { db } from '@/lib/db';

const Input = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(256),
});

export interface LoginState {
  error?: string;
}

const GENERIC = 'Email or password is incorrect, or the account is temporarily locked.';
const MAX_FAILS_PER_ACCOUNT = 5;
const LOCK_MINUTES = 15;
const MAX_FAILS_PER_IP = 20;

export async function login(_prev: LoginState, form: FormData): Promise<LoginState> {
  const parsed = Input.safeParse({ email: form.get('email'), password: form.get('password') });
  if (!parsed.success) return { error: 'Enter your email and password.' };
  const { email, password } = parsed.data;
  const ip = await clientIp();

  if (ip) {
    const [r] = await db()
      .select({ n: sql<number>`count(*)::int` })
      .from(loginAttempts)
      .where(and(eq(loginAttempts.ip, ip), eq(loginAttempts.success, false),
        gt(loginAttempts.at, sql`now() - interval '15 minutes'`)));
    if ((r?.n ?? 0) >= MAX_FAILS_PER_IP) return { error: 'Too many attempts from this network. Try again in 15 minutes.' };
  }

  const [user] = await db().select().from(users).where(sql`lower(${users.email}) = ${email}`).limit(1);
  const locked = !!user?.lockedUntil && user.lockedUntil > new Date();
  const disabled = !!user?.disabledAt;
  // Always run a full argon2 verification so timing does not reveal whether the account exists.
  const ok = (await verifyPassword(user?.passwordHash ?? null, password)) && !locked && !disabled;

  await db().insert(loginAttempts).values({ emailLower: email, ip, success: ok });

  if (!ok || !user) {
    if (user && !locked) {
      const fails = user.failedLogins + 1;
      await db()
        .update(users)
        .set(fails >= MAX_FAILS_PER_ACCOUNT
          ? { failedLogins: 0, lockedUntil: sql`now() + make_interval(mins => ${LOCK_MINUTES})` }
          : { failedLogins: fails })
        .where(eq(users.id, user.id));
    }
    if (user) {
      await withTenant(db(), { userId: user.id, groupId: user.groupId, orgIds: [] }, (tx) =>
        audit(tx, { groupId: user.groupId, organizationId: null, actorUserId: user.id, action: 'auth.login_failed',
          metadata: { locked, disabled }, ip }));
    }
    return { error: GENERIC };
  }

  // Two-factor login: the password was right, but the session is only created after the code.
  // failed_logins is not reset yet, so wrong codes keep counting towards the account lock.
  if (user.mfaEnabledAt && user.mfaSecretEnc) {
    await startMfaChallenge(user.id, ip);
    redirect('/login/2fa');
  }

  // Prevent session fixation: drop any session the browser already carried.
  const existing = await readSession();
  if (existing) await revokeSession(existing.sessionId);

  await db().update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, user.id));
  await createSession(user.id, { ip, userAgent: await userAgent() });
  await withTenant(db(), { userId: user.id, groupId: user.groupId, orgIds: [] }, (tx) =>
    audit(tx, { groupId: user.groupId, organizationId: null, actorUserId: user.id, action: 'auth.login', ip }));

  // The root page picks the landing business from the new session.
  redirect('/');
}

export async function logout(): Promise<void> {
  const s = await readSession();
  if (s) {
    const actor = await getActor();
    await revokeSession(s.sessionId);
    if (actor) {
      await withTenant(db(), { userId: actor.userId, groupId: actor.groupId, orgIds: [] }, (tx) =>
        audit(tx, { groupId: actor.groupId, organizationId: null, actorUserId: actor.userId, action: 'auth.logout' }));
    }
  }
  redirect('/login');
}
