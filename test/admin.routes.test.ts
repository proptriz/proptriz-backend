import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

jest.mock('../src/helpers/jwt', () => ({ decodeUserToken: jest.fn() }));
jest.mock('../src/services/admin/adminStats.service', () => ({
  SERIES_METRICS: ['users', 'properties'],
  getOverview: jest.fn().mockResolvedValue({ users: { total: 5 } }),
  getTimeseries: jest.fn().mockResolvedValue({ metric: 'users', points: [] }),
  getBreakdowns: jest.fn(),
  getLeaderboards: jest.fn(),
  getNotificationStats: jest.fn(),
  getSystemHealth: jest.fn(),
}));
jest.mock('../src/services/admin/admin.service', () => {
  class AdminError extends Error {
    constructor(message: string, public statusCode = 400) { super(message); }
  }
  return {
    AdminError,
    listUsers: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    suspendUser: jest.fn().mockRejectedValue(new AdminError('You cannot suspend yourself')),
    setUserRole: jest.fn(),
    recordJobRun: jest.fn(),
  };
});
jest.mock('../src/services/jobs.service', () => ({
  JobLockedError: class extends Error {},
  isKnownJob: () => false,
  runJob: jest.fn(),
  runDueJobs: jest.fn().mockResolvedValue({ jobs: [{ name: 'send-held', status: 'ok' }, { name: 'daily-digest', status: 'failed' }] }),
}));

import adminRoutes from '../src/routes/admin.routes';
import { decodeUserToken } from '../src/helpers/jwt';
import { getOverview, getTimeseries } from '../src/services/admin/adminStats.service';
import { runDueJobs } from '../src/services/jobs.service';
import * as adminService from '../src/services/admin/admin.service';

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/admin', adminRoutes);

const as = (role: 'admin' | 'user', status = 'active') =>
  (decodeUserToken as jest.Mock).mockResolvedValue({
    _id: { toString: () => '64b7f0c2a1b2c3d4e5f60718' }, display_name: 'Ada', role, status,
  });

const auth = { Authorization: 'Bearer t' };

describe('admin routes', () => {
  it('rejects a request with no token', async () => {
    const res = await request(app).get('/admin/stats/overview');
    expect(res.status).toBe(401);
  });

  it('rejects a signed-in non-admin', async () => {
    as('user');
    const res = await request(app).get('/admin/stats/overview').set(auth);
    expect(res.status).toBe(403);
    expect(getOverview).not.toHaveBeenCalled();
  });

  it('rejects a suspended admin', async () => {
    as('admin', 'suspended');
    const res = await request(app).get('/admin/stats/overview').set(auth);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('serves stats to an admin', async () => {
    as('admin');
    const res = await request(app).get('/admin/stats/overview').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.users.total).toBe(5);
  });

  it('validates the time-series metric', async () => {
    as('admin');
    const res = await request(app).get('/admin/stats/timeseries?metric=nope').set(auth);
    expect(res.status).toBe(400);
    expect(getTimeseries).not.toHaveBeenCalled();
  });

  it('maps service errors to their status code', async () => {
    as('admin');
    const res = await request(app).post('/admin/users/64b7f0c2a1b2c3d4e5f60718/suspend').set(auth).send({ reason: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('You cannot suspend yourself');
  });

  it('returns 404 for an unknown job', async () => {
    as('admin');
    const res = await request(app).post('/admin/jobs/nope/run').set(auth);
    expect(res.status).toBe(404);
  });
});

describe('run all due jobs now', () => {
  const auth = { Authorization: 'Bearer t' };
  it('is admin only', async () => {
    as('user');
    const res = await request(app).post('/admin/jobs/tick').set(auth);
    expect(res.status).toBe(403);
    expect(runDueJobs).not.toHaveBeenCalled();
  });

  it('runs the tick and audits it as job.run', async () => {
    as('admin');
    const res = await request(app).post('/admin/jobs/tick').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.jobs).toHaveLength(2);
    expect(adminService.recordJobRun).toHaveBeenCalledWith(expect.anything(), 'tick', 'failed', {
      jobs: [{ name: 'send-held', status: 'ok' }, { name: 'daily-digest', status: 'failed' }],
    });
  });
});
