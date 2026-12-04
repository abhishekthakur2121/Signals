import 'server-only';
import { hash, verify } from '@node-rs/argon2';

// OWASP argon2id baseline: 19 MiB, 2 iterations, 1 lane. Keep in sync with packages/db/src/cli/argon.ts.
const OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (pw: string) => hash(pw, OPTS);

// Verified against when the user does not exist, so response time does not reveal valid emails.
let dummy: Promise<string> | null = null;

export async function verifyPassword(stored: string | null, pw: string): Promise<boolean> {
  if (!stored) {
    dummy ??= hash('dummy-password-for-timing', OPTS);
    await verify(await dummy, pw).catch(() => false);
    return false;
  }
  try {
    return await verify(stored, pw);
  } catch {
    return false;
  }
}

/** Minimum policy (NCSC: length over complexity). Breached-password check is a later addition. */
export function passwordProblems(pw: string): string | null {
  if (pw.length < 12) return 'Use at least 12 characters.';
  if (pw.length > 256) return 'Use at most 256 characters.';
  return null;
}
