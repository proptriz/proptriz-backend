// Saving a map-pin / near-me search: the pin becomes an area and is then dropped.
jest.mock('../src/models/savedSearch', () => {
  const actual = jest.requireActual('../src/models/savedSearch');
  return { ...actual, SavedSearch: { countDocuments: jest.fn(), create: jest.fn(), findOne: jest.fn() } };
});
jest.mock('../src/models/property', () => ({ __esModule: true, default: { countDocuments: jest.fn() } }));
jest.mock('../src/services/pinArea.service', () => {
  const actual = jest.requireActual('../src/services/pinArea.service');
  return { ...actual, resolvePinArea: jest.fn() };
});

import { Types } from 'mongoose';
import { SavedSearch } from '../src/models/savedSearch';
import Property from '../src/models/property';
import { PinResolveError, resolvePinArea } from '../src/services/pinArea.service';
import {
  createSavedSearch, previewMatchCount, SavedSearchLimitError, SavedSearchValidationError, updateSavedSearch,
} from '../src/services/savedSearch.service';

const USER = new Types.ObjectId().toString();
const mocked = SavedSearch as unknown as Record<string, jest.Mock>;
const resolve = resolvePinArea as jest.Mock;

const LEKKI_DISTRICT = {
  tier: 'district',
  location: { kind: 'postcode', postcode: 'LA-11-U34', label: 'Lekki Phase 1, Eti-Osa', tier: 'district' },
};
const PIN = { pin_lat: 6.447812, pin_lng: 3.472345 };

beforeEach(() => {
  jest.clearAllMocks();
  mocked.countDocuments.mockResolvedValue(0);
  mocked.create.mockImplementation(async (doc: any) => ({ _id: new Types.ObjectId(), createdAt: new Date(), matchCount: 0, ...doc }));
  resolve.mockResolvedValue(LEKKI_DISTRICT);
});

describe('saving a pin search', () => {
  it('saves the resolved area with its label and tier', async () => {
    const dto = await createSavedSearch(USER, { ...PIN, pin_tier: 'district', listed_for: 'rent' });
    expect(resolve).toHaveBeenCalledWith(6.447812, 3.472345, 'district');
    expect(mocked.create).toHaveBeenCalledWith(expect.objectContaining({
      location: LEKKI_DISTRICT.location, locationKey: 'pc:LA-11-U34',
    }));
    expect(dto.location).toMatchObject({ kind: 'postcode', label: 'Lekki Phase 1, Eti-Osa', tier: 'district' });
    expect(dto.name).toBe('Rent · Lekki Phase 1, Eti-Osa');
  });

  it('defaults the tier to district', async () => {
    await createSavedSearch(USER, PIN);
    expect(resolve).toHaveBeenCalledWith(PIN.pin_lat, PIN.pin_lng, 'district');
  });

  it('stores no coordinates anywhere in the document or the fingerprint', async () => {
    await createSavedSearch(USER, { ...PIN, location_label: 'My exact spot' });
    const stored = mocked.create.mock.calls[0][0];
    const json = JSON.stringify(stored);
    expect(json).not.toMatch(/6\.447|3\.472|pin_lat|pin_lng|lat|lng/);
    expect(stored.location.label).toBe('Lekki Phase 1, Eti-Osa');
  });

  it('gives two pins in the same area one fingerprint, equal to the same area saved as a postcode', async () => {
    await createSavedSearch(USER, { pin_lat: 6.4501, pin_lng: 3.4701 });
    await createSavedSearch(USER, { pin_lat: 6.4512, pin_lng: 3.4688 });
    await createSavedSearch(USER, { postcode: 'LA-11-U34' });
    const [a, b, c] = mocked.create.mock.calls.map((call) => call[0].fingerprint);
    expect(a).toBe(b);
    expect(a).toBe(c);
  });

  it('saves nothing and passes on the 422 when the pin cannot be placed', async () => {
    resolve.mockRejectedValue(new PinResolveError('Could not work out the area for this pin'));
    const err = await createSavedSearch(USER, PIN).catch((e) => e);
    expect(err).toBeInstanceOf(PinResolveError);
    expect(err.status).toBe(422);
    expect(mocked.create).not.toHaveBeenCalled();
  });

  it('does not spend a lookup when the person is already at the limit', async () => {
    mocked.countDocuments.mockResolvedValue(3);
    await expect(createSavedSearch(USER, PIN, 3)).rejects.toBeInstanceOf(SavedSearchLimitError);
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...PIN, postcode: 'LA-11' }],
    [{ ...PIN, place_country: 'NG', place_region: 'Lagos' }],
    [{ pin_lat: 6.4 }],
    [{ pin_lng: 3.4 }],
    [{ pin_lat: 'abc', pin_lng: 3.4 }],
    [{ pin_lat: 91, pin_lng: 3.4 }],
    [{ ...PIN, pin_tier: 'street' }],
    [{ pin_tier: 'district' }],
  ])('rejects %j with a 400 before any lookup', async (input) => {
    const err = await createSavedSearch(USER, input as any).catch((e) => e);
    expect(err).toBeInstanceOf(SavedSearchValidationError);
    expect(err.status).toBe(400);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('re-resolves when a search is edited with a new pin', async () => {
    const doc: any = {
      _id: new Types.ObjectId(), name: 'Old', frequency: 'instant', active: true, keywords: [], createdAt: new Date(),
      set: jest.fn((k: string, v: unknown) => { doc[k] = v; }), save: jest.fn().mockResolvedValue(undefined),
    };
    mocked.findOne.mockResolvedValue(doc);
    await updateSavedSearch(USER, String(doc._id), { ...PIN, pin_tier: 'district' });
    expect(doc.location).toEqual(LEKKI_DISTRICT.location);
    expect(doc.locationKey).toBe('pc:LA-11-U34');
    expect(JSON.stringify({ ...doc, set: undefined, save: undefined })).not.toMatch(/6\.447|3\.472/);
  });
});

describe('previewing a pin search', () => {
  it('counts listings in the resolved area and says what it would be saved as', async () => {
    (Property.countDocuments as jest.Mock).mockResolvedValue(7);
    const r = await previewMatchCount({ ...PIN, pin_tier: 'district' });
    expect(r).toEqual({ count: 7, capped: false, location: { label: 'Lekki Phase 1, Eti-Osa', tier: 'district' } });
    const filter = (Property.countDocuments as jest.Mock).mock.calls[0][0];
    expect(filter.$and).toEqual(expect.arrayContaining([
      { country: 'NG', 'postcode.segments.state': 'LA', 'postcode.segments.lga': '11', 'postcode.segments.district': 'U34' },
    ]));
  });

  it('leaves location out when there is no pin', async () => {
    (Property.countDocuments as jest.Mock).mockResolvedValue(2);
    expect(await previewMatchCount({ postcode: 'LA-11' })).toEqual({ count: 2, capped: false });
  });
});
