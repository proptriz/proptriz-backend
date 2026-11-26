// src/config/ops.ts
// When admins get an "ops" alert (WP9). One place to tune.
export const OPS_THRESHOLDS = {
  /** Push: failure share in the last hour, once there were at least this many attempts. */
  pushFailureRate: 0.5,
  pushMinAttempts: 20,
  /** NIPOST: failure share of today's upstream calls, once there were at least this many. */
  nipostFailureRate: 0.2,
  nipostMinCalls: 10,
  /** New-listing matching still pending after this long is a backlog. */
  alertEventPendingMinutes: 15,
  /** Listing bursts in 24 h: a new account (created within newAccountDays) above newAccountListings, anyone above anyListings. */
  newAccountDays: 7,
  newAccountListings: 10,
  anyListings: 30,
  /** Image cleanup queue older than this is stuck. */
  imageQueueMaxAgeHours: 2,
  /** More than this many new open duplicate flags in a day. */
  duplicateFlagsPerDay: 5,
  /** Remind once more if a rule is still firing after this long, then stay quiet. */
  repeatAfterHours: 6,
  /** Admins can mute a rule for this long. */
  muteHours: 24,
  /** The System page warns when the last check is older than this. */
  staleCheckMinutes: 30,
  /** Loading the System page runs the checks at most this often (in case the scheduler is dead). */
  systemPageCheckMinutes: 15,
} as const;
