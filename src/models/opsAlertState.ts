// src/models/opsAlertState.ts
// One row per ops rule: is it firing, since when, when admins were last told,
// and whether an admin muted it.
import { Schema, model, Document } from 'mongoose';

export interface IOpsAlertState extends Document {
  ruleKey: string;
  state: 'firing' | 'ok';
  since: Date;
  lastNotifiedAt?: Date;
  /** Set on each notification; makes the dedupe key unique per episode and reminder. */
  episode: number;
  details?: Record<string, unknown>;
  mutedUntil?: Date;
  mutedBy?: string;
  checkedAt: Date;
}

const OpsAlertStateSchema = new Schema<IOpsAlertState>(
  {
    ruleKey: { type: String, required: true, unique: true },
    state: { type: String, enum: ['firing', 'ok'], required: true },
    since: { type: Date, required: true },
    lastNotifiedAt: Date,
    episode: { type: Number, default: 0 },
    details: Schema.Types.Mixed,
    mutedUntil: Date,
    mutedBy: String,
    checkedAt: { type: Date, required: true },
  },
  { collection: 'ops_alert_state' },
);

export const OpsAlertState = model<IOpsAlertState>('OpsAlertState', OpsAlertStateSchema);
