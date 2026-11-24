# Alerts: environment and scheduler setup

## Backend environment (Vercel)

| Variable | Purpose |
| --- | --- |
| `JOBS_SECRET` | Shared secret for `/api/v1/internal/jobs/*`. Use a long random string. |
| `SMTP_HOST` `SMTP_PORT` `SMTP_USER` `SMTP_PASS` | Resend SMTP: `smtp.resend.com`, `465`, user `resend`, pass = your Resend API key. |
| `EMAIL_FROM` | `Proptriz <info@proptriz.com>` (domain must be verified in Resend). |
| `FIREBASE_PROJECT_ID` `FIREBASE_CLIENT_EMAIL` `FIREBASE_PRIVATE_KEY` | Service-account values for firebase-admin (see Firebase below). Keep the key's `\n` characters as typed in the JSON, or paste it with real line breaks. |
| `ADMIN_API_USERNAME` `ADMIN_API_PASSWORD` | Basic-auth login for the admin send routes. |
| `SUPPORT_EMAIL` | Optional. Appeal contact shown in the "account suspended" notice, e.g. `support@proptriz.com`. Left out of the message when unset. |

## Firebase (push)

One Firebase project serves web, Android and iOS.

1. Firebase console -> Project settings -> General -> add a **Web app**. Its config gives the frontend
   `NEXT_PUBLIC_FIREBASE_API_KEY`, `_AUTH_DOMAIN`, `_PROJECT_ID`, `_STORAGE_BUCKET`, `_SENDER_ID` (messagingSenderId), `_APP_ID`.
2. Project settings -> Cloud Messaging -> make sure **Firebase Cloud Messaging API (V1)** is Enabled, then under
   **Web Push certificates** generate a key pair. The public key is the frontend `NEXT_PUBLIC_FIREBASE_VAPID_KEY`.
3. Project settings -> Service accounts -> **Generate new private key**. From the downloaded JSON, set on the backend:
   `FIREBASE_PROJECT_ID` = `project_id`, `FIREBASE_CLIENT_EMAIL` = `client_email`, `FIREBASE_PRIVATE_KEY` = `private_key`.
   Treat the file as a password; do not commit it.
   Easier and less error-prone: set a single variable `FIREBASE_SERVICE_ACCOUNT_JSON` to the whole file's contents
   (or to its base64: `node -e "console.log(require('fs').readFileSync('key.json').toString('base64'))"`).
   If it is set, the three variables above are not needed. The key is repaired automatically if quotes, spaces or
   `\n` sequences got mixed in while pasting.
4. The frontend and backend must use the same Firebase project, or tokens are rejected as invalid.
5. Redeploy both after changing variables. Every person must press the Push switch again once, because
   tokens from the old project do not work in the new one (old tokens are removed automatically when FCM rejects them).

Web push notes: iPhone needs the site added to the Home Screen first; Pi Browser cannot receive web push.

## Resend

1. Add `proptriz.com` in Resend, then add the SPF, DKIM and DMARC records it shows at your DNS host.
2. Wait for "Verified", then create an API key and use it as `SMTP_PASS`.

## Scheduler (Cloudflare Worker, free tier)

```
cd scheduler
npx wrangler deploy
npx wrangler secret put JOBS_SECRET   # same value as on Vercel
```

One trigger, every 5 minutes, calls `POST /internal/jobs/tick`. The backend runs every job that is due, most overdue first, within a time budget (`JOBS_TICK_BUDGET_MS`, default 8000 ms, to stay under the Vercel function limit; raise it only if you raise the function's maxDuration). Each job runs at most once per slot of its `everyMinutes` (clock-aligned: an hourly job runs once each hour), and `job_runs` is the lock, so overlapping calls never run a job twice. New jobs need no Worker change.

| Every | Job | What it does |
|---|---|---|
| 5 minutes | `process-alert-events` | Finishes new-listing matching that was cut short or never started (the publishing request does its own matching first; on Vercel that can be stopped early, so this is the safety net) |
| 10 minutes | `send-held` | Sends pushes held back during quiet hours |
| hour | `daily-digest` | Emails each person at their local digest hour |
| hour | `expiry-warnings` | Warns agents about listings expiring in about 3 days and 1 day |
| hour | `expire-stale` | Marks listings past their expiry date as expired (audited as `property.expire_stale` by "system") and tells each owner, with a link to renew or edit |
| 30 minutes | `image-cleanup` | Deletes uploads that were never saved and retries Cloudinary deletions that failed (see docs/image-cleanup.md) |

Backup: after an authenticated request, each server instance also runs a tick at most once every 5 minutes, after the response is sent (`JOBS_LAZY_TICK=off` turns this off). Admins can press **Run all due now** on the System page; it shows the last tick and warns when there has been none for 15 minutes.

After this change, redeploy the Worker so it has the single trigger (`npx wrangler deploy`).
Check health at `GET /api/v1/internal/jobs` (send `x-job-secret`): `healthy: false` means a job is overdue.

## Upgrade note: device tokens

`device_tokens` documents now link to the user with an ObjectId field `user` (was the string `userId`).
Old rows are ignored, so people re-register on next app open. To clean up: `db.device_tokens.deleteMany({ user: { $exists: false } })`.

## Saved searches (phase 2)

New collections `saved_searches` and `alert_events` are created on first use. Their indexes are built when the app starts, so deploy once and let it run before the first listing is published.
`alert_events` rows delete themselves after 30 days. A person can keep up to 3 saved searches on the free plan (`src/config/plans.ts`); people who saved more before keep them all but cannot add one until they are under the limit. "Want more? Tell us" clicks are stored in `feature_interest` (one row per person and feature).

How a new listing reaches people: publishing writes one `alert_events` row, the response is sent, then matching runs: one indexed lookup finds the saved searches that cover the listing (area, rent or sale, type, price), keywords are checked in memory, and each person gets one alert through the router (inbox always; push, email as their settings allow). A search set to "daily" never pushes; it goes to the inbox and the daily digest email. If matching is cut short, `process-alert-events` resumes it from where it stopped.

API (all need sign-in; a person only sees their own searches):
`GET /api/v1/alerts/searches`, `POST /api/v1/alerts/searches`, `PATCH /api/v1/alerts/searches/:id`, `DELETE /api/v1/alerts/searches/:id`, `GET /api/v1/alerts/searches/preview`.

Agent alerts: an "enquiry" alert goes to the owner the first time a person taps Call, Email or Chat on their listing (one alert per person per listing). "Expiring" alerts go out about 3 days and 1 day before a listing expires.

Not covered yet: price-drop and relist alerts (phase 3), and radius ("near me") searches; searches are by area, rent or sale, type, price and keywords.

## Moderation notices

Admin decisions reach the person as type `system` alerts (always on; the per-type switches do not apply):
a listing hidden, made visible again or given another status by an admin, a listing deleted (with the reason), an
account suspended (reason, plus `SUPPORT_EMAIL` to appeal) and an account reinstated. Deletions, suspensions and
reinstatements are also emailed straight away, because the listing or the sign-in is gone.

Suspending with "hide listings" flags exactly the listings it hides (`hidden_by_suspension`, ids also on the audit
row). Unsuspending brings back only those; one whose expiry date passed meanwhile comes back as `expired`. A listing an
admin changes during the suspension keeps the admin's status. Suspensions made before this change have no flags, so
their hidden listings are not brought back automatically.
