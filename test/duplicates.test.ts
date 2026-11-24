// WP7: duplicate listings. Listings and flags are in memory: filters run
// through sift, and the fake model understands $nearSphere so the real geo
// query from the scan is exercised.
import { Types } from 'mongoose';
import sift from 'sift';
import { matches } from './helpers/memoryModel';

type Row = Record<string, any>;
const props: Row[] = [];
const flags: Row[] = [];
const audits: Row[] = [];
const alerts: Row[] = [];

const haversine = (a: number[], b: number[]) => {
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(b[1] - a[1]) / 2) ** 2 + Math.cos(r(a[1])) * Math.cos(r(b[1])) * Math.sin(r(b[0] - a[0]) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
};
const apply = (row: Row, u: Row) => {
  for (const [k, v] of Object.entries(u.$set ?? {})) row[k] = v;
  for (const k of Object.keys(u.$unset ?? {})) delete row[k];
};
const query = (rows: () => Row[], one = false) => {
  let out: Row[] | null = null;
  const get = () => (out ??= rows());
  const q: any = {
    select: () => q, sort: () => q, skip: () => q, limit: (n: number) => { out = get().slice(0, n); return q; },
    lean: async () => (one ? (get()[0] ? { ...get()[0] } : null) : get().map((r) => ({ ...r }))),
    distinct: async (k: string) => [...new Set(get().map((r) => String(r[k])))],
  };
  return q;
};
const findProps = (filter: Row) => {
  const { map_location, ...rest } = filter;
  const near = map_location?.$nearSphere;
  return props.filter(matches(rest)).filter((p) =>
    !near || (p.map_location && haversine(near.$geometry.coordinates, p.map_location.coordinates) <= near.$maxDistance));
};

jest.mock('../src/models/property', () => ({
  __esModule: true,
  default: {
    find: (f: Row) => query(() => findProps(f)),
    findById: (id: unknown) => query(() => props.filter((p) => String(p._id) === String(id)), true),
    countDocuments: async (f: Row) => props.filter(matches(f)).length,
    updateOne: async (f: Row, u: Row) => { const p = props.find((r) => String(r._id) === String(f._id)); if (p) apply(p, u); },
  },
}));
jest.mock('../src/models/listingFlag', () => {
  const actual = jest.requireActual('../src/models/listingFlag');
  return {
    ...actual,
    ListingFlag: {
      updateOne: async (f: Row, u: Row, o?: Row) => {
        const hit = flags.find(sift(f)) ?? (f._id ? flags.find((x) => String(x._id) === String(f._id)) : undefined);
        if (hit) { apply(hit, u); return { upsertedCount: 0 }; }
        if (o?.upsert) { flags.push({ _id: new Types.ObjectId(), createdAt: new Date(), ...f, ...u.$setOnInsert }); return { upsertedCount: 1 }; }
        return { upsertedCount: 0 };
      },
      find: (f: Row) => query(() => flags.filter(matches(f))),
      findById: (id: unknown) => query(() => flags.filter((x) => String(x._id) === String(id)), true),
      countDocuments: async (f: Row) => flags.filter(matches(f)).length,
    },
  };
});
jest.mock('../src/models/adminAction', () => ({ AdminAction: { create: async (r: Row) => { audits.push(r); } } }));
jest.mock('../src/models/notification', () => ({
  ...jest.requireActual('../src/models/notification'),
  Notification: { find: (f: Row) => query(() => alerts.filter(matches(f))) },
}));
jest.mock('../src/services/moderationNotices.service', () => ({ notifyListingStatusChanged: jest.fn() }));

import { notifyListingStatusChanged } from '../src/services/moderationNotices.service';
import {
  compareListings, geohash, hamming, listingFingerprint, priceBucket, titleJaccard,
} from '../src/services/duplicates/signals';
import {
  assertListingQuota, ListingLimitError, ownDuplicateCandidates, recordOwnerConfirmed, runDuplicateScan, scanListing,
} from '../src/services/duplicates/duplicates.service';
import { hideNewer, keepBoth, listFlags } from '../src/services/admin/listingFlags.service';
import { recentlyAlertedAbout } from '../src/services/listingMatcher.service';

const LEKKI: [number, number] = [3.4723, 6.4478]; // [lng, lat]
const metresEast = (m: number): [number, number] => [LEKKI[0] + m / 110_574, LEKKI[1]];
const OWNER = new Types.ObjectId();
const OTHER = new Types.ObjectId();
const NOW = new Date('2026-11-24T12:00:00Z');
let seq = 0;
const listing = (over: Row = {}): Row => {
  const row = {
    _id: new Types.ObjectId(), user: OWNER, username: 'tunde', title: '3 bedroom flat with pool in Lekki', category: 'house',
    listed_for: 'rent', currency: 'NGN', period: 'yearly', price: 5_000_000, status: 'available',
    map_location: { type: 'Point', coordinates: LEKKI }, createdAt: new Date(NOW.getTime() - (100 - ++seq) * 60_000), ...over,
  };
  props.push(row);
  return row;
};
const draft = (over: Row = {}) => ({
  title: 'Lovely 3 bedroom flat', category: 'house', listed_for: 'rent', currency: 'NGN', period: 'yearly',
  price: '5100000', latitude: String(LEKKI[1]), longitude: String(LEKKI[0]), ...over,
});

beforeEach(() => {
  [props, flags, audits, alerts].forEach((a) => (a.length = 0));
  jest.clearAllMocks();
});

describe('signals', () => {
  const base = { _id: 'a', user: OWNER, title: '3 bedroom flat with pool in Lekki', category: 'house', listed_for: 'rent', currency: 'NGN', period: 'yearly', price: 5_000_000, map_location: { coordinates: LEKKI } };
  it.each([
    ['same owner, 30 m, price +4%', { coordinates: metresEast(30) }, { price: 5_200_000 }, true],
    ['same owner, 80 m away', { coordinates: metresEast(80) }, {}, false],
    ['same owner, price +8%', { coordinates: metresEast(10) }, { price: 5_400_000 }, false],
    ['same owner, other category', { coordinates: metresEast(10) }, { category: 'office' }, false],
    ['same owner, monthly vs yearly', { coordinates: metresEast(10) }, { period: 'monthly' }, false],
  ] as const)('%s', (_name, loc, over, expected) => {
    expect(compareListings(base, { ...base, _id: 'b', map_location: loc, ...over }).duplicate).toBe(expected);
  });

  it.each([
    ['other owner, 60 m, price +5%, similar title', { coordinates: metresEast(60) }, { price: 5_250_000, title: 'Flat with pool, 3 bedroom, Lekki' }, true],
    ['other owner, 60 m, price only (category always matches here, so 2 of 3)', { coordinates: metresEast(60) }, { price: 5_100_000, title: 'Duplex' }, true],
    ['other owner, 60 m, nothing else alike', { coordinates: metresEast(60) }, { price: 9_000_000, title: 'Duplex', category: 'office' }, false],
    ['other owner, 300 m, everything alike', { coordinates: metresEast(300) }, {}, false],
    ['other owner, sale vs rent', { coordinates: metresEast(10) }, { listed_for: 'sale' }, false],
  ] as const)('%s', (_name, loc, over, expected) => {
    expect(compareListings(base, { ...base, _id: 'b', user: OTHER, map_location: loc, ...over }).duplicate).toBe(expected);
  });

  it('an exact photo match is flagged anywhere; a near one only nearby', () => {
    const far = { ...base, _id: 'b', user: OTHER, map_location: { coordinates: [7.49, 9.06] }, title: 'Abuja duplex', price: 1 };
    const withPhoto = (h: string) => ({ image_hashes: [{ url: 'x', phash: h }] });
    expect(compareListings({ ...base, ...withPhoto('a1b2c3d4e5f60718') }, { ...far, ...withPhoto('a1b2c3d4e5f60718') }))
      .toMatchObject({ duplicate: true, reason: 'photo', signals: { photo: 'exact' } });
    expect(compareListings({ ...base, ...withPhoto('a1b2c3d4e5f60718') }, { ...far, ...withPhoto('a1b2c3d4e5f60719') }).duplicate).toBe(false);
    const nearby = { ...far, map_location: { coordinates: metresEast(40) } };
    expect(compareListings({ ...base, ...withPhoto('a1b2c3d4e5f60718') }, { ...nearby, ...withPhoto('a1b2c3d4e5f60719') }))
      .toMatchObject({ duplicate: true, signals: { photo: 'near' } });
  });

  it('hamming, title similarity and geohash', () => {
    expect(hamming('ffffffffffffffff', 'fffffffffffffff0')).toBe(4);
    expect(hamming('0000000000000000', '0000000000000000')).toBe(0);
    expect(hamming(null, 'ff')).toBe(Infinity);
    expect(titleJaccard('3 bedroom flat with pool', 'Flat, 3 bedroom, pool')).toBe(1);
    expect(titleJaccard('Duplex in Ikoyi', 'Shop in Yaba')).toBe(0);
    expect(geohash(57.64911, 10.40744, 11)).toBe('u4pruydqqvj');
  });

  it('the fingerprint is stable within a price bucket and for small moves of the pin, and changes otherwise', () => {
    const l = { ...base, price: 5_000_000 };
    const bucketTop = Math.exp((priceBucket(5_000_000) + 1) * Math.log(1.05)) - 1;
    expect(listingFingerprint({ ...l, price: Math.floor(bucketTop) })).toBe(listingFingerprint(l));
    expect(listingFingerprint({ ...l, price: 5_000_000 * 1.12 })).not.toBe(listingFingerprint(l));
    expect(listingFingerprint({ ...l, listed_for: 'sale' })).not.toBe(listingFingerprint(l));
    // A full postcode wins over the pin.
    const withCode = { ...l, postcode: { code: 'LA-11-U34-ZR-63' } };
    expect(listingFingerprint({ ...withCode, map_location: { coordinates: metresEast(500) } })).toBe(listingFingerprint(withCode));
  });
});

describe('publishing', () => {
  it('finds the owner\'s own near-identical listing, never another owner\'s, and returns no coordinates', async () => {
    const mine = listing({ title: 'My flat' });
    listing({ user: OTHER, title: 'Their flat' });
    const c = await ownDuplicateCandidates(OWNER, draft());
    expect(c).toEqual([{ id: String(mine._id), title: 'My flat', banner: '', status: 'available', expired_by: null, signals: { distanceM: 0, samePostcodeUnit: false, priceClose: true } }]);
    expect(JSON.stringify(c)).not.toMatch(/3\.47|6\.44|coordinates/);
  });

  it('nothing to warn about for a different price or another rent period', async () => {
    listing();
    expect(await ownDuplicateCandidates(OWNER, draft({ price: '9000000' }))).toEqual([]);
    expect(await ownDuplicateCandidates(OWNER, draft({ period: 'monthly' }))).toEqual([]);
  });

  it('daily cap: the 11th listing in 24 hours is refused, admins are exempt', async () => {
    for (let i = 0; i < 10; i++) listing({ createdAt: new Date(Date.now() - 60_000) });
    await expect(assertListingQuota({ _id: OWNER })).rejects.toBeInstanceOf(ListingLimitError);
    await expect(assertListingQuota({ _id: OWNER })).rejects.toMatchObject({ statusCode: 429 });
    await expect(assertListingQuota({ _id: OWNER, role: 'admin' })).resolves.toBeUndefined();
    await expect(assertListingQuota({ _id: OTHER })).resolves.toBeUndefined();
  });

  it('"this is a different unit" is remembered: the scan never flags that pair', async () => {
    const a = listing();
    const b = listing();
    await recordOwnerConfirmed(b._id, [String(a._id)], OWNER);
    expect(await scanListing(b._id, NOW)).toBe(0);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ status: 'dismissed', note: 'confirmed_by_owner' });
  });
});

describe('scan', () => {
  it('two owners posting the same photo in different cities produce one open flag, newer listing first', async () => {
    const older = listing({ image_hashes: [{ url: 'a', phash: 'a1b2c3d4e5f60718' }] });
    const newer = listing({ user: OTHER, title: 'Cheap duplex', price: 900_000, map_location: { type: 'Point', coordinates: [7.49, 9.06] }, image_hashes: [{ url: 'b', phash: 'a1b2c3d4e5f60718' }] });
    const r = await runDuplicateScan(NOW);
    expect(r).toMatchObject({ scanned: 2, flagged: 1 });
    expect(flags).toEqual([expect.objectContaining({ kind: 'duplicate', status: 'open', property: newer._id, otherProperty: older._id, signals: expect.objectContaining({ photo: 'exact', reason: 'photo' }) })]);
    // Scanned listings are marked and not scanned again until they change.
    expect((await runDuplicateScan(NOW)).queued).toBe(0);
  });

  it('a near photo hash far away is not a match (near hashes are only compared among nearby listings)', async () => {
    listing({ image_hashes: [{ url: 'a', phash: 'a1b2c3d4e5f60718' }] });
    listing({ user: OTHER, title: 'Other', price: 1, map_location: { type: 'Point', coordinates: [7.49, 9.06] }, image_hashes: [{ url: 'b', phash: 'a1b2c3d4e5f60719' }] });
    expect((await runDuplicateScan(NOW)).flagged).toBe(0);
  });
});

describe('admin review', () => {
  const ADMIN = { _id: new Types.ObjectId(), display_name: 'Admin Ada' };
  const flagPair = async () => {
    const older = listing({ title: 'Original' });
    const newer = listing({ user: OTHER, title: 'Copy', price: 5_050_000, map_location: { type: 'Point', coordinates: metresEast(20) } });
    await scanListing(newer._id, NOW);
    return { older, newer, flag: flags[0] };
  };

  it('lists both listings side by side with the distance, never the pin', async () => {
    await flagPair();
    const page = await listFlags({ kind: 'duplicate' });
    expect(page.items[0]).toMatchObject({ property: { title: 'Copy' }, otherProperty: { title: 'Original' }, distanceM: 20 });
    expect(JSON.stringify(page)).not.toMatch(/coordinates|map_location/);
  });

  it('hide: the newer listing becomes unavailable, its owner is told why, and it is audited', async () => {
    const { newer, older, flag } = await flagPair();
    const r = await hideNewer(ADMIN, String(flag._id), { reason: 'Same photos as another listing' });
    expect(r).toEqual({ hidden: String(newer._id), kept: String(older._id) });
    expect(newer.status).toBe('unavailable');
    expect(older.status).toBe('available');
    expect(flag).toMatchObject({ status: 'actioned', resolvedByName: 'Admin Ada' });
    expect(notifyListingStatusChanged).toHaveBeenCalledWith(String(OTHER), { id: String(newer._id), title: 'Copy' }, 'available', 'unavailable', expect.any(Date), 'Same photos as another listing');
    expect(audits).toEqual([expect.objectContaining({ action: 'property.duplicate_hide', target_id: String(newer._id) })]);
    await expect(hideNewer(ADMIN, String(flag._id), {})).rejects.toMatchObject({ statusCode: 409 });
  });

  it('keep both: closed, audited, and the pair is not flagged again', async () => {
    const { newer, flag } = await flagPair();
    await keepBoth(ADMIN, String(flag._id), {});
    expect(flag.status).toBe('dismissed');
    expect(audits[0].action).toBe('property.duplicate_keep');
    expect(await scanListing(newer._id, NOW)).toBe(0);
    expect(flags).toHaveLength(1);
  });
});

describe('alert skip', () => {
  it('skips people alerted about the same fingerprint within 14 days, but not older alerts', async () => {
    const u1 = new Types.ObjectId();
    const u2 = new Types.ObjectId();
    const listingId = new Types.ObjectId();
    alerts.push(
      { user: u1, type: 'new_listing', fingerprint: 'fp1', property: new Types.ObjectId(), createdAt: new Date(NOW.getTime() - 3 * 86_400_000) },
      { user: u2, type: 'new_listing', fingerprint: 'fp1', property: new Types.ObjectId(), createdAt: new Date(NOW.getTime() - 20 * 86_400_000) },
    );
    const skip = await recentlyAlertedAbout('fp1', [String(u1), String(u2)], listingId, NOW);
    expect([...skip]).toEqual([String(u1)]);
    expect((await recentlyAlertedAbout(undefined, [String(u1)], listingId, NOW)).size).toBe(0);
  });
});
