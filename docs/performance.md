# Performance: speed and scale

This page covers what keeps Signal fast with 100,000+ contacts per business, the settings you can change, and how to run the load test.

## What is in place

| Area | What it does |
|---|---|
| **Indexes** | `packages/db/migrations/0008_performance.sql` adds indexes for the hot queries. Each index has a comment that explains which query it serves. The hot queries are: the lists, the dispatcher's claim of queued email, the daily-limit check, suppression lookups, the classifier's same-IP check, report link counts, and the overview date ranges. The indexes on `raw_events` are created on the partitioned parent, so every monthly partition gets them. If `pg_trgm` is available, contact search gets a trigram index. |
| **Lists** | Contacts, Leads, Campaigns and the Test inbox show 50 rows a page. Pages use keyset (cursor) pagination, so page 2,000 is as fast as page 1. Search, tab, tag and filters stay in the URL while you page. Totals are exact up to 10,000. Above that the app shows the database's estimate ("about 120,000"). No list reads a whole table. |
| **CSV import** | The file is streamed to `/api/contacts/import` and parsed record by record, so it is never held in memory. Each row is validated with the same rules as before. Repeated addresses are dropped. Rows are saved in batches of 1,000, with one multi-row `INSERT … ON CONFLICT` per batch. The page shows progress after every batch. When the import ends, you can download a CSV of every rejected row, with its line number and the reason. The GDPR rules are unchanged: an existing contact's status and lawful basis are never changed, and erased contacts are never re-added. |
| **Report caching** | The dashboard (overview) and campaign reports are cached for `REPORT_CACHE_SECONDS` (default 30). The cache key is the exact set of businesses the reader can see, so a user never receives data from a wider scope. Every cached entry is tagged per business. A business's tagged entries are cleared immediately when a campaign starts, pauses, resumes or is cancelled, and when contacts are added or imported. Permission checks still run on every request. Recipient-level data is never cached. |
| **Sending** | Each tick, the worker claims up to `SEND_BATCH` queued emails per business in a single transaction, using `FOR UPDATE SKIP LOCKED`, and runs the pre-send check on each one. It then sends with up to `SEND_CONCURRENCY` mailboxes in parallel. Each mailbox still sends one email at a time, in order, at least `SEND_MIN_GAP_SECONDS` apart in smtp mode, and stops at its daily limit. The scheduling logic is in `apps/worker/src/schedule.ts` and has its own tests. Starting a campaign queues all its emails with one set-based `INSERT`, not one round trip per contact. |

## Settings

Put these in `apps/web/.env.local` for `npm run stack`, or in the environment of each service.

| Variable | Default | Effect |
|---|---|---|
| `SEND_BATCH` | 50 | Emails claimed per business per worker tick (one tick every 5 s). This is the main throughput setting. The ceiling is roughly `SEND_BATCH ÷ 5 s` per business. |
| `SEND_CONCURRENCY` | 4 | Mailboxes sending at the same time. This only helps when several mailboxes have mail queued. Keep it below the worker's pool size. |
| `DB_POOL_MAX` | 10 (web, track); worker: `SEND_CONCURRENCY + 2`, at least 5 | Connections per process. The total across all processes must stay under Postgres `max_connections` (default 100). |
| `SEND_MIN_GAP_SECONDS` | 20 | The smtp-mode gap between two emails from one mailbox. This is a deliverability limit, not a speed limit. Leave it alone unless your provider allows faster sending. |
| `REPORT_CACHE_SECONDS` | 30 | How long dashboards and reports may be served from cache. `0` turns caching off. The maximum is 600. |
| `IMPORT_MAX_MB` / `IMPORT_MAX_ROWS` | 100 / 1,000,000 | Upper limits for one CSV file. |

In smtp mode, real sending speed is set by the mailboxes, not the server. One mailbox sends at most `86,400 ÷ SEND_MIN_GAP_SECONDS` emails a day, and never more than its daily limit (at most 5,000). To send more, add mailboxes. Capture mode has no gap, so it shows what the server itself can do.

## Load test

`npm run loadtest` runs against a running local stack. It needs no extra tools.

1. Start the stack in one terminal: `npm run stack`. Leave `EMAIL_MODE` at `capture`.
2. In a second terminal, run:

```powershell
npm run loadtest                                   # 100k contacts, 4 mailboxes, 60 s dispatch, 20k tracking requests
npm run loadtest -- --contacts=2000 --dispatch-seconds=20 --track-requests=2000 --concurrency=20
```

The load test runs these steps:

1. **Seeds contacts.** It adds `--contacts` contacts to one business (`--org=<slug>`, default: the first business alphabetically). All addresses are under `loadtest.invalid`, a reserved domain that can never receive mail. The contacts are tagged `loadtest-<run>`.
2. **Starts campaigns.** It creates `--mailboxes` test mailboxes (default 4) and one campaign per mailbox, and starts them in one transaction. It reports how long queueing took.
3. **Measures dispatch.** For `--dispatch-seconds` it counts accepted emails and reports emails per second. The worker started by the stack does the sending. Each test mailbox has the maximum daily limit of 5,000, so at most `5,000 × mailboxes` emails can go out per day.
4. **Hammers the tracking service.** It sends `--track-requests` requests to the open (`/o/…gif`) and click (`/c/…`) endpoints, `--concurrency` at a time, each with a correctly signed token. It reports p50, p95, p99 and maximum latency, requests per second, and a count of HTTP status codes.
5. **Cancels the test campaigns**, which drops their unsent emails. Pass `--keep` to skip this step.

Each option can also be set as an environment variable: `LOADTEST_CONTACTS`, `LOADTEST_MAILBOXES`, `LOADTEST_DISPATCH_SECONDS`, `LOADTEST_TRACK_REQUESTS`, `LOADTEST_CONCURRENCY`, `LOADTEST_ORG` and `LOADTEST_KEEP=1`. To point it somewhere other than the local stack, set `LOADTEST_DB_URL` (an owner connection), `TRACK_ORIGIN` and `TRACKING_SECRET`.

**Safety.** The load test stops and cancels its campaigns if it finds any email sent over SMTP. Its recipients cannot receive mail, and in smtp mode the allowlist would block them anyway. Run it only against a test stack.

**Cleanup.** The contacts, captured test emails and tracking events stay in the database. To start fresh, stop the stack and delete `.signal-local/pgdata`.

### Measured numbers

These numbers come from a small run (2,000 contacts) on a low-memory Windows laptop. Postgres, the tracking service and the worker all ran on that same machine. The settings were `SEND_BATCH=500` and `SEND_CONCURRENCY=4`, with 4 mailboxes in capture mode. Treat them as a floor, not a benchmark.

| Measure | Result |
|---|---|
| Seeding contacts | about 14,000 a second |
| Queueing 2,000 emails (campaign start) | 0.2 s |
| Dispatch, capture mode | about 60 emails a second sustained, and 230 a second while one batch is being sent (500 emails in 2.1 s) |
| Tracking, 20 parallel requests | about 450 requests a second; p50 42 ms, p95 60 ms, p99 76 ms; every response HTTP 200 |

Most of the dispatch time goes on the pre-send check. It runs once per email inside the claim transaction: about 3 s for a batch of 500. After that, a batch is sent in about 2 s. The full 100k run has not been measured here.

### Reading the results

- **Dispatch is close to `SEND_BATCH ÷ 5 s`.** The worker is waiting for its next tick. Raise `SEND_BATCH`.
- **Dispatch stays well below that.** A batch takes longer than a tick, so check the worker's database pool and the database's CPU and disk. `SEND_CONCURRENCY` only helps when several mailboxes have mail queued.
- **Tracking p99 climbs with concurrency, but p50 does not.** The tracking service's connection pool is saturated. Raise `DB_POOL_MAX` for the tracking service, or run more than one instance.
- **Throughput after a bulk load.** Run `ANALYZE` after any bulk load; the load test does this for you. Until autovacuum has collected statistics, the planner treats the new tables as empty.
