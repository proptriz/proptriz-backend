// src/services/featureInterest.service.ts
import { Types } from 'mongoose';
import { FeatureInterest, INTEREST_FEATURES, InterestFeature } from '../models/featureInterest';

export class FeatureInterestValidationError extends Error {
  status = 400;
}

/**
 * Records that a person wants a feature. Saying it twice is fine: the first
 * row (and its timestamp) is kept and `created` is false.
 */
export async function registerInterest(userId: string, feature: unknown): Promise<{ feature: InterestFeature; created: boolean }> {
  if (!INTEREST_FEATURES.includes(feature as InterestFeature)) {
    throw new FeatureInterestValidationError('Unknown feature');
  }
  const user = new Types.ObjectId(userId);
  try {
    const result = await FeatureInterest.updateOne(
      { user, feature },
      { $setOnInsert: { user, feature } },
      { upsert: true },
    );
    return { feature: feature as InterestFeature, created: (result.upsertedCount ?? 0) > 0 };
  } catch (err: any) {
    // Two clicks at the same moment: the unique index lets one in.
    if (err?.code === 11000) return { feature: feature as InterestFeature, created: false };
    throw err;
  }
}
