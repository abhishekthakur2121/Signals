import { Secret, TOTP } from 'otpauth';

/**
 * TOTP (RFC 6238) for two-factor login: 6 digits, 30-second steps, SHA-1 (what every authenticator
 * app supports). A code is accepted for the current step and one step either side (clock drift),
 * and never for a step at or before the last one used (so a code cannot be replayed).
 */
export const TOTP_PERIOD = 30;
export const TOTP_WINDOW = 1;

const totp = (secret: string, account = 'user') =>
  new TOTP({ issuer: 'Signal', label: account, algorithm: 'SHA1', digits: 6, period: TOTP_PERIOD, secret: Secret.fromBase32(secret) });

/** New random 160-bit secret, base32. */
export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

/** otpauth:// URI for the QR code. */
export function totpUri(secret: string, account: string): string {
  return totp(secret, account).toString();
}

export function totpCode(secret: string, atMs: number): string {
  return totp(secret).generate({ timestamp: atMs });
}

/** Groups a base32 secret in fours for manual entry. */
export function formatManualKey(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

/**
 * Returns the time step the code belongs to, or null if it is wrong, outside the window, or was
 * already used (step <= lastStep).
 */
export function verifyTotp(secret: string, code: string, opts: { nowMs?: number; lastStep?: number | null } = {}): number | null {
  const token = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(token)) return null;
  const now = opts.nowMs ?? Date.now();
  const delta = totp(secret).validate({ token, timestamp: now, window: TOTP_WINDOW });
  if (delta === null) return null;
  const step = Math.floor(now / 1000 / TOTP_PERIOD) + delta;
  if (opts.lastStep != null && step <= opts.lastStep) return null;
  return step;
}
