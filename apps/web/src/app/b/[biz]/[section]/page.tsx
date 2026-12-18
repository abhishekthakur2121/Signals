import { notFound } from 'next/navigation';
import { NAV } from '@/components/nav';
import { loadScope } from '@/lib/scope';

// Sections from the navigation that are not implemented yet. Shown honestly as not built,
// not as empty features.
const PLANNED: Record<string, string> = {
  businesses: 'Business settings and onboarding of new businesses.',
  reports: 'Saved reports, PDF export and cross-business comparisons.',
  deliverability: 'Deliverability dashboard with alerts, bounce and complaint trends, Postmaster data.',
  settings: 'Users, roles, retention policies and tracking settings per business.',
  audit: 'Searchable audit log (entries are already being recorded).',
};

export default async function NotBuilt({ params }: { params: Promise<{ biz: string; section: string }> }) {
  const { biz, section } = await params;
  const plan = PLANNED[section];
  const nav = NAV.find((n) => n.key === section && !n.built);
  if (!plan || !nav) notFound();
  await loadScope(biz);
  return (
    <div className="page">
      <div className="ph"><div><div className="crumb">Coming soon</div><h1>{nav.label}</h1></div></div>
      <div className="notbuilt">
        <b style={{ color: 'var(--text)' }}>Not built yet.</b> {plan}
      </div>
    </div>
  );
}
