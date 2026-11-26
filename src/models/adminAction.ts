// src/models/adminAction.ts
// Audit log: one row per admin action, so every change made from the dashboard
// can be traced to the admin who made it.
import { Schema, model, Document, Types } from "mongoose";

export const ADMIN_ACTIONS = [
  "user.role",
  "user.suspend",
  "user.unsuspend",
  "property.status",
  "property.delete",
  "property.expire_stale",
  "review.delete",
  "landmark.delete",
  "notification.send",
  "notification.broadcast",
  "notification.send_batch",
  "property.duplicate_hide",
  "property.duplicate_keep",
  "listing_flag.dismiss",
  "property.postcode_recheck",
  "property.postcode_override",
  "ops.mute",
  "job.run",
] as const;
export type AdminActionType = typeof ADMIN_ACTIONS[number];

export type AdminTargetType = "user" | "property" | "review" | "landmark" | "job" | "topic";

export interface IAdminAction extends Document {
  /** Unset for actions the system takes on its own (admin_name "system"). */
  admin?: Types.ObjectId;
  admin_name: string;
  action: AdminActionType;
  target_type: AdminTargetType;
  target_id?: string;
  details?: Record<string, unknown>;
  createdAt: Date;
}

const AdminActionSchema = new Schema<IAdminAction>(
  {
    admin: { type: Schema.Types.ObjectId, ref: "User" },
    admin_name: { type: String, required: true },
    action: { type: String, enum: ADMIN_ACTIONS, required: true },
    target_type: { type: String, required: true },
    target_id: { type: String },
    details: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "admin_actions" }
);

AdminActionSchema.index({ createdAt: -1 });
AdminActionSchema.index({ target_type: 1, target_id: 1, createdAt: -1 });

export const AdminAction = model<IAdminAction>("AdminAction", AdminActionSchema);
