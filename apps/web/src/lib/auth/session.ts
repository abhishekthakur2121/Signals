import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { sessions } from '@signal/db';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { cookies } from 'next/headers';
import { db } from '../db';

export const SESSION_COOKIE = process.env.NODE_ENV === 'production' ? '__Host-sid' : 'sid';
/** Absolute lifetime. */
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** Idle timeout: a session unused for this long is rejected. */
export const IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** Creates a session row and sets the cookie. The raw token exists only in the cookie. */
export async function createSession(userId: string, meta: { ip: string | null; userAgent: string | null }) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db().insert(sessions).values({
    tokenHash: sha256(token),
    userId,
    expiresAt,
    ip: meta.ip,
    userAgent: meta.userAgent?.slice(0, 400) ?? null,
  });
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

export interface SessionRow {
  sessionId: string;
  userId: string;
}

/** Validates the cookie token: exists, not revoked, not expired, not idle. Touches last_seen_at. */
export async function readSession(): Promise<SessionRow | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token || token.length > 100) return null;
  const now = new Date();
  const [row] = await db()
    .select({ id: sessions.id, userId: sessions.userId, lastSeenAt: sessions.lastSeenAt })
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
    .limit(1);
  if (!row) return null;
  if (now.getTime() - row.lastSeenAt.getTime() > IDLE_TIMEOUT_MS) {
    await db().update(sessions).set({ revokedAt: now }).where(eq(sessions.id, row.id));
    return null;
  }
  // Throttle writes: only bump last_seen once a minute.
  if (now.getTime() - row.lastSeenAt.getTime() > 60_000) {
    await db().update(sessions).set({ lastSeenAt: sql`now()` }).where(eq(sessions.id, row.id));
  }
  return { sessionId: row.id, userId: row.userId };
}

export async function revokeSession(sessionId: string) {
  await db().update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sessionId));
  (await cookies()).delete(SESSION_COOKIE);
}

export async function revokeAllSessionsForUser(userId: string) {
  await db()
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
}
