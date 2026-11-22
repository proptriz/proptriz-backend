// Proptriz alert scheduler: a Cloudflare Worker that calls the backend's job endpoints.
// Vercel Hobby cron only runs once a day, so this does the frequent runs for free.
//
// Triggers (see wrangler.toml):
//   */5 * * * *   -> process-alert-events (new-listing matching that was cut short)
//   */10 * * * *  -> send-held     (push held back during quiet hours)
//   0 * * * *     -> daily-digest and expiry-warnings (hourly)
//
// Secrets (wrangler secret put ...):  JOBS_SECRET
// Vars (wrangler.toml):               API_BASE, e.g. https://api.proptriz.com/api/v1

const JOBS_BY_CRON = {
  '*/5 * * * *': ['process-alert-events'],
  '*/10 * * * *': ['send-held'],
  '0 * * * *': ['daily-digest', 'expiry-warnings'],
};

async function callJob(env, name) {
  const res = await fetch(`${env.API_BASE}/internal/jobs/${name}`, {
    method: 'POST',
    headers: { 'x-job-secret': env.JOBS_SECRET },
  });
  if (!res.ok) throw new Error(`${name} failed with ${res.status}`);
  return res.status;
}

export default {
  async scheduled(event, env, ctx) {
    const names = JOBS_BY_CRON[event.cron];
    if (!names) return;
    for (const name of names) ctx.waitUntil(callJob(env, name));
  },
};
