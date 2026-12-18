import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Secrets that must be read back (TOTP seeds, webhook signing secrets) are encrypted at rest with
 * AES-256-GCM. The key is derived with HKDF-SHA256 from MFA_ENCRYPTION_KEY, with a separate key per
 * purpose, and the ciphertext is bound to its row (AAD = row id) so it cannot be moved to another row.
 *
 * Format: v1.<iv>.<ciphertext>.<tag> (base64url).
 *
 * In development only, when MFA_ENCRYPTION_KEY is unset, the key is derived from SESSION_SECRET
 * and a warning is printed. In production MFA_ENCRYPTION_KEY is required.
 */
export type SecretPurpose = 'totp' | 'webhook';

export class SecretBoxError extends Error {
  override name = 'SecretBoxError';
}

let warned = false;

/** Root key material from the environment (32+ bytes). Throws with a clear message if missing. */
export function rootKeyFromEnv(env: Record<string, string | undefined> = process.env): Buffer {
  const k = env.MFA_ENCRYPTION_KEY?.trim();
  if (k) {
    const raw = /^[A-Za-z0-9+/_-]+=*$/.test(k) ? Buffer.from(k, 'base64') : Buffer.from(k, 'utf8');
    if (raw.length < 32) throw new SecretBoxError('MFA_ENCRYPTION_KEY must be at least 32 random bytes, base64');
    return raw;
  }
  if (env.NODE_ENV === 'production') {
    throw new SecretBoxError('MFA_ENCRYPTION_KEY is required in production (32 random bytes, base64)');
  }
  const s = env.SESSION_SECRET?.trim();
  if (!s) {
    throw new SecretBoxError('Set MFA_ENCRYPTION_KEY (32 random bytes, base64). In development SESSION_SECRET can be used instead.');
  }
  if (!warned) {
    warned = true;
    console.warn('[security] MFA_ENCRYPTION_KEY is not set: deriving the encryption key from SESSION_SECRET (development only). Set MFA_ENCRYPTION_KEY before going live.');
  }
  return createHash('sha256').update(`signal-dev-mfa-key:${s}`).digest();
}

function purposeKey(root: Buffer, purpose: SecretPurpose): Buffer {
  return Buffer.from(hkdfSync('sha256', root, Buffer.from('signal-secretbox'), Buffer.from(`signal:${purpose}:v1`), 32));
}

export function encryptSecret(plain: string, purpose: SecretPurpose, aad: string, root: Buffer = rootKeyFromEnv()): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', purposeKey(root, purpose), iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), ct.toString('base64url'), c.getAuthTag().toString('base64url')].join('.');
}

export function decryptSecret(box: string, purpose: SecretPurpose, aad: string, root: Buffer = rootKeyFromEnv()): string {
  const [v, iv, ct, tag] = box.split('.');
  if (v !== 'v1' || !iv || ct === undefined || !tag) throw new SecretBoxError('Unrecognised secret format');
  try {
    const d = createDecipheriv('aes-256-gcm', purposeKey(root, purpose), Buffer.from(iv, 'base64url'));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  } catch {
    throw new SecretBoxError('Secret could not be decrypted (wrong key or tampered data)');
  }
}
