# Signal — group email outreach & engagement intelligence

Signal is the email platform for the Gempro / AiVACO group: Gempro, AiVACO, Escapaholics, Triark, PQP Group and NXT. Each business is a separate tenant. Group roles can see across all six businesses.

It is a modular monolith built as an npm workspace:

| Path | What it is |
|---|---|
| `packages/db` | Postgres schema, SQL migrations (including RLS), the tenant helper (`withTenant`), the pre-send eligibility check, rollups and seed data |
| `packages/engagement` | Engagement classifier (versioned rules, a score, a confidence and reasons) and signed tracking tokens |
| `apps/web` | Next.js 15 app: login, group and business overviews, campaign reports, the event inspector and CSV export |
| `apps/track` | Tracking edge: click redirects, the open pixel and unsubscribe (including RFC 8058 one-click) |
| `apps/worker` | BullMQ worker: outbox relay, classification, debounced rollups, a sweeper and partition maintenance |
| `design/prototype` | The original Claude Design prototype the UI is built from |

## Running locally without Docker

You need Node 22 or later.

```powershell
npm install
copy .env.example apps\web\.env.local
```

1. Edit `apps\web\.env.local` and set these values:
   - `DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres`
   - `PGLITE=1`
   - `TRACKING_SECRET` to a fresh secret
   - `SEED_PASSWORD` to a password of your choice
2. Start the database in one terminal:

   ```powershell
   npm run db:local
   ```

   This runs an embedded Postgres (PGlite) on 127.0.0.1:5432. It applies the migrations and seeds the six businesses with demo data.
3. Start the web app in a second terminal:

   ```powershell
   npm run dev
   ```

   Open http://localhost:3000. Two seeded accounts exist:
   - `admin@signal.test` is a group admin.
   - `sam@signal.test` is an analyst on AiVACO and Gempro only.

   Both use `SEED_PASSWORD`.

PGlite allows only one connection, so it is suitable for the UI and tests only. The tracking service and the worker need real Postgres and Redis.

## Running with Docker Compose

```powershell
copy .env.example .env
docker compose up --build
```

Before you start, set every `change-me` value in `.env`, and set `TRACKING_SECRET`.

Compose runs these services:
- Postgres and Redis, bound to 127.0.0.1 only.
- A one-shot `migrate` job, which connects as the schema owner.
- `web`, `track` and `worker`, which connect as `signal_app`. Their containers are read-only, drop all Linux capabilities and set `no-new-privileges`.

To load demo data into the stack, run `npm run db:seed` with `DATABASE_OWNER_URL` set. The seed refuses to run when `NODE_ENV=production`.

## Tests

```powershell
npm test
npm run typecheck
```

The database tests run against an in-memory Postgres (PGlite) with the real migrations. They cover:
- RLS isolation between businesses.
- Append-only tables.
- The pre-send check.
- Rollups.
- The tracking edge (tampered tokens, open-redirect attempts, cross-tenant tokens, unsubscribe).
- Worker jobs (outbox relay and rollback, sweeper, partitions).

## UK GDPR

See [docs/uk-gdpr-compliance.md](docs/uk-gdpr-compliance.md): what the platform enforces, what needs legal sign-off, and what each business must do. Access, objection and erasure requests are handled on the **Privacy requests** page.

## Security model

### Tenant isolation
- Every business table has `organization_id`. Row-level security is enabled and **forced**.
- The app connects as `signal_app`, which is `NOSUPERUSER NOBYPASSRLS`.
- `withTenant()` runs `SET LOCAL ROLE signal_app` and sets the allowed business IDs for that transaction only.
- A query that forgets a filter returns nothing; it cannot return another business's data.
- Composite foreign keys `(organization_id, id)` stop a row in one business from pointing at a row in another.

### What RLS does and doesn't cover
The app role can set its own tenant settings. RLS therefore protects against query bugs, not against a fully compromised app process. The controls against a compromised process are:
- Least-privilege grants.
- Append-only tables.
- Network isolation of the database.

### Append-only tables
`audit_log`, `raw_events` and `event_classifications` have only INSERT and SELECT grants. Raw evidence is never rewritten. Reclassifying under a new ruleset adds rows for the new version.

### Authentication
- Passwords are hashed with argon2id (19 MiB, t=2).
- Sessions use an opaque 32-byte token. Only its SHA-256 is stored.
- The session cookie is `__Host-` prefixed in production, httpOnly and SameSite=Lax.
- Sessions expire after 12 hours, or after 2 hours idle.
- An account locks for 15 minutes after 5 failed logins. Failures are also limited per IP when `TRUST_PROXY=1`.
- Login takes the same time whether or not the account exists.
- Logins and logouts are written to the audit log.

### Authorisation
- `can()` checks the user's role for that specific business, or their group role. Each URL is scoped to one business, or to "all businesses" for group roles.
- A user with no access to a business sees "You don't have access". A user without a group role gets a 404 for `/b/all`.
- Viewing recipient-level data is audited.

### HTTP hardening
- Every request gets a CSP with a fresh nonce.
- Responses send HSTS, `X-Frame-Options: DENY`, COOP/CORP, `nosniff` and a strict `Permissions-Policy`.
- CSV exports neutralise spreadsheet formulas.

### Tracking links
- Tokens are signed with HMAC-SHA256.
- A click redirect only goes to a URL stored for that message's campaign, so the tracker cannot be used as an open redirect.
- Tampered or cross-tenant tokens get a plain 404.

### Unsubscribe
- A GET request only shows a confirmation button, so link scanners don't unsubscribe people. A POST applies the unsubscribe.
- The suppression is enforced by the pre-send check, which nothing can override.

### Reliability
- Decisions and their outbox rows are written in the same transaction.
- The relay uses `FOR UPDATE SKIP LOCKED` and stable job IDs.
- Classification and rollups are idempotent. A sweeper catches events whose queue job was lost.

## Metric definitions

| Metric | Definition |
|---|---|
| Raw click rate | Distinct recipients with any click ÷ delivered |
| Genuine click rate | Distinct recipients with at least one genuine (`likely_human`) click ÷ delivered. Under rules v2 a genuine click needs a score ≥ 0.75 **and** strong evidence: the click page's browser check passed, a residential/business ISP, or a reply |
| Automated / uncertain / unknown | Click events by classifier class, under the current ruleset version |
| Opens | Shown as a secondary signal. Apple Mail Privacy Protection opens are classed `machine_open`. Open tracking is off by default per business. |

The classifier gives every event a class, a 0–1 score, a confidence and the list of rules that fired. You can see these in the event inspector. The rules are in `packages/engagement/src/rules/`; v2 is current. To change them, add a new version; never edit a released one. After deploying a new version, run `npm run db:reclassify` once. It classifies existing events under the new version and rebuilds the reports; earlier versions' results are kept for comparison.

### How genuine clicks are detected

A tracked link goes to a small landing page first. A person's browser runs a tiny script there, reports one yes/no ("is this browser automated?") and is redirected immediately. Email security scanners and link checkers fetch the URL without running scripts, so they never report. Headless bots that do run it usually declare themselves automated, which is decisive. People without JavaScript still get through via a no-script redirect; their clicks land in "needs review".

## What is built and what is not

**Built and tested**
- Schema and RLS.
- Authentication and permissions.
- Group, business and campaign reporting UI.
- Event inspector and CSV export.
- Engagement classifier.
- Tracking edge and unsubscribe.
- Pre-send eligibility check.
- Genuine-click detection (rules v2 with the click-page browser check).
- Privacy requests: access export, objection and erasure, plus automatic removal of IP and browser data.
- Quick search (Ctrl+K) across pages, businesses and campaigns.
- Rollups.
- Outbox, worker jobs and partition maintenance.

**Not built yet** (the UI marks these as "Not built yet")
- **Sending:** there is no message dispatch and no provider adapters (Google Workspace, Microsoft 365, SMTP or ESP). The worker sends no email.
- Contacts management and import.
- Templates editor.
- Workflow builder (React Flow).
- Campaign creation.
- Domains and deliverability settings screens.
- Reply and bounce ingestion from providers.
- PDF reports.
- Audit log UI.
- User management.
- MFA.
- Automatic deletion of inactive contacts (IP and browser data is already removed automatically).

Docker files are written but have not been run in this environment.
