import { Resolver } from 'node:dns/promises';

/**
 * DNS health of a sending domain: SPF, DKIM, DMARC and MX.
 *
 * The parsers (evaluate*) are pure and unit-tested with fixtures. checkDomainDns() does the
 * lookups through an injectable resolver, each with a timeout, and never throws: a lookup that
 * times out or errors becomes a 'warn' with the reason.
 */

export type DnsStatus = 'pass' | 'warn' | 'fail';
export interface DnsCheck {
  status: DnsStatus;
  /** What was found, in one line. */
  summary: string;
  /** What to change, when not passing. */
  fix: string | null;
  /** The record(s) found. */
  records: string[];
}
export interface DnsReport {
  domain: string;
  checkedAt: string;
  spf: DnsCheck;
  dkim: DnsCheck & { selector: string | null };
  dmarc: DnsCheck & { policy: string | null };
  mx: DnsCheck;
}

/** SPF include each provider needs. 'smtp' is unknown: set the domain's SPF include. */
export const PROVIDER_SPF: Record<string, string | null> = {
  google: '_spf.google.com',
  microsoft: 'spf.protection.outlook.com',
  ses: 'amazonses.com',
  smtp: null,
};
/** Usual DKIM selectors per provider, tried when the domain has none configured. */
export const PROVIDER_DKIM: Record<string, string[]> = {
  google: ['google'],
  microsoft: ['selector1', 'selector2'],
  ses: [],
  smtp: ['default', 'mail', 'k1', 's1', 'dkim'],
};

/** TXT answers come as chunks per record; a record is the concatenation of its chunks. */
export const joinTxt = (txt: string[][]): string[] => txt.map((chunks) => chunks.join(''));

const SPF_LOOKUP_MECH = /^[+\-~?]?(include:|a\b|a:|a\/|mx\b|mx:|mx\/|ptr\b|ptr:|exists:|redirect=)/i;

export function evaluateSpf(txt: string[][], expectedIncludes: string[]): DnsCheck {
  const spf = joinTxt(txt).filter((r) => /^v=spf1(\s|$)/i.test(r.trim()));
  if (spf.length === 0) {
    const need = expectedIncludes.length ? expectedIncludes.map((i) => ` include:${i}`).join('') : ' include:<your provider>';
    return { status: 'fail', summary: 'No SPF record found.', fix: `Add a TXT record on the domain: "v=spf1${need} ~all".`, records: [] };
  }
  if (spf.length > 1) {
    return { status: 'fail', summary: `${spf.length} SPF records found; receivers treat this as an error.`, fix: 'Merge them into a single "v=spf1 … ~all" TXT record.', records: spf };
  }
  const rec = spf[0]!.trim();
  const terms = rec.split(/\s+/).slice(1);
  const includes = terms.filter((t) => /^[+]?include:/i.test(t)).map((t) => t.replace(/^[+]?include:/i, '').toLowerCase());
  const missing = expectedIncludes.filter((e) => !includes.includes(e.toLowerCase()));
  const all = terms.find((t) => /^[+\-~?]?all$/i.test(t));
  const redirect = terms.some((t) => /^redirect=/i.test(t));
  const lookups = terms.filter((t) => SPF_LOOKUP_MECH.test(t)).length;

  if (all && /^\+?all$/i.test(all)) {
    return { status: 'fail', summary: 'SPF ends in "+all", which lets anyone send as this domain.', fix: 'Change "+all" to "~all" (or "-all").', records: [rec] };
  }
  if (missing.length) {
    return {
      status: 'fail', summary: `SPF does not include ${missing.join(', ')}, so mail from your provider may fail SPF.`,
      fix: `Add ${missing.map((m) => `include:${m}`).join(' ')} before the "all" at the end of the SPF record.`, records: [rec],
    };
  }
  if (lookups > 10) {
    return { status: 'warn', summary: `SPF needs ${lookups} DNS lookups; the limit is 10.`, fix: 'Remove includes you no longer use, or flatten the record.', records: [rec] };
  }
  if (!all && !redirect) {
    return { status: 'warn', summary: 'SPF has no "all" at the end.', fix: 'End the record with "~all".', records: [rec] };
  }
  if (all && /^\?all$/i.test(all)) {
    return { status: 'warn', summary: 'SPF ends in "?all" (neutral), which gives receivers no guidance.', fix: 'Change "?all" to "~all".', records: [rec] };
  }
  const note = expectedIncludes.length
    ? ` It includes ${expectedIncludes.join(', ')}.`
    : ' Enter your provider\'s SPF include on this domain to also check it is listed.';
  return { status: 'pass', summary: `SPF found.${note}`, fix: null, records: [rec] };
}

/** Parses "k=v; k=v" tag lists (DKIM and DMARC). Keys lower-cased. */
export function parseDnsTags(rec: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of rec.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

export function evaluateDkim(txt: string[][] | null, selector: string | null, domain: string): DnsCheck & { selector: string | null } {
  if (!selector) {
    return { status: 'warn', selector: null, summary: 'No DKIM selector set, and none of the usual ones were found.', fix: 'Enter the DKIM selector from your email provider (the part before "._domainkey") on this domain.', records: [] };
  }
  const name = `${selector}._domainkey.${domain}`;
  const recs = joinTxt(txt ?? []).filter((r) => /(^|;)\s*(v=DKIM1|p=|k=)/i.test(r));
  if (recs.length === 0) {
    return { status: 'fail', selector, summary: `No DKIM key at ${name}.`, fix: `Publish the DKIM TXT (or CNAME) record your provider gives you at ${name}.`, records: [] };
  }
  const tags = parseDnsTags(recs[0]!);
  const p = (tags.p ?? '').replace(/\s+/g, '');
  if (!p) {
    return { status: 'fail', selector, summary: `The DKIM key at ${name} is empty (revoked).`, fix: 'Publish the current public key from your provider.', records: recs };
  }
  if (tags.v && tags.v.toUpperCase() !== 'DKIM1') {
    return { status: 'fail', selector, summary: `The DKIM record at ${name} has an unknown version "${tags.v}".`, fix: 'Re-publish the record exactly as your provider gives it.', records: recs };
  }
  if (tags.t && tags.t.split(':').map((s) => s.trim()).includes('y')) {
    return { status: 'warn', selector, summary: `DKIM key found at ${name}, but it is in test mode (t=y).`, fix: 'Remove "t=y" once signing works.', records: recs };
  }
  // RSA keys under 1024 bits are rejected by most receivers. Base64 of a 1024-bit key is ~216 chars.
  if ((tags.k ?? 'rsa').toLowerCase() === 'rsa' && p.length < 200) {
    return { status: 'warn', selector, summary: `DKIM key at ${name} looks shorter than 1024 bits.`, fix: 'Rotate to a 2048-bit key with your provider.', records: recs };
  }
  return { status: 'pass', selector, summary: `DKIM key found at ${name}.`, fix: null, records: recs };
}

export function evaluateDmarc(txt: string[][] | null, domain: string): DnsCheck & { policy: string | null } {
  const recs = joinTxt(txt ?? []).filter((r) => /^v=DMARC1\s*(;|$)/i.test(r.trim()));
  if (recs.length === 0) {
    return { status: 'fail', policy: null, summary: 'No DMARC record found. Gmail and Yahoo require one for bulk senders.', fix: `Add a TXT record at _dmarc.${domain}: "v=DMARC1; p=none; rua=mailto:dmarc@${domain}", then move to p=quarantine once reports are clean.`, records: [] };
  }
  if (recs.length > 1) {
    return { status: 'fail', policy: null, summary: 'More than one DMARC record found; receivers ignore all of them.', fix: `Keep a single TXT record at _dmarc.${domain}.`, records: recs };
  }
  const tags = parseDnsTags(recs[0]!);
  const policy = (tags.p ?? '').toLowerCase();
  if (!['none', 'quarantine', 'reject'].includes(policy)) {
    return { status: 'fail', policy: null, summary: 'The DMARC record has no valid policy (p=).', fix: 'Add "p=none" (to start) or "p=quarantine".', records: recs };
  }
  const pct = tags.pct ? Number(tags.pct) : 100;
  if (policy === 'none') {
    return { status: 'warn', policy, summary: 'DMARC is p=none: monitoring only, spoofed mail is not stopped.', fix: 'Move to p=quarantine once DMARC reports show your mail passing for about two weeks.', records: recs };
  }
  if (pct < 100) {
    return { status: 'warn', policy, summary: `DMARC is p=${policy} but only applied to ${pct}% of mail.`, fix: 'Raise pct to 100 (or remove it).', records: recs };
  }
  const rua = tags.rua ? '' : ' No report address (rua) is set, so you get no DMARC reports.';
  return { status: 'pass', policy, summary: `DMARC is p=${policy}.${rua}`, fix: null, records: recs };
}

export function evaluateMx(mx: { exchange: string; priority: number }[] | null): DnsCheck {
  const list = (mx ?? []).slice().sort((a, b) => a.priority - b.priority);
  if (list.length === 0) {
    return { status: 'fail', summary: 'No MX record: replies and bounces cannot be delivered, and some receivers reject mail from domains without one.', fix: 'Add the MX records your email provider gives you.', records: [] };
  }
  const records = list.map((m) => `${m.priority} ${m.exchange || '.'}`);
  if (list.length === 1 && (list[0]!.exchange === '' || list[0]!.exchange === '.')) {
    return { status: 'fail', summary: 'The domain publishes a "null MX": it accepts no mail, so replies bounce.', fix: 'Replace the null MX with your provider\'s MX records.', records };
  }
  return { status: 'pass', summary: `${list.length} MX record${list.length === 1 ? '' : 's'} found.`, fix: null, records };
}

// ───────────────────────── lookups ─────────────────────────

export interface DnsResolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
}

const NO_DATA = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN', 'ENONAME']);

/** Resolves; "no such record" becomes null, timeouts and other errors are rethrown. */
async function lookup<T>(p: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEOUT' })), timeoutMs); }),
    ]);
  } catch (e) {
    if (NO_DATA.has((e as { code?: string }).code ?? '')) return null;
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const unreachable = (what: string, e: unknown): DnsCheck => ({
  status: 'warn', summary: `Could not look up ${what}: ${(e as { code?: string }).code ?? (e as Error).message ?? 'error'}.`,
  fix: 'Try "Check now" again in a minute. If it keeps failing, check the domain\'s DNS servers.', records: [],
});

export function systemResolver(opts: { timeoutMs?: number; servers?: string[] } = {}): DnsResolver {
  const r = new Resolver({ timeout: opts.timeoutMs ?? 4000, tries: 2 });
  if (opts.servers?.length) r.setServers(opts.servers);
  return r;
}

export interface DomainDnsInput {
  domain: string;
  dkimSelector: string | null;
  spfInclude: string | null;
  /** Mailbox providers on this domain (google / microsoft / ses / smtp). */
  providers: string[];
}

export async function checkDomainDns(input: DomainDnsInput, resolver: DnsResolver, timeoutMs = 5000, now = new Date()): Promise<DnsReport> {
  const domain = input.domain.toLowerCase();
  const expected = input.spfInclude
    ? [input.spfInclude]
    : [...new Set(input.providers.map((p) => PROVIDER_SPF[p]).filter((x): x is string => !!x))];

  const [spf, dmarc, mx] = await Promise.all([
    lookup(resolver.resolveTxt(domain), timeoutMs).then((t) => evaluateSpf(t ?? [], expected), (e) => unreachable('SPF', e)),
    lookup(resolver.resolveTxt(`_dmarc.${domain}`), timeoutMs).then((t) => evaluateDmarc(t, domain), (e) => ({ ...unreachable('DMARC', e), policy: null })),
    lookup(resolver.resolveMx(domain), timeoutMs).then((m) => evaluateMx(m), (e) => unreachable('MX', e)),
  ]);

  let dkim: DnsReport['dkim'];
  const candidates = input.dkimSelector ? [input.dkimSelector] : [...new Set(input.providers.flatMap((p) => PROVIDER_DKIM[p] ?? []))];
  try {
    dkim = evaluateDkim(null, null, domain);
    for (const sel of candidates) {
      const t = await lookup(resolver.resolveTxt(`${sel}._domainkey.${domain}`), timeoutMs);
      const r = evaluateDkim(t, sel, domain);
      // A configured selector is always reported; a guessed one only if something is published there.
      if (input.dkimSelector || r.records.length) { dkim = r; break; }
    }
  } catch (e) {
    dkim = { ...unreachable('DKIM', e), selector: input.dkimSelector };
  }
  return { domain, checkedAt: now.toISOString(), spf, dkim, dmarc, mx };
}
