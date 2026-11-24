// src/services/ops/rules.ts
// The ops rules: each reads a little data and says whether it is firing.
// Rules are evaluated by ops-watch every 15 minutes (and by the System page
// when the scheduler itself may be dead).
import { getJobStatus, JOBS } from '../jobs.service';
import { Notification } from '../../models/notification';
import { AlertEvent } from '../../models/alertEvent';
import Property from '../../models/property';
import User from '../../models/user';
import { PostcodeUsage } from '../../postcode/models';
import { ImageCleanup } from '../../models/imageCleanup';
import { ListingFlag } from '../../models/listingFlag';
import { OPS_THRESHOLDS as T } from '../../config/ops';

export interface RuleResult {
  ruleKey: string;
  firing: boolean;
  /** Critical rules also email SUPPORT_EMAIL. */
  critical: boolean;
  title: string;
  /** One line for the alert body; numbers only, never personal data. */
  summary: string;
  /** Admin page that helps. */
  path: string;
  details?: Record<string, unknown>;
}

const HOUR = 3_600_000;
const today = (now: Date) => now.toISOString().slice(0, 10);

/** One rule per scheduled job: overdue by three missed runs, or its last run failed. */
export async function jobRules(now: Date): Promise<RuleResult[]> {
  const jobs = await getJobStatus(now);
  return jobs.map((j) => ({
    ruleKey: `job:${j.name}`,
    firing: j.overdue || j.lastStatus === 'failed',
    critical: true,
    title: j.overdue ? `Job ${j.name} has stopped running` : `Job ${j.name} failed`,
    summary: j.overdue
      ? `Last run ${j.lastStartedAt ? new Date(j.lastStartedAt).toISOString() : 'never'}; expected every ${j.everyMinutes} min.`
      : `Last error: ${String(j.lastError ?? 'unknown').slice(0, 160)}`,
    path: '/admin/system',
    details: { overdue: j.overdue, lastStatus: j.lastStatus, everyMinutes: j.everyMinutes },
  }));
}

export async function pushFailureRule(now: Date): Promise<RuleResult> {
  const since = new Date(now.getTime() - HOUR);
  const [sent, failed] = await Promise.all([
    Notification.countDocuments({ 'push.status': 'sent', 'push.at': { $gte: since } }),
    Notification.countDocuments({ 'push.status': 'failed', updatedAt: { $gte: since } }),
  ]);
  const attempts = sent + failed;
  const rate = attempts ? failed / attempts : 0;
  return {
    ruleKey: 'push_failures', critical: true, path: '/admin/notifications',
    firing: attempts >= T.pushMinAttempts && rate > T.pushFailureRate,
    title: 'Push notifications are failing',
    summary: `${failed} of ${attempts} pushes failed in the last hour (${Math.round(rate * 100)}%).`,
    details: { sent, failed, rate: Number(rate.toFixed(3)) },
  };
}

export async function nipostRule(now: Date): Promise<RuleResult> {
  const rows = await PostcodeUsage.find({ day: today(now) }).lean();
  const upstream = rows.reduce((s: number, r: any) => s + (r.upstream ?? 0), 0);
  const failures = rows.reduce((s: number, r: any) => s + (r.failures ?? 0), 0);
  const rate = upstream ? failures / upstream : 0;
  return {
    ruleKey: 'nipost_failures', critical: false, path: '/admin/system',
    firing: upstream >= T.nipostMinCalls && rate > T.nipostFailureRate,
    title: 'NIPOST postcode lookups are failing',
    summary: `${failures} of ${upstream} NIPOST calls failed today (${Math.round(rate * 100)}%).`,
    details: { upstream, failures, rate: Number(rate.toFixed(3)) },
  };
}

export async function alertBacklogRule(now: Date): Promise<RuleResult> {
  const [stuck, failed] = await Promise.all([
    AlertEvent.countDocuments({ status: 'pending', createdAt: { $lt: new Date(now.getTime() - T.alertEventPendingMinutes * 60_000) } }),
    AlertEvent.countDocuments({ status: 'failed', createdAt: { $gte: new Date(now.getTime() - 24 * HOUR) } }),
  ]);
  return {
    ruleKey: 'alert_backlog', critical: true, path: '/admin/system',
    firing: stuck > 0 || failed > 0,
    title: 'New-listing alerts are backing up',
    summary: `${stuck} listing(s) waiting over ${T.alertEventPendingMinutes} min to be matched; ${failed} failed in the last 24 h.`,
    details: { stuck, failed },
  };
}

export async function listingBurstRule(now: Date): Promise<RuleResult> {
  const since = new Date(now.getTime() - 24 * HOUR);
  const rows = await Property.aggregate<{ _id: unknown; n: number }>([
    { $match: { createdAt: { $gte: since } } },
    { $group: { _id: '$user', n: { $sum: 1 } } },
    { $match: { n: { $gt: T.newAccountListings } } },
  ]);
  const newSince = new Date(now.getTime() - T.newAccountDays * 24 * HOUR);
  const newAccounts = rows.length
    ? new Set((await User.find({ _id: { $in: rows.map((r) => r._id) }, createdAt: { $gte: newSince } }).select('_id').lean()).map((u: any) => String(u._id)))
    : new Set<string>();
  const bursting = rows.filter((r) => r.n > T.anyListings || newAccounts.has(String(r._id)));
  return {
    ruleKey: 'listing_burst', critical: false, path: '/admin/properties',
    firing: bursting.length > 0,
    title: 'Unusual number of new listings from one account',
    summary: `${bursting.length} account(s) posted more than ${T.newAccountListings} (new accounts) or ${T.anyListings} listings in 24 h.`,
    details: { accounts: bursting.length, top: Math.max(0, ...bursting.map((b) => b.n)) },
  };
}

export async function imageCleanupRule(now: Date): Promise<RuleResult> {
  const [failed, oldPending] = await Promise.all([
    ImageCleanup.countDocuments({ status: 'failed' }),
    ImageCleanup.countDocuments({ status: 'pending', createdAt: { $lt: new Date(now.getTime() - T.imageQueueMaxAgeHours * HOUR) } }),
  ]);
  return {
    ruleKey: 'image_cleanup', critical: false, path: '/admin/system',
    firing: failed > 0 || oldPending > 0,
    title: 'Cloudinary image cleanup needs attention',
    summary: `${failed} deletion(s) gave up after 5 tries; ${oldPending} waiting over ${T.imageQueueMaxAgeHours} h.`,
    details: { failed, oldPending },
  };
}

export async function duplicateFlagsRule(now: Date): Promise<RuleResult> {
  const n = await ListingFlag.countDocuments({ kind: 'duplicate', status: 'open', createdAt: { $gte: new Date(now.getTime() - 24 * HOUR) } });
  return {
    ruleKey: 'duplicate_flags', critical: false, path: '/admin/review',
    firing: n > T.duplicateFlagsPerDay,
    title: 'Many possible duplicate listings today',
    summary: `${n} new possible duplicates in the last 24 h are waiting for review.`,
    details: { open24h: n },
  };
}

/** Every rule, evaluated. A rule that cannot be read is reported as not firing (and logged by the caller). */
export async function evaluateRules(now: Date): Promise<RuleResult[]> {
  const single = [pushFailureRule, nipostRule, alertBacklogRule, listingBurstRule, imageCleanupRule, duplicateFlagsRule];
  const results = await Promise.allSettled([jobRules(now), ...single.map((r) => r(now))]);
  const out: RuleResult[] = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    if (Array.isArray(r.value)) out.push(...r.value); else out.push(r.value);
  }
  return out;
}

/** Every rule key (a function: jobs.service imports this module, so JOBS is read lazily). */
export const allRuleKeys = (): string[] => [
  ...Object.keys(JOBS).map((n) => `job:${n}`),
  'push_failures', 'nipost_failures', 'alert_backlog', 'listing_burst', 'image_cleanup', 'duplicate_flags',
];
