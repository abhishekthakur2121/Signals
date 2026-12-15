import 'server-only';
import { rowsOf, withTenant, type TenantContext } from '@signal/db';
import { sql } from 'drizzle-orm';
import { db } from './db';

export const FORMATS = ['text', 'multipart', 'html'] as const;
export type TemplateFormat = (typeof FORMATS)[number];
export const FORMAT_LABEL: Record<TemplateFormat, string> = {
  text: 'Plain text', multipart: 'Plain text + HTML', html: 'HTML only',
};

export interface TemplateRow {
  id: string; name: string; subject: string; format: TemplateFormat; htmlBody: string | null; textBody: string | null;
  version: number; updatedAt: string; campaigns: number;
}

export async function listTemplates(ctx: TenantContext, orgId: string): Promise<TemplateRow[]> {
  return withTenant(db(), ctx, async (tx) => rowsOf<{
    id: string; name: string; subject: string; format: TemplateFormat; html_body: string | null; text_body: string | null;
    version: number; updated_at: string; campaigns: number;
  }>(await tx.execute(sql`
    SELECT t.id, t.name, t.subject, t.format, t.html_body, t.text_body, t.version, t.updated_at,
           (SELECT count(*)::int FROM campaigns c WHERE c.organization_id = t.organization_id AND c.template_id = t.id) AS campaigns
    FROM templates t WHERE t.organization_id = ${orgId}
    ORDER BY t.updated_at DESC`)).map((r) => ({
    id: r.id, name: r.name, subject: r.subject, format: r.format, htmlBody: r.html_body, textBody: r.text_body,
    version: r.version, updatedAt: r.updated_at, campaigns: r.campaigns,
  })));
}

export async function getTemplate(ctx: TenantContext, orgId: string, id: string): Promise<TemplateRow | null> {
  const all = await withTenant(db(), ctx, async (tx) => rowsOf<{
    id: string; name: string; subject: string; format: TemplateFormat; html_body: string | null; text_body: string | null;
    version: number; updated_at: string; campaigns: number;
  }>(await tx.execute(sql`
    SELECT t.id, t.name, t.subject, t.format, t.html_body, t.text_body, t.version, t.updated_at,
           (SELECT count(*)::int FROM campaigns c WHERE c.organization_id = t.organization_id AND c.template_id = t.id) AS campaigns
    FROM templates t WHERE t.organization_id = ${orgId} AND t.id = ${id}`)));
  const r = all[0];
  return r ? {
    id: r.id, name: r.name, subject: r.subject, format: r.format, htmlBody: r.html_body, textBody: r.text_body,
    version: r.version, updatedAt: r.updated_at, campaigns: r.campaigns,
  } : null;
}

export const PLACEHOLDERS: { key: string; meaning: string }[] = [
  { key: '{{first_name}}', meaning: 'First name' },
  { key: '{{first_name|there}}', meaning: 'First name, or "there" when it is missing' },
  { key: '{{last_name}}', meaning: 'Last name' },
  { key: '{{name}}', meaning: 'Full name' },
  { key: '{{company}}', meaning: 'Company' },
  { key: '{{email}}', meaning: 'Their email address' },
  { key: '{{sender_name}}', meaning: 'Name of the mailbox sending it' },
];

const PLACEHOLDER = /\{\{\s*(?:contact\.)?([a-z_]+)\s*(?:\|\s*(?:default:\s*)?(?:"([^"}]*)"|([^}]*?)))?\s*\}\}/gi;
const KNOWN = new Set(['first_name', 'last_name', 'company', 'email', 'name', 'sender_name']);

/** Same substitution rules as the worker's renderer, for a plain-text preview in the editor. */
export function previewText(tpl: string, c: { first_name: string | null; last_name: string | null; company: string | null; email: string }, sender: string): string {
  const values: Record<string, string | null> = {
    first_name: c.first_name, last_name: c.last_name, company: c.company, email: c.email,
    name: [c.first_name, c.last_name].filter(Boolean).join(' ') || null, sender_name: sender,
  };
  return tpl.replace(PLACEHOLDER, (_m, key: string, quoted?: string, bare?: string) => {
    const v = values[key.toLowerCase()];
    return (v && v.trim() ? v.trim() : (quoted ?? bare ?? '')).trim();
  });
}

/** Placeholder names the renderer does not know (they would be sent as blank). */
export function unknownPlaceholders(...parts: (string | null)[]): string[] {
  const bad = new Set<string>();
  for (const p of parts) for (const m of (p ?? '').matchAll(PLACEHOLDER)) if (!KNOWN.has(m[1]!.toLowerCase())) bad.add(m[1]!);
  return [...bad];
}

/** Rough plain-text view of HTML, for previewing an HTML-only template. */
export function htmlToPreview(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n\n')
    .replace(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n').trim();
}
