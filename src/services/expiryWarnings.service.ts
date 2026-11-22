// src/services/expiryWarnings.service.ts
// Tells an agent that a listing is about to stop showing in search: once about
// three days before, and once the day before. A listing is looked at a few
// times (the windows are wider than the hourly schedule so a missed run does
// not skip a warning); one alert per listing, expiry date and warning.
import logger from '../config/loggingConfig';
import Property from '../models/property';
import { PropertyStatusEnum } from '../models/enums/PropertyStatusEnum';
import { existingDedupeKeys } from './alertStore';
import { toListingSummary } from './listingSummary';
import { notifyListingExpiring } from './notification.service';

const HOUR = 3_600_000;

/** Warnings: how many days are left, and the window of time-to-expiry that triggers it. */
export const EXPIRY_WARNINGS = [
  { daysLeft: 3, fromHours: 66, toHours: 72 },
  { daysLeft: 1, fromHours: 18, toHours: 24 },
] as const;

export const expiryKey = (propertyId: string, expiresOn: string, daysLeft: number) => `expiring:${propertyId}:${expiresOn}:${daysLeft}`;

export async function sendExpiryWarnings(now: Date = new Date(), limitPerWarning = 200) {
  let sent = 0;
  let checked = 0;

  for (const warning of EXPIRY_WARNINGS) {
    const from = new Date(now.getTime() + warning.fromHours * HOUR);
    const to = new Date(now.getTime() + warning.toHours * HOUR);

    const listings = await Property.find({
      status: PropertyStatusEnum.available,
      expired_by: { $gt: from, $lte: to },
    })
      .sort({ expired_by: 1 })
      .limit(limitPerWarning)
      .select('title price currency listed_for period banner images address place user username expired_by')
      .lean();
    checked += listings.length;

    // Skip listings already warned, in one query.
    const withKey = listings.map((l) => ({ l, key: expiryKey(String(l._id), l.expired_by.toISOString().slice(0, 10), warning.daysLeft) }));
    const done = await existingDedupeKeys(withKey.map((x) => x.key));

    for (const { l, key } of withKey) {
      if (done.has(key)) continue;
      try {
        const outcome = await notifyListingExpiring(String(l.user), l.username, {
          listing: toListingSummary(l as any),
          daysLeft: warning.daysLeft,
          expiresOn: l.expired_by.toISOString().slice(0, 10),
        });
        if (outcome.status === 'created') sent += 1;
      } catch (err) {
        logger.error(`[Alerts] Expiry warning failed for listing ${l._id}:`, err);
      }
    }
  }

  return { checked, sent };
}
