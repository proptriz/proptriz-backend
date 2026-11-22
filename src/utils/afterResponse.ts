// src/utils/afterResponse.ts
// Runs slow follow-up work (alerts) once the response has been sent, so the
// person never waits for it and a failure never reaches them. On a serverless
// host this work can be cut short; callers must leave a retry path (an event
// row the scheduler resumes, or a job that looks for what was missed).
import type { Response } from 'express';
import logger from '../config/loggingConfig';

export function afterResponse(res: Response, label: string, work: () => Promise<unknown>): void {
  const run = () => {
    Promise.resolve()
      .then(work)
      .catch((err) => logger.error(`[AfterResponse] ${label} failed:`, err));
  };
  if (res.writableFinished) run();
  else res.once('finish', run);
}
