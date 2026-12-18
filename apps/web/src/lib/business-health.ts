import type { IconName } from '@/components/ui';

/**
 * Pure rules for the Businesses screens (no I/O, unit-tested): the health verdict on each
 * business card, DNS roll-up and the onboarding checklist's labels and links.
 */

export type DnsState = 'pass' | 'warn' | 'fail' | 'unknown' | 'none';
const DNS_RANK: Record<string, number> = { pass: 0, unknown: 1, warn: 2, fail: 3 };

/** Worst result across every check (SPF, DKIM, DMARC, MX) of every sending domain. 'none' = no domain yet. */
export function worstDns(statuses: string[]): DnsState {
  if (statuses.length === 0) return 'none';
  let worst = 'pass';
  for (const s of statuses) if ((DNS_RANK[s] ?? 1) > (DNS_RANK[worst] ?? 0)) worst = s in DNS_RANK ? s : 'unknown';
  return worst as DnsState;
}

export type Health = 'healthy' | 'attention' | 'critical' | 'setup' | 'archived';
export interface HealthInput {
  archived: boolean;
  onboardingDone: number;
  onboardingTotal: number;
  onboardingCompleted: boolean;
  dns: DnsState;
  mailboxesActive: number;
  autoPaused: number;
  alertsCritical: number;
  alertsWarning: number;
  delivered: number;
  complaints: number;
  hardBounces: number;
}
export interface HealthVerdict { health: Health; reasons: string[] }

export const HEALTH_LABEL: Record<Health, string> = {
  healthy: 'Healthy', attention: 'Needs attention', critical: 'Action needed', setup: 'Setting up', archived: 'Archived',
};

/** Complaint and bounce limits match the auto-pause defaults (0.3% complaints, 5% hard bounces). */
export function businessHealth(h: HealthInput): HealthVerdict {
  if (h.archived) return { health: 'archived', reasons: ['Archived: not sending. Data is kept.'] };
  const critical: string[] = [];
  const attention: string[] = [];
  if (h.alertsCritical > 0) critical.push(`${h.alertsCritical} critical deliverability alert${h.alertsCritical === 1 ? '' : 's'}`);
  if (h.dns === 'fail') critical.push('A DNS check is failing');
  if (h.autoPaused > 0) critical.push(`${h.autoPaused} auto-paused by safety limits`);
  if (h.delivered >= 50 && h.complaints / h.delivered > 0.003) critical.push('Complaint rate above 0.3%');
  if (h.delivered >= 50 && h.hardBounces / h.delivered > 0.05) critical.push('Hard bounce rate above 5%');
  if (critical.length) return { health: 'critical', reasons: critical };

  if (!h.onboardingCompleted && h.onboardingDone < h.onboardingTotal) {
    return { health: 'setup', reasons: [`Onboarding ${h.onboardingDone}/${h.onboardingTotal} done`] };
  }
  if (h.alertsWarning > 0) attention.push(`${h.alertsWarning} deliverability warning${h.alertsWarning === 1 ? '' : 's'}`);
  if (h.dns === 'warn' || h.dns === 'unknown') attention.push(h.dns === 'warn' ? 'DNS has warnings' : 'DNS not checked yet');
  if (h.dns === 'none') attention.push('No sending domain');
  if (h.mailboxesActive === 0) attention.push('No active mailbox');
  if (h.delivered >= 50 && h.complaints / h.delivered > 0.001) attention.push('Complaint rate above 0.1% target');
  if (attention.length) return { health: 'attention', reasons: attention };
  return { health: 'healthy', reasons: ['Sending normally'] };
}

export interface OnboardingStep {
  key: 'domain' | 'mailbox' | 'contacts' | 'owners' | 'workflows' | 'test_send';
  title: string;
  why: string;
  cta: string;
  icon: IconName;
  path: string;
}

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  { key: 'domain', title: 'Verify your sending domain', why: 'SPF and DKIM must pass (DMARC not failing) before inboxes trust your mail.', cta: 'Run DNS check', icon: 'deliver', path: 'deliverability' },
  { key: 'mailbox', title: 'Connect a mailbox', why: 'The address your emails come from, with a safe daily limit and warm-up.', cta: 'Add mailbox', icon: 'domain', path: 'domains' },
  { key: 'contacts', title: 'Import contacts', why: 'Upload a CSV with consent details: recipient type and lawful basis.', cta: 'Import CSV', icon: 'contacts', path: 'contacts' },
  { key: 'owners', title: 'Set lead owners', why: 'Who gets genuine leads and replies, assigned round robin.', cta: 'Add owners', icon: 'target', path: 'leads/setup' },
  { key: 'workflows', title: 'Review workflows', why: 'Choose which follow-ups and alerts run for this business.', cta: 'Review', icon: 'flow', path: 'workflows' },
  { key: 'test_send', title: 'Send a test campaign', why: 'Send to yourself first. In test mode it lands in the Test inbox.', cta: 'New campaign', icon: 'campaign', path: 'campaigns/new' },
];

export const roleName = (r: string | null | undefined) => (r ? r[0]!.toUpperCase() + r.slice(1).replace('_', ' ') : '');
