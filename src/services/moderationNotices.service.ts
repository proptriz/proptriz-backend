// src/services/moderationNotices.service.ts
// Tells people about decisions made about their account or listings: a
// listing hidden, changed or removed by an admin, an account suspended or
// reinstated, and a listing that expired. Moderation notices are type
// "system", so they cannot be switched off. A failure here is logged and
// never undoes or blocks the admin action.
import logger from '../config/loggingConfig';
import { AlertOutcome, routeAlert } from './alertRouter.service';
import { alertCopy, appUrl, editListingUrl, ListingSummary, listingUrl } from './notificationCopy';

type ListingStatus = 'available' | 'sold' | 'rented' | 'unavailable' | 'expired';
const HIDDEN: ListingStatus[] = ['unavailable', 'expired'];

/** Appeal contact for suspensions, from SUPPORT_EMAIL. Left out of the message when unset. */
export const supportContact = (): string | undefined => {
  const v = process.env.SUPPORT_EMAIL?.trim();
  return v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : undefined;
};

/** One alert per action within an hour: a double click never sends two. */
const hourBucket = (now: Date) => now.toISOString().slice(0, 13);

async function safely(label: string, send: () => Promise<AlertOutcome>): Promise<AlertOutcome | null> {
  try {
    return await send();
  } catch (err) {
    logger.error(`[Moderation] ${label} notice failed:`, err);
    return null;
  }
}

/** An admin changed a listing's status. Nothing is sent when it did not change. */
export function notifyListingStatusChanged(
  ownerId: string,
  listing: { id: string; title: string },
  from: string,
  to: string,
  now: Date = new Date(),
  /** Shown to the owner when the listing is hidden (e.g. "Duplicate of another listing"). */
  reason?: string,
) {
  if (from === to) return Promise.resolve(null);
  const status = to as ListingStatus;
  const kind = HIDDEN.includes(status) ? 'hidden' : status === 'available' ? 'restored' : 'status';
  return safely('listing status', () =>
    routeAlert({
      userId: ownerId,
      type: 'system',
      propertyId: listing.id,
      dedupeKey: `moderation:status:${listing.id}:${from}>${to}:${hourBucket(now)}`,
      url: kind === 'hidden' ? editListingUrl(listing.id) : listingUrl(listing.id),
      content: (locale) => {
        const m = alertCopy(locale).moderation;
        if (kind === 'hidden') return { title: m.hiddenTitle, body: m.hiddenBody(listing.title, reason) };
        if (kind === 'restored') return { title: m.restoredTitle, body: m.restoredBody(listing.title) };
        return { title: m.statusTitle, body: m.statusBody(listing.title, m.statusName[status] ?? to) };
      },
    }, now),
  );
}

/** An admin deleted a listing. Emailed straight away: the listing is gone from the app. */
export function notifyListingDeleted(ownerId: string, listing: { id: string; title: string }, reason?: string, now: Date = new Date()) {
  return safely('listing deleted', () =>
    routeAlert({
      userId: ownerId,
      type: 'system',
      dedupeKey: `moderation:deleted:${listing.id}`,
      url: appUrl('/'),
      email: 'now',
      content: (locale) => {
        const m = alertCopy(locale).moderation;
        return { title: m.deletedTitle, body: m.deletedBody(listing.title, reason) };
      },
    }, now),
  );
}

/**
 * An account was suspended. The person can no longer sign in, so this is
 * emailed straight away; the key is per suspension (its start time).
 */
export function notifyAccountSuspended(userId: string, reason: string, suspendedAt: Date, now: Date = new Date()) {
  const contact = supportContact();
  return safely('account suspended', () =>
    routeAlert({
      userId,
      type: 'system',
      dedupeKey: `moderation:suspended:${userId}:${suspendedAt.toISOString()}`,
      url: appUrl('/'),
      email: 'now',
      content: (locale) => {
        const m = alertCopy(locale).moderation;
        return { title: m.suspendedTitle, body: m.suspendedBody(reason, contact) };
      },
    }, now),
  );
}

/** An account was reinstated; says how many hidden listings came back. */
export function notifyAccountReinstated(userId: string, suspendedAt: Date | null, restored: number, now: Date = new Date()) {
  return safely('account reinstated', () =>
    routeAlert({
      userId,
      type: 'system',
      dedupeKey: `moderation:reinstated:${userId}:${suspendedAt ? suspendedAt.toISOString() : hourBucket(now)}`,
      url: appUrl('/'),
      email: 'now',
      content: (locale) => {
        const m = alertCopy(locale).moderation;
        return { title: m.reinstatedTitle, body: m.reinstatedBody(restored) };
      },
    }, now),
  );
}

/** A listing passed its expiry date (the expire-stale job). Type "expiring", so the person's switch applies. */
export function notifyListingExpired(ownerId: string, listing: ListingSummary, expiresOn: string, now: Date = new Date()) {
  return safely('listing expired', () =>
    routeAlert({
      userId: ownerId,
      type: 'expiring',
      propertyId: listing.id,
      dedupeKey: `expired:${listing.id}:${expiresOn}`,
      url: editListingUrl(listing.id),
      imageUrl: listing.imageUrl,
      content: (locale) => {
        const c = alertCopy(locale).expired;
        return { title: c.pushTitle, body: c.pushBody(listing) };
      },
    }, now),
  );
}
