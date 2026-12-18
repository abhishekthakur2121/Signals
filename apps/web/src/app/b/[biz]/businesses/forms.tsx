'use client';

import { useActionState, useEffect, useRef, useState, type ReactNode, type SelectHTMLAttributes } from 'react';
import { BizMark, Icon } from '@/components/ui';
import {
  archiveAction, checkSlugAction, saveComplianceAction, saveProfileAction, uploadLogoAction, type FormState,
} from './actions';

// ───────────────────────── small building blocks ─────────────────────────

export interface Lists {
  industries: readonly string[];
  employeeRanges: readonly string[];
  currencies: readonly string[];
  countries: readonly { code: string; name: string }[];
  timeZones: readonly string[];
  swatches: readonly string[];
}

export function FieldErr({ e, id }: { e?: string; id?: string }) {
  return e ? <small className="field-err" id={id} role="alert">{e}</small> : null;
}

export function Notice({ state }: { state: FormState }) {
  if (state.error) return <div className="banner warn" role="alert"><Icon n="alert" s={14} /><span>{state.error}</span></div>;
  if (state.errors && Object.keys(state.errors).length) {
    return <div className="banner warn" role="alert"><Icon n="alert" s={14} /><span>Please fix the highlighted {Object.keys(state.errors).length === 1 ? 'field' : 'fields'}.</span></div>;
  }
  if (state.ok) return <div className="banner ok" role="status"><Icon n="check" s={14} /><span>{state.ok}</span></div>;
  return null;
}

/** Controlled fields: values survive a failed submit (React resets uncontrolled forms after an action). */
export function useFields<T extends Record<string, string>>(initial: T) {
  const [v, setV] = useState<T>(initial);
  const set = (k: keyof T, value: string) => setV((x) => ({ ...x, [k]: value }));
  const bind = (k: keyof T & string, errors?: Record<string, string>) => ({
    name: k, id: `f-${k}`, value: v[k] ?? '',
    onChange: (e: { target: { value: string } }) => set(k, e.target.value),
    'aria-invalid': errors?.[k] ? true : undefined,
    'aria-describedby': errors?.[k] ? `e-${k}` : undefined,
    className: `input${errors?.[k] ? ' bad' : ''}`,
  });
  return { v, set, bind };
}

export function Field({ label, k, errors, hint, wide, children }: { label: string; k: string; errors?: Record<string, string>; hint?: ReactNode; wide?: boolean; children: ReactNode }) {
  return (
    <label className={`field${wide ? ' wide' : ''}`} htmlFor={`f-${k}`}>
      <span>{label}</span>
      {children}
      {errors?.[k] ? <FieldErr e={errors[k]} id={`e-${k}`} /> : hint ? <small>{hint}</small> : null}
    </label>
  );
}

/** Colour: brand swatches, a picker and the hex value. */
export function ColorField({ value, onChange, swatches, error }: { value: string; onChange: (v: string) => void; swatches: readonly string[]; error?: string }) {
  const valid = /^#[0-9A-Fa-f]{6}$/.test(value);
  return (
    <div className="field">
      <span>Brand colour</span>
      <div className="swatches" role="radiogroup" aria-label="Brand colour">
        {swatches.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={value.toUpperCase() === c} aria-label={c} title={c}
            className={`swatch${value.toUpperCase() === c ? ' on' : ''}`} style={{ background: c }} onClick={() => onChange(c)} />
        ))}
        <input type="color" aria-label="Pick any colour" className="swatch-pick" value={valid ? value : '#4A5568'} onChange={(e) => onChange(e.target.value.toUpperCase())} />
        <input name="color" className={`input mono${error ? ' bad' : ''}`} style={{ width: 96 }} value={value} maxLength={7}
          onChange={(e) => onChange(e.target.value)} aria-label="Colour hex value" aria-invalid={error ? true : undefined} />
      </div>
      <FieldErr e={error} />
    </div>
  );
}

/** Slug with a live availability check (debounced; the server re-checks on save). */
export function SlugField({ value, onChange, own, original, error }: { value: string; onChange: (v: string) => void; own: string | null; original?: string; error?: string }) {
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    const slug = value.trim().toLowerCase();
    if (!slug || slug === original) { setStatus(null); setChecking(false); return; }
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)) {
      setStatus({ ok: false, message: '2–41 characters: lowercase letters, numbers and dashes, starting with a letter or number.' });
      return;
    }
    const n = ++seq.current;
    setChecking(true);
    const t = setTimeout(() => {
      void checkSlugAction(slug, own).then((r) => { if (n === seq.current) { setStatus(r); setChecking(false); } })
        .catch(() => { if (n === seq.current) { setStatus(null); setChecking(false); } });
    }, 350);
    return () => clearTimeout(t);
  }, [value, own, original]);
  const msg = error ?? (checking ? 'Checking…' : status?.message ?? (value === original ? 'Current address' : ''));
  const bad = !!error || (status && !status.ok);
  return (
    <label className="field" htmlFor="f-slug">
      <span>Web address</span>
      <div className="slug-in">
        <span className="faint mono">/b/</span>
        <input id="f-slug" name="slug" className={`input mono${bad ? ' bad' : ''}`} value={value} maxLength={41} autoComplete="off" spellCheck={false}
          onChange={(e) => onChange(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} aria-invalid={bad ? true : undefined} aria-describedby="e-slug" />
      </div>
      <small id="e-slug" className={bad ? 'field-err' : status?.ok ? 'field-ok' : undefined} aria-live="polite">{msg}</small>
      {original && value !== original && !bad && <small>The old address keeps working: it redirects here.</small>}
    </label>
  );
}

const Select = ({ options, placeholder, ...p }: { options: readonly (string | { value: string; label: string })[]; placeholder?: string } & SelectHTMLAttributes<HTMLSelectElement>) => (
  <select {...p}>
    {placeholder !== undefined && <option value="">{placeholder}</option>}
    {options.map((o) => typeof o === 'string' ? <option key={o} value={o}>{o}</option> : <option key={o.value} value={o.value}>{o.label}</option>)}
  </select>
);

function Submit({ pending, children, disabled }: { pending: boolean; children: ReactNode; disabled?: boolean }) {
  return <button className="btn primary" type="submit" disabled={pending || disabled}>{pending ? 'Saving…' : children}</button>;
}

// ───────────────────────── profile ─────────────────────────

export interface ProfileValues extends Record<string, string> {
  name: string; slug: string; color: string; timezone: string; initials: string; website: string; industry: string; description: string;
  employeeRange: string; foundedYear: string; phone: string; linkedinUrl: string; currency: string; country: string; legalName: string;
  companyNumber: string; addressLine1: string; addressLine2: string; city: string; region: string; postalCode: string;
  senderName: string; replyTo: string; signature: string;
}

export function ProfileForm({ biz, initial, lists, logo, readOnly }: { biz: string; initial: ProfileValues; lists: Lists; logo: string | null; readOnly: boolean }) {
  const [state, action, pending] = useActionState<FormState, FormData>(saveProfileAction, {});
  const { v, set, bind } = useFields(initial);
  const e = state.errors;
  const countryName = lists.countries.find((c) => c.code === v.country)?.name ?? v.country;
  const footer = v.legalName && v.addressLine1 && v.city && v.postalCode
    ? [v.legalName, v.addressLine1, v.addressLine2, v.city, v.region, v.postalCode, countryName].filter((x) => x.trim()).join(', ')
    : null;
  return (
    <form action={action} className="stack" style={{ gap: 12 }} noValidate>
      <input type="hidden" name="biz" value={biz} />
      <Notice state={state} />
      <fieldset disabled={readOnly} className="bare">
        <div className="card">
          <div className="card-h"><div><h3>Brand</h3><div className="faint" style={{ fontSize: 11.5 }}>How this business appears across Signal.</div></div>
            <div className="brand-preview"><BizMark b={{ name: v.name || '?', color: /^#[0-9A-Fa-f]{6}$/.test(v.color) ? v.color : '#4A5568', initials: v.initials, logo }} s={40} /><b className="ell">{v.name || 'Business name'}</b></div>
          </div>
          <div className="card-b form-grid">
            <Field label="Business name" k="name" errors={e}><input {...bind('name', e)} required maxLength={80} /></Field>
            <SlugField value={v.slug} onChange={(x) => set('slug', x)} own={biz} original={initial.slug} error={e?.slug} />
            <Field label="Initials" k="initials" errors={e} hint={logo ? 'Shown if the logo is removed.' : 'Shown instead of a logo.'}>
              <input {...bind('initials', e)} maxLength={3} style={{ textTransform: 'uppercase', width: 90 }} />
            </Field>
            <div className="field wide"><ColorField value={v.color} onChange={(x) => set('color', x)} swatches={lists.swatches} error={e?.color} /></div>
          </div>
        </div>

        <div className="card">
          <div className="card-h"><div><h3>Company</h3><div className="faint" style={{ fontSize: 11.5 }}>The company record, like a CRM company profile.</div></div></div>
          <div className="card-b form-grid">
            <Field label="Website" k="website" errors={e}><input {...bind('website', e)} type="url" inputMode="url" placeholder="https://example.com" maxLength={300} /></Field>
            <Field label="Industry" k="industry" errors={e}><Select {...bind('industry', e)} options={lists.industries} placeholder="Choose…" /></Field>
            <Field label="Company size" k="employeeRange" errors={e}><Select {...bind('employeeRange', e)} options={lists.employeeRanges.map((r) => ({ value: r, label: `${r} employees` }))} placeholder="Not set" /></Field>
            <Field label="Founded" k="foundedYear" errors={e}><input {...bind('foundedYear', e)} inputMode="numeric" maxLength={4} placeholder="e.g. 2015" /></Field>
            <Field label="Phone" k="phone" errors={e}><input {...bind('phone', e)} type="tel" maxLength={40} placeholder="+44 20 7946 0000" /></Field>
            <Field label="LinkedIn page" k="linkedinUrl" errors={e}><input {...bind('linkedinUrl', e)} inputMode="url" maxLength={300} placeholder="linkedin.com/company/…" /></Field>
            <Field label="Description" k="description" errors={e} wide hint={`${v.description.length}/2000`}>
              <textarea {...bind('description', e)} rows={4} maxLength={2000} placeholder="What the business does and who it sells to." />
            </Field>
          </div>
        </div>

        <div className="card">
          <div className="card-h"><div><h3>Location and defaults</h3><div className="faint" style={{ fontSize: 11.5 }}>The time zone is also the default for send windows when a contact has none.</div></div></div>
          <div className="card-b form-grid">
            <Field label="Country" k="country" errors={e}><Select {...bind('country', e)} options={lists.countries.map((c) => ({ value: c.code, label: c.name }))} /></Field>
            <Field label="Time zone" k="timezone" errors={e}><Select {...bind('timezone', e)} options={lists.timeZones} /></Field>
            <Field label="Default currency" k="currency" errors={e}><Select {...bind('currency', e)} options={lists.currencies} /></Field>
          </div>
        </div>

        <div className="card">
          <div className="card-h"><div><h3>Legal name and postal address</h3><div className="faint" style={{ fontSize: 11.5 }}>Marketing email must identify the sender with a valid postal address. Signal adds it to the footer of every campaign email.</div></div></div>
          <div className="card-b form-grid">
            <Field label="Legal company name" k="legalName" errors={e}><input {...bind('legalName', e)} maxLength={160} placeholder="Example Trading Ltd" /></Field>
            <Field label="Company number" k="companyNumber" errors={e} hint="Optional (e.g. Companies House)"><input {...bind('companyNumber', e)} maxLength={30} /></Field>
            <Field label="Address" k="addressLine1" errors={e}><input {...bind('addressLine1', e)} maxLength={120} autoComplete="address-line1" /></Field>
            <Field label="Address line 2" k="addressLine2" errors={e}><input {...bind('addressLine2', e)} maxLength={120} autoComplete="address-line2" /></Field>
            <Field label="Town or city" k="city" errors={e}><input {...bind('city', e)} maxLength={80} autoComplete="address-level2" /></Field>
            <Field label="County / state" k="region" errors={e}><input {...bind('region', e)} maxLength={80} autoComplete="address-level1" /></Field>
            <Field label="Postcode" k="postalCode" errors={e}><input {...bind('postalCode', e)} maxLength={12} autoComplete="postal-code" style={{ textTransform: 'uppercase' }} /></Field>
            <div className="field wide">
              <span>Email footer preview</span>
              <div className="footer-preview">
                {footer ? <>{footer}<br /></> : <span className="unc">No sender address yet: add the legal name and full address.</span>}
                Don&apos;t want these emails? <u>Unsubscribe</u>
              </div>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-h"><div><h3>Sending defaults</h3><div className="faint" style={{ fontSize: 11.5 }}>Suggested for new mailboxes and templates.</div></div></div>
          <div className="card-b form-grid">
            <Field label="Default sender name" k="senderName" errors={e}><input {...bind('senderName', e)} maxLength={80} placeholder="e.g. Priya at Example" /></Field>
            <Field label="Reply-to address" k="replyTo" errors={e}><input {...bind('replyTo', e)} type="email" maxLength={320} placeholder="hello@example.com" /></Field>
            <Field label="Signature" k="signature" errors={e} wide hint="Plain text. Use it in templates as you like.">
              <textarea {...bind('signature', e)} rows={4} maxLength={2000} className={`input mono${e?.signature ? ' bad' : ''}`} />
            </Field>
          </div>
        </div>
      </fieldset>
      {!readOnly && (
        <div className="form-actions sticky-actions">
          <Submit pending={pending}>Save profile</Submit>
          <span className="faint" style={{ fontSize: 12 }}>Changes are recorded in the audit log.</span>
        </div>
      )}
    </form>
  );
}

// ───────────────────────── logo ─────────────────────────

export function LogoForm({ biz, name, color, initials, logo, removeAction }: {
  biz: string; name: string; color: string; initials: string | null; logo: string | null; removeAction: (f: FormData) => Promise<void>;
}) {
  const [state, action, pending] = useActionState<FormState, FormData>(uploadLogoAction, {});
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  return (
    <div className="logo-row">
      <BizMark b={{ name, color, initials, logo: preview ?? logo }} s={56} />
      <form action={action} className="logo-form">
        <input type="hidden" name="biz" value={biz} />
        <input className="input" type="file" name="logo" accept="image/png,image/jpeg,image/webp,image/gif" aria-label="Logo image"
          onChange={(e) => { const f = e.target.files?.[0]; setPreview(f ? URL.createObjectURL(f) : null); }} />
        <button className="btn" type="submit" disabled={pending}><Icon n="upload" s={14} />{pending ? 'Uploading…' : 'Upload logo'}</button>
        <small className="faint">PNG, JPEG, WebP or GIF, up to 256 KB. Square images look best.</small>
        <FieldErr e={state.errors?.logo ?? state.error} />
        {state.ok && <small className="field-ok">{state.ok}</small>}
      </form>
      {logo && <form action={removeAction}><input type="hidden" name="biz" value={biz} /><button className="btn ghost" type="submit">Remove logo</button></form>}
    </div>
  );
}

// ───────────────────────── compliance ─────────────────────────

export function ComplianceForm({ biz, initial, readOnly }: {
  biz: string; initial: { openTracking: boolean; clickTracking: boolean; retentionMonths: string; networkDataRetentionDays: string }; readOnly: boolean;
}) {
  const [state, action, pending] = useActionState<FormState, FormData>(saveComplianceAction, {});
  const [open, setOpen] = useState(initial.openTracking);
  const [click, setClick] = useState(initial.clickTracking);
  const { bind } = useFields({ retentionMonths: initial.retentionMonths, networkDataRetentionDays: initial.networkDataRetentionDays });
  const e = state.errors;
  return (
    <form action={action} className="stack" style={{ gap: 12 }} noValidate>
      <input type="hidden" name="biz" value={biz} />
      <Notice state={state} />
      <fieldset disabled={readOnly} className="bare">
        <div className="card">
          <div className="card-h"><div><h3>Tracking</h3><div className="faint" style={{ fontSize: 11.5 }}>What Signal measures in this business&apos;s emails.</div></div></div>
          <div className="setting-list">
            <label className="setting">
              <div><b>Click tracking</b><p>Links go through Signal so genuine clicks can be told apart from scanners and bots. Needed for genuine-click leads and the click workflows.</p></div>
              <input type="checkbox" className="switch" name="clickTracking" checked={click} onChange={(x) => setClick(x.target.checked)} />
            </label>
            <label className="setting">
              <div><b>Open tracking</b><p>Adds a 1-pixel image to emails. Under UK PECR this counts as accessing the recipient&apos;s device, so only switch it on if your privacy notice covers it. Apple Mail opens are never counted as people.</p></div>
              <input type="checkbox" className="switch" name="openTracking" checked={open} onChange={(x) => setOpen(x.target.checked)} />
            </label>
          </div>
        </div>
        <div className="card">
          <div className="card-h"><div><h3>Data retention</h3><div className="faint" style={{ fontSize: 11.5 }}>UK GDPR storage limitation: keep data only as long as needed.</div></div></div>
          <div className="card-b form-grid">
            <Field label="Keep engagement data for (months)" k="retentionMonths" errors={e} hint="1–120 months. Default 24.">
              <input {...bind('retentionMonths', e)} type="number" min={1} max={120} inputMode="numeric" />
            </Field>
            <Field label="Keep IP addresses and browser details for (days)" k="networkDataRetentionDays" errors={e} hint="1–3650 days. Default 90. Removed nightly after this.">
              <input {...bind('networkDataRetentionDays', e)} type="number" min={1} max={3650} inputMode="numeric" />
            </Field>
          </div>
        </div>
      </fieldset>
      {!readOnly && <div className="form-actions"><Submit pending={pending}>Save compliance settings</Submit></div>}
    </form>
  );
}

// ───────────────────────── archive ─────────────────────────

export function ArchiveForm({ biz, slug, name }: { biz: string; slug: string; name: string }) {
  const [state, action, pending] = useActionState<FormState, FormData>(archiveAction, {});
  const [confirm, setConfirm] = useState('');
  const [reason, setReason] = useState('');
  return (
    <form action={action} className="stack" style={{ gap: 10 }}>
      <input type="hidden" name="biz" value={biz} />
      <Notice state={state} />
      <Field label="Why? (optional, kept in the audit log)" k="reason">
        <input id="f-reason" name="reason" className="input" maxLength={300} value={reason} onChange={(x) => setReason(x.target.value)} placeholder="e.g. Brand merged into Gempro" />
      </Field>
      <Field label={`Type ${slug} to confirm`} k="confirm" errors={state.errors}>
        <input id="f-confirm" name="confirm" className={`input mono${state.errors?.confirm ? ' bad' : ''}`} value={confirm} autoComplete="off" spellCheck={false}
          onChange={(x) => setConfirm(x.target.value)} />
      </Field>
      <div className="form-actions" style={{ marginTop: 0 }}>
        <button className="btn danger" type="submit" disabled={pending || confirm.trim().toLowerCase() !== slug}>
          <Icon n="lock" s={14} />{pending ? 'Archiving…' : `Archive ${name}`}
        </button>
      </div>
    </form>
  );
}
