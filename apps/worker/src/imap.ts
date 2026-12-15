import { leadSignalFromReply, rowsOf, withTenant, type CrmEnv, type Db } from '@signal/db';
import { sql } from 'drizzle-orm';
import { ImapFlow } from 'imapflow';
import { simpleParser, type ParsedMail } from 'mailparser';
import { hardBounce } from './dispatch';

/**
 * Reads replies and bounces from the sending mailbox over IMAP (free with Gmail, Outlook, Zoho ...).
 * The mailbox is opened READ-ONLY: nothing is marked read, moved or deleted. A cursor remembers
 * the last message seen; on first connection it starts from "now" and never imports old mail.
 */

export type InboundKind = 'reply' | 'auto_reply' | 'bounce';
export interface InboundInfo {
  kind: InboundKind;
  /** Message-IDs this email refers to, most specific first. */
  refs: string[];
  hard: boolean;
  subject: string | null;
  snippet: string | null;
  providerId: string;
  at: Date;
}

const AUTO_SUBJECT = /^\s*(auto(matic)?[ -]?(reply|response)|out of (the )?office|ooo\b|abwesend|absence|r[ée]ponse automatique|on leave|away from)/i;

/** Text of the reply without the quoted original. */
export function replySnippet(text: string | null | undefined, max = 1200): string | null {
  if (!text) return null;
  const lines: string[] = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*>/.test(line)) break;
    if (/^\s*On .{5,200}wrote:\s*$/i.test(line) || /^-{2,}\s*Original Message/i.test(line) || /^\s*From:\s.+/i.test(line)) break;
    lines.push(line);
  }
  const s = lines.join('\n').trim();
  return s ? s.slice(0, max) : null;
}

const idList = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\s+/) : []).map((x) => String(x).trim()).filter((x) => /^<?[^<>\s]+@[^<>\s]+>?$/.test(x));

/** Decides what an incoming email is and which of our messages it belongs to. Pure. */
export function classifyInbound(p: Pick<ParsedMail, 'headers' | 'subject' | 'text' | 'from' | 'inReplyTo' | 'references' | 'messageId' | 'date'>, raw: string, fallbackId: string): InboundInfo {
  const h = p.headers;
  const from = (p.from?.value?.[0]?.address ?? '').toLowerCase();
  const ctype = String((h.get('content-type') as { value?: string; params?: Record<string, string> } | undefined)?.value ?? '').toLowerCase();
  const reportType = String((h.get('content-type') as { params?: Record<string, string> } | undefined)?.params?.['report-type'] ?? '').toLowerCase();
  const isBounce = /^(mailer-daemon|postmaster)@/.test(from) || (ctype === 'multipart/report' && reportType === 'delivery-status');

  if (isBounce) {
    const refs = [...raw.matchAll(/^Message-ID:\s*(<[^>\s]+>)/gim)].map((m) => m[1]!).filter((id) => id !== p.messageId);
    const status = /^Status:\s*([245])\.\d{1,3}\.\d{1,3}/im.exec(raw)?.[1];
    return { kind: 'bounce', refs, hard: status === '5', subject: p.subject ?? null, snippet: null, providerId: p.messageId ?? fallbackId, at: p.date ?? new Date() };
  }

  const autoSubmitted = String(h.get('auto-submitted') ?? '').toLowerCase();
  const precedence = String(h.get('precedence') ?? '').toLowerCase();
  const auto = (autoSubmitted !== '' && autoSubmitted !== 'no') || h.has('x-autoreply') || h.has('x-autorespond')
    || ['auto_reply', 'bulk', 'junk', 'list'].includes(precedence) || AUTO_SUBJECT.test(p.subject ?? '');
  const refs = [...idList(p.inReplyTo), ...idList(p.references).reverse()];
  return {
    kind: auto ? 'auto_reply' : 'reply', refs, hard: false, subject: p.subject ?? null,
    snippet: auto ? null : replySnippet(p.text), providerId: p.messageId ?? fallbackId, at: p.date ?? new Date(),
  };
}

/** Records one inbound email. Returns what happened (for logs and tests). */
export async function recordInbound(db: Db, info: InboundInfo, crm: CrmEnv): Promise<string> {
  let target: { organization_id: string; message_id: string } | undefined;
  for (const ref of info.refs.slice(0, 20)) {
    [target] = await withTenant(db, { userId: null, groupId: null, orgIds: [] }, async (tx) =>
      rowsOf<{ organization_id: string; message_id: string }>(await tx.execute(sql`SELECT * FROM resolve_message_header(${ref})`)));
    if (target) break;
  }
  if (!target) return 'not ours';
  const { organization_id: orgId, message_id: messageId } = target;
  return withTenant(db, { userId: null, groupId: null, orgIds: [orgId] }, async (tx) => {
    const type = info.kind === 'bounce' ? 'bounce' : info.kind;
    const [ins] = rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO inbound_events (organization_id, message_id, type, provider_event_id, occurred_at, data)
      VALUES (${orgId}, ${messageId}, ${type}, ${`imap:${info.providerId}`.slice(0, 500)}, ${info.at},
              ${JSON.stringify({ subject: info.subject?.slice(0, 300) ?? null, snippet: info.snippet, hard: info.hard })}::jsonb)
      ON CONFLICT (organization_id, provider_event_id) WHERE provider_event_id IS NOT NULL DO NOTHING
      RETURNING id`));
    if (!ins) return 'duplicate';
    if (info.kind === 'bounce') {
      const [m] = rowsOf<{ contact_id: string; email: string }>(await tx.execute(sql`
        SELECT m.contact_id, c.email FROM messages m JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id
        WHERE m.organization_id = ${orgId} AND m.id = ${messageId}`));
      await tx.execute(sql`UPDATE messages SET bounce_type = ${info.hard ? 'hard' : 'soft'} WHERE id = ${messageId}`);
      if (m && info.hard) await hardBounce(tx, orgId, m.contact_id, m.email);
      return info.hard ? 'hard bounce' : 'soft bounce';
    }
    await leadSignalFromReply(tx, {
      orgId, messageId, inboundId: ins.id, subject: info.subject, snippet: info.snippet, at: info.at, auto: info.kind === 'auto_reply',
    }, crm);
    return info.kind;
  });
}

export interface ImapConfig { url: string }

/** One polling pass. Safe to call on a timer; does nothing if IMAP_URL is not set. */
export async function pollImap(db: Db, cfg: ImapConfig, crm: CrmEnv, log: (s: string) => void = console.log): Promise<number> {
  const u = new URL(cfg.url);
  const account = `${decodeURIComponent(u.username)}@${u.hostname}`;
  const client = new ImapFlow({
    host: u.hostname, port: Number(u.port || (u.protocol === 'imap:' ? 143 : 993)), secure: u.protocol !== 'imap:',
    auth: { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) }, logger: false,
  });
  await client.connect();
  let handled = 0;
  try {
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const mb = client.mailbox;
      if (!mb) return 0;
      const validity = Number(mb.uidValidity);
      const next = Number(mb.uidNext ?? 1);
      const sys = { userId: null, groupId: null, orgIds: [] as string[] };
      const [cur] = await withTenant(db, sys, async (tx) =>
        rowsOf<{ uidvalidity: string; last_uid: string }>(await tx.execute(sql`SELECT uidvalidity, last_uid FROM imap_cursors WHERE account = ${account}`)));
      if (!cur || Number(cur.uidvalidity) !== validity) {
        await withTenant(db, sys, (tx) => tx.execute(sql`
          INSERT INTO imap_cursors (account, uidvalidity, last_uid) VALUES (${account}, ${validity}, ${next - 1})
          ON CONFLICT (account) DO UPDATE SET uidvalidity = EXCLUDED.uidvalidity, last_uid = EXCLUDED.last_uid, updated_at = now()`));
        log(`[imap] watching ${account} from now on (older mail is not imported)`);
        return 0;
      }
      let last = Number(cur.last_uid);
      if (next - 1 <= last) return 0;
      for await (const msg of client.fetch(`${last + 1}:*`, { uid: true, source: { maxLength: 512 * 1024 } }, { uid: true })) {
        if (msg.uid <= last || !msg.source) continue;
        try {
          const raw = msg.source.toString('utf8');
          const parsed = await simpleParser(msg.source, { skipHtmlToText: true, skipImageLinks: true, skipTextLinks: true });
          const res = await recordInbound(db, classifyInbound(parsed, raw, `${account}:${validity}:${msg.uid}`), crm);
          if (res !== 'not ours') { handled++; log(`[imap] uid ${msg.uid}: ${res}`); }
        } catch (e) {
          log(`[imap] uid ${msg.uid} skipped: ${e instanceof Error ? e.message : e}`);
        }
        last = Math.max(last, msg.uid);
        if (handled > 500) break;
      }
      await withTenant(db, sys, (tx) => tx.execute(sql`
        UPDATE imap_cursors SET last_uid = ${last}, updated_at = now() WHERE account = ${account}`));
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
  return handled;
}
