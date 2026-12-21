import Link from 'next/link';
import type { ReactNode } from 'react';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import type { BusinessRef } from '@/lib/auth/actor';
import { FORBIDDEN } from '@/lib/org';

const TABS = [
  { key: '', label: 'Users' },
  { key: 'security', label: 'Security' },
  { key: 'api-keys', label: 'API keys' },
  { key: 'webhooks', label: 'Webhooks' },
] as const;
export type SettingsTab = (typeof TABS)[number]['key'];

export function SettingsHeader({ biz, org, tab, title }: { biz: string; org: BusinessRef; tab: SettingsTab; title?: string }) {
  return (
    <>
      <div className="ph"><div>
        <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} />Settings</div>
        <h1>{title ?? 'Settings'}</h1>
      </div></div>
      <div className="filters" role="tablist" aria-label="Settings sections">
        {TABS.map((t) => (
          <Link key={t.key} role="tab" aria-selected={tab === t.key} className={`chip ${tab === t.key ? 'on' : ''}`}
            href={`/b/${biz}/settings${t.key ? `/${t.key}` : ''}`}>{t.label}</Link>
        ))}
      </div>
    </>
  );
}

/** Group view: settings are per business, so ask which one. */
export function ChooseBusiness({ businesses, path }: { businesses: BusinessRef[]; path: string }) {
  return (
    <div className="page"><div className="ph"><div><div className="crumb">All businesses</div><h1>Settings</h1></div></div>
      <Card title="Choose a business" sub="Users, security, API keys and webhooks are set per business.">
        <div className="filters">{businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/${path}`}><BizDot color={b.color} />{b.name}</Link>)}</div>
      </Card></div>
  );
}

export function NeedsManage({ children }: { children?: ReactNode }) {
  return (
    <div className="card"><Empty icon="lock" title="Owner or Admin role needed" body={<>{FORBIDDEN} {children}</>} /></div>
  );
}

export function Notice({ done, error, doneText, errorText }: { done?: string; error?: string; doneText: Record<string, string>; errorText: Record<string, string> }) {
  return (
    <>
      {done && doneText[done] && <div className="banner ok"><Icon n="check" s={14} /><span>{doneText[done]}</span></div>}
      {error && errorText[error] && <div className="banner warn" role="alert"><Icon n="alert" s={14} /><span>{errorText[error]}</span></div>}
    </>
  );
}
