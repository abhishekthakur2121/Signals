import { withTenant, type Db } from '@signal/db';
import { sql } from 'drizzle-orm';
import nodemailer, { type Transporter } from 'nodemailer';

/**
 * Where email goes.
 *
 *   EMAIL_MODE=capture (default)  Nothing leaves the machine. Every email is stored in the
 *                                 database and shown on the app's "Test inbox" page.
 *   EMAIL_MODE=smtp               Sent through SMTP (Brevo, Gmail, Microsoft 365, SES ...).
 *                                 Recipients must be on EMAIL_ALLOWLIST unless EMAIL_ALLOW_ALL=1,
 *                                 so a test can never email real prospects by accident.
 */

export interface OutMail {
  orgId: string;
  messageId?: string;
  notificationId?: string;
  from: { name: string; address: string };
  to: string;
  subject: string;
  text: string | null;
  html: string | null;
  headers: Record<string, string>;
  messageIdHeader?: string;
  inReplyTo?: string;
  /** Env var holding this mailbox's SMTP URL (default SMTP_URL). */
  smtpRef?: string | null;
}
export type SendResult =
  | { ok: true; via: 'capture' | 'smtp' }
  | { ok: false; permanent: boolean; bounce: boolean; error: string };

export interface Mailer {
  mode: 'capture' | 'smtp';
  /** Whether this address may receive email in the current mode. */
  allowed(to: string): boolean;
  send(m: OutMail): Promise<SendResult>;
  describe(): string;
}

export function parseAllowlist(v: string | undefined): string[] {
  return (v ?? '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function isAllowed(to: string, list: string[], allowAll: boolean): boolean {
  if (allowAll) return true;
  const addr = to.trim().toLowerCase();
  const domain = addr.split('@')[1] ?? '';
  return list.some((e) => e === addr || e === `@${domain}` || e === domain);
}

const headerSafe = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

export function createMailer(db: Db, env: NodeJS.ProcessEnv = process.env): Mailer {
  const mode = env.EMAIL_MODE === 'smtp' ? 'smtp' : 'capture';
  if (mode === 'capture') {
    return {
      mode,
      allowed: () => true,
      describe: () => 'capture (test inbox only, nothing is sent)',
      async send(m) {
        await withTenant(db, { userId: null, groupId: null, orgIds: [m.orgId] }, async (tx) => {
          await tx.execute(sql`
            INSERT INTO mail_captures (organization_id, message_id, notification_id, from_addr, to_addr, subject, text_body, html_body, headers)
            VALUES (${m.orgId}, ${m.messageId ?? null}, ${m.notificationId ?? null}, ${`${headerSafe(m.from.name)} <${m.from.address}>`},
                    ${m.to}, ${m.subject}, ${m.text}, ${m.html},
                    ${JSON.stringify({ ...m.headers, ...(m.messageIdHeader ? { 'Message-ID': m.messageIdHeader } : {}), ...(m.inReplyTo ? { 'In-Reply-To': m.inReplyTo } : {}) })}::jsonb)`);
        });
        return { ok: true, via: 'capture' };
      },
    };
  }

  const list = parseAllowlist(env.EMAIL_ALLOWLIST);
  const allowAll = env.EMAIL_ALLOW_ALL === '1';
  if (!env.SMTP_URL) throw new Error('EMAIL_MODE=smtp needs SMTP_URL (for example smtp://user:pass@smtp-relay.brevo.com:587)');
  if (!allowAll && list.length === 0) {
    throw new Error('EMAIL_MODE=smtp needs EMAIL_ALLOWLIST (your test addresses) or EMAIL_ALLOW_ALL=1 when you are ready to email real contacts');
  }
  const transports = new Map<string, Transporter>();
  const transport = (ref: string | null | undefined): Transporter => {
    const key = ref && /^[A-Z][A-Z0-9_]{0,63}$/.test(ref) ? ref : 'SMTP_URL';
    let t = transports.get(key);
    if (!t) {
      const url = env[key];
      if (!url) throw new Error(`Mailbox SMTP setting ${key} is not set`);
      t = nodemailer.createTransport(url);
      transports.set(key, t);
    }
    return t;
  };

  return {
    mode,
    allowed: (to) => isAllowed(to, list, allowAll),
    describe: () => `smtp (${allowAll ? 'ALL recipients allowed' : `allowlist: ${list.join(', ')}`})`,
    async send(m) {
      if (!isAllowed(m.to, list, allowAll)) return { ok: false, permanent: true, bounce: false, error: 'Recipient not on EMAIL_ALLOWLIST (test safety)' };
      try {
        await transport(m.smtpRef).sendMail({
          from: { name: headerSafe(m.from.name), address: m.from.address },
          to: m.to,
          subject: m.subject,
          ...(m.text ? { text: m.text } : {}),
          ...(m.html ? { html: m.html } : {}),
          headers: m.headers,
          ...(m.messageIdHeader ? { messageId: m.messageIdHeader } : {}),
          ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: [m.inReplyTo] } : {}),
        });
        return { ok: true, via: 'smtp' };
      } catch (e) {
        const err = e as { responseCode?: number; message?: string; code?: string };
        const code = err.responseCode ?? 0;
        const permanent = code >= 500;
        const bounce = code >= 550 && code <= 553;
        return { ok: false, permanent, bounce, error: `${code || err.code || 'error'}: ${String(err.message ?? e).slice(0, 300)}` };
      }
    },
  };
}
