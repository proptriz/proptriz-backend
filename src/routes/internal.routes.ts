// src/routes/internal.routes.ts
// Scheduler entry points. Every route needs the shared JOBS_SECRET.
import { Router } from 'express';
import { verifyJobSecret } from '../middlewares/verifyToken';
import { listJobStatus, runScheduledJob, runTick } from '../controllers/jobsController';

const internalRoutes = Router();

internalRoutes.get('/jobs', verifyJobSecret, listJobStatus);
// The scheduler's one entry point: runs every job that is due (most overdue first, time-bounded).
// Must stay above /jobs/:name.
internalRoutes.post('/jobs/tick', verifyJobSecret, runTick);
internalRoutes.post('/jobs/:name', verifyJobSecret, runScheduledJob);

export default internalRoutes;
