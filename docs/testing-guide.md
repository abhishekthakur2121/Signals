# Testing Signal end to end (free, local)

This guide gets the whole platform running on one computer at no cost: outbound campaigns, genuine-click
detection with the hidden bot-trap link, lead scoring and assignment to an owner (for example Jonathan),
the prebuilt workflows, and inbound website forms.

By default **no email leaves your computer**. Every email goes to the app's **Test inbox** page.

---

## 1. Start everything

You need Node.js 22 or later. Docker, Redis and a Postgres install are not needed.

```powershell
npm install
npm run stack
```

The first run does four things:

1. Downloads and starts a private PostgreSQL 17 on port 5433. Its data is kept in `.signal-local/`, which is git-ignored.
2. Creates the tables.
3. Loads demo data for the six businesses. This takes about a minute.
4. Builds the web app. This takes a few minutes, and happens again only after code changes.

It then starts three services:

| Service | Address | What it does |
|---|---|---|
| Web app | http://localhost:3000 | The screens you use |
| Tracking | http://localhost:3100 | Click and open links, unsubscribe, website forms |
| Worker | (no port) | Sends emails, scores leads, runs workflows |

Sign in with the test users listed in `apps/web/.env.local`; `SEED_PASSWORD` in that file is the password.
Press **Ctrl+C** to stop everything.

- **Live reload while editing code:** set `STACK_WEB=dev` in `apps/web/.env.local`. The dev server needs about 2 GB of free memory.
- **Start over with fresh demo data:** stop the stack, delete the `.signal-local/pgdata` folder, and run `npm run stack` again.

---

## 2. Set up the lead owners

Go to **Leads → Owners, scoring & website forms**. Each business starts with two placeholder owners,
"Jonathan" and "Priya (sales desk)", whose addresses end in `@example.com`.

1. Change them to real names and addresses, for example Jonathan's work address.
2. Switch off anyone who should not receive leads.

New leads are shared between the active owners in turn (round robin).

On the same page:

- **Lead threshold** (default 30 points) is when someone becomes a lead and is assigned to an owner.
- **Hot threshold** (default 60 points) marks the lead as hot.

How points are earned:

| Signal | Points |
|---|---|
| First genuine click on an email | 30 (so one real click makes a lead) |
| Genuine click on another link | 10 |
| Opened by a person (only if open tracking is on) | 5 |
| Reply | 50, and the owner is assigned straight away |
| Website enquiry | 60, and the owner is assigned straight away |
| Bot or scanner click | 0, and it never creates a lead |

---

## 3. Run a test campaign

1. **Contacts → Add a contact.**
   - Use an address you control, or any made-up address while in test mode.
   - Set the type to *Company* (corporate) and the lawful basis to *Legitimate interests*.
   - Add a tag such as `e2e-test`.
2. **Email templates → New template.**
   - Write a short plain-text email that contains a link, for example `https://example.com/demo`.
   - Placeholders: `{{first_name|there}}`, `{{company}}`, `{{sender_name}}`.
3. **Mailboxes.** Each demo business already has mailboxes. Check that one is *Active*.
4. **Campaigns → New campaign.**
   - Choose the tag. The page shows how many people can be emailed and why the others are left out (opt-outs, no lawful basis, PECR).
   - Choose the template and the mailbox.
   - Tick the confirmation box and select **Start campaign**.
5. **Test inbox.** The email appears within a few seconds.
   - It contains your tracked link and an unsubscribe line.
   - It also contains a hidden bot-trap link. You cannot see it in the email, but it is in the HTML.

### Click like a real person

**Wait about 5 minutes** after the email arrives, then click the link in the Test inbox. It opens in a new tab.

- Clicks within the first minute look like a corporate email scanner and are not counted as genuine.
- Clicks between 1 and 5 minutes count for less.
- The landing page runs a quick check that a real browser is present.

Within about a minute:

- **Leads** shows the person as *New*, with 30 points, assigned to the first owner.
- **Test inbox** shows an *Owner alert* email to that owner, with a link to the lead.
- **Workflows** shows the follow-ups waiting for this email.

### See a bot click

A bot clicks the hidden link. A person never sees it, so cannot click it. To simulate a bot, open the
email in the Test inbox, choose **HTML source**, copy the link from the hidden anchor (`aria-hidden="true"`,
near the end), and request it from a script, for example `curl.exe -s "<link>"`.

- The click is recorded as automated and scores 0.
- If a bot clicks a normal link too, that click is also marked as automated.
- A person whose only clicks are bot clicks gets the `bot-clicks-only` tag, and never becomes a lead.

---

## 4. The prebuilt workflows

Every business gets these automatically. You can switch them on or off, and change the wait times and messages, under **Workflows**.

| Workflow | Default | What it does |
|---|---|---|
| Genuine click → lead for an owner | On | Scores real clicks, assigns an owner at the threshold, and emails the owner |
| Reply → hot lead, stop follow-ups | On | +50 points, assigns an owner, stops every follow-up to that person |
| Website enquiry → lead for an owner | On | Creates the contact and the lead, and assigns an owner straight away |
| New lead not actioned → remind owner | On | Reminds the owner once if the lead is still *New* after 24 hours |
| No engagement → one follow-up | On | 3 days after delivery, if no genuine click, open or reply |
| Opened, no click → follow-up | On | 2 days after a human open with no click. Needs open tracking on |
| Clicked, no reply → follow-up | Off | 2 days after a genuine click with no reply |
| Bot-only clicks → tag | On | Tags people whose clicks all came from bots |
| Unsubscribe, objection or bounce → stop | Always on | Required by law |

Rules that apply to every follow-up:

- At most one follow-up is sent per original email.
- It is sent in the same thread ("Re: …").
- It goes through the same pre-send checks as the original: opt-outs, suppressions, lawful basis and daily limits.
- It is cancelled if the person replies, unsubscribes or bounces, or if the owner moves the lead on from *New*.

To test a follow-up without waiting days, set its wait time to 1 hour under **Workflows → Settings**.
The worker checks for due follow-ups every minute.

---

## 5. Test an inbound website form

Go to **Leads → Owners, scoring & website forms → Website forms**.

1. Create a form.
2. Copy the HTML snippet into any web page, or into a local `.html` file opened in your browser.
3. Submit the form. The person appears as a lead with 60 points, assigned to an owner, and the owner alert appears in the Test inbox.

Spam protection:

- The snippet has a hidden field called `website`. Bots fill it in; people never see it. Those submissions are thanked and thrown away.
- Each network (IP) address can submit at most 5 times per form every 10 minutes.
- Each form has a daily cap.

---

## 5b. Deliverability

Open **Deliverability**.

- **Domain health.** Select **Check now** to look up SPF, DKIM, DMARC and MX for each sending domain. Each check shows pass, warn or fail and what to change. Set the DKIM selector and your provider's SPF include on the domain if they are not Google, Microsoft or SES. The worker re-checks every domain once a day (`DNS_CHECK_HOURS`).
- **Warm-up.** Under a mailbox, open **Warm-up settings**: start date, day-1 volume (e.g. 20), daily growth (e.g. 20%) and target. Today's limit is the lower of the daily limit and the ramp; the **Mailboxes** page shows it too.
- **Auto-pause** is on by default: after 50 emails, a campaign (or a mailbox, over the last 7 days) is paused if hard bounces pass 5%, spam complaints pass 0.3% or unsubscribes pass 2%. An alert appears on the page and the owners and admins get an email (in the Test inbox in test mode). After fixing the cause, resume it; only new sends count from then on. Change the limits under **Safety settings**.
- **Send windows and A/B tests** are options on **Campaigns → New campaign**. A send window (e.g. Mon–Fri 09:00–17:00) uses each contact's time zone (CSV column `timezone`, e.g. `America/New_York`), or the business time zone. A/B tests split recipients evenly between 2–4 subject lines; with auto-winner, only the test portion is sent first and the rest get the subject with the best genuine-click rate after the wait. Results are on the campaign report.

---

## 6. Send real email (free tiers)

Only do this once the flow above works. Add these lines to `apps/web/.env.local` and restart `npm run stack`.

### Option A: Brevo (free plan, 300 emails a day)

1. Create a Brevo account.
2. Verify your sender address or domain.
3. Create an SMTP key under **SMTP & API**.

```
EMAIL_MODE=smtp
SMTP_URL=smtp://YOUR_BREVO_LOGIN:YOUR_SMTP_KEY@smtp-relay.brevo.com:587
EMAIL_ALLOWLIST=you@yourcompany.com,jonathan@yourcompany.com
```

### Option B: Gmail or Google Workspace (app password)

1. Turn on 2-step verification.
2. Create an app password.
3. Encode the `@` in the username as `%40`.

```
EMAIL_MODE=smtp
SMTP_URL=smtps://you%40gmail.com:APP_PASSWORD@smtp.gmail.com:465
EMAIL_ALLOWLIST=you@gmail.com
```

### Safety rails

- **`EMAIL_ALLOWLIST` is required.** Only those addresses (or `@yourdomain.com`) receive anything, including owner alerts. The worker refuses to start in smtp mode without it.
- **`EMAIL_ALLOW_ALL=1`** removes the allowlist. Set it only when you are ready to email real prospects.
- **Mailbox address must match the provider.** The mailbox's address in **Mailboxes** must be an address your SMTP provider lets you send from.
- **Separate servers per mailbox.** Set the mailbox's *SMTP setting name* to, for example, `SMTP_URL_SALES`, and add `SMTP_URL_SALES=...` to the env file.
- **Pacing.** Sending is spaced at least `SEND_MIN_GAP_SECONDS` (default 20) per mailbox and stops at each mailbox's daily limit.

### Tracking links outside your computer

Links in real emails must reach the tracking service from the internet. A free Cloudflare quick tunnel does this with no account:

```powershell
cloudflared tunnel --url http://localhost:3100
```

Put the `https://….trycloudflare.com` address it prints into `apps/web/.env.local` as `TRACK_ORIGIN=...`, then restart the stack.
New campaigns use it. Campaigns that already started keep their old links.

### Replies and bounces (optional)

To read replies and bounces from a mailbox, add:

```
IMAP_URL=imaps://you%40gmail.com:APP_PASSWORD@imap.gmail.com:993
```

The worker checks every 2 minutes. It opens the mailbox read-only and only looks at mail that arrives after it starts.

- **Replies** make the person a hot lead and stop their follow-ups.
- **Hard bounces** suppress the address.

---

## 7. What to expect and known limits

- **Click timing.** Genuine-click detection is strongest with a real browser and real network data. Locally there is no network (ASN) data, so the browser check carries most of the weight. Clicking within a minute of delivery is always treated as a scanner.
- **Opens are a weak signal.** Apple Mail and corporate scanners load images automatically. Open tracking is off by default and opens only ever add 5 points.
- **Throughput.** The local stack runs one worker without Redis, which is enough for testing. Set `REDIS_URL` for production queues.
- **What test mode affects.** Test mode (`EMAIL_MODE=capture`) affects sending only. Tracking, scoring, workflows and lead assignment all behave exactly as they would live.

---

## 8. Team and security

Everything here is under **Settings** (Users, Security, API keys, Webhooks) and **Audit logs**. Owners,
admins and group admins can manage them; every change is written to the audit log.

### Invite a user

1. **Settings → Users → Invite someone.** Enter an address and a role.
2. Open **Test inbox**: the invitation email appears within about 10 seconds.
3. Open its link in a private window, choose a name and a password (12+ characters), then sign in.

The link works once and expires after 72 hours. On the Users page you can change roles, deactivate
someone (this signs them out everywhere) and reactivate them. The last active owner of a business cannot
be demoted or deactivated, and only owners or group admins can grant or remove the owner role.

### Two-factor login

1. User menu (top right) → **Two-factor login → Set up**. Scan the QR code with an authenticator app
   (or type the key), enter the 6-digit code, and save the 10 recovery codes shown.
2. Sign out and in again: after the password Signal asks for the code. A recovery code works instead, once.
3. **Settings → Security → Require two-factor login** makes it compulsory for everyone who can open that
   business: people without it are sent to set it up before they can do anything else.

Five wrong codes lock the account for 15 minutes, like wrong passwords.

### API keys

**Settings → API keys → Create key**, then copy the key (it is shown once):

```powershell
curl.exe -H "Authorization: Bearer sig_..." http://localhost:3000/api/v1/leads
curl.exe -H "Authorization: Bearer sig_..." http://localhost:3000/api/v1/contacts
curl.exe -X POST -H "Authorization: Bearer sig_..." -H "Content-Type: application/json" `
  -d '{\"email\":\"sam@company.test\",\"recipient_type\":\"corporate\",\"lawful_basis\":\"legitimate_interests\"}' `
  http://localhost:3000/api/v1/contacts
```

Read keys can list; read-and-write keys can also add contacts. Each key is limited to
`API_RATE_LIMIT_PER_MINUTE` requests a minute (default 120).

### Webhooks

1. Start a tiny local receiver that prints what it gets:

   ```powershell
   node -e "require('http').createServer((q,s)=>{let b='';q.on('data',c=>b+=c);q.on('end',()=>{console.log(q.headers['x-signal-signature'],b);s.end()})}).listen(4000)"
   ```

2. **Settings → Webhooks → Add endpoint** with `http://localhost:4000/hook` (the local stack allows
   localhost; production allows only public `https://` addresses) and pick the events.
3. **Send test event**, then open **Delivery log** to see the response code. Real events (a new lead,
   a hot lead, an assignment, a reply, an unsubscribe, a website form) are sent the same way.

Requests carry `X-Signal-Signature: t=<time>,v1=<HMAC-SHA256>`; the Webhooks page shows how to check it.
Failed deliveries are retried up to 8 times with growing gaps.

### Audit log

**Audit logs** lists every recorded action, newest first, with filters for person, action, dates and text.
**Export CSV** needs the export permission, and the export itself is recorded.
