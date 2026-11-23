// src/models/savedSearch.ts
// A saved search is the filter sheet saved with a name: where, what kind of
// property, rent or sale, price range and keywords. New listings are matched
// against these backwards (one indexed lookup per listing), so the location is
// stored as a single key that a listing can compute for itself.
import { Schema, model, Document, Types } from 'mongoose';
import { CategoryEnum } from './enums/CategoryEnum';
import { ListForEnum } from './enums/ListForEnum';

export const SEARCH_FREQUENCIES = ['instant', 'daily'] as const;
export type SearchFrequency = typeof SEARCH_FREQUENCIES[number];

export interface SavedSearchLocation {
  kind: 'postcode' | 'place';
  /** Nigerian postcode or prefix as typed/normalised, e.g. "LA-11-U34". */
  postcode?: string;
  place?: { country: string; region?: string; subregion?: string; area?: string };
  /** What to show in the app, e.g. "Lekki, Lagos". Display only. */
  label?: string;
  /** Set when the search was saved from a map pin: the width the pin was snapped to. The pin itself is never stored. */
  tier?: 'area' | 'district' | 'subregion' | 'region';
}

export interface ISavedSearch extends Document {
  user: Types.ObjectId;
  name: string;
  listedFor?: ListForEnum;
  category?: CategoryEnum;
  minPrice?: number;
  maxPrice?: number;
  /** Every word must appear in the listing's title, address, description or features. */
  keywords: string[];
  location?: SavedSearchLocation;
  /** Indexed form of `location`; unset means "anywhere". Built by locationKeys.ts. */
  locationKey?: string;
  frequency: SearchFrequency;
  active: boolean;
  /** Hash of the criteria, so the same search cannot be saved twice. */
  fingerprint: string;
  matchCount: number;
  lastMatchedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const SavedSearchSchema = new Schema<ISavedSearch>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    listedFor: { type: String, enum: Object.values(ListForEnum) },
    category: { type: String, enum: Object.values(CategoryEnum) },
    minPrice: { type: Number, min: 0 },
    maxPrice: { type: Number, min: 0 },
    keywords: { type: [String], default: [] },
    location: {
      kind: { type: String, enum: ['postcode', 'place'] },
      postcode: String,
      place: {
        country: String,
        region: String,
        subregion: String,
        area: String,
      },
      label: { type: String, maxlength: 120 },
      tier: { type: String, enum: ['area', 'district', 'subregion', 'region'] },
    },
    locationKey: { type: String },
    frequency: { type: String, enum: SEARCH_FREQUENCIES, default: 'instant', required: true },
    active: { type: Boolean, default: true, required: true },
    fingerprint: { type: String, required: true },
    matchCount: { type: Number, default: 0 },
    lastMatchedAt: Date,
  },
  { timestamps: true, collection: 'saved_searches' },
);

// The reverse lookup: live searches for one area, narrowed by rent/sale and type.
SavedSearchSchema.index({ active: 1, locationKey: 1, listedFor: 1, category: 1 }, { name: 'match_idx' });
// "My alerts" list, and the per-person cap.
SavedSearchSchema.index({ user: 1, createdAt: -1 }, { name: 'user_list_idx' });
// The same search cannot be saved twice by one person.
SavedSearchSchema.index({ user: 1, fingerprint: 1 }, { unique: true, name: 'user_fingerprint_idx' });

export const SavedSearch = model<ISavedSearch>('SavedSearch', SavedSearchSchema);
