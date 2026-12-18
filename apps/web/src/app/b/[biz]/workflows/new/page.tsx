import { flattenSteps, STEP_TEXT, WORKFLOW_TEMPLATES } from '@signal/db';
import Link from 'next/link';
import { BizDot, Card, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { createWorkflowAction } from '../custom-actions';

/** "Create workflow": a blank canvas or a template from the gallery (defined in code, so every business gets them). */
export default async function NewWorkflowPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ template?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">Workflows</div><h1>Create workflow</h1></div></div>
        <Card title="Choose a business" sub="Workflows belong to one business.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/workflows/new`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  const manage = can(s.actor, org.id, 'manage');
  const picked = WORKFLOW_TEMPLATES.find((t) => t.key === sp.template) ?? null;

  return (
    <div className="page">
      <div className="ph"><div>
        <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} /><Link href={`/b/${biz}/workflows`}>Workflows</Link><Icon n="chevR" s={12} />New</div>
        <h1>Create workflow</h1>
      </div></div>
      {(!manage || sp.error === 'forbidden') && <div className="banner warn"><Icon n="lock" s={14} /><span>{FORBIDDEN}</span></div>}
      <p className="muted" style={{ margin: 0, maxWidth: 720 }}>
        Pick a starting point. Everything can be changed in the builder, and nothing runs until you review it and turn it on.
      </p>
      <form action={createWorkflowAction} className="stack" style={{ gap: 16 }}>
        <input type="hidden" name="biz" value={biz} />
        <div className="wf-gallery">
          <label className={`wf-tpl ${!picked ? 'on' : ''}`}>
            <b><input type="radio" name="template" value="" defaultChecked={!picked} />Blank workflow</b>
            <span>Start with just a trigger and build your own steps.</span>
          </label>
          {WORKFLOW_TEMPLATES.map((t) => {
            const steps = flattenSteps(t.build().steps);
            const kinds = [...new Set(steps.map((x) => STEP_TEXT[x.type].label))];
            return (
              <label key={t.key} className={`wf-tpl ${picked?.key === t.key ? 'on' : ''}`}>
                <b><input type="radio" name="template" value={t.key} defaultChecked={picked?.key === t.key} />{t.name}{t.folder && <span className="tag">{t.folder}</span>}</b>
                <span>{t.description}</span>
                <span className="wf-tpl-steps">{steps.length} steps: {kinds.map((k) => <i key={k}>{k}</i>)}</span>
              </label>
            );
          })}
        </div>
        <Card title="Name it">
          <div className="form-grid">
            <label className="field"><span>Workflow name</span><input className="input" name="name" maxLength={120} placeholder={picked?.name ?? 'Leave empty to use the template name'} /></label>
            <label className="field"><span>Folder (optional)</span><input className="input" name="folder" maxLength={60} placeholder={picked?.folder ?? 'e.g. Pharmacy, Global'} /></label>
          </div>
          <div className="form-actions">
            <button className="btn primary lg" type="submit" disabled={!manage}><Icon n="plus" s={14} />Create and open the builder</button>
            <Link className="btn lg" href={`/b/${biz}/workflows`}>Cancel</Link>
          </div>
          <p className="faint" style={{ fontSize: 12, marginBottom: 0 }}>Email steps are set to send from your first mailbox; you can change this in each step.</p>
        </Card>
      </form>
    </div>
  );
}
