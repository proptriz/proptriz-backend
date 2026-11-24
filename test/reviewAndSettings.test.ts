// Fixes: owners cannot review their own listing; the profile form can create
// settings with empty fields; an email clash is a clear 409, not a 500.
jest.mock('../src/models/property', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../src/models/propertyReview', () => {
  const Review: any = jest.fn(function (this: any, doc: any) {
    Object.assign(this, doc);
    this.save = jest.fn(async () => ({ _id: 'r1', ...doc }));
  });
  return { __esModule: true, default: Review };
});
jest.mock('../src/models/propertyReplyReview', () => ({ __esModule: true, default: {} }));
jest.mock('../src/models/userSettings', () => ({
  __esModule: true, default: { findOne: jest.fn(), exists: jest.fn(), findOneAndUpdate: jest.fn() },
}));
jest.mock('../src/models/user', () => ({
  __esModule: true, default: { findById: jest.fn(), exists: jest.fn(), updateOne: jest.fn() },
}));
jest.mock('../src/services/misc/image.service', () => ({
  uploadToCloudinary: jest.fn(async () => 'https://res.cloudinary.com/demo/image/upload/v1/propTriz/review/x.jpg'),
  deleteFromCloudinary: jest.fn(), markImagesAttached: jest.fn(),
}));
jest.mock('../src/helpers/computeReview', () => ({ computeRatings: jest.fn() }));

import { Types } from 'mongoose';
import { validationResult } from 'express-validator';
import Property from '../src/models/property';
import UserSettings from '../src/models/userSettings';
import User from '../src/models/user';
import { uploadToCloudinary } from '../src/services/misc/image.service';
import { addReview } from '../src/services/propertyReview.service';
import { addOrUpdateUserSettings } from '../src/services/userSettings.service';
import { userSettingsValidations } from '../src/middlewares/validation';
import AppError from '../src/utils/errors';

const OWNER = new Types.ObjectId();
const OTHER = new Types.ObjectId();
const PROP = new Types.ObjectId();
const findProperty = (user: Types.ObjectId | null) =>
  (Property.findById as jest.Mock).mockReturnValue({ select: () => ({ exec: async () => (user === null ? null : { _id: PROP, user }) }) });
const file = { buffer: Buffer.from('x') } as Express.Multer.File;

beforeEach(() => jest.clearAllMocks());

describe('addReview', () => {
  it('refuses the listing owner (ids compared by value), before uploading anything', async () => {
    // A different ObjectId instance with the same value, as Mongoose returns.
    findProperty(new Types.ObjectId(String(OWNER)));
    const err = await addReview({ _id: OWNER } as any, { property: PROP, rating: 5 } as any, file).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ statusCode: 403, message: "You can't rate your own property" });
    expect(uploadToCloudinary).not.toHaveBeenCalled();
  });

  it('a missing listing is a 404', async () => {
    findProperty(null);
    await expect(addReview({ _id: OTHER } as any, { property: PROP, rating: 4 } as any)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('anyone else can review', async () => {
    findProperty(OWNER);
    const r = await addReview({ _id: OTHER } as any, { property: PROP, rating: 4, comment: 'Nice' } as any);
    expect(r).toMatchObject({ _id: 'r1', rating: 4, sender: OTHER });
  });
});

describe('profile settings validation', () => {
  const run = async (body: Record<string, unknown>) => {
    const req: any = { body };
    for (const v of userSettingsValidations.update.slice(0, -1) as any[]) await v.run(req);
    return { errors: [...new Set(validationResult(req).array().map((e: any) => e.path))], body: req.body };
  };

  it('accepts the form a new user sends: every field, empty ones as ""', async () => {
    expect((await run({ brand: 'Ada Homes', email: '', phone: '', whatsapp: '', user_type: 'agent' })).errors).toEqual([]);
  });

  it('still rejects a badly formed value', async () => {
    expect((await run({ phone: 'call me' })).errors).toEqual(['phone']);
    expect((await run({ email: 'not-an-email' })).errors).toEqual(['email']);
  });

  it('keeps the email as typed (lower case), without rewriting Gmail addresses', async () => {
    expect((await run({ email: 'John.Doe@Gmail.com' })).body.email).toBe('john.doe@gmail.com');
  });

  it('reads social handles sent as a JSON string (multipart), and refuses "[object Object]"', async () => {
    const ok = await run({ social_handles: JSON.stringify({ instagram: ' @ada ', x: '' }) });
    expect(ok.errors).toEqual([]);
    expect(ok.body.social_handles).toEqual({ instagram: '@ada' });
    expect((await run({ social_handles: '[object Object]' })).errors).toEqual(['social_handles']);
  });
});

describe('addOrUpdateUserSettings', () => {
  const USER = new Types.ObjectId();
  const setUser = (over: Record<string, unknown> = {}) =>
    (User.findById as jest.Mock).mockResolvedValue({ _id: USER, display_name: 'Ada', avatar: null, primary_email: 'ada@example.com', ...over });
  const noSettings = () => (UserSettings.findOne as jest.Mock).mockReturnValue({ lean: async () => null });
  const saved = () => (UserSettings.findOneAndUpdate as jest.Mock).mock.calls[0];

  beforeEach(() => {
    setUser();
    noSettings();
    (UserSettings.exists as jest.Mock).mockResolvedValue(null);
    (User.exists as jest.Mock).mockResolvedValue(null);
    (UserSettings.findOneAndUpdate as jest.Mock).mockImplementation(async (_f, u) => ({ ...u.$set }));
  });

  it('creates settings with empty phone and WhatsApp, defaulting the email to the account', async () => {
    await addOrUpdateUserSettings(String(USER), { brand: 'Ada Homes', phone: '', whatsapp: '' } as any);
    const [, update, opts] = saved();
    expect(update.$set).toMatchObject({ brand: 'Ada Homes', email: 'ada@example.com', phone: '', whatsapp: '' });
    expect(opts).toMatchObject({ upsert: true, runValidators: true });
  });

  it('does not fail when the defaulted email is already on someone else\'s profile', async () => {
    (UserSettings.exists as jest.Mock).mockResolvedValue({ _id: 'other' });
    await addOrUpdateUserSettings(String(USER), { brand: 'Ada' } as any);
    expect(saved()[1].$set.email).toBeNull();
  });

  it('a typed email used by another account is a 409 with a clear message', async () => {
    (UserSettings.findOneAndUpdate as jest.Mock).mockRejectedValue({ code: 11000 });
    const err = await addOrUpdateUserSettings(String(USER), { email: 'taken@example.com' } as any).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ statusCode: 409 });
  });

  it('rejects an unknown account type with a 400 before saving', async () => {
    await expect(addOrUpdateUserSettings(String(USER), { user_type: 'wizard' } as any)).rejects.toMatchObject({ statusCode: 400 });
    expect(UserSettings.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('never replaces the registered email with the profile email', async () => {
    await addOrUpdateUserSettings(String(USER), { email: 'contact@ada.ng' } as any);
    const userSet = (User.updateOne as jest.Mock).mock.calls[0][1].$set;
    expect(userSet.primary_email).toBeUndefined();
  });

  it('fills the registered email only when the account has none and nobody else uses it', async () => {
    setUser({ primary_email: undefined });
    await addOrUpdateUserSettings(String(USER), { email: 'contact@ada.ng' } as any);
    expect((User.updateOne as jest.Mock).mock.calls[0][1].$set.primary_email).toBe('contact@ada.ng');
  });
});
