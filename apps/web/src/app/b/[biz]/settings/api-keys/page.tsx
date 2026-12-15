import { Card, Icon } from '@/components/ui';
import { OnceForm } from '@/components/once-form';
import { can } from '@/lib/auth/permissions';
import { env } from '@/lib/env';
import { ago, FORBIDDEN, fmtWhen } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { listApiKeys } from '@/lib/team';
import { createApiKeyAction, revokeApiKeyAction } from '../actions';
import { ChooseBusiness, NeedsManage, Notice, SettingsHeader } from '../tabs';

const DONE: Record<string, string> = { revoked: 'Key revoked. Requests using it are refused from now on.' };
const ERR: Record<string, string> = { forbidden: FORBIDDEN };

export default async function ApiKeysPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') return <ChooseBusiness businesses={s.scope.businesses} path="settings/api-keys" />;
  const org = s.scope.org;
  const header = <SettingsHeader biz={biz} org={org} tab="api-keys" title="API keys" />;
  if (!can(s.actor, org.id, 'manage')) return <div className="page">{header}<NeedsManage /></div>;
  const keys = await listApiKeys(s.ctx, org.id);
  const base = `${env().APP_ORIGIN.replace(/\/$/, '')}/api/v1`;

  return (
    <div className="page">
      {header}
      <Notice done={sp.done} error={sp.error} doneText={DONE} errorText={ERR} />

      <Card title="Create a key" sub={`A key works only for ${org.name}. It is shown once; Signal keeps only a hash of it.`}>
        <OnceForm action={createApiKeyAction} submitLabel="Create key" className="form-grid">
          <input type="hidden" name="biz" value={biz} />
          <label className="field"><span>Name</span><input className="input" name="name" required maxLength={120} placeholder="CRM sync" /></label>
          <label className="field"><span>Access</span>
            <select className="input" name="scope" defaultValue="read">
              <option value="read">Read: list leads and contacts</option>
              <option value="write">Read and write: also add contacts</option>
            </select></label>
        </OnceForm>
      </Card>

      <Card pad={false} title="Keys">
        {keys.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Name</th><th>Key starts</th><th>Access</th><th>Created</th><th>Last used</th><th /></tr></thead>
            <tbody>{keys.map((k) => (
              <tr key={k.id} style={k.revokedAt ? { opacity: 0.6 } : undefined}>
                <td style={{ fontWeight: 500 }}>{k.name}{k.revokedAt && <span className="pill warn" style={{ marginLeft: 6 }}>revoked</span>}</td>
                <td className="mono">sig_{k.prefix}_…</td>
                <td>{k.scope === 'write' ? 'Read and write' : 'Read'}</td>
                <td className="faint" title={fmtWhen(k.createdAt)}>{ago(k.createdAt)}{k.createdBy ? ` by ${k.createdBy}` : ''}</td>
                <td className="faint">{k.lastUsedAt ? ago(k.lastUsedAt) : 'Never'}</td>
                <td className="r">{!k.revokedAt && (
                  <form action={revokeApiKeyAction}><input type="hidden" name="biz" value={biz} /><input type="hidden" name="key" value={k.id} />
                    <button className="btn" type="submit">Revoke</button></form>
                )}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <div className="faint" style={{ padding: 16, fontSize: 12 }}>No keys yet.</div>}
      </Card>

      <Card title="Using the API" sub="JSON over HTTPS. Send the key in the Authorization header. Each key is rate limited (120 requests a minute by default).">
        <pre className="pre">{`# List leads (newest first; ?status=new&limit=50&cursor=…)
curl -H "Authorization: Bearer sig_…" ${base}/leads

# List contacts (?status=active&tag=prospects)
curl -H "Authorization: Bearer sig_…" ${base}/contacts

# Add a contact (read and write keys). recipient_type and lawful_basis are required.
curl -X POST -H "Authorization: Bearer sig_…" -H "Content-Type: application/json" \\
  -d '{"email":"sam@company.co.uk","first_name":"Sam","company":"Company Ltd",
       "recipient_type":"corporate","lawful_basis":"legitimate_interests","tags":["api"]}' \\
  ${base}/contacts`}</pre>
        <p className="faint" style={{ fontSize: 12, marginTop: 10 }}>
          <Icon n="info" s={12} /> The same rules as the Contacts screen apply: an existing contact only gets missing details and tags filled in,
          its opt-out status and consent evidence never change, and people who asked to be erased cannot be re-added (409).
          Pages return <code>next_cursor</code> when there is more.
        </p>
      </Card>
    </div>
  );
}
