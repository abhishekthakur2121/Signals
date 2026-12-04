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
  { key: 'campaigns', label: 'Campaigns', icon: 'campaign', built: true, hint: 'Campaign reports and who clicked' },
  { key: 'privacy', label: 'Privacy requests', icon: 'shield', built: true, hint: 'UK GDPR: access requests and erasure' },
  { key: 'contacts', label: 'Contacts', icon: 'contacts', built: false, hint: 'Contact list and imports' },
  { key: 'templates', label: 'Email templates', icon: 'template', built: false, hint: 'HTML and plain-text templates' },
  { key: 'workflows', label: 'Workflow automation', icon: 'flow', built: false, hint: 'Visual workflow builder' },
  { key: 'reports', label: 'Analytics & reports', icon: 'reports', built: false, hint: 'Saved reports and PDF export' },
  { key: 'domains', label: 'Domains & mailboxes', icon: 'domain', built: false, hint: 'DNS checks and warm-up' },
  { key: 'deliverability', label: 'Deliverability', icon: 'deliver', built: false, hint: 'Bounce and complaint trends' },
  { key: 'businesses', label: 'Businesses', icon: 'biz', built: false, hint: 'Business settings and onboarding' },
  { key: 'settings', label: 'Settings', icon: 'settings', built: false, hint: 'Users, roles and retention' },
  { key: 'audit', label: 'Audit logs', icon: 'audit', built: false, hint: 'Searchable audit log' },
];
