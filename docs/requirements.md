# Signal — Requirements

| | |
|---|---|
| **Product** | Signal: email outreach, engagement intelligence and automation for the Gempro / AiVACO group |
| **Version** | 0.2 (4 Dec 2026) |
| **Status** | Living document. The **Status** column records what the code does today. |
| **Related** | [Data model](data-model.md) · [UK GDPR compliance](uk-gdpr-compliance.md) · [README](../README.md) |

Status key: **Built** = implemented and covered by tests · **Partial** = foundations exist, user-facing parts missing · **Not built**.

---

## 1. Purpose and scope

The group runs six businesses: **Gempro, AiVACO, Escapaholics, Triark, PQP Group and NXT**. Each one sends outreach and marketing email. Signal gives them one platform that does five things:

1. Sends email that lands well. Each business has its own domains, mailboxes and limits.
2. Reports **genuine** engagement. It separates real people's clicks and opens from those made by email security scanners, link checkers, bots and Apple Mail Privacy Protection.
3. Automates follow-up with workflows.
4. Keeps each business's data separate while giving group leadership a consolidated view.
5. Complies with UK GDPR and PECR by design.

**Out of scope for now:** a CRM, bulk purchase of cold lists, SMS and other channels, and inbox-placement (seed) testing.

## 2. Users and roles

| Role | Scope | Can |
|---|---|---|
| Group admin | All businesses in the group | Everything, including privacy requests and recipient-level data |
| Group analyst | All businesses in the group | Aggregate reports and exports. Cannot see individual recipients. |
| Owner / Admin | One business | Everything within that business, including privacy requests |
| Analyst | One business | Reports, recipient-level data and exports |
| Member / Viewer | One business | Aggregate reports only |

A user can hold different roles in different businesses. Everything a user can't access is denied by default.

## 3. Functional requirements

### 3.1 Tenancy and access

| ID | Requirement | Status |
|---|---|---|
| FR-T1 | Each business is an isolated tenant. Its data must never appear in another business's views, exports or queries. | **Built** (forced row-level security) |
| FR-T2 | Group roles see a consolidated "All businesses" view. Business roles see only their own businesses. | **Built** |
| FR-T3 | Users can see that other group businesses exist (name and colour) without seeing any of their data. | **Built** |
| FR-T4 | Every screen states which business, or the group, it is acting on. | **Built** |
| FR-T5 | Admins can manage users, roles and business settings from the UI. | Not built |

### 3.2 Authentication

| ID | Requirement | Status |
|---|---|---|
| FR-A1 | Email and password sign-in with strong password hashing. | **Built** (argon2id) |
| FR-A2 | Sessions expire after 12 hours, or 2 hours idle. Sign-out revokes the session. | **Built** |
| FR-A3 | Brute-force protection: per-account lockout and per-IP limit. | **Built** |
| FR-A4 | Multi-factor authentication for staff. | Not built |
| FR-A5 | Single sign-on (Google Workspace / Microsoft 365). | Not built |

### 3.3 Contacts and consent

| ID | Requirement | Status |
|---|---|---|
| FR-C1 | Store contacts per business with name, company, tags and custom fields. | **Partial** (data model only) |
| FR-C2 | Record for each contact: lawful basis, PECR recipient type (corporate, individual or unknown), source, collection date, consent evidence and privacy-notice version. | **Partial** (data model only) |
| FR-C3 | CSV import with duplicate detection and required lawful-basis mapping. | Not built |
| FR-C4 | Contacts list, search, segments and editing UI. | Not built |
| FR-C5 | Suppression list per business and group-wide, stored as SHA-256 hashes. | **Built** |

### 3.4 Templates and content

| ID | Requirement | Status |
|---|---|---|
| FR-M1 | Templates in HTML, plain text or multipart (both parts, edited independently). | **Partial** (data model only) |
| FR-M2 | Template editor with preview and test send. | Not built |
| FR-M3 | Every marketing email includes a working unsubscribe link and a one-click `List-Unsubscribe` header (RFC 8058). | **Partial** (endpoint built; headers are added at send time, which isn't built) |

### 3.5 Campaigns and sending

| ID | Requirement | Status |
|---|---|---|
| FR-S1 | Create, schedule, pause and cancel campaigns. | Not built (reports only) |
| FR-S2 | Send through each business's own mailboxes (Google, Microsoft, SMTP, SES) with daily limits per mailbox. | Not built |
| FR-S3 | **Pre-send check** on every message, which no workflow or user can override: suppression, contact status, PECR rules (unknown recipients blocked; individuals need consent or soft opt-in), campaign status, mailbox status, daily limit. | **Built** |
| FR-S4 | Exactly-once sending: an idempotency key and a pre-generated Message-ID on every message, so a crash never sends a duplicate. | **Partial** (data model and check; dispatcher not built) |
| FR-S5 | Ingest bounces, replies, auto-replies and complaints from providers. | Not built (schema and idempotent storage exist) |

### 3.6 Engagement tracking and classification

| ID | Requirement | Status |
|---|---|---|
| FR-E1 | Click tracking through signed links that cannot be used as an open redirect. | **Built** |
| FR-E2 | Open tracking via pixel, **off by default** per business. | **Built** |
| FR-E3 | Classify every open and click as **likely human (genuine)**, **known automated**, **uncertain**, **unknown** or **machine open**, with a score, a confidence and the rule-by-rule reasons. | **Built** |
| FR-E4 | Rulesets are versioned. A released version is never edited, and reclassifying adds results without overwriting old ones. | **Built** (v1, v2) |
| FR-E5 | **Genuine clicks need strong evidence:** the click-page browser check passed, a residential/business ISP, or a reply. A score alone is not enough. | **Built** (v2) |
| FR-E6 | Detect scanners and bots: invisible trap links, bursts across many links, security and datacentre networks, bot user agents, HEAD requests, browsers that declare automation, shared corporate gateways. | **Built** |
| FR-E7 | Apple Mail Privacy Protection opens are classed `machine_open` and excluded from human opens. | **Built** |
| FR-E8 | Anyone authorised can see why an event was classified as it was (event inspector). | **Built** |
| FR-E9 | Raw tracking evidence is append-only. | **Built** |

### 3.7 Reporting

| ID | Requirement | Status |
|---|---|---|
| FR-R1 | Reports at three levels: group, business and campaign. | **Built** |
| FR-R2 | Genuine metrics lead every report; raw figures are shown as secondary and labelled "indicative". | **Built** |
| FR-R3 | Campaign report: delivery funnel, genuine-vs-bot split, timeline since delivery, link performance, and who clicked (filterable: genuine, needs review, bots, all). | **Built** |
| FR-R4 | Business comparison and sending-domain health for group roles. | **Built** |
| FR-R5 | CSV export of campaign aggregates, protected against spreadsheet formula injection and audited. | **Built** |
| FR-R6 | PDF reports, saved reports, date-range picker. | Not built |
| FR-R7 | Conversion tracking. | Not built |

### 3.8 Workflow automation

| ID | Requirement | Status |
|---|---|---|
| FR-W1 | Visual workflow builder (React Flow): triggers, waits, conditions on genuine engagement, and send steps. | Not built |
| FR-W2 | Published workflow versions are immutable. Running contacts stay on the version they started on. | Not built |
| FR-W3 | Workflows cannot bypass the pre-send check (FR-S3). | **Built** (enforced at the data layer) |

### 3.9 Deliverability

| ID | Requirement | Status |
|---|---|---|
| FR-D1 | Status per sending domain for SPF, DKIM, DMARC and the tracking domain, plus reputation. | **Partial** (shown on the overview; checks not automated) |
| FR-D2 | Alerts for DNS failures, high bounce or complaint rates and paused mailboxes. | **Partial** (shown; not generated automatically) |
| FR-D3 | Mailbox warm-up and automatic pausing on thresholds. | Not built |

### 3.10 Privacy (UK GDPR / PECR)

| ID | Requirement | Status |
|---|---|---|
| FR-P1 | Right of access: export everything held about a person, including classification reasons. | **Built** |
| FR-P2 | Right to object to marketing: immediate suppression; queued messages are blocked. | **Built** |
| FR-P3 | Right to erasure: remove personal data; keep only a hashed suppression so the person is never re-contacted. | **Built** |
| FR-P4 | Unsubscribe takes effect immediately. A link scanner must not be able to unsubscribe someone. | **Built** |
| FR-P5 | IP address, user agent and headers are deleted automatically after a per-business window (default 90 days). | **Built** |
| FR-P6 | Delete inactive contacts after a per-business retention period. | Not built (policy to be decided) |
| FR-P7 | Rectification and restriction screens. | Not built |

### 3.11 Audit

| ID | Requirement | Status |
|---|---|---|
| FR-L1 | An append-only audit log records sign-ins and sign-outs, recipient-level views, exports and privacy actions. | **Built** |
| FR-L2 | Searchable audit log UI. | Not built |

### 3.12 Navigation

| ID | Requirement | Status |
|---|---|---|
| FR-N1 | The business switcher keeps the current section when changing business. | **Built** |
| FR-N2 | Quick search (Ctrl+K or /) across pages, businesses and campaigns. | **Built** |
| FR-N3 | Unfinished sections are grouped as "Coming soon" and never look like working features. | **Built** |

## 4. Non-functional requirements

| ID | Area | Requirement | Status |
|---|---|---|---|
| NFR-1 | Security | Least-privilege database role (no superuser, no RLS bypass). Tenant context is set per transaction. | **Built** |
| NFR-2 | Security | CSP with a per-request nonce, HSTS, frame denial, `nosniff`, a strict Permissions-Policy, httpOnly `__Host-` cookies. | **Built** |
| NFR-3 | Security | All input validated (Zod for environment and API parameters; UUID checks; parameterised SQL only). | **Built** |
| NFR-4 | Reliability | Transactional outbox. Background work survives a Redis outage, and jobs are idempotent with stable IDs. | **Built** |
| NFR-5 | Reliability | Tracking endpoints respond fast and record raw data first; classification happens asynchronously. | **Built** |
| NFR-6 | Scale | `raw_events` is partitioned by month, with future partitions created automatically. Reports read daily rollups. | **Built** |
| NFR-7 | Cost | Runs on a single small server (Postgres, Redis and three Node processes) without paid SaaS dependencies. | **Built** (Docker Compose) |
| NFR-8 | Observability | Error tracking (Sentry), structured logs and health checks. | **Partial** (health check only) |
| NFR-9 | Accessibility | Keyboard-operable UI, ARIA roles and labels, visible focus, light and dark themes. | **Partial** (not formally audited) |
| NFR-10 | Quality | Automated tests for isolation, eligibility, the classifier, tracking, worker jobs and privacy functions (79 tests). | **Built** |

## 5. Metric definitions

| Metric | Definition |
|---|---|
| Sent | Messages that reached dispatch (excludes those blocked by the pre-send check) |
| Delivered | Accepted by the receiving server (2xx). This doesn't mean it reached the inbox. |
| Genuine clickers | Distinct contacts with at least one `likely_human` click |
| Genuine click rate | Genuine clickers ÷ delivered |
| Raw click rate | Distinct contacts with any click ÷ delivered (indicative) |
| Bots filtered | Clicks classed `known_automated` |
| Est. human open rate | Emails with an open classed `likely_human` ÷ delivered (indicative) |
| Reply / unsubscribe / complaint rate | Count ÷ delivered. Auto-replies are excluded from replies. |

## 6. Open decisions

| # | Decision | Owner |
|---|---|---|
| D1 | Which sending providers to support first (Google Workspace, Microsoft 365, SMTP or Amazon SES) | Group IT |
| D2 | Hosting (Railway or Render vs. a VPS with Docker) and the production domain names | Group IT |
| D3 | Lawful basis for open and click tracking under PECR reg. 6 (consent vs. an exemption) | Data protection adviser |
| D4 | Retention period for inactive contacts in each business | Each business owner |
| D5 | ASN/IP database vendor and its licence (MaxMind, IPinfo or DB-IP) | Group IT |
| D6 | Whether group-wide suppression applies across all six businesses (controller relationship) | Data protection adviser |
| D7 | Source of conversion data (website events, CRM) | Marketing |
