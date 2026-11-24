// Alert email and WhatsApp number default to the account's registered email
// and the profile's WhatsApp number until the person sets their own.
jest.mock('../src/models/notificationSettings', () => {
  const actual = jest.requireActual('../src/models/notificationSettings');
  return { ...actual, NotificationSettings: { getOrCreate: jest.fn() } };
});
jest.mock('../src/models/user', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../src/models/userSettings', () => ({ __esModule: true, default: { findOne: jest.fn() } }));

import { Types } from 'mongoose';
import { NotificationSettings } from '../src/models/notificationSettings';
import User from '../src/models/user';
import UserSettings from '../src/models/userSettings';
import {
  getNotificationSettings, toWhatsappNumber, updateNotificationSettings,
} from '../src/services/notificationSettings.service';

const USER = new Types.ObjectId().toString();
const chain = (v: unknown) => ({ select: () => ({ lean: async () => v }) });
const doc = (over: Record<string, unknown> = {}) => ({
  emailEnabled: false, whatsappEnabled: false, pushEnabled: false, timezone: 'Africa/Lagos', language: 'en',
  quietHours: { enabled: false, start: '21:00', end: '07:00' }, digestHour: 8, types: {}, updatedAt: new Date(),
  markModified: jest.fn(), save: jest.fn(), ...over,
});
const account = (email: string | null, whatsapp: string | null, profileEmail: string | null = null) => {
  (User.findById as jest.Mock).mockReturnValue(chain(email ? { primary_email: email } : {}));
  (UserSettings.findOne as jest.Mock).mockReturnValue(chain({ whatsapp, email: profileEmail }));
};

beforeEach(() => jest.clearAllMocks());

describe('toWhatsappNumber', () => {
  it.each([
    ['+2348012345678', '+2348012345678'],
    ['08012345678', '+2348012345678'],
    ['+234 801 234 5678', '+2348012345678'],
    ['2348012345678', '+2348012345678'],
    ['', undefined],
    ['12345', undefined],
  ])('%s -> %s', (raw, out) => expect(toWhatsappNumber(raw)).toBe(out));
});

describe('getNotificationSettings', () => {
  it('fills empty email and WhatsApp from the account; channels stay off', async () => {
    (NotificationSettings.getOrCreate as jest.Mock).mockResolvedValue(doc());
    account('Ada@Example.com', '08012345678');
    const s = await getNotificationSettings(USER);
    expect(s).toMatchObject({ email: 'ada@example.com', whatsappNumber: '+2348012345678', emailEnabled: false, whatsappEnabled: false });
  });

  it('falls back to the profile email when the account has none', async () => {
    (NotificationSettings.getOrCreate as jest.Mock).mockResolvedValue(doc());
    account(null, null, 'contact@ada.ng');
    expect(await getNotificationSettings(USER)).toMatchObject({ email: 'contact@ada.ng', whatsappNumber: null });
  });

  it('keeps what the person saved', async () => {
    (NotificationSettings.getOrCreate as jest.Mock).mockResolvedValue(doc({ email: 'mine@ada.ng', whatsappNumber: '+254712345678' }));
    account('ada@example.com', '08012345678');
    expect(await getNotificationSettings(USER)).toMatchObject({ email: 'mine@ada.ng', whatsappNumber: '+254712345678' });
    expect(User.findById).not.toHaveBeenCalled();
  });
});

describe('updateNotificationSettings', () => {
  it('switching email on without typing one uses the registered email', async () => {
    const d = doc();
    (NotificationSettings.getOrCreate as jest.Mock).mockResolvedValue(d);
    account('ada@example.com', '08012345678');
    const s = await updateNotificationSettings(USER, { emailEnabled: true, whatsappEnabled: true });
    expect(s).toMatchObject({ emailEnabled: true, email: 'ada@example.com', whatsappEnabled: true, whatsappNumber: '+2348012345678' });
    expect(d.save).toHaveBeenCalled();
  });

  it('a typed email wins over the default', async () => {
    (NotificationSettings.getOrCreate as jest.Mock).mockResolvedValue(doc());
    account('ada@example.com', null);
    const s = await updateNotificationSettings(USER, { emailEnabled: true, email: 'alerts@ada.ng' });
    expect(s.email).toBe('alerts@ada.ng');
  });

  it('still refuses WhatsApp on when there is no usable number anywhere', async () => {
    (NotificationSettings.getOrCreate as jest.Mock).mockResolvedValue(doc());
    account('ada@example.com', '123');
    await expect(updateNotificationSettings(USER, { whatsappEnabled: true })).rejects.toThrow(/WhatsApp number is required/);
  });
});
