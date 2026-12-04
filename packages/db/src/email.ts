import { createHash } from 'node:crypto';

/** Lower-cases and trims. Does not strip dots/plus tags: those can be distinct mailboxes. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** sha256 of the normalized address, used for suppressions so erased contacts stay suppressed. */
export function emailHash(email: string): Buffer {
  return createHash('sha256').update(normalizeEmail(email)).digest();
}
