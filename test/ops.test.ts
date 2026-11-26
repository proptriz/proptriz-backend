// WP9: admin ops alerts (fixed clocks) and the alerts pipeline card.
import { Types } from 'mongoose';
import { aggregate, matches } from './helpers/memoryModel';

type Row = Record<string, any>;
const states: Row[] = [];
const jobRuns: Row[] = [];
const users: Row[] = [];
const audits: Row[] = [];

const apply = (row: Row, u: Row) => {
  for (const [k, v] of Object.entries(u.$set ?? {})) row[k] = v;
  for (const [k, v] of Object.entries(u.$inc ?? {})) row[k] = (row[k] ?? 0) + (v as number);
};
const q = (get: () => Row[], one = false) => {
  const c: any = { select: () => c, limit: () => c, lean: async () => (one ? (get()[0] ? { ...get()[0] } : null) : get().map((r) => ({ ...r }))) };
  return c;
};
const upsertable = (rows: Row[], key: string) => ({
  find: (f: Row = {}) => q(() => rows.filter(matches(f))),
  findOne: (f: Row) => q(() => rows.filter(matches(f)), true),
  updateOne: async (f: Row, u: Row, o?: Row) => {
    let r = rows.find((x) => x[key] === f[key]);
    if (!r && o?.upsert) { r = { [key]: f[key], ...(u.$setOnInsert ?? {}) }; rows.push(r!); }
    if (r) apply(r, u);
  },
});

jest.mock('../src/models/opsAlertState', () => ({ OpsAlertState: upsertable(states, 'ruleKey') }));
jest.mock('../src/models/jobRun', () => ({ JobRun: upsertable(jobRuns, 'name') }));
jest.mock('../src/models/user', () => {
  const actual = jest.requireActual('../src/models/user');
  Object.assign(actual.default, { find: (f: Row) => q(() => users.filter(matches(f))) });
  return actual;
});
jest.mock('../src/models/adminAction', () => ({ AdminAction: { create: async (r: Row) => { audits.push(r); } } }));
jest.mock('../src/services/alertRouter.service', () => ({ routeAlert: jest.fn().mockResolvedValue({ status: 'created' }) }));
jest.mock('../src/services/email.service', () => ({ emailSingleAlert: jest.fn().mockResolvedValue(undefined) }));
// jobs.service imports ops-watch (its job list); a stub keeps the test free of that cycle.
jest.mock('../src/services/jobs.service', () => ({ JOBS: { 'daily-digest': {}, 'send-held': {} }, getJobStatus: jest.fn() }));
jest.mock('../src/services/ops/rules', () => ({
  ...jest.requireActual('../src/services/ops/rules'),
  evaluateRules: jest.fn(),
}));

import { routeAlert } from '../src/services/alertRouter.service';
import { emailSingleAlert } from '../src/services/email.service';
import { evaluateRules } from '../src/services/ops/rules';
import { decide, listOpsState, muteRule, notifyOneStarReview, runOpsWatch } from '../src/services/ops/opsWatch.service';

const route = routeAlert as jest.Mock;
const T0 = new Date('2026-11-24T08:00:00Z');
const later = (min: number) => new Date(T0.getTime() + min * 60_000);
const rule = (firing: boolean, over: Row = {}) => ({
  ruleKey: 'job:daily-digest', firing, critical: true, title: 'Job daily-digest has stopped running',
  summary: 'Last run 3 hours ago.', path: '/admin/system', ...over,
});
const ADMIN_A = new Types.ObjectId();
const ADMIN_B = new Types.ObjectId();

beforeEach(() => {
  [states, jobRuns, users, audits].forEach((a) => (a.length = 0));
  jest.clearAllMocks();
  users.push(
    { _id: ADMIN_A, role: 'admin', status: 'active' },
    { _id: ADMIN_B, role: 'admin', status: 'active' },
    { _id: new Types.ObjectId(), role: 'user', status: 'active' },
    { _id: new Types.ObjectId(), role: 'admin', status: 'suspended' },
  );
  process.env.SUPPORT_EMAIL = 'support@proptriz.com';
});
afterAll(() => { delete process.env.SUPPORT_EMAIL; });

describe('decide', () => {
  it('started, quiet, still (after 6 h), recovered, nothing', () => {
    expect(decide(null, true, T0)).toBe('started');
    expect(decide({ state: 'firing', lastNotifiedAt: T0 }, true, later(15))).toBeNull();
    expect(decide({ state: 'firing', lastNotifiedAt: T0 }, true, later(359))).toBeNull();
    expect(decide({ state: 'firing', lastNotifiedAt: T0 }, true, later(360))).toBe('still');
    expect(decide({ state: 'firing', lastNotifiedAt: T0 }, false, later(20))).toBe('recovered');
    expect(decide({ state: 'ok' }, false, later(20))).toBeNull();
    expect(decide(null, false, T0)).toBeNull();
  });
});

describe('runOpsWatch', () => {
  const run = async (firing: boolean, at: Date, over: Row = {}) => {
    (evaluateRules as jest.Mock).mockResolvedValueOnce([rule(firing, over)]);
    return runOpsWatch(at);
  };

  it('scheduler stopped: one alert to each active admin, then quiet, a reminder after 6 h, one recovery', async () => {
    await run(true, T0);
    expect(route).toHaveBeenCalledTimes(2);
    expect(route.mock.calls.map((c) => c[0].userId).sort()).toEqual([String(ADMIN_A), String(ADMIN_B)].sort());
    expect(route.mock.calls[0][0]).toMatchObject({ type: 'system', dedupeKey: 'ops:job:daily-digest:1:started', url: 'https://proptriz.com/admin/system' });
    expect(emailSingleAlert).toHaveBeenCalledWith(expect.objectContaining({ to: 'support@proptriz.com', title: '[Proptriz ops] Job daily-digest has stopped running' }));

    route.mockClear();
    (emailSingleAlert as jest.Mock).mockClear();
    await run(true, later(15));
    await run(true, later(45));
    expect(route).not.toHaveBeenCalled();

    await run(true, later(6 * 60 + 5));
    expect(route).toHaveBeenCalledTimes(2);
    expect(route.mock.calls[0][0].dedupeKey).toBe('ops:job:daily-digest:2:still');

    route.mockClear();
    await run(false, later(7 * 60));
    expect(route).toHaveBeenCalledTimes(2);
    const recovered = route.mock.calls[0][0];
    expect(recovered.dedupeKey).toBe('ops:job:daily-digest:3:recovered');
    expect(recovered.content('en').body).toMatch(/^Back to normal/);

    route.mockClear();
    await run(false, later(8 * 60));
    expect(route).not.toHaveBeenCalled();
    expect(states[0]).toMatchObject({ state: 'ok', episode: 3 });
    expect(jobRuns[0]).toMatchObject({ name: 'ops-check', lastStartedAt: later(8 * 60) });
  });

  it('a non-critical rule does not email support', async () => {
    await run(true, T0, { ruleKey: 'listing_burst', critical: false, title: 'Unusual number of new listings' });
    expect(route).toHaveBeenCalledTimes(2);
    expect(emailSingleAlert).not.toHaveBeenCalled();
  });

  it('a muted rule is tracked but silent for 24 hours', async () => {
    await muteRule({ _id: ADMIN_A, display_name: 'Admin Ada' }, 'job:daily-digest', T0);
    expect(audits).toEqual([expect.objectContaining({ action: 'ops.mute', target_id: 'job:daily-digest' })]);
    await run(true, later(10));
    expect(route).not.toHaveBeenCalled();
    expect(states[0]).toMatchObject({ state: 'firing' });
    await expect(muteRule({ display_name: 'x' }, 'not-a-rule', T0)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('the System page view: last check time, stale after 30 minutes, critical firing', async () => {
    await run(true, T0);
    const fresh = await listOpsState(later(10));
    expect(fresh).toMatchObject({ stale: false, criticalFiring: true });
    expect(fresh.items.find((i) => i.ruleKey === 'job:daily-digest')).toMatchObject({ state: 'firing', critical: true });
    expect((await listOpsState(later(31))).stale).toBe(true);
  });
});

describe('1-star review hook', () => {
  it('alerts admins once per 1-star review, ignores other ratings, and never throws', async () => {
    await notifyOneStarReview({ _id: 'r1', rating: 1, property: 'p1' }, T0);
    expect(route).toHaveBeenCalledTimes(2);
    expect(route.mock.calls[0][0]).toMatchObject({ dedupeKey: 'ops:review_1star:r1', url: 'https://proptriz.com/admin/moderation' });
    route.mockClear();
    await notifyOneStarReview({ _id: 'r2', rating: 3, property: 'p1' }, T0);
    expect(route).not.toHaveBeenCalled();
    route.mockRejectedValueOnce(new Error('push down'));
    await expect(notifyOneStarReview({ _id: 'r3', rating: 1, property: 'p1' }, T0)).resolves.toBeUndefined();
  });
});
