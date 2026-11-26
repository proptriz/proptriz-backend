// WP9: the rules themselves (thresholds), and the alerts pipeline aggregation.
import { memoryModel } from './helpers/memoryModel';

type Row = Record<string, any>;
const notifications: Row[] = [];
const events: Row[] = [];
const searches: Row[] = [];
const interest: Row[] = [];
const sends: Row[] = [];
const usage: Row[] = [];

jest.mock('../src/models/notification', () => ({ ...jest.requireActual('../src/models/notification'), Notification: memoryModel(notifications) }));
jest.mock('../src/models/alertEvent', () => ({ ...jest.requireActual('../src/models/alertEvent'), AlertEvent: memoryModel(events) }));
jest.mock('../src/models/savedSearch', () => ({ ...jest.requireActual('../src/models/savedSearch'), SavedSearch: memoryModel(searches) }));
jest.mock('../src/models/featureInterest', () => ({ FeatureInterest: memoryModel(interest) }));
jest.mock('../src/models/adminSend', () => ({ ...jest.requireActual('../src/models/adminSend'), AdminSend: memoryModel(sends) }));
jest.mock('../src/postcode/models', () => ({ PostcodeUsage: memoryModel(usage) }));
jest.mock('../src/services/jobs.service', () => ({
  JOBS: { 'send-held': {}, 'daily-digest': {} },
  getJobStatus: jest.fn().mockResolvedValue([
    { name: 'send-held', overdue: false, lastStatus: 'ok', everyMinutes: 10 },
    { name: 'daily-digest', overdue: true, lastStatus: 'ok', everyMinutes: 60, lastStartedAt: null },
  ]),
}));

import { alertBacklogRule, jobRules, nipostRule, pushFailureRule } from '../src/services/ops/rules';
import { getAlertsPipeline, median } from '../src/services/admin/alertsPipeline.service';

const NOW = new Date('2026-11-24T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

beforeEach(() => [notifications, events, searches, interest, sends, usage].forEach((a) => (a.length = 0)));

describe('rules', () => {
  it('jobs: overdue (3 missed runs) fires, a healthy job does not', async () => {
    const r = await jobRules(NOW);
    expect(r.find((x) => x.ruleKey === 'job:daily-digest')).toMatchObject({ firing: true, critical: true });
    expect(r.find((x) => x.ruleKey === 'job:send-held')).toMatchObject({ firing: false });
  });

  it('push: above 50% failures in the last hour, only with 20+ attempts', async () => {
    for (let i = 0; i < 4; i++) notifications.push({ push: { status: 'sent', at: ago(10) } });
    for (let i = 0; i < 6; i++) notifications.push({ push: { status: 'failed' }, updatedAt: ago(10) });
    expect((await pushFailureRule(NOW)).firing).toBe(false); // 10 attempts: too few to judge
    for (let i = 0; i < 6; i++) notifications.push({ push: { status: 'sent', at: ago(10) } });
    for (let i = 0; i < 6; i++) notifications.push({ push: { status: 'failed' }, updatedAt: ago(10) });
    for (let i = 0; i < 20; i++) notifications.push({ push: { status: 'failed' }, updatedAt: ago(120) }); // old: ignored
    const r = await pushFailureRule(NOW);
    expect(r).toMatchObject({ firing: true, details: { sent: 10, failed: 12 } });
  });

  it('NIPOST: above 20% of today\'s calls, with 10+ calls', async () => {
    usage.push({ day: '2026-11-24', kind: 'nearby', upstream: 9, failures: 9 });
    expect((await nipostRule(NOW)).firing).toBe(false);
    usage.push({ day: '2026-11-24', kind: 'lookup1', upstream: 20, failures: 0 });
    usage.push({ day: '2026-11-23', kind: 'nearby', upstream: 100, failures: 100 });
    expect(await nipostRule(NOW)).toMatchObject({ firing: true, details: { upstream: 29, failures: 9 } });
  });

  it('alert backlog: pending over 15 minutes, or any failed in 24 h', async () => {
    events.push({ status: 'pending', createdAt: ago(5) });
    expect((await alertBacklogRule(NOW)).firing).toBe(false);
    events.push({ status: 'pending', createdAt: ago(20) });
    expect(await alertBacklogRule(NOW)).toMatchObject({ firing: true, details: { stuck: 1, failed: 0 } });
  });
});

describe('alerts pipeline', () => {
  it('median', () => {
    expect(median([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it('aggregates searches, events, the new-listing funnel and outcomes for the window', async () => {
    searches.push(
      { user: 'u1', active: true, frequency: 'instant' }, { user: 'u1', active: true, frequency: 'daily' },
      { user: 'u2', active: false, frequency: 'instant' },
      ...['a', 'b', 'c', 'd'].map(() => ({ user: 'u3', active: true, frequency: 'instant' })),
    );
    events.push(
      { status: 'done', createdAt: ago(60), processedAt: ago(59), matched: 5, alerted: 4, skippedDuplicate: 1 },
      { status: 'done', createdAt: ago(60), processedAt: ago(57), matched: 3, alerted: 3 },
      { status: 'failed', createdAt: ago(30), matched: 0, alerted: 0 },
      { status: 'done', createdAt: ago(60 * 24 * 10), processedAt: ago(60 * 24 * 10), matched: 99, alerted: 99 }, // outside 7 days
    );
    notifications.push(
      { type: 'new_listing', createdAt: ago(30), push: { status: 'sent' }, email: { status: 'none' }, openedAt: ago(20), openedVia: 'push' },
      { type: 'new_listing', createdAt: ago(30), push: { status: 'no_device' }, email: { status: 'sent' } },
      { type: 'enquiry', createdAt: ago(30), push: { status: 'sent' }, email: { status: 'none' } },
      { type: 'expiring', createdAt: ago(30), push: { status: 'off' }, email: { status: 'sent' } },
    );
    interest.push({ feature: 'more_saved_searches' }, { feature: 'more_saved_searches' });
    sends.push({ class: 'announcement', total: 40, createdAt: ago(60) }, { class: 'system', total: 1, createdAt: ago(60) });

    const r = await getAlertsPipeline(7, NOW);
    expect(r.savedSearches).toEqual({ total: 7, active: 6, byFrequency: { instant: 5, daily: 1 }, perUser: { '1': 1, '2': 1, '3': 0, '4+': 1 } });
    expect(r.events).toMatchObject({ done: 2, failed: 1, pending: 0, matched: 8, alerted: 7, skippedDuplicate: 1, medianProcessingMs: 120_000 });
    expect(r.newListingFunnel).toEqual({ alerts: 2, pushSent: 1, emailSent: 1, opened: 1, openRate: 0.5, openedVia: { push: 1 } });
    expect(r.push).toMatchObject({ sent: 2, no_device: 1, off: 1 });
    expect(r).toMatchObject({ contactAlerts: 1, expiryAlerts: 1, featureInterest: { more_saved_searches: 2 } });
    expect(r.adminSends).toEqual({ announcement: { sends: 1, recipients: 40 }, system: { sends: 1, recipients: 1 } });
  });
});
