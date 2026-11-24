# Admin dashboard API

Base path: `/api/v1/admin`. Every route runs `verifyToken` then `requireAdmin`, so the caller
must be signed in (cookie or `Authorization: Bearer <jwt>`) **and** have `User.role === "admin"`.
Non-admins get `403`. The frontend dashboard lives at `/admin` (proptriz-test.netlify.app/admin,
proptriz.com/admin).

## Making the first admin

```bash
npm run make-admin -- someone@example.com      # email, user id or Pi username
npm run make-admin -- someone@example.com --revoke
```

Uses `MONGODB_URI` from `.env`. Run it once per environment (staging and production databases are separate).
After that, admins can promote others from the Users page. The API refuses to remove your own
admin role, to demote the last admin, or to suspend an admin.

## Account suspension

`User.status` is `active` (default) or `suspended`. A suspended user:

- gets `403 { code: "ACCOUNT_SUSPENDED" }` from every route behind `verifyToken`;
- gets the same `403` from `/users/authenticate/pi` and `/users/authenticate/google`, so no new token is issued.

Suspending can optionally mark the user's available listings `unavailable` (`hideListings: true`). Those listings are
flagged `hidden_by_suspension` (their ids are also on the audit row), and unsuspending brings back exactly those
(as `expired` if their date passed meanwhile). The person is told about the suspension (with the reason and
`SUPPORT_EMAIL` to appeal) and about the reinstatement, by email and in their inbox. Listing status changes and
deletions by an admin are also sent to the owner (see docs/alerts-setup.md, Moderation notices).

Actions the system takes by itself (the hourly `expire-stale` job) are audited with `admin_name: "system"` and no `admin`.

## Audit log

Every admin action writes one row to the `admin_actions` collection (who, what, target, details).
Read it with `GET /audit` or on the dashboard's System & audit page.

## Endpoints

| Method | Path | Body / query | What it does |
|---|---|---|---|
| GET | `/stats/overview` | `geo` | Headline counts: users (new, active, admins, suspended), listings (by status, expiring, stale), reviews, enquiries, landmarks, push/email reach |
| GET | `/stats/timeseries` | `metric=users\|logins\|properties\|reviews\|contacts\|alerts`, `days=1..365`, `geo` (properties, contacts) | Daily counts (UTC), zero-filled |
| GET | `/stats/breakdowns` | `geo` | Listings by category, rent/sale, currency, country, top regions, status; users by sign-in provider, user type, device platform |
| GET | `/stats/leaderboards` | `limit` | Top listers, most enquired listings, best rated |
| GET | `/stats/notifications` | `days` | Alerts created/opened, push and email outcomes, open channel |
| GET | `/geo/options` | `country, region, subregion` | The next geography level below the one given, with listing counts (cached 5 minutes) |
| GET | `/system` | | Scheduler job health (`lastTickAt`, `tickStale` after 15 minutes without a tick), NIPOST postcode coverage and 14-day usage |
| GET | `/users` | `q, role, status, sort=last_login, page, limit, geo` | Search by name, email, Pi username or id |
| GET | `/users/:id` | | Profile, settings, sign-in identities, devices, listings, activity, admin history |
| PATCH | `/users/:id/role` | `{ role: "admin" \| "user" }` | Promote / demote |
| POST | `/users/:id/suspend` | `{ reason, hideListings? }` | Suspend (reason required) |
| POST | `/users/:id/unsuspend` | | Lift a suspension |
| POST | `/users/:id/notify` | `{ title, body, path? }` | System alert to one user (inbox + push/email by their settings) |
| GET | `/properties` | `q, status, category, listed_for, geo, user, stale=true, page, limit` | Listing search |
| PATCH | `/properties/:id/status` | `{ status }` | Change a listing's status (e.g. hide it as `unavailable`) |
| DELETE | `/properties/:id` | `{ reason? }` | Delete a listing with its images, reviews, replies and enquiry records |
| POST | `/properties/expire-stale` | | Set `expired` on available listings past `expired_by` (max 1,000 per call) and tell each owner; also runs hourly |
| GET | `/reviews` | `q, maxRating, property, sender` | Review moderation queue |
| DELETE | `/reviews/:id` | `{ reason? }` | Delete a review and replies; recomputes the listing rating |
| GET | `/landmarks` | `q, category` | Crowd-sourced landmarks |
| DELETE | `/landmarks/:id` | | Delete a landmark |
| POST | `/notifications/broadcast` | `{ title, body, path? }` | Inbox row for every active user + push to live devices of push-enabled users (no email, ignores quiet hours) |
| POST | `/jobs/tick` | | Run every job that is due now, like the scheduler (audited as `job.run`, target `tick`) |
| POST | `/jobs/:name/run` | | Run one scheduled job now, due or not (409 while it is running) |
| GET | `/audit` | `action, target_type, target_id, page, limit` | Admin audit log |

`geo` is `country` (ISO-2), then optionally `region`, `subregion` and `area`, each only with the one above it.
`area` is the one "District / area" level: `pc:LA-11-U34` (a Nigerian postcode district, for listings that have one)
or `pl:<area name>`. Names match regardless of case and spacing (the saved-search normalisation). With a geography,
the overview counts listings in the area, enquiries and reviews on them, and users who have a listing there;
devices, opt-ins, landmarks and the user breakdowns stay global. `/users` filters to people with a listing there.

Indexes: none were added for the geography filters. Check on staging before adding one, for example
`db.properties.find({ country: "NG", "place.region": /^\s*lagos\s*$/i }).explain("executionStats")`, and add
`{ country: 1, "place.region": 1, "place.subregion": 1 }` only if `totalDocsExamined` is far above `nReturned`
on a slow call.

List endpoints return `{ items, total, page, limit, pages }`. Errors return `{ message }`
with `400` (bad input), `404` (not found) or `500`.
