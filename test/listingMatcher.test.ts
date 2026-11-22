// The matching query is checked with `sift`, the same query evaluator Mongoose uses
// for its own filters, so the rules are tested without a database.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const sift = require('sift').default ?? require('sift');

jest.mock('../src/models/alertEvent', () => ({
  AlertEvent: { findOneAndUpdate: jest.fn(), updateOne: jest.fn(), find: jest.fn() },
  MAX_EVENT_ATTEMPTS: 5,
}));
jest.mock('../src/models/savedSearch', () => ({ SavedSearch: { find: jest.fn(), updateMany: jest.fn() } }));
jest.mock('../src/models/property', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../src/models/user', () => ({ __esModule: true, default: { distinct: jest.fn() } }));
jest.mock('../src/services/notification.service', () => ({ notifyNewListing: jest.fn() }));

import { Types } from 'mongoose';
import { AlertEvent } from '../src/models/alertEvent';
import { SavedSearch } from '../src/models/savedSearch';
import Property from '../src/models/property';
import User from '../src/models/user';
import { notifyNewListing } from '../src/services/notification.service';
import { listingLocationKeys, searchLocationKey } from '../src/services/locationKeys';
import {
  buildMatchQuery, groupByUser, keywordsMatch, MatchableListing, processListingEvent, processPendingEvents,
} from '../src/services/listingMatcher.service';

const oid = () => new Types.ObjectId();
const OWNER = oid();
const FUTURE = new Date(Date.now() + 10 * 86_400_000);

const listing = (over: Partial<MatchableListing> = {}): MatchableListing & Record<string, any> => ({
  _id: oid(),
  user: OWNER,
  title: '2 bedroom flat with pool',
  address: 'Admiralty Way, Lekki',
  description: 'Gated estate, 24h power',
  features: ['parking'],
  price: 3_000_000,
  listed_for: 'rent',
  category: 'house',
  status: 'available',
  expired_by: FUTURE,
  currency: 'NGN',
  period: 'yearly',
  country: 'NG',
  postcode: { segments: { state: 'LA', lga: '11', district: 'U34', area: 'ZR' } },
  place: { region: 'Lagos', subregion: 'Eti-Osa', area: 'Lekki' },
  ...over,
});

interface SearchDoc {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  name: string;
  active: boolean;
  frequency: 'instant' | 'daily';
  keywords: string[];
  locationKey?: string | null;
  listedFor?: string | null;
  category?: string | null;
  minPrice?: number | null;
  maxPrice?: number | null;
}
const search = (over: Partial<SearchDoc> = {}): SearchDoc => ({
  _id: oid(), user: oid(), name: 'My search', active: true, frequency: 'instant', keywords: [], ...over,
});

const matches = (l: MatchableListing, docs: SearchDoc[]) =>
  docs.filter(sift(buildMatchQuery(l, listingLocationKeys(l as any))));

describe('buildMatchQuery', () => {
  const lekkiKey = searchLocationKey({ kind: 'place', place: { country: 'NG', region: 'Lagos', subregion: 'Eti-Osa' } });
  const pcKey = searchLocationKey({ kind: 'postcode', postcode: 'LA-11' });

  it('matches a search for anywhere, for the area, and for a wider area', () => {
    const anywhere = search();
    const area = search({ locationKey: lekkiKey });
    const postcode = search({ locationKey: pcKey });
    expect(matches(listing(), [anywhere, area, postcode])).toHaveLength(3);
  });

  it('skips searches for another area', () => {
    const elsewhere = search({ locationKey: searchLocationKey({ kind: 'place', place: { country: 'NG', region: 'Abuja' } }) });
    const otherLga = search({ locationKey: searchLocationKey({ kind: 'postcode', postcode: 'LA-12' }) });
    expect(matches(listing(), [elsewhere, otherLga])).toHaveLength(0);
  });

  it('respects rent or sale, and property type, with "any" matching everything', () => {
    const l = listing();
    expect(matches(l, [search({ listedFor: 'rent' }), search({ listedFor: null }), search({ listedFor: 'sale' })])).toHaveLength(2);
    expect(matches(l, [search({ category: 'house' }), search({ category: 'land' }), search({ category: null })])).toHaveLength(2);
  });

  it('respects the price range, including one-sided ranges and the exact edges', () => {
    const l = listing({ price: 3_000_000 });
    const inside = search({ minPrice: 2_000_000, maxPrice: 4_000_000 });
    const edgeLow = search({ minPrice: 3_000_000 });
    const edgeHigh = search({ maxPrice: 3_000_000 });
    const tooCheap = search({ maxPrice: 2_999_999 });
    const tooPricey = search({ minPrice: 3_000_001 });
    expect(matches(l, [inside, edgeLow, edgeHigh, tooCheap, tooPricey]).map((s) => s._id)).toEqual([inside._id, edgeLow._id, edgeHigh._id]);
  });

  it('never alerts the owner about their own listing, and skips paused searches', () => {
    const own = search({ user: OWNER });
    const paused = search({ active: false });
    const normal = search();
    expect(matches(listing(), [own, paused, normal]).map((s) => s._id)).toEqual([normal._id]);
  });

  it('resumes after a cursor', () => {
    const a = search();
    const b = search();
    const l = listing();
    const query = buildMatchQuery(l, listingLocationKeys(l as any), a._id);
    expect([a, b].filter(sift(query)).map((s) => s._id)).toEqual(a._id < b._id ? [b._id] : []);
  });
});

describe('keywordsMatch', () => {
  const l = listing();
  it('needs every keyword, anywhere in the listing text, ignoring case', () => {
    expect(keywordsMatch([], l)).toBe(true);
    expect(keywordsMatch(undefined, l)).toBe(true);
    expect(keywordsMatch(['pool', 'GATED'], l)).toBe(true);
    expect(keywordsMatch(['parking'], l)).toBe(true);
    expect(keywordsMatch(['pool', 'garden'], l)).toBe(false);
  });
});

describe('groupByUser', () => {
  it('gives one alert per person, instant if any of their searches is instant', () => {
    const u1 = oid();
    const u2 = oid();
    const a = search({ user: u1, frequency: 'daily', name: 'Daily one' });
    const b = search({ user: u1, frequency: 'instant', name: 'Instant one' });
    const c = search({ user: u2, frequency: 'daily', name: 'Other person' });
    const grouped = groupByUser([a, b, c] as any);
    expect(grouped).toHaveLength(2);
    expect(grouped.find((g) => g.userId === String(u1))).toMatchObject({ instant: true, searchName: 'Instant one', searchIds: [String(a._id), String(b._id)] });
    expect(grouped.find((g) => g.userId === String(u2))).toMatchObject({ instant: false });
  });
});

// ─── processListingEvent, with the database mocked ───────────────────────────

const chain = (rows: any[]) => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }) });
const eventDoc = (over: Record<string, any> = {}) => ({
  _id: oid(), status: 'pending', property: oid(), attempts: 1, matched: 0, alerted: 0, cursor: undefined, ...over,
});
const asLean = (value: any) => ({ select: () => ({ lean: async () => value }) });

beforeEach(() => {
  jest.clearAllMocks();
  (AlertEvent.updateOne as jest.Mock).mockResolvedValue({});
  (SavedSearch.updateMany as jest.Mock).mockResolvedValue({});
  (User.distinct as jest.Mock).mockResolvedValue([]);
  (notifyNewListing as jest.Mock).mockResolvedValue({ status: 'created' });
});

describe('processListingEvent', () => {
  it('does nothing for an event that is not pending (already claimed or finished)', async () => {
    (AlertEvent.findOneAndUpdate as jest.Mock).mockResolvedValue(null);
    expect(await processListingEvent('x')).toEqual({ status: 'skipped', matched: 0, alerted: 0 });
    expect(notifyNewListing).not.toHaveBeenCalled();
  });

  it('alerts nobody for a listing that is no longer live, and finishes the event', async () => {
    (AlertEvent.findOneAndUpdate as jest.Mock).mockResolvedValue(eventDoc());
    (Property.findById as jest.Mock).mockReturnValue(asLean(listing({ status: 'sold' } as any)));
    const result = await processListingEvent('x');
    expect(result.status).toBe('done');
    expect(notifyNewListing).not.toHaveBeenCalled();
    expect(SavedSearch.find).not.toHaveBeenCalled();
  });

  it('alerts each matching person once, with the right listing and speed', async () => {
    const l = listing();
    const u1 = oid(); const u2 = oid(); const u3 = oid();
    const s1 = search({ user: u1, frequency: 'instant', name: 'Lekki flats' });
    const s2 = search({ user: u2, frequency: 'daily' });
    const s3 = search({ user: u3, keywords: ['garden'] }); // keyword does not match
    (AlertEvent.findOneAndUpdate as jest.Mock).mockResolvedValue(eventDoc());
    (Property.findById as jest.Mock).mockReturnValue(asLean(l));
    (SavedSearch.find as jest.Mock).mockReturnValueOnce(chain([s1, s2, s3]));

    const result = await processListingEvent('x', { chunk: 200 });

    expect(result).toMatchObject({ status: 'done', matched: 2, alerted: 2 });
    expect(notifyNewListing).toHaveBeenCalledTimes(2);
    expect(notifyNewListing).toHaveBeenCalledWith(String(u1), expect.objectContaining({
      savedSearchId: String(s1._id), searchName: 'Lekki flats', instant: true,
      listing: expect.objectContaining({ id: String(l._id), priceText: '₦3,000,000 /yr', locationText: 'Lekki, Eti-Osa' }),
    }));
    expect(notifyNewListing).toHaveBeenCalledWith(String(u2), expect.objectContaining({ instant: false }));
    // Matched searches are counted; the one that failed the keyword check is not.
    expect(SavedSearch.updateMany).toHaveBeenCalledWith({ _id: { $in: [s1._id, s2._id] } }, expect.anything());
  });

  it('skips suspended accounts', async () => {
    const u1 = oid(); const u2 = oid();
    (AlertEvent.findOneAndUpdate as jest.Mock).mockResolvedValue(eventDoc());
    (Property.findById as jest.Mock).mockReturnValue(asLean(listing()));
    (SavedSearch.find as jest.Mock).mockReturnValueOnce(chain([search({ user: u1 }), search({ user: u2 })]));
    (User.distinct as jest.Mock).mockResolvedValue([u1]);
    await processListingEvent('x');
    expect(notifyNewListing).toHaveBeenCalledTimes(1);
    expect(notifyNewListing).toHaveBeenCalledWith(String(u2), expect.anything());
  });

  it('keeps going when one person\'s alert fails', async () => {
    (AlertEvent.findOneAndUpdate as jest.Mock).mockResolvedValue(eventDoc());
    (Property.findById as jest.Mock).mockReturnValue(asLean(listing()));
    (SavedSearch.find as jest.Mock).mockReturnValueOnce(chain([search(), search()]));
    (notifyNewListing as jest.Mock).mockRejectedValueOnce(new Error('push down')).mockResolvedValueOnce({ status: 'created' });
    const result = await processListingEvent('x');
    expect(result).toMatchObject({ status: 'done', matched: 2, alerted: 1 });
  });

  it('leaves the event pending, with a cursor, when time runs out before all searches are handled', async () => {
    const first = [search(), search()];
    (AlertEvent.findOneAndUpdate as jest.Mock).mockResolvedValue(eventDoc());
    (Property.findById as jest.Mock).mockReturnValue(asLean(listing()));
    (SavedSearch.find as jest.Mock).mockReturnValueOnce(chain(first));
    const result = await processListingEvent('x', { chunk: 2, budgetMs: -1 });
    expect(result.status).toBe('pending');
    expect(AlertEvent.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: expect.objectContaining({ cursor: first[1]._id }) });
    expect(SavedSearch.find).toHaveBeenCalledTimes(1);
  });

  it('gives up and marks the event failed after too many attempts', async () => {
    (AlertEvent.findOneAndUpdate as jest.Mock).mockResolvedValue(eventDoc({ attempts: 5 }));
    (Property.findById as jest.Mock).mockReturnValue(asLean(listing()));
    (SavedSearch.find as jest.Mock).mockImplementation(() => { throw new Error('db down'); });
    const result = await processListingEvent('x');
    expect(result.status).toBe('failed');
    expect(AlertEvent.updateOne).toHaveBeenLastCalledWith(expect.anything(), { $set: expect.objectContaining({ status: 'failed', lastError: 'db down' }) });
  });
});

describe('processPendingEvents', () => {
  it('only picks events older than a minute, so the publishing request gets its own go first', async () => {
    const find = jest.fn().mockReturnValue({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) });
    (AlertEvent.find as jest.Mock).mockImplementation(find);
    const now = new Date('2026-11-22T10:00:00Z');
    await processPendingEvents(now);
    expect(find).toHaveBeenCalledWith({ status: 'pending', createdAt: { $lte: new Date('2026-11-22T09:59:00Z') } });
  });
});
