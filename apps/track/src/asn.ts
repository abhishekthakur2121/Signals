import { isIP } from 'node:net';
import type { Logger } from '@signal/db';
import maxmind, { type AsnResponse, type Reader } from 'maxmind';

/**
 * IP → network owner lookup from a local .mmdb file (e.g. MaxMind GeoLite2-ASN, IPinfo Lite or
 * DB-IP ASN Lite; check each licence). No network calls per request. Without a database the
 * classifier still works but loses its network signals, so far more clicks end up 'uncertain'.
 */
export interface AsnLookup {
  lookup(ip: string | null): { asn: number | null; asnOrg: string | null };
}

export async function loadAsn(path: string | undefined, log?: Pick<Logger, 'warn'>): Promise<AsnLookup> {
  if (!path) {
    (log ?? { warn: (m: string) => console.warn(`[track] ${m}`) }).warn('ASN_MMDB_PATH not set: network-based classification signals are disabled');
    return { lookup: () => ({ asn: null, asnOrg: null }) };
  }
  const reader: Reader<AsnResponse> = await maxmind.open<AsnResponse>(path);
  return {
    lookup(ip) {
      if (!ip || !isIP(ip)) return { asn: null, asnOrg: null };
      const r = reader.get(ip);
      return { asn: r?.autonomous_system_number ?? null, asnOrg: r?.autonomous_system_organization ?? null };
    },
  };
}
