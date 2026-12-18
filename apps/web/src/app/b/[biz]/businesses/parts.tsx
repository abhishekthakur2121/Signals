import Link from 'next/link';
import type { ReactNode } from 'react';
import { Icon, type IconName } from '@/components/ui';
import { HEALTH_LABEL, ONBOARDING_STEPS, type DnsState, type Health } from '@/lib/business-health';

/** Shared, client-safe pieces of the Businesses screens (no server-only imports). */

export function HealthPill({ health, title }: { health: Health; title?: string }) {
  return <span className={`health ${health}`} title={title}>{HEALTH_LABEL[health]}</span>;
}

const DNS_LABEL: Record<DnsState, string> = { pass: 'DNS passing', warn: 'DNS warnings', fail: 'DNS failing', unknown: 'DNS unchecked', none: 'No domain' };
export function DnsPill({ dns }: { dns: DnsState }) {
  const cls = dns === 'pass' ? 'ok' : dns === 'fail' ? 'fail' : 'warn';
  const icon: IconName = dns === 'pass' ? 'check' : dns === 'fail' ? 'x' : 'alert';
  return <span className={`pill ${cls}`}><Icon n={icon} s={11} w={2.5} />{DNS_LABEL[dns]}</span>;
}

export function Progress({ done, total, label }: { done: number; total: number; label?: string }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="progress-row">
      <div className="progress" role="progressbar" aria-valuenow={done} aria-valuemin={0} aria-valuemax={total} aria-label={label ?? 'Onboarding progress'}>
        <i style={{ width: `${pct}%` }} />
      </div>
      <span className="faint num">{done}/{total}</span>
    </div>
  );
}

/** The onboarding checklist. Items tick themselves from real data; each links to where it is done. */
export function OnboardingChecklist({ slug, items, done, total, extra }: {
  slug: string; items: { key: string; done: boolean }[]; done: number; total: number; extra?: Partial<Record<string, ReactNode>>;
}) {
  const next = ONBOARDING_STEPS.find((s) => !items.find((i) => i.key === s.key)?.done);
  return (
    <section className="card onb-card" aria-labelledby="onb-title">
      <div className="card-h">
        <div>
          <h3 id="onb-title">Get this business ready to send</h3>
          <div className="faint" style={{ fontSize: 11.5 }}>Each step ticks itself as soon as it is done. This checklist stays here until everything is complete.</div>
        </div>
        <div style={{ minWidth: 160 }}><Progress done={done} total={total} /></div>
      </div>
      <div className="card-b">
        <ol className="onb">
          {ONBOARDING_STEPS.map((s, i) => {
            const ok = !!items.find((x) => x.key === s.key)?.done;
            return (
              <li key={s.key} className={`onb-i${ok ? ' done' : ''}${next?.key === s.key ? ' next' : ''}`}>
                <span className="ck" aria-hidden="true">{ok ? <Icon n="check" s={14} w={2.6} /> : <span className="num">{i + 1}</span>}</span>
                <div style={{ minWidth: 0 }}>
                  <h4>{s.title}{ok && <span className="sr-only"> (done)</span>}</h4>
                  <p>{s.why}</p>
                  <div className="onb-act">
                    <Link className={`btn${!ok && next?.key === s.key ? ' primary' : ''}`} href={`/b/${slug}/${s.path}`}>
                      <Icon n={s.icon} s={13} />{ok ? 'Open' : s.cta}
                    </Link>
                    {!ok && extra?.[s.key]}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'good' | 'warn' | 'bad' }) {
  return (
    <div className="kpi">
      <div className="kpi-l">{label}</div>
      <div className="kpi-v" style={tone ? { color: tone === 'good' ? 'var(--human)' : tone === 'warn' ? 'var(--unc)' : 'var(--crit)' } : undefined}>{value}</div>
      {sub && <div className="kpi-s">{sub}</div>}
    </div>
  );
}
