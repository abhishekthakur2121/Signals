import { decodeAmp } from '@signal/db';

/**
 * Builds the email that is actually sent: personalisation, tracked links, the hidden bot-trap
 * link, the footer (sender's postal address and unsubscribe link) and the RFC 8058 one-click
 * unsubscribe headers.
 * Pure function: no I/O, so every rule here is unit-tested.
 */

export interface RenderContact {
  email: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
}
export interface RenderLink { id: string; url: string; isHoneypot: boolean }
export interface RenderInput {
  subject: string;
  /**
   * 'text' templates are written in plain text; they are still sent with a plain-looking HTML copy
   * so every email can carry the hidden bot-trap link (a plain-text part cannot hide a link).
   */
  format: 'multipart' | 'text' | 'html';
  text: string | null;
  html: string | null;
  contact: RenderContact;
  senderName: string;
  links: RenderLink[];
  clickUrl: (linkId: string) => string;
  unsubscribeUrl: string;
  /** Open pixel URL, only when the business has switched open tracking on. */
  openPixelUrl: string | null;
  /**
   * Sender identification for the footer: legal name and postal address from the business
   * profile (PECR / CAN-SPAM). Omitted until the business has filled it in.
   */
  footerAddress?: string | null;
}
export interface Rendered {
  subject: string;
  text: string | null;
  html: string | null;
  headers: Record<string, string>;
}

const TEXT_URL = /https?:\/\/[^\s<>"'`)\]]+/gi;
const HREF = /href\s*=\s*(["'])(.*?)\1/gi;
const PLACEHOLDER = /\{\{\s*(?:contact\.)?([a-z_]+)\s*(?:\|\s*(?:default:\s*)?(?:"([^"}]*)"|([^}]*?)))?\s*\}\}/gi;

export const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const trimUrl = (u: string) => u.replace(/[.,;:!?]+$/, '');

/** {{first_name}}, {{first_name|there}}, {{contact.first_name | default: "there"}} */
export function personalise(tpl: string, c: RenderContact, senderName: string, html: boolean): string {
  const values: Record<string, string | null> = {
    first_name: c.first_name, last_name: c.last_name, company: c.company, email: c.email,
    name: [c.first_name, c.last_name].filter(Boolean).join(' ') || null, sender_name: senderName,
  };
  return tpl.replace(PLACEHOLDER, (_m, key: string, quoted?: string, bare?: string) => {
    const v = values[key.toLowerCase()];
    const out = v && v.trim() ? v.trim() : (quoted ?? bare ?? '').trim();
    return html ? escHtml(out) : out.replace(/[\r\n]+/g, ' ');
  });
}

function rewriteText(text: string, map: Map<string, RenderLink>, clickUrl: (id: string) => string): string {
  return text.replace(TEXT_URL, (raw) => {
    const url = trimUrl(raw);
    const link = map.get(url);
    return link ? clickUrl(link.id) + raw.slice(url.length) : raw;
  });
}

function rewriteHtml(html: string, map: Map<string, RenderLink>, clickUrl: (id: string) => string): string {
  return html.replace(HREF, (m, q: string, v: string) => {
    const link = map.get(trimUrl(decodeAmp(v.trim())));
    return link ? `href=${q}${escHtml(clickUrl(link.id))}${q}` : m;
  });
}

/** Simple, readable HTML version of a plain-text email (so it can carry the hidden trap link). */
export function textToHtml(text: string): string {
  const paras = text.replace(/\r\n/g, '\n').split(/\n{2,}/).map((p) => {
    const esc = escHtml(p).replace(/https?:\/\/[^\s<>"']+/g, (u) => {
      const url = trimUrl(u);
      return `<a href="${url}">${url}</a>${u.slice(url.length)}`;
    });
    return `<p style="margin:0 0 14px">${esc.replace(/\n/g, '<br>')}</p>`;
  });
  return `<div style="font:15px/1.55 -apple-system,Segoe UI,Arial,sans-serif;color:#1a1a1a">${paras.join('')}</div>`;
}

/** Invisible to people (and to screen readers); only automated clients follow it. */
export const honeypotAnchor = (url: string) =>
  `<a href="${escHtml(url)}" aria-hidden="true" tabindex="-1" style="display:none!important;visibility:hidden;opacity:0;font-size:0;line-height:0;max-height:0;max-width:0;overflow:hidden;mso-hide:all">&#8203;</a>`;

function appendToBody(html: string, extra: string): string {
  const i = html.search(/<\/body\s*>/i);
  return i >= 0 ? html.slice(0, i) + extra + html.slice(i) : html + extra;
}

export function renderEmail(r: RenderInput): Rendered {
  const real = r.links.filter((l) => !l.isHoneypot);
  const map = new Map(real.map((l) => [l.url, l] as const));
  const trap = r.links.find((l) => l.isHoneypot);

  const subject = personalise(r.subject, r.contact, r.senderName, false).replace(/[\r\n]+/g, ' ').slice(0, 250);

  let text: string | null = null;
  if (r.format !== 'html' && r.text) {
    text = personalise(rewriteText(r.text, map, r.clickUrl), r.contact, r.senderName, false);
    text += `\n\n--\n${r.footerAddress ? `${r.footerAddress.replace(/[\r\n]+/g, ' ')}\n` : ''}Don't want these emails? Unsubscribe: ${r.unsubscribeUrl}`;
  }

  let html: string | null = null;
  {
    const source = (r.format !== 'text' ? r.html : null) ?? (r.text ? textToHtml(r.text) : null);
    if (source) {
      html = personalise(rewriteHtml(source, map, r.clickUrl), r.contact, r.senderName, true);
      const sender = r.footerAddress ? `${escHtml(r.footerAddress)}<br>` : '';
      let tail = `<p style="font:12px/1.5 Arial,sans-serif;color:#8a8a8a;margin-top:28px">${sender}Don't want these emails? <a href="${escHtml(r.unsubscribeUrl)}" style="color:#8a8a8a">Unsubscribe</a></p>`;
      if (trap) tail += honeypotAnchor(r.clickUrl(trap.id));
      if (r.openPixelUrl) tail += `<img src="${escHtml(r.openPixelUrl)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
      html = appendToBody(html, tail);
    }
  }

  return {
    subject,
    text,
    html,
    headers: {
      'List-Unsubscribe': `<${r.unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

/** "Re: <original subject>" without stacking prefixes. */
export const replySubject = (s: string) => `Re: ${s.replace(/^(\s*(re|fw|fwd)\s*:\s*)+/i, '')}`;
