// src/services/admin/postcodeReview.service.ts
// Nigerian listings whose postcode needs a look, and the two fixes: re-run the
// NIPOST check from the stored pin, or set the postcode by hand. Review pages
// only ever see the masked public code and distances, never the full code or
// the pin.
import { Types } from 'mongoose';
import Property from '../../models/property';
import { AdminAction, AdminActionType } from '../../models/adminAction';
import { buildPropertyPostcode, publicPostcode, validate } from '../../postcode/service';
import { parsePostcode } from '../../postcode/format';
import { entitlements } from '../entitlements';
import { refreshFingerprint } from '../duplicates/duplicates.service';
import { geoMatch, parseGeo } from './geo.service';
import AppError from '../../utils/errors';
import logger from '../../config/loggingConfig';

interface Actor { _id?: unknown; display_name: string; plan?: string | null }

export const POSTCODE_REASONS = ['unverified', 'low_confidence', 'not_found', 'never_checked'] as const;
export type PostcodeReason = typeof POSTCODE_REASONS[number];

/** Why a Nigerian listing is on the postcode review list. */
export function reasonFilter(reason: PostcodeReason): Record<string, unknown> {
  const ng = { country: 'NG' };
  switch (reason) {
    case 'unverified':
      return { ...ng, 'postcode.public_code': { $exists: true, $nin: [null, ''] }, 'postcode.verified': { $ne: true } };
    case 'low_confidence':
      return { ...ng, 'postcode.confidence': 'low' };
    case 'not_found':
      return { ...ng, 'postcode.checked_at': { $exists: true }, 'postcode.public_code': { $in: [null, ''] } };
    case 'never_checked':
      return { ...ng, 'postcode.checked_at': { $exists: false } };
  }
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const masked = (code?: string | null) => (code ? publicPostcode(code) : null);

async function audit(admin: Actor, action: AdminActionType, targetId: string, details: Record<string, unknown>) {
  try {
    await AdminAction.create({ admin: admin._id, admin_name: admin.display_name, action, target_type: 'property', target_id: targetId, details });
  } catch (err) {
    logger.error('[Postcode review] Failed to write audit log:', err);
  }
}

/** GET /admin/postcode/review?reason=&region=&subregion=&district=&q=&page= */
export async function listPostcodeReview(query: Record<string, unknown>) {
  const reason: PostcodeReason = POSTCODE_REASONS.includes(query.reason as PostcodeReason) ? (query.reason as PostcodeReason) : 'unverified';
  const page = Math.max(1, parseInt(String(query.page ?? '1'), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(query.limit ?? '25'), 10) || 25));
  // WP5 geography; "district" is the one District / area level (pc:… or pl:…).
  const geo = parseGeo({ ...query, country: 'NG', area: query.district ?? query.area });
  const filter: Record<string, unknown> = { ...geoMatch(geo), ...reasonFilter(reason) };
  if (typeof query.q === 'string' && query.q.trim()) {
    const rx = new RegExp(escapeRegex(query.q.trim().slice(0, 100)), 'i');
    filter.$or = [{ title: rx }, { address: rx }, { username: rx }];
  }

  const [rows, total, counts] = await Promise.all([
    Property.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
      .select('title address username user status place postcode.public_code postcode.confidence postcode.distance_m postcode.verified postcode.checked_at postcode.source createdAt')
      .lean(),
    Property.countDocuments(filter),
    Promise.all(POSTCODE_REASONS.map(async (r) => [r, await Property.countDocuments({ ...geoMatch(geo), ...reasonFilter(r) })] as const)),
  ]);
  const items = (rows as any[]).map((p) => ({
    _id: String(p._id), title: p.title, address: p.address, username: p.username, user: p.user ? String(p.user) : null,
    status: p.status, place: { region: p.place?.region ?? null, subregion: p.place?.subregion ?? null, area: p.place?.area ?? null },
    public_code: p.postcode?.public_code ?? null, confidence: p.postcode?.confidence ?? null,
    distanceM: typeof p.postcode?.distance_m === 'number' ? Math.round(p.postcode.distance_m) : null,
    verified: !!p.postcode?.verified, source: p.postcode?.source ?? null, checked_at: p.postcode?.checked_at ?? null,
    createdAt: p.createdAt,
  }));
  return { reason, counts: Object.fromEntries(counts), items, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) };
}

/** Rechecks used today by all admins, and what is left of the daily allowance. */
export async function recheckBudget(admin: Actor, now: Date = new Date()) {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const used = await AdminAction.countDocuments({ action: 'property.postcode_recheck', createdAt: { $gte: dayStart } });
  const perDay = entitlements(admin).postcodeRechecksPerDay;
  return { used, perDay, remaining: Math.max(0, perDay - used) };
}

/** Re-run the NIPOST check from the listing's stored pin. Audited; counted against the daily allowance. */
export async function recheckPostcode(admin: Actor, id: string, now: Date = new Date()) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('Property not found', 404);
  const budget = await recheckBudget(admin, now);
  if (budget.remaining <= 0) throw new AppError(`Daily recheck limit reached (${budget.perDay})`, 429);

  const p = await Property.findById(id).select('country map_location +postcode.code postcode.public_code postcode.verified').lean<any>();
  if (!p) throw new AppError('Property not found', 404);
  if (p.country !== 'NG') throw new AppError('Postcodes exist for Nigerian listings only', 400);
  const [lng, lat] = p.map_location?.coordinates ?? [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) throw new AppError('This listing has no pin to check', 400);

  const before = masked(p.postcode?.code);
  const result = await buildPropertyPostcode({ country: 'NG', lat, lng });
  await Property.updateOne({ _id: p._id }, { $set: { postcode: { ...result, source: 'nipost' } } });
  await refreshFingerprint(p._id).catch(() => undefined);
  const after = masked(result.code);
  await audit(admin, 'property.postcode_recheck', id, { before, after, verified: !!result.verified, found: !!result.code });
  return {
    id, before, after, verified: !!result.verified, confidence: result.confidence ?? null,
    distanceM: typeof result.distance_m === 'number' ? Math.round(result.distance_m) : null,
    checked: !!result.checked_at, remainingToday: budget.remaining - 1,
  };
}

/** Recheck up to 25 listings in one request (stops at the daily allowance). */
export async function recheckMany(admin: Actor, ids: unknown, now: Date = new Date()) {
  const list = Array.isArray(ids) ? [...new Set(ids.map(String))] : [];
  if (!list.length) throw new AppError('ids are required', 400);
  if (list.length > 25) throw new AppError('At most 25 listings per request', 400);
  const results: Record<string, unknown>[] = [];
  for (const id of list) {
    try {
      results.push({ ok: true, ...(await recheckPostcode(admin, id, now)) });
    } catch (err: any) {
      results.push({ id, ok: false, error: err?.message ?? 'Failed' });
      if (err instanceof AppError && err.statusCode === 429) break;
    }
  }
  return { results, ...(await recheckBudget(admin, now)) };
}

/**
 * Set a listing's postcode by hand. The code must exist (NIPOST validator) and
 * is then trusted: verified, source "admin". Audited with old and new masked
 * codes; the owner is not notified.
 */
export async function overridePostcode(admin: Actor, id: string, code: unknown, now: Date = new Date()) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('Property not found', 404);
  const parsed = typeof code === 'string' ? parsePostcode(code) : null;
  if (!parsed) throw new AppError('Enter a full postcode, e.g. LA-11-U34-ZR-63', 400);
  const p = await Property.findById(id).select('country +postcode.code').lean<any>();
  if (!p) throw new AppError('Property not found', 404);
  if (p.country !== 'NG') throw new AppError('Postcodes exist for Nigerian listings only', 400);

  let valid = false;
  try {
    valid = (await validate(parsed.postcode)).value.valid;
  } catch (err) {
    logger.error('[Postcode review] Validator unavailable:', err);
    throw new AppError('The postcode service is unavailable; try again later', 503);
  }
  if (!valid) throw new AppError('NIPOST does not know this postcode', 400);

  const before = masked(p.postcode?.code);
  await Property.updateOne({ _id: p._id }, {
    $set: {
      postcode: {
        code: parsed.postcode, public_code: publicPostcode(parsed.postcode), segments: parsed.segments,
        verified: true, source: 'admin', checked_at: now,
      },
    },
  });
  await refreshFingerprint(p._id).catch(() => undefined);
  const after = masked(parsed.postcode);
  await audit(admin, 'property.postcode_override', id, { before, after });
  return { id, before, after, verified: true, source: 'admin' };
}
