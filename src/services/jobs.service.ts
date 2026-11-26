// src/services/jobs.service.ts
// Scheduled jobs. The backend has no background workers (Vercel serverless),
// so an external scheduler calls POST /internal/jobs/tick every few minutes and
// the tick runs whatever is due. Each job does a bounded amount of work and
// returns; the next call continues.
//
// `job_runs` is both the history and the lock: a job is claimed atomically
// (status "running") before it runs and released with its result, so two
// ticks (Cloudflare, the lazy sweep, an admin click) never run it twice.

import logger from '../config/loggingConfig';
import { JobRun } from '../models/jobRun';
import { sendDailyDigests, sendHeldPushes } from './alertRouter.service';
import { processPendingEvents } from './listingMatcher.service';
import { sendExpiryWarnings } from './expiryWarnings.service';
import { runImageCleanup } from './imageCleanup.service';
import { expireStaleProperties, SYSTEM_ACTOR } from './admin/admin.service';
import { runPendingSends } from './admin/adminSend.service';
import { runDuplicateScan } from './duplicates/duplicates.service';
import { runPriceStats } from './review/priceStats.service';
import { runOpsWatch } from './ops/opsWatch.service';

interface JobDefinition {
  run: (now: Date) => Promise<Record<string, unknown>>;
  /** Runs once per slot of this many minutes (clock-aligned, so an hourly job runs once each hour). */
  everyMinutes: number;
  description: string;
}

export const JOBS: Record<string, JobDefinition> = {
  'send-held': {
    run: (now) => sendHeldPushes(now),
    everyMinutes: 10,
    description: 'Sends pushes that were held for quiet hours',
  },
  'process-alert-events': {
    run: (now) => processPendingEvents(now),
    everyMinutes: 5,
    description: 'Finishes new-listing matching that was cut short or never started',
  },
  'expiry-warnings': {
    run: (now) => sendExpiryWarnings(now),
    everyMinutes: 60,
    description: 'Warns agents about listings expiring in about 3 days and 1 day',
  },
  'daily-digest': {
    run: (now) => sendDailyDigests(now),
    everyMinutes: 60,
    description: 'Emails people whose digest hour it is in their time zone',
  },
  'expire-stale': {
    run: (now) => expireStaleProperties(SYSTEM_ACTOR, 200, now),
    everyMinutes: 60,
    description: 'Marks listings past their expiry date as expired and tells the owners',
  },
  'admin-sends': {
    run: (now) => runPendingSends(now),
    everyMinutes: 5,
    description: 'Finishes admin messages to many people that the request could not complete',
  },
  'duplicate-scan': {
    run: (now) => runDuplicateScan(now),
    everyMinutes: 15,
    description: 'Looks for possible duplicate listings (photos, location, price) and flags them for review',
  },
  'price-stats': {
    run: (now) => runPriceStats(now),
    everyMinutes: 1440,
    description: 'Typical prices per area; flags price outliers and address mismatches for review',
  },
  'ops-watch': {
    run: (now) => runOpsWatch(now),
    everyMinutes: 15,
    description: 'Checks for broken jobs, failing push or NIPOST, alert backlogs and unusual activity; alerts admins',
  },
  'image-cleanup': {
    run: (now) => runImageCleanup(now),
    everyMinutes: 30,
    description: 'Deletes orphaned uploads and retries Cloudinary deletions that failed',
  },
};

/** The tick's own row in job_runs (not a job): when it last ran. */
export const TICK_ROW = 'tick';
/** A "running" claim older than this is treated as abandoned (the function was killed). */
export const LOCK_TTL_MS = 10 * 60_000;
/** The tick is stale (scheduler stopped?) after this long. */
export const TICK_STALE_MS = 15 * 60_000;

/**
 * How long one tick may spend starting jobs. Keep it under the Vercel function
 * limit (10 s by default on Hobby); raise JOBS_TICK_BUDGET_MS if maxDuration is raised.
 */
export const tickBudgetMs = (): number => {
  const n = Number(process.env.JOBS_TICK_BUDGET_MS);
  return Number.isFinite(n) && n > 0 ? n : 8_000;
};

export class JobLockedError extends Error {
  status = 409;
}

export const isKnownJob = (name: string): boolean => Object.prototype.hasOwnProperty.call(JOBS, name);

const periodMs = (job: JobDefinition) => job.everyMinutes * 60_000;
/** Start of the current slot: 13:00 for an hourly job at 13:42, 13:40 for a 5-minute job. */
export const slotStart = (now: Date, everyMinutes: number) => {
  const p = everyMinutes * 60_000;
  return new Date(Math.floor(now.getTime() / p) * p);
};

/**
 * Claim a job for this run. Atomic: only one caller wins. Without `force` the
 * job must also be due (not yet started in the current slot).
 */
export async function claimJob(name: string, now: Date, { force = false } = {}): Promise<boolean> {
  const job = JOBS[name];
  if (!job) throw new Error(`Unknown job: ${name}`);
  const filter: Record<string, unknown> = {
    name,
    $or: [{ lastStatus: { $ne: 'running' } }, { lastStartedAt: { $lt: new Date(now.getTime() - LOCK_TTL_MS) } }],
  };
  if (!force) filter.lastStartedAt = { $lt: slotStart(now, job.everyMinutes) };
  try {
    const doc = await JobRun.findOneAndUpdate(
      filter,
      { $set: { lastStartedAt: now, lastStatus: 'running' }, $unset: { lastError: 1 }, $inc: { runs: 1 } },
      { upsert: true, new: true },
    );
    return !!doc;
  } catch (err: any) {
    // The row exists but did not match (running, or already ran this slot): the upsert collides on `name`.
    if (err?.code === 11000) return false;
    throw err;
  }
}

/** Run a job that this caller has claimed, and release the claim with the result. */
async function runClaimed(name: string, now: Date) {
  try {
    const result = await JOBS[name].run(now);
    await JobRun.updateOne({ name }, { $set: { lastFinishedAt: new Date(), lastStatus: 'ok', lastResult: result } });
    return { name, status: 'ok' as const, result };
  } catch (err: any) {
    logger.error(`[Jobs] ${name} failed:`, err);
    await JobRun.updateOne(
      { name },
      { $set: { lastFinishedAt: new Date(), lastStatus: 'failed', lastError: String(err?.message ?? err).slice(0, 500) } },
    );
    throw err;
  }
}

/** Run one job now, due or not (manual runs). Refuses with JobLockedError while it is running. */
export async function runJob(name: string, now: Date = new Date()) {
  if (!JOBS[name]) throw new Error(`Unknown job: ${name}`);
  if (!(await claimJob(name, now, { force: true }))) throw new JobLockedError(`${name} is already running`);
  return runClaimed(name, now);
}

export interface DueJob {
  name: string;
  /** How late it is past its slot; never-run jobs are the most overdue. */
  overdueMs: number;
}

/** Jobs that have not started in their current slot and are not locked, most overdue first. */
export async function dueJobs(now: Date = new Date()): Promise<DueJob[]> {
  const runs = await JobRun.find({ name: { $in: Object.keys(JOBS) } }).lean();
  const byName = new Map(runs.map((r) => [r.name, r]));
  const due: DueJob[] = [];
  for (const [name, job] of Object.entries(JOBS)) {
    const last = byName.get(name);
    if (!last) {
      due.push({ name, overdueMs: Number.POSITIVE_INFINITY });
      continue;
    }
    const started = new Date(last.lastStartedAt).getTime();
    const locked = last.lastStatus === 'running' && now.getTime() - started < LOCK_TTL_MS;
    if (locked || started >= slotStart(now, job.everyMinutes).getTime()) continue;
    due.push({ name, overdueMs: now.getTime() - (started + periodMs(job)) });
  }
  return due.sort((a, b) => b.overdueMs - a.overdueMs);
}

export type TickJobResult =
  | { name: string; status: 'ok'; durationMs: number; result: Record<string, unknown> }
  | { name: string; status: 'failed'; durationMs: number; error: string }
  | { name: string; status: 'timeout'; durationMs: number }
  | { name: string; status: 'skipped'; reason: 'locked' | 'time' };

export interface TickSummary {
  startedAt: Date;
  durationMs: number;
  budgetMs: number;
  jobs: TickJobResult[];
}

/**
 * Run every due job, most overdue first, one at a time, until the time budget
 * is spent. A job still going when the budget runs out is reported as
 * "timeout" (it keeps its claim and releases it when it finishes, or the claim
 * expires after LOCK_TTL_MS if the function is stopped). Never throws for a job.
 */
export async function runDueJobs(
  now: Date = new Date(),
  { budgetMs = tickBudgetMs(), clock = () => Date.now() }: { budgetMs?: number; clock?: () => number } = {},
): Promise<TickSummary> {
  const t0 = clock();
  const elapsed = () => clock() - t0;
  const jobs: TickJobResult[] = [];

  for (const { name } of await dueJobs(now)) {
    const remaining = budgetMs - elapsed();
    if (remaining <= 0) {
      jobs.push({ name, status: 'skipped', reason: 'time' });
      continue;
    }
    if (!(await claimJob(name, now))) {
      jobs.push({ name, status: 'skipped', reason: 'locked' });
      continue;
    }
    const start = clock();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), remaining);
      (timer as any).unref?.();
    });
    const outcome = await Promise.race([
      runClaimed(name, now).then(
        (r) => ({ ok: true as const, result: r.result }),
        (err) => ({ ok: false as const, error: String(err?.message ?? err).slice(0, 200) }),
      ),
      timedOut,
    ]);
    if (timer) clearTimeout(timer);
    const durationMs = clock() - start;
    if (outcome === 'timeout') jobs.push({ name, status: 'timeout', durationMs });
    else if (outcome.ok) jobs.push({ name, status: 'ok', durationMs, result: outcome.result });
    else jobs.push({ name, status: 'failed', durationMs, error: outcome.error });
  }

  const summary: TickSummary = { startedAt: now, durationMs: elapsed(), budgetMs, jobs };
  try {
    await JobRun.updateOne(
      { name: TICK_ROW },
      {
        $set: {
          lastStartedAt: now,
          lastFinishedAt: new Date(),
          lastStatus: jobs.some((j) => j.status === 'failed') ? 'failed' : 'ok',
          lastResult: { durationMs: summary.durationMs, jobs: jobs.map((j) => ({ name: j.name, status: j.status })) },
        },
        $inc: { runs: 1 },
      },
      { upsert: true },
    );
  } catch (err) {
    logger.error('[Jobs] Could not record the tick:', err);
  }
  return summary;
}

/** When the tick last ran, or null if never. */
export async function getLastTickAt(): Promise<Date | null> {
  const row = await JobRun.findOne({ name: TICK_ROW }).select('lastStartedAt').lean();
  return row?.lastStartedAt ? new Date(row.lastStartedAt) : null;
}

/** Last run of every job, flagging any that is overdue (three missed runs). */
export async function getJobStatus(now: Date = new Date()) {
  const runs = await JobRun.find({ name: { $in: Object.keys(JOBS) } }).lean();
  const byName = new Map(runs.map((r) => [r.name, r]));

  return Object.entries(JOBS).map(([name, job]) => {
    const last = byName.get(name);
    const overdueAfterMs = job.everyMinutes * 3 * 60_000;
    const overdue = !last || now.getTime() - new Date(last.lastStartedAt).getTime() > overdueAfterMs;
    return {
      name,
      description: job.description,
      everyMinutes: job.everyMinutes,
      lastStartedAt: last?.lastStartedAt ?? null,
      lastFinishedAt: last?.lastFinishedAt ?? null,
      lastStatus: last?.lastStatus ?? 'never',
      lastResult: last?.lastResult ?? null,
      lastError: last?.lastError ?? null,
      overdue,
    };
  });
}
