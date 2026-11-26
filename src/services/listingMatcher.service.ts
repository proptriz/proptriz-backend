// src/services/listingMatcher.service.ts
// New-listing alerts. When a listing is published we write one event row and
// return. Matching then runs the search backwards: given the listing, find the
// saved searches it satisfies, with one indexed query, and send each person
// one alert through the router (inbox always; push, email as their settings
// and devices allow). The scheduler resumes any event that was cut short.
import { Types } from 'mongoose';
import logger from '../config/loggingConfig';
import Property from '../models/property';
import User from '../models/user';
import { AlertEvent, MAX_EVENT_ATTEMPTS } from '../models/alertEvent';
import { ISavedSearch, SavedSearch } from '../models/savedSearch';
import { PropertyStatusEnum } from '../models/enums/PropertyStatusEnum';
import { listingLocationKeys } from './locationKeys';
import { toListingSummary } from './listingSummary';
import { notifyNewListing } from './notification.service';
import { Notification } from '../models/notification';
import { DUPLICATE_RULES } from '../config/duplicates';

/** Searches read and handled per round. */
export const MATCH_CHUNK = 200;
/** Alerts sent at the same time within a round. */
const SEND_CONCURRENCY = 10;
/** One run stops starting new rounds after this long; the scheduler continues it. */
const DEFAULT_BUDGET_MS = 20_000;

/** The listing fields matching needs. */
export interface MatchableListing {
  _id: Types.ObjectId | string;
  user: Types.ObjectId | string;
  title: string;
  address?: string | null;
  description?: string | null;
  features?: string[] | null;
  price: number;
  listed_for: string;
  category: string;
  country?: string | null;
  place?: { region?: string | null; subregion?: string | null; area?: string | null } | null;
  postcode?: { segments?: Record<string, string | null | undefined> | null } | null;
}

/**
 * The query for the saved searches that cover one listing: its area (or
 * "anywhere"), its rent/sale and type (or "any"), and its price. Keywords are
 * checked afterwards, in memory, on the few searches that survive.
 */
export function buildMatchQuery(listing: MatchableListing, locationKeys: string[], afterId?: Types.ObjectId | string) {
  const price = listing.price;
  return {
    active: true,
    user: { $ne: listing.user },
    locationKey: { $in: [null, ...locationKeys] },
    ...(afterId ? { _id: { $gt: afterId } } : {}),
    $and: [
      { $or: [{ listedFor: null }, { listedFor: listing.listed_for }] },
      { $or: [{ category: null }, { category: listing.category }] },
      { $or: [{ minPrice: null }, { minPrice: { $lte: price } }] },
      { $or: [{ maxPrice: null }, { maxPrice: { $gte: price } }] },
    ],
  };
}

/** Every keyword must appear somewhere in the listing's text. */
export function keywordsMatch(keywords: string[] | undefined, listing: MatchableListing): boolean {
  if (!keywords?.length) return true;
  const haystack = [listing.title, listing.address, listing.description, ...(listing.features ?? [])]
    .filter(Boolean)
    .join(' \n ')
    .toLowerCase();
  return keywords.every((word) => haystack.includes(word.toLowerCase()));
}

interface UserMatch {
  userId: string;
  searchId: string;
  searchName: string;
  instant: boolean;
  searchIds: string[];
}

/**
 * One alert per person per listing, even if several of their searches match.
 * It is instant if any matching search is instant; the first match names it.
 */
export function groupByUser(searches: Pick<ISavedSearch, '_id' | 'user' | 'name' | 'frequency'>[]): UserMatch[] {
  const byUser = new Map<string, UserMatch>();
  for (const s of searches) {
    const userId = String(s.user);
    const current = byUser.get(userId);
    const instant = s.frequency === 'instant';
    if (!current) {
      byUser.set(userId, { userId, searchId: String(s._id), searchName: s.name, instant, searchIds: [String(s._id)] });
    } else {
      current.searchIds.push(String(s._id));
      if (instant && !current.instant) {
        current.instant = true;
        current.searchId = String(s._id);
        current.searchName = s.name;
      }
    }
  }
  return [...byUser.values()];
}

/** Writes the event for a published listing. Safe to call twice: one event per listing. */
export async function recordListingPublished(propertyId: string): Promise<string | null> {
  try {
    const event = await AlertEvent.findOneAndUpdate(
      { type: 'listing.published', property: new Types.ObjectId(propertyId) },
      { $setOnInsert: { type: 'listing.published', property: new Types.ObjectId(propertyId), status: 'pending' } },
      { upsert: true, new: true },
    );
    return event ? String(event._id) : null;
  } catch (err) {
    // Never block publishing because of alerts.
    logger.error('[Alerts] Could not record listing event:', err);
    return null;
  }
}

async function suspendedAmong(userIds: string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set();
  const ids = await User.distinct('_id', { _id: { $in: userIds.map((u) => new Types.ObjectId(u)) }, status: 'suspended' });
  return new Set(ids.map(String));
}

async function inBatches<T>(items: T[], size: number, work: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(work));
  }
}

export interface EventResult {
  status: 'done' | 'pending' | 'failed' | 'skipped';
  matched: number;
  alerted: number;
}

/** Alerts everyone whose saved search matches this event's listing. Resumable. */
/** People (of these) who got a new-listing alert for a listing with this fingerprint in the last few days. */
export async function recentlyAlertedAbout(
  fingerprint: string | undefined,
  userIds: string[],
  listingId: unknown,
  now: Date,
): Promise<Set<string>> {
  if (!fingerprint || !userIds.length) return new Set();
  const since = new Date(now.getTime() - DUPLICATE_RULES.alertSkipDays * 86_400_000);
  const users = await Notification.find({
    user: { $in: userIds.map((id) => new Types.ObjectId(id)) },
    type: 'new_listing',
    fingerprint,
    createdAt: { $gte: since },
    property: { $ne: listingId },
  }).distinct('user');
  return new Set(users.map(String));
}

export async function processListingEvent(
  eventId: string,
  opts: { now?: Date; budgetMs?: number; chunk?: number } = {},
): Promise<EventResult> {
  const now = opts.now ?? new Date();
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const chunk = opts.chunk ?? MATCH_CHUNK;
  const startedAt = Date.now();

  // Claim the event: only a pending one, and count the attempt.
  const event = await AlertEvent.findOneAndUpdate({ _id: eventId, status: 'pending' }, { $inc: { attempts: 1 } }, { new: true });
  if (!event) return { status: 'skipped', matched: 0, alerted: 0 };

  const finish = async (status: 'done' | 'failed' | 'pending', extra: Record<string, unknown> = {}) => {
    await AlertEvent.updateOne(
      { _id: event._id },
      { $set: { status, ...(status !== 'pending' ? { processedAt: new Date() } : {}), ...extra } },
    );
    return { status, matched: event.matched, alerted: event.alerted } as EventResult;
  };

  try {
    const listing = await Property.findById(event.property)
      .select('+postcode.segments.state +postcode.segments.lga +postcode.segments.district +postcode.segments.area +fingerprint')
      .lean();

    if (!listing || listing.status !== PropertyStatusEnum.available || new Date(listing.expired_by) <= now) {
      return finish('done', { note: 'Listing is not live; nobody alerted' });
    }

    const matchable = listing as unknown as MatchableListing;
    const keys = listingLocationKeys(listing as any);
    const summary = toListingSummary(listing as any);
    let cursor: Types.ObjectId | undefined = event.cursor ?? undefined;
    let matched = event.matched;
    let alerted = event.alerted;
    let skippedDuplicate = event.skippedDuplicate ?? 0;
    const fingerprint: string | undefined = (listing as any).fingerprint || undefined;

    for (;;) {
      const searches = await SavedSearch.find(buildMatchQuery(matchable, keys, cursor))
        .sort({ _id: 1 })
        .limit(chunk)
        .lean();
      if (!searches.length) break;

      const hits = searches.filter((s) => keywordsMatch(s.keywords, matchable));
      const suspended = await suspendedAmong([...new Set(hits.map((s) => String(s.user)))]);
      const matchedPeople = groupByUser(hits.filter((s) => !suspended.has(String(s.user))));
      matched += matchedPeople.length;
      // Already alerted about a near-copy (same fingerprint) in the last 14 days: skip, once per chunk.
      const recent = await recentlyAlertedAbout(fingerprint, matchedPeople.map((p) => p.userId), listing._id, now);
      const people = matchedPeople.filter((p) => !recent.has(p.userId));
      skippedDuplicate += matchedPeople.length - people.length;

      await inBatches(people, SEND_CONCURRENCY, async (person) => {
        try {
          const outcome = await notifyNewListing(person.userId, {
            listing: summary,
            savedSearchId: person.searchId,
            searchName: person.searchName,
            instant: person.instant,
            fingerprint,
          });
          if (outcome.status === 'created') alerted += 1;
        } catch (err) {
          logger.error(`[Alerts] New-listing alert failed for a saved search of ${person.userId}:`, err);
        }
      });

      const hitIds = hits.filter((s) => !suspended.has(String(s.user))).map((s) => s._id);
      if (hitIds.length) {
        await SavedSearch.updateMany({ _id: { $in: hitIds } }, { $inc: { matchCount: 1 }, $set: { lastMatchedAt: now } });
      }

      cursor = searches[searches.length - 1]._id as Types.ObjectId;
      await AlertEvent.updateOne({ _id: event._id }, { $set: { cursor, matched, alerted, skippedDuplicate } });
      event.matched = matched;
      event.alerted = alerted;

      if (searches.length < chunk) break;
      if (Date.now() - startedAt > budgetMs) {
        // More searches remain: leave it pending so the next run continues from the cursor.
        if (event.attempts >= MAX_EVENT_ATTEMPTS) return finish('failed', { note: 'Gave up after too many attempts' });
        return finish('pending', { matched, alerted });
      }
    }

    return finish('done', { matched, alerted });
  } catch (err: any) {
    logger.error('[Alerts] Listing event failed:', err);
    const lastError = String(err?.message ?? err).slice(0, 500);
    return finish(event.attempts >= MAX_EVENT_ATTEMPTS ? 'failed' : 'pending', { lastError });
  }
}

/** Scheduler job: finish events that were cut short or never started. */
export async function processPendingEvents(now: Date = new Date(), limit = 20) {
  // Give the request that created the event a minute to do its own matching first.
  const olderThan = new Date(now.getTime() - 60_000);
  const events = await AlertEvent.find({ status: 'pending', createdAt: { $lte: olderThan } })
    .sort({ createdAt: 1 })
    .limit(limit)
    .select('_id')
    .lean();

  let done = 0;
  let alerted = 0;
  const startedAt = Date.now();
  for (const event of events) {
    if (Date.now() - startedAt > DEFAULT_BUDGET_MS * 2) break;
    const result = await processListingEvent(String(event._id), { now });
    if (result.status === 'done') done += 1;
    alerted += result.alerted;
  }
  return { events: events.length, done, alerted };
}
