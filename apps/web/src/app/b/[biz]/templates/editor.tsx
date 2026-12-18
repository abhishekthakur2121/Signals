import { Card, Icon } from '@/components/ui';
import { FORBIDDEN } from '@/lib/org';
import { FORMAT_LABEL, FORMATS, PLACEHOLDERS, type TemplateRow } from '@/lib/templates';

export const TEMPLATE_ERR: Record<string, string> = {
  name: 'Give the template a name.',
  subject: 'Write a subject line.',
  format: 'Choose a format.',
  size: 'The email body is too long (200,000 characters at most).',
  text: 'This format needs a plain-text version. Write it in the "Plain text" box.',
  html: 'This format needs an HTML version. Paste it in the "HTML" box.',
  stale: 'Someone else saved this template while you were editing. Your changes were not saved: reload and try again.',
  notfound: 'That template was not found.',
  forbidden: FORBIDDEN,
};

/** Shared create/edit form. Plain server-rendered form: no client JavaScript needed. */
export function TemplateForm({ biz, action, t, canEdit }: { biz: string; action: (f: FormData) => Promise<void>; t?: TemplateRow; canEdit: boolean }) {
  return (
    <form action={action} className="form-grid">
      <input type="hidden" name="biz" value={biz} />
      {t && <input type="hidden" name="template" value={t.id} />}
      {t && <input type="hidden" name="version" value={t.version} />}
      <fieldset disabled={!canEdit} style={{ display: 'contents' }}>
        <label className="field"><span>Name (only your team sees this)</span><input className="input" name="name" required maxLength={120} defaultValue={t?.name} placeholder="First touch: operations leaders" /></label>
        <label className="field"><span>Format</span>
          <select className="input" name="format" defaultValue={t?.format ?? 'text'}>
            {FORMATS.map((f) => <option key={f} value={f}>{FORMAT_LABEL[f]}</option>)}
          </select>
          <small>Plain text reads like a personal email and lands in the inbox more often. Signal adds a simple HTML copy so the hidden bot-trap link still works.</small></label>
        <label className="field wide"><span>Subject</span><input className="input" name="subject" required maxLength={250} defaultValue={t?.subject} placeholder="Quick question, {{first_name|there}}" /></label>
        <label className="field wide"><span>Plain text</span>
          <textarea className="input" name="text_body" rows={14} defaultValue={t?.textBody ?? ''} placeholder={'Hi {{first_name|there}},\n\n…\n\n{{sender_name}}'} />
          <small>Used by "Plain text" and "Plain text + HTML". Links are tracked automatically; an unsubscribe line is added for you.</small></label>
        <label className="field wide"><span>HTML</span>
          <textarea className="input mono" name="html_body" rows={10} defaultValue={t?.htmlBody ?? ''} placeholder="<p>Hi {{first_name|there}},</p>" />
          <small>Used by "HTML only" and "Plain text + HTML". Leave empty for plain text.</small></label>
        {canEdit && (
          <div className="form-actions field wide">
            <button className="btn primary" type="submit"><Icon n="check" s={14} />{t ? 'Save changes' : 'Create template'}</button>
          </div>
        )}
      </fieldset>
    </form>
  );
}

export function PlaceholderHelp() {
  return (
    <Card title="Personalisation" sub="Type these anywhere in the subject or body.">
      <table className="t">
        <tbody>{PLACEHOLDERS.map((p) => <tr key={p.key}><td><code>{p.key}</code></td><td className="faint">{p.meaning}</td></tr>)}</tbody>
      </table>
      <p className="faint" style={{ fontSize: 12, marginTop: 10 }}>Add a fallback after a bar, as in <code>{'{{company|your team}}'}</code>. A missing value with no fallback is left blank.</p>
    </Card>
  );
}
