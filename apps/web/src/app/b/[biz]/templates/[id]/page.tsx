import Link from 'next/link';
import { redirect } from 'next/navigation';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { ago, FORBIDDEN, UUID } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { getTemplate, htmlToPreview, previewText, unknownPlaceholders } from '@/lib/templates';
import { updateTemplateAction } from '../actions';
import { PlaceholderHelp, TEMPLATE_ERR, TemplateForm } from '../editor';

// Fictional sample person, so the preview never shows a real contact's data.
const SAMPLE = { first_name: 'Alex', last_name: 'Morgan', company: 'Example Ltd', email: 'alex.morgan@example.com' };

export default async function TemplatePage({ params, searchParams }: { params: Promise<{ biz: string; id: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz, id } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') redirect(`/b/${biz}/templates`);
  const org = s.scope.org;
  if (!can(s.actor, org.id, 'view_aggregates')) return <div className="page"><div className="card"><Empty icon="lock" title="No access" body={FORBIDDEN} /></div></div>;
  const t = UUID.test(id) ? await getTemplate(s.ctx, org.id, id) : null;
  if (!t) return <div className="page"><div className="card"><Empty icon="template" title="Template not found" body={<Link href={`/b/${biz}/templates`}>Back to templates</Link>} /></div></div>;
  const canEdit = can(s.actor, org.id, 'edit');
  const body = t.format === 'html' ? htmlToPreview(t.htmlBody ?? '') : t.textBody ?? '';
  const unknown = unknownPlaceholders(t.subject, t.textBody, t.htmlBody);

  return (
    <div className="page">
      <div className="ph"><div>
        <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} /><Link href={`/b/${biz}/templates`}>Templates</Link><Icon n="chevR" s={12} />{t.name}</div>
        <h1>{t.name}</h1>
        <div className="faint" style={{ fontSize: 12 }}>Version {t.version} · changed {ago(t.updatedAt)}</div>
      </div></div>
      {sp.done === 'created' && <div className="banner ok"><Icon n="check" s={14} /><span>Template created. Pick it when you create a campaign.</span></div>}
      {sp.done === 'saved' && <div className="banner ok"><Icon n="check" s={14} /><span>Saved as version {t.version}.</span></div>}
      {sp.error && TEMPLATE_ERR[sp.error] && <div className="banner warn"><Icon n="alert" s={14} /><span>{TEMPLATE_ERR[sp.error]}</span></div>}
      {t.campaigns > 0 && (
        <div className="banner info"><Icon n="info" s={14} />
          <span>{t.campaigns === 1 ? 'A campaign uses' : `${t.campaigns} campaigns use`} this template. Emails not yet sent use your latest saved version, but links added after a campaign started are not tracked.</span></div>
      )}
      {unknown.length > 0 && (
        <div className="banner warn"><Icon n="alert" s={14} />
          <span>Unknown placeholder{unknown.length > 1 ? 's' : ''}: {unknown.map((u) => `{{${u}}}`).join(', ')}. These are sent blank. See the list below.</span></div>
      )}

      <div className="card" style={{ padding: 18 }}><TemplateForm biz={biz} action={updateTemplateAction} t={t} canEdit={canEdit} /></div>

      <Card title="Preview" sub={`As ${SAMPLE.first_name} ${SAMPLE.last_name} at ${SAMPLE.company} would see it (a made-up sample person). Tracking, the unsubscribe line and the hidden trap link are added when sending.`}>
        <div style={{ fontSize: 13, marginBottom: 8 }}><span className="faint">Subject: </span><b>{previewText(t.subject, SAMPLE, org.name)}</b></div>
        <pre className="pre" style={{ whiteSpace: 'pre-wrap' }}>{previewText(body, SAMPLE, org.name)}</pre>
      </Card>
      <PlaceholderHelp />
    </div>
  );
}
