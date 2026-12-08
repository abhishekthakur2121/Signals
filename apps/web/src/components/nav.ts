import type { IconName } from './ui';

// Shared by the client sidebar and server pages (must not live in a 'use client' module).
export interface NavItem {
  key: string;
  label: string;
  icon: IconName;
  /** Built and usable. Unbuilt sections are grouped under "Coming soon" so they never look finished. */
  built: boolean;
  /** One line shown in quick search. */
  hint: string;
}

export const NAV: readonly NavItem[] = [
  { key: 'overview', label: 'Overview', icon: 'overview', built: true, hint: 'Genuine clicks, replies and delivery at a glance' },
  { key: 'leads', label: 'Leads', icon: 'target', built: true, hint: 'CRM: scored leads, owners and follow-up' },
  { key: 'campaigns', label: 'Campaigns', icon: 'campaign', built: true, hint: 'Create, send and report on campaigns' },
  { key: 'contacts', label: 'Contacts', icon: 'contacts', built: true, hint: 'Contact list, CSV import and consent' },
  { key: 'templates', label: 'Email templates', icon: 'template', built: true, hint: 'Plain-text and HTML templates' },
  { key: 'workflows', label: 'Workflows', icon: 'flow', built: true, hint: 'Prebuilt automations: follow-ups, alerts, reminders' },
  { key: 'mail', label: 'Test inbox', icon: 'inbox', built: true, hint: 'Every email in test mode, with working links' },
  { key: 'domains', label: 'Mailboxes', icon: 'domain', built: true, hint: 'Sending mailboxes and daily limits' },
  { key: 'privacy', label: 'Privacy requests', icon: 'shield', built: true, hint: 'UK GDPR: access requests and erasure' },
  { key: 'reports', label: 'Analytics & reports', icon: 'reports', built: false, hint: 'Saved reports and PDF export' },
  { key: 'deliverability', label: 'Deliverability', icon: 'deliver', built: false, hint: 'Bounce and complaint trends' },
  { key: 'businesses', label: 'Businesses', icon: 'biz', built: false, hint: 'Business settings and onboarding' },
  { key: 'settings', label: 'Settings', icon: 'settings', built: false, hint: 'Users, roles and retention' },
  { key: 'audit', label: 'Audit logs', icon: 'audit', built: false, hint: 'Searchable audit log' },
];
