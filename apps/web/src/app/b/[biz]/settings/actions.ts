'use server';

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  WEBHOOK_EVENTS, encryptSecret, generateApiKey, newWebhookSecret, rowsOf, webhookAllowPrivate, webhookUrlProblem, withTenant,
  type OrgRole, type Tx,
} from '@signal/db';
import { sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import type { OnceState } from '@/components/once-form';
import { audit } from '@/lib/audit';
import {
  deactivateProblem, inviteProblem, isOrgRole, isOwnerLike, reactivateProblem, roleChangeProblem, type MemberChange,
} from '@/lib/auth/team-rules';
import { CONTACT_EMAIL } from '@/lib/contact-input';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { orgAction, str, UUID } from '@/lib/org';

const INVITE_TTL_HOURS = 72;
type Ctx = Awaited<ReturnType<typeof orgAction>>;

const log = (tx: Tx, a: Ctx, action: string, entityType: string, entityId: string | undefined, metadata: Record<string, unknown> = {}) =>
  audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action, entityType, entityId, metadata, ip: a.ip });

// ───────────────────────── users ─────────────────────────

export async function inviteUserAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings');
  const email = str(form, 'email', 320).toLowerCase();
  const role = str(form, 'role');
  if (!CONTACT_EMAIL.test(email) || !isOrgRole(role)) redirect(`/b/${a.biz}/settings?error=invite`);
  const p = inviteProblem(isOwnerLike(a.actor, a.org.id), role);
  if (p) redirect(`/b/${a.biz}/settings?error=${p}`);

  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const outcome = await withTenant(db(), a.ctx, async (tx) => {
    const [u] = rowsOf<{ id: string; group_id: string; group_role: string | null }>(await tx.execute(sql`
      SELECT id, group_id, group_role FROM users WHERE lower(email) = ${email}`));
    if (u && u.group_id !== a.actor.groupId) return 'unavailable';
    if (u?.group_role) return 'group_user';
    if (u) {
      const [m] = rowsOf<{ deactivated_at: string | null }>(await tx.execute(sql`
        SELECT deactivated_at FROM memberships WHERE user_id = ${u.id} AND organization_id = ${a.org.id}`));
      if (m) return m.deactivated_at ? 'deactivated' : 'already_member';
    }
    // A new invitation replaces any earlier open one for the same address.
    await tx.execute(sql`
      UPDATE user_invites SET revoked_at = now()
      WHERE organization_id = ${a.org.id} AND lower(email) = ${email} AND accepted_at IS NULL AND revoked_at IS NULL`);
    const [inv] = rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO user_invites (organization_id, group_id, email, role, token_hash, invited_by, expires_at)
      VALUES (${a.org.id}, ${a.actor.groupId}, ${email}, ${role}, decode(${tokenHash}, 'hex'), ${a.actor.userId},
              now() + make_interval(hours => ${INVITE_TTL_HOURS}))
      RETURNING id`));
    const link = `${env().APP_ORIGIN.replace(/\/$/, '')}/invite/${token}`;
    const body = [
      'Hi,', '',
      `${a.actor.name} has invited you to ${a.org.name} on Signal, the group's email platform, as ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}.`, '',
      `Accept the invitation and choose your password: ${link}`, '',
      `The link works once and expires in ${INVITE_TTL_HOURS} hours. If you were not expecting this, you can ignore this email.`, '',
      `Signal · ${a.org.name}`,
    ].join('\n');
    // Sent by the worker through the same path as owner alerts (Test inbox in capture mode, SMTP otherwise).
    await tx.execute(sql`
      INSERT INTO notifications (organization_id, kind, to_email, subject, text_body, dedupe_key)
      VALUES (${a.org.id}, 'user_invite', ${email}, ${`[${a.org.name}] ${a.actor.name} invited you to Signal`.slice(0, 300)}, ${body}, ${`invite:${inv!.id}`})`);
    await log(tx, a, 'user.invite', 'user_invite', inv!.id, { email, role });
    return 'sent';
  });
  revalidatePath(`/b/${a.biz}/settings`);
  redirect(outcome === 'sent' ? `/b/${a.biz}/settings?done=invited` : `/b/${a.biz}/settings?error=${outcome}`);
}

export async function revokeInviteAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings');
  const id = str(form, 'invite');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/settings`);
  const problem = await withTenant(db(), a.ctx, async (tx) => {
    const [inv] = rowsOf<{ email: string; role: OrgRole }>(await tx.execute(sql`
      SELECT email, role FROM user_invites
      WHERE organization_id = ${a.org.id} AND id = ${id} AND accepted_at IS NULL AND revoked_at IS NULL FOR UPDATE`));
    if (!inv) return null;
    if (inv.role === 'owner' && !isOwnerLike(a.actor, a.org.id)) return 'owner_only';
    await tx.execute(sql`UPDATE user_invites SET revoked_at = now() WHERE organization_id = ${a.org.id} AND id = ${id}`);
    await log(tx, a, 'user.invite_revoked', 'user_invite', id, { email: inv.email, role: inv.role });
    return null;
  });
  if (problem) redirect(`/b/${a.biz}/settings?error=${problem}`);
  revalidatePath(`/b/${a.biz}/settings`);
  redirect(`/b/${a.biz}/settings?done=revoked`);
}

/** Locks the business's memberships (so two admins cannot remove the last two owners at once) and loads the target. */
async function memberChange(tx: Tx, a: Ctx, target: string): Promise<(MemberChange & { email: string }) | null> {
  await tx.execute(sql`SELECT user_id FROM memberships WHERE organization_id = ${a.org.id} ORDER BY user_id FOR UPDATE`);
  const [m] = rowsOf<{ role: OrgRole; deactivated_at: string | null; email: string; active_owners: number }>(await tx.execute(sql`
    SELECT m.role, m.deactivated_at, u.email,
           (SELECT count(*)::int FROM memberships o WHERE o.organization_id = m.organization_id AND o.role = 'owner' AND o.deactivated_at IS NULL) AS active_owners
    FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.organization_id = ${a.org.id} AND m.user_id = ${target} AND u.group_id = ${a.actor.groupId}`));
  if (!m) return null;
  return {
    actorOwnerLike: isOwnerLike(a.actor, a.org.id), actorUserId: a.actor.userId, targetUserId: target,
    from: m.role, targetActive: !m.deactivated_at, activeOwners: m.active_owners, email: m.email,
  };
}

export async function changeRoleAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings');
  const target = str(form, 'user');
  const role = str(form, 'role');
  if (!UUID.test(target) || !isOrgRole(role)) redirect(`/b/${a.biz}/settings`);
  const problem = await withTenant(db(), a.ctx, async (tx) => {
    const c = await memberChange(tx, a, target);
    if (!c) return 'not_found';
    const p = roleChangeProblem(c, role);
    if (p || c.from === role) return p;
    await tx.execute(sql`UPDATE memberships SET role = ${role} WHERE organization_id = ${a.org.id} AND user_id = ${target}`);
    await log(tx, a, 'user.role_changed', 'user', target, { email: c.email, from: c.from, to: role });
    return null;
  });
  revalidatePath(`/b/${a.biz}/settings`);
  redirect(problem ? `/b/${a.biz}/settings?error=${problem}` : `/b/${a.biz}/settings?done=role`);
}

export async function setMemberActiveAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings');
  const target = str(form, 'user');
  const activate = str(form, 'active') === '1';
  if (!UUID.test(target)) redirect(`/b/${a.biz}/settings`);
  const problem = await withTenant(db(), a.ctx, async (tx) => {
    const c = await memberChange(tx, a, target);
    if (!c) return 'not_found';
    const p = activate ? reactivateProblem(c) : deactivateProblem(c);
    if (p || c.targetActive === activate) return p;
    await tx.execute(sql`
      UPDATE memberships SET deactivated_at = ${activate ? null : new Date().toISOString()}::timestamptz
      WHERE organization_id = ${a.org.id} AND user_id = ${target}`);
    if (!activate) {
      // End every session they have, so the change takes effect at once.
      await tx.execute(sql`UPDATE sessions SET revoked_at = now() WHERE user_id = ${target} AND revoked_at IS NULL`);
    }
    await log(tx, a, activate ? 'user.reactivated' : 'user.deactivated', 'user', target, { email: c.email, role: c.from });
    return null;
  });
  revalidatePath(`/b/${a.biz}/settings`);
  redirect(problem ? `/b/${a.biz}/settings?error=${problem}` : `/b/${a.biz}/settings?done=${activate ? 'reactivated' : 'deactivated'}`);
}

// ───────────────────────── security ─────────────────────────

export async function setRequireMfaAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings/security');
  const on = str(form, 'require') === '1';
  if (on && !a.actor.mfaEnabled) redirect(`/b/${a.biz}/settings/security?error=self_mfa`);
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`UPDATE organizations SET require_mfa = ${on} WHERE id = ${a.org.id}`);
    await log(tx, a, 'org.require_mfa', 'organization', a.org.id, { require: on });
  });
  revalidatePath(`/b/${a.biz}/settings`, 'layout');
  redirect(`/b/${a.biz}/settings/security?done=${on ? 'required' : 'optional'}`);
}

// ───────────────────────── API keys ─────────────────────────

export async function createApiKeyAction(_prev: OnceState, form: FormData): Promise<OnceState> {
  const a = await orgAction(form, 'manage', 'settings/api-keys');
  const name = str(form, 'name', 120);
  const scope = str(form, 'scope');
  if (!name) return { error: 'Give the key a name, such as the system that will use it.' };
  if (scope !== 'read' && scope !== 'write') return { error: 'Choose what the key may do.' };
  const k = generateApiKey();
  await withTenant(db(), a.ctx, async (tx) => {
    const [r] = rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO api_keys (organization_id, name, prefix, key_hash, scope, created_by)
      VALUES (${a.org.id}, ${name}, ${k.prefix}, decode(${k.hash.toString('hex')}, 'hex'), ${scope}, ${a.actor.userId})
      RETURNING id`));
    await log(tx, a, 'api_key.created', 'api_key', r!.id, { name, scope, prefix: k.prefix });
  });
  revalidatePath(`/b/${a.biz}/settings/api-keys`);
  return { secret: k.key, title: `API key "${name}" created` };
}

export async function revokeApiKeyAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings/api-keys');
  const id = str(form, 'key');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/settings/api-keys`);
  await withTenant(db(), a.ctx, async (tx) => {
    const r = rowsOf<{ name: string; prefix: string }>(await tx.execute(sql`
      UPDATE api_keys SET revoked_at = now() WHERE organization_id = ${a.org.id} AND id = ${id} AND revoked_at IS NULL RETURNING name, prefix`));
    if (r[0]) await log(tx, a, 'api_key.revoked', 'api_key', id, { name: r[0].name, prefix: r[0].prefix });
  });
  revalidatePath(`/b/${a.biz}/settings/api-keys`);
  redirect(`/b/${a.biz}/settings/api-keys?done=revoked`);
}

// ───────────────────────── webhooks ─────────────────────────

const parseEvents = (form: FormData) => form.getAll('events').map(String).filter((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e));

export async function createWebhookAction(_prev: OnceState, form: FormData): Promise<OnceState> {
  const a = await orgAction(form, 'manage', 'settings/webhooks');
  const url = str(form, 'url', 2000);
  const description = str(form, 'description', 200) || null;
  const events = parseEvents(form);
  const problem = webhookUrlProblem(url, { allowPrivate: webhookAllowPrivate() });
  if (problem) return { error: problem };
  if (events.length === 0) return { error: 'Choose at least one event.' };
  const secret = newWebhookSecret();
  const id = randomUUID();
  await withTenant(db(), a.ctx, async (tx) => {
    await tx.execute(sql`
      INSERT INTO webhook_endpoints (id, organization_id, url, description, events, secret_enc, created_by)
      VALUES (${id}, ${a.org.id}, ${url}, ${description}, ${`{${events.join(',')}}`}::text[], ${encryptSecret(secret, 'webhook', id)}, ${a.actor.userId})`);
    await log(tx, a, 'webhook.created', 'webhook_endpoint', id, { url, events });
  });
  revalidatePath(`/b/${a.biz}/settings/webhooks`);
  return { secret, title: 'Endpoint added. Copy its signing secret', note: 'Use it to check the X-Signal-Signature header on each request. It is shown only now; you can rotate it later.' };
}

export async function rotateWebhookSecretAction(_prev: OnceState, form: FormData): Promise<OnceState> {
  const a = await orgAction(form, 'manage', 'settings/webhooks');
  const id = str(form, 'endpoint');
  if (!UUID.test(id)) return { error: 'Unknown endpoint.' };
  const secret = newWebhookSecret();
  const ok = await withTenant(db(), a.ctx, async (tx) => {
    const r = rowsOf(await tx.execute(sql`
      UPDATE webhook_endpoints SET secret_enc = ${encryptSecret(secret, 'webhook', id)}, secret_rotated_at = now()
      WHERE organization_id = ${a.org.id} AND id = ${id} RETURNING id`));
    if (r.length) await log(tx, a, 'webhook.secret_rotated', 'webhook_endpoint', id);
    return r.length > 0;
  });
  if (!ok) return { error: 'Unknown endpoint.' };
  revalidatePath(`/b/${a.biz}/settings/webhooks`);
  return { secret, title: 'New signing secret', note: 'The old secret stopped working now. Update your receiver. This is shown only once.' };
}

export async function toggleWebhookAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings/webhooks');
  const id = str(form, 'endpoint');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/settings/webhooks`);
  await withTenant(db(), a.ctx, async (tx) => {
    const r = rowsOf<{ active: boolean }>(await tx.execute(sql`
      UPDATE webhook_endpoints SET active = NOT active WHERE organization_id = ${a.org.id} AND id = ${id} RETURNING active`));
    if (r[0]) await log(tx, a, r[0].active ? 'webhook.enabled' : 'webhook.disabled', 'webhook_endpoint', id);
  });
  revalidatePath(`/b/${a.biz}/settings/webhooks`);
  redirect(`/b/${a.biz}/settings/webhooks`);
}

export async function deleteWebhookAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings/webhooks');
  const id = str(form, 'endpoint');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/settings/webhooks`);
  await withTenant(db(), a.ctx, async (tx) => {
    const r = rowsOf<{ url: string }>(await tx.execute(sql`
      DELETE FROM webhook_endpoints WHERE organization_id = ${a.org.id} AND id = ${id} RETURNING url`));
    if (r[0]) await log(tx, a, 'webhook.deleted', 'webhook_endpoint', id, { url: r[0].url });
  });
  revalidatePath(`/b/${a.biz}/settings/webhooks`);
  redirect(`/b/${a.biz}/settings/webhooks?done=deleted`);
}

export async function sendTestEventAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'settings/webhooks');
  const id = str(form, 'endpoint');
  if (!UUID.test(id)) redirect(`/b/${a.biz}/settings/webhooks`);
  const eventId = randomUUID();
  await withTenant(db(), a.ctx, async (tx) => {
    const payload = {
      id: eventId, type: 'test', created_at: new Date().toISOString(), business: { id: a.org.id, slug: a.org.slug },
      data: { message: `Test event sent by ${a.actor.name} from Signal. If you can read this, the endpoint works.` },
    };
    const r = rowsOf(await tx.execute(sql`
      INSERT INTO webhook_deliveries (organization_id, endpoint_id, event_id, event_type, payload)
      SELECT ${a.org.id}, e.id, ${eventId}, 'test', ${JSON.stringify(payload)}::jsonb
      FROM webhook_endpoints e WHERE e.organization_id = ${a.org.id} AND e.id = ${id}
      RETURNING id`));
    if (r.length) await log(tx, a, 'webhook.test_sent', 'webhook_endpoint', id);
  });
  revalidatePath(`/b/${a.biz}/settings/webhooks`);
  redirect(`/b/${a.biz}/settings/webhooks/${id}?done=test`);
}
