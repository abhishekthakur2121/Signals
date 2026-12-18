import { sql } from 'drizzle-orm';
import { rowsOf, type Tx } from './tenant';

/** Plain URLs in text (trailing punctuation is not part of the URL). */
const TEXT_URL = /https?:\/\/[^\s<>"'`)\]]+/gi;
/** href="..." / href='...' in HTML. */
const HREF = /href\s*=\s*(["'])(.*?)\1/gi;

const trimUrl = (u: string) => u.replace(/[.,;:!?]+$/, '');
export const decodeAmp = (u: string) => u.replace(/&amp;/gi, '&');

export function isHttpUrl(u: string): boolean {
  try {
    const p = new URL(u).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

/** Every distinct http(s) URL in a template's text and HTML bodies, in order of appearance. */
export function extractUrls(text: string | null, html: string | null, max = 25): string[] {
  const out: string[] = [];
  const add = (u: string) => {
    const v = trimUrl(u.trim());
    if (isHttpUrl(v) && !out.includes(v) && out.length < max) out.push(v);
  };
  for (const m of (html ?? '').matchAll(HREF)) add(decodeAmp(m[2]!));
  for (const m of (text ?? '').matchAll(TEXT_URL)) add(m[0]);
  return out;
}

export function linkLabel(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname === '/' ? '' : u.pathname;
    return `${u.host}${path}`.slice(0, 80);
  } catch {
    return url.slice(0, 80);
  }
}

export interface AudienceCounts {
  total: number;
  eligible: number;
  excluded: { notActive: number; unknownType: number; noBasis: number; individualNoConsent: number; suppressed: number };
}

/**
 * Who a campaign would reach. Applies the same rules the pre-send check enforces so obviously
 * ineligible contacts never get a queued message. The pre-send check still runs on every email.
 */
export async function audiencePreview(tx: Tx, orgId: string, tag: string | null): Promise<AudienceCounts> {
  const [r] = rowsOf<{ total: number; not_active: number; unknown_type: number; no_basis: number; indiv: number; suppressed: number; eligible: number }>(await tx.execute(sql`
    WITH a AS (
      SELECT c.*, EXISTS (SELECT 1 FROM suppressions s JOIN organizations o ON o.id = c.organization_id
                          WHERE s.email_hash = sha256(convert_to(c.email_normalized, 'UTF8'))
                            AND (s.organization_id = c.organization_id OR (s.organization_id IS NULL AND s.group_id = o.group_id))) AS sup
      FROM contacts c WHERE c.organization_id = ${orgId} AND (${tag}::text IS NULL OR ${tag} = ANY (c.tags))
    )
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE status <> 'active')::int AS not_active,
      count(*) FILTER (WHERE status = 'active' AND recipient_type = 'unknown')::int AS unknown_type,
      count(*) FILTER (WHERE status = 'active' AND recipient_type <> 'unknown' AND lawful_basis IS NULL)::int AS no_basis,
      count(*) FILTER (WHERE status = 'active' AND recipient_type = 'individual' AND lawful_basis NOT IN ('consent', 'soft_opt_in'))::int AS indiv,
      count(*) FILTER (WHERE status = 'active' AND sup)::int AS suppressed,
      count(*) FILTER (WHERE status = 'active' AND recipient_type <> 'unknown' AND lawful_basis IS NOT NULL AND NOT sup
                         AND (recipient_type = 'corporate' OR lawful_basis IN ('consent', 'soft_opt_in')))::int AS eligible
    FROM a`));
  return {
    total: r?.total ?? 0, eligible: r?.eligible ?? 0,
    excluded: { notActive: r?.not_active ?? 0, unknownType: r?.unknown_type ?? 0, noBasis: r?.no_basis ?? 0, individualNoConsent: r?.indiv ?? 0, suppressed: r?.suppressed ?? 0 },
  };
}

/**
 * Starts a draft campaign: records its tracked links (plus one hidden bot-trap link), queues one
 * message per eligible contact and sets it sending. Idempotent per (campaign, contact).
 */
export async function startCampaign(tx: Tx, a: {
  orgId: string; campaignId: string; tag: string | null; trackOrigin: string; startAt?: Date | null;
}): Promise<{ queued: number; links: number } | { error: string }> {
  const [cp] = rowsOf<{ status: string; template_id: string | null; mailbox_id: string | null; text_body: string | null; html_body: string | null; address: string | null; mb_status: string | null }>(await tx.execute(sql`
    SELECT cp.status, cp.template_id, cp.mailbox_id, t.text_body, t.html_body, mb.address, mb.status AS mb_status
    FROM campaigns cp
    LEFT JOIN templates t ON t.organization_id = cp.organization_id AND t.id = cp.template_id
    LEFT JOIN mailboxes mb ON mb.organization_id = cp.organization_id AND mb.id = cp.mailbox_id
    WHERE cp.organization_id = ${a.orgId} AND cp.id = ${a.campaignId}
    FOR UPDATE OF cp`));
  if (!cp) return { error: 'Campaign not found' };
  const [org] = rowsOf<{ archived: boolean }>(await tx.execute(sql`
    SELECT archived_at IS NOT NULL AS archived FROM organizations WHERE id = ${a.orgId}`));
  if (org?.archived) return { error: 'This business is archived. Unarchive it before sending.' };
  if (cp.status !== 'draft') return { error: 'Only draft campaigns can be started' };
  if (!cp.template_id) return { error: 'Choose a template first' };
  if (!cp.mailbox_id || !cp.address) return { error: 'Choose a sending mailbox first' };
  if (cp.mb_status !== 'active') return { error: 'The sending mailbox is not active' };

  const urls = extractUrls(cp.text_body, cp.html_body);
  for (const u of urls) {
    await tx.execute(sql`
      INSERT INTO links (organization_id, campaign_id, url, label, is_honeypot)
      VALUES (${a.orgId}, ${a.campaignId}, ${u}, ${linkLabel(u)}, false)`);
  }
  // The constant hidden link: invisible to people, so any click on it is automated.
  await tx.execute(sql`
    INSERT INTO links (organization_id, campaign_id, url, label, is_honeypot)
    VALUES (${a.orgId}, ${a.campaignId}, ${`${a.trackOrigin.replace(/\/$/, '')}/hp`}, 'Hidden bot trap', true)`);

  const domain = cp.address.split('@')[1] ?? 'signal.invalid';
  // One set-based INSERT instead of a round trip per contact (100k contacts: seconds, not minutes).
  // Message-IDs are random UUIDs generated in the database.
  const [ins] = rowsOf<{ n: number }>(await tx.execute(sql`
    WITH ins AS (
      INSERT INTO messages (organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, kind, scheduled_for)
      SELECT c.organization_id, ${a.campaignId}::uuid, c.id, ${cp.mailbox_id}::uuid, 'cp:' || ${a.campaignId} || ':' || c.id,
             '<' || gen_random_uuid() || '@' || ${domain} || '>', 'queued', 'campaign', ${a.startAt ?? null}::timestamptz
      FROM contacts c JOIN organizations o ON o.id = c.organization_id
      WHERE c.organization_id = ${a.orgId} AND c.status = 'active'
        AND (${a.tag}::text IS NULL OR ${a.tag} = ANY (c.tags))
        AND c.recipient_type <> 'unknown' AND c.lawful_basis IS NOT NULL
        AND (c.recipient_type = 'corporate' OR c.lawful_basis IN ('consent', 'soft_opt_in'))
        AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.email_hash = sha256(convert_to(c.email_normalized, 'UTF8'))
                          AND (s.organization_id = c.organization_id OR (s.organization_id IS NULL AND s.group_id = o.group_id)))
      ORDER BY c.created_at
      ON CONFLICT (idempotency_key) DO NOTHING RETURNING 1)
    SELECT count(*)::int AS n FROM ins`));
  const queued = ins?.n ?? 0;
  await tx.execute(sql`UPDATE campaigns SET status = 'sending', started_at = now() WHERE id = ${a.campaignId}`);
  return { queued, links: urls.length };
}
