import 'server-only';
import { redirect } from 'next/navigation';
import { requireActor, tenantContext } from './auth/actor';
import { can, resolveScope, type Permission } from './auth/permissions';
import { clientIp } from './auth/request';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * For server actions on one business. The business comes from the URL slug the form posts back
 * and is re-checked against the signed-in user's access and role. Never trusts an org id from the form.
 */
export async function orgAction(form: FormData, perm: Permission, back: string) {
  const actor = await requireActor();
  const biz = String(form.get('biz') ?? '');
  const scope = resolveScope(actor, biz);
  if (scope.kind !== 'org' || !can(actor, scope.org.id, perm)) {
    redirect(`/b/${encodeURIComponent(biz)}/${back}${back.includes('?') ? '&' : '?'}error=forbidden`);
  }
  return { actor, biz, org: scope.org, ctx: tenantContext(actor, [scope.org.id]), ip: await clientIp() };
}

export const str = (f: FormData, k: string, max = 500): string => String(f.get(k) ?? '').trim().slice(0, max);
export const opt = (f: FormData, k: string, max = 500): string | null => str(f, k, max) || null;

export const fmtWhen = (s: string | Date | null | undefined) =>
  s ? new Date(s).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/London' }) : '—';

export function ago(s: string | Date | null | undefined): string {
  if (!s) return '—';
  const secs = Math.round((Date.now() - new Date(s).getTime()) / 1000);
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.round(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)} h ago`;
  return `${Math.round(secs / 86400)} d ago`;
}

export const FORBIDDEN = 'Your role in this business does not allow that. Ask an owner or admin.';
