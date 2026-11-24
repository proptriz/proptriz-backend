// WP4: the expire-stale job, moderation notices, and unsuspend restoring only
// the listings the suspension hid. Listings live in memory; the real Mongo
// filters are evaluated with sift.
import sift from 'sift';
import { Types } from 'mongoose';

type Row = Record<string, any>;
const props: Row[] = [];
const users: Row[] = [];
const audits: Row[] = [];

const apply = (row: Row, u: Row) => {
  for (const [k, v] of Object.entries(u.$set ?? {})) row[k] = v;
  for (const k of Object.keys(u.$unset ?? {})) delete row[k];
};
// Compare ObjectIds by value inside sift.
const norm = (v: any): any =>
  v instanceof Types.ObjectId ? String(v)
    : Array.isArray(v) ? v.map(norm)
      : v && typeof v === 'object' && !(v instanceof Date) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)])) : v;
const match = (f: Row) => { const test = sift(norm(f)); return (r: Row) => test(norm(r)); };
const chain = (rows: () => Row[], one = false) => {
  let out: Row[] | null = null;
  const get = () => (out ??= rows());
  const c: any = {
    sort: () => c, limit: (n: number) => { out = get().slice(0, n); return c; }, select: () => c,
    lean: async () => (one ? (get()[0] ? { ...get()[0] } : null) : get().map((r) => ({ ...r }))),
    distinct: async (k: string) => get().map((r) => r[k]),
  };
  return c;
};

jest.mock('../src/models/property', () => ({
  __esModule: true,
  default: {
    find: (f: Row) => chain(() => props.filter(match(f))),
    findById: (id: any) => chain(() => props.filter((p) => String(p._id) === String(id)), true),
    findByIdAndUpdate: (id: any, u: Row) => chain(() => {
      const p = props.find((r) => String(r._id) === String(id));
      if (p) apply(p, u);
      return p ? [p] : [];
    }, true),
    updateMany: async (f: Row, u: Row) => {
      const hit = props.filter(match(f));
      hit.forEach((p) => apply(p, u));
      return { modifiedCount: hit.length };
    },
    deleteOne: async (f: Row) => {
      const i = props.findIndex((p) => String(p._id) === String(f._id));
      if (i >= 0) props.splice(i, 1);
    },
  },
}));
jest.mock('../src/models/user', () => {
  // Keep the real model (other schemas reference it); replace only the calls used here.
  const actual = jest.requireActual('../src/models/user');
  Object.assign(actual.default, {
    findById: (id: any) => chain(() => users.filter((u) => String(u._id) === String(id)), true),
    findByIdAndUpdate: (id: any, u: Row) => chain(() => {
      const row = users.find((r) => String(r._id) === String(id));
      if (row) apply(row, u);
      return row ? [row] : [];
    }, true),
  });
  return actual;
});
jest.mock('../src/models/adminAction', () => ({
  ...jest.requireActual('../src/models/adminAction'),
  AdminAction: { create: async (row: Row) => { audits.push(row); } },
}));
jest.mock('../src/models/propertyReview', () => ({
  __esModule: true, default: { find: () => chain(() => []), deleteMany: async () => ({ deletedCount: 0 }) },
}));
jest.mock('../src/models/propertyReplyReview', () => ({ __esModule: true, default: { deleteMany: async () => ({ deletedCount: 0 }) } }));
jest.mock('../src/models/propertyContact', () => ({ __esModule: true, default: { deleteMany: async () => ({ deletedCount: 0 }) } }));
jest.mock('../src/services/misc/image.service', () => ({ deleteFromCloudinary: jest.fn() }));
jest.mock('../src/helpers/computeReview', () => ({ computeRatings: jest.fn() }));
jest.mock('../src/services/alertRouter.service', () => ({ routeAlert: jest.fn() }));

import { routeAlert } from '../src/services/alertRouter.service';
import {
  deleteProperty, expireStaleProperties, setPropertyStatus, suspendUser, SYSTEM_ACTOR, unsuspendUser,
} from '../src/services/admin/admin.service';
import { notifyAccountSuspended, notifyListingStatusChanged } from '../src/services/moderationNotices.service';
import { isAppUrl } from '../src/services/notificationCopy';

const route = routeAlert as jest.Mock;
const ADMIN: any = { _id: new Types.ObjectId(), display_name: 'Ada (admin)' };
const OWNER = new Types.ObjectId();
const NOW = new Date('2026-11-22T12:00:00Z');
const DAY = 86_400_000;
const listing = (over: Row = {}): Row => {
  const row = {
    _id: new Types.ObjectId(), user: OWNER, username: 'tunde', title: 'Flat in Lekki', price: 1_000_000, currency: 'NGN',
    listed_for: 'rent', banner: '', images: [], status: 'available', expired_by: new Date(NOW.getTime() + 10 * DAY), ...over,
  };
  props.push(row);
  return row;
};
/** Every alert sent: request plus its wording in each language. */
const sent = () => route.mock.calls.map(([req]) => ({ ...req, en: req.content('en'), fr: req.content('fr'), sw: req.content('sw') }));

beforeEach(() => {
  props.length = 0;
  users.length = 0;
  audits.length = 0;
  jest.clearAllMocks();
  route.mockResolvedValue({ status: 'created' });
  delete process.env.SUPPORT_EMAIL;
  users.push({ _id: OWNER, role: 'user', status: 'active', display_name: 'Tunde' });
});

describe('expire-stale job', () => {
  it('expires stale listings as the system, audits it and alerts each owner with a renew link', async () => {
    const old = listing({ expired_by: new Date(NOW.getTime() - DAY) });
    const live = listing();
    const r = await expireStaleProperties(SYSTEM_ACTOR, 200, NOW);

    expect(r).toEqual({ expired: 1, notified: 1 });
    expect(old.status).toBe('expired');
    expect(live.status).toBe('available');
    expect(audits).toEqual([expect.objectContaining({
      admin: undefined, admin_name: 'system', action: 'property.expire_stale', details: { expired: 1, notified: 1 },
    })]);
    const [alert] = sent();
    expect(alert).toMatchObject({
      userId: String(OWNER), type: 'expiring', propertyId: String(old._id),
      dedupeKey: `expired:${old._id}:2026-11-21`, url: `https://proptriz.com/property/edit/${old._id}`,
    });
    expect(alert.en.body).toMatch(/Renew or edit/);
    expect(alert.fr.title).toBe('Votre annonce a expiré');
    expect(alert.sw.title).toBe('Tangazo lako limeisha muda');
  });

  it('does nothing (and writes no audit row) when nothing is stale', async () => {
    listing();
    expect(await expireStaleProperties(SYSTEM_ACTOR, 200, NOW)).toEqual({ expired: 0, notified: 0 });
    expect(audits).toEqual([]);
    expect(route).not.toHaveBeenCalled();
  });

  it('counts a repeat run for the same expiry as a duplicate, not a new alert', async () => {
    listing({ expired_by: new Date(NOW.getTime() - DAY) });
    route.mockResolvedValue({ status: 'duplicate' });
    expect(await expireStaleProperties(SYSTEM_ACTOR, 200, NOW)).toEqual({ expired: 1, notified: 0 });
  });
});

describe('moderation notices', () => {
  it('tells the owner when an admin hides a listing (system type, edit link)', async () => {
    const p = listing();
    await setPropertyStatus(ADMIN, String(p._id), 'unavailable');
    const [alert] = sent();
    expect(alert).toMatchObject({ type: 'system', userId: String(OWNER), url: `https://proptriz.com/property/edit/${p._id}` });
    expect(alert.dedupeKey).toBe(`moderation:status:${p._id}:available>unavailable:${new Date().toISOString().slice(0, 13)}`);
    expect(alert.en).toEqual({ title: 'Your listing was hidden', body: expect.stringContaining('Flat in Lekki') });
    expect(alert.fr.title).toBe('Votre annonce a été masquée');
    expect(alert.sw.title).toBe('Tangazo lako limefichwa');
    expect(audits[0]).toMatchObject({ action: 'property.status', details: { from: 'available', to: 'unavailable' } });
  });

  it('names the new status in the person\'s language, and says nothing when the status did not change', async () => {
    const p = listing();
    await setPropertyStatus(ADMIN, String(p._id), 'sold');
    expect(sent()[0].en.body).toBe('Our team marked "Flat in Lekki" as sold.');
    expect(sent()[0].fr.body).toContain('vendue');
    route.mockClear();
    await setPropertyStatus(ADMIN, String(p._id), 'sold');
    expect(route).not.toHaveBeenCalled();
  });

  it('a double click within the hour uses the same dedupe key', async () => {
    const at = new Date('2026-11-22T12:10:00Z');
    await notifyListingStatusChanged('u1', { id: 'p1', title: 'x' }, 'available', 'unavailable', at);
    await notifyListingStatusChanged('u1', { id: 'p1', title: 'x' }, 'available', 'unavailable', new Date('2026-11-22T12:50:00Z'));
    const [a, b] = sent();
    expect(a.dedupeKey).toBe(b.dedupeKey);
  });

  it('tells the owner a listing was deleted, with the reason, by email straight away', async () => {
    const p = listing();
    await deleteProperty(ADMIN, String(p._id), 'Duplicate listing');
    const [alert] = sent();
    expect(alert).toMatchObject({ type: 'system', email: 'now', dedupeKey: `moderation:deleted:${p._id}` });
    expect(alert.en.body).toBe('Our team removed "Flat in Lekki". Reason: Duplicate listing');
    expect(isAppUrl(alert.url)).toBe(true);
  });

  it('tells a suspended person why, with the appeal contact from SUPPORT_EMAIL', async () => {
    process.env.SUPPORT_EMAIL = 'support@proptriz.com';
    await suspendUser(ADMIN, String(OWNER), 'Fake listings', false);
    const [alert] = sent();
    expect(alert).toMatchObject({ type: 'system', email: 'now', userId: String(OWNER) });
    expect(alert.dedupeKey).toMatch(new RegExp(`^moderation:suspended:${OWNER}:`));
    expect(alert.en.body).toBe('Your Proptriz account was suspended. Reason: Fake listings To appeal, email support@proptriz.com.');
    expect(alert.fr.body).toContain('support@proptriz.com');
    expect(alert.sw.body).toContain('support@proptriz.com');
  });

  it('leaves the contact out when SUPPORT_EMAIL is not set', async () => {
    await notifyAccountSuspended('u1', 'Spam', NOW);
    expect(sent()[0].en.body).toBe('Your Proptriz account was suspended. Reason: Spam');
  });

  it('a notice that fails to send never breaks the admin action', async () => {
    route.mockRejectedValue(new Error('push down'));
    const p = listing();
    await expect(setPropertyStatus(ADMIN, String(p._id), 'unavailable')).resolves.toBeDefined();
    expect(p.status).toBe('unavailable');
  });
});

describe('suspend and unsuspend', () => {
  it('restores only the listings the suspension hid', async () => {
    const live = listing();
    const ownerHidden = listing({ status: 'unavailable' }); // the owner had hidden this one already
    const sold = listing({ status: 'sold' });
    const lapses = listing({ expired_by: new Date(NOW.getTime() + DAY) });

    const s = await suspendUser(ADMIN, String(OWNER), 'Fake listings', true);
    expect(s.listingsHidden).toBe(2);
    expect([live.status, lapses.status, ownerHidden.status, sold.status]).toEqual(['unavailable', 'unavailable', 'unavailable', 'sold']);
    expect(live.hidden_by_suspension).toBe(true);
    expect(ownerHidden.hidden_by_suspension).toBeUndefined();
    expect(audits[0].details.hiddenListingIds.sort()).toEqual([String(live._id), String(lapses._id)].sort());

    route.mockClear();
    // Two days later: one hidden listing's date has passed.
    await unsuspendUser(ADMIN, String(OWNER), new Date(NOW.getTime() + 2 * DAY));
    expect(live.status).toBe('available');
    expect(lapses.status).toBe('expired');
    expect(ownerHidden.status).toBe('unavailable');
    expect(sold.status).toBe('sold');
    expect(props.some((p) => p.hidden_by_suspension)).toBe(false);
    expect(audits[1]).toMatchObject({ action: 'user.unsuspend', details: { listingsRestored: 1, listingsExpired: 1 } });

    const [alert] = sent();
    expect(alert).toMatchObject({ type: 'system', email: 'now' });
    expect(alert.en.body).toBe('Your Proptriz account was reinstated and 1 listing is visible again.');
  });

  it('a listing an admin changed during the suspension is left as the admin set it', async () => {
    const p = listing();
    await suspendUser(ADMIN, String(OWNER), 'Spam', true);
    await setPropertyStatus(ADMIN, String(p._id), 'unavailable'); // admin confirms it should stay hidden
    expect(p.hidden_by_suspension).toBeUndefined();
    await unsuspendUser(ADMIN, String(OWNER), NOW);
    expect(p.status).toBe('unavailable');
  });

  it('a suspension without hiding restores nothing and does not touch listings', async () => {
    const hiddenByOwner = listing({ status: 'unavailable' });
    await suspendUser(ADMIN, String(OWNER), 'Spam', false);
    await unsuspendUser(ADMIN, String(OWNER), NOW);
    expect(hiddenByOwner.status).toBe('unavailable');
    expect(sent().map((a) => a.en.title)).toEqual(['Your account has been suspended', 'Your account is active again']);
  });

  it('does not send a reinstated notice for an account that was not suspended', async () => {
    await unsuspendUser(ADMIN, String(OWNER), NOW);
    expect(route).not.toHaveBeenCalled();
  });
});
