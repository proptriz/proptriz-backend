// src/services/ops/opsWatch.service.ts
// Tells admins when something breaks, without nagging: once when a rule
// starts firing, once more if it is still firing after 6 hours, and once when
// it recovers. Muted rules are tracked but not announced. Alerts go to every
// admin (inbox + push, type "system"); critical rules also email SUPPORT_EMAIL.
import logger from '../../config/loggingConfig';
import User from '../../models/user';
import { JobRun } from '../../models/jobRun';
import { OpsAlertState } from '../../models/opsAlertState';
import { AdminAction } from '../../models/adminAction';
import { routeAlert } from '../alertRouter.service';
import { emailSingleAlert } from '../email.service';
import { appUrl } from '../notificationCopy';
import { supportContact } from '../moderationNotices.service';
import { OPS_THRESHOLDS as T } from '../../config/ops';
import { allRuleKeys, evaluateRules, RuleResult } from './rules';
import AppError from '../../utils/errors';

export const OPS_CHECK_ROW = 'ops-check';
const HOUR = 3_600_000;

type Phase = 'started' | 'still' | 'recovered';

export interface OpsDecision {
  ruleKey: string;
  phase: Phase | null;
  muted: boolean;
}

/** Pure: given the stored state and today's result, what (if anything) to announce. */
export function decide(
  prev: { state: 'firing' | 'ok'; lastNotifiedAt?: Date | null; mutedUntil?: Date | null } | null,
  firing: boolean,
  now: Date,
): Phase | null {
  const wasFiring = prev?.state === 'firing';
  if (firing && !wasFiring) return 'started';
  if (firing && wasFiring) {
    const last = prev?.lastNotifiedAt ? new Date(prev.lastNotifiedAt).getTime() : 0;
    return now.getTime() - last >= T.repeatAfterHours * HOUR ? 'still' : null;
  }
  if (!firing && wasFiring) return 'recovered';
  return null;
}

const phaseTitle = (r: RuleResult, phase: Phase) =>
  phase === 'recovered' ? `Recovered: ${r.title.replace(/ (is|are|has) .*/, '')}` : phase === 'still' ? `Still happening: ${r.title}` : r.title;

async function admins(): Promise<{ _id: unknown }[]> {
  return User.find({ role: 'admin', status: { $ne: 'suspended' } }).select('_id').lean();
}

/** Send one ops alert to every admin, and email SUPPORT_EMAIL for critical rules. Never throws. */
async function announce(r: RuleResult, phase: Phase, episode: number, now: Date) {
  const title = phaseTitle(r, phase).slice(0, 120);
  const body = (phase === 'recovered' ? 'Back to normal. ' : '') + r.summary;
  const url = appUrl(r.path);
  const key = `ops:${r.ruleKey}:${episode}:${phase}`;
  for (const a of await admins()) {
    try {
      await routeAlert({ userId: String(a._id), type: 'system', dedupeKey: key, url, content: () => ({ title, body: body.slice(0, 500) }), email: 'none' }, now);
    } catch (err) {
      logger.error(`[Ops] Could not alert an admin about ${r.ruleKey}:`, err);
    }
  }
  const to = r.critical ? supportContact() : undefined;
  if (to) {
    try {
      await emailSingleAlert({ to, title: `[Proptriz ops] ${title}`, body, url, locale: 'en' });
    } catch (err) {
      logger.error(`[Ops] Could not email ${r.ruleKey} to support:`, err);
    }
  }
}

/** The ops-watch job (every 15 min), also run from the System page as a fallback. */
export async function runOpsWatch(now: Date = new Date()) {
  const results = await evaluateRules(now);
  const states = await OpsAlertState.find({ ruleKey: { $in: results.map((r) => r.ruleKey) } }).lean();
  const byKey = new Map(states.map((s: any) => [s.ruleKey, s]));
  const announced: { ruleKey: string; phase: Phase; muted: boolean }[] = [];

  for (const r of results) {
    const prev = byKey.get(r.ruleKey) ?? null;
    const phase = decide(prev, r.firing, now);
    const muted = !!prev?.mutedUntil && new Date(prev.mutedUntil) > now;
    const episode = (prev?.episode ?? 0) + (phase ? 1 : 0);
    const set: Record<string, unknown> = { state: r.firing ? 'firing' : 'ok', details: r.details ?? {}, checkedAt: now };
    if (phase === 'started' || phase === 'recovered' || !prev) set.since = now;
    if (phase) { set.episode = episode; set.lastNotifiedAt = now; }
    await OpsAlertState.updateOne({ ruleKey: r.ruleKey }, { $set: set }, { upsert: true });
    if (phase) {
      announced.push({ ruleKey: r.ruleKey, phase, muted });
      if (!muted) await announce(r, phase, episode, now);
    }
  }

  await JobRun.updateOne(
    { name: OPS_CHECK_ROW },
    { $set: { lastStartedAt: now, lastFinishedAt: new Date(), lastStatus: 'ok', lastResult: { firing: results.filter((r) => r.firing).map((r) => r.ruleKey) } }, $inc: { runs: 1 } },
    { upsert: true },
  );
  return { rules: results.length, firing: results.filter((r) => r.firing).length, announced };
}

let lastPageCheck = 0;
/** The System page runs the checks itself at most every 15 minutes, in case the scheduler is dead. */
export async function maybeRunFromSystemPage(now: Date = new Date()) {
  const last = await getLastOpsCheckAt();
  const due = !last || now.getTime() - last.getTime() > T.systemPageCheckMinutes * 60_000;
  if (!due || Date.now() - lastPageCheck < T.systemPageCheckMinutes * 60_000) return false;
  lastPageCheck = Date.now();
  await runOpsWatch(now);
  return true;
}
/** Tests only. */
export const resetPageCheck = () => { lastPageCheck = 0; };

export async function getLastOpsCheckAt(): Promise<Date | null> {
  const row = await JobRun.findOne({ name: OPS_CHECK_ROW }).select('lastStartedAt').lean();
  return row?.lastStartedAt ? new Date(row.lastStartedAt) : null;
}

/** Each rule's state for the System page, critical ones flagged. */
export async function listOpsState(now: Date = new Date()) {
  const [rows, lastCheckAt] = await Promise.all([OpsAlertState.find({}).lean(), getLastOpsCheckAt()]);
  const byKey = new Map(rows.map((r: any) => [r.ruleKey, r]));
  const items = allRuleKeys().map((ruleKey) => {
    const s: any = byKey.get(ruleKey);
    return {
      ruleKey,
      state: s?.state ?? 'ok',
      since: s?.since ?? null,
      lastNotifiedAt: s?.lastNotifiedAt ?? null,
      mutedUntil: s?.mutedUntil && new Date(s.mutedUntil) > now ? s.mutedUntil : null,
      critical: ruleKey.startsWith('job:') || ['push_failures', 'alert_backlog'].includes(ruleKey),
      details: s?.details ?? null,
    };
  });
  return {
    lastCheckAt,
    stale: !lastCheckAt || now.getTime() - lastCheckAt.getTime() > T.staleCheckMinutes * 60_000,
    criticalFiring: items.some((i) => i.critical && i.state === 'firing'),
    items,
  };
}

/** POST /admin/ops/:ruleKey/mute — silence a rule for 24 hours. Audited ops.mute. */
export async function muteRule(admin: { _id?: unknown; display_name: string }, ruleKey: string, now: Date = new Date()) {
  if (!allRuleKeys().includes(ruleKey)) throw new AppError('Unknown rule', 404);
  const until = new Date(now.getTime() + T.muteHours * HOUR);
  await OpsAlertState.updateOne(
    { ruleKey },
    { $set: { mutedUntil: until, mutedBy: admin.display_name }, $setOnInsert: { state: 'ok', since: now, checkedAt: now, episode: 0 } },
    { upsert: true },
  );
  try {
    await AdminAction.create({ admin: admin._id, admin_name: admin.display_name, action: 'ops.mute', target_type: 'job', target_id: ruleKey, details: { until } });
  } catch (err) {
    logger.error('[Ops] Failed to write audit log:', err);
  }
  return { ruleKey, mutedUntil: until };
}

/** A 1-star review: tell admins once (no state machine; one alert per review). Never throws. */
export async function notifyOneStarReview(review: { _id: unknown; rating: number; property: unknown }, now: Date = new Date()) {
  if (Number(review.rating) !== 1) return;
  try {
    for (const a of await admins()) {
      await routeAlert({
        userId: String(a._id), type: 'system', dedupeKey: `ops:review_1star:${String(review._id)}`,
        url: appUrl('/admin/moderation'), email: 'none',
        content: () => ({ title: 'New 1-star review', body: 'A listing just got a 1-star review. Check it on the Moderation page.' }),
      }, now);
    }
  } catch (err) {
    logger.error('[Ops] 1-star review alert failed:', err);
  }
}
