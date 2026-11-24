// src/services/imageCleanup.service.ts
// The image-cleanup job (every 30 minutes):
// 1. uploads still pending after an hour are orphans (the save never happened):
//    queue them, unless something in the database does use the URL after all;
// 2. retry queued deletions in batches of 100; after 5 failed tries a row is
//    marked failed and left for a person to look at.
import logger from '../config/loggingConfig';
import { ImageCleanup, ImageUpload } from '../models/imageCleanup';
import Property from '../models/property';
import PropertyReview from '../models/propertyReview';
import UserSettings from '../models/userSettings';
import User from '../models/user';
import { DELETE_BATCH, destroyOnCloudinary, queueImageDeletion } from './misc/image.service';

export const MAX_ATTEMPTS = 5;
export const ORPHAN_AFTER_MS = 60 * 60_000;

/** URLs (of the given ones) that a listing, review, profile or avatar still points at. */
export async function urlsInUse(urls: string[]): Promise<Set<string>> {
  if (!urls.length) return new Set();
  const [props, reviews, settings, users] = await Promise.all([
    Property.find({ $or: [{ images: { $in: urls } }, { banner: { $in: urls } }] }).select('images banner').lean(),
    PropertyReview.find({ image: { $in: urls } }).select('image').lean(),
    UserSettings.find({ image: { $in: urls } }).select('image').lean(),
    User.find({ avatar: { $in: urls } }).select('avatar').lean(),
  ]);
  const wanted = new Set(urls);
  const used = new Set<string>();
  const add = (u?: string | null) => { if (u && wanted.has(u)) used.add(u); };
  for (const p of props as any[]) { (p.images ?? []).forEach(add); add(p.banner); }
  for (const r of reviews as any[]) add(r.image);
  for (const s of settings as any[]) add(s.image);
  for (const u of users as any[]) add(u.avatar);
  return used;
}

/** Step 1: pending uploads older than an hour. */
export async function sweepAbandonedUploads(now: Date, limit = 500) {
  const rows = await ImageUpload.find({ createdAt: { $lt: new Date(now.getTime() - ORPHAN_AFTER_MS) } })
    .sort({ createdAt: 1 }).limit(limit).lean();
  if (!rows.length) return { abandoned: 0, keptInUse: 0 };

  // Safety net: a caller that forgot to mark its upload attached must not lose a live image.
  const inUse = await urlsInUse(rows.map((r) => r.url));
  const orphans = rows.filter((r) => !inUse.has(r.url));
  if (orphans.length) await queueImageDeletion(orphans.map((r) => r.publicId), 'abandoned_upload');
  await ImageUpload.deleteMany({ _id: { $in: rows.map((r) => r._id) } });
  if (inUse.size) logger.warn(`[Images] ${inUse.size} upload(s) were in use but never marked attached.`);
  return { abandoned: orphans.length, keptInUse: inUse.size };
}

/** Step 2: retry queued deletions, oldest first, up to `maxBatches` calls of 100. */
export async function processCleanupQueue(now: Date, maxBatches = 5) {
  const rows = await ImageCleanup.find({ status: 'pending' }).sort({ createdAt: 1 }).limit(maxBatches * DELETE_BATCH)
    .select('publicId attempts').lean();
  if (!rows.length) return { deleted: 0, retrying: 0, failed: 0 };

  const { done, failed } = await destroyOnCloudinary(rows.map((r) => r.publicId));
  const attemptsOf = new Map(rows.map((r) => [r.publicId, r.attempts ?? 0]));

  const ops: any[] = done.map((publicId) => ({
    updateOne: { filter: { publicId }, update: { $set: { status: 'done', finishedAt: now }, $inc: { attempts: 1 }, $unset: { lastError: 1 } } },
  }));
  let gaveUp = 0;
  for (const { id, error } of failed) {
    const attempts = (attemptsOf.get(id) ?? 0) + 1;
    const final = attempts >= MAX_ATTEMPTS;
    if (final) gaveUp++;
    ops.push({
      updateOne: {
        filter: { publicId: id },
        update: { $set: { attempts, lastError: error, ...(final ? { status: 'failed', finishedAt: now } : {}) } },
      },
    });
  }
  if (ops.length) await ImageCleanup.bulkWrite(ops, { ordered: false });
  return { deleted: done.length, retrying: failed.length - gaveUp, failed: gaveUp };
}

export async function runImageCleanup(now: Date = new Date()) {
  const uploads = await sweepAbandonedUploads(now);
  const queue = await processCleanupQueue(now);
  return { ...uploads, ...queue };
}
