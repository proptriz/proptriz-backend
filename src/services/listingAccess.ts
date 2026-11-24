// src/services/listingAccess.ts
// Only the owner may change a listing through the owner routes (edit, photos).
// Admins use the audited /admin routes instead.
import { Types } from 'mongoose';
import Property from '../models/property';
import AppError from '../utils/errors';

export interface OwnedListing {
  _id: Types.ObjectId;
  status?: string | null;
  expired_by?: Date | null;
}

/** Loads the listing and checks the caller owns it: 404 when missing (or a bad id), 403 when someone else's. */
export async function assertListingOwner(propertyId: unknown, user: { _id: unknown } | undefined): Promise<OwnedListing> {
  if (typeof propertyId !== 'string' || !Types.ObjectId.isValid(propertyId)) throw new AppError('Property not found', 404);
  const listing = await Property.findById(propertyId).select('user status expired_by').lean<OwnedListing & { user?: unknown }>();
  if (!listing) throw new AppError('Property not found', 404);
  if (!user || !listing.user || String(listing.user) !== String(user._id)) {
    throw new AppError('You can only change your own listings', 403);
  }
  return listing;
}

/**
 * Fields an owner may never set through the edit route: who owns it, ratings,
 * images (own routes), and what the server works out (postcode, place, country,
 * moderation flags, timestamps).
 */
export const SERVER_OWNED_FIELDS = [
  '_id', 'id', 'user', 'username', 'slug', 'images', 'banner',
  'average_rating', 'review_count', 'postcode', 'place', 'country',
  'hidden_by_suspension', 'createdAt', 'updatedAt', '__v',
] as const;

export function stripServerFields<T extends Record<string, unknown>>(body: T): Partial<T> {
  const out: Record<string, unknown> = { ...body };
  for (const k of SERVER_OWNED_FIELDS) delete out[k];
  // No operators smuggled in as keys ($set, $unset, ...).
  for (const k of Object.keys(out)) if (k.startsWith('$')) delete out[k];
  return out as Partial<T>;
}
