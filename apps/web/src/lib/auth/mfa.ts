import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { decryptSecret, encryptSecret, mfaChallenges, rowsOf } from '@signal/db';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { cookies } from 'next/headers';
import { db } from '../db';

/**
 * Second login step. After a correct password for a user with two-factor login, no session is
 * created; instead the browser gets a short-lived challenge cookie (raw token only in the cookie,
 * SHA-256 in mfa_challenges). The challenge allows MAX_CODE_ATTEMPTS codes within 5 minutes.
 */
export const MFA_COOKIE = process.env.NODE_ENV === 'production' ? '__Host-mfa' : 'mfa';
export const MAX_CODE_ATTEMPTS = 5;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const sha256 = (s: string) => createHash('sha256').update(s).digest();

export async function startMfaChallenge(userId: string, ip: string | null): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  await db().insert(mfaChallenges).values({ tokenHash: sha256(token), userId, expiresAt, ip });
  (await cookies()).set(MFA_COOKIE, token, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/', expires: expiresAt,
  });
}

export interface Challenge { id: string; userId: string; attempts: number }

/** The open challenge for this browser, if any. */
export async function readMfaChallenge(): Promise<Challenge | null> {
  const token = (await cookies()).get(MFA_COOKIE)?.value;
  if (!token || token.length > 100) return null;
  const [c] = await db()
    .select({ id: mfaChallenges.id, userId: mfaChallenges.userId, attempts: mfaChallenges.attempts })
    .from(mfaChallenges)
    .where(and(eq(mfaChallenges.tokenHash, sha256(token)), isNull(mfaChallenges.usedAt), gt(mfaChallenges.expiresAt, new Date())))
    .limit(1);
  return c && c.attempts < MAX_CODE_ATTEMPTS ? c : null;
}

/** Counts one attempt atomically. False when the challenge is used up (too many attempts). */
export async function countMfaAttempt(id: string): Promise<boolean> {
  const r = rowsOf(await db().execute(sql`
    UPDATE mfa_challenges SET attempts = attempts + 1
    WHERE id = ${id} AND used_at IS NULL AND attempts < ${MAX_CODE_ATTEMPTS} AND expires_at > now()
    RETURNING id`));
  return r.length === 1;
}

export async function closeMfaChallenge(id: string): Promise<void> {
  await db().update(mfaChallenges).set({ usedAt: new Date() }).where(eq(mfaChallenges.id, id));
  (await cookies()).delete(MFA_COOKIE);
}

export const sealTotpSecret = (userId: string, secret: string) => encryptSecret(secret, 'totp', userId);
export const openTotpSecret = (userId: string, box: string) => decryptSecret(box, 'totp', userId);

/**
 * Marks a TOTP step as used. Atomic, so the same code can never sign in twice, even from two
 * requests at the same moment.
 */
export async function claimTotpStep(userId: string, step: number): Promise<boolean> {
  const r = rowsOf(await db().execute(sql`
    UPDATE users SET mfa_last_step = ${step}
    WHERE id = ${userId} AND (mfa_last_step IS NULL OR mfa_last_step < ${step})
    RETURNING id`));
  return r.length === 1;
}
