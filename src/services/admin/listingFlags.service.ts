// src/services/admin/listingFlags.service.ts
// The admin review queue (/admin/review): possible duplicates now, postcode,
// mismatch and price-outlier flags later (WP8). Every action is audited.
import { Types } from 'mongoose';
import Property from '../../models/property';
import { FLAG_KINDS, FlagKind, IListingFlag, ListingFlag, RESOLVED_FLAG_DAYS } from '../../models/listingFlag';
import { AdminAction, AdminActionType } from '../../models/adminAction';
import { PropertyStatusEnum } from '../../models/enums/PropertyStatusEnum';
import { notifyListingStatusChanged } from '../moderationNotices.service';
import { distanceMeters } from '../duplicates/signals';
import AppError from '../../utils/errors';
import logger from '../../config/loggingConfig';

interface Actor { _id?: unknown; display_name: string }

const SUMMARY_FIELDS = 'title banner price currency listed_for period category status user username createdAt map_location';

async function audit(admin: Actor, action: AdminActionType, targetId: string, details: Record<string, unknown>) {
  try {
    await AdminAction.create({ admin: admin._id, admin_name: admin.display_name, action, target_type: 'property', target_id: targetId, details });
  } catch (err) {
    logger.error('[Flags] Failed to write audit log:', err);
  }
}

/** A listing as the review page shows it. Never the postcode or the pin. */
const summarize = (p: any) => p && ({
  _id: String(p._id), title: p.title, banner: p.banner ?? '', price: p.price, currency: p.currency,
  listed_for: p.listed_for, period: p.period ?? null, category: p.category, status: p.status,
  user: p.user ? String(p.user) : null, username: p.username, createdAt: p.createdAt,
});

export async function listFlags(query: Record<string, unknown>) {
  const page = Math.max(1, parseInt(String(query.page ?? '1'), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(query.limit ?? '20'), 10) || 20));
  const filter: Record<string, unknown> = {};
  filter.kind = FLAG_KINDS.includes(query.kind as FlagKind) ? query.kind : 'duplicate';
  filter.status = ['open', 'dismissed', 'actioned'].includes(String(query.status)) ? query.status : 'open';

  const [flags, total] = await Promise.all([
    ListingFlag.find(filter).sort({ score: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean<IListingFlag[]>(),
    ListingFlag.countDocuments(filter),
  ]);
  const ids = [...new Set(flags.flatMap((f) => [f.property, f.otherProperty].filter(Boolean).map(String)))];
  const listings = await Property.find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } }).select(SUMMARY_FIELDS).lean();
  const byId = new Map((listings as any[]).map((l) => [String(l._id), l]));

  const items = flags.map((f) => {
    const a = byId.get(String(f.property));
    const b = f.otherProperty ? byId.get(String(f.otherProperty)) : undefined;
    // Only the derived distance leaves the server, never the coordinates.
    const { distanceM: _stored, ...signals } = (f.signals ?? {}) as Record<string, unknown>;
    return {
      _id: String(f._id), kind: f.kind, status: f.status, score: f.score, createdAt: f.createdAt, note: f.note ?? null,
      signals, distanceM: a && b ? distanceMeters(a, b) : (_stored ?? null),
      property: summarize(a), otherProperty: summarize(b),
    };
  });
  return { items, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) };
}

async function openFlag(id: string, kind?: FlagKind) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('Flag not found', 404);
  const flag = await ListingFlag.findById(id).lean<IListingFlag>();
  if (!flag) throw new AppError('Flag not found', 404);
  if (kind && flag.kind !== kind) throw new AppError(`This action is for ${kind} flags`, 400);
  if (flag.status !== 'open') throw new AppError('This flag was already resolved', 409);
  return flag;
}

const resolved = (admin: Actor, status: 'dismissed' | 'actioned', note?: string) => {
  const now = new Date();
  return {
    $set: {
      status, resolvedBy: admin._id, resolvedByName: admin.display_name, resolvedAt: now,
      expiresAt: new Date(now.getTime() + RESOLVED_FLAG_DAYS * 86_400_000), ...(note ? { note } : {}),
    },
  };
};

const reasonText = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : fallback);

/** Hide the newer listing of a duplicate pair (status unavailable) and tell its owner why. */
export async function hideNewer(admin: Actor, flagId: string, body: any) {
  const flag = await openFlag(flagId, 'duplicate');
  const pair = await Property.find({ _id: { $in: [flag.property, flag.otherProperty].filter(Boolean) } })
    .select('title status user createdAt').lean();
  if (!pair.length) throw new AppError('Both listings are gone', 404);
  const newer = [...pair].sort((x: any, y: any) => +new Date(y.createdAt) - +new Date(x.createdAt))[0] as any;
  const older = pair.find((p: any) => String(p._id) !== String(newer._id)) as any;
  const reason = reasonText(body?.reason, 'It looks like a duplicate of another listing');

  await Property.updateOne({ _id: newer._id }, { $set: { status: PropertyStatusEnum.unavailable } });
  await ListingFlag.updateOne({ _id: flag._id }, resolved(admin, 'actioned', reason));
  await audit(admin, 'property.duplicate_hide', String(newer._id), {
    flag: String(flag._id), from: newer.status, kept: older ? String(older._id) : null, reason,
  });
  if (newer.user) {
    await notifyListingStatusChanged(String(newer.user), { id: String(newer._id), title: newer.title }, String(newer.status), 'unavailable', new Date(), reason);
  }
  return { hidden: String(newer._id), kept: older ? String(older._id) : null };
}

/** Both are genuine (e.g. two units in one building): close the flag; the pair is never flagged again. */
export async function keepBoth(admin: Actor, flagId: string, body: any) {
  const flag = await openFlag(flagId, 'duplicate');
  const note = reasonText(body?.note, 'Kept both');
  await ListingFlag.updateOne({ _id: flag._id }, resolved(admin, 'dismissed', note));
  await audit(admin, 'property.duplicate_keep', String(flag.property), { flag: String(flag._id), other: String(flag.otherProperty ?? ''), note });
  return { kept: true };
}

/** Close a non-duplicate flag (postcode, mismatch, price outlier) without acting on the listing. */
export async function dismissFlag(admin: Actor, flagId: string, body: any) {
  const flag = await openFlag(flagId);
  if (flag.kind === 'duplicate') throw new AppError('Use hide or keep for duplicates', 400);
  const note = reasonText(body?.note, 'Dismissed');
  await ListingFlag.updateOne({ _id: flag._id }, resolved(admin, 'dismissed', note));
  await audit(admin, 'listing_flag.dismiss', String(flag.property), { flag: String(flag._id), kind: flag.kind, note });
  return { dismissed: true };
}
