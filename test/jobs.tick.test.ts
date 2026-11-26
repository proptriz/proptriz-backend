// The scheduler tick. job_runs is an in-memory table here; the real Mongo
// filters from jobs.service are evaluated with sift, so the lock and the
// "due" query are tested as written.
import sift from 'sift';

type Row = Record<string, any>;
const table: Row[] = [];

function applyUpdate(row: Row, update: Row) {
  for (const [k, v] of Object.entries(update.$set ?? {})) row[k] = v;
  for (const k of Object.keys(update.$unset ?? {})) delete row[k];
  for (const [k, v] of Object.entries(update.$inc ?? {})) row[k] = (row[k] ?? 0) + (v as number);
}
const tick = () => new Promise((r) => setImmediate(r)); // let other callers interleave, like a real round trip

jest.mock('../src/models/jobRun', () => ({
  JobRun: {
    find: (filter: Row) => ({ lean: async () => { await tick(); return table.filter(sift(filter)).map((r) => ({ ...r })); } }),
    findOne: (filter: Row) => ({
      select: () => ({ lean: async () => table.find(sift(filter)) ?? null }),
    }),
    findOneAndUpdate: async (filter: Row, update: Row, opts: Row) => {
      await tick();
      const row = table.find(sift(filter));
      if (row) { applyUpdate(row, update); return { ...row }; }
      if (!opts?.upsert) return null;
      if (table.some((r) => r.name === filter.name)) throw Object.assign(new Error('E11000'), { code: 11000 });
      const fresh: Row = { name: filter.name };
      applyUpdate(fresh, update);
      table.push(fresh);
      return { ...fresh };
    },
    updateOne: async (filter: Row, update: Row, opts?: Row) => {
      const row = table.find(sift(filter));
      if (row) applyUpdate(row, update);
      else if (opts?.upsert) { const fresh: Row = { name: filter.name }; applyUpdate(fresh, update); table.push(fresh); }
      return {};
    },
  },
}));
jest.mock('../src/services/alertRouter.service', () => ({ sendHeldPushes: jest.fn(), sendDailyDigests: jest.fn() }));
jest.mock('../src/services/listingMatcher.service', () => ({ processPendingEvents: jest.fn() }));
jest.mock('../src/services/expiryWarnings.service', () => ({ sendExpiryWarnings: jest.fn() }));
jest.mock('../src/services/imageCleanup.service', () => ({ runImageCleanup: jest.fn() }));
jest.mock('../src/services/admin/admin.service', () => ({ expireStaleProperties: jest.fn(), SYSTEM_ACTOR: { display_name: 'system' } }));
jest.mock('../src/services/admin/adminSend.service', () => ({ runPendingSends: jest.fn() }));
jest.mock('../src/services/duplicates/duplicates.service', () => ({ runDuplicateScan: jest.fn() }));
jest.mock('../src/services/review/priceStats.service', () => ({ runPriceStats: jest.fn() }));
jest.mock('../src/services/ops/opsWatch.service', () => ({ runOpsWatch: jest.fn() }));

import { sendDailyDigests, sendHeldPushes } from '../src/services/alertRouter.service';
import { processPendingEvents } from '../src/services/listingMatcher.service';
import { sendExpiryWarnings } from '../src/services/expiryWarnings.service';
import { runImageCleanup } from '../src/services/imageCleanup.service';
import { expireStaleProperties } from '../src/services/admin/admin.service';
import { runPendingSends } from '../src/services/admin/adminSend.service';
import { runDuplicateScan } from '../src/services/duplicates/duplicates.service';
import { runPriceStats } from '../src/services/review/priceStats.service';
import { runOpsWatch } from '../src/services/ops/opsWatch.service';
import {
  dueJobs, getLastTickAt, JobLockedError, JOBS, LOCK_TTL_MS, runDueJobs, runJob, slotStart, TICK_ROW,
} from '../src/services/jobs.service';
import { maybeLazyTick, resetLazyTick } from '../src/middlewares/lazyTick';

const RUNNERS = {
  'send-held': sendHeldPushes as jest.Mock,
  'process-alert-events': processPendingEvents as jest.Mock,
  'expiry-warnings': sendExpiryWarnings as jest.Mock,
  'daily-digest': sendDailyDigests as jest.Mock,
  'image-cleanup': runImageCleanup as jest.Mock,
  'expire-stale': expireStaleProperties as jest.Mock,
  'admin-sends': runPendingSends as jest.Mock,
  'duplicate-scan': runDuplicateScan as jest.Mock,
  'price-stats': runPriceStats as jest.Mock,
  'ops-watch': runOpsWatch as jest.Mock,
};
const at = (iso: string) => new Date(`2026-11-22T${iso}:00.000Z`);
const ran = (name: string, startedAt: Date, lastStatus = 'ok') => table.push({ name, lastStartedAt: startedAt, lastStatus, runs: 1 });

beforeEach(() => {
  table.length = 0;
  jest.clearAllMocks();
  for (const fn of Object.values(RUNNERS)) fn.mockResolvedValue({ done: 1 });
});

describe('due-job selection', () => {
  it('slots are clock-aligned', () => {
    expect(slotStart(at('13:42'), 60)).toEqual(at('13:00'));
    expect(slotStart(at('13:42'), 5)).toEqual(at('13:40'));
    expect(slotStart(at('13:42'), 10)).toEqual(at('13:40'));
  });

  it('puts never-run jobs first, then the most overdue', async () => {
    ran('send-held', at('12:00'));            // 10-minute job, 1h50m late
    ran('process-alert-events', at('13:30')); // 5-minute job, 10m late
    ran('expiry-warnings', at('13:01'));      // hourly, ran this hour: not due
    const due = await dueJobs(at('13:45'));
    expect(due.map((d) => d.name)).toEqual(['daily-digest', 'expire-stale', 'admin-sends', 'duplicate-scan', 'price-stats', 'ops-watch', 'image-cleanup', 'send-held', 'process-alert-events']);
  });

  it('runs an hourly job once per clock hour, whatever minute the tick lands on', async () => {
    ran('daily-digest', at('13:58'));
    expect((await dueJobs(at('13:59'))).map((d) => d.name)).not.toContain('daily-digest');
    expect((await dueJobs(at('14:00'))).map((d) => d.name)).toContain('daily-digest');
  });

  it('skips a job that is running, unless its claim is older than the lock TTL', async () => {
    ran('send-held', at('13:00'), 'running');
    expect((await dueJobs(at('13:05'))).map((d) => d.name)).not.toContain('send-held');
    const later = new Date(at('13:00').getTime() + LOCK_TTL_MS + 1);
    expect((await dueJobs(later)).map((d) => d.name)).toContain('send-held');
  });
});

describe('runDueJobs', () => {
  it('runs every due job once and returns a per-job summary', async () => {
    const summary = await runDueJobs(at('13:45'), { budgetMs: 10_000 });
    expect(summary.jobs.map((j) => [j.name, j.status])).toEqual(Object.keys(JOBS).map((n) => [expect.any(String), 'ok']));
    for (const fn of Object.values(RUNNERS)) expect(fn).toHaveBeenCalledTimes(1);
    expect(table.filter((r) => r.name !== TICK_ROW).every((r) => r.lastStatus === 'ok')).toBe(true);
    expect(await getLastTickAt()).toEqual(at('13:45'));
  });

  it('does nothing on a second tick in the same slot', async () => {
    await runDueJobs(at('13:45'));
    jest.clearAllMocks();
    const second = await runDueJobs(at('13:46'));
    expect(second.jobs).toEqual([]);
    for (const fn of Object.values(RUNNERS)) expect(fn).not.toHaveBeenCalled();
  });

  it('the lock stops two overlapping ticks from running a job twice', async () => {
    let release!: () => void;
    RUNNERS['send-held'].mockImplementation(() => new Promise((r) => { release = () => r({ done: 1 }); }));
    const a = runDueJobs(at('13:45'), { budgetMs: 10_000 });
    const b = runDueJobs(at('13:45'), { budgetMs: 10_000 });
    // Wait until the first tick holds the claim, then let it finish.
    for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setTimeout(r, 5));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    for (const fn of Object.values(RUNNERS)) expect(fn).toHaveBeenCalledTimes(1);
    const statuses = [...ra.jobs, ...rb.jobs].filter((j) => j.name === 'send-held').map((j) => j.status);
    expect(statuses.filter((s) => s === 'ok')).toHaveLength(1);
  });

  it('records a failed job and carries on with the rest', async () => {
    RUNNERS['send-held'].mockRejectedValue(new Error('push service down'));
    const summary = await runDueJobs(at('13:45'), { budgetMs: 10_000 });
    expect(summary.jobs.find((j) => j.name === 'send-held')).toMatchObject({ status: 'failed', error: 'push service down' });
    expect(summary.jobs.filter((j) => j.status === 'ok')).toHaveLength(Object.keys(JOBS).length - 1);
    expect(table.find((r) => r.name === 'send-held')).toMatchObject({ lastStatus: 'failed', lastError: 'push service down' });
    expect(table.find((r) => r.name === TICK_ROW)).toMatchObject({ lastStatus: 'failed' });
  });

  it('stops starting jobs once the time budget is spent', async () => {
    let now = 0;
    const clock = () => now;
    RUNNERS['daily-digest'].mockImplementation(async () => { now += 9_000; return {}; });
    // daily-digest goes first (only one never run); the rest have run before.
    ran('send-held', at('12:00'));
    ran('process-alert-events', at('12:00'));
    ran('expiry-warnings', at('12:00'));
    ran('image-cleanup', at('12:00'));
    ran('expire-stale', at('12:00'));
    ran('admin-sends', at('12:00'));
    ran('duplicate-scan', at('12:00'));
    ran('price-stats', at('12:00'));
    ran('ops-watch', at('12:00'));
    const summary = await runDueJobs(at('13:45'), { budgetMs: 8_000, clock });
    expect(summary.jobs[0]).toMatchObject({ name: 'daily-digest', status: 'ok' });
    expect(summary.jobs.slice(1).every((j) => j.status === 'skipped' && j.reason === 'time')).toBe(true);
    expect(RUNNERS['send-held']).not.toHaveBeenCalled();
    // Skipped jobs were never claimed, so the next tick picks them up.
    expect(table.find((r) => r.name === 'send-held')?.lastStatus).toBe('ok');
  });

  it('reports a job that outlives the budget as timeout and keeps its claim', async () => {
    RUNNERS['daily-digest'].mockImplementation(() => new Promise((r) => setTimeout(() => r({}), 300)));
    ran('send-held', at('13:40'));
    ran('process-alert-events', at('13:45'));
    ran('expiry-warnings', at('13:01'));
    ran('image-cleanup', at('13:31'));
    ran('expire-stale', at('13:02'));
    ran('admin-sends', at('13:45'));
    ran('duplicate-scan', at('13:45'));
    ran('price-stats', at('13:00'));
    ran('ops-watch', at('13:45'));
    const summary = await runDueJobs(at('13:45'), { budgetMs: 50 });
    expect(summary.jobs).toEqual([{ name: 'daily-digest', status: 'timeout', durationMs: expect.any(Number) }]);
    expect(summary.durationMs).toBeLessThan(280);
    expect(table.find((r) => r.name === 'daily-digest')?.lastStatus).toBe('running');
    // The job finishes on its own later and releases its claim.
    for (let i = 0; i < 100 && table.find((r) => r.name === 'daily-digest')?.lastStatus !== 'ok'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(table.find((r) => r.name === 'daily-digest')?.lastStatus).toBe('ok');
  });
});

describe('runJob (manual)', () => {
  it('runs a job that is not due, but refuses while it is running', async () => {
    ran('send-held', at('13:44'));
    await expect(runJob('send-held', at('13:45'))).resolves.toMatchObject({ status: 'ok' });
    table.find((r) => r.name === 'send-held')!.lastStatus = 'running';
    await expect(runJob('send-held', at('13:46'))).rejects.toBeInstanceOf(JobLockedError);
  });
});

describe('lazy sweep', () => {
  it('fires at most once per 5 minutes per instance, after the response', async () => {
    resetLazyTick();
    const handlers: (() => void)[] = [];
    const res: any = { writableFinished: false, once: (_e: string, fn: () => void) => handlers.push(fn) };
    const t = at('13:45').getTime();
    expect(maybeLazyTick(res, t, true)).toBe(true);
    expect(maybeLazyTick(res, t + 60_000, true)).toBe(false);
    expect(maybeLazyTick(res, t + 5 * 60_000, true)).toBe(true);
    expect(handlers).toHaveLength(2);
    expect(RUNNERS['send-held']).not.toHaveBeenCalled(); // nothing runs before the response finishes
  });

  it('is off in tests unless forced', () => {
    resetLazyTick();
    const res: any = { writableFinished: false, once: jest.fn() };
    expect(maybeLazyTick(res)).toBe(false);
    expect(res.once).not.toHaveBeenCalled();
  });
});
