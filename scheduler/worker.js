// Proptriz scheduler: a Cloudflare Worker that calls the backend's tick endpoint.
// Vercel Hobby cron only runs once a day, so this does the frequent runs for free.
//
// One trigger (see wrangler.toml): every 5 minutes -> POST /internal/jobs/tick.
// The backend decides which jobs are due (each job's `everyMinutes`), runs the
// most overdue first within its time budget, and locks each job in job_runs,
// so a slow or doubled call never runs a job twice. New jobs need no change here.
//
// Secrets (wrangler secret put ...):  JOBS_SECRET
// Vars (wrangler.toml):               API_BASE, e.g. https://api.proptriz.com/api/v1

async function tick(env) {
  const res = await fetch(`${env.API_BASE}/internal/jobs/tick`, {
    method: 'POST',
    headers: { 'x-job-secret': env.JOBS_SECRET },
  });
  if (!res.ok) throw new Error(`tick failed with ${res.status}`);
  return res.status;
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
};
