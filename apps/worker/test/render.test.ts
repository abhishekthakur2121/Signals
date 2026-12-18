import { describe, expect, it } from 'vitest';
import { classifyInbound, replySnippet } from '../src/imap';
import { isAllowed, parseAllowlist } from '../src/mailer';
import { personalise, renderEmail, replySubject } from '../src/render';

const contact = { email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee', company: 'Corp & Co' };
const base = {
  subject: 'Quick question, {{first_name|there}}',
  contact, senderName: 'Jonathan',
  links: [
    { id: 'L1', url: 'https://a.example/pricing', isHoneypot: false },
    { id: 'L2', url: 'https://a.example/pricing/enterprise', isHoneypot: false },
    { id: 'HP', url: 'https://t.test/hp', isHoneypot: true },
  ],
  clickUrl: (id: string) => `https://t.test/c/${id}`,
  unsubscribeUrl: 'https://t.test/u/TOKEN',
  openPixelUrl: null,
};

describe('renderEmail', () => {
  it('personalises with fallbacks and escapes values in HTML', () => {
    expect(personalise('Hi {{first_name|there}} at {{company}}', contact, 'J', true)).toBe('Hi Pat at Corp &amp; Co');
    expect(personalise('Hi {{contact.first_name | default: "there"}}', { ...contact, first_name: null }, 'J', false)).toBe('Hi there');
  });

  it('rewrites only known links, exactly, keeping trailing punctuation', () => {
    const r = renderEmail({ ...base, format: 'text', text: 'See https://a.example/pricing. Or https://a.example/pricing/enterprise and https://other.example', html: null });
    expect(r.text).toContain('See https://t.test/c/L1. Or https://t.test/c/L2 and https://other.example');
    expect(r.html).toContain('href="https://t.test/c/HP"'); // plain-text templates still carry the trap link
    expect(r.subject).toBe('Quick question, Pat');
  });

  it('every HTML email carries the hidden bot-trap link and an unsubscribe link', () => {
    const r = renderEmail({ ...base, format: 'multipart', text: 'Hello {{first_name}}\n\nhttps://a.example/pricing', html: null });
    expect(r.html).toContain('href="https://t.test/c/L1"');
    expect(r.html).toContain('href="https://t.test/c/HP" aria-hidden="true" tabindex="-1" style="display:none');
    expect(r.html).toContain('https://t.test/u/TOKEN');
    expect(r.text).toContain('Unsubscribe: https://t.test/u/TOKEN');
    expect(r.headers).toEqual({ 'List-Unsubscribe': '<https://t.test/u/TOKEN>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
  });

  it('puts the footer inside <body> of a full HTML template and adds the pixel only when enabled', () => {
    const r = renderEmail({ ...base, format: 'html', text: null, html: '<html><body><a href="https://a.example/pricing">x</a></body></html>', openPixelUrl: 'https://t.test/o/X.gif' });
    expect(r.html!.indexOf('t.test/c/HP')).toBeLessThan(r.html!.indexOf('</body>'));
    expect(r.html).toContain('https://t.test/o/X.gif');
  });

  it("names the sender with the business's legal name and postal address when it is set", () => {
    const addr = 'PQP Group Ltd, 1 High St, Leeds, LS1 4AP, United Kingdom';
    const r = renderEmail({ ...base, format: 'multipart', text: 'Hello', html: '<p>Hello</p>', footerAddress: addr });
    expect(r.text).toContain(`--\n${addr}\nDon't want these emails?`);
    expect(r.html).toContain(`${addr}<br>Don't want these emails?`);
    const evil = renderEmail({ ...base, format: 'html', text: null, html: '<p>x</p>', footerAddress: '<script>x</script> Ltd' });
    expect(evil.html).toContain('&lt;script&gt;x&lt;/script&gt; Ltd');
    expect(renderEmail({ ...base, format: 'text', text: 'x', html: null }).text).toMatch(/--\nDon't want these emails\?/);
  });

  it('subject lines cannot inject headers', () => {
    const r = renderEmail({ ...base, subject: 'Hi {{first_name}}', contact: { ...contact, first_name: 'Pat\r\nBcc: x@y.z' }, format: 'text', text: 'x', html: null });
    expect(r.subject).not.toMatch(/[\r\n]/);
  });

  it('reply subjects do not stack prefixes', () => {
    expect(replySubject('Re: RE: Fwd: Hello')).toBe('Re: Hello');
  });
});

describe('test-mode safety', () => {
  it('only allowlisted addresses or domains can receive email', () => {
    const list = parseAllowlist('me@gmail.com, @nxthorizon.test');
    expect(isAllowed('ME@gmail.com', list, false)).toBe(true);
    expect(isAllowed('anyone@nxthorizon.test', list, false)).toBe(true);
    expect(isAllowed('prospect@bigcorp.com', list, false)).toBe(false);
    expect(isAllowed('prospect@bigcorp.com', [], true)).toBe(true);
  });
});

describe('reply and bounce detection', () => {
  const headers = (h: Record<string, unknown>) => new Map(Object.entries(h)) as never;
  it('a normal reply points at our Message-ID and keeps only the new text', () => {
    const i = classifyInbound({ headers: headers({}), subject: 'Re: Hello', text: 'Yes, call me Tuesday.\n\nOn Mon, 1 Dec 2026, Jonathan wrote:\n> Hello', from: { value: [{ address: 'pat@corp.test', name: '' }], html: '', text: '' }, inReplyTo: '<k1@m.a.test>', references: ['<k0@m.a.test>', '<k1@m.a.test>'], messageId: '<r1@corp.test>', date: new Date() }, '', 'x');
    expect(i.kind).toBe('reply');
    expect(i.refs[0]).toBe('<k1@m.a.test>');
    expect(i.snippet).toBe('Yes, call me Tuesday.');
  });

  it('out-of-office replies are auto replies', () => {
    const i = classifyInbound({ headers: headers({ 'auto-submitted': 'auto-replied' }), subject: 'Out of office', text: 'Away', from: { value: [{ address: 'pat@corp.test', name: '' }], html: '', text: '' }, inReplyTo: '<k1@m.a.test>', references: undefined, messageId: '<r2@corp.test>', date: new Date() }, '', 'x');
    expect(i.kind).toBe('auto_reply');
  });

  it('bounces find the original Message-ID and tell hard from soft', () => {
    const raw = 'From: MAILER-DAEMON@mx.test\r\nContent-Type: multipart/report; report-type=delivery-status\r\n\r\nStatus: 5.1.1\r\n\r\nMessage-ID: <k3@m.a.test>\r\n';
    const i = classifyInbound({ headers: headers({ 'content-type': { value: 'multipart/report', params: { 'report-type': 'delivery-status' } } }), subject: 'Undelivered', text: '', from: { value: [{ address: 'mailer-daemon@mx.test', name: '' }], html: '', text: '' }, inReplyTo: undefined, references: undefined, messageId: '<b1@mx.test>', date: new Date() }, raw, 'x');
    expect(i).toMatchObject({ kind: 'bounce', hard: true, refs: ['<k3@m.a.test>'] });
  });

  it('snippet ignores quoted text', () => {
    expect(replySnippet('> quoted only')).toBeNull();
  });
});
