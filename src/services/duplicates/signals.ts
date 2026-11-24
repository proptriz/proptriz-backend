// src/services/duplicates/signals.ts
// Pure helpers: listing fingerprint, distance, title similarity, photo hash
// distance, and the rule that decides whether two listings look like one.
import { createHash } from 'crypto';
import { DUPLICATE_RULES as R, TITLE_STOP_WORDS } from '../../config/duplicates';

export interface ComparableListing {
  _id: unknown;
  user?: unknown;
  title?: string;
  category?: string;
  listed_for?: string;
  currency?: string;
  period?: string | null;
  price?: number;
  createdAt?: Date | string;
  /** [lng, lat] */
  map_location?: { coordinates?: number[] } | null;
  postcode?: { code?: string | null } | null;
  image_hashes?: { url: string; phash?: string | null }[];
}

// ─── Geography ────────────────────────────────────────────────────────────────

const GEOHASH_BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

export function geohash(lat: number, lng: number, precision: number = R.geohashPrecision): string {
  let latMin = -90, latMax = 90, lngMin = -180, lngMax = 180;
  let hash = '';
  let bit = 0, ch = 0, even = true;
  while (hash.length < precision) {
    if (even) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) { ch = (ch << 1) | 1; lngMin = mid; } else { ch <<= 1; lngMax = mid; }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) { ch = (ch << 1) | 1; latMin = mid; } else { ch <<= 1; latMax = mid; }
    }
    even = !even;
    if (++bit === 5) { hash += GEOHASH_BASE32[ch]; bit = 0; ch = 0; }
  }
  return hash;
}

const coords = (l: ComparableListing): [number, number] | null => {
  const c = l.map_location?.coordinates;
  return Array.isArray(c) && c.length === 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? [c[0], c[1]] : null;
};

/** Metres between two listings' pins, or null when either has none. */
export function distanceMeters(a: ComparableListing, b: ComparableListing): number | null {
  const p = coords(a);
  const q = coords(b);
  if (!p || !q) return null;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(q[1] - p[1]);
  const dLng = rad(q[0] - p[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(p[1])) * Math.cos(rad(q[1])) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * 6_371_000 * Math.asin(Math.sqrt(h)));
}

/** Full Nigerian postcode down to the unit, e.g. "LA-11-U34-ZR-63", or null. */
export const fullPostcode = (l: ComparableListing): string | null => {
  const c = l.postcode?.code?.trim().toUpperCase();
  return c && c.split('-').length === 5 ? c : null;
};

// ─── Fingerprint ──────────────────────────────────────────────────────────────

/** Log-scale price bucket: each bucket is ~5% wide. */
export const priceBucket = (price: number) =>
  price > 0 ? Math.floor(Math.log(price) / Math.log(1 + R.fingerprintPriceStep)) : 0;

/**
 * Same unit, same deal: location bucket (full postcode to the unit, else a
 * ~40 m geohash cell) + category + rent/sale + currency (+ period for rent) +
 * price bucket. Used to skip alerting someone twice about a near-copy.
 */
export function listingFingerprint(l: ComparableListing): string | null {
  const pc = fullPostcode(l);
  const c = coords(l);
  if (!pc && !c) return null;
  const where = pc ? `pc:${pc}` : `gh:${geohash(c![1], c![0])}`;
  const parts = [
    where, l.category ?? '', l.listed_for ?? '', l.currency ?? '',
    l.listed_for === 'rent' ? (l.period ?? '') : '',
    String(priceBucket(Number(l.price) || 0)),
  ];
  return createHash('sha1').update(parts.join('|')).digest('hex');
}

// ─── Text and photos ──────────────────────────────────────────────────────────

const words = (s?: string) =>
  new Set(String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)
    .filter((w) => w.length > 1 && !TITLE_STOP_WORDS.has(w)));

export function titleJaccard(a?: string, b?: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

export function priceWithin(a?: number, b?: number, tolerance = 0.05): boolean {
  const p = Number(a);
  const q = Number(b);
  if (!(p > 0) || !(q > 0)) return false;
  return Math.abs(p - q) / Math.max(p, q) <= tolerance;
}

/** Differing bits between two 64-bit hex hashes; Infinity when either is missing or malformed. */
export function hamming(a?: string | null, b?: string | null): number {
  if (!a || !b || !/^[0-9a-f]{1,16}$/i.test(a) || !/^[0-9a-f]{1,16}$/i.test(b)) return Infinity;
  const x = a.padStart(16, '0');
  const y = b.padStart(16, '0');
  // Two 32-bit halves (no BigInt: the build targets ES2016).
  const popcount = (v: number) => {
    let n = 0;
    for (let w = v >>> 0; w; w >>>= 1) n += w & 1;
    return n;
  };
  return popcount(parseInt(x.slice(0, 8), 16) ^ parseInt(y.slice(0, 8), 16))
    + popcount(parseInt(x.slice(8), 16) ^ parseInt(y.slice(8), 16));
}

/** Best photo match between two listings: exact hash, a near hash (only when allowed), or none. */
export function photoMatch(a: ComparableListing, b: ComparableListing, allowNear: boolean): 'exact' | 'near' | null {
  const ha = (a.image_hashes ?? []).map((h) => h.phash).filter(Boolean) as string[];
  const hb = (b.image_hashes ?? []).map((h) => h.phash).filter(Boolean) as string[];
  let near = false;
  for (const x of ha) {
    for (const y of hb) {
      if (x.toLowerCase() === y.toLowerCase()) return 'exact';
      if (allowNear && hamming(x, y) <= R.phashMaxDistance) near = true;
    }
  }
  return near ? 'near' : null;
}

// ─── The rule ─────────────────────────────────────────────────────────────────

export interface PairSignals {
  sameOwner: boolean;
  distanceM: number | null;
  samePostcodeUnit: boolean;
  priceClose: boolean;
  titleSimilarity: number;
  sameCategory: boolean;
  photo: 'exact' | 'near' | null;
}

export interface PairVerdict {
  duplicate: boolean;
  reason: 'same_owner' | 'photo' | 'location' | null;
  score: number;
  signals: PairSignals;
}

const sameDeal = (a: ComparableListing, b: ComparableListing) =>
  a.listed_for === b.listed_for && a.currency === b.currency &&
  (a.listed_for !== 'rent' || (a.period ?? null) === (b.period ?? null));

/**
 * Do two listings look like the same property?
 * - Same owner: same category and deal, price within 5%, and the same full
 *   postcode or pins within 50 m.
 * - Different owners: a photo match (an exact hash counts anywhere: a strong
 *   scam signal; a near hash only between nearby listings), or pins within
 *   100 m plus two of {price within 10%, similar title, same category}.
 */
export function compareListings(a: ComparableListing, b: ComparableListing): PairVerdict {
  const sameOwner = !!a.user && String(a.user) === String(b.user);
  const distanceM = distanceMeters(a, b);
  const pa = fullPostcode(a);
  const samePostcodeUnit = !!pa && pa === fullPostcode(b);
  const sameCategory = !!a.category && a.category === b.category;
  const near = distanceM !== null && distanceM <= R.crossOwner.pinMeters;
  const titleSimilarity = Number(titleJaccard(a.title, b.title).toFixed(2));

  if (sameOwner) {
    const priceClose = priceWithin(a.price, b.price, R.sameOwner.priceTolerance);
    const located = samePostcodeUnit || (distanceM !== null && distanceM <= R.sameOwner.pinMeters);
    const photo = photoMatch(a, b, near);
    const duplicate = sameCategory && sameDeal(a, b) && priceClose && located;
    const signals = { sameOwner, distanceM, samePostcodeUnit, priceClose, titleSimilarity, sameCategory, photo };
    return { duplicate, reason: duplicate ? 'same_owner' : null, score: duplicate ? 1 : 0, signals };
  }

  const priceClose = priceWithin(a.price, b.price, R.crossOwner.priceTolerance);
  const photo = photoMatch(a, b, near);
  const signals = { sameOwner, distanceM, samePostcodeUnit, priceClose, titleSimilarity, sameCategory, photo };
  if (photo === 'exact' || (photo === 'near' && near)) {
    return { duplicate: true, reason: 'photo', score: photo === 'exact' ? 1 : 0.9, signals };
  }
  const located = near || samePostcodeUnit;
  const extras = [priceClose, titleSimilarity >= R.crossOwner.titleJaccard, sameCategory].filter(Boolean).length;
  const duplicate = sameDeal(a, b) && located && extras >= R.crossOwner.minExtraSignals;
  return { duplicate, reason: duplicate ? 'location' : null, score: duplicate ? Number((0.4 + 0.2 * extras).toFixed(2)) : 0, signals };
}

/** One key per pair, whatever the order. */
export const pairKey = (a: unknown, b: unknown) => [String(a), String(b)].sort().join(':');
