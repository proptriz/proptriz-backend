// src/services/review/priceStats.service.ts
// The daily price-stats job: typical prices per area, price-outlier flags,
// and (same pass over the listings) address-mismatch flags for Nigeria.
// Percentiles are computed here, not with $percentile/$median, so it works on
// any MongoDB version.
import Property from '../../models/property';
import { AreaPriceStats } from '../../models/areaPriceStats';
import { ListingFlag } from '../../models/listingFlag';
import { PropertyStatusEnum } from '../../models/enums/PropertyStatusEnum';
import { OUTLIER_RULES as O } from '../../config/reviewRules';
import { normalizePlaceName } from '../locationKeys';
import { addressMismatch } from './mismatch';
import logger from '../../config/loggingConfig';

export interface PricedListing {
  _id: unknown;
  price: number;
  currency?: string;
  category?: string;
  listed_for?: string;
  period?: string | null;
  country?: string;
  address?: string;
  place?: { region?: string | null; subregion?: string | null; area?: string | null } | null;
  postcode?: { segments?: { state?: string; lga?: string; district?: string } | null } | null;
}

export interface Stat { n: number; p25: number; median: number; p75: number }

/** Linear-interpolated percentile of sorted numbers (0..1). */
export function percentile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function summarize(prices: number[]): Stat {
  const s = [...prices].sort((a, b) => a - b);
  return { n: s.length, p25: percentile(s, 0.25), median: percentile(s, 0.5), p75: percentile(s, 0.75) };
}

/** The deal a price belongs to. Rent is split by period: a yearly rent is never compared with a monthly one. */
const dealKey = (l: PricedListing) =>
  [l.category ?? '', l.listed_for ?? '', l.currency ?? '', l.listed_for === 'rent' ? (l.period ?? '').toLowerCase() : ''].join('|');

/** District / area: the Nigerian postcode district when present, else the place area. */
export function districtOf(l: PricedListing): string {
  const s = l.postcode?.segments;
  if (l.country === 'NG' && s?.state && s.lga && s.district) return `pc:${s.state}-${s.lga}-${s.district}`;
  const area = l.place?.area ? normalizePlaceName(l.place.area) : '';
  return area ? `pl:${area}` : '';
}

const areaKey = (l: PricedListing) => {
  const region = l.place?.region ? normalizePlaceName(l.place.region) : '';
  const sub = l.place?.subregion ? normalizePlaceName(l.place.subregion) : '';
  return region && sub && l.country ? `${l.country}|${region}|${sub}` : null;
};

export interface ComparableStat extends Stat { level: 'district' | 'subregion' }

/**
 * Typical prices for every listing's district and subregion (groups of at least
 * minComparables), and for each listing the stat to compare it with: its
 * district if trusted, else its subregion, else none.
 */
export function buildStats(listings: PricedListing[]) {
  const groups = new Map<string, number[]>();
  const add = (k: string, price: number) => { if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(price); };
  for (const l of listings) {
    const a = areaKey(l);
    if (!a || !(l.price > 0)) continue;
    const d = districtOf(l);
    add(`${a}#|${dealKey(l)}`, l.price);
    if (d) add(`${a}#${d}|${dealKey(l)}`, l.price);
  }
  const stats = new Map<string, Stat>();
  for (const [k, prices] of groups) if (prices.length >= O.minComparables) stats.set(k, summarize(prices));

  const comparableFor = (l: PricedListing): ComparableStat | null => {
    const a = areaKey(l);
    if (!a) return null;
    const d = districtOf(l);
    const byDistrict = d ? stats.get(`${a}#${d}|${dealKey(l)}`) : undefined;
    if (byDistrict) return { ...byDistrict, level: 'district' };
    const bySub = stats.get(`${a}#|${dealKey(l)}`);
    return bySub ? { ...bySub, level: 'subregion' } : null;
  };
  return { stats, comparableFor };
}

/** Outlier: more than 5x the median, or under a fifth of it. */
export function outlierRatio(price: number, stat: Stat | null): number | null {
  if (!stat || !(stat.median > 0) || !(price > 0)) return null;
  const ratio = price / stat.median;
  return ratio > O.highMultiple || ratio < O.lowFraction ? Number(ratio.toFixed(2)) : null;
}

const AUTO_CLOSED = 'auto: back in range';

/** Open (or reopen, if the job itself closed it) a single-listing flag; never reopen one an admin dismissed. */
async function openFlag(kind: 'price_outlier' | 'mismatch', id: unknown, signals: Record<string, unknown>, score: number) {
  const pairKey = `${kind}:${String(id)}`;
  try {
    const res = await ListingFlag.updateOne(
      { kind, pairKey },
      { $setOnInsert: { kind, pairKey, property: id, signals, score, status: 'open' } },
      { upsert: true },
    );
    if ((res as any).upsertedCount) return 1;
    // Closed by this job earlier and out of range again: open it again.
    const re = await ListingFlag.updateOne(
      { kind, pairKey, status: 'dismissed', note: AUTO_CLOSED },
      { $set: { status: 'open', signals, score }, $unset: { note: 1, resolvedAt: 1, resolvedByName: 1, expiresAt: 1 } },
    );
    return (re as any).modifiedCount ? 1 : 0;
  } catch (err: any) {
    if (err?.code === 11000) return 0;
    throw err;
  }
}

async function closeFlag(kind: 'price_outlier' | 'mismatch', id: unknown, now: Date) {
  const res = await ListingFlag.updateOne(
    { kind, pairKey: `${kind}:${String(id)}`, status: 'open' },
    { $set: { status: 'dismissed', note: AUTO_CLOSED, resolvedByName: 'system', resolvedAt: now, expiresAt: new Date(now.getTime() + 180 * 86_400_000) } },
  );
  return (res as any).modifiedCount ? 1 : 0;
}

/** The price-stats job (daily). */
export async function runPriceStats(now: Date = new Date()) {
  const listings = await Property.find({ status: PropertyStatusEnum.available, expired_by: { $gt: now } })
    .select('price currency category listed_for period country address place +postcode.segments.state +postcode.segments.lga +postcode.segments.district')
    .lean<PricedListing[]>();
  const { stats, comparableFor } = buildStats(listings);

  // 1. Typical prices, one row per group; rows not seen today are dropped.
  const started = new Date();
  for (const [k, s] of stats) {
    const [area, rest] = k.split('#');
    const [district, category, listed_for, currency, period] = rest.split('|');
    const [country, region, subregion] = area.split('|');
    await AreaPriceStats.updateOne(
      { country, region, subregion, district, category, listed_for, currency, period },
      { $set: { n: s.n, p25: s.p25, median: s.median, p75: s.p75 } },
      { upsert: true },
    );
  }
  await AreaPriceStats.deleteMany({ updatedAt: { $lt: started } });

  // 2. Flags: price outliers (any country) and address mismatches (Nigeria), opened and closed idempotently.
  let outliers = 0, outliersClosed = 0, mismatches = 0, mismatchesClosed = 0, ngChecked = 0;
  // Only listings with an open flag can need closing: one read instead of a write per listing.
  const open = new Set((await ListingFlag.find({ kind: { $in: ['price_outlier', 'mismatch'] }, status: 'open' }).select('pairKey').lean()).map((f: any) => f.pairKey));
  for (const l of listings) {
    try {
      const stat = comparableFor(l);
      const ratio = outlierRatio(l.price, stat);
      if (ratio !== null && stat) {
        outliers += await openFlag('price_outlier', l._id, {
          price: l.price, currency: l.currency, median: Math.round(stat.median), p25: Math.round(stat.p25), p75: Math.round(stat.p75),
          ratio, n: stat.n, level: stat.level,
        }, Math.min(1, Math.abs(Math.log(ratio)) / 5));
      } else {
        if (open.has(`price_outlier:${String(l._id)}`)) outliersClosed += await closeFlag('price_outlier', l._id, now);
      }
      if (l.country === 'NG') {
        ngChecked++;
        const m = addressMismatch(l.address, l.place?.region);
        if (m.mismatch) mismatches += await openFlag('mismatch', l._id, { named: m.named, pinState: m.pinState }, 0.5);
        else if (open.has(`mismatch:${String(l._id)}`)) mismatchesClosed += await closeFlag('mismatch', l._id, now);
      }
    } catch (err) {
      logger.error(`[Review] Flagging failed for listing ${l._id}:`, err);
    }
  }
  return {
    listings: listings.length, groups: stats.size,
    outliersOpened: outliers, outliersClosed, mismatchesOpened: mismatches, mismatchesClosed, ngChecked,
  };
}

/** Typical price for a place and deal, for later use (not public in this package). */
export async function typicalPrice(q: {
  country: string; region: string; subregion: string; district?: string;
  category: string; listed_for: string; currency: string; period?: string | null;
}) {
  const base = {
    country: q.country, region: normalizePlaceName(q.region), subregion: normalizePlaceName(q.subregion),
    category: q.category, listed_for: q.listed_for, currency: q.currency,
    period: q.listed_for === 'rent' ? (q.period ?? '').toLowerCase() : '',
  };
  if (q.district) {
    const d = await AreaPriceStats.findOne({ ...base, district: q.district }).lean();
    if (d) return { ...d, level: 'district' as const };
  }
  const s = await AreaPriceStats.findOne({ ...base, district: '' }).lean();
  return s ? { ...s, level: 'subregion' as const } : null;
}
