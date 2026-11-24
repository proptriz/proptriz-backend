// src/models/listingFlag.ts
// Listings an admin should look at: possible duplicates (WP7), and later
// postcode, address mismatch and price outlier reviews (WP8). Flags never act
// on their own; an admin hides, keeps or dismisses.
import { Schema, model, Document, Types } from 'mongoose';

export const FLAG_KINDS = ['duplicate', 'postcode', 'mismatch', 'price_outlier'] as const;
export type FlagKind = typeof FLAG_KINDS[number];
export type FlagStatus = 'open' | 'dismissed' | 'actioned';

export interface IListingFlag extends Document {
  kind: FlagKind;
  property: Types.ObjectId;
  otherProperty?: Types.ObjectId;
  /** Both ids, sorted: one flag per pair and kind, so a kept pair is never flagged again. */
  pairKey?: string;
  signals: Record<string, unknown>;
  score: number;
  status: FlagStatus;
  resolvedBy?: Types.ObjectId;
  resolvedByName?: string;
  resolvedAt?: Date;
  /** Set when resolved: resolved flags are dropped after 180 days. Open ones stay. */
  expiresAt?: Date;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ListingFlagSchema = new Schema<IListingFlag>(
  {
    kind: { type: String, enum: FLAG_KINDS, required: true },
    property: { type: Schema.Types.ObjectId, ref: 'Property', required: true },
    otherProperty: { type: Schema.Types.ObjectId, ref: 'Property' },
    pairKey: String,
    signals: { type: Schema.Types.Mixed, default: {} },
    score: { type: Number, default: 0 },
    status: { type: String, enum: ['open', 'dismissed', 'actioned'], default: 'open', required: true },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    resolvedByName: String,
    resolvedAt: Date,
    expiresAt: Date,
    note: { type: String, maxlength: 500 },
  },
  { timestamps: true, collection: 'listing_flags' },
);

ListingFlagSchema.index({ status: 1, kind: 1, createdAt: -1 }, { name: 'queue_idx' });
ListingFlagSchema.index({ property: 1 }, { name: 'property_idx' });
ListingFlagSchema.index(
  { kind: 1, pairKey: 1 },
  { unique: true, name: 'pair_idx', partialFilterExpression: { pairKey: { $type: 'string' } } },
);
ListingFlagSchema.index({ expiresAt: 1 }, { name: 'resolved_ttl', expireAfterSeconds: 0 });

export const RESOLVED_FLAG_DAYS = 180;
export const ListingFlag = model<IListingFlag>('ListingFlag', ListingFlagSchema);
