// src/models/alertEvent.ts
// One small row per thing that should cause alerts (a listing published).
// Nothing slow happens in the request that creates it. The row is the safety
// net: if matching is cut short (serverless function stopped, timeout, error),
// the scheduler picks the event up again from where it stopped.
import { Schema, model, Document, Types } from 'mongoose';

export const ALERT_EVENT_TYPES = ['listing.published'] as const;
export type AlertEventType = typeof ALERT_EVENT_TYPES[number];
export type AlertEventStatus = 'pending' | 'done' | 'failed';

export interface IAlertEvent extends Document {
  type: AlertEventType;
  property: Types.ObjectId;
  status: AlertEventStatus;
  /** Last saved search handled, so a resumed run continues after it. */
  cursor?: Types.ObjectId;
  attempts: number;
  matched: number;
  alerted: number;
  skippedDuplicate?: number;
  note?: string;
  lastError?: string;
  processedAt?: Date;
  createdAt: Date;
}

const THIRTY_DAYS_IN_SECONDS = 30 * 24 * 60 * 60;
export const MAX_EVENT_ATTEMPTS = 5;

const AlertEventSchema = new Schema<IAlertEvent>(
  {
    type: { type: String, enum: ALERT_EVENT_TYPES, required: true },
    property: { type: Schema.Types.ObjectId, ref: 'Property', required: true },
    status: { type: String, enum: ['pending', 'done', 'failed'], default: 'pending', required: true },
    cursor: { type: Schema.Types.ObjectId },
    attempts: { type: Number, default: 0 },
    matched: { type: Number, default: 0 },
    alerted: { type: Number, default: 0 },
    /** People not alerted because they were alerted about a near-copy (same fingerprint) recently. */
    skippedDuplicate: { type: Number, default: 0 },
    note: String,
    lastError: { type: String, maxlength: 500 },
    processedAt: Date,
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'alert_events' },
);

// One event per listing per type.
AlertEventSchema.index({ type: 1, property: 1 }, { unique: true });
// The scheduler only looks at events still to do.
AlertEventSchema.index({ createdAt: 1 }, { partialFilterExpression: { status: 'pending' }, name: 'pending_idx' });
// Old rows delete themselves.
AlertEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: THIRTY_DAYS_IN_SECONDS, name: 'ttl_idx' });

export const AlertEvent = model<IAlertEvent>('AlertEvent', AlertEventSchema);
