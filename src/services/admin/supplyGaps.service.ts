// src/services/admin/supplyGaps.service.ts
// Where people are looking but little is listed: active saved searches per
// area (their location key) against available listings that area covers.
// Counts only, and only areas where at least 3 different people search, so no
// one person's search can be picked out.
import Property from '../../models/property';
import { SavedSearch } from '../../models/savedSearch';
import { PropertyStatusEnum } from '../../models/enums/PropertyStatusEnum';
import { listingLocationKeys } from '../locationKeys';

export const MIN_SEARCHERS = 3;
const CACHE_MS = 10 * 60_000;
let cache: { at: number; value: unknown } | null = null;
/** Tests only. */
export const clearSupplyGapCache = () => { cache = null; };

export interface SupplyGap {
  locationKey: string;
  label: string;
  /** Different people with an active search for this area. */
  people: number;
  searches: number;
  /** Available, unexpired listings in the area. */
  supply: number;
  gap: number;
}

export async function getSupplyGaps(now: Date = new Date(), limit = 30): Promise<{ generatedAt: string; items: SupplyGap[] }> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value as { generatedAt: string; items: SupplyGap[] };

  const demand = await SavedSearch.aggregate<{ _id: string; searches: number; people: unknown[]; labels: (string | null)[] }>([
    { $match: { active: true, locationKey: { $exists: true, $nin: [null, ''] } } },
    { $group: { _id: '$locationKey', searches: { $sum: 1 }, people: { $addToSet: '$user' }, labels: { $push: '$location.label' } } },
  ]);
  const wanted = demand.filter((d) => d.people.length >= MIN_SEARCHERS);
  if (!wanted.length) {
    const value = { generatedAt: now.toISOString(), items: [] };
    cache = { at: Date.now(), value };
    return value;
  }

  // Count supply per key from the listings themselves, the same way a new listing is matched.
  const keys = new Set(wanted.map((d) => d._id));
  const supply = new Map<string, number>();
  const listings = await Property.find({ status: PropertyStatusEnum.available, expired_by: { $gt: now } })
    .select('country place +postcode.segments.state +postcode.segments.lga +postcode.segments.district +postcode.segments.area')
    .lean();
  for (const l of listings) {
    for (const k of listingLocationKeys(l as any)) if (keys.has(k)) supply.set(k, (supply.get(k) ?? 0) + 1);
  }

  const mostCommon = (labels: (string | null)[]) => {
    const counts = new Map<string, number>();
    for (const l of labels) if (l) counts.set(l, (counts.get(l) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  };

  const items = wanted.map((d) => {
    const s = supply.get(d._id) ?? 0;
    return {
      locationKey: d._id,
      label: mostCommon(d.labels) ?? d._id.replace(/^p[cl]:/, ''),
      people: d.people.length,
      searches: d.searches,
      supply: s,
      gap: d.people.length - s,
    };
  }).sort((a, b) => b.gap - a.gap || b.people - a.people).slice(0, limit);

  const value = { generatedAt: now.toISOString(), items };
  cache = { at: Date.now(), value };
  return value;
}
