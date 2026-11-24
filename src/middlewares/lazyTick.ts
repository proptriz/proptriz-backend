// src/middlewares/lazyTick.ts
// Backup for the external scheduler: after an authenticated request, this
// instance runs a tick at most once every 5 minutes, after the response is
// sent. The job_runs lock stops it from doubling up with Cloudflare.
// Failures are logged only; the person never waits for or sees them.
import type { Response } from 'express';
import logger from '../config/loggingConfig';
import { afterResponse } from '../utils/afterResponse';
import { runDueJobs } from '../services/jobs.service';

export const LAZY_TICK_EVERY_MS = 5 * 60_000;
let lastFiredAt = 0;

const enabled = () => process.env.NODE_ENV !== 'test' && process.env.JOBS_LAZY_TICK !== 'off';

/** Call once a request is authenticated. Cheap: a timestamp check. */
export function maybeLazyTick(res: Response, now: number = Date.now(), force = false): boolean {
  if (!force && !enabled()) return false;
  if (now - lastFiredAt < LAZY_TICK_EVERY_MS) return false;
  lastFiredAt = now;
  afterResponse(res, 'lazy tick', async () => {
    const summary = await runDueJobs(new Date(now));
    const failed = summary.jobs.filter((j) => j.status === 'failed').map((j) => j.name);
    if (failed.length) logger.warn(`[Jobs] Lazy tick: ${failed.join(', ')} failed`);
  });
  return true;
}

/** Tests only. */
export const resetLazyTick = () => { lastFiredAt = 0; };
