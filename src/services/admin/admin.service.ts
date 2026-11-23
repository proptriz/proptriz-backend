// src/services/admin/admin.service.ts
// Admin-only reads (lists, details) and actions (role, suspend, moderate).
// Every action writes a row to the audit log (AdminAction).
import { Types } from "mongoose";
import User from "../../models/user";
import Property from "../../models/property";
import PropertyReview from "../../models/propertyReview";
import PropertyReviewReply from "../../models/propertyReplyReview";
import PropertyContact from "../../models/propertyContact";
import Landmark from "../../models/landmark";
import AuthIdentity from "../../models/authIdentity";
import UserSettings from "../../models/userSettings";
import { Notification } from "../../models/notification";
import { DeviceToken, LIVE_DEVICE_DAYS, pruneStaleTokens } from "../../models/deviceToken";
import { NotificationSettings } from "../../models/notificationSettings";
import { AdminAction, AdminActionType, AdminTargetType } from "../../models/adminAction";
import { PropertyStatusEnum } from "../../models/enums/PropertyStatusEnum";
import { computeRatings } from "../../helpers/computeReview";
import { deleteFromCloudinary } from "../misc/image.service";
import { routeAlert } from "../alertRouter.service";
import { appUrl } from "../notificationCopy";
import { sendToTokens } from "../pushNotification.service";
import { IUser } from "../../types";
import logger from "../../config/loggingConfig";

export class AdminError extends Error {
  constructor(message: string, public statusCode = 400) {
    super(message);
  }
}

export interface Page { page: number; limit: number }

export function parsePage(query: Record<string, unknown>, maxLimit = 100): Page {
  const page = Math.max(1, parseInt(String(query.page ?? "1"), 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(String(query.limit ?? "20"), 10) || 20));
  return { page, limit };
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const searchRegex = (q: unknown) =>
  typeof q === "string" && q.trim() ? new RegExp(escapeRegex(q.trim().slice(0, 100)), "i") : null;

const toObjectId = (id: string, what = "id") => {
  if (!Types.ObjectId.isValid(id)) throw new AdminError(`Invalid ${what}`);
  return new Types.ObjectId(id);
};

const paged = <T>(items: T[], total: number, { page, limit }: Page) => ({
  items,
  total,
  page,
  limit,
  pages: Math.max(1, Math.ceil(total / limit)),
});

async function audit(
  admin: IUser,
  action: AdminActionType,
  target_type: AdminTargetType,
  target_id?: string,
  details?: Record<string, unknown>,
) {
  try {
    await AdminAction.create({
      admin: admin._id,
      admin_name: admin.display_name,
      action,
      target_type,
      target_id,
      details,
    });
  } catch (err) {
    // The action itself already happened; a failed log line must not undo or hide it.
    logger.error("[Admin] Failed to write audit log:", err);
  }
}

// ─── Users ────────────────────────────────────────────────────────────────────

export async function listUsers(query: Record<string, unknown>) {
  const pg = parsePage(query);
  const filter: Record<string, unknown> = {};
  if (query.role === "admin" || query.role === "user") filter.role = query.role;
  if (query.status === "active" || query.status === "suspended") filter.status = query.status;

  const rx = searchRegex(query.q);
  if (rx) {
    // Pi users often have no email, so also match the provider username.
    const viaIdentity = await AuthIdentity.find({ $or: [{ username: rx }, { email: rx }] })
      .limit(200).distinct("user_id");
    const or: Record<string, unknown>[] = [{ display_name: rx }, { primary_email: rx }, { _id: { $in: viaIdentity } }];
    if (Types.ObjectId.isValid(String(query.q))) or.push({ _id: new Types.ObjectId(String(query.q)) });
    filter.$or = or;
  }

  const sortField = query.sort === "last_login" ? "last_login_at" : "createdAt";
  const [users, total] = await Promise.all([
    User.find(filter).sort({ [sortField]: -1, _id: -1 }).skip((pg.page - 1) * pg.limit).limit(pg.limit).lean(),
    User.countDocuments(filter),
  ]);

  const ids = users.map((u) => u._id);
  const [identities, listingCounts] = await Promise.all([
    AuthIdentity.find({ user_id: { $in: ids } }).select("user_id provider username").lean(),
    Property.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { user: { $in: ids } } },
      { $group: { _id: "$user", count: { $sum: 1 } } },
    ]),
  ]);
  const listings = new Map(listingCounts.map((r) => [String(r._id), r.count]));

  const items = users.map((u) => {
    const own = identities.filter((i) => String(i.user_id) === String(u._id));
    return {
      ...u,
      providers: own.map((i) => i.provider),
      username: own.find((i) => i.username)?.username ?? null,
      listings: listings.get(String(u._id)) ?? 0,
    };
  });
  return paged(items, total, pg);
}

export async function getUserDetail(id: string) {
  const _id = toObjectId(id, "user id");
  const user = await User.findById(_id).lean();
  if (!user) throw new AdminError("User not found", 404);

  const [settings, identities, alertSettings, devices, listingsByStatus, recentListings,
    reviewsSent, contactsMade, history] = await Promise.all([
    UserSettings.findOne({ user: _id }).lean(),
    AuthIdentity.find({ user_id: _id }).select("provider username email email_verified createdAt").lean(),
    NotificationSettings.findOne({ userId: _id }).select("emailEnabled pushEnabled whatsappEnabled language timezone").lean(),
    DeviceToken.find({ user: _id }).select("platform lastSeenAt appVersion language").sort({ lastSeenAt: -1 }).lean(),
    Property.aggregate<{ _id: string; count: number }>([
      { $match: { user: _id } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    Property.find({ user: _id }).sort({ createdAt: -1 }).limit(10)
      .select("title slug status price currency listed_for category createdAt expired_by banner").lean(),
    PropertyReview.countDocuments({ sender: _id }),
    PropertyContact.countDocuments({ user: _id }),
    AdminAction.find({ target_type: "user", target_id: id }).sort({ createdAt: -1 }).limit(20).lean(),
  ]);

  return {
    user,
    settings,
    identities,
    alertSettings,
    devices,
    listingsByStatus: Object.fromEntries(listingsByStatus.map((r) => [r._id, r.count])),
    recentListings,
    reviewsSent,
    contactsMade,
    history,
  };
}

export async function setUserRole(admin: IUser, id: string, role: unknown) {
  if (role !== "admin" && role !== "user") throw new AdminError("role must be 'admin' or 'user'");
  const _id = toObjectId(id, "user id");
  if (String(admin._id) === id && role !== "admin") throw new AdminError("You cannot remove your own admin role");

  if (role === "user") {
    const admins = await User.countDocuments({ role: "admin" });
    if (admins <= 1) throw new AdminError("At least one admin must remain");
  }

  const user = await User.findByIdAndUpdate(_id, { $set: { role } }, { new: true }).lean();
  if (!user) throw new AdminError("User not found", 404);
  await audit(admin, "user.role", "user", id, { role });
  return user;
}

export async function suspendUser(admin: IUser, id: string, reason: unknown, hideListings: unknown) {
  const _id = toObjectId(id, "user id");
  if (String(admin._id) === id) throw new AdminError("You cannot suspend yourself");
  const text = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  if (!text) throw new AdminError("A reason is required");

  const target = await User.findById(_id).select("role").lean();
  if (!target) throw new AdminError("User not found", 404);
  if (target.role === "admin") throw new AdminError("Remove the admin role before suspending this user");

  const user = await User.findByIdAndUpdate(
    _id,
    { $set: { status: "suspended", suspended_reason: text, suspended_at: new Date() } },
    { new: true },
  ).lean();

  let listingsHidden = 0;
  if (hideListings === true) {
    const res = await Property.updateMany(
      { user: _id, status: PropertyStatusEnum.available },
      { $set: { status: PropertyStatusEnum.unavailable } },
    );
    listingsHidden = res.modifiedCount;
  }

  await audit(admin, "user.suspend", "user", id, { reason: text, listingsHidden });
  return { user, listingsHidden };
}

export async function unsuspendUser(admin: IUser, id: string) {
  const _id = toObjectId(id, "user id");
  const user = await User.findByIdAndUpdate(
    _id,
    { $set: { status: "active", suspended_reason: null, suspended_at: null } },
    { new: true },
  ).lean();
  if (!user) throw new AdminError("User not found", 404);
  await audit(admin, "user.unsuspend", "user", id);
  return user;
}

// ─── Properties ───────────────────────────────────────────────────────────────

const PROPERTY_LIST_FIELDS =
  "title slug banner address price currency listed_for category status country place.region place.subregion " +
  "user username expired_by average_rating review_count createdAt updatedAt";

export async function listProperties(query: Record<string, unknown>) {
  const pg = parsePage(query);
  const filter: Record<string, unknown> = {};
  const statuses = Object.values(PropertyStatusEnum) as string[];
  if (typeof query.status === "string" && statuses.includes(query.status)) filter.status = query.status;
  if (typeof query.category === "string" && query.category) filter.category = query.category;
  if (typeof query.listed_for === "string" && query.listed_for) filter.listed_for = query.listed_for;
  if (typeof query.country === "string" && /^[A-Za-z]{2}$/.test(query.country)) filter.country = query.country.toUpperCase();
  if (typeof query.user === "string" && Types.ObjectId.isValid(query.user)) filter.user = new Types.ObjectId(query.user);
  if (query.stale === "true") {
    filter.status = PropertyStatusEnum.available;
    filter.expired_by = { $lt: new Date() };
  }

  const rx = searchRegex(query.q);
  if (rx) {
    const or: Record<string, unknown>[] = [{ title: rx }, { address: rx }, { username: rx }, { slug: rx }];
    if (Types.ObjectId.isValid(String(query.q))) or.push({ _id: new Types.ObjectId(String(query.q)) });
    filter.$or = or;
  }

  const [items, total] = await Promise.all([
    Property.find(filter).sort({ createdAt: -1, _id: -1 }).skip((pg.page - 1) * pg.limit).limit(pg.limit)
      .select(PROPERTY_LIST_FIELDS).lean(),
    Property.countDocuments(filter),
  ]);
  return paged(items, total, pg);
}

export async function setPropertyStatus(admin: IUser, id: string, status: unknown) {
  const statuses = Object.values(PropertyStatusEnum) as string[];
  if (typeof status !== "string" || !statuses.includes(status)) {
    throw new AdminError(`status must be one of: ${statuses.join(", ")}`);
  }
  const _id = toObjectId(id, "property id");
  const before = await Property.findById(_id).select("status").lean();
  if (!before) throw new AdminError("Property not found", 404);

  const property = await Property.findByIdAndUpdate(_id, { $set: { status } }, { new: true })
    .select(PROPERTY_LIST_FIELDS).lean();
  await audit(admin, "property.status", "property", id, { from: before.status, to: status });
  return property;
}

/** Deletes a listing with its images, reviews (and replies) and contact records. */
export async function deleteProperty(admin: IUser, id: string, reason: unknown) {
  const _id = toObjectId(id, "property id");
  const property = await Property.findById(_id).select("title user username images banner").lean();
  if (!property) throw new AdminError("Property not found", 404);

  const reviewRows = await PropertyReview.find({ property: _id }).select("_id image").lean();
  const reviewIds = reviewRows.map((r) => r._id);
  const [replies, reviews, contacts] = await Promise.all([
    PropertyReviewReply.deleteMany({ review: { $in: reviewIds } }),
    PropertyReview.deleteMany({ property: _id }),
    PropertyContact.deleteMany({ property: _id }),
  ]);
  await Property.deleteOne({ _id });

  // Listing images and the deleted reviews' images. Tried now, queued if Cloudinary fails.
  const images = Array.from(new Set(
    [...(property.images ?? []), property.banner, ...reviewRows.map((r) => r.image)].filter(Boolean) as string[],
  ));
  await deleteFromCloudinary(images, "admin_delete");

  const details = {
    title: property.title,
    owner: String(property.user),
    username: property.username,
    reason: typeof reason === "string" ? reason.slice(0, 500) : undefined,
    removed: { reviews: reviews.deletedCount, replies: replies.deletedCount, contacts: contacts.deletedCount, images: images.length },
  };
  await audit(admin, "property.delete", "property", id, details);
  return details;
}

/** Marks listings past their expiry date as expired. Bounded so one call stays fast. */
export async function expireStaleProperties(admin: IUser, limit = 1000) {
  const ids = await Property.find({ status: PropertyStatusEnum.available, expired_by: { $lt: new Date() } })
    .limit(limit).distinct("_id");
  if (!ids.length) return { expired: 0 };
  const res = await Property.updateMany({ _id: { $in: ids } }, { $set: { status: PropertyStatusEnum.expired } });
  await audit(admin, "property.expire_stale", "property", undefined, { expired: res.modifiedCount });
  return { expired: res.modifiedCount };
}

// ─── Reviews ──────────────────────────────────────────────────────────────────

export async function listReviews(query: Record<string, unknown>) {
  const pg = parsePage(query);
  const filter: Record<string, unknown> = {};
  const rating = Number(query.maxRating);
  if (query.maxRating !== undefined && Number.isFinite(rating)) filter.rating = { $lte: rating };
  if (typeof query.property === "string" && Types.ObjectId.isValid(query.property)) filter.property = new Types.ObjectId(query.property);
  if (typeof query.sender === "string" && Types.ObjectId.isValid(query.sender)) filter.sender = new Types.ObjectId(query.sender);
  const rx = searchRegex(query.q);
  if (rx) filter.comment = rx;

  const [items, total] = await Promise.all([
    PropertyReview.find(filter).sort({ createdAt: -1, _id: -1 }).skip((pg.page - 1) * pg.limit).limit(pg.limit)
      .populate("sender", "display_name primary_email status")
      .populate("property", "title slug username")
      .lean(),
    PropertyReview.countDocuments(filter),
  ]);
  return paged(items, total, pg);
}

export async function deleteReview(admin: IUser, id: string, reason: unknown) {
  const _id = toObjectId(id, "review id");
  const review = await PropertyReview.findById(_id).lean();
  if (!review) throw new AdminError("Review not found", 404);

  const replies = await PropertyReviewReply.deleteMany({ review: _id });
  await PropertyReview.deleteOne({ _id });
  if (review.image) await deleteFromCloudinary([review.image], "admin_delete");
  await computeRatings(String(review.property));

  const details = {
    property: String(review.property),
    sender: String(review.sender),
    rating: review.rating,
    comment: review.comment?.slice(0, 300),
    replies: replies.deletedCount,
    reason: typeof reason === "string" ? reason.slice(0, 500) : undefined,
  };
  await audit(admin, "review.delete", "review", id, details);
  return details;
}

// ─── Landmarks ────────────────────────────────────────────────────────────────

export async function listLandmarks(query: Record<string, unknown>) {
  const pg = parsePage(query);
  const filter: Record<string, unknown> = {};
  if (typeof query.category === "string" && query.category) filter.category = query.category;
  const rx = searchRegex(query.q);
  if (rx) filter.name = rx;

  const [items, total] = await Promise.all([
    Landmark.find(filter).sort({ createdAt: -1, _id: -1 }).skip((pg.page - 1) * pg.limit).limit(pg.limit)
      .populate("createdBy", "display_name").lean(),
    Landmark.countDocuments(filter),
  ]);
  return paged(items, total, pg);
}

export async function deleteLandmark(admin: IUser, id: string) {
  const _id = toObjectId(id, "landmark id");
  const landmark = await Landmark.findByIdAndDelete(_id).lean();
  if (!landmark) throw new AdminError("Landmark not found", 404);
  await audit(admin, "landmark.delete", "landmark", id, { name: landmark.name, category: landmark.category });
  return { deleted: true };
}

// ─── Notifications ────────────────────────────────────────────────────────────

interface MessageInput { title: string; body: string; path: string }

function parseMessage(body: any): MessageInput {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  const text = typeof body?.body === "string" ? body.body.trim() : "";
  if (!title || !text) throw new AdminError("title and body are required");
  if (title.length > 120) throw new AdminError("title is too long (max 120)");
  if (text.length > 500) throw new AdminError("body is too long (max 500)");
  // Only paths on our own site; never an outside link.
  const path = typeof body?.path === "string" && /^\/[A-Za-z0-9\-._~/?#=&%]*$/.test(body.path) ? body.path : "/notifications";
  return { title, body: text, path };
}

/** A system message to one user: inbox item plus push/email by their settings. */
export async function notifyUser(admin: IUser, id: string, body: unknown) {
  toObjectId(id, "user id");
  const msg = parseMessage(body);
  const now = new Date();
  const outcome = await routeAlert({
    userId: id,
    type: "system",
    dedupeKey: `admin:${now.getTime()}`,
    url: appUrl(msg.path),
    content: () => ({ title: msg.title, body: msg.body }),
    email: "now",
    immediate: true,
  }, now);
  await audit(admin, "notification.send", "user", id, { title: msg.title, outcome });
  return outcome;
}

/**
 * A system message to every active user: an inbox row each, and one push to every
 * live device of people who switched push on. No email (a broadcast is not worth one).
 */
export async function broadcast(admin: IUser, body: unknown) {
  const msg = parseMessage(body);
  const now = new Date();
  const key = `broadcast:${now.getTime()}`;
  const liveSince = new Date(now.getTime() - LIVE_DEVICE_DAYS * 24 * 60 * 60 * 1000);

  const pushUserIds = await NotificationSettings.find({ pushEnabled: true }).distinct("userId");
  const devices = await DeviceToken.find({ user: { $in: pushUserIds }, lastSeenAt: { $gte: liveSince } })
    .select("user fcmToken").lean();
  const withDevice = new Set(devices.map((d) => String(d.user)));

  let inbox = 0;
  const cursor = User.find({ status: { $ne: "suspended" } }).select("_id").lean().cursor({ batchSize: 1000 });
  let batch: any[] = [];
  const flush = async () => {
    if (!batch.length) return;
    try {
      const res = await Notification.insertMany(batch, { ordered: false });
      inbox += res.length;
    } catch (err: any) {
      inbox += err?.insertedDocs?.length ?? 0; // duplicates are dropped, the rest go in
    }
    batch = [];
  };
  for await (const u of cursor) {
    const uid = String(u._id);
    batch.push({
      user: u._id,
      type: "system",
      title: msg.title,
      body: msg.body,
      url: appUrl(msg.path),
      dedupeKey: key,
      push: withDevice.has(uid) ? { status: "sent", at: now } : { status: "no_device" },
      email: { status: "none" },
    });
    if (batch.length >= 1000) await flush();
  }
  await flush();

  const tokens = devices.map((d) => d.fcmToken);
  let push = { successCount: 0, failureCount: 0 };
  if (tokens.length) {
    try {
      const result = await sendToTokens(tokens, {
        title: msg.title,
        body: msg.body,
        data: { url: appUrl(msg.path), type: "system" },
      });
      if (result.failedTokens.length) await pruneStaleTokens(result.failedTokens);
      push = { successCount: result.successCount, failureCount: result.failureCount };
    } catch (err) {
      logger.error("[Admin] Broadcast push failed:", err);
    }
  }

  const details = { title: msg.title, inbox, devices: tokens.length, push };
  await audit(admin, "notification.broadcast", "topic", "all-users", details);
  return details;
}

// ─── Audit log ────────────────────────────────────────────────────────────────

export async function listAudit(query: Record<string, unknown>) {
  const pg = parsePage(query);
  const filter: Record<string, unknown> = {};
  if (typeof query.action === "string" && query.action) filter.action = query.action;
  if (typeof query.target_type === "string" && query.target_type) filter.target_type = query.target_type;
  if (typeof query.target_id === "string" && query.target_id) filter.target_id = query.target_id;

  const [items, total] = await Promise.all([
    AdminAction.find(filter).sort({ createdAt: -1 }).skip((pg.page - 1) * pg.limit).limit(pg.limit).lean(),
    AdminAction.countDocuments(filter),
  ]);
  return paged(items, total, pg);
}

export async function recordJobRun(admin: IUser, name: string, status: string, extra?: Record<string, unknown>) {
  await audit(admin, "job.run", "job", name, { status, ...extra });
}
