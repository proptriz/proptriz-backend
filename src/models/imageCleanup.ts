// src/models/imageCleanup.ts
// Two small tables that keep Cloudinary in step with the database:
//
// image_cleanup  — images we meant to delete but could not (Cloudinary down,
//                  rate limit). The image-cleanup job retries them in batches.
// image_uploads  — images uploaded but not yet saved on a listing, review or
//                  profile. The caller removes the row once its save succeeds;
//                  rows still here after an hour are orphans and get deleted.
import { Schema, model, Document } from 'mongoose';

export const CLEANUP_STATUSES = ['pending', 'done', 'failed'] as const;
export type CleanupStatus = typeof CLEANUP_STATUSES[number];

export interface IImageCleanup extends Document {
  publicId: string;
  /** Why it is being deleted: admin_delete, owner_delete, replaced, save_failed, abandoned_upload, ... */
  reason: string;
  attempts: number;
  lastError?: string;
  status: CleanupStatus;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ImageCleanupSchema = new Schema<IImageCleanup>(
  {
    publicId: { type: String, required: true, unique: true },
    reason: { type: String, required: true, maxlength: 60 },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, maxlength: 300 },
    status: { type: String, enum: CLEANUP_STATUSES, default: 'pending', required: true },
    finishedAt: Date,
  },
  { timestamps: true, collection: 'image_cleanup' },
);

// The job's queue: oldest pending first.
ImageCleanupSchema.index({ status: 1, createdAt: 1 }, { name: 'queue_idx' });
// Finished rows are kept 30 days for troubleshooting, then dropped. Failed rows stay.
ImageCleanupSchema.index(
  { finishedAt: 1 },
  { name: 'done_ttl', expireAfterSeconds: 30 * 86_400, partialFilterExpression: { status: 'done' } },
);

export const ImageCleanup = model<IImageCleanup>('ImageCleanup', ImageCleanupSchema);

export interface IImageUpload extends Document {
  publicId: string;
  url: string;
  createdAt: Date;
}

const ImageUploadSchema = new Schema<IImageUpload>(
  {
    publicId: { type: String, required: true },
    url: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'image_uploads' },
);

ImageUploadSchema.index({ publicId: 1 }, { name: 'public_id_idx' });
// The job handles rows after 1 hour; this TTL only stops rows piling up if the job is off.
ImageUploadSchema.index({ createdAt: 1 }, { name: 'backstop_ttl', expireAfterSeconds: 7 * 86_400 });

export const ImageUpload = model<IImageUpload>('ImageUpload', ImageUploadSchema);
