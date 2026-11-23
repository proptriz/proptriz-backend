// src/models/featureInterest.ts
// "Tell us you want this": one row per person and feature, so we can see how
// many people would use a paid feature before building it.
import { Schema, model, Document, Types } from 'mongoose';

export const INTEREST_FEATURES = ['more_saved_searches'] as const;
export type InterestFeature = typeof INTEREST_FEATURES[number];

export interface IFeatureInterest extends Document {
  user: Types.ObjectId;
  feature: InterestFeature;
  createdAt: Date;
}

const FeatureInterestSchema = new Schema<IFeatureInterest>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    feature: { type: String, enum: INTEREST_FEATURES, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'feature_interest' },
);

FeatureInterestSchema.index({ user: 1, feature: 1 }, { unique: true, name: 'user_feature_idx' });
// Counting interest per feature.
FeatureInterestSchema.index({ feature: 1, createdAt: -1 }, { name: 'feature_idx' });

export const FeatureInterest = model<IFeatureInterest>('FeatureInterest', FeatureInterestSchema);
