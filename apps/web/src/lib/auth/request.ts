import 'server-only';
import { isIP } from 'node:net';
import { headers } from 'next/headers';

/**
 * Client IP. Only trusts X-Forwarded-For when TRUST_PROXY=1 (i.e. the app is only reachable
 * through our own reverse proxy), and then takes the right-most entry, which that proxy appended.
 */
export async function clientIp(): Promise<string | null> {
  const h = await headers();
  if (process.env.TRUST_PROXY !== '1') return null;
  const xff = h.get('x-forwarded-for');
  const ip = xff?.split(',').map((s) => s.trim()).filter(Boolean).at(-1) ?? null;
  return ip && isIP(ip) ? ip : null;
}

export async function userAgent(): Promise<string | null> {
  return (await headers()).get('user-agent');
}
