// src/services/misc/image.service.ts
// Uploads and deletes on Cloudinary, without ever losing track of an image:
// - every upload is recorded as pending until the caller saves it (markImagesAttached);
// - a delete is tried inline first, and anything that fails or throws is queued
//   for the image-cleanup job instead of being logged and forgotten.
import { v2 as cloudinary } from "cloudinary";
import logger from "../../config/loggingConfig";
import { extractPublicId } from "../../helpers/extractImagePublicId";
import { ImageCleanup, ImageUpload } from "../../models/imageCleanup";

/** Cloudinary's delete_resources takes at most 100 ids per call. */
export const DELETE_BATCH = 100;

const unique = <T>(xs: T[]) => Array.from(new Set(xs));
const errorText = (err: unknown) => String((err as any)?.error?.message ?? (err as any)?.message ?? err).slice(0, 300);

/** Public ids for URLs (or ids passed as they are); blanks and foreign URLs are dropped. */
export function publicIdsOf(urlsOrIds: (string | null | undefined)[]): string[] {
  return unique(
    urlsOrIds
      .filter((u): u is string => typeof u === "string" && u.trim() !== "")
      .map((u) => (u.includes("://") ? extractPublicId(u) : u))
      .filter((id): id is string => !!id),
  );
}

export function chunk<T>(xs: T[], size = DELETE_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/**
 * Delete ids on Cloudinary, 100 per call. Returns the ids that are gone
 * ("deleted" or already "not_found") and the ones that failed, with why.
 */
export async function destroyOnCloudinary(ids: string[]): Promise<{ done: string[]; failed: { id: string; error: string }[] }> {
  const done: string[] = [];
  const failed: { id: string; error: string }[] = [];
  for (const batch of chunk(ids)) {
    try {
      const res = await cloudinary.api.delete_resources(batch, { resource_type: "image" });
      const status: Record<string, string> = res?.deleted ?? {};
      for (const id of batch) {
        if (status[id] === "deleted" || status[id] === "not_found") done.push(id);
        else failed.push({ id, error: `cloudinary: ${status[id] ?? "no result"}` });
      }
    } catch (err) {
      const error = errorText(err);
      for (const id of batch) failed.push({ id, error });
    }
  }
  return { done, failed };
}

/** Queue images for the image-cleanup job. Never throws (a lost row is logged). */
export async function queueImageDeletion(
  urlsOrIds: (string | null | undefined)[],
  reason: string,
  lastError?: string,
): Promise<number> {
  const ids = publicIdsOf(urlsOrIds);
  if (!ids.length) return 0;
  try {
    await ImageCleanup.bulkWrite(
      ids.map((publicId) => ({
        updateOne: {
          filter: { publicId },
          update: {
            $set: { status: "pending", reason: reason.slice(0, 60), ...(lastError ? { lastError: lastError.slice(0, 300) } : {}) },
            $setOnInsert: { publicId, attempts: 0 },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  } catch (err) {
    logger.error(`[Images] Could not queue ${ids.length} image(s) for deletion (${reason}):`, err);
  }
  return ids.length;
}

/**
 * Delete images now; whatever fails or throws is queued for the cleanup job.
 * Never throws, so a Cloudinary outage never breaks the user's action.
 */
export async function deleteFromCloudinary(
  imageUrls: (string | null | undefined)[],
  reason = "unspecified",
): Promise<{ deleted: number; queued: number }> {
  const ids = publicIdsOf(imageUrls);
  if (!ids.length) return { deleted: 0, queued: 0 };

  const { done, failed } = await destroyOnCloudinary(ids);
  if (done.length) logger.info(`[Images] Deleted ${done.length} image(s) from Cloudinary (${reason}).`);
  if (failed.length) {
    logger.warn(`[Images] ${failed.length} image(s) could not be deleted now; queued (${reason}).`);
    await queueImageDeletion(failed.map((f) => f.id), reason, failed[0].error);
  }
  // Nothing to clean up later for these any more.
  await ImageUpload.deleteMany({ publicId: { $in: ids } }).catch(() => undefined);
  return { deleted: done.length, queued: failed.length };
}

/**
 * Upload and also return Cloudinary's perceptual hash of the image (64-bit hex),
 * used to spot the same photo on two listings. phash is null if Cloudinary did
 * not return one (non-image upload); photo checks then simply skip that image.
 */
export const uploadImage = async (
  fileBuffer: Buffer,
  folder: string,
  publicId?: string
): Promise<{ url: string; phash: string | null }> => {
  const base64 = `data:image/jpeg;base64,${fileBuffer.toString("base64")}`;
  const result = await cloudinary.uploader.upload(base64, {
    folder,
    public_id: publicId,
    resource_type: "auto",
    overwrite: true,
    phash: true,
  });
  logger.info(`Image uploaded to Cloudinary: ${result.public_id}`);
  // Pending until the caller saves it; an hour later the cleanup job deletes it.
  try {
    await ImageUpload.create({ publicId: result.public_id, url: result.secure_url });
  } catch (err) {
    logger.error("[Images] Could not record the upload (it will not be cleaned up if unused):", err);
  }
  const phash = typeof (result as any).phash === "string" && /^[0-9a-f]{1,16}$/i.test((result as any).phash)
    ? String((result as any).phash).toLowerCase() : null;
  return { url: result.secure_url, phash };
};

export const uploadToCloudinary = async (
  fileBuffer: Buffer,
  folder: string,
  publicId?: string
): Promise<string> => (await uploadImage(fileBuffer, folder, publicId)).url;

/** Call after the listing / review / profile that uses these images is saved. Never throws. */
export async function markImagesAttached(urls: (string | null | undefined)[]): Promise<void> {
  const ids = publicIdsOf(urls);
  if (!ids.length) return;
  try {
    await ImageUpload.deleteMany({ publicId: { $in: ids } });
  } catch (err) {
    logger.error("[Images] Could not mark uploads as attached:", err);
  }
}
