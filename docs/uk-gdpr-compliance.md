# UK GDPR and PECR compliance

This covers how Signal handles personal data under UK GDPR, the Data Protection Act 2018 and the Privacy and Electronic Communications Regulations (PECR). It is an engineering summary, **not legal advice**. Have a data protection adviser review it before you send live campaigns, especially the points marked **Needs legal sign-off**.

Each business in the group (Gempro, AiVACO, Escapaholics, Triark, PQP Group, NXT) is its own data controller for its contacts. Signal keeps their data separate in the database, and privacy requests are handled per business.

## 1. What the platform does today

| Requirement | How Signal handles it | Where |
|---|---|---|
| **Separation between businesses** | Row-level security in Postgres. One business cannot read another's contacts or events, even through a coding mistake. | `packages/db/migrations/0001_init.sql` |
| **Lawful basis recorded per contact** | Each contact stores its lawful basis (consent, legitimate interests, contract or soft opt-in), its source, when it was collected, consent evidence and the privacy-notice version. | `contacts` table |
| **PECR reg. 22 (marketing email)** | The pre-send check blocks recipients whose type is unknown. Individuals, including sole traders and partnerships, need consent or soft opt-in. Corporate subscribers may be emailed but always get an opt-out. | `packages/db/src/eligibility.ts` |
| **Unsubscribe** | Every email carries a one-click unsubscribe (RFC 8058) and a link. It takes effect immediately. A link scanner can't trigger it, because the page asks the person to confirm. | `apps/track` |
| **Suppression can't be overridden** | Unsubscribes, objections, complaints, hard bounces and erasures go on a suppression list that the pre-send check enforces. No workflow or user can bypass it. | `suppressions`, eligibility check |
| **Right of access (Art. 15)** | *Privacy requests* page: find a person by email and download everything held about them as JSON, including the reasons behind each click classification. | `/b/<business>/privacy` |
| **Right to object to marketing (Art. 21(3))** | The same page records an objection: the person is suppressed at once and any queued emails are blocked. | `/b/<business>/privacy` |
| **Right to erasure (Art. 17)** | The same page erases the contact. It removes name, email, company, consent evidence, custom fields, tags, IP addresses, browser details and request headers. A one-way hash of the email stays on the suppression list so the person is never emailed again. The person's email must be typed to confirm, and the action can't be undone. | `erase_contact()` in migration 0003 |
| **Storage limitation** | IP address, user agent and request headers are removed automatically after each business's window (90 days by default; can be set from 7 to 730 days). They are only needed to tell people from bots. | `scrub_expired_network_data()`, worker job |
| **Data minimisation** | No cookies on recipients. No device fingerprinting. The click page's script reports a single yes/no ("is this browser automated?"). Open tracking is off by default. | `apps/track` |
| **Accountability** | Logins, recipient-level views, exports, privacy look-ups, access exports, objections and erasures are written to an append-only audit log. Erasure audit entries record that an erasure happened, not who the person was. | `audit_log` |
| **Security (Art. 32)** | Argon2id password hashing, httpOnly session cookies, account lockout, CSP, HSTS, least-privilege database role, append-only evidence tables, signed tracking links. See README → Security model. | |
| **Automated decisions (Art. 22)** | Engagement classification only affects campaign reporting. It does not produce legal or similarly significant effects. The reasons are recorded and included in access exports. | `packages/engagement` |

## 2. Needs legal sign-off

1. **Tracking pixels and the click-page script (PECR reg. 6).** Open pixels, and the small script on the click landing page, access the recipient's device. The ICO treats email tracking pixels as in scope of PECR's storage-and-access rules. The Data (Use and Access) Act 2025 changes some PECR exemptions. Confirm which exemption you rely on, or collect consent, before you enable open tracking or rely on click tracking for individual subscribers. Open tracking is off by default for this reason.
2. **Legitimate interests for B2B outreach.** Where contacts are held on legitimate interests, complete and keep a Legitimate Interests Assessment for each business.
3. **DPIA.** Engagement tracking combined with automated classification is a reasonable trigger for a Data Protection Impact Assessment. Complete one before going live.
4. **Group-level suppression and group admin access.** Group admins can see all six businesses. Confirm that the controller relationship (separate controllers or joint controllers) and your privacy notices cover this sharing.

## 3. What each business must do (outside the software)

- Pay the ICO data protection fee for each business that needs to.
- Keep a Record of Processing Activities (Art. 30).
- Publish a privacy notice covering email marketing, tracking, engagement classification and retention. Record its version on each contact.
- Sign data processing agreements with processors: hosting, the email-sending provider, and the ASN/IP database vendor if it is hosted.
- Check international transfers (for example US-hosted providers) and use the UK IDTA or the UK–US data bridge where needed.
- Have a breach procedure: notify the ICO within 72 hours where required.
- Answer access requests within one month. The export does this in seconds, but also check other systems such as your CRM and inboxes.

## 4. Not built yet

- **Contact import and consent capture:** forms, a preference centre, and checking lawful basis at import time. The Contacts screen isn't built yet. The database fields and the pre-send rules exist.
- **Deleting inactive contacts automatically:** `retention_months` is stored but no job deletes contacts after it. Decide the policy per business first.
- **Rectification (Art. 16) and restriction (Art. 18) screens.**
- **Audit log viewer:** entries are recorded, but there is no screen yet.
- **Breach register, and ROPA/DPIA templates.**
- **MFA** for staff accounts.

## 5. Genuine clicks: what counts and why

A click counts as **genuine** (classifier v2) only if **all** of these hold:

- It scores at least 0.75.
- At least one piece of strong evidence is present:
  - **Browser check passed:** the click page's script ran in a real browser before redirecting. Scanners that only fetch links never run it.
  - **Residential or business ISP network.**
  - **The person replied.**
- None of these happened:
  - A click on the hidden trap link.
  - A browser declaring itself automated (`navigator.webdriver`).
  - A burst of clicks on every link within seconds of delivery.
  - Traffic from a security-vendor or datacentre network.

Anything else is either **filtered out** (known automated) or **needs review** (not enough evidence). No method is perfect. Sophisticated bots on residential networks that hide their automation can still get through, and a real person who blocks scripts lands in "needs review". The rules lean on purpose towards excluding doubtful clicks rather than counting a bot as a person.
