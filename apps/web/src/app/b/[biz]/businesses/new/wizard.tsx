'use client';

import { useActionState, useEffect, useMemo, useState } from 'react';
import { BizMark, Icon } from '@/components/ui';
import { createBusinessAction, type FormState } from '../actions';
import { ColorField, Field, Notice, SlugField, useFields, type Lists } from '../forms';

const STEPS = [
  { key: 'basics', label: 'Basics', fields: ['name', 'slug', 'color', 'industry', 'timezone', 'country', 'currency', 'website'] },
  { key: 'compliance', label: 'Compliance', fields: ['retentionMonths', 'networkDataRetentionDays'] },
  { key: 'team', label: 'Team', fields: ['members'] },
  { key: 'review', label: 'Review', fields: [] },
] as const;
const ROLES = [
  { value: '', label: 'No access' }, { value: 'owner', label: 'Owner' }, { value: 'admin', label: 'Admin' },
  { value: 'analyst', label: 'Analyst' }, { value: 'member', label: 'Member' }, { value: 'viewer', label: 'Viewer' },
];

function slugify(name: string) {
  return name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41).replace(/-+$/, '');
}

export function Wizard({ lists, people, roleInfo, defaultTimezone }: {
  lists: Lists; people: { id: string; name: string; email: string; businesses: number }[]; roleInfo: Record<string, string>; defaultTimezone: string;
}) {
  const [state, action, pending] = useActionState<FormState, FormData>(createBusinessAction, {});
  const [step, setStep] = useState(0);
  const [slugTouched, setSlugTouched] = useState(false);
  const { v, set, bind } = useFields({
    name: '', slug: '', color: lists.swatches[0] ?? '#3B6FD8', industry: '', timezone: defaultTimezone, country: 'GB', currency: 'GBP', website: '',
    retentionMonths: '24', networkDataRetentionDays: '90',
  });
  const [flags, setFlags] = useState({ clickTracking: true, openTracking: false, autoPause: true, requireMfa: false });
  const [team, setTeam] = useState<Record<string, string>>({});
  const [who, setWho] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const e = { ...local, ...state.errors };

  // Server errors: jump back to the first step that has one.
  useEffect(() => {
    if (!state.errors) return;
    const i = STEPS.findIndex((s) => s.fields.some((f) => state.errors?.[f]));
    if (i >= 0) setStep(i);
  }, [state]);

  const checkStep = (i: number): boolean => {
    const errs: Record<string, string> = {};
    if (i === 0) {
      if (!v.name.trim()) errs.name = 'Enter the business name.';
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(v.slug)) errs.slug = '2–41 characters: lowercase letters, numbers and dashes.';
      if (!/^#[0-9A-Fa-f]{6}$/.test(v.color)) errs.color = 'Choose a colour such as #3B6FD8.';
      if (!v.industry) errs.industry = 'Choose an industry.';
    }
    if (i === 1) {
      const m = Number(v.retentionMonths), d = Number(v.networkDataRetentionDays);
      if (!Number.isInteger(m) || m < 1 || m > 120) errs.retentionMonths = 'Between 1 and 120 months.';
      if (!Number.isInteger(d) || d < 1 || d > 3650) errs.networkDataRetentionDays = 'Between 1 and 3650 days.';
    }
    setLocal(errs);
    return Object.keys(errs).length === 0;
  };
  const go = (to: number) => {
    if (to > step) { for (let i = step; i < to; i++) if (!checkStep(i)) { setStep(i); return; } }
    setLocal({});
    setStep(to);
    window.scrollTo?.({ top: 0, behavior: 'smooth' });
  };

  const shownPeople = useMemo(() => {
    const t = who.toLowerCase().trim();
    return t ? people.filter((p) => `${p.name} ${p.email}`.toLowerCase().includes(t)) : people;
  }, [people, who]);
  const added = people.filter((p) => team[p.id]);
  const country = lists.countries.find((c) => c.code === v.country)?.name ?? v.country;

  return (
    <form action={action} className="wizard" noValidate onKeyDown={(ev) => {
      // Enter in a text field moves to the next step instead of submitting early.
      if (ev.key === 'Enter' && step < 3 && (ev.target as HTMLElement).tagName === 'INPUT') { ev.preventDefault(); go(step + 1); }
    }}>
      <ol className="wiz-steps" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li key={s.key} className={i === step ? 'on' : i < step ? 'done' : ''}>
            <button type="button" onClick={() => go(i)} aria-current={i === step ? 'step' : undefined}>
              <span className="n">{i < step ? <Icon n="check" s={12} w={2.6} /> : i + 1}</span><span className="l">{s.label}</span>
            </button>
          </li>
        ))}
      </ol>
      <Notice state={state} />

      {/* Step 1: basics */}
      <section className="card" hidden={step !== 0} aria-labelledby="wz-1">
        <div className="card-h"><div><h3 id="wz-1">The basics</h3><div className="faint" style={{ fontSize: 11.5 }}>You can change all of this later in the business profile.</div></div>
          <div className="brand-preview"><BizMark b={{ name: v.name || '?', color: /^#[0-9A-Fa-f]{6}$/.test(v.color) ? v.color : '#4A5568' }} s={40} /><b className="ell">{v.name || 'New business'}</b></div>
        </div>
        <div className="card-b form-grid">
          <Field label="Business name" k="name" errors={e}>
            <input {...bind('name', e)} maxLength={80} autoFocus placeholder="e.g. Phacilitate"
              onChange={(x) => { set('name', x.target.value); if (!slugTouched) set('slug', slugify(x.target.value)); }} />
          </Field>
          <SlugField value={v.slug} onChange={(x) => { setSlugTouched(true); set('slug', x); }} own={null} error={e.slug} />
          <Field label="Industry" k="industry" errors={e}>
            <select {...bind('industry', e)}><option value="">Choose…</option>{lists.industries.map((i) => <option key={i} value={i}>{i}</option>)}</select>
          </Field>
          <Field label="Website" k="website" errors={e} hint="Optional"><input {...bind('website', e)} inputMode="url" placeholder="https://example.com" maxLength={300} /></Field>
          <Field label="Country" k="country" errors={e}>
            <select {...bind('country', e)}>{lists.countries.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}</select>
          </Field>
          <Field label="Time zone" k="timezone" errors={e} hint="Default for send windows">
            <select {...bind('timezone', e)}>{lists.timeZones.map((t) => <option key={t} value={t}>{t}</option>)}</select>
          </Field>
          <Field label="Default currency" k="currency" errors={e}>
            <select {...bind('currency', e)}>{lists.currencies.map((c) => <option key={c} value={c}>{c}</option>)}</select>
          </Field>
          <div className="field wide"><ColorField value={v.color} onChange={(x) => set('color', x)} swatches={lists.swatches} error={e.color} /></div>
        </div>
      </section>

      {/* Step 2: compliance */}
      <section className="card" hidden={step !== 1} aria-labelledby="wz-2">
        <div className="card-h"><div><h3 id="wz-2">Compliance defaults</h3><div className="faint" style={{ fontSize: 11.5 }}>Safe, UK GDPR and PECR-friendly defaults are already chosen.</div></div></div>
        <div className="setting-list">
          {([
            ['clickTracking', 'Click tracking', 'Tells genuine clicks from scanners and bots. Needed for click-based leads and workflows.'],
            ['openTracking', 'Open tracking', 'A 1-pixel image. Off by default: under PECR it needs to be covered by your privacy notice.'],
            ['autoPause', 'Auto-pause on high bounces, complaints or unsubscribes', 'Strongly recommended. Protects the reputation of every business in the group.'],
            ['requireMfa', 'Require two-factor login', 'Everyone who opens this business must use an authenticator app.'],
          ] as const).map(([k, title, why]) => (
            <label key={k} className="setting">
              <div><b>{title}</b><p>{why}</p></div>
              <input type="checkbox" className="switch" name={k} checked={flags[k]} onChange={(x) => setFlags((f) => ({ ...f, [k]: x.target.checked }))} />
            </label>
          ))}
        </div>
        <div className="card-b form-grid">
          <Field label="Keep engagement data for (months)" k="retentionMonths" errors={e} hint="1–120. Default 24.">
            <input {...bind('retentionMonths', e)} type="number" min={1} max={120} inputMode="numeric" />
          </Field>
          <Field label="Keep IP addresses and browser details for (days)" k="networkDataRetentionDays" errors={e} hint="1–3650. Default 90.">
            <input {...bind('networkDataRetentionDays', e)} type="number" min={1} max={3650} inputMode="numeric" />
          </Field>
        </div>
      </section>

      {/* Step 3: team */}
      <section className="card" hidden={step !== 2} aria-labelledby="wz-3">
        <div className="card-h"><div><h3 id="wz-3">Who can open it?</h3><div className="faint" style={{ fontSize: 11.5 }}>Add people already in the group. Group admins and analysts can open every business anyway. Invite new people later from Settings → Users.</div></div>
          <div className="list-search"><input className="input" type="search" value={who} onChange={(x) => setWho(x.target.value)} placeholder="Find a person" aria-label="Find a person" /></div>
        </div>
        {e.members && <div className="card-b" style={{ paddingBottom: 0 }}><small className="field-err" role="alert">{e.members}</small></div>}
        {people.length === 0 ? <div className="card-b faint">There are no business users in the group yet. You can invite people after creating the business.</div> : (
          <div className="people">
            {shownPeople.map((p) => (
              <div key={p.id} className={`person${team[p.id] ? ' on' : ''}`}>
                <span className="avatar">{p.name.split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase()}</span>
                <div style={{ minWidth: 0, flex: 1 }}><div className="ell" style={{ fontWeight: 500 }}>{p.name}</div>
                  <div className="faint ell" style={{ fontSize: 11 }}>{p.email} · {p.businesses} business{p.businesses === 1 ? '' : 'es'}</div></div>
                <select className="input" name={`member:${p.id}`} value={team[p.id] ?? ''} aria-label={`Role for ${p.name}`}
                  title={team[p.id] ? roleInfo[team[p.id]!] : undefined}
                  onChange={(x) => setTeam((t) => ({ ...t, [p.id]: x.target.value }))}>
                  {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
              </div>
            ))}
            {shownPeople.length === 0 && <div className="card-b faint">Nobody matches.</div>}
          </div>
        )}
      </section>

      {/* Step 4: review */}
      <section className="card" hidden={step !== 3} aria-labelledby="wz-4">
        <div className="card-h"><div><h3 id="wz-4">Review and create</h3><div className="faint" style={{ fontSize: 11.5 }}>Everything below is created together, or nothing is.</div></div></div>
        <div className="card-b review">
          <div className="review-id">
            <BizMark b={{ name: v.name || '?', color: /^#[0-9A-Fa-f]{6}$/.test(v.color) ? v.color : '#4A5568' }} s={48} />
            <div><b style={{ fontSize: 16 }}>{v.name || '—'}</b><div className="faint mono">/b/{v.slug || '—'}</div></div>
          </div>
          <dl className="kv">
            <dt>Industry</dt><dd>{v.industry || '—'}</dd>
            <dt>Location</dt><dd>{country} · {v.timezone} · {v.currency}</dd>
            {v.website && <><dt>Website</dt><dd>{v.website}</dd></>}
            <dt>Tracking</dt><dd>Clicks {flags.clickTracking ? 'on' : 'off'} · opens {flags.openTracking ? 'on' : 'off'}</dd>
            <dt>Safety</dt><dd>Auto-pause {flags.autoPause ? 'on' : 'off'} · two-factor {flags.requireMfa ? 'required' : 'optional'}</dd>
            <dt>Retention</dt><dd>{v.retentionMonths} months · network data {v.networkDataRetentionDays} days</dd>
            <dt>Team</dt><dd>{added.length ? added.map((p) => `${p.name} (${team[p.id]})`).join(', ') : 'Group users only'}</dd>
          </dl>
          <div className="banner info"><Icon n="info" s={14} />
            <span>Signal also creates the business profile, its deliverability settings, the 9 prebuilt workflows (the unsubscribe rule is locked on) and a website enquiry form. Then a checklist walks you through domain, mailbox, contacts, lead owners, workflows and a test send.</span>
          </div>
        </div>
      </section>

      <div className="form-actions wiz-nav">
        {step > 0 && <button type="button" className="btn" onClick={() => go(step - 1)}>Back</button>}
        {step < 3 && <button type="button" className="btn primary" onClick={() => go(step + 1)}>Continue<Icon n="chevR" s={14} /></button>}
        {step === 3 && <button type="submit" className="btn primary" disabled={pending}><Icon n="plus" s={14} />{pending ? 'Creating…' : 'Create business'}</button>}
        <span className="faint" style={{ fontSize: 12, marginLeft: 'auto' }}>Step {step + 1} of {STEPS.length}</span>
      </div>
    </form>
  );
}
