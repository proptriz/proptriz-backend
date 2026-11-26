// src/models/adminSend.ts
// One row per admin send ("custom alert to chosen users", and broadcasts).
// The recipients are fixed when the send is accepted; the cursor tracks how far
// delivery got, so the admin-sends job can finish a send the request could not.
import { Schema, model, Document, Types } from 'mongoose';

export const SEND_CLASSES = ['announcement', 'system'] as const;
export type SendClass = typeof SEND_CLASSES[number];
export const SEND_CHANNELS = ['inbox', 'push', 'email'] as const;
export type SendChannel = typeof SEND_CHANNELS[number];
export type SendStatus = 'pending' | 'done' | 'failed';

export interface SendMessage {
  title: string;
  body: string;
}

export interface IAdminSend extends Document {
  /** Chosen by the client (a uuid), so a second click on Send is the same send. */
  sendId: string;
  admin?: Types.ObjectId;
  adminName: string;
  /** 'send' (chosen users), 'broadcast' (everyone active) or 'single' (one user from their page). */
  kind: 'send' | 'broadcast' | 'single';
  class: SendClass;
  channels: SendChannel[];
  message: { en: SendMessage; fr?: SendMessage; sw?: SendMessage };
  path: string;
  /** For the one-user path: skip quiet hours and the daily cap, as before. */
  immediate: boolean;
  recipients: Types.ObjectId[];
  total: number;
  cursor: number;
  /** What happened to each processed person. */
  counts: { created: number; disabled: number; duplicate: number; failed: number };
  /** People left out when the send was accepted: suspended accounts. */
  skippedSuspended: number;
  status: SendStatus;
  lastError?: string;
  /** Held while one caller delivers, so the request and the job never work on it at once. */
  lockedUntil?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const MessageSchema = new Schema<SendMessage>({ title: String, body: String }, { _id: false });

const AdminSendSchema = new Schema<IAdminSend>(
  {
    sendId: { type: String, required: true, unique: true },
    admin: { type: Schema.Types.ObjectId, ref: 'User' },
    adminName: { type: String, required: true },
    kind: { type: String, enum: ['send', 'broadcast', 'single'], required: true },
    class: { type: String, enum: SEND_CLASSES, required: true },
    channels: { type: [String], enum: SEND_CHANNELS, default: ['inbox'] },
    message: { en: MessageSchema, fr: MessageSchema, sw: MessageSchema },
    path: { type: String, default: '/notifications' },
    immediate: { type: Boolean, default: false },
    recipients: { type: [Schema.Types.ObjectId], default: [] },
    total: { type: Number, required: true },
    cursor: { type: Number, default: 0 },
    counts: {
      created: { type: Number, default: 0 },
      disabled: { type: Number, default: 0 },
      duplicate: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
    },
    skippedSuspended: { type: Number, default: 0 },
    status: { type: String, enum: ['pending', 'done', 'failed'], default: 'pending' },
    lastError: { type: String, maxlength: 300 },
    lockedUntil: Date,
    finishedAt: Date,
  },
  { timestamps: true, collection: 'admin_sends' },
);

// History, newest first; the job's queue of unfinished sends.
AdminSendSchema.index({ createdAt: -1 }, { name: 'history_idx' });
AdminSendSchema.index({ status: 1, createdAt: 1 }, { name: 'pending_idx' });

export const AdminSend = model<IAdminSend>('AdminSend', AdminSendSchema);
