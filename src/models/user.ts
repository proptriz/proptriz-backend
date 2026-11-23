import mongoose, { InferSchemaType, Schema } from "mongoose";
import { DEFAULT_PLAN, PLANS } from "../config/plans";

const userSchema = new Schema(
  {
    primary_email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },

    display_name: {
      type: String,
      required: true,
      trim: true,
    },

    avatar: {
      type: String,
      default: null,
    },

    role: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
    },

    onboarding_completed: {
      type: Boolean,
      default: false,
    },

    onboarding_version: {
      type: Number,
      default: 0,
    },

    last_login_at: {
      type: Date,
      default: null,
    },

    // Set by an admin. A suspended account cannot sign in or call protected routes.
    status: {
      type: String,
      enum: ["active", "suspended"],
      default: "active",
      index: true,
    },

    suspended_reason: {
      type: String,
      default: null,
      maxlength: 500,
    },

    suspended_at: {
      type: Date,
      default: null,
    },

    // What the account is allowed (see src/config/plans.ts). Everyone is "free" for now.
    plan: {
      type: String,
      enum: PLANS,
      default: DEFAULT_PLAN,
    },
  },
  { timestamps: true }
);

// Admin dashboard: newest sign-ups and recently active users.
userSchema.index({ createdAt: -1 });
userSchema.index({ last_login_at: -1 });

export type UserType = InferSchemaType<typeof userSchema>;

const User = mongoose.model<UserType>("User", userSchema);

export default User;
