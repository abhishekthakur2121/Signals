import { createHash, randomInt } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rowsOf, type Db, type Tx } from './tenant';

/**
 * Two-factor recovery codes: ten one-time codes per user, shown once. Each is 16 characters from
 * a 32-letter alphabet (80 random bits), so an unsalted SHA-256 is enough to store them safely.
 * Format shown to the user: XXXX-XXXX-XXXX-XXXX. Input is case- and dash-insensitive.
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
export const RECOVERY_CODE_COUNT = 10;

export function generateRecoveryCodes(n = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: n }, () => {
    let s = '';
    for (let i = 0; i < 16; i++) s += ALPHABET[randomInt(ALPHABET.length)];
    return s.match(/.{4}/g)!.join('-');
  });
}

export function normalizeRecoveryCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z2-9]{16}$/.test(s) ? s : null;
}

export function hashRecoveryCode(code: string): Buffer {
  const n = normalizeRecoveryCode(code);
  if (!n) throw new Error('Invalid recovery code format');
  return createHash('sha256').update(`signal-recovery:${n}`).digest();
}

type Exec = Pick<Db, 'execute'> | Pick<Tx, 'execute'>;

/** Replaces the user's recovery codes with a fresh set (returns the plain codes, to show once). */
export async function replaceRecoveryCodes(tx: Exec, userId: string): Promise<string[]> {
  const codes = generateRecoveryCodes();
  await tx.execute(sql`DELETE FROM mfa_recovery_codes WHERE user_id = ${userId}`);
  for (const c of codes) {
    await tx.execute(sql`INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (${userId}, decode(${hashRecoveryCode(c).toString('hex')}, 'hex'))`);
  }
  return codes;
}

/**
 * Uses up one recovery code. Atomic: the UPDATE only matches an unused code, so the same code can
 * never succeed twice, even for two requests at the same moment.
 */
export async function consumeRecoveryCode(tx: Exec, userId: string, input: string): Promise<boolean> {
  if (!normalizeRecoveryCode(input)) return false;
  const r = rowsOf<{ id: number }>(await tx.execute(sql`
    UPDATE mfa_recovery_codes SET used_at = now()
    WHERE user_id = ${userId} AND code_hash = decode(${hashRecoveryCode(input).toString('hex')}, 'hex') AND used_at IS NULL
    RETURNING id`));
  return r.length === 1;
}

export async function remainingRecoveryCodes(tx: Exec, userId: string): Promise<number> {
  const [r] = rowsOf<{ n: number }>(await tx.execute(sql`
    SELECT count(*)::int AS n FROM mfa_recovery_codes WHERE user_id = ${userId} AND used_at IS NULL`));
  return r?.n ?? 0;
}
