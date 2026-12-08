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
