// A listing needs a way to reach the owner: phone, WhatsApp or email on the
// profile. Checked on create and on relist, not on ordinary edits.
jest.mock('../src/models/userSettings', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../src/models/property', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../src/services/property.service', () => ({
  __esModule: true,
  default: {
    createProperty: jest.fn(async () => ({ _id: 'p1' })), updateProperty: jest.fn(async () => ({ _id: 'p1' })),
    updatePropertyImage: jest.fn(), deletePropertyImage: jest.fn(),
  },
}));
jest.mock('../src/services/duplicates/duplicates.service', () => ({
  ...jest.requireActual('../src/services/duplicates/duplicates.service'),
  assertListingQuota: jest.fn().mockResolvedValue(undefined),
  ownDuplicateCandidates: jest.fn().mockResolvedValue([]),
  recordOwnerConfirmed: jest.fn(),
  refreshFingerprint: jest.fn().mockResolvedValue(null),
  scanListing: jest.fn().mockResolvedValue(0),
}));
jest.mock('../src/services/listingMatcher.service', () => ({ recordListingPublished: jest.fn(async () => null), processListingEvent: jest.fn() }));

import UserSettings from '../src/models/userSettings';
import Property from '../src/models/property';
import PropertyService from '../src/services/property.service';
import PropertyController from '../src/controllers/propertyController';
import { assertCanList, ContactRequiredError, isRelist } from '../src/services/ownerContact.service';

const profile = (p: Record<string, string> | null) =>
  (UserSettings.findOne as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => p }) });
const stored = (p: Record<string, unknown> | null) =>
  (Property.findById as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => (p ? { user: 'u1', ...p } : p) }) });
const PID = '64b7f0c2a1b2c3d4e5f60aaa';
const res = () => {
  const r: any = { headersSent: false, writableFinished: true, once: jest.fn() };
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
};
const req = (body: Record<string, unknown>, params: Record<string, string> = {}) =>
  ({ body, params, currentUser: { _id: 'u1' } } as any);

beforeEach(() => jest.clearAllMocks());

describe('assertCanList', () => {
  it.each([
    [{ phone: '+2348012345678', whatsapp: '', email: '' }],
    [{ phone: '', whatsapp: '+2348012345678', email: '' }],
    [{ phone: '', whatsapp: '', email: 'ada@example.com' }],
  ])('passes with any one way to be reached: %j', async (p) => {
    profile(p);
    await expect(assertCanList('u1')).resolves.toBeUndefined();
  });

  it('refuses with 422 contact_required when there is none (or no profile at all)', async () => {
    profile({ phone: ' ', whatsapp: '', email: '' });
    await expect(assertCanList('u1')).rejects.toMatchObject({ statusCode: 422, code: 'contact_required' });
    profile(null);
    await expect(assertCanList('u1')).rejects.toBeInstanceOf(ContactRequiredError);
  });
});

describe('isRelist', () => {
  const live = { status: 'available', expired_by: new Date('2026-12-30') };
  it('an edit that sends the listing back unchanged is not a relist', () => {
    expect(isRelist(live, { status: 'available', expired_by: '2026-12-30T00:00:00.000Z', title: 'New title' })).toBe(false);
  });
  it('becoming available again, or a later expiry, is a relist', () => {
    expect(isRelist({ status: 'expired', expired_by: new Date('2026-11-01') }, { status: 'available' })).toBe(true);
    expect(isRelist(live, { expired_by: '2027-01-30' })).toBe(true);
    expect(isRelist(live, { status: 'sold' })).toBe(false);
  });
});

describe('listing endpoints', () => {
  it('create: 422 with code contact_required, nothing created', async () => {
    profile({ phone: '', whatsapp: '', email: '' });
    const r = res();
    await PropertyController.addProperty(req({ title: 'Flat' }), r);
    expect(r.status).toHaveBeenCalledWith(422);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'contact_required' }));
    expect(PropertyService.createProperty).not.toHaveBeenCalled();
  });

  it('create: goes ahead with a WhatsApp number', async () => {
    profile({ phone: '', whatsapp: '+2348012345678', email: '' });
    const r = res();
    await PropertyController.addProperty(req({ title: 'Flat' }), r);
    expect(r.status).toHaveBeenCalledWith(201);
  });

  it('edit of an existing live listing works without contact details', async () => {
    profile(null);
    stored({ status: 'available', expired_by: new Date('2026-12-30') });
    const r = res();
    await PropertyController.updateProperty(req({ status: 'available', expired_by: '2026-12-30T00:00:00.000Z', title: 'x' }, { pid: PID }), r);
    expect(r.status).toHaveBeenCalledWith(200);
  });

  it('relisting an expired listing needs contact details', async () => {
    profile(null);
    stored({ status: 'expired', expired_by: new Date('2026-11-01') });
    const r = res();
    await PropertyController.updateProperty(req({ status: 'available' }, { pid: PID }), r);
    expect(r.status).toHaveBeenCalledWith(422);
    expect(PropertyService.updateProperty).not.toHaveBeenCalled();
  });
});

describe('only the owner can change a listing', () => {
  const someoneElses = () => stored({ user: 'u2', status: 'available', expired_by: new Date('2026-12-30') });
  const file = { buffer: Buffer.from('x') };

  it('edit: 403 for another user, nothing updated', async () => {
    someoneElses();
    const r = res();
    await PropertyController.updateProperty(req({ title: 'Mine now' }, { pid: PID }), r);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(PropertyService.updateProperty).not.toHaveBeenCalled();
  });

  it('edit: 404 for a missing listing or a bad id', async () => {
    stored(null);
    let r = res();
    await PropertyController.updateProperty(req({ title: 'x' }, { pid: PID }), r);
    expect(r.status).toHaveBeenCalledWith(404);
    r = res();
    await PropertyController.updateProperty(req({ title: 'x' }, { pid: 'not-an-id' }), r);
    expect(r.status).toHaveBeenCalledWith(404);
  });

  it('edit: the owner can never move ownership, ratings or server fields', async () => {
    profile({ phone: '+2348012345678', whatsapp: '', email: '' });
    stored({ status: 'available', expired_by: new Date('2026-12-30') });
    const r = res();
    await PropertyController.updateProperty(req({
      title: 'Fresh title', user: 'u2', average_rating: 5, review_count: 99, hidden_by_suspension: false,
      images: ['https://x'], country: 'KE', $set: { user: 'u2' },
    }, { pid: PID }), r);
    expect(r.status).toHaveBeenCalledWith(200);
    const sent = (PropertyService.updateProperty as jest.Mock).mock.calls[0][1];
    expect(sent.title).toBe('Fresh title');
    for (const k of ['user', 'average_rating', 'review_count', 'hidden_by_suspension', 'images', 'country', '$set']) {
      expect(sent).not.toHaveProperty(k);
    }
  });

  it('photo upload and photo delete: 403 for another user', async () => {
    someoneElses();
    let r = res();
    await PropertyController.updatePropertyImage({ body: { property_id: PID }, file, currentUser: { _id: 'u1' } } as any, r);
    expect(r.status).toHaveBeenCalledWith(403);
    r = res();
    await PropertyController.deletePropertyImage({ body: { property_id: PID, image_url: 'https://x' }, currentUser: { _id: 'u1' } } as any, r);
    expect(r.status).toHaveBeenCalledWith(403);
  });
});

describe('duplicate warning and daily cap on create', () => {
  const dup = jest.requireMock('../src/services/duplicates/duplicates.service');
  const { ListingLimitError } = jest.requireActual('../src/services/duplicates/duplicates.service');
  const candidate = { id: 'p9', title: 'My flat', banner: '', status: 'available', expired_by: null, signals: { distanceM: 10, samePostcodeUnit: false, priceClose: true } };
  beforeEach(() => profile({ phone: '+2348012345678', whatsapp: '', email: '' }));

  it('409 duplicate_suspected with the candidates, and nothing created', async () => {
    dup.ownDuplicateCandidates.mockResolvedValueOnce([candidate]);
    const r = res();
    await PropertyController.addProperty(req({ title: 'Flat' }), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'duplicate_suspected', candidates: [candidate] }));
    expect(PropertyService.createProperty).not.toHaveBeenCalled();
  });

  it('allow_duplicate goes ahead and remembers the pair as confirmed by the owner', async () => {
    dup.ownDuplicateCandidates.mockResolvedValueOnce([candidate]);
    const r = res();
    await PropertyController.addProperty(req({ title: 'Flat', allow_duplicate: 'true' }), r);
    expect(r.status).toHaveBeenCalledWith(201);
    expect(dup.recordOwnerConfirmed).toHaveBeenCalledWith('p1', ['p9'], 'u1');
    expect((PropertyService.createProperty as jest.Mock).mock.calls[0][1]).not.toHaveProperty('allow_duplicate');
  });

  it('429 listing_limit over the daily cap', async () => {
    dup.assertListingQuota.mockRejectedValueOnce(new ListingLimitError(10));
    const r = res();
    await PropertyController.addProperty(req({ title: 'Flat' }), r);
    expect(r.status).toHaveBeenCalledWith(429);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'listing_limit' }));
  });
});
