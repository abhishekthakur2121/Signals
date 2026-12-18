'use server';

import { rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { db } from '@/lib/db';
import { orgAction, str, UUID } from '@/lib/org';
import { FORMATS, type TemplateFormat } from '@/lib/templates';

const MAX_BODY = 200_000;

/** Reads and checks the form. Mirrors the templates CHECK constraint so people get a clear message. */
function readTemplate(form: FormData): { ok: true; v: { name: string; subject: string; format: TemplateFormat; text: string | null; html: string | null } } | { ok: false; error: string } {
  const name = str(form, 'name', 120);
  const subject = str(form, 'subject', 250).replace(/[\r\n]+/g, ' ');
  const format = str(form, 'format') as TemplateFormat;
  const rawText = String(form.get('text_body') ?? '').replace(/\r\n/g, '\n');
  const rawHtml = String(form.get('html_body') ?? '');
  if (!name) return { ok: false, error: 'name' };
  if (!subject) return { ok: false, error: 'subject' };
  if (!(FORMATS as readonly string[]).includes(format)) return { ok: false, error: 'format' };
  if (rawText.length > MAX_BODY || rawHtml.length > MAX_BODY) return { ok: false, error: 'size' };
  const text = rawText.trim() ? rawText.trimEnd() : null;
  const html = rawHtml.trim() ? rawHtml.trim() : null;
  if ((format === 'text' || format === 'multipart') && !text) return { ok: false, error: 'text' };
  if ((format === 'html' || format === 'multipart') && !html) return { ok: false, error: 'html' };
  // Only keep the bodies the chosen format uses, so a stale hidden body can't be sent by mistake.
  return { ok: true, v: { name, subject, format, text: format === 'html' ? null : text, html: format === 'text' ? null : html } };
}

export async function createTemplateAction(form: FormData) {
  const a = await orgAction(form, 'edit', 'templates/new');
  const r = readTemplate(form);
  if (!r.ok) redirect(`/b/${a.biz}/templates/new?error=${r.error}`);
  const { v } = r;
  const id = await withTenant(db(), a.ctx, async (tx) => {
    const [row] = rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO templates (organization_id, name, subject, format, text_body, html_body)
      VALUES (${a.org.id}, ${v.name}, ${v.subject}, ${v.format}, ${v.text}, ${v.html}) RETURNING id`));
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'template.create', entityType: 'template', entityId: row!.id, metadata: { name: v.name, format: v.format }, ip: a.ip });
    return row!.id;
  });
  revalidatePath(`/b/${a.biz}/templates`);
  redirect(`/b/${a.biz}/templates/${id}?done=created`);
}

export async function updateTemplateAction(form: FormData) {
  const id = str(form, 'template');
  const a = await orgAction(form, 'edit', `templates/${UUID.test(id) ? id : ''}`);
  if (!UUID.test(id)) redirect(`/b/${a.biz}/templates`);
  const r = readTemplate(form);
  if (!r.ok) redirect(`/b/${a.biz}/templates/${id}?error=${r.error}`);
  const { v } = r;
  const version = Math.round(Number(form.get('version')));
  const saved = await withTenant(db(), a.ctx, async (tx) => {
    // Optimistic check: refuse to overwrite someone else's newer save.
    const [row] = rowsOf<{ version: number }>(await tx.execute(sql`
      UPDATE templates SET name = ${v.name}, subject = ${v.subject}, format = ${v.format}, text_body = ${v.text}, html_body = ${v.html},
             version = version + 1
      WHERE organization_id = ${a.org.id} AND id = ${id} AND version = ${version}
      RETURNING version`));
    if (!row) return false;
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'template.update', entityType: 'template', entityId: id, metadata: { name: v.name, format: v.format, version: row.version }, ip: a.ip });
    return true;
  });
  if (!saved) redirect(`/b/${a.biz}/templates/${id}?error=stale`);
  revalidatePath(`/b/${a.biz}/templates`);
  redirect(`/b/${a.biz}/templates/${id}?done=saved`);
}
