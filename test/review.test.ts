// WP8: postcode review queue, mismatch flags, price statistics and outliers,
// and the supply-gap report. Models are in memory; filters run through sift.
import { Types } from 'mongoose';
import sift from 'sift';
import { aggregate, matches } from './helpers/memoryModel';

type Row = Record<string, any>;
const props: Row[] = [];
const flags: Row[] = [];
const stats: Row[] = [];
const audits: Row[] = [];
const searches: Row[] = [];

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
  };
  return q;
};
const store = (rows: Row[]) => ({
  find: (f: Row = {}) => query(() => rows.filter(matches(f))),
  findOne: (f: Row) => query(() => rows.filter(matches(f)), true),
  findById: (id: unknown) => query(() => rows.filter((r) => String(r._id) === String(id)), true),
  countDocuments: async (f: Row = {}) => rows.filter(matches(f)).length,
  updateOne: async (f: Row, u: Row, o?: Row) => {
    const hit = rows.find(matches(f));
    if (hit) { apply(hit, u); return { upsertedCount: 0, modifiedCount: 1 }; }
    if (o?.upsert) {
      const eq = Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v !== 'object' || v === null || v instanceof Types.ObjectId));
      const row: Row = { _id: new Types.ObjectId(), ...eq, ...u.$setOnInsert };
      apply(row, u);
      row.updatedAt = new Date();
      rows.push(row);
      return { upsertedCount: 1, modifiedCount: 0 };
    }
    return { upsertedCount: 0, modifiedCount: 0 };
  },
  deleteMany: async (f: Row) => { const keep = rows.filter((r) => !sift(f)(r)); rows.length = 0; rows.push(...keep); },
  aggregate: async (p: Row[]) => aggregate(rows, p),
});

jest.mock('../src/models/property', () => ({ __esModule: true, default: store(props) }));
jest.mock('../src/models/listingFlag', () => ({ ...jest.requireActual('../src/models/listingFlag'), ListingFlag: store(flags) }));
jest.mock('../src/models/areaPriceStats', () => ({ AreaPriceStats: store(stats) }));
jest.mock('../src/models/adminAction', () => ({
  AdminAction: { create: async (r: Row) => { audits.push({ ...r, createdAt: new Date() }); }, countDocuments: async (f: Row) => audits.filter(matches(f)).length },
}));
jest.mock('../src/models/savedSearch', () => ({ SavedSearch: store(searches) }));
jest.mock('../src/services/duplicates/duplicates.service', () => ({ refreshFingerprint: jest.fn().mockResolvedValue(null) }));
jest.mock('../src/postcode/service', () => ({
  ...jest.requireActual('../src/postcode/service'),
  buildPropertyPostcode: jest.fn(),
  validate: jest.fn(),
}));

import { buildPropertyPostcode, validate } from '../src/postcode/service';
import { addressMismatch, statesNamed } from '../src/services/review/mismatch';
import { buildStats, outlierRatio, percentile, runPriceStats, summarize } from '../src/services/review/priceStats.service';
import {
  listPostcodeReview, overridePostcode, reasonFilter, recheckMany, recheckPostcode,
} from '../src/services/admin/postcodeReview.service';
import { clearSupplyGapCache, getSupplyGaps } from '../src/services/admin/supplyGaps.service';

const ADMIN = { _id: new Types.ObjectId(), display_name: 'Admin Ada', plan: 'free' };
const NOW = new Date('2026-11-24T12:00:00Z');
const FUTURE = new Date('2027-01-01');
const listing = (over: Row = {}): Row => {
  const row = {
    _id: new Types.ObjectId(), title: 'Flat', address: '12 Admiralty Way, Lekki, Lagos', username: 'tunde', status: 'available',
    expired_by: FUTURE, country: 'NG', category: 'house', listed_for: 'rent', period: 'yearly', currency: 'NGN', price: 5_000_000,
    place: { region: 'Lagos', subregion: 'Eti-Osa', area: 'Lekki' }, map_location: { coordinates: [3.47, 6.44] }, createdAt: NOW, ...over,
  };
  props.push(row);
  return row;
};

beforeEach(() => {
  [props, flags, stats, audits, searches].forEach((a) => (a.length = 0));
  jest.clearAllMocks();
  clearSupplyGapCache();
});

describe('postcode review reasons', () => {
  it('sorts Nigerian listings into the four live reasons', async () => {
    const unverified = listing({ postcode: { public_code: 'LA-11-U34-••-••', verified: false, confidence: 'medium', checked_at: NOW } });
    const low = listing({ postcode: { public_code: 'LA-11-U34-••-••', verified: true, confidence: 'low', checked_at: NOW } });
    const notFound = listing({ postcode: { verified: false, checked_at: NOW } });
    const never = listing({ postcode: { verified: false } });
    listing({ postcode: { public_code: 'LA-11-U34-••-••', verified: true, confidence: 'high', checked_at: NOW } });
    listing({ country: 'KE', postcode: { verified: false } });
    const ids = (r: any) => props.filter(matches(reasonFilter(r))).map((p) => p._id);
    expect(ids('unverified')).toEqual([unverified._id]);
    expect(ids('low_confidence')).toEqual([low._id]);
    expect(ids('not_found')).toEqual([notFound._id]);
    expect(ids('never_checked')).toEqual([never._id]);
  });

  it('lists masked codes and distances with counts per reason, filtered by LGA, and never the full code', async () => {
    listing({ postcode: { code: 'LA-11-U34-ZR-63', public_code: 'LA-11-U34-••-••', verified: false, distance_m: 140.6, checked_at: NOW } });
    listing({ place: { region: 'Lagos', subregion: 'Ikeja' }, postcode: { public_code: 'LA-07-A11-••-••', verified: false, checked_at: NOW } });
    const r = await listPostcodeReview({ reason: 'unverified', region: 'lagos', subregion: 'eti-osa' });
    expect(r.total).toBe(1);
    expect(r.items[0]).toMatchObject({ public_code: 'LA-11-U34-••-••', distanceM: 141, verified: false });
    expect(r.counts).toMatchObject({ unverified: 1 });
    expect(JSON.stringify(r)).not.toContain('ZR-63');
  });
});

describe('recheck and override', () => {
  it('recheck reruns NIPOST from the pin, stores the result and audits masked codes', async () => {
    const p = listing({ postcode: { code: 'LA-11-U34-ZR-63', verified: false } });
    (buildPropertyPostcode as jest.Mock).mockResolvedValue({ code: 'LA-11-U34-ZR-64', public_code: 'LA-11-U34-••-••', verified: true, confidence: 'high', distance_m: 12, checked_at: NOW });
    const r = await recheckPostcode(ADMIN, String(p._id), NOW);
    expect(buildPropertyPostcode).toHaveBeenCalledWith({ country: 'NG', lat: 6.44, lng: 3.47 });
    expect(r).toMatchObject({ verified: true, distanceM: 12, before: 'LA-11-U34-••-••', after: 'LA-11-U34-••-••' });
    expect(p.postcode).toMatchObject({ verified: true, source: 'nipost' });
    expect(audits[0]).toMatchObject({ action: 'property.postcode_recheck', target_id: String(p._id) });
    expect(JSON.stringify(audits)).not.toMatch(/ZR-6|6\.44|3\.47/);
  });

  it('stops at the daily recheck allowance, and bulk rechecks take at most 25', async () => {
    const p = listing();
    (buildPropertyPostcode as jest.Mock).mockResolvedValue({ verified: false, checked_at: NOW });
    for (let i = 0; i < 200; i++) audits.push({ action: 'property.postcode_recheck', createdAt: NOW });
    await expect(recheckPostcode(ADMIN, String(p._id), NOW)).rejects.toMatchObject({ statusCode: 429 });
    await expect(recheckMany(ADMIN, Array.from({ length: 26 }, () => new Types.ObjectId().toString()), NOW)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('override: must be a real postcode; then verified, source admin, audited with masked old and new', async () => {
    const p = listing({ postcode: { code: 'LA-11-U34-ZR-63', verified: false } });
    (validate as jest.Mock).mockResolvedValueOnce({ value: { valid: false } });
    await expect(overridePostcode(ADMIN, String(p._id), 'LA-11-U34-ZR-99', NOW)).rejects.toThrow(/does not know/);
    await expect(overridePostcode(ADMIN, String(p._id), 'nonsense', NOW)).rejects.toMatchObject({ statusCode: 400 });
    (validate as jest.Mock).mockResolvedValueOnce({ value: { valid: true } });
    const r = await overridePostcode(ADMIN, String(p._id), 'la 11 u34 zr 70', NOW);
    expect(r).toMatchObject({ verified: true, source: 'admin', after: 'LA-11-U34-••-••' });
    expect(p.postcode).toMatchObject({ code: 'LA-11-U34-ZR-70', verified: true, source: 'admin', checked_at: NOW });
    expect(audits.at(-1)).toMatchObject({ action: 'property.postcode_override', details: { before: 'LA-11-U34-••-••', after: 'LA-11-U34-••-••' } });
  });
});

describe('address mismatch (conservative)', () => {
  it.each([
    // [address, pin state, expected mismatch]
    ['12 Admiralty Way, Lekki, Lagos', 'Lagos', false],
    ['Plot 4, Garki, Abuja', 'Lagos', true],
    ['House 3, Bodija, Ibadan', 'Lagos State', true],
    ['5 Lagos Street, Ibadan', 'Oyo', false],            // a street named after a state
    ['Opposite Kano Pharmacy, Ikeja', 'Lagos', false],   // a business
    ['Abuja Hotel junction, Kaduna', 'Kaduna', false],   // names the pin's state too
    ['Near Niger Bridge', 'Anambra', false],             // ambiguous names are ignored
    ['Lekki or Abuja, call me', 'Kano', false],          // two different states: not sure
    ['No address', 'Lagos', false],
    ['Plot 7, Wuse 2', 'Federal Capital Territory', false],
    ['Plot 7, Wuse 2', 'Lagos', true],
  ])('%s (pin: %s) -> %s', (address, pin, expected) => {
    expect(addressMismatch(address, pin).mismatch).toBe(expected);
  });

  it('reports which state the address names', () => {
    expect(addressMismatch('Garki, Abuja', 'Lagos')).toEqual({ mismatch: true, named: 'Federal Capital Territory', pinState: 'Lagos' });
    expect(statesNamed('Ogunlana Drive, Surulere')).toEqual(['Lagos']); // "Ogun" inside a word is not Ogun
  });
});

describe('price statistics', () => {
  it('percentiles and median', () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(summarize([10, 1, 5, 3, 7])).toEqual({ n: 5, p25: 3, median: 5, p75: 7 });
  });

  it('outliers: above 5x or below a fifth of the median', () => {
    const s = { n: 10, p25: 1, median: 1_000_000, p75: 1 };
    expect(outlierRatio(5_000_000, s)).toBeNull();
    expect(outlierRatio(5_100_000, s)).toBe(5.1);
    expect(outlierRatio(190_000, s)).toBe(0.19);
    expect(outlierRatio(500_000, null)).toBeNull();
  });

  const many = (n: number, over: Row) => Array.from({ length: n }, (_, i) => ({ _id: `x${i}${JSON.stringify(over)}`, ...listingBase, ...over }));
  const listingBase = { price: 1_000_000, currency: 'NGN', category: 'house', listed_for: 'rent', period: 'yearly', country: 'NG', place: { region: 'Lagos', subregion: 'Eti-Osa', area: 'Lekki' } };

  it('never compares a yearly rent with a monthly one', () => {
    const yearly = many(8, { price: 5_000_000 });
    const monthly = many(8, { period: 'monthly', price: 400_000 });
    const { comparableFor } = buildStats([...yearly, ...monthly]);
    expect(comparableFor(yearly[0])!.median).toBe(5_000_000);
    expect(comparableFor(monthly[0])!.median).toBe(400_000);
  });

  it('falls back from the district to the LGA when the district has fewer than 8, else no statistic', () => {
    const district = many(3, { postcode: { segments: { state: 'LA', lga: '11', district: 'U34' } } });
    const rest = many(6, { place: { region: 'Lagos', subregion: 'Eti-Osa', area: 'Ajah' } });
    const { comparableFor } = buildStats([...district, ...rest]);
    expect(comparableFor(district[0])).toMatchObject({ level: 'subregion', n: 9 });
    const thin = buildStats(many(5, {}));
    expect(thin.comparableFor(many(1, {})[0])).toBeNull();
  });

  it('the daily job writes stats, opens outlier and mismatch flags, and closes them when fixed; re-running changes nothing', async () => {
    for (let i = 0; i < 9; i++) listing({ price: 1_000_000 + i * 10_000 });
    const pricey = listing({ price: 9_000_000 });
    const wrongPlace = listing({ address: 'Plot 4, Garki, Abuja' });

    const r1 = await runPriceStats(NOW);
    expect(r1).toMatchObject({ outliersOpened: 1, mismatchesOpened: 1 });
    expect(stats.length).toBeGreaterThan(0);
    expect(flags.find((f) => f.kind === 'price_outlier')).toMatchObject({ status: 'open', property: pricey._id, signals: expect.objectContaining({ median: expect.any(Number), level: 'district' }) });
    expect(flags.find((f) => f.kind === 'mismatch')).toMatchObject({ property: wrongPlace._id, signals: { named: 'Federal Capital Territory', pinState: 'Lagos' } });

    const r2 = await runPriceStats(NOW);
    expect(r2).toMatchObject({ outliersOpened: 0, mismatchesOpened: 0, outliersClosed: 0 });
    expect(flags).toHaveLength(2);

    pricey.price = 1_050_000;
    wrongPlace.address = '3 Admiralty Way, Lekki';
    const r3 = await runPriceStats(NOW);
    expect(r3).toMatchObject({ outliersClosed: 1, mismatchesClosed: 1 });
    expect(flags.every((f) => f.status === 'dismissed' && f.resolvedByName === 'system')).toBe(true);

    // Out of range again: the flag the job closed is opened again (one row per listing).
    pricey.price = 9_000_000;
    expect((await runPriceStats(NOW)).outliersOpened).toBe(1);
    expect(flags.filter((f) => f.kind === 'price_outlier')).toHaveLength(1);
  });

  it('a flag an admin dismissed is never reopened', async () => {
    for (let i = 0; i < 9; i++) listing({ price: 1_000_000 });
    const pricey = listing({ price: 9_000_000 });
    await runPriceStats(NOW);
    const f = flags[0];
    Object.assign(f, { status: 'dismissed', note: 'Luxury unit, fine', resolvedByName: 'Admin Ada' });
    await runPriceStats(NOW);
    expect(flags).toHaveLength(1);
    expect(f.status).toBe('dismissed');
    expect(pricey.status).toBe('available');
  });
});

describe('supply gaps', () => {
  const search = (user: string, key: string, label = 'Lekki, Eti-Osa') => searches.push({ user, active: true, locationKey: key, location: { label } });

  it('counts demand by area against live listings there, only for 3+ different people, biggest gap first', async () => {
    ['u1', 'u2', 'u3', 'u4'].forEach((u) => search(u, 'pl:NG|lagos|eti-osa'));
    ['u1', 'u2', 'u3'].forEach((u) => search(u, 'pl:NG|lagos|ikeja', 'Ikeja'));
    search('u1', 'pl:NG|oyo|ibadan north', 'Bodija');
    search('u1', 'pl:NG|oyo|ibadan north', 'Bodija'); // one person twice is still one person
    listing();
    listing();
    listing({ place: { region: 'Lagos', subregion: 'Ikeja' } });
    listing({ status: 'sold' });
    const r = await getSupplyGaps(NOW);
    expect(r.items).toEqual([
      { locationKey: 'pl:NG|lagos|eti-osa', label: 'Lekki, Eti-Osa', people: 4, searches: 4, supply: 2, gap: 2 },
      { locationKey: 'pl:NG|lagos|ikeja', label: 'Ikeja', people: 3, searches: 3, supply: 1, gap: 2 },
    ]);
  });
});
