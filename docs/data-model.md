# Signal — Data model

| | |
|---|---|
| **Version** | 0.2 (4 Dec 2026). Matches migrations `0001`–`0003`. |
| **Database** | PostgreSQL 16+ (PGlite for local development and tests) |
| **Source of truth** | SQL migrations in `packages/db/migrations/`. The Drizzle mirror is `packages/db/src/schema.ts`. |
| **Related** | [Requirements](requirements.md) · [UK GDPR compliance](uk-gdpr-compliance.md) |

## 1. Principles

1. **The tenant is the business.** Every business-owned table has `organization_id`.
2. **Isolation is enforced by the database, not just the code.** Row-level security is enabled and *forced* on every tenant table. The app connects as `signal_app` (no superuser, no RLS bypass). `withTenant()` sets the allowed business IDs for each transaction, so a query that forgets a filter returns nothing; it cannot return another business's data.
3. **No cross-business references.** Child tables use composite foreign keys `(organization_id, id)`, so a campaign in Gempro cannot point at an AiVACO mailbox.
4. **Evidence is append-only.** `raw_events`, `event_classifications`, `click_checks` and `audit_log` get INSERT and SELECT only. Changes to them (erasure, retention) go through audited `SECURITY DEFINER` functions.
5. **Classification is versioned.** Each `(event, ruleset version)` is classified once. A new ruleset adds rows, so old results stay reproducible.
6. **Reports read rollups.** `rollup_campaign_daily` can be rebuilt from raw data at any time.
7. **Personal data is minimised.** Suppressions store a SHA-256 of the email. IP addresses and user agents are removed after a per-business window.

## 2. Entity-relationship diagram

```mermaid
erDiagram
  groups ||--o{ organizations : has
  groups ||--o{ users : has
  users ||--o{ memberships : holds
  organizations ||--o{ memberships : grants
  users ||--o{ sessions : has
  groups ||--o{ audit_log : records
  organizations ||--o{ contacts : owns
  groups ||--o{ suppressions : "group-wide"
  organizations ||--o{ suppressions : "per business"
  organizations ||--o{ sending_domains : owns
  sending_domains ||--o{ mailboxes : hosts
  organizations ||--o{ deliverability_alerts : raises
  organizations ||--o{ templates : owns
  organizations ||--o{ campaigns : runs
  templates ||--o{ campaigns : "used by"
  mailboxes ||--o{ campaigns : "sends"
  campaigns ||--o{ links : contains
  campaigns ||--o{ messages : produces
  contacts ||--o{ messages : receives
  mailboxes ||--o{ messages : "sent from"
  messages ||--o{ inbound_events : "replies, bounces"
  messages ||--o{ raw_events : "opens, clicks"
  links ||--o{ raw_events : clicked
  raw_events ||--o| click_checks : "browser check"
  raw_events ||--o{ event_classifications : "per ruleset"
  engagement_rulesets ||--o{ event_classifications : version
  campaigns ||--o{ rollup_campaign_daily : summarised
  organizations ||--o{ outbox : queues
```

## 3. Tables

Unless noted, every table has `id uuid` primary key, `created_at timestamptz`, and RLS on `organization_id`.

### 3.1 Tenancy and access

| Table | Purpose | Key columns |
|---|---|---|
| `groups` | The parent group (Gempro / AiVACO) | `name` |
| `organizations` | One per business | `group_id`, `slug` (URL, unique), `name`, `color`, `open_tracking_enabled` (default **false**), `click_tracking_enabled`, `retention_months` (24), `network_data_retention_days` (90). RLS: visible only if in scope. |
| `users` | Staff accounts. No RLS; read only by the auth module. | `email` (unique, case-insensitive), `password_hash` (argon2id), `group_role` (`group_admin` / `group_analyst` / null), `failed_logins`, `locked_until`, `disabled_at` |
| `memberships` | A user's role in one business | PK `(user_id, organization_id)`, `role` ∈ owner, admin, analyst, member, viewer |
| `sessions` | Signed-in sessions | `token_hash` (SHA-256 of the cookie token; the raw token is never stored), `expires_at`, `last_seen_at`, `revoked_at`, `ip`, `user_agent` |
| `login_attempts` | Brute-force throttling | `email_lower`, `ip`, `success`, `at` |
| `audit_log` | Append-only record of sensitive actions | `group_id`, `organization_id` (null = group-level), `actor_user_id`, `action`, `entity_type`, `entity_id`, `metadata`, `ip`, `at` |

### 3.2 Contacts and compliance

| Table | Purpose | Key columns |
|---|---|---|
| `contacts` | People a business may email | `email`, `email_normalized` (unique per business), names, `company`, `status`, `recipient_type` (PECR: corporate / individual / unknown), `lawful_basis` (consent / legitimate_interests / contract / soft_opt_in), `consent_evidence`, `source`, `collected_at`, `privacy_notice_version`, `custom_fields`, `tags` |
| `suppressions` | Never-email list | `group_id`, `organization_id` (null = applies to the whole group), `email_hash` (SHA-256 of the normalised email), `reason` ∈ unsubscribe, hard_bounce, complaint, objection, erasure, manual. Unique per business, and per group for group-wide rows. |

### 3.3 Sending infrastructure

| Table | Purpose | Key columns |
|---|---|---|
| `sending_domains` | Domains a business sends from | `domain` (unique), `tracking_domain`, `spf_status` / `dkim_status` / `dmarc_status` / `tracking_status` ∈ pass, warn, fail, unknown; `reputation`; `dns_checked_at` |
| `mailboxes` | Sending mailboxes | `domain_id` (same business), `address`, `display_name`, `provider` ∈ google, microsoft, smtp, ses; `daily_limit` (1–5000, default 30); `status` ∈ active, paused, restricted, disconnected |
| `deliverability_alerts` | Warnings shown in the UI | `severity` ∈ info, warning, critical; `title`, `target`, `action`, `resolved_at` |

### 3.4 Content and campaigns

| Table | Purpose | Key columns |
|---|---|---|
| `templates` | Email content | `name`, `subject`, `format` ∈ multipart, text, html (a check constraint requires the matching bodies), `html_body`, `text_body`, `version` |
| `campaigns` | A send to a set of contacts | `name`, `status`, `domain_id`, `mailbox_id`, `template_id` (all same business), `created_by`, `started_at`, `completed_at` |
| `links` | Tracked links in a campaign | `campaign_id`, `url` (must be http/https), `label`, `is_honeypot` (invisible trap link) |
| `messages` | One email to one contact | `campaign_id`, `contact_id`, `mailbox_id`, `idempotency_key` (unique), `message_id_header` (unique, generated before dispatch), `status`, `blocked_reason`, `bounce_type`, `scheduled_for`, `accepted_at` |
| `inbound_events` | Reactions from the mail system | `message_id`, `type` ∈ reply, auto_reply, bounce, unsubscribe, complaint, conversion; `provider_event_id` (unique per business, so duplicate webhooks collapse); `occurred_at`; `data` |

### 3.5 Tracking and classification

| Table | Purpose | Key columns |
|---|---|---|
| `raw_events` | Every open and click, exactly as received. Append-only; **partitioned by month** on `occurred_at`. | PK `(id, occurred_at)`; `message_id`, `link_id`, `type` ∈ open, click; `ip`, `user_agent`, `http_method`, `accept_language`, `asn`, `asn_org`, `headers` (allow-listed), `browser_check_served` |
| `click_checks` | The click page's browser check reported back. Append-only; at most one per event. | PK `event_id`; `automation_flag` (the browser declared `navigator.webdriver`); `checked_at` |
| `engagement_rulesets` | Ruleset versions | PK `version`; `description`; `is_current` (only one); `activated_at` |
| `event_classifications` | Classification result per event per ruleset. Append-only. | PK `(event_id, ruleset_version)`; `class`; `confidence` (0–1); `reasons` (jsonb list of `{rule, weight, detail}`); `classified_at` |
| `rollup_campaign_daily` | Pre-aggregated report numbers | PK `(organization_id, campaign_id, day, ruleset_version)`; attempted, accepted, hard/soft bounces, raw/human/machine opens, raw/human/automated/uncertain/unknown clicks, replies, unsubscribes, complaints, conversions |
| `outbox` | Transactional outbox for background jobs | `id bigserial`; `topic`; `payload`; `relayed_at` |

## 4. State models

**Contact status**

```mermaid
stateDiagram-v2
  [*] --> active
  active --> unsubscribed : unsubscribe link / one-click
  active --> suppressed : objection recorded
  active --> bounced : hard bounce
  active --> complained : spam complaint
  active --> erased : erasure
  unsubscribed --> erased
  suppressed --> erased
  bounced --> erased
  complained --> erased
```

**Message status**

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> blocked : pre-send check fails / unsubscribe / objection
  queued --> dispatching : worker claims it
  dispatching --> accepted : provider 2xx
  dispatching --> failed : bounce / permanent error
  dispatching --> unknown : crash or timeout (reconciled by Message-ID, never re-sent blindly)
  unknown --> accepted
  unknown --> failed
```

**Campaign status:** `draft → scheduled → sending ⇄ paused → completed`, and `cancelled` can be reached from any state before `completed`.

## 5. Engagement classification model

Each event starts at a **base score of 0.35**. Every rule that fires adds its weight. The score is clamped to 0–0.97, because the system never claims certainty that a person acted.

| Class | v2 condition |
|---|---|
| `likely_human` (genuine) | Score ≥ **0.75** **and** at least one *strong* positive rule fired |
| `known_automated` | A decisive rule fired (trap link or automation flag), or the score is ≤ 0.30 |
| `machine_open` | An open from Apple Mail Privacy Protection, or an open scoring ≤ 0.30 |
| `uncertain` | Everything in between |
| `unknown` | No IP and no user agent: nothing to classify on |

**Rules in v2** (in `packages/engagement/src/rules/`):

| Rule | Weight | Notes |
|---|---|---|
| `honeypot_clicked` | decisive | Invisible trap link clicked |
| `automation_flag` | decisive | Browser reported `navigator.webdriver` on the click page |
| `honeypot_burst` | −0.60 | Trap link clicked within 2 min |
| `multi_link_burst` | −0.60 / −0.30 | 3+ links in 10 s / 2 links in 2 s |
| `security_vendor_network` | −0.50 | Microsoft, Proofpoint, Mimecast and similar |
| `bot_user_agent` | −0.50 (−0.30 if no UA) | |
| `head_request` | −0.40 | Link checkers |
| `datacenter_network` | −0.35 | Cloud/hosting IPs |
| `shared_gateway_burst` | −0.35 | Same IP clicked 3+ other recipients' emails within 60 s |
| `time_since_delivery` | −0.35 … +0.25 | Under 60 s strongly negative; over 6 h positive |
| `browser_check_missing` | −0.30 | Click page fetched but its script never ran |
| `no_accept_language` | −0.10 | |
| `browser_check_passed` | **+0.35 (strong)** | The click page's script ran in a real browser |
| `isp_network` | **+0.30 (strong)** | Residential or business ISP |
| `recipient_replied` | **+0.15 (strong)** | |
| `mail_image_proxy` | +0.35 (opens) | Gmail/Yahoo image proxy |
| `browser_user_agent` | +0.10 | Weak; easily spoofed |
| `paced_navigation` | +0.10 | Another link opened 10 s – 30 min apart |
| `apple_mpp` | −1.00 (opens) | Apple Mail Privacy Protection prefetch |

## 6. Background jobs (outbox topics)

| Topic | Written by | Worker action |
|---|---|---|
| `event.classify` | Tracking service, with each open/click | Classify under the current ruleset. Clicks wait about 20 s so the browser check arrives first. Then queue a debounced rollup. |
| `campaign.rollup` | Worker | Rebuild that campaign's daily rollups (idempotent) |
| `contact.unsubscribed` | Tracking service (unsubscribe) | Block the contact's queued messages |

Periodic jobs:
- Outbox relay: every 1 s, using `FOR UPDATE SKIP LOCKED`.
- Sweep for unclassified events: every 5 min.
- Create monthly partitions: every 6 h.
- Remove expired IP and user-agent data: daily.

## 7. Database functions

| Function | Security | Purpose |
|---|---|---|
| `app_org_ids()`, `app_group_id()` | invoker | Read the tenant context that RLS policies use |
| `auth_org_ids(user)` | definer | Businesses a user may act on |
| `group_directory(user)` | definer | Name and colour of all group businesses, for the switcher (no data) |
| `all_org_scopes()` | definer | Lets system jobs iterate businesses one at a time |
| `ensure_raw_events_partition(month)` | definer | Creates a monthly partition |
| `erase_contact(org, contact)` | definer | Right to erasure; refuses businesses outside the caller's scope |
| `scrub_expired_network_data()` | definer | Retention: removes IP, user agent and headers past each business's window |

## 8. Retention summary

| Data | Kept for | Mechanism |
|---|---|---|
| IP address, user agent, headers on events | 90 days (7–730, per business) | `scrub_expired_network_data()` daily |
| Events, classifications, rollups | Up to `retention_months` (default 24) | Policy recorded; automatic deletion not built yet |
| Contacts | Until erased or the retention policy applies | Erasure built; inactive-contact deletion not built |
| Suppression hashes | Indefinitely | Needed so the person is never re-contacted |
| Audit log | Indefinitely (append-only) | |
| Sessions | 12 h absolute / 2 h idle | |
