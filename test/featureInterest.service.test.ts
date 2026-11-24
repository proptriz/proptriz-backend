jest.mock('../src/models/featureInterest', () => {
  const actual = jest.requireActual('../src/models/featureInterest');
  return { ...actual, FeatureInterest: { updateOne: jest.fn() } };
});

import { Types } from 'mongoose';
import { FeatureInterest } from '../src/models/featureInterest';
import { FeatureInterestValidationError, registerInterest } from '../src/services/featureInterest.service';

const USER = new Types.ObjectId().toString();
const updateOne = FeatureInterest.updateOne as unknown as jest.Mock;

describe('registerInterest', () => {
  it('creates one row per person and feature, keyed on both', async () => {
    updateOne.mockResolvedValueOnce({ upsertedCount: 1 });
    await expect(registerInterest(USER, 'more_saved_searches')).resolves.toEqual({ feature: 'more_saved_searches', created: true });
    const [filter, update, options] = updateOne.mock.calls[0];
    expect(filter).toEqual({ user: new Types.ObjectId(USER), feature: 'more_saved_searches' });
    expect(update).toEqual({ $setOnInsert: { user: new Types.ObjectId(USER), feature: 'more_saved_searches' } });
    expect(options).toEqual({ upsert: true });
  });

  it('is idempotent: a second call keeps the first row and reports created: false', async () => {
    updateOne.mockResolvedValueOnce({ upsertedCount: 0, matchedCount: 1 });
    await expect(registerInterest(USER, 'more_saved_searches')).resolves.toEqual({ feature: 'more_saved_searches', created: false });
  });

  it('treats a duplicate-key race as already registered', async () => {
    updateOne.mockRejectedValueOnce({ code: 11000 });
    await expect(registerInterest(USER, 'more_saved_searches')).resolves.toMatchObject({ created: false });
  });

  it('rejects an unknown feature without touching the database', async () => {
    await expect(registerInterest(USER, 'free_money')).rejects.toBeInstanceOf(FeatureInterestValidationError);
    await expect(registerInterest(USER, undefined)).rejects.toBeInstanceOf(FeatureInterestValidationError);
    expect(updateOne).not.toHaveBeenCalled();
  });
});
