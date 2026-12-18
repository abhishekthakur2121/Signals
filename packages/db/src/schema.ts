// Drizzle mirror of migrations/0001_init.sql. The SQL migration is the source of truth
// (it also defines RLS, roles and grants); test/schema.test.ts checks the two stay in sync.
import {
  bigint,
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
  smallint,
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
  /** 0009: every member must use two-factor login to open this business. */
  requireMfa: boolean('require_mfa').notNull().default(false),
  createdAt: ts('created_at').notNull().defaultNow(),
  /** 0012: who created it in the app (null for seeded/legacy businesses). */
  createdBy: uuid('created_by'),
  /** 0012: archived businesses do not send and are hidden from switchers; their data is kept. */
  archivedAt: ts('archived_at'),
  archivedBy: uuid('archived_by'),
  onboardingCompletedAt: ts('onboarding_completed_at'),
  workflowsReviewedAt: ts('workflows_reviewed_at'),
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
  /** 0009: AES-256-GCM encrypted TOTP secret (enrolment may be pending until mfaEnabledAt is set). */
  mfaSecretEnc: text('mfa_secret_enc'),
  mfaEnabledAt: ts('mfa_enabled_at'),
  /** Last accepted TOTP time step (replay protection). */
  mfaLastStep: bigint('mfa_last_step', { mode: 'number' }),
});

export const memberships = pgTable(
  'memberships',
  {
    userId: uuid('user_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    role: text('role').$type<OrgRole>().notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    deactivatedAt: ts('deactivated_at'),
    invitedBy: uuid('invited_by'),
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
  /** IANA time zone for send windows (0007). null = business default. */
  timezone: text('timezone'),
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
  // 0007_deliverability
  dkimSelector: text('dkim_selector'),
  spfInclude: text('spf_include'),
  mxStatus: text('mx_status').$type<CheckStatus>().notNull().default('unknown'),
  dnsResults: jsonb('dns_results').$type<Record<string, unknown> | null>(),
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
  // 0007_deliverability: warm-up ramp and auto-pause
  warmupStartDate: date('warmup_start_date'),
  warmupStartVolume: integer('warmup_start_volume').notNull().default(20),
  warmupGrowthPct: numeric('warmup_growth_pct', { precision: 5, scale: 2, mode: 'number' }).notNull().default(20),
  warmupTarget: integer('warmup_target'),
  pausedReason: text('paused_reason'),
  safetyResetAt: ts('safety_reset_at'),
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
  // 0007_deliverability
  source: text('source').$type<'manual' | 'auto_pause_campaign' | 'auto_pause_mailbox' | 'dns'>().notNull().default('manual'),
  campaignId: uuid('campaign_id'),
  mailboxId: uuid('mailbox_id'),
  acknowledgedBy: uuid('acknowledged_by'),
});

/** Per-business deliverability settings (0007). A missing row means all defaults. */
export const deliverabilitySettings = pgTable('deliverability_settings', {
  organizationId: uuid('organization_id').primaryKey(),
  timezone: text('timezone').notNull().default('Europe/London'),
  autoPause: boolean('auto_pause').notNull().default(true),
  minSends: integer('min_sends').notNull().default(50),
  maxBounceRate: numeric('max_bounce_rate', { precision: 6, scale: 5, mode: 'number' }).notNull().default(0.05),
  maxComplaintRate: numeric('max_complaint_rate', { precision: 6, scale: 5, mode: 'number' }).notNull().default(0.003),
  maxUnsubscribeRate: numeric('max_unsubscribe_rate', { precision: 6, scale: 5, mode: 'number' }).notNull().default(0.02),
  rollingDays: integer('rolling_days').notNull().default(7),
  alertEmail: text('alert_email'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Company profile per business (0012). The default time zone is deliverabilitySettings.timezone. */
export const businessProfiles = pgTable('business_profiles', {
  organizationId: uuid('organization_id').primaryKey(),
  initials: text('initials'),
  logo: bytea('logo'),
  logoType: text('logo_type').$type<'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'>(),
  logoUpdatedAt: ts('logo_updated_at'),
  website: text('website'),
  industry: text('industry'),
  description: text('description'),
  employeeRange: text('employee_range'),
  foundedYear: integer('founded_year'),
  phone: text('phone'),
  linkedinUrl: text('linkedin_url'),
  currency: text('currency').notNull().default('GBP'),
  country: text('country').notNull().default('GB'),
  legalName: text('legal_name'),
  companyNumber: text('company_number'),
  addressLine1: text('address_line1'),
  addressLine2: text('address_line2'),
  city: text('city'),
  region: text('region'),
  postalCode: text('postal_code'),
  senderName: text('sender_name'),
  replyTo: text('reply_to'),
  signature: text('signature'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
});

/** Old slug -> business, so links keep working after a slug change (0012). */
export const businessSlugRedirects = pgTable('business_slug_redirects', {
  oldSlug: text('old_slug').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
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
  // 0007_deliverability
  pausedReason: text('paused_reason'),
  safetyResetAt: ts('safety_reset_at'),
  sendWindow: jsonb('send_window').$type<{ days: number[]; start: string; end: string } | null>(),
  subjectVariants: text('subject_variants').array(),
  abTestPct: integer('ab_test_pct'),
  abWaitHours: integer('ab_wait_hours').notNull().default(4),
  abWinner: smallint('ab_winner'),
  abDecidedAt: ts('ab_decided_at'),
});

export const links = pgTable('links', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  /** Null for links of custom workflow emails (0010), which belong to customWorkflowId instead. */
  campaignId: uuid('campaign_id'),
  customWorkflowId: uuid('custom_workflow_id'),
  wfStepId: text('wf_step_id'),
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
  // 0006_reliability
  claimToken: uuid('claim_token'),
  handedOffAt: ts('handed_off_at'),
  retryCount: integer('retry_count').notNull().default(0),
  retriedAt: ts('retried_at'),
  /** A/B subject variant (0007). null = no test, or held until the winner is chosen. */
  abVariant: smallint('ab_variant'),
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

/**
 * Indexes added by migrations/0008_performance.sql (the SQL is the source of truth; each index is
 * justified there). Listed here so code can refer to them and test/performance.test.ts can check
 * the migration created every one. contacts_search_trgm_idx is optional (needs pg_trgm).
 */
export const PERFORMANCE_INDEXES = [
  { table: 'contacts', name: 'contacts_org_created_idx' },
  { table: 'contacts', name: 'contacts_org_status_created_idx' },
  { table: 'leads', name: 'leads_org_status_rank_idx' },
  { table: 'leads', name: 'leads_unassigned_rank_idx' },
  { table: 'leads', name: 'leads_owner_status_idx' },
  { table: 'campaigns', name: 'campaigns_org_created_id_idx' },
  { table: 'links', name: 'links_campaign_idx' },
  { table: 'messages', name: 'messages_campaign_status_idx' },
  { table: 'rollup_campaign_daily', name: 'rollup_org_ruleset_day_idx' },
  { table: 'messages', name: 'messages_queued_claim_idx' },
  { table: 'messages', name: 'messages_mailbox_day_idx' },
  { table: 'messages', name: 'messages_mailbox_created_idx' },
  { table: 'suppressions', name: 'suppressions_hash_idx' },
  { table: 'raw_events', name: 'raw_events_click_ip_idx' },
  { table: 'raw_events', name: 'raw_events_org_time_idx' },
  { table: 'raw_events', name: 'raw_events_link_idx' },
  { table: 'mail_captures', name: 'mail_captures_org_created_id_idx' },
] as const;
export const OPTIONAL_PERFORMANCE_INDEXES = [{ table: 'contacts', name: 'contacts_search_trgm_idx' }] as const;

// ───────────────────────── 0009: team and security ─────────────────────────

export const mfaRecoveryCodes = pgTable('mfa_recovery_codes', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id').notNull(),
  codeHash: bytea('code_hash').notNull(),
  usedAt: ts('used_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const mfaChallenges = pgTable('mfa_challenges', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: bytea('token_hash').notNull(),
  userId: uuid('user_id').notNull(),
  attempts: integer('attempts').notNull().default(0),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  ip: inet('ip'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const userInvites = pgTable('user_invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  groupId: uuid('group_id').notNull(),
  email: text('email').notNull(),
  role: text('role').$type<OrgRole>().notNull(),
  tokenHash: bytea('token_hash').notNull(),
  invitedBy: uuid('invited_by'),
  expiresAt: ts('expires_at').notNull(),
  acceptedAt: ts('accepted_at'),
  acceptedUserId: uuid('accepted_user_id'),
  revokedAt: ts('revoked_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export type ApiKeyScope = 'read' | 'write';

export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  keyHash: bytea('key_hash').notNull(),
  scope: text('scope').$type<ApiKeyScope>().notNull(),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  lastUsedAt: ts('last_used_at'),
  revokedAt: ts('revoked_at'),
});

export const apiRateWindows = pgTable(
  'api_rate_windows',
  {
    keyId: uuid('key_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    windowStart: ts('window_start').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.windowStart] })],
);

export const WEBHOOK_EVENTS = ['lead.created', 'lead.hot', 'lead.assigned', 'reply.received', 'contact.unsubscribed', 'form.submitted'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const webhookEndpoints = pgTable('webhook_endpoints', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  url: text('url').notNull(),
  description: text('description'),
  events: text('events').array().$type<WebhookEvent[]>().notNull(),
  secretEnc: text('secret_enc').notNull(),
  active: boolean('active').notNull().default(true),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  secretRotatedAt: ts('secret_rotated_at'),
});

export type WebhookDeliveryStatus = 'pending' | 'sending' | 'delivered' | 'failed';

export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  endpointId: uuid('endpoint_id').notNull(),
  eventId: uuid('event_id').notNull(),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  status: text('status').$type<WebhookDeliveryStatus>().notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
  lastAttemptAt: ts('last_attempt_at'),
  lastStatusCode: integer('last_status_code'),
  lastError: text('last_error'),
  deliveredAt: ts('delivered_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

// ───────────────────────── 0011: analytics & reports ─────────────────────────

export const savedReports = pgTable('saved_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  groupId: uuid('group_id').notNull(),
  /** null = group-level report (group admins and analysts only). */
  organizationId: uuid('organization_id'),
  name: text('name').notNull(),
  description: text('description'),
  config: jsonb('config').$type<Record<string, unknown>>().notNull(),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const reportSchedules = pgTable('report_schedules', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  reportId: uuid('report_id').notNull(),
  frequency: text('frequency').$type<'weekly' | 'monthly'>().notNull(),
  weekday: smallint('weekday').notNull().default(1),
  monthDay: smallint('month_day').notNull().default(1),
  hour: smallint('hour').notNull().default(8),
  timezone: text('timezone').notNull().default('Europe/London'),
  recipients: uuid('recipients').array().notNull(),
  active: boolean('active').notNull().default(true),
  nextRunAt: ts('next_run_at').notNull(),
  lastRunAt: ts('last_run_at'),
  lastPeriod: text('last_period'),
  lastError: text('last_error'),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Indexes added by migrations/0011_reports.sql (justified there; test/reports.test.ts checks both agree). */
export const REPORT_INDEXES = [
  { table: 'messages', name: 'messages_org_created_idx' },
  { table: 'leads', name: 'leads_org_created_idx' },
  { table: 'leads', name: 'leads_org_assigned_idx' },
  { table: 'lead_activities', name: 'lead_activities_org_kind_at_idx' },
  { table: 'inbound_events', name: 'inbound_org_type_time_idx' },
  { table: 'workflow_enrollments', name: 'workflow_enrollments_org_created_idx' },
] as const;
