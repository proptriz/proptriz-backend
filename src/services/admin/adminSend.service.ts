// src/services/admin/adminSend.service.ts
// Admin messages to chosen people: resolve who gets it, preview it, send it in
// chunks (the admin-sends job finishes anything the request could not), and
// report what happened from the notification rows. Broadcasts and the one-user
// "notify" path use the same code.
//
// Every recipient goes through routeAlert, so their own settings decide the
// channels: an "announcement" reaches the inbox unless they switched
// announcements off, and push/email only if they opted in; a "system" message
// cannot be switched off. Suspended accounts never get anything.
import { Types } from 'mongoose';
import logger from '../../config/loggingConfig';
import User from '../../models/user';
import AuthIdentity from '../../models/authIdentity';
import Property from '../../models/property';
import UserSettings from '../../models/userSettings';
import { SavedSearch } from '../../models/savedSearch';
import { DeviceToken, LIVE_DEVICE_DAYS } from '../../models/deviceToken';
import { Notification } from '../../models/notification';
import { NotificationSettings } from '../../models/notificationSettings';
import { AdminAction, AdminActionType } from '../../models/adminAction';
import { AdminSend, IAdminSend, SEND_CHANNELS, SendChannel, SendClass, SendMessage } from '../../models/adminSend';
import { routeAlert } from '../alertRouter.service';
import { AlertLocale, appUrl } from '../notificationCopy';
import { entitlements } from '../entitlements';
import { GeoFilter, listingOwnersIn, parseGeo } from './geo.service';
import AppError from '../../utils/errors';

export const CHUNK_SIZE = 200;
const NAME_LIMIT = 500;
/** Ids taken from one request. Well above the per-message cap, so a too-big list is refused by the cap, never cut short silently. */
const ID_LIMIT = 10_000;
const LOCALES: AlertLocale[] = ['en', 'fr', 'sw'];

export class SendError extends AppError {
  constructor(message: string, status = 400, public code?: string, public details?: Record<string, unknown>) {
    super(message, status);
  }
}

interface Actor {
  _id?: Types.ObjectId | string;
  display_name: string;
  plan?: string | null;
}

// ─── Message ──────────────────────────────────────────────────────────────────

function parseOne(m: any, lang: string, required: boolean): SendMessage | undefined {
  const title = typeof m?.title === 'string' ? m.title.trim() : '';
  const body = typeof m?.body === 'string' ? m.body.trim() : '';
  if (!title && !body && !required) return undefined;
  if (!title || !body) throw new SendError(`${lang}: title and body are required`);
  if (title.length > 120) throw new SendError(`${lang}: title is too long (max 120)`);
  if (body.length > 500) throw new SendError(`${lang}: body is too long (max 500)`);
  return { title, body };
}

/** { en: {title, body} (required), fr?, sw? } and a path on our own site. */
export function parseSendMessage(message: any, path: unknown): { message: IAdminSend['message']; path: string } {
  const out: IAdminSend['message'] = { en: parseOne(message?.en, 'en', true)! };
  const fr = parseOne(message?.fr, 'fr', false);
  const sw = parseOne(message?.sw, 'sw', false);
  if (fr) out.fr = fr;
  if (sw) out.sw = sw;
  const p = typeof path === 'string' && /^\/[A-Za-z0-9\-._~/?#=&%]*$/.test(path) && !path.startsWith('//') ? path : '/notifications';
  return { message: out, path: p };
}

/** The person's language, falling back to English; `{name}` becomes their display name. No other variables. */
export function renderFor(message: IAdminSend['message'], locale: AlertLocale, name: string): SendMessage {
  const m = message[locale] ?? message.en;
  const fill = (s: string) => s.split('{name}').join(name || '');
  return { title: fill(m.title), body: fill(m.body) };
}

// ─── Recipients ───────────────────────────────────────────────────────────────

export interface SegmentInput {
  language?: 'en' | 'fr' | 'sw';
  country?: string;
  region?: string;
  subregion?: string;
  area?: string;
  userType?: string;
  role?: 'user' | 'admin';
  activeDays?: number;
  savedSearchNoDevice?: boolean;
  listingOwners?: boolean;
}

export interface RecipientsInput {
  userIds?: string[];
  /** Usernames or display names, one per line or comma-separated. Exact, case-insensitive. */
  names?: string[] | string;
  segment?: SegmentInput;
}

export interface Resolved {
  ids: Types.ObjectId[];
  names: Map<string, string>;
  unmatched: string[];
  ambiguous: { name: string; matches: number }[];
  skippedSuspended: number;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const asNames = (v: unknown): string[] => {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\n,;]+/) : [];
  return [...new Set(raw.map((x) => String(x).trim().replace(/^@/, '')).filter(Boolean))].slice(0, NAME_LIMIT);
};
const idStr = (v: unknown) => String(v);

async function resolveNames(names: string[]) {
  const found = new Map<string, Set<string>>(); // lower-case name -> user ids
  if (!names.length) return { ids: [] as string[], unmatched: [] as string[], ambiguous: [] as { name: string; matches: number }[] };
  const regexes = names.map((n) => new RegExp(`^${escapeRegex(n)}$`, 'i'));
  const [identities, users] = await Promise.all([
    AuthIdentity.find({ username: { $in: regexes } }).select('user_id username').lean(),
    User.find({ display_name: { $in: regexes } }).select('_id display_name').lean(),
  ]);
  const add = (name: unknown, id: unknown) => {
    const k = String(name ?? '').toLowerCase();
    if (!found.has(k)) found.set(k, new Set());
    found.get(k)!.add(idStr(id));
  };
  for (const i of identities as any[]) add(i.username, i.user_id);
  for (const u of users as any[]) add(u.display_name, u._id);

  const ids: string[] = [];
  const unmatched: string[] = [];
  const ambiguous: { name: string; matches: number }[] = [];
  for (const n of names) {
    const m = found.get(n.toLowerCase());
    if (!m || !m.size) unmatched.push(n);
    else if (m.size > 1) ambiguous.push({ name: n, matches: m.size });
    else ids.push([...m][0]);
  }
  return { ids, unmatched, ambiguous };
}

/** Mongo filter on users for a segment; criteria combine with AND. Null = nobody (an empty set). */
async function segmentFilter(seg: SegmentInput, now: Date): Promise<Record<string, unknown> | null> {
  const filter: Record<string, unknown> = {};
  const sets: Set<string>[] = [];
  const exclude: string[] = [];

  if (seg.role === 'user' || seg.role === 'admin') filter.role = seg.role;
  const days = Number(seg.activeDays);
  if (seg.activeDays !== undefined && Number.isFinite(days) && days > 0) {
    filter.last_login_at = { $gte: new Date(now.getTime() - Math.min(days, 3650) * 86_400_000) };
  }
  if (seg.language === 'fr' || seg.language === 'sw') {
    sets.push(new Set((await NotificationSettings.find({ language: seg.language }).distinct('userId')).map(idStr)));
  } else if (seg.language === 'en') {
    // English is the default: everyone who did not choose French or Swahili.
    exclude.push(...(await NotificationSettings.find({ language: { $in: ['fr', 'sw'] } }).distinct('userId')).map(idStr));
  }
  const geo: GeoFilter | null = parseGeo(seg as Record<string, unknown>);
  if (geo) sets.push(new Set((await listingOwnersIn(geo)).map(idStr)));
  if (seg.listingOwners === true) sets.push(new Set((await Property.distinct('user')).map(idStr)));
  if (typeof seg.userType === 'string' && seg.userType) {
    sets.push(new Set((await UserSettings.find({ user_type: seg.userType }).distinct('user')).map(idStr)));
  }
  if (seg.savedSearchNoDevice === true) {
    const liveSince = new Date(now.getTime() - LIVE_DEVICE_DAYS * 86_400_000);
    const [searchers, withDevice] = await Promise.all([
      SavedSearch.distinct('user'),
      DeviceToken.find({ lastSeenAt: { $gte: liveSince } }).distinct('user'),
    ]);
    const live = new Set(withDevice.map(idStr));
    sets.push(new Set(searchers.map(idStr).filter((id) => !live.has(id))));
  }

  if (sets.length) {
    let ids = [...sets[0]];
    for (const s of sets.slice(1)) ids = ids.filter((id) => s.has(id));
    if (!ids.length) return null;
    filter._id = { $in: ids.map((id) => new Types.ObjectId(id)) };
  }
  if (exclude.length) filter._id = { ...(filter._id as object ?? {}), $nin: exclude.map((id) => new Types.ObjectId(id)) };
  return filter;
}

/**
 * Who gets the message. Explicit ids and names are added together with the
 * segment's people. Suspended accounts are always left out, and so is the
 * sending admin unless they listed themselves.
 */
export async function resolveRecipients(
  input: RecipientsInput & { everyone?: boolean },
  admin: Actor,
  now: Date = new Date(),
): Promise<Resolved> {
  const explicit = new Set<string>();
  for (const id of Array.isArray(input?.userIds) ? input.userIds.slice(0, ID_LIMIT) : []) {
    if (Types.ObjectId.isValid(String(id))) explicit.add(String(id));
  }
  const byName = await resolveNames(asNames(input?.names));
  byName.ids.forEach((id) => explicit.add(id));

  const or: Record<string, unknown>[] = [];
  if (explicit.size) or.push({ _id: { $in: [...explicit].map((id) => new Types.ObjectId(id)) } });
  const hasSegment = input?.segment && Object.values(input.segment).some((v) => v !== undefined && v !== '' && v !== false);
  if (input?.everyone) or.push({});
  else if (hasSegment) {
    const f = await segmentFilter(input.segment!, now);
    if (f) or.push(f);
  }

  if (!or.length) return { ids: [], names: new Map(), unmatched: byName.unmatched, ambiguous: byName.ambiguous, skippedSuspended: 0 };

  const users = await User.find(or.length === 1 ? or[0] : { $or: or }).select('_id display_name status').lean();
  const adminId = admin._id ? String(admin._id) : '';
  const ids: Types.ObjectId[] = [];
  const names = new Map<string, string>();
  let skippedSuspended = 0;
  for (const u of users as any[]) {
    const id = String(u._id);
    if (u.status === 'suspended') { skippedSuspended++; continue; }
    if (id === adminId && !explicit.has(id)) continue;
    ids.push(u._id);
    names.set(id, u.display_name ?? '');
  }
  return { ids, names, unmatched: byName.unmatched, ambiguous: byName.ambiguous, skippedSuspended };
}

async function languagesOf(ids: Types.ObjectId[]): Promise<Record<string, number>> {
  const rows = await NotificationSettings.find({ userId: { $in: ids } }).select('userId language').lean();
  const out: Record<string, number> = { en: 0, fr: 0, sw: 0 };
  const known = new Set<string>();
  for (const r of rows as any[]) {
    known.add(String(r.userId));
    const l = LOCALES.includes(r.language) ? r.language : 'en';
    out[l]++;
  }
  out.en += ids.filter((id) => !known.has(String(id))).length;
  return out;
}

async function sentToday(admin: Actor, now: Date): Promise<number> {
  if (!admin._id) return 0;
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const rows = await AdminAction.aggregate<{ n: number }>([
    { $match: { admin: new Types.ObjectId(String(admin._id)), action: 'notification.send_batch', createdAt: { $gte: dayStart } } },
    { $group: { _id: null, n: { $sum: { $ifNull: ['$details.count', 0] } } } },
  ]);
  return rows[0]?.n ?? 0;
}

/** Who would get it: count, a sample of names, names that did not match, and languages. */
export async function previewRecipients(admin: Actor, body: any, now: Date = new Date()) {
  const r = await resolveRecipients(body?.recipients ?? {}, admin, now);
  const limits = entitlements(admin).adminSend;
  return {
    count: r.ids.length,
    sample: r.ids.slice(0, 10).map((id) => r.names.get(String(id)) || String(id)),
    unmatched: r.unmatched,
    ambiguous: r.ambiguous,
    skippedSuspended: r.skippedSuspended,
    byLanguage: await languagesOf(r.ids),
    limits: { ...limits, remainingToday: Math.max(0, limits.perDay - (await sentToday(admin, now))) },
  };
}

// ─── Sending ──────────────────────────────────────────────────────────────────

const SEND_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const LOCK_MS = 2 * 60_000;
const INLINE_BUDGET_MS = 6_000;

function parseChannels(v: unknown): SendChannel[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  const out = new Set<SendChannel>(['inbox']); // the inbox is always included
  for (const c of list) if ((SEND_CHANNELS as readonly string[]).includes(c)) out.add(c as SendChannel);
  return [...out];
}

const summary = (row: IAdminSend | any) => ({ sendId: row.sendId, accepted: row.total, status: row.status });

/** Deliver from the cursor until done or the deadline. Safe to run twice: each person's alert has one dedupe key. */
export async function processSend(sendId: string, deadline: number, now: Date = new Date()) {
  const claimed = await AdminSend.findOneAndUpdate(
    { sendId, status: 'pending', $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lt: now } }] },
    { $set: { lockedUntil: new Date(Date.now() + LOCK_MS) } },
    { new: true },
  ).lean<IAdminSend & { lockedUntil?: Date }>();
  if (!claimed) return null;

  const counts = { ...claimed.counts };
  let cursor = claimed.cursor;
  let suspendedNow = 0;
  const key = `admin:${claimed.sendId}`;
  try {
    while (cursor < claimed.total && Date.now() < deadline) {
      const chunk = claimed.recipients.slice(cursor, cursor + CHUNK_SIZE);
      const people = await User.find({ _id: { $in: chunk } }).select('_id display_name status').lean();
      const byId = new Map((people as any[]).map((p) => [String(p._id), p]));
      let i = 0;
      for (; i < chunk.length && Date.now() < deadline; i++) {
        const person = byId.get(String(chunk[i]));
        if (!person || person.status === 'suspended') { suspendedNow++; continue; }
        try {
          const outcome = await routeAlert({
            userId: String(chunk[i]),
            type: claimed.class,
            dedupeKey: key,
            url: appUrl(claimed.path),
            content: (locale) => renderFor(claimed.message, locale, person.display_name ?? ''),
            push: claimed.channels.includes('push') ? 'auto' : 'never',
            email: claimed.channels.includes('email') ? 'now' : 'none',
            immediate: claimed.immediate,
          }, now);
          if (outcome.status === 'created') counts.created++;
          else if (outcome.status === 'disabled') counts.disabled++;
          else counts.duplicate++;
        } catch (err) {
          counts.failed++;
          logger.error(`[AdminSend] ${claimed.sendId}: one recipient failed:`, err);
        }
      }
      cursor += i;
      await AdminSend.updateOne({ sendId }, { $set: { cursor, counts }, $inc: { skippedSuspended: suspendedNow } });
      suspendedNow = 0;
    }
    const done = cursor >= claimed.total;
    await AdminSend.updateOne(
      { sendId },
      { $set: { ...(done ? { status: 'done', finishedAt: new Date() } : {}) }, $unset: { lockedUntil: 1 } },
    );
    return { sendId, cursor, total: claimed.total, done };
  } catch (err: any) {
    await AdminSend.updateOne({ sendId }, { $set: { cursor, counts, lastError: String(err?.message ?? err).slice(0, 300) }, $unset: { lockedUntil: 1 } });
    throw err;
  }
}

async function audit(admin: Actor, action: AdminActionType, targetType: string, targetId: string | undefined, details: Record<string, unknown>) {
  try {
    await AdminAction.create({ admin: admin._id, admin_name: admin.display_name, action, target_type: targetType, target_id: targetId, details });
  } catch (err) {
    logger.error('[AdminSend] Failed to write audit log:', err);
  }
}

interface AcceptOptions {
  kind: IAdminSend['kind'];
  recipients: RecipientsInput & { everyone?: boolean };
  sendClass: SendClass;
  channels: SendChannel[];
  message: IAdminSend['message'];
  path: string;
  sendId: string;
  immediate?: boolean;
  confirmCount?: unknown;
  audit: { action: AdminActionType; targetType: string; targetId?: string };
}

async function accept(admin: Actor, o: AcceptOptions, now: Date) {
  const existing = await AdminSend.findOne({ sendId: o.sendId }).select('sendId total status').lean();
  if (existing) return summary(existing); // a second click on Send

  const r = await resolveRecipients(o.recipients, admin, now);
  if (!r.ids.length) throw new SendError('Nobody matches these recipients', 400, 'no_recipients', { unmatched: r.unmatched, ambiguous: r.ambiguous });

  if (o.kind === 'send') {
    const limits = entitlements(admin).adminSend;
    if (r.ids.length > limits.perMessage) {
      throw new SendError(`At most ${limits.perMessage} recipients per message (this one has ${r.ids.length})`, 400, 'over_message_cap');
    }
    const today = await sentToday(admin, now);
    if (today + r.ids.length > limits.perDay) {
      throw new SendError(`Daily limit of ${limits.perDay} recipients reached (${today} sent today)`, 400, 'over_daily_cap');
    }
    if (r.ids.length > limits.confirmAbove && Number(o.confirmCount) !== r.ids.length) {
      throw new SendError(`Type the number of recipients (${r.ids.length}) to confirm`, 400, 'confirm_required', { count: r.ids.length });
    }
  }

  let row: IAdminSend;
  try {
    row = await AdminSend.create({
      sendId: o.sendId,
      admin: admin._id,
      adminName: admin.display_name,
      kind: o.kind,
      class: o.sendClass,
      channels: o.channels,
      message: o.message,
      path: o.path,
      immediate: !!o.immediate,
      recipients: r.ids,
      total: r.ids.length,
      skippedSuspended: r.skippedSuspended,
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      const again = await AdminSend.findOne({ sendId: o.sendId }).select('sendId total status').lean();
      if (again) return summary(again);
    }
    throw err;
  }

  await audit(admin, o.audit.action, o.audit.targetType, o.audit.targetId, {
    sendId: o.sendId, class: o.sendClass, channel: o.channels.join('+'), count: r.ids.length, title: o.message.en.title,
  });

  try {
    await processSend(o.sendId, Date.now() + INLINE_BUDGET_MS, now);
  } catch (err) {
    logger.error(`[AdminSend] ${o.sendId}: inline delivery stopped; the admin-sends job continues it:`, err);
  }
  const fresh = await AdminSend.findOne({ sendId: o.sendId }).select('sendId total status').lean();
  return summary(fresh ?? row);
}

/** POST /admin/notifications/send */
export async function sendToUsers(admin: Actor, body: any, now: Date = new Date()) {
  const sendId = String(body?.sendId ?? '');
  if (!SEND_ID_RE.test(sendId)) throw new SendError('sendId is required (letters, digits and dashes)');
  const sendClass: SendClass = body?.class === 'system' ? 'system' : 'announcement';
  const { message, path } = parseSendMessage(body?.message, body?.path);
  return accept(admin, {
    kind: 'send',
    recipients: body?.recipients ?? {},
    sendClass,
    channels: parseChannels(body?.channels),
    message,
    path,
    sendId,
    confirmCount: body?.confirmCount,
    audit: { action: 'notification.send_batch', targetType: 'topic', targetId: sendId },
  }, now);
}

/** The one-user path (Notify from a user's page): a system message with every channel, as before. */
export async function sendToOne(admin: Actor, userId: string, body: any, now: Date = new Date()) {
  if (!Types.ObjectId.isValid(userId)) throw new SendError('Invalid user id');
  const { message, path } = parseSendMessage(body?.message ?? { en: { title: body?.title, body: body?.body } }, body?.path);
  return accept(admin, {
    kind: 'single',
    recipients: { userIds: [userId] },
    sendClass: 'system',
    channels: ['inbox', 'push', 'email'],
    message,
    path,
    sendId: `single-${now.getTime()}-${new Types.ObjectId().toString().slice(-8)}`,
    immediate: true,
    audit: { action: 'notification.send', targetType: 'user', targetId: userId },
  }, now);
}

export const SERVICE_MESSAGE_CONFIRM = 'SERVICE MESSAGE';

/**
 * Everyone active. An announcement by default (people's settings apply); a
 * mandatory system message only when the admin ticks "service message" and
 * types SERVICE MESSAGE. Inbox and push, no email, as broadcasts always were.
 */
export async function broadcastToAll(admin: Actor, body: any, now: Date = new Date()) {
  const service = body?.serviceMessage === true;
  if (service && String(body?.confirm ?? '').trim().toUpperCase() !== SERVICE_MESSAGE_CONFIRM) {
    throw new SendError(`Type ${SERVICE_MESSAGE_CONFIRM} to send a message people cannot switch off`, 400, 'confirm_required');
  }
  const { message, path } = parseSendMessage(body?.message ?? { en: { title: body?.title, body: body?.body } }, body?.path);
  const sendId = SEND_ID_RE.test(String(body?.sendId ?? '')) ? String(body.sendId) : `broadcast-${now.getTime()}`;
  return accept(admin, {
    kind: 'broadcast',
    recipients: { everyone: true },
    sendClass: service ? 'system' : 'announcement',
    channels: ['inbox', 'push'],
    message,
    path,
    sendId,
    audit: { action: 'notification.broadcast', targetType: 'topic', targetId: 'all-users' },
  }, now);
}

/** The admin-sends job: finish sends the request did not complete. Stale ones (over a day) are marked failed. */
export async function runPendingSends(now: Date = new Date(), budgetMs = 6_000) {
  const deadline = Date.now() + budgetMs;
  const stale = await AdminSend.updateMany(
    { status: 'pending', createdAt: { $lt: new Date(now.getTime() - 86_400_000) } },
    { $set: { status: 'failed', lastError: 'Not finished within a day', finishedAt: now } },
  );
  const pending = await AdminSend.find({ status: 'pending' }).sort({ createdAt: 1 }).limit(5).select('sendId').lean();
  let worked = 0;
  for (const p of pending) {
    if (Date.now() >= deadline) break;
    const r = await processSend(p.sendId, deadline, now);
    if (r) worked++;
  }
  return { pending: pending.length, worked, markedFailed: stale.modifiedCount ?? 0 };
}

// ─── History and delivery report ──────────────────────────────────────────────

export async function listSends(query: Record<string, unknown>) {
  const page = Math.max(1, parseInt(String(query.page ?? '1'), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(query.limit ?? '20'), 10) || 20));
  const [items, total] = await Promise.all([
    AdminSend.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
      .select('-recipients -message.fr -message.sw').lean(),
    AdminSend.countDocuments(),
  ]);
  return { items, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) };
}

type Grouped = { _id: string | null; n: number };
const toMap = (rows: Grouped[]) => Object.fromEntries(rows.map((r) => [r._id ?? 'unknown', r.n]));

/** What happened to a send, from the notification rows it created. */
export async function sendReport(sendId: string) {
  const row = await AdminSend.findOne({ sendId }).select('-recipients').lean<IAdminSend>();
  if (!row) throw new SendError('Send not found', 404);
  const match = { dedupeKey: `admin:${sendId}` };
  const [push, email, opened] = await Promise.all([
    Notification.aggregate<Grouped>([{ $match: match }, { $group: { _id: '$push.status', n: { $sum: 1 } } }]),
    Notification.aggregate<Grouped>([{ $match: match }, { $group: { _id: '$email.status', n: { $sum: 1 } } }]),
    Notification.countDocuments({ ...match, openedAt: { $exists: true } }),
  ]);
  const pushMap = toMap(push);
  const inbox = Object.values(pushMap).reduce((s, n) => s + n, 0);
  return {
    sendId,
    kind: row.kind,
    class: row.class,
    channels: row.channels,
    title: row.message?.en?.title,
    admin: row.adminName,
    status: row.status,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt ?? null,
    recipients: row.total,
    processed: row.cursor,
    inbox,
    push: {
      sent: pushMap.sent ?? 0, no_device: pushMap.no_device ?? 0, held: pushMap.held ?? 0,
      capped: pushMap.capped ?? 0, off: pushMap.off ?? 0, failed: pushMap.failed ?? 0, skipped: pushMap.skipped ?? 0,
    },
    email: toMap(email),
    opened,
    openRate: inbox ? Number((opened / inbox).toFixed(3)) : 0,
    skippedBySettings: row.counts?.disabled ?? 0,
    skippedSuspended: row.skippedSuspended ?? 0,
    failed: row.counts?.failed ?? 0,
  };
}
