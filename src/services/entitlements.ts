// src/services/entitlements.ts
// One place that answers "what is this person allowed?". Callers never read
// the plan table directly, so paid plans or per-user overrides can come later
// without touching the features that use them.
import { DEFAULT_PLAN, Entitlements, Plan, PLAN_TABLE } from '../config/plans';

export interface EntitledUser {
  plan?: string | null;
}

const isPlan = (value: unknown): value is Plan =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(PLAN_TABLE, value);

/** The limits for a user. Unknown or missing plans get the free plan. */
export function entitlements(user?: EntitledUser | null): Entitlements {
  const plan = isPlan(user?.plan) ? user!.plan as Plan : DEFAULT_PLAN;
  const p = PLAN_TABLE[plan];
  return { ...p, adminSend: { ...p.adminSend } };
}
