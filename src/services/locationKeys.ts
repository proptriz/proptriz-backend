// src/services/locationKeys.ts
// Turns a place into indexed keys so a new listing can find the saved searches
// that cover it with one `$in` lookup.
//
// A search stores ONE key, at the level the person chose ("Lekki" or "Lagos").
// A listing computes ALL the keys that cover it, from its neighbourhood up to
// its region. A search matches when its key is one of the listing's keys.
//
//   postcode keys:  pc:LA   pc:LA-11   pc:LA-11-U34   pc:LA-11-U34-ZR
//   place keys:     pl:KE|nairobi   pl:KE|nairobi|westlands   pl:KE|nairobi|westlands|parklands
import { createHash } from 'crypto';
import { parsePostcode, parsePrefix } from '../postcode/format';
import type { SavedSearchLocation } from '../models/savedSearch';

const SEGMENT_KEYS = ['state', 'lga', 'district', 'area'] as const;

const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
/** How place names are compared everywhere (saved-search keys, admin geography filters). */
export const normalizePlaceName = norm;

/** The listing's postcode as the four area levels; unit is never used for matching. */
interface ListingLike {
  country?: string | null;
  postcode?: { segments?: Partial<Record<typeof SEGMENT_KEYS[number] | 'unit', string | null | undefined>> | null } | null;
  place?: { region?: string | null; subregion?: string | null; area?: string | null } | null;
}

/** Key for one saved-search location; undefined means "anywhere". */
export function searchLocationKey(location?: SavedSearchLocation | null): string | undefined {
  if (!location) return undefined;

  if (location.kind === 'postcode' && location.postcode) {
    const parts = parsePostcode(location.postcode)?.segments ?? parsePrefix(location.postcode);
    if (!parts) return undefined;
    const levels: string[] = [];
    for (const key of SEGMENT_KEYS) {
      const value = parts[key];
      if (!value) break;
      levels.push(value);
    }
    return levels.length ? `pc:${levels.join('-')}` : undefined;
  }

  if (location.kind === 'place' && location.place?.country) {
    const { country, region, subregion, area } = location.place;
    const levels = [country.toUpperCase()];
    // Levels must be contiguous: a sub-region without a region is not a place.
    if (region?.trim()) {
      levels.push(norm(region));
      if (subregion?.trim()) {
        levels.push(norm(subregion));
        if (area?.trim()) levels.push(norm(area));
      }
    }
    return `pl:${levels.join('|')}`;
  }
  return undefined;
}

/** Every key that covers this listing, from most to least specific. */
export function listingLocationKeys(listing: ListingLike): string[] {
  const keys: string[] = [];

  const seg = listing.postcode?.segments;
  if (seg && listing.country?.toUpperCase() === 'NG') {
    const levels: string[] = [];
    for (const key of SEGMENT_KEYS) {
      const value = seg[key];
      if (!value) break;
      levels.push(value);
      keys.push(`pc:${levels.join('-')}`);
    }
  }

  const country = listing.country?.toUpperCase();
  const place = listing.place;
  if (country && place?.region?.trim()) {
    const levels = [country, norm(place.region)];
    keys.push(`pl:${levels.join('|')}`);
    if (place.subregion?.trim()) {
      levels.push(norm(place.subregion));
      keys.push(`pl:${levels.join('|')}`);
      if (place.area?.trim()) {
        levels.push(norm(place.area));
        keys.push(`pl:${levels.join('|')}`);
      }
    }
  }

  return keys.reverse();
}

/** The same criteria always give the same value, so a duplicate search is caught. */
export function searchFingerprint(input: {
  listedFor?: string;
  category?: string;
  minPrice?: number;
  maxPrice?: number;
  keywords: string[];
  locationKey?: string;
}): string {
  const canonical = JSON.stringify([
    input.listedFor ?? null,
    input.category ?? null,
    input.minPrice ?? null,
    input.maxPrice ?? null,
    [...input.keywords].sort(),
    input.locationKey ?? null,
  ]);
  return createHash('sha1').update(canonical).digest('hex');
}
