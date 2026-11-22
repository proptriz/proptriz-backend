jest.mock('../src/models/savedSearch', () => {
  const actual = jest.requireActual('../src/models/savedSearch');
  return { ...actual, SavedSearch: { countDocuments: jest.fn(), create: jest.fn(), find: jest.fn(), findOne: jest.fn(), deleteOne: jest.fn() } };
});
jest.mock('../src/models/property', () => ({ __esModule: true, default: { countDocuments: jest.fn() } }));

import { Types } from 'mongoose';
import { SavedSearch } from '../src/models/savedSearch';
import Property from '../src/models/property';
import {
  createSavedSearch, defaultSearchName, deleteSavedSearch, listingFilterFor, parseCriteria,
  previewMatchCount, SavedSearchLimitError, SavedSearchNotFoundError, SavedSearchValidationError, updateSavedSearch,
} from '../src/services/savedSearch.service';

const USER = new Types.ObjectId().toString();
const mocked = SavedSearch as unknown as Record<string, jest.Mock>;

beforeEach(() => {
  jest.clearAllMocks();
  mocked.countDocuments.mockResolvedValue(0);
  mocked.create.mockImplementation(async (doc: any) => ({ _id: new Types.ObjectId(), createdAt: new Date(), matchCount: 0, ...doc }));
});

describe('parseCriteria', () => {
  it('accepts a full search', () => {
    expect(parseCriteria({
      listed_for: 'rent', category: 'house', min_price: '1000000', max_price: 5000000, keywords: 'Pool, Gate ', postcode: 'la-11',
    })).toEqual({
      listedFor: 'rent', category: 'house', minPrice: 1_000_000, maxPrice: 5_000_000, keywords: ['pool', 'gate'],
      location: { kind: 'postcode', postcode: 'LA-11', label: undefined },
    });
  });

  it('treats "all" and empty values as no filter', () => {
    expect(parseCriteria({ listed_for: 'all', category: '', min_price: '' })).toEqual({
      listedFor: undefined, category: undefined, minPrice: undefined, maxPrice: undefined, keywords: [], location: undefined,
    });
  });

  it.each([
    [{ listed_for: 'lease' }, /rent or sale/],
    [{ category: 'castle' }, /category/i],
    [{ min_price: -1 }, /positive/],
    [{ max_price: 'abc' }, /positive/],
    [{ min_price: 10, max_price: 5 }, /cannot be higher/],
    [{ keywords: ['a'] }, /2 to 30/],
    [{ keywords: ['one', 'two', 'three', 'four', 'five', 'six'] }, /at most 5/],
    [{ postcode: 'nonsense' }, /Invalid postcode/],
    [{ postcode: 'LA', place_country: 'NG' }, /not both/],
    [{ place_country: 'Nigeria', place_region: 'Lagos' }, /2-letter/],
    [{ place_country: 'NG' }, /at least a region/],
  ])('rejects %j', (input, message) => {
    expect(() => parseCriteria(input as any)).toThrow(SavedSearchValidationError);
    expect(() => parseCriteria(input as any)).toThrow(message);
  });

  it('accepts a place in any country', () => {
    expect(parseCriteria({ place_country: 'ke', place_region: 'Nairobi', place_subregion: 'Westlands' }).location).toEqual({
      kind: 'place', place: { country: 'KE', region: 'Nairobi', subregion: 'Westlands', area: undefined }, label: undefined,
    });
  });
});

describe('defaultSearchName', () => {
  it('describes the search when the person gives no name', () => {
    expect(defaultSearchName(parseCriteria({ listed_for: 'sale', category: 'land', postcode: 'LA', location_label: 'Lagos' }))).toBe('Buy · land · Lagos');
    expect(defaultSearchName(parseCriteria({}))).toBe('Any listing');
  });
});

describe('createSavedSearch', () => {
  it('stores the criteria with the indexed location key and a fingerprint', async () => {
    const dto = await createSavedSearch(USER, { name: 'Flats in Lekki', listed_for: 'rent', postcode: 'LA-11-U34', frequency: 'daily' });
    expect(mocked.create).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Flats in Lekki', listedFor: 'rent', locationKey: 'pc:LA-11-U34', frequency: 'daily', active: true,
      fingerprint: expect.stringMatching(/^[0-9a-f]{40}$/),
    }));
    expect(dto).toMatchObject({ name: 'Flats in Lekki', listed_for: 'rent', frequency: 'daily', active: true });
  });

  it('defaults to instant alerts and names the search for the person', async () => {
    const dto = await createSavedSearch(USER, { category: 'house' });
    expect(dto).toMatchObject({ frequency: 'instant', name: 'house' });
  });

  it('refuses a 4th search on the free limit of 3, and says what the limit is', async () => {
    mocked.countDocuments.mockResolvedValue(3);
    const err = await createSavedSearch(USER, {}).catch((e) => e);
    expect(err).toBeInstanceOf(SavedSearchLimitError);
    expect(err).toMatchObject({ status: 409, limit: 3 });
    expect(err.message).toMatch(/up to 3 searches/);
    expect(mocked.create).not.toHaveBeenCalled();
  });

  it('allows the 3rd search', async () => {
    mocked.countDocuments.mockResolvedValue(2);
    await expect(createSavedSearch(USER, { category: 'house' })).resolves.toMatchObject({ name: 'house' });
  });

  it("uses the limit it is given (the caller passes the person's own entitlement)", async () => {
    mocked.countDocuments.mockResolvedValue(3);
    await expect(createSavedSearch(USER, { category: 'house' }, 5)).resolves.toBeDefined();
  });

  it('grandfathers people above the limit: 7 old searches stay, an 8th is refused, nothing is deleted', async () => {
    mocked.countDocuments.mockResolvedValue(7);
    await expect(createSavedSearch(USER, { category: 'land' }, 3)).rejects.toBeInstanceOf(SavedSearchLimitError);
    expect(mocked.deleteOne).not.toHaveBeenCalled();
    expect(mocked.create).not.toHaveBeenCalled();
  });

  it('refuses a search the person already saved', async () => {
    mocked.create.mockRejectedValue({ code: 11000 });
    await expect(createSavedSearch(USER, { category: 'house' })).rejects.toThrow(/already saved/);
  });

  it('rejects a bad frequency or an over-long name', async () => {
    await expect(createSavedSearch(USER, { frequency: 'hourly' })).rejects.toThrow(/instant or daily/);
    await expect(createSavedSearch(USER, { name: 'x'.repeat(61) })).rejects.toThrow(/too long/);
  });
});

describe('updateSavedSearch', () => {
  it('still lets a grandfathered person (above the limit) pause and edit', async () => {
    mocked.countDocuments.mockResolvedValue(7);
    const doc: any = {
      _id: new Types.ObjectId(), name: 'Old', frequency: 'instant', active: true, keywords: [], createdAt: new Date(),
      set: jest.fn((k: string, v: unknown) => { doc[k] = v; }), save: jest.fn().mockResolvedValue(undefined),
    };
    mocked.findOne.mockResolvedValue(doc);
    await expect(updateSavedSearch(USER, String(doc._id), { active: false, category: 'house' })).resolves.toMatchObject({ active: false });
    expect(doc.save).toHaveBeenCalled();
    expect(mocked.countDocuments).not.toHaveBeenCalled();
  });

  const existing = () => {
    const doc: any = {
      _id: new Types.ObjectId(), name: 'Old', frequency: 'instant', active: true, keywords: [], createdAt: new Date(),
      set: jest.fn((k: string, v: unknown) => { doc[k] = v; }), save: jest.fn().mockResolvedValue(undefined),
    };
    return doc;
  };

  it('pauses and renames without touching the criteria', async () => {
    const doc = existing();
    mocked.findOne.mockResolvedValue(doc);
    const dto = await updateSavedSearch(USER, String(doc._id), { active: false, name: 'Paused one' });
    expect(dto).toMatchObject({ name: 'Paused one', active: false, frequency: 'instant' });
    expect(doc.fingerprint).toBeUndefined();
  });

  it('recomputes the location key and fingerprint when the criteria change', async () => {
    const doc = existing();
    mocked.findOne.mockResolvedValue(doc);
    await updateSavedSearch(USER, String(doc._id), { postcode: 'LA-11', listed_for: 'sale' });
    expect(doc.locationKey).toBe('pc:LA-11');
    expect(doc.listedFor).toBe('sale');
    expect(doc.fingerprint).toMatch(/^[0-9a-f]{40}$/);
  });

  it('only finds searches that belong to the person', async () => {
    mocked.findOne.mockResolvedValue(null);
    const id = new Types.ObjectId().toString();
    await expect(updateSavedSearch(USER, id, { active: false })).rejects.toBeInstanceOf(SavedSearchNotFoundError);
    expect(mocked.findOne).toHaveBeenCalledWith({ _id: id, user: new Types.ObjectId(USER) });
    await expect(updateSavedSearch(USER, 'not-an-id', {})).rejects.toBeInstanceOf(SavedSearchNotFoundError);
  });

  it('rejects a non-boolean active', async () => {
    mocked.findOne.mockResolvedValue(existing());
    await expect(updateSavedSearch(USER, new Types.ObjectId().toString(), { active: 'no' })).rejects.toThrow(/true or false/);
  });
});

describe('deleteSavedSearch', () => {
  it('deletes only the person\'s own search, and says so when nothing was deleted', async () => {
    const id = new Types.ObjectId().toString();
    mocked.deleteOne.mockResolvedValue({ deletedCount: 1 });
    await deleteSavedSearch(USER, id);
    expect(mocked.deleteOne).toHaveBeenCalledWith({ _id: id, user: new Types.ObjectId(USER) });
    mocked.deleteOne.mockResolvedValue({ deletedCount: 0 });
    await expect(deleteSavedSearch(USER, id)).rejects.toBeInstanceOf(SavedSearchNotFoundError);
  });
});

describe('listingFilterFor / previewMatchCount', () => {
  const now = new Date('2026-11-22T10:00:00Z');

  it('builds the live-listing filter from the criteria', () => {
    const filter: any = listingFilterFor(
      parseCriteria({ listed_for: 'rent', category: 'house', min_price: 100, max_price: 900, postcode: 'LA-11', keywords: 'pool' }), now,
    );
    expect(filter.$and).toEqual(expect.arrayContaining([
      { status: 'available', expired_by: { $gt: now } },
      { listed_for: 'rent' },
      { category: 'house' },
      { price: { $gte: 100, $lte: 900 } },
      { country: 'NG', 'postcode.segments.state': 'LA', 'postcode.segments.lga': '11' },
    ]));
    expect(JSON.stringify(filter)).toContain('"$or"');
  });

  it('escapes keywords so they cannot act as a pattern', () => {
    const filter: any = listingFilterFor(parseCriteria({ keywords: 'a.b+' }), now);
    const keywordClause = filter.$and.find((c: any) => c.$or);
    expect(keywordClause.$or[0].title.test('a.b+')).toBe(true);
    expect(keywordClause.$or[0].title.test('axb')).toBe(false);
  });

  it('counts up to a cap and says when the count was capped', async () => {
    (Property.countDocuments as jest.Mock).mockResolvedValueOnce(12).mockResolvedValueOnce(100);
    expect(await previewMatchCount({ category: 'house' })).toEqual({ count: 12, capped: false });
    expect(await previewMatchCount({ category: 'house' })).toEqual({ count: 100, capped: true });
    expect(Property.countDocuments).toHaveBeenCalledWith(expect.anything(), { limit: 100 });
  });
});
