// src/models/areaPriceStats.ts
// Typical prices of available listings per area, category, rent/sale, currency
// and rent period (yearly and monthly rents are never compared). Rebuilt daily
// by the price-stats job; used for price-outlier flags, not shown publicly yet.
import { Schema, model, Document } from 'mongoose';

export interface IAreaPriceStats extends Document {
  country: string;
  region: string;
  subregion: string;
  /** District / area: "pc:LA-11-U34" or "pl:<area>"; "" for the subregion-level row. */
  district: string;
  category: string;
  listed_for: string;
  currency: string;
  /** "" for sale. */
  period: string;
  n: number;
  p25: number;
  median: number;
  p75: number;
  updatedAt: Date;
}

const AreaPriceStatsSchema = new Schema<IAreaPriceStats>(
  {
    country: { type: String, required: true },
    region: { type: String, required: true },
    subregion: { type: String, required: true },
    district: { type: String, default: '' },
    category: { type: String, required: true },
    listed_for: { type: String, required: true },
    currency: { type: String, required: true },
    period: { type: String, default: '' },
    n: { type: Number, required: true },
    p25: Number,
    median: Number,
    p75: Number,
  },
  { timestamps: { createdAt: false, updatedAt: true }, collection: 'area_price_stats' },
);

AreaPriceStatsSchema.index(
  { country: 1, region: 1, subregion: 1, district: 1, category: 1, listed_for: 1, currency: 1, period: 1 },
  { unique: true, name: 'stats_key_idx' },
);

export const AreaPriceStats = model<IAreaPriceStats>('AreaPriceStats', AreaPriceStatsSchema);
