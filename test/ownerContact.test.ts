// A listing needs a way to reach the owner: phone, WhatsApp or email on the
// profile. Checked on create and on relist, not on ordinary edits.
jest.mock('../src/models/userSettings', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../src/models/property', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../src/services/property.service', () => ({
  __esModule: true,
  default: { createProperty: jest.fn(async () => ({ _id: 'p1' })), updateProperty: jest.fn(async () => ({ _id: 'p1' })) },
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
  (Property.findById as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => p }) });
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
    await PropertyController.updateProperty(req({ status: 'available', expired_by: '2026-12-30T00:00:00.000Z', title: 'x' }, { pid: 'p1' }), r);
    expect(r.status).toHaveBeenCalledWith(200);
  });

  it('relisting an expired listing needs contact details', async () => {
    profile(null);
    stored({ status: 'expired', expired_by: new Date('2026-11-01') });
    const r = res();
    await PropertyController.updateProperty(req({ status: 'available' }, { pid: 'p1' }), r);
    expect(r.status).toHaveBeenCalledWith(422);
    expect(PropertyService.updateProperty).not.toHaveBeenCalled();
  });
});
