import Link from 'next/link';
import { redirect } from 'next/navigation';
import { BizDot, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { createTemplateAction } from '../actions';
import { PlaceholderHelp, TEMPLATE_ERR, TemplateForm } from '../editor';

export default async function NewTemplatePage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') redirect(`/b/${biz}/templates`);
  const org = s.scope.org;
  if (!can(s.actor, org.id, 'edit')) return <div className="page"><div className="card"><Empty icon="lock" title="Your role can't create templates" body={FORBIDDEN} /></div></div>;

  return (
    <div className="page">
      <div className="ph"><div>
        <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} /><Link href={`/b/${biz}/templates`}>Templates</Link><Icon n="chevR" s={12} />New</div>
        <h1>New template</h1>
      </div></div>
      {sp.error && TEMPLATE_ERR[sp.error] && <div className="banner warn"><Icon n="alert" s={14} /><span>{TEMPLATE_ERR[sp.error]}</span></div>}
      <div className="card" style={{ padding: 18 }}><TemplateForm biz={biz} action={createTemplateAction} canEdit /></div>
      <PlaceholderHelp />
    </div>
  );
}
