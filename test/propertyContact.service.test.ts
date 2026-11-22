jest.mock('../src/models/property', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../src/models/propertyContact', () => ({ __esModule: true, default: { updateOne: jest.fn(), countDocuments: jest.fn() } }));

import Property from '../src/models/property';
import PropertyContact from '../src/models/propertyContact';
import PropertyService from '../src/services/property.service';

const property = { _id: 'p1', user: 'owner-1', username: 'Ade', title: 'Flat', postcode: { code: 'LA-11-U34-ZR-63' } };
const stub = () => (Property.findById as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => property }) });
const contact = PropertyContact as unknown as Record<string, jest.Mock>;

beforeEach(() => { jest.clearAllMocks(); stub(); });

describe('PropertyService.recordContact', () => {
  it('flags the first contact from a person on a listing', async () => {
    contact.updateOne.mockResolvedValue({ upsertedCount: 1 });
    contact.countDocuments.mockResolvedValue(1);
    const result = await PropertyService.recordContact('p1', { _id: 'u1' } as any, 'call');
    expect(result).toMatchObject({ postcode: 'LA-11-U34-ZR-63', owner: false, firstContact: true });
    expect(result.listing).toBe(property);
  });

  it('does not flag the same channel tapped again', async () => {
    contact.updateOne.mockResolvedValue({ upsertedCount: 0 });
    const result = await PropertyService.recordContact('p1', { _id: 'u1' } as any, 'call');
    expect(result.firstContact).toBe(false);
  });

  it('does not flag a second channel from the same person: one enquirer, one alert', async () => {
    contact.updateOne.mockResolvedValue({ upsertedCount: 1 });
    contact.countDocuments.mockResolvedValue(2);
    expect((await PropertyService.recordContact('p1', { _id: 'u1' } as any, 'chat')).firstContact).toBe(false);
  });

  it('never records or flags the owner', async () => {
    const result = await PropertyService.recordContact('p1', { _id: 'owner-1' } as any, 'call');
    expect(result).toMatchObject({ owner: true, firstContact: false, listing: null });
    expect(contact.updateOne).not.toHaveBeenCalled();
  });
});
