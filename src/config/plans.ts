// src/config/plans.ts
// What each plan allows. Everyone is on "free" for now; paid plans are not
// built yet (the first paid feature is undecided), so this is only the hook.
// `null` means "no limit" and keeps today's behaviour.

export const PLANS = ['free'] as const;
export type Plan = typeof PLANS[number];
export const DEFAULT_PLAN: Plan = 'free';

export interface Entitlements {
  /** Saved searches a person can keep. People already above it keep theirs. */
  savedSearches: number;
  /** Live listings at once. Placeholder: not enforced yet. */
  activeListings: number | null;
  /** Featured listing slots. Placeholder: featuring does not exist yet. */
  featuredSlots: number;
  /** Admin sends (WP6): recipients per message, per admin per day, and the size above which the admin types the count to confirm. */
  adminSend: { perMessage: number; perDay: number; confirmAbove: number };
  /** New listings one person may publish in 24 hours (admins are exempt). */
  listingsPerDay: number;
  /** Admin postcode rechecks per day, across all admins (each can cost a NIPOST lookup). */
  postcodeRechecksPerDay: number;
}

export const PLAN_TABLE: Record<Plan, Entitlements> = {
  free: {
    savedSearches: 3,
    activeListings: null,
    featuredSlots: 0,
    adminSend: { perMessage: 500, perDay: 2000, confirmAbove: 50 },
    listingsPerDay: 10,
    postcodeRechecksPerDay: 200,
  },
};
