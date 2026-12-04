import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Claims carried in a tracking URL. The destination URL is NOT in the token: the tracking
 * service looks the link up by id, so a tampered or forged token can never become an open redirect.
 */
export interface TrackingClaims {
  /** organization id */
  o: string;
  /** message id */
  m: string;
  /** link id (clicks only) */
  l?: string;
  /** event id (browser-check reports only) */
  e?: string;
  /** kind: c = click, o = open, u = unsubscribe, v = browser-check report for one click event */
  k: 'c' | 'o' | 'u' | 'v';
}

const b64url = (b: Buffer) => b.toString('base64url');

function mac(secret: Buffer, payload: string): Buffer {
  return createHmac('sha256', secret).update(payload).digest();
}

function key(secret: string): Buffer {
  const k = Buffer.from(secret, 'base64');
  if (k.length < 32) throw new Error('TRACKING_SECRET must be at least 32 bytes (base64)');
  return k;
}

export function signToken(claims: TrackingClaims, secret: string): string {
  const payload = b64url(Buffer.from(JSON.stringify(claims)));
  return `${payload}.${b64url(mac(key(secret), payload))}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns the claims if the signature is valid and the shape is correct, otherwise null. */
export function verifyToken(token: string, secret: string): TrackingClaims | null {
  if (token.length > 512) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payload = token.slice(0, dot);
  let given: Buffer;
  try {
    given = Buffer.from(token.slice(dot + 1), 'base64url');
  } catch {
    return null;
  }
  const expected = mac(key(secret), payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const c = claims as Partial<TrackingClaims>;
  if (typeof c !== 'object' || c === null) return null;
  if (typeof c.o !== 'string' || !UUID.test(c.o)) return null;
  if (typeof c.m !== 'string' || !UUID.test(c.m)) return null;
  if (c.k !== 'c' && c.k !== 'o' && c.k !== 'u' && c.k !== 'v') return null;
  if (c.k === 'c' && (typeof c.l !== 'string' || !UUID.test(c.l))) return null;
  if (c.k === 'v' && (typeof c.e !== 'string' || !UUID.test(c.e))) return null;
  return { o: c.o, m: c.m, k: c.k, ...(c.l ? { l: c.l } : {}), ...(c.k === 'v' ? { e: c.e } : {}) };
}
