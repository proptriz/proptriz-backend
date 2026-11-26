// src/services/duplicates/duplicates.service.ts
// Duplicate listings: a soft warning when an owner reposts the same unit, a
// daily cap on new listings, and a background scan that flags possible
// duplicates across owners (photos, location, price, title) for an admin to
// review. Nothing is ever hidden or deleted automatically.
import { Types } from 'mongoose';
import logger from '../../config/loggingConfig';
import Property from '../../models/property';
import { ListingFlag, RESOLVED_FLAG_DAYS } from '../../models/listingFlag';
import { DUPLICATE_RULES as R } from '../../config/duplicates';
import { entitlements } from '../entitlements';
import AppError from '../../utils/errors';
import { ComparableListing, compareListings, listingFingerprint, pairKey } from './signals';

const DAY_MS = 86_400_000;
const COMPARE_FIELDS = 'title banner status expired_by price currency listed_for period category map_location user createdAt';

export class ListingLimitError extends AppError {
  code = 'listing_limit';
  constructor(limit: number) {
    super(`You can publish up to ${limit} listings in 24 hours. Try again later.`, 429);
  }
}

export interface DuplicateCandidate {
  id: string;
  title: string;
  banner: string;
  status: string;
  expired_by: Date | null;
  signals: { distanceM: number | null; samePostcodeUnit: boolean; priceClose: boolean };
}

export class DuplicateSuspectedError extends AppError {
  code = 'duplicate_suspected';
  constructor(public candidates: DuplicateCandidate[]) {
    super('You already have a similar listing', 409);
  }
}

/** 429 when the person already published their daily allowance. Admins are exempt. */
export async function assertListingQuota(user: { _id: unknown; role?: string | null; plan?: string | null }, now: Date = new Date()) {
  if (user.role === 'admin') return;
  const limit = entitlements(user).listingsPerDay;
  const recent = await Property.countDocuments({ user: user._id, createdAt: { $gte: new Date(now.getTime() - DAY_MS) } });
  if (recent >= limit) throw new ListingLimitError(limit);
}

/** The fields of a draft (create form) that matter for the comparison. */
export function draftToComparable(userId: unknown, d: Record<string, unknown>): ComparableListing {
  const lat = Number(d.latitude);
  const lng = Number(d.longitude);
  return {
    _id: 'draft',
    user: userId,
    title: typeof d.title === 'string' ? d.title : undefined,
    category: typeof d.category === 'string' ? d.category : undefined,
    listed_for: typeof d.listed_for === 'string' ? d.listed_for : undefined,
    currency: typeof d.currency === 'string' ? d.currency : undefined,
    period: d.listed_for === 'rent' && typeof d.period === 'string' ? d.period.toLowerCase() : null,
    price: Number(d.price),
    map_location: Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0) ? { coordinates: [lng, lat] } : null,
    postcode: typeof d.postcode_input === 'string' ? { code: d.postcode_input } : null,
  };
}

/**
 * The caller's own listings that look like this draft: same category and deal,
 * price within 5%, and the same full postcode or pins within 50 m. Never
 * returns postcodes or coordinates.
 */
export async function ownDuplicateCandidates(userId: unknown, draftFields: Record<string, unknown>): Promise<DuplicateCandidate[]> {
  const draft = draftToComparable(userId, draftFields);
  if (!draft.category || !draft.listed_for || !(Number(draft.price) > 0)) return [];
  const p = Number(draft.price);
  const tol = R.sameOwner.priceTolerance;
  const rows = await Property.find({
    user: userId, category: draft.category, listed_for: draft.listed_for, currency: draft.currency,
    price: { $gte: p * (1 - tol), $lte: p / (1 - tol) },
  }).select(`${COMPARE_FIELDS} +postcode.code`).limit(50).lean<ComparableListing[]>();

  const out: DuplicateCandidate[] = [];
  for (const row of rows) {
    const v = compareListings(draft, row);
    if (!v.duplicate) continue;
    const r = row as any;
    out.push({
      id: String(r._id), title: r.title, banner: r.banner ?? '', status: r.status, expired_by: r.expired_by ?? null,
      signals: { distanceM: v.signals.distanceM, samePostcodeUnit: v.signals.samePostcodeUnit, priceClose: v.signals.priceClose },
    });
  }
  return out;
}

const resolvedNow = (now: Date) => ({ resolvedAt: now, expiresAt: new Date(now.getTime() + RESOLVED_FLAG_DAYS * DAY_MS) });

/** The owner said "this is a different unit": remember each pair so it is never flagged. */
export async function recordOwnerConfirmed(newId: unknown, candidateIds: string[], ownerId: unknown, now: Date = new Date()) {
  for (const other of candidateIds) {
    try {
      await ListingFlag.updateOne(
        { kind: 'duplicate', pairKey: pairKey(newId, other) },
        {
          $setOnInsert: {
            kind: 'duplicate', property: newId, otherProperty: other, signals: { confirmedByOwner: true },
            score: 0, status: 'dismissed', note: 'confirmed_by_owner', resolvedBy: ownerId, ...resolvedNow(now),
          },
        },
        { upsert: true },
      );
    } catch (err: any) {
      if (err?.code !== 11000) logger.error('[Duplicates] Could not record an owner-confirmed pair:', err);
    }
  }
}

/** Recompute a listing's fingerprint (after create, or a price or location change) and queue it for the scan. */
export async function refreshFingerprint(propertyId: unknown): Promise<string | null> {
  const l = await Property.findById(propertyId).select(`${COMPARE_FIELDS} +postcode.code`).lean<ComparableListing>();
  if (!l) return null;
  const fingerprint = listingFingerprint(l);
  await Property.updateOne({ _id: propertyId }, { $set: { fingerprint }, $unset: { dupe_checked_at: 1 } });
  return fingerprint;
}

/**
 * Compare one listing with its neighbours (pins within 100 m, same deal) and
 * with any listing anywhere sharing an exact photo hash, and open a flag per
 * pair that looks like one property. A pair already flagged, kept or
 * confirmed by its owner is never flagged again (one row per pair).
 */
export async function scanListing(propertyId: unknown, now: Date = new Date()): Promise<number> {
  const me = await Property.findById(propertyId)
    .select(`${COMPARE_FIELDS} +postcode.code +image_hashes`).lean<ComparableListing & { _id: Types.ObjectId }>();
  if (!me) return 0;

  const hashes = (me.image_hashes ?? []).map((h) => h.phash).filter(Boolean) as string[];
  const select = `${COMPARE_FIELDS} +postcode.code +image_hashes`;
  const c = me.map_location?.coordinates;
  const [near, samePhoto] = await Promise.all([
    Array.isArray(c) && c.length === 2 && (c[0] !== 0 || c[1] !== 0)
      ? Property.find({
          _id: { $ne: me._id },
          listed_for: me.listed_for,
          currency: me.currency,
          map_location: { $nearSphere: { $geometry: { type: 'Point', coordinates: c }, $maxDistance: R.crossOwner.pinMeters } },
        }).select(select).limit(R.geoCandidates).lean<ComparableListing[]>()
      : Promise.resolve([] as ComparableListing[]),
    hashes.length
      ? Property.find({ _id: { $ne: me._id }, 'image_hashes.phash': { $in: hashes } }).select(select).limit(20).lean<ComparableListing[]>()
      : Promise.resolve([] as ComparableListing[]),
  ]);

  const seen = new Set<string>();
  let flagged = 0;
  for (const other of [...near, ...samePhoto]) {
    const id = String(other._id);
    if (seen.has(id)) continue;
    seen.add(id);
    const v = compareListings(me, other);
    if (!v.duplicate) continue;
    const [newer, older] = new Date(me.createdAt ?? 0) >= new Date(other.createdAt ?? 0) ? [me, other] : [other, me];
    try {
      const res = await ListingFlag.updateOne(
        { kind: 'duplicate', pairKey: pairKey(me._id, other._id) },
        {
          $setOnInsert: {
            kind: 'duplicate', property: newer._id, otherProperty: older._id,
            signals: { ...v.signals, reason: v.reason }, score: v.score, status: 'open',
          },
        },
        { upsert: true },
      );
      if ((res as any).upsertedCount) flagged++;
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
    }
  }
  await Property.updateOne({ _id: me._id }, { $set: { dupe_checked_at: now } });
  return flagged;
}

/** The duplicate-scan job: listings never scanned (new ones, changed ones, new photos), bounded per run. */
export async function runDuplicateScan(now: Date = new Date(), budgetMs = 6_000) {
  const deadline = Date.now() + budgetMs;
  const queue = await Property.find({ dupe_checked_at: { $exists: false } })
    .sort({ createdAt: -1 }).limit(R.scanBatch).select('_id').lean();
  let scanned = 0;
  let flagged = 0;
  for (const row of queue) {
    if (Date.now() >= deadline) break;
    try {
      flagged += await scanListing(row._id, now);
      scanned++;
    } catch (err) {
      logger.error(`[Duplicates] Scan failed for listing ${row._id}:`, err);
      // Mark it, so one bad listing cannot block the queue; it is rescanned when it changes.
      await Property.updateOne({ _id: row._id }, { $set: { dupe_checked_at: now } }).catch(() => undefined);
    }
  }
  return { queued: queue.length, scanned, flagged };
}
