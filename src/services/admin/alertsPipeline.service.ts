// src/services/admin/alertsPipeline.service.ts
// GET /admin/stats/alerts-pipeline: how saved searches turn into alerts and
// opens, plus contact, expiry and admin-send numbers, for the last 7 or 30
// days. With a WP5 geography, the parts tied to a listing (new-listing
// events and alerts, contact and expiry alerts) cover that area only.
import { SavedSearch } from '../../models/savedSearch';
import { AlertEvent } from '../../models/alertEvent';
import { Notification } from '../../models/notification';
import { FeatureInterest } from '../../models/featureInterest';
import { AdminSend } from '../../models/adminSend';
import { GeoFilter, listingIdsIn } from './geo.service';

type Row = { _id: unknown; n: number };
const toMap = (rows: Row[]) => Object.fromEntries(rows.map((r) => [String(r._id ?? 'unknown'), r.n]));
const count = (field: string) => [{ $group: { _id: `$${field}`, n: { $sum: 1 } } }];

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export async function getAlertsPipeline(days: number, now: Date = new Date(), geo: GeoFilter | null = null) {
  const since = new Date(now.getTime() - days * 86_400_000);
  const ids = geo ? await listingIdsIn(geo) : null;
  const onListing = ids ? { property: { $in: ids } } : {};
  const recent = { createdAt: { $gte: since } };

  const [
    searchTotal, searchActive, byFrequency, perUserRows,
    eventStatus, eventTotals, doneEvents,
    funnel, funnelOpenedVia, push, email,
    contactAlerts, expiryAlerts, interest, sendRows,
  ] = await Promise.all([
    SavedSearch.countDocuments({}),
    SavedSearch.countDocuments({ active: true }),
    SavedSearch.aggregate<Row>([{ $match: { active: true } }, ...count('frequency')]),
    SavedSearch.aggregate<{ _id: number; n: number }>([
      { $group: { _id: '$user', k: { $sum: 1 } } },
      { $group: { _id: '$k', n: { $sum: 1 } } },
    ]),
    AlertEvent.aggregate<Row>([{ $match: { ...recent, ...onListing } }, ...count('status')]),
    AlertEvent.aggregate<{ _id: null; matched: number; alerted: number; skipped: number }>([
      { $match: { ...recent, ...onListing } },
      { $group: { _id: null, matched: { $sum: '$matched' }, alerted: { $sum: '$alerted' }, skipped: { $sum: { $ifNull: ['$skippedDuplicate', 0] } } } },
    ]),
    AlertEvent.find({ ...recent, ...onListing, status: 'done', processedAt: { $exists: true } }).select('createdAt processedAt').limit(5000).lean(),
    Notification.aggregate<{ _id: null; created: number; pushSent: number; emailSent: number; opened: number }>([
      { $match: { ...recent, ...onListing, type: 'new_listing' } },
      { $group: {
        _id: null,
        created: { $sum: 1 },
        pushSent: { $sum: { $cond: [{ $eq: ['$push.status', 'sent'] }, 1, 0] } },
        emailSent: { $sum: { $cond: [{ $eq: ['$email.status', 'sent'] }, 1, 0] } },
        opened: { $sum: { $cond: [{ $ifNull: ['$openedAt', false] }, 1, 0] } },
      } },
    ]),
    Notification.aggregate<Row>([{ $match: { ...recent, ...onListing, type: 'new_listing', openedAt: { $exists: true } } }, ...count('openedVia')]),
    Notification.aggregate<Row>([{ $match: recent }, ...count('push.status')]),
    Notification.aggregate<Row>([{ $match: recent }, ...count('email.status')]),
    Notification.countDocuments({ ...recent, ...onListing, type: 'enquiry' }),
    Notification.countDocuments({ ...recent, ...onListing, type: 'expiring' }),
    FeatureInterest.aggregate<Row>(count('feature')),
    AdminSend.aggregate<{ _id: string; sends: number; recipients: number }>([
      { $match: recent },
      { $group: { _id: '$class', sends: { $sum: 1 }, recipients: { $sum: '$total' } } },
    ]),
  ]);

  const perUser: Record<string, number> = { '1': 0, '2': 0, '3': 0, '4+': 0 };
  for (const r of perUserRows) perUser[r._id >= 4 ? '4+' : String(r._id)] += r.n;
  const f = funnel[0] ?? { created: 0, pushSent: 0, emailSent: 0, opened: 0 };
  const t = eventTotals[0] ?? { matched: 0, alerted: 0, skipped: 0 };
  const ms = (doneEvents as any[]).map((e) => new Date(e.processedAt).getTime() - new Date(e.createdAt).getTime()).filter((x) => x >= 0);

  return {
    days,
    geo,
    savedSearches: { total: searchTotal, active: searchActive, byFrequency: toMap(byFrequency), perUser },
    events: {
      ...{ pending: 0, done: 0, failed: 0 }, ...toMap(eventStatus),
      medianProcessingMs: median(ms), matched: t.matched, alerted: t.alerted, skippedDuplicate: t.skipped,
    },
    newListingFunnel: {
      alerts: f.created, pushSent: f.pushSent, emailSent: f.emailSent, opened: f.opened,
      openRate: f.created ? Number((f.opened / f.created).toFixed(3)) : 0,
      openedVia: toMap(funnelOpenedVia),
    },
    push: toMap(push),
    email: toMap(email),
    contactAlerts,
    expiryAlerts,
    featureInterest: toMap(interest),
    adminSends: Object.fromEntries(sendRows.map((r) => [r._id, { sends: r.sends, recipients: r.recipients }])),
  };
}
