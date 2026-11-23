// src/services/pinArea.service.ts
// Saves a map-pin or "near me" search as the AREA the pin falls in, never as
// the point itself. The pin is resolved once (reverse geocode + NIPOST for
// Nigeria), snapped to the tier the person chose, and only that area and a
// label are kept. Callers must not store, log or fingerprint the coordinates.
import { locate } from '../postcode/service';
import type { MatchTier } from '../postcode/types';
import type { SavedSearchLocation } from '../models/savedSearch';

/** How wide the saved area is, from narrowest to widest. Same names as the search ladder. */
export const PIN_TIERS = ['area', 'district', 'subregion', 'region'] as const;
export type PinTier = Exclude<MatchTier, 'distance'>;
export const DEFAULT_PIN_TIER: PinTier = 'district';

/** The pin could not be turned into an area (sea, border, map data missing). Nothing is saved. */
export class PinResolveError extends Error {
  status = 422;
}

export interface PinArea {
  location: SavedSearchLocation;
  /** The tier actually used; can be wider than asked when a level is missing for that spot. */
  tier: PinTier;
}

const POSTCODE_LEVELS: Record<PinTier, number> = { area: 4, district: 3, subregion: 2, region: 1 };
const SEGMENT_ORDER = ['state', 'lga', 'district', 'area'] as const;

const clean = (s?: string | null) => (s && s.trim() ? s.trim() : undefined);
const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(', ') || undefined;

/** Widest-first fallback: asked "area" but no area name -> try the next wider tier. */
const widerTiers = (tier: PinTier): PinTier[] => PIN_TIERS.slice(PIN_TIERS.indexOf(tier));

/**
 * Resolve a pin to the saved-search location for `tier`.
 * Nigeria with a postcode: the postcode prefix at that tier ("LA-11-U34" for district).
 * Elsewhere, or when NIPOST is down or has no unit nearby: the place names at that tier
 * (place has no separate district level, so "district" and "area" both use the area name).
 */
export async function resolvePinArea(lat: number, lng: number, tier: PinTier = DEFAULT_PIN_TIER): Promise<PinArea> {
  let located;
  try {
    located = await locate(lat, lng);
  } catch {
    // Never put the coordinates in the message: it can reach logs.
    throw new PinResolveError('Could not work out the area for this pin');
  }
  const { country, place, postcode } = located;
  const region = clean(place?.region);
  const subregion = clean(place?.subregion);
  const area = clean(place?.area);

  const seg = postcode?.found ? postcode.segments : undefined;
  if (country === 'NG' && seg) {
    for (const t of widerTiers(tier)) {
      const levels = SEGMENT_ORDER.slice(0, POSTCODE_LEVELS[t]).map((k) => seg[k]);
      if (levels.every(Boolean)) {
        const prefix = levels.join('-');
        const label =
          t === 'region' ? join(region)
          : t === 'subregion' ? join(subregion, region)
          : join(area, subregion);
        return { tier: t, location: { kind: 'postcode', postcode: prefix, label: (label ?? prefix).slice(0, 120), tier: t } };
      }
    }
  }

  if (country && region) {
    for (const t of widerTiers(tier)) {
      if ((t === 'area' || t === 'district') && !(subregion && area)) continue;
      if (t === 'subregion' && !subregion) continue;
      const placeOut = {
        country,
        region,
        subregion: t === 'region' ? undefined : subregion,
        area: t === 'area' || t === 'district' ? area : undefined,
      };
      const label =
        t === 'region' ? join(region, place?.country_name)
        : t === 'subregion' ? join(subregion, region)
        : join(area, subregion);
      return { tier: t, location: { kind: 'place', place: placeOut, label: (label ?? region).slice(0, 120), tier: t } };
    }
  }

  throw new PinResolveError('Could not work out the area for this pin');
}
