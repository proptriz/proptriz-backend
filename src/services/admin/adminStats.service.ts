// src/services/admin/adminStats.service.ts
// Read-only numbers for the admin dashboard. Every function here only counts
// or aggregates; nothing is changed.
import { Model, PipelineStage } from "mongoose";
import User from "../../models/user";
import Property from "../../models/property";
import PropertyReview from "../../models/propertyReview";
import PropertyContact from "../../models/propertyContact";
import Landmark from "../../models/landmark";
import AuthIdentity from "../../models/authIdentity";
import UserSettings from "../../models/userSettings";
import { Notification } from "../../models/notification";
import { DeviceToken, LIVE_DEVICE_DAYS } from "../../models/deviceToken";
import { NotificationSettings } from "../../models/notificationSettings";
import { PostcodeUsage } from "../../postcode/models";
import { PropertyStatusEnum } from "../../models/enums/PropertyStatusEnum";
import { getJobStatus, getLastTickAt, TICK_STALE_MS } from "../jobs.service";
import { GeoFilter, geoMatch, listingIdsIn, listingOwnersIn } from "./geo.service";

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number, now: Date) => new Date(now.getTime() - days * DAY_MS);

type CountRow = { _id: string | null; count: number };

/** `[{_id, count}]` -> `{ key: count }`, with missing keys as "unknown". */
function toMap(rows: CountRow[]): Record<string, number> {
  return Object.fromEntries(rows.map((r) => [r._id ?? "unknown", r.count]));
}

function groupCount(model: Model<any>, field: string, match: Record<string, unknown> = {}) {
  return model.aggregate<CountRow>([
    { $match: match },
    { $group: { _id: `$${field}`, count: { $sum: 1 } } },
    { $sort: { count: -1 } },
  ]);
}

// ─── Overview ─────────────────────────────────────────────────────────────────

/**
 * Headline numbers. With a geography, listings are those in the area,
 * contacts and reviews are those on its listings, and users are the people
 * with a listing there. Landmarks and alert engagement stay global.
 */
export async function getOverview(now: Date = new Date(), geo: GeoFilter | null = null) {
  const d7 = daysAgo(7, now);
  const d30 = daysAgo(30, now);
  const in7 = new Date(now.getTime() + 7 * DAY_MS);
  const liveSince = daysAgo(LIVE_DEVICE_DAYS, now);

  const p = geoMatch(geo);
  const [ids, owners] = geo ? await Promise.all([listingIdsIn(geo), listingOwnersIn(geo)]) : [null, null];
  const u: Record<string, unknown> = owners ? { _id: { $in: owners } } : {};
  const onListing: Record<string, unknown> = ids ? { property: { $in: ids } } : {};

  const [
    usersTotal, usersNew7, usersNew30, usersActive7, usersActive30, admins, suspended, onboarded,
    propsTotal, propsNew7, propsNew30, propsByStatus, expiringSoon, staleAvailable,
    reviewsTotal, reviewsNew30, ratingAgg,
    contactsTotal, contactsNew30, contactsByChannel,
    landmarksTotal, devicesLive, pushOptIn, emailOptIn, alerts30,
  ] = await Promise.all([
    User.countDocuments(u),
    User.countDocuments({ ...u, createdAt: { $gte: d7 } }),
    User.countDocuments({ ...u, createdAt: { $gte: d30 } }),
    User.countDocuments({ ...u, last_login_at: { $gte: d7 } }),
    User.countDocuments({ ...u, last_login_at: { $gte: d30 } }),
    User.countDocuments({ ...u, role: "admin" }),
    User.countDocuments({ ...u, status: "suspended" }),
    User.countDocuments({ ...u, onboarding_completed: true }),

    Property.countDocuments(p),
    Property.countDocuments({ ...p, createdAt: { $gte: d7 } }),
    Property.countDocuments({ ...p, createdAt: { $gte: d30 } }),
    groupCount(Property, "status", p),
    Property.countDocuments({ ...p, status: PropertyStatusEnum.available, expired_by: { $gte: now, $lte: in7 } }),
    // Past their expiry date but still shown as available: candidates for "expire stale".
    Property.countDocuments({ ...p, status: PropertyStatusEnum.available, expired_by: { $lt: now } }),

    PropertyReview.countDocuments(onListing),
    PropertyReview.countDocuments({ ...onListing, createdAt: { $gte: d30 } }),
    PropertyReview.aggregate<{ avg: number }>([{ $match: onListing }, { $group: { _id: null, avg: { $avg: "$rating" } } }]),

    PropertyContact.countDocuments(onListing),
    PropertyContact.countDocuments({ ...onListing, createdAt: { $gte: d30 } }),
    groupCount(PropertyContact, "channel", onListing),

    Landmark.countDocuments(),
    DeviceToken.countDocuments({ lastSeenAt: { $gte: liveSince } }),
    NotificationSettings.countDocuments({ pushEnabled: true }),
    NotificationSettings.countDocuments({ emailEnabled: true }),
    Notification.countDocuments({ createdAt: { $gte: d30 } }),
  ]);

  const byStatus = toMap(propsByStatus);

  return {
    generatedAt: now.toISOString(),
    geo,
    users: {
      total: usersTotal,
      new7d: usersNew7,
      new30d: usersNew30,
      active7d: usersActive7,
      active30d: usersActive30,
      admins,
      suspended,
      onboardingCompleted: onboarded,
    },
    properties: {
      total: propsTotal,
      new7d: propsNew7,
      new30d: propsNew30,
      byStatus,
      available: byStatus[PropertyStatusEnum.available] ?? 0,
      expiringIn7d: expiringSoon,
      staleAvailable,
    },
    reviews: {
      total: reviewsTotal,
      new30d: reviewsNew30,
      averageRating: ratingAgg[0]?.avg != null ? Number(ratingAgg[0].avg.toFixed(2)) : null,
    },
    contacts: {
      total: contactsTotal,
      new30d: contactsNew30,
      byChannel: toMap(contactsByChannel),
    },
    landmarks: { total: landmarksTotal },
    engagement: {
      liveDevices: devicesLive,
      pushOptIn,
      emailOptIn,
      alerts30d: alerts30,
    },
  };
}

// ─── Time series ──────────────────────────────────────────────────────────────

const SERIES: Record<string, { model: Model<any>; field: string; match?: Record<string, unknown> }> = {
  users:      { model: User, field: "createdAt" },
  logins:     { model: User, field: "last_login_at" },
  properties: { model: Property, field: "createdAt" },
  reviews:    { model: PropertyReview, field: "createdAt" },
  contacts:   { model: PropertyContact, field: "createdAt" },
  alerts:     { model: Notification, field: "createdAt" },
};
export const SERIES_METRICS = Object.keys(SERIES);

/** Metrics a geography applies to: listings in the area, and contacts on them. */
export const GEO_METRICS = ["properties", "contacts"];

/** Daily counts (UTC days) for the last `days` days, with zero-filled gaps. */
export async function getTimeseries(metric: string, days: number, now: Date = new Date(), geo: GeoFilter | null = null) {
  const def = SERIES[metric];
  if (!def) throw new Error(`Unknown metric: ${metric}`);

  const geoApplied = !!geo && GEO_METRICS.includes(metric);
  let geoFilter: Record<string, unknown> = {};
  if (geoApplied && metric === "properties") geoFilter = geoMatch(geo);
  if (geoApplied && metric === "contacts") geoFilter = { property: { $in: await listingIdsIn(geo!) } };

  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (days - 1) * DAY_MS);
  const pipeline: PipelineStage[] = [
    { $match: { ...(def.match ?? {}), ...geoFilter, [def.field]: { $gte: start } } },
    { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: `$${def.field}` } }, count: { $sum: 1 } } },
  ];
  const rows = await def.model.aggregate<CountRow>(pipeline);
  const byDay = toMap(rows);

  const points = Array.from({ length: days }, (_, i) => {
    const day = new Date(start.getTime() + i * DAY_MS).toISOString().slice(0, 10);
    return { date: day, count: byDay[day] ?? 0 };
  });
  return { metric, days, geoApplied, total: points.reduce((s, p) => s + p.count, 0), points };
}

// ─── Breakdowns ───────────────────────────────────────────────────────────────

/** Listing breakdowns (within a geography when given); the user breakdowns stay global. */
export async function getBreakdowns(geo: GeoFilter | null = null) {
  const p = geoMatch(geo);
  const [
    category, listedFor, currency, country, region, status,
    providers, userTypes, platforms,
  ] = await Promise.all([
    groupCount(Property, "category", p),
    groupCount(Property, "listed_for", p),
    groupCount(Property, "currency", p),
    groupCount(Property, "country", p),
    Property.aggregate<CountRow>([
      { $match: { ...p, "place.region": { $exists: true, $ne: null } } },
      { $group: { _id: "$place.region", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]),
    groupCount(Property, "status", p),
    groupCount(AuthIdentity, "provider"),
    groupCount(UserSettings, "user_type"),
    groupCount(DeviceToken, "platform"),
  ]);

  return {
    geo,
    properties: {
      category: toMap(category),
      listedFor: toMap(listedFor),
      currency: toMap(currency),
      country: toMap(country),
      topRegions: region.map((r) => ({ region: r._id, count: r.count })),
      status: toMap(status),
    },
    users: {
      authProvider: toMap(providers),
      userType: toMap(userTypes),
      devicePlatform: toMap(platforms),
    },
  };
}

// ─── Leaderboards ─────────────────────────────────────────────────────────────

export async function getLeaderboards(limit = 10) {
  const [topListers, mostContacted, topRated] = await Promise.all([
    Property.aggregate([
      { $group: { _id: "$user", listings: { $sum: 1 }, username: { $first: "$username" },
        available: { $sum: { $cond: [{ $eq: ["$status", PropertyStatusEnum.available] }, 1, 0] } } } },
      { $sort: { listings: -1 } },
      { $limit: limit },
      { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "u",
        pipeline: [{ $project: { display_name: 1, primary_email: 1, status: 1 } }] } },
      { $project: { _id: 0, userId: "$_id", username: 1, listings: 1, available: 1, user: { $first: "$u" } } },
    ]),
    PropertyContact.aggregate([
      { $group: { _id: "$property", contacts: { $sum: 1 } } },
      { $sort: { contacts: -1 } },
      { $limit: limit },
      { $lookup: { from: "properties", localField: "_id", foreignField: "_id", as: "p",
        pipeline: [{ $project: { title: 1, slug: 1, username: 1, status: 1, price: 1, currency: 1 } }] } },
      { $project: { _id: 0, propertyId: "$_id", contacts: 1, property: { $first: "$p" } } },
    ]),
    Property.find({ review_count: { $gte: 1 } })
      .sort({ average_rating: -1, review_count: -1 })
      .limit(limit)
      .select("title slug username average_rating review_count status")
      .lean(),
  ]);
  return { topListers, mostContacted, topRated };
}

// ─── Alerts delivery ──────────────────────────────────────────────────────────

export async function getNotificationStats(days: number, now: Date = new Date()) {
  const since = daysAgo(days, now);
  const match = { createdAt: { $gte: since } };

  const [total, byType, push, email, openedVia, opened] = await Promise.all([
    Notification.countDocuments(match),
    groupCount(Notification, "type", match),
    groupCount(Notification, "push.status", match),
    groupCount(Notification, "email.status", match),
    groupCount(Notification, "openedVia", { ...match, openedAt: { $exists: true } }),
    Notification.countDocuments({ ...match, openedAt: { $exists: true } }),
  ]);

  return {
    days,
    total,
    opened,
    openRate: total ? Number((opened / total).toFixed(3)) : 0,
    byType: toMap(byType),
    push: toMap(push),
    email: toMap(email),
    openedVia: toMap(openedVia),
  };
}

// ─── System health ────────────────────────────────────────────────────────────

export async function getSystemHealth(now: Date = new Date()) {
  const since = daysAgo(14, now).toISOString().slice(0, 10);
  const [jobs, lastTickAt, postcodeUsage, ngTotal, ngWithCode, ngVerified] = await Promise.all([
    getJobStatus(now),
    getLastTickAt(),
    PostcodeUsage.find({ day: { $gte: since } }).sort({ day: 1 }).lean(),
    Property.countDocuments({ country: "NG" }),
    Property.countDocuments({ country: "NG", "postcode.public_code": { $exists: true, $ne: null } }),
    Property.countDocuments({ country: "NG", "postcode.verified": true }),
  ]);

  return {
    jobs: { healthy: jobs.every((j) => !j.overdue && j.lastStatus !== "failed"), items: jobs },
    // The scheduler's heartbeat. Stale (no tick for 15 minutes) means Cloudflare and the lazy sweep both stopped.
    lastTickAt,
    tickStale: !lastTickAt || now.getTime() - lastTickAt.getTime() > TICK_STALE_MS,
    postcode: {
      nigeriaListings: ngTotal,
      withPostcode: ngWithCode,
      verified: ngVerified,
      usage14d: postcodeUsage,
    },
  };
}
