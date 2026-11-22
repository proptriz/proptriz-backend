jest.mock('../src/models/property', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../src/services/alertStore', () => ({ existingDedupeKeys: jest.fn() }));
jest.mock('../src/services/notification.service', () => ({ notifyListingExpiring: jest.fn() }));

import { Types } from 'mongoose';
import Property from '../src/models/property';
import { existingDedupeKeys } from '../src/services/alertStore';
import { notifyListingExpiring } from '../src/services/notification.service';
import { expiryKey, sendExpiryWarnings } from '../src/services/expiryWarnings.service';

const NOW = new Date('2026-11-22T10:00:00Z');
const HOUR = 3_600_000;
const find = Property.find as jest.Mock;

const row = (hoursLeft: number, over: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(), user: new Types.ObjectId(), username: 'Ada', title: 'Flat', price: 1_000_000, currency: 'NGN',
  listed_for: 'sale', expired_by: new Date(NOW.getTime() + hoursLeft * HOUR), ...over,
});
const query = (rows: any[]) => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => rows }) }) }) });

beforeEach(() => {
  jest.clearAllMocks();
  (existingDedupeKeys as jest.Mock).mockResolvedValue(new Set());
  (notifyListingExpiring as jest.Mock).mockResolvedValue({ status: 'created' });
});

describe('sendExpiryWarnings', () => {
  it('looks for listings about 3 days and about 1 day from expiry, live ones only', async () => {
    find.mockReturnValue(query([]));
    await sendExpiryWarnings(NOW);
    expect(find).toHaveBeenNthCalledWith(1, {
      status: 'available',
      expired_by: { $gt: new Date(NOW.getTime() + 66 * HOUR), $lte: new Date(NOW.getTime() + 72 * HOUR) },
    });
    expect(find).toHaveBeenNthCalledWith(2, {
      status: 'available',
      expired_by: { $gt: new Date(NOW.getTime() + 18 * HOUR), $lte: new Date(NOW.getTime() + 24 * HOUR) },
    });
  });

  it('warns the owner with the right number of days left', async () => {
    const three = row(70);
    const one = row(20);
    find.mockReturnValueOnce(query([three])).mockReturnValueOnce(query([one]));
    const result = await sendExpiryWarnings(NOW);
    expect(result).toEqual({ checked: 2, sent: 2 });
    expect(notifyListingExpiring).toHaveBeenCalledWith(String(three.user), 'Ada', expect.objectContaining({ daysLeft: 3, expiresOn: '2026-11-25' }));
    expect(notifyListingExpiring).toHaveBeenCalledWith(String(one.user), 'Ada', expect.objectContaining({ daysLeft: 1, expiresOn: '2026-11-23' }));
  });

  it('does not warn twice about the same listing and expiry date', async () => {
    const l = row(70);
    (existingDedupeKeys as jest.Mock).mockResolvedValue(new Set([expiryKey(String(l._id), '2026-11-25', 3)]));
    find.mockReturnValueOnce(query([l])).mockReturnValueOnce(query([]));
    expect(await sendExpiryWarnings(NOW)).toEqual({ checked: 1, sent: 0 });
    expect(notifyListingExpiring).not.toHaveBeenCalled();
  });

  it('keeps going when one warning fails', async () => {
    find.mockReturnValueOnce(query([row(70), row(69)])).mockReturnValueOnce(query([]));
    (notifyListingExpiring as jest.Mock).mockRejectedValueOnce(new Error('smtp down')).mockResolvedValueOnce({ status: 'created' });
    expect(await sendExpiryWarnings(NOW)).toEqual({ checked: 2, sent: 1 });
  });
});
