// WP6: custom alerts to chosen users. Models are in memory (filters through
// sift); routeAlert is replaced by a small fake that honours the per-person
// announcement switch, dedupes per key and writes notification rows.
import { Types } from 'mongoose';
import sift from 'sift';
import { memoryModel, matches, aggregate } from './helpers/memoryModel';

type Row = Record<string, any>;
const users: Row[] = [];
const identities: Row[] = [];
const settingsRows: Row[] = [];
const listings: Row[] = [];
const profiles: Row[] = [];
const searches: Row[] = [];
const devices: Row[] = [];
const notifications: Row[] = [];
const audits: Row[] = [];
const sends: Row[] = [];

const apply = (row: Row, u: Row) => {
  for (const [k, v] of Object.entries(u.$set ?? {})) row[k] = v;
  for (const k of Object.keys(u.$unset ?? {})) delete row[k];
  for (const [k, v] of Object.entries(u.$inc ?? {})) row[k] = (row[k] ?? 0) + (v as number);
};
const chain = (get: () => Row[] | Row | null) => {
  const c: any = { select: () => c, sort: () => c, skip: () => c, limit: () => c, lean: async () => { const v = get(); return Array.isArray(v) ? v.map((r) => ({ ...r })) : v ? { ...v } : null; } };
  return c;
};

jest.mock('../src/models/user', () => ({ __esModule: true, default: memoryModel(users) }));
jest.mock('../src/models/authIdentity', () => ({ __esModule: true, default: memoryModel(identities) }));
jest.mock('../src/models/property', () => ({ __esModule: true, default: { ...memoryModel(listings), distinct: async (k: string) => [...new Set(listings.map((l) => String(l[k])))] } }));
jest.mock('../src/models/userSettings', () => ({ __esModule: true, default: memoryModel(profiles) }));
jest.mock('../src/models/savedSearch', () => ({ SavedSearch: { distinct: async (k: string) => [...new Set(searches.map((s) => String(s[k])))] } }));
jest.mock('../src/models/deviceToken', () => ({ DeviceToken: memoryModel(devices), LIVE_DEVICE_DAYS: 30 }));
jest.mock('../src/models/notificationSettings', () => ({ NotificationSettings: memoryModel(settingsRows) }));
jest.mock('../src/models/notification', () => ({
  Notification: {
    aggregate: async (p: Row[]) => aggregate(notifications, p),
    countDocuments: async (f: Row) => notifications.filter(matches(f)).length,
  },
}));
jest.mock('../src/models/adminAction', () => ({
  AdminAction: { create: async (r: Row) => { audits.push({ ...r, createdAt: new Date() }); }, aggregate: async (p: Row[]) => aggregate(audits, p) },
}));
jest.mock('../src/models/adminSend', () => {
  const actual = jest.requireActual('../src/models/adminSend');
  return {
    ...actual,
    AdminSend: {
      findOne: (f: Row) => chain(() => sends.find(sift(f)) ?? null),
      create: async (doc: Row) => {
        if (sends.some((s) => s.sendId === doc.sendId)) throw Object.assign(new Error('dup'), { code: 11000 });
        const row = { cursor: 0, status: 'pending', counts: { created: 0, disabled: 0, duplicate: 0, failed: 0 }, createdAt: new Date(), ...doc };
        sends.push(row);
        return row;
      },
      findOneAndUpdate: (f: Row, u: Row) => chain(() => { const r = sends.find(matches(f)); if (r) apply(r, u); return r ?? null; }),
      updateOne: async (f: Row, u: Row) => { const r = sends.find(sift(f)); if (r) apply(r, u); },
      updateMany: async (f: Row, u: Row) => { const hit = sends.filter(matches(f)); hit.forEach((r) => apply(r, u)); return { modifiedCount: hit.length }; },
      find: (f: Row = {}) => chain(() => sends.filter(matches(f))),
      countDocuments: async () => sends.length,
    },
  };
});
jest.mock('../src/services/alertRouter.service', () => ({
  routeAlert: jest.fn(async (req: Row) => {
    const s = settingsRows.find((r) => String(r.userId) === req.userId);
    if (req.type !== 'system' && s?.types?.announcement === false) return { status: 'disabled' };
    if (notifications.some((n) => n.user === req.userId && n.dedupeKey === req.dedupeKey)) return { status: 'duplicate' };
    const locale = s?.language ?? 'en';
    const optIn = req.type !== 'announcement' || s?.announcementPush;
    notifications.push({
      user: req.userId, dedupeKey: req.dedupeKey, type: req.type, content: req.content(locale),
      push: { status: req.push === 'never' ? 'skipped' : optIn ? 'sent' : 'off' },
      email: { status: req.email === 'now' ? 'sent' : 'none' },
      ...(s?.opened ? { openedAt: new Date() } : {}),
    });
    return { status: 'created' };
  }),
}));

import { routeAlert } from '../src/services/alertRouter.service';
import {
  broadcastToAll, previewRecipients, processSend, renderFor, resolveRecipients, runPendingSends, sendReport, sendToUsers,
} from '../src/services/admin/adminSend.service';

const route = routeAlert as jest.Mock;
const NOW = new Date('2026-11-24T10:00:00Z');
const oid = () => new Types.ObjectId();
const ADMIN = { _id: oid(), display_name: 'Admin Ada', plan: 'free' };
const person = (name: string, over: Row = {}) => {
  const u = { _id: oid(), display_name: name, status: 'active', role: 'user', last_login_at: NOW, ...over };
  users.push(u);
  return u;
};
const msg = { en: { title: 'Hello {name}', body: 'News from Proptriz' } };
let n = 0;
const sid = () => `test-send-${++n}-abcdef`;

beforeEach(() => {
  [users, identities, settingsRows, listings, profiles, searches, devices, notifications, audits, sends].forEach((a) => (a.length = 0));
  jest.clearAllMocks();
  users.push({ ...ADMIN, status: 'active', role: 'admin', last_login_at: NOW });
});

describe('resolveRecipients', () => {
  it('takes ids and exact names (username or display name, any case); reports unmatched and ambiguous names', async () => {
    const a = person('Tunde');
    const b = person('Chioma');
    const c1 = person('Same Name');
    person('same name');
    identities.push({ user_id: b._id, username: 'chi_pi' });
    const r = await resolveRecipients({ userIds: [String(a._id)], names: 'CHI_PI\nnobody here, Same Name' }, ADMIN, NOW);
    expect(r.ids.map(String).sort()).toEqual([String(a._id), String(b._id)].sort());
    expect(r.unmatched).toEqual(['nobody here']);
    expect(r.ambiguous).toEqual([{ name: 'Same Name', matches: 2 }]);
    expect(r.ids.map(String)).not.toContain(String(c1._id));
  });

  it('always leaves out suspended people, and the admin unless listed', async () => {
    const ok = person('Ok');
    person('Banned', { status: 'suspended' });
    const all = await resolveRecipients({ segment: { role: 'user' } }, ADMIN, NOW);
    expect(all.ids.map(String)).toEqual([String(ok._id)]);
    expect(all.skippedSuspended).toBe(1);
    const self = await resolveRecipients({ userIds: [String(ADMIN._id)] }, ADMIN, NOW);
    expect(self.ids.map(String)).toEqual([String(ADMIN._id)]);
  });

  it('segments combine with AND: language, listing owners, active days, saved searches without a device', async () => {
    const fr = person('Amélie');
    const owner = person('Owner', { last_login_at: new Date(NOW.getTime() - 40 * 86_400_000) });
    const seeker = person('Seeker');
    settingsRows.push({ userId: fr._id, language: 'fr' });
    listings.push({ user: owner._id, country: 'NG', place: { region: 'Lagos' } }, { user: fr._id, country: 'KE', place: { region: 'Nairobi' } });
    searches.push({ user: seeker._id }, { user: fr._id });
    devices.push({ user: fr._id, lastSeenAt: NOW });

    const ids = async (segment: Row) => (await resolveRecipients({ segment }, ADMIN, NOW)).ids.map(String).sort();
    expect(await ids({ language: 'fr' })).toEqual([String(fr._id)]);
    expect(await ids({ listingOwners: true })).toEqual([String(owner._id), String(fr._id)].sort());
    expect(await ids({ listingOwners: true, activeDays: 30 })).toEqual([String(fr._id)]);
    expect(await ids({ country: 'NG', region: 'lagos' })).toEqual([String(owner._id)]);
    expect(await ids({ savedSearchNoDevice: true })).toEqual([String(seeker._id)]);
    expect(await ids({ language: 'en', listingOwners: true })).toEqual([String(owner._id)]);
  });
});

describe('preview', () => {
  it('returns the count, a sample of names, unmatched names and languages', async () => {
    const a = person('Tunde');
    person('Amélie');
    settingsRows.push({ userId: users[2]._id, language: 'fr' });
    const p = await previewRecipients(ADMIN, { recipients: { userIds: [String(a._id), String(users[2]._id)], names: 'ghost' } }, NOW);
    expect(p).toMatchObject({ count: 2, sample: ['Tunde', 'Amélie'], unmatched: ['ghost'], byLanguage: { en: 1, fr: 1, sw: 0 } });
    expect(p.limits).toMatchObject({ perMessage: 500, perDay: 2000, confirmAbove: 50, remainingToday: 2000 });
  });
});

describe('sendToUsers', () => {
  const three = () => ['Tunde', 'Chioma', 'Musa'].map((x) => person(x));

  it('sends to three pasted usernames: inbox for all, personalised, audited as notification.send_batch', async () => {
    const ppl = three();
    ppl.forEach((p, i) => identities.push({ user_id: p._id, username: `user${i}` }));
    const id = sid();
    const r = await sendToUsers(ADMIN, { sendId: id, recipients: { names: 'user0, user1\nuser2' }, message: msg, channels: ['push'] }, NOW);
    expect(r).toEqual({ sendId: id, accepted: 3, status: 'done' });
    expect(notifications).toHaveLength(3);
    expect(notifications[0].content.title).toBe('Hello Tunde');
    expect(audits).toEqual([expect.objectContaining({ action: 'notification.send_batch', details: expect.objectContaining({ sendId: id, class: 'announcement', channel: 'inbox+push', count: 3, title: 'Hello {name}' }) })]);
  });

  it('a second click on Send does nothing', async () => {
    const ppl = three();
    const id = sid();
    const body = { sendId: id, recipients: { userIds: ppl.map((p) => String(p._id)) }, message: msg };
    await sendToUsers(ADMIN, body, NOW);
    route.mockClear();
    expect(await sendToUsers(ADMIN, body, NOW)).toMatchObject({ sendId: id, accepted: 3 });
    expect(route).not.toHaveBeenCalled();
    expect(sends).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  it('people who switched announcements off get nothing; suspended people get nothing', async () => {
    const [a, b] = three();
    const banned = person('Banned', { status: 'suspended' });
    settingsRows.push({ userId: b._id, types: { announcement: false } });
    const id = sid();
    await sendToUsers(ADMIN, { sendId: id, recipients: { userIds: [a, b, banned].map((p) => String(p._id)) }, message: msg }, NOW);
    expect(notifications.map((x) => x.user)).toEqual([String(a._id)]);
    const report = await sendReport(id);
    expect(report).toMatchObject({ recipients: 2, inbox: 1, skippedBySettings: 1, skippedSuspended: 1 });
  });

  it('uses the person\'s language when given, English otherwise', async () => {
    const [fr, sw] = three();
    settingsRows.push({ userId: fr._id, language: 'fr' }, { userId: sw._id, language: 'sw' });
    await sendToUsers(ADMIN, {
      sendId: sid(), recipients: { userIds: [String(fr._id), String(sw._id)] },
      message: { ...msg, fr: { title: 'Bonjour {name}', body: 'Nouvelles' } },
    }, NOW);
    expect(notifications.find((x) => x.user === String(fr._id))!.content.title).toBe('Bonjour Tunde');
    expect(notifications.find((x) => x.user === String(sw._id))!.content.title).toBe('Hello Chioma');
  });

  it('caps: 500 per message, 2,000 per admin per day, typed count above 50', async () => {
    const many = Array.from({ length: 501 }, (_, i) => person(`P${i}`));
    const ids = many.map((p) => String(p._id));
    await expect(sendToUsers(ADMIN, { sendId: sid(), recipients: { userIds: [...ids, ...ids].slice(0, 501) }, message: msg }, NOW))
      .rejects.toMatchObject({ statusCode: 400, code: 'over_message_cap' });

    await expect(sendToUsers(ADMIN, { sendId: sid(), recipients: { userIds: ids.slice(0, 60) }, message: msg }, NOW))
      .rejects.toMatchObject({ code: 'confirm_required', details: { count: 60 } });
    await expect(sendToUsers(ADMIN, { sendId: sid(), recipients: { userIds: ids.slice(0, 60) }, message: msg, confirmCount: 60 }, NOW))
      .resolves.toMatchObject({ accepted: 60 });

    audits.push({ admin: ADMIN._id, action: 'notification.send_batch', createdAt: NOW, details: { count: 1950 } });
    await expect(sendToUsers(ADMIN, { sendId: sid(), recipients: { userIds: ids.slice(100, 150) }, message: msg }, NOW))
      .rejects.toMatchObject({ code: 'over_daily_cap' });
  });

  it('rejects a bad message, a missing sendId and an outside link', async () => {
    const [a] = three();
    const r = { userIds: [String(a._id)] };
    await expect(sendToUsers(ADMIN, { recipients: r, message: msg }, NOW)).rejects.toThrow(/sendId/);
    await expect(sendToUsers(ADMIN, { sendId: sid(), recipients: r, message: { en: { title: 'x' } } }, NOW)).rejects.toThrow(/en: title and body/);
    await expect(sendToUsers(ADMIN, { sendId: sid(), recipients: r, message: { en: { title: 'x'.repeat(121), body: 'y' } } }, NOW)).rejects.toThrow(/max 120/);
    await sendToUsers(ADMIN, { sendId: sid(), recipients: r, message: msg, path: '//evil.example' }, NOW);
    expect(sends.at(-1)!.path).toBe('/notifications');
  });

  it('a send too big for the request is finished by the admin-sends job', async () => {
    const ppl = Array.from({ length: 30 }, (_, i) => person(`Q${i}`));
    let clock = Date.now();
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => (clock += 400)); // each step "takes" 0.4 s
    const id = sid();
    const r = await sendToUsers(ADMIN, { sendId: id, recipients: { userIds: ppl.map((p) => String(p._id)) }, message: msg }, NOW);
    expect(r.status).toBe('pending');
    const sentInline = notifications.length;
    expect(sentInline).toBeGreaterThan(0);
    expect(sentInline).toBeLessThan(30);
    spy.mockRestore();
    await runPendingSends(NOW);
    expect(notifications).toHaveLength(30);
    expect(sends[0]).toMatchObject({ status: 'done', cursor: 30 });
  });

  it('processSend never doubles up: a send already locked by another caller is left alone', async () => {
    const [a] = three();
    sends.push({ sendId: 'locked-send-1', status: 'pending', recipients: [a._id], total: 1, cursor: 0, class: 'announcement', channels: ['inbox'], message: msg, path: '/', counts: { created: 0, disabled: 0, duplicate: 0, failed: 0 }, lockedUntil: new Date(NOW.getTime() + 60_000) });
    expect(await processSend('locked-send-1', Date.now() + 5000, NOW)).toBeNull();
    expect(route).not.toHaveBeenCalled();
  });
});

describe('delivery report', () => {
  it('counts inbox, push, email and opens from the notification rows', async () => {
    const ppl = ['A', 'B', 'C', 'D'].map((x) => person(x));
    settingsRows.push(
      { userId: ppl[0]._id, announcementPush: true, opened: true },
      { userId: ppl[1]._id, announcementPush: true },
      { userId: ppl[2]._id },
      { userId: ppl[3]._id, types: { announcement: false } },
    );
    const id = sid();
    await sendToUsers(ADMIN, { sendId: id, recipients: { userIds: ppl.map((p) => String(p._id)) }, message: msg, channels: ['push', 'email'] }, NOW);
    const rep = await sendReport(id);
    expect(rep).toMatchObject({
      recipients: 4, processed: 4, inbox: 3, opened: 1, openRate: 0.333, skippedBySettings: 1,
      push: { sent: 2, off: 1 }, email: { sent: 3 }, class: 'announcement', channels: ['inbox', 'push', 'email'],
    });
  });
});

describe('broadcast', () => {
  it('goes to everyone active as an announcement; a service message needs the typed confirmation', async () => {
    person('A');
    person('B', { status: 'suspended' });
    const r = await broadcastToAll(ADMIN, { title: 'Hi', body: 'All of you', sendId: 'broadcast-test-1' }, NOW);
    expect(r).toMatchObject({ accepted: 1, status: 'done' });
    expect(sends[0]).toMatchObject({ kind: 'broadcast', class: 'announcement', channels: ['inbox', 'push'] });
    expect(audits[0].action).toBe('notification.broadcast');
    await expect(broadcastToAll(ADMIN, { title: 'Hi', body: 'x', serviceMessage: true, confirm: 'yes' }, NOW)).rejects.toMatchObject({ code: 'confirm_required' });
    await broadcastToAll(ADMIN, { title: 'Hi', body: 'x', serviceMessage: true, confirm: 'service message', sendId: 'broadcast-test-2' }, NOW);
    expect(sends[1].class).toBe('system');
  });
});

describe('renderFor', () => {
  it('replaces {name} only', () => {
    expect(renderFor({ en: { title: 'Hi {name}, {other}', body: '{name}!' } }, 'sw', 'Ada')).toEqual({ title: 'Hi Ada, {other}', body: 'Ada!' });
  });
});
