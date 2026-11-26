# Proptriz alerts and notifications: build brief

Full plan (Claude Doc): https://claude.ai/artifact/PubpUssHuvMXsZ6SPFiMKJ
Written 16 Nov 2026. Status (22 Nov 2026): phases 0 and 1 and `ft-postcode` are merged into `dev` in both repos. Phase 2 is written, tested and committed on `ft-alerts-phase-2` in both repos (backend commit `6532d46`, frontend commit `9a70b33`), delivered as git bundles; NOT yet on GitHub because Claude's GitHub App access to the proptriz org lapsed (push returns 403). WhatsApp is being finished separately, see `claude/whatsapp-handoff.md`.

## Owner's answers (16 Nov 2026)
- Backend is on Vercel Hobby, so the scheduler needs an external trigger. Built as a Cloudflare Worker (`scheduler/` in the backend); GitHub Actions is the alternative.
- Mobile apps will be React Native (Expo).
- Email: alerts are sent from `info@proptriz.com` through Resend; the owner can add DNS records for `proptriz.com`. Backend settings: `SMTP_HOST=smtp.resend.com`, `SMTP_PORT=465`, `SMTP_USER=resend`, `SMTP_PASS=<Resend API key>`, `EMAIL_FROM_ADDRESS=info@proptriz.com`, `EMAIL_FROM_NAME=Proptriz`. The domain must be verified in Resend (DNS records) before anything sends.
- WhatsApp: now being built (templates registered with Meta), see the WhatsApp handoff doc.

## Repos and branches
- Backend: `proptriz/proptriz-backend` (Express, TypeScript, Mongoose 8, deployed on Vercel serverless).
- Frontend: `proptriz/proptriz-frontend` (Next.js 15, React 19, Tailwind, i18n in en/fr/sw, runs mostly inside the Pi Browser).
- Research branch: `ft-notification` in both repos. Leave it untouched.
- Work branches: `ft-alerts` (phase 0), `ft-alerts-phase-1`, `ft-alerts-phase-2` (cut from `dev`). One pull request per phase per repo, into `dev`.

## Phase 0: done, merged
Safe endpoints (token/test need sign-in; admin sends use HTTP Basic; open `/test-login` and `/custom` removed), Firebase start-up no longer throws, alert wording in `notificationCopy.ts` (en/fr/sw), WhatsApp off unless `WHATSAPP_ENABLED=true`, generated service worker from `NEXT_PUBLIC_FIREBASE_*`.

## Phase 1: Foundation, done, merged
Backend
- Router (`alertRouter.service.ts`): inbox row always written first (it is also the delivery log); push goes to devices seen in the last 30 days, held during quiet hours (never dropped), capped at 10 instant pushes per local day; email is the fallback through a daily digest (`pending` if no push went out, `after_24h` if a push was sent or held); a type switch turned off creates no alert; dedupe by unique `{user, dedupeKey}`; rows expire after 90 days.
- Settings v2: `timezone`, `language`, `quietHours` (default on, 21:00 to 07:00), `digestHour` (default 8), per-type switches.
- Inbox API: `GET /notifications` (cursor), `GET /notifications/unread-count`, `POST /notifications/read`, `POST /notifications/:id/open`. Test alert `POST /notifications/test`, limited to 3 an hour.
- Tracked links: `https://proptriz.com/n/:id?c=push|email`; backend `GET /api/v1/n/:id` redirects only to the stored URL.
- Scheduler: `POST /api/v1/internal/jobs/:name` and `GET /api/v1/internal/jobs`, protected by `JOBS_SECRET`. Worker and setup notes: `scheduler/`, `docs/alerts-setup.md`.
- `device_tokens` links to the user with ObjectId field `user`; old rows are ignored.
Frontend: header bell with unread badge, inbox page `/notifications`, tracked link page `/n/[id]`, settings screen, all strings in en/fr/sw (`alerts_*` keys).

## Phase 2: Saved searches + new-listing alerts + contact and expiry alerts (written, pending push and PR)
Backend (176 tests pass in 15 suites, tsc clean)
- Saved search = the filter sheet saved with a name (max 10 per person, `saved_searches`). Fields: listedFor, category, min/max price, keywords (max 5), one location, frequency `instant` or `daily`, active, matchCount, lastMatchedAt. Unique per `{user, fingerprint}` so the same search cannot be saved twice.
- Location is ONE indexed key per search (`pc:LA-11-U34` for postcodes, `pl:NG|lagos|eti-osa` for places). A listing computes all keys that cover it, so matching is one `$in` lookup. Radius and near-me searches are NOT supported.
- Publishing writes an `alert_events` row (unique per property, 30-day expiry), replies, then matches after the response (`afterResponse`). The scheduler job `process-alert-events` (every 5 min) resumes anything cut short by Vercel; an event is marked failed after 5 attempts.
- One alert per person per listing; instant if any of their matching searches is instant; daily searches get inbox plus digest email and no push (router option `push: 'never'`). The owner and suspended users are skipped. Keywords must all appear (checked in memory).
- Contact alert: the first contact by a person on a listing alerts the owner (`firstContact`); repeat contacts do not.
- Expiry warnings: job `expiry-warnings` (hourly) sends a warning 3 days and 1 day before a listing expires, once per listing and expiry date.
- API (all need sign-in, user always from the session): `GET /alerts/searches`, `GET /alerts/searches/preview` (count up to 100), `POST /alerts/searches`, `PATCH /alerts/searches/:id`, `DELETE /alerts/searches/:id`. Errors: 400 invalid or duplicate, 409 limit reached, 404 not found.
- Cloudflare Worker crons changed (`*/5` process-alert-events, `*/10` send-held, hourly daily-digest plus expiry-warnings): REDEPLOY the Worker (`cd scheduler && npx wrangler deploy`).
Frontend (tsc clean, 6 unit tests; `next build` could not run in the sandbox because Google Fonts is blocked, run it on Netlify)
- "Alert me about new listings" panel in the filter sheet (name, instant or daily, live match count, needs sign-in, notes that map-pin searches cannot be saved), new page `/notifications/searches` (list, pause/resume, instant/daily switch, delete, match count, last matched), link from the inbox page, strings in en/fr/sw (`saved_*` keys), minimal `jest.config.js`.
Done when: saving a search in Explore, then publishing a matching listing from another account, puts an alert in the inbox (and a push or email) within a few minutes.
Not verified: matching on a real MongoDB (the query was tested with `sift`, Mongoose's own evaluator), load, and the French and Swahili wording (needs a native speaker).
After deploying: let the backend start once so the new indexes build; redeploy the Worker.

## Follow-ups
- Restore Claude's GitHub access to the proptriz org (reinstall the Claude GitHub App or reconnect GitHub in claude.ai connectors), then push `ft-alerts-phase-2` from the bundles and open one PR per repo into `dev`.
- SECURITY: rotate `JWT_SECRET` (12 characters, weak) and `JOBS_SECRET` (leaked in chat); revoke the old WhatsApp token; see the WhatsApp handoff doc.
- Set in Vercel (backend): `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `SMTP_*`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME`, `APP_PUBLIC_URL`, `ADMIN_API_USERNAME`, `ADMIN_API_PASSWORD`, `JOBS_SECRET`. Frontend: `NEXT_PUBLIC_FIREBASE_*`.
- `proptriz.com/n/:id` must serve the frontend route `/n/[id]`.
- Swahili and French wording should be checked by a native speaker.

## Design in one paragraph
One pipeline: listing published/edited -> write a small event row -> match the listing against saved searches (reverse query on indexed location keys + category + rent/sale + price; keywords checked in memory; unique record per user/listing/type) -> route per person (always in-app inbox; push if a live device; email digest as fallback; quiet hours; cap of 10 instant alerts a day) -> send and log with tracked links. A scheduler calls `/internal/jobs/:name` for retries, held pushes, digests, weekly agent reports and expiry warnings.

## Collections
`saved_searches` and `alert_events` (30-day expiry) added in phase 2; `notifications` (inbox + delivery log, 90-day expiry) and `job_runs` in phase 1. Still to come: `listing_stats_daily` (180-day expiry), `area_follows`. Extended in phase 1: `notification_settings`, `device_tokens`.

## Phases
0. Make the branch safe (done). 1. Foundation (done). 2. Saved searches + new-listing alerts + contact and expiry alerts (written, pending push). 3. Listing-change alerts. 4. Agent stats (shown, visits, contacts, saves; weekly report). 5. Demand insight for agents (counts only, groups of 3+). 6. Mobile readiness (association files, app tokens). 7. WhatsApp (in progress separately).
First release = phases 0 to 2.

## Constraints 
- Pilot stage, no revenue: stay on free tiers; WhatsApp is paid per message.
- Android and iOS apps (React Native, Expo) are planned: keep tokens platform-neutral, put a https://proptriz.com link in every alert, one Firebase project for all platforms.
- All user-facing strings in English, French and Swahili.
