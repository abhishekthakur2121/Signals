// Drizzle mirror of migrations/0001_init.sql. The SQL migration is the source of truth
// (it also defines RLS, roles and grants); test/schema.test.ts checks the two stay in sync.
import {
  bigserial,
  boolean,
  customType,
  date,
  inet,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const groups = pgTable('groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().defaultRandom(),
  groupId: uuid('group_id').notNull(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  color: text('color').notNull(),
  openTrackingEnabled: boolean('open_tracking_enabled').notNull().default(false),
  clickTrackingEnabled: boolean('click_tracking_enabled').notNull().default(true),
  retentionMonths: integer('retention_months').notNull().default(24),
  networkDataRetentionDays: integer('network_data_retention_days').notNull().default(90),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export type GroupRole = 'group_admin' | 'group_analyst';
export type OrgRole = 'owner' | 'admin' | 'analyst' | 'member' | 'viewer';

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  groupId: uuid('group_id').notNull(),
  email: text('email').notNull(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  groupRole: text('group_role').$type<GroupRole | null>(),
  failedLogins: integer('failed_logins').notNull().default(0),
  lockedUntil: ts('locked_until'),
  disabledAt: ts('disabled_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const memberships = pgTable(
  'memberships',
  {
    userId: uuid('user_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    role: text('role').$type<OrgRole>().notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.organizationId] })],
);

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: bytea('token_hash').notNull(),
  userId: uuid('user_id').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  expiresAt: ts('expires_at').notNull(),
  revokedAt: ts('revoked_at'),
  ip: inet('ip'),
  userAgent: text('user_agent'),
});

export const loginAttempts = pgTable('login_attempts', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  emailLower: text('email_lower').notNull(),
  ip: inet('ip'),
  success: boolean('success').notNull(),
  at: ts('at').notNull().defaultNow(),
});

export const auditLog = pgTable('audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  groupId: uuid('group_id').notNull(),
  organizationId: uuid('organization_id'),
  actorUserId: uuid('actor_user_id'),
  action: text('action').notNull(),
  entityType: text('entity_type'),
  entityId: text('entity_id'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  ip: inet('ip'),
  at: ts('at').notNull().defaultNow(),
});

export type ContactStatus = 'active' | 'unsubscribed' | 'bounced' | 'complained' | 'suppressed' | 'erased';
export type RecipientType = 'corporate' | 'individual' | 'unknown';
export type LawfulBasis = 'consent' | 'legitimate_interests' | 'contract' | 'soft_opt_in';

export const contacts = pgTable('contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  email: text('email').notNull(),
  emailNormalized: text('email_normalized').notNull(),
  firstName: text('first_name'),
  lastName: text('last_name'),
  company: text('company'),
  status: text('status').$type<ContactStatus>().notNull().default('active'),
  recipientType: text('recipient_type').$type<RecipientType>().notNull().default('unknown'),
  lawfulBasis: text('lawful_basis').$type<LawfulBasis | null>(),
  consentEvidence: jsonb('consent_evidence'),
  source: text('source'),
  collectedAt: ts('collected_at'),
  privacyNoticeVersion: text('privacy_notice_version'),
  customFields: jsonb('custom_fields').$type<Record<string, string>>().notNull().default({}),
  tags: text('tags').array().notNull().default([]),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const suppressions = pgTable('suppressions', {
  id: uuid('id').primaryKey().defaultRandom(),
  groupId: uuid('group_id').notNull(),
  organizationId: uuid('organization_id'),
  emailHash: bytea('email_hash').notNull(),
  reason: text('reason')
    .$type<'unsubscribe' | 'hard_bounce' | 'complaint' | 'objection' | 'erasure' | 'manual'>()
    .notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'unknown';

export const sendingDomains = pgTable('sending_domains', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  domain: text('domain').notNull(),
  trackingDomain: text('tracking_domain'),
  spfStatus: text('spf_status').$type<CheckStatus>().notNull().default('unknown'),
  dkimStatus: text('dkim_status').$type<CheckStatus>().notNull().default('unknown'),
  dmarcStatus: text('dmarc_status').$type<CheckStatus>().notNull().default('unknown'),
  trackingStatus: text('tracking_status').$type<CheckStatus>().notNull().default('unknown'),
  reputation: text('reputation').$type<'high' | 'medium' | 'low' | 'bad' | null>(),
  dnsCheckedAt: ts('dns_checked_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const mailboxes = pgTable('mailboxes', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  domainId: uuid('domain_id').notNull(),
  address: text('address').notNull(),
  displayName: text('display_name').notNull(),
  provider: text('provider').$type<'google' | 'microsoft' | 'smtp' | 'ses'>().notNull(),
  dailyLimit: integer('daily_limit').notNull().default(30),
  status: text('status').$type<'active' | 'paused' | 'restricted' | 'disconnected'>().notNull().default('active'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const deliverabilityAlerts = pgTable('deliverability_alerts', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  severity: text('severity').$type<'info' | 'warning' | 'critical'>().notNull(),
  title: text('title').notNull(),
  target: text('target').notNull(),
  action: text('action').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  resolvedAt: ts('resolved_at'),
});

export const templates = pgTable('templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  name: text('name').notNull(),
  subject: text('subject').notNull(),
  format: text('format').$type<'multipart' | 'text' | 'html'>().notNull(),
  htmlBody: text('html_body'),
  textBody: text('text_body'),
  version: integer('version').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export type CampaignStatus = 'draft' | 'scheduled' | 'sending' | 'paused' | 'completed' | 'cancelled';

export const campaigns = pgTable('campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  name: text('name').notNull(),
  status: text('status').$type<CampaignStatus>().notNull().default('draft'),
  domainId: uuid('domain_id'),
  mailboxId: uuid('mailbox_id'),
  templateId: uuid('template_id'),
  createdBy: uuid('created_by'),
  startedAt: ts('started_at'),
  completedAt: ts('completed_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const links = pgTable('links', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  campaignId: uuid('campaign_id').notNull(),
  url: text('url').notNull(),
  label: text('label').notNull(),
  isHoneypot: boolean('is_honeypot').notNull().default(false),
});

export type MessageStatus = 'queued' | 'blocked' | 'dispatching' | 'accepted' | 'failed' | 'unknown';

export const messages = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  campaignId: uuid('campaign_id'),
  contactId: uuid('contact_id').notNull(),
  mailboxId: uuid('mailbox_id'),
  idempotencyKey: text('idempotency_key').notNull(),
  messageIdHeader: text('message_id_header').notNull(),
  status: text('status').$type<MessageStatus>().notNull().default('queued'),
  blockedReason: text('blocked_reason'),
  bounceType: text('bounce_type').$type<'hard' | 'soft' | null>(),
  scheduledFor: ts('scheduled_for'),
  acceptedAt: ts('accepted_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export type InboundType = 'reply' | 'auto_reply' | 'bounce' | 'unsubscribe' | 'complaint' | 'conversion';

export const inboundEvents = pgTable('inbound_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  messageId: uuid('message_id').notNull(),
  type: text('type').$type<InboundType>().notNull(),
  providerEventId: text('provider_event_id'),
  occurredAt: ts('occurred_at').notNull(),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const rawEvents = pgTable(
  'raw_events',
  {
    id: uuid('id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    messageId: uuid('message_id').notNull(),
    linkId: uuid('link_id'),
    type: text('type').$type<'open' | 'click'>().notNull(),
    occurredAt: ts('occurred_at').notNull(),
    ip: inet('ip'),
    userAgent: text('user_agent'),
    httpMethod: text('http_method').notNull().default('GET'),
    acceptLanguage: text('accept_language'),
    asn: integer('asn'),
    asnOrg: text('asn_org'),
    headers: jsonb('headers').$type<Record<string, string>>().notNull().default({}),
    browserCheckServed: boolean('browser_check_served').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.id, t.occurredAt] })],
);

/** Click landing-page browser checks that reported back (append-only). */
export const clickChecks = pgTable('click_checks', {
  eventId: uuid('event_id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  automationFlag: boolean('automation_flag').notNull(),
  checkedAt: ts('checked_at').notNull().defaultNow(),
});

export const engagementRulesets = pgTable('engagement_rulesets', {
  version: integer('version').primaryKey(),
  description: text('description').notNull(),
  isCurrent: boolean('is_current').notNull().default(false),
  activatedAt: ts('activated_at').notNull().defaultNow(),
});

export const eventClassifications = pgTable(
  'event_classifications',
  {
    eventId: uuid('event_id').notNull(),
    occurredAt: ts('occurred_at').notNull(),
    organizationId: uuid('organization_id').notNull(),
    messageId: uuid('message_id').notNull(),
    rulesetVersion: integer('ruleset_version').notNull(),
    class: text('class')
      .$type<'likely_human' | 'known_automated' | 'uncertain' | 'unknown' | 'machine_open'>()
      .notNull(),
    confidence: numeric('confidence', { precision: 4, scale: 3, mode: 'number' }),
    reasons: jsonb('reasons').$type<{ rule: string; weight: number | null; detail: string }[]>().notNull(),
    classifiedAt: ts('classified_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.rulesetVersion] })],
);

export const rollupCampaignDaily = pgTable(
  'rollup_campaign_daily',
  {
    organizationId: uuid('organization_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    day: date('day').notNull(),
    rulesetVersion: integer('ruleset_version').notNull(),
    attempted: integer('attempted').notNull().default(0),
    accepted: integer('accepted').notNull().default(0),
    hardBounces: integer('hard_bounces').notNull().default(0),
    softBounces: integer('soft_bounces').notNull().default(0),
    rawOpens: integer('raw_opens').notNull().default(0),
    humanOpens: integer('human_opens').notNull().default(0),
    machineOpens: integer('machine_opens').notNull().default(0),
    rawClicks: integer('raw_clicks').notNull().default(0),
    humanClicks: integer('human_clicks').notNull().default(0),
    automatedClicks: integer('automated_clicks').notNull().default(0),
    uncertainClicks: integer('uncertain_clicks').notNull().default(0),
    unknownClicks: integer('unknown_clicks').notNull().default(0),
    replies: integer('replies').notNull().default(0),
    unsubscribes: integer('unsubscribes').notNull().default(0),
    complaints: integer('complaints').notNull().default(0),
    conversions: integer('conversions').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.campaignId, t.day, t.rulesetVersion] })],
);

export const outbox = pgTable('outbox', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  topic: text('topic').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  relayedAt: ts('relayed_at'),
});
