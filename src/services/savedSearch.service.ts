// src/services/savedSearch.service.ts
// Create, list, change and delete a person's saved searches, and count what a
// search would match today (so the app can say "12 listings match right now").
import { Types } from 'mongoose';
import { ISavedSearch, SavedSearch, SavedSearchLocation, SEARCH_FREQUENCIES, SearchFrequency } from '../models/savedSearch';
import Property from '../models/property';
import { CategoryEnum } from '../models/enums/CategoryEnum';
import { ListForEnum } from '../models/enums/ListForEnum';
import { PropertyStatusEnum } from '../models/enums/PropertyStatusEnum';
import { ladderFilters, placeLadderFilters } from '../postcode';
import { searchFingerprint, searchLocationKey } from './locationKeys';
import { entitlements } from './entitlements';
import { DEFAULT_PIN_TIER, PIN_TIERS, PinTier, resolvePinArea } from './pinArea.service';

const MAX_KEYWORDS = 5;
const PREVIEW_CAP = 100;

export class SavedSearchValidationError extends Error {
  status = 400;
}
export class SavedSearchLimitError extends Error {
  status = 409;
  constructor(message: string, public limit: number) {
    super(message);
  }
}
export class SavedSearchNotFoundError extends Error {
  status = 404;
}

const fail = (message: string): never => {
  throw new SavedSearchValidationError(message);
};

/** What the API accepts. Names follow the listing filters (snake_case). */
export interface SavedSearchInput {
  name?: unknown;
  listed_for?: unknown;
  category?: unknown;
  min_price?: unknown;
  max_price?: unknown;
  keywords?: unknown;
  postcode?: unknown;
  place_country?: unknown;
  place_region?: unknown;
  place_subregion?: unknown;
  place_area?: unknown;
  location_label?: unknown;
  /** Map pin or "near me". Used once to find the area, then dropped: never stored. */
  pin_lat?: unknown;
  pin_lng?: unknown;
  /** How wide the saved area is: area | district (default) | subregion | region. */
  pin_tier?: unknown;
  frequency?: unknown;
  active?: unknown;
}

interface Criteria {
  listedFor?: ListForEnum;
  category?: CategoryEnum;
  minPrice?: number;
  maxPrice?: number;
  keywords: string[];
  location?: SavedSearchLocation;
}

const text = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s ? s : undefined;
};

function parsePrice(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fail(`${label} must be a positive number`);
  return n;
}

function parseKeywords(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const words = raw.map((w) => String(w).trim().toLowerCase()).filter(Boolean);
  for (const w of words) {
    if (w.length < 2 || w.length > 30) fail('Each keyword must be 2 to 30 characters');
  }
  const unique = [...new Set(words)];
  if (unique.length > MAX_KEYWORDS) fail(`Use at most ${MAX_KEYWORDS} keywords`);
  return unique;
}

const hasPin = (input: SavedSearchInput) =>
  [input.pin_lat, input.pin_lng, input.pin_tier].some((v) => v !== undefined && v !== null && v !== '');

function parsePin(input: SavedSearchInput): { lat: number; lng: number; tier: PinTier } {
  const lat = Number(input.pin_lat);
  const lng = Number(input.pin_lng);
  if (input.pin_lat === undefined || input.pin_lng === undefined || input.pin_lat === '' || input.pin_lng === ''
    || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return fail('A map pin needs a valid pin_lat and pin_lng');
  }
  const rawTier = text(input.pin_tier);
  if (rawTier && !PIN_TIERS.includes(rawTier as PinTier)) return fail('pin_tier must be area, district, subregion or region');
  return { lat, lng, tier: (rawTier as PinTier) ?? DEFAULT_PIN_TIER };
}

function parseLocation(input: SavedSearchInput): SavedSearchLocation | undefined {
  const postcode = text(input.postcode);
  const country = text(input.place_country);
  const label = text(input.location_label)?.slice(0, 120);

  if (postcode && country) return fail('Choose a postcode or a place, not both');
  if (hasPin(input) && (postcode || country)) return fail('Choose one location: a postcode, a place or a map pin');

  if (postcode) {
    if (!ladderFilters(postcode).length) return fail('Invalid postcode or prefix');
    return { kind: 'postcode', postcode: postcode.toUpperCase(), label };
  }
  if (country) {
    if (!/^[A-Za-z]{2}$/.test(country)) return fail('Country must be a 2-letter code');
    const place = {
      country: country.toUpperCase(),
      region: text(input.place_region),
      subregion: text(input.place_subregion),
      area: text(input.place_area),
    };
    if (!placeLadderFilters(place).length) return fail('Choose at least a region for this country');
    return { kind: 'place', place, label };
  }
  return undefined;
}

/**
 * Like parseCriteria, but also turns a map pin into the area it falls in.
 * The coordinates go no further than this function. Throws PinResolveError (422)
 * when the pin cannot be placed, so nothing is saved.
 */
export async function resolveCriteria(input: SavedSearchInput): Promise<Criteria> {
  const criteria = parseCriteria(input);
  if (!hasPin(input)) return criteria;
  const pin = parsePin(input);
  const { location } = await resolvePinArea(pin.lat, pin.lng, pin.tier);
  return { ...criteria, location };
}

/** Reads and validates the search criteria; throws SavedSearchValidationError when wrong. */
export function parseCriteria(input: SavedSearchInput): Criteria {
  const listedFor = text(input.listed_for);
  if (listedFor && listedFor !== 'all' && !Object.values(ListForEnum).includes(listedFor as ListForEnum)) {
    fail('listed_for must be rent or sale');
  }
  const category = text(input.category);
  if (category && !Object.values(CategoryEnum).includes(category as CategoryEnum)) fail('Unknown category');

  const minPrice = parsePrice(input.min_price, 'Minimum price');
  const maxPrice = parsePrice(input.max_price, 'Maximum price');
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    fail('Minimum price cannot be higher than the maximum');
  }

  return {
    listedFor: listedFor && listedFor !== 'all' ? (listedFor as ListForEnum) : undefined,
    category: category as CategoryEnum | undefined,
    minPrice,
    maxPrice,
    keywords: parseKeywords(input.keywords),
    location: parseLocation(input),
  };
}

function parseFrequency(value: unknown): SearchFrequency | undefined {
  if (value === undefined) return undefined;
  if (!SEARCH_FREQUENCIES.includes(value as SearchFrequency)) return fail('frequency must be instant or daily');
  return value as SearchFrequency;
}

function parseName(value: unknown): string | undefined {
  const name = text(value);
  if (name && name.length > 60) return fail('Name is too long (60 characters at most)');
  return name;
}

/** "Rent · house · Lekki": used when the person does not type a name. */
export function defaultSearchName(c: Criteria): string {
  const parts = [
    c.listedFor === 'rent' ? 'Rent' : c.listedFor === 'sale' ? 'Buy' : undefined,
    c.category,
    c.location?.label,
  ].filter(Boolean);
  return (parts.join(' · ') || 'Any listing').slice(0, 60);
}

const fingerprintOf = (c: Criteria) =>
  searchFingerprint({ ...c, locationKey: searchLocationKey(c.location) });

export function toSavedSearchDTO(doc: ISavedSearch | any) {
  return {
    id: String(doc._id),
    name: doc.name,
    listed_for: doc.listedFor ?? null,
    category: doc.category ?? null,
    min_price: doc.minPrice ?? null,
    max_price: doc.maxPrice ?? null,
    keywords: doc.keywords ?? [],
    location: doc.location?.kind
      ? {
          kind: doc.location.kind,
          postcode: doc.location.postcode ?? null,
          place: doc.location.place?.country ? { ...doc.location.place } : null,
          label: doc.location.label ?? null,
          tier: doc.location.tier ?? null,
        }
      : null,
    frequency: doc.frequency,
    active: doc.active,
    match_count: doc.matchCount ?? 0,
    last_matched_at: doc.lastMatchedAt ?? null,
    created_at: doc.createdAt,
  };
}

export async function listSavedSearches(userId: string) {
  const docs = await SavedSearch.find({ user: new Types.ObjectId(userId) }).sort({ createdAt: -1 }).lean();
  return docs.map(toSavedSearchDTO);
}

/**
 * Save a search. `limit` is the person's own allowance (see entitlements.ts).
 * People who saved more before the limit came in keep every search and can
 * still pause and edit them, but cannot add one until they are under it.
 */
export async function createSavedSearch(
  userId: string,
  input: SavedSearchInput,
  limit: number = entitlements().savedSearches,
) {
  // Cheap checks first, so a person at the limit never triggers a pin lookup.
  parseCriteria(input);
  if (hasPin(input)) parsePin(input);
  const user = new Types.ObjectId(userId);
  if ((await SavedSearch.countDocuments({ user })) >= limit) {
    throw new SavedSearchLimitError(`You can save up to ${limit} searches. Delete one to add another.`, limit);
  }

  const criteria = await resolveCriteria(input);
  const frequency = parseFrequency(input.frequency) ?? 'instant';
  const name = parseName(input.name) ?? defaultSearchName(criteria);

  try {
    const doc = await SavedSearch.create({
      user,
      name,
      listedFor: criteria.listedFor,
      category: criteria.category,
      minPrice: criteria.minPrice,
      maxPrice: criteria.maxPrice,
      keywords: criteria.keywords,
      location: criteria.location,
      locationKey: searchLocationKey(criteria.location),
      frequency,
      active: true,
      fingerprint: fingerprintOf(criteria),
    });
    return toSavedSearchDTO(doc);
  } catch (err: any) {
    if (err?.code === 11000) throw new SavedSearchValidationError('You already saved this search');
    throw err;
  }
}

/**
 * Change a search. Only name, frequency and active can be sent alone; any
 * criteria field sent replaces the whole criteria set (the app sends them all).
 */
export async function updateSavedSearch(userId: string, searchId: string, input: SavedSearchInput) {
  if (!Types.ObjectId.isValid(searchId)) throw new SavedSearchNotFoundError('Saved search not found');
  const existing = await SavedSearch.findOne({ _id: searchId, user: new Types.ObjectId(userId) });
  if (!existing) throw new SavedSearchNotFoundError('Saved search not found');

  const name = parseName(input.name);
  const frequency = parseFrequency(input.frequency);
  if (name) existing.name = name;
  if (frequency) existing.frequency = frequency;
  if (input.active !== undefined) {
    if (typeof input.active !== 'boolean') fail('active must be true or false');
    existing.active = input.active as boolean;
  }

  const criteriaKeys: (keyof SavedSearchInput)[] = [
    'listed_for', 'category', 'min_price', 'max_price', 'keywords',
    'postcode', 'place_country', 'place_region', 'place_subregion', 'place_area', 'location_label',
    'pin_lat', 'pin_lng', 'pin_tier',
  ];
  if (criteriaKeys.some((k) => input[k] !== undefined)) {
    const criteria = await resolveCriteria(input);
    existing.listedFor = criteria.listedFor;
    existing.category = criteria.category;
    existing.minPrice = criteria.minPrice;
    existing.maxPrice = criteria.maxPrice;
    existing.keywords = criteria.keywords;
    existing.set('location', criteria.location);
    existing.locationKey = searchLocationKey(criteria.location);
    existing.fingerprint = fingerprintOf(criteria);
  }

  try {
    await existing.save();
  } catch (err: any) {
    if (err?.code === 11000) throw new SavedSearchValidationError('You already saved this search');
    throw err;
  }
  return toSavedSearchDTO(existing);
}

export async function deleteSavedSearch(userId: string, searchId: string): Promise<void> {
  if (!Types.ObjectId.isValid(searchId)) throw new SavedSearchNotFoundError('Saved search not found');
  const result = await SavedSearch.deleteOne({ _id: searchId, user: new Types.ObjectId(userId) });
  if (!result.deletedCount) throw new SavedSearchNotFoundError('Saved search not found');
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Mongo filter for the listings a search covers right now (live, not expired). */
export function listingFilterFor(c: Criteria, now: Date = new Date()): Record<string, unknown> {
  const and: Record<string, unknown>[] = [
    { status: PropertyStatusEnum.available, expired_by: { $gt: now } },
  ];
  if (c.listedFor) and.push({ listed_for: c.listedFor });
  if (c.category) and.push({ category: c.category });
  if (c.minPrice !== undefined || c.maxPrice !== undefined) {
    and.push({
      price: {
        ...(c.minPrice !== undefined ? { $gte: c.minPrice } : {}),
        ...(c.maxPrice !== undefined ? { $lte: c.maxPrice } : {}),
      },
    });
  }
  if (c.location?.kind === 'postcode' && c.location.postcode) {
    const tier = ladderFilters(c.location.postcode)[0];
    if (tier) and.push(tier.filter);
  } else if (c.location?.kind === 'place' && c.location.place) {
    const tier = placeLadderFilters(c.location.place)[0];
    if (tier) and.push(tier.filter);
  }
  for (const word of c.keywords) {
    const re = new RegExp(escapeRegex(word), 'i');
    and.push({ $or: [{ title: re }, { address: re }, { description: re }, { features: re }] });
  }
  return { $and: and };
}

/**
 * How many live listings a search matches right now, counted up to a cap.
 * For a pin, also says which area it would be saved as ("Saved as: Lekki, Eti-Osa").
 */
export async function previewMatchCount(input: SavedSearchInput): Promise<{
  count: number;
  capped: boolean;
  location?: { label: string | null; tier: string | null };
}> {
  const criteria = await resolveCriteria(input);
  const count = await Property.countDocuments(listingFilterFor(criteria), { limit: PREVIEW_CAP });
  const out: { count: number; capped: boolean; location?: { label: string | null; tier: string | null } } = {
    count, capped: count >= PREVIEW_CAP,
  };
  if (hasPin(input) && criteria.location) {
    out.location = { label: criteria.location.label ?? null, tier: criteria.location.tier ?? null };
  }
  return out;
}
