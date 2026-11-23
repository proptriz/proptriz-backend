// src/services/admin/geo.service.ts
// Geography filter for the admin dashboard: Country > State/Region >
// LGA/Subregion > "District / area". The last level is the postcode district
// for Nigerian listings that have one ("pc:LA-11-U34") and the place's area
// name otherwise ("pl:lekki"). Names are compared the way saved-search keys
// are (trimmed, lower case, single spaces; see locationKeys.ts), so "Lagos"
// and " lagos " are one option.
import Property from "../../models/property";
import { parsePrefix } from "../../postcode/format";
import { normalizePlaceName } from "../locationKeys";

export interface GeoFilter {
  country?: string;
  region?: string;
  subregion?: string;
  /** "pc:LA-11-U34" (Nigerian postcode district) or "pl:<area name>" (or a bare area name). */
  area?: string;
}

export type GeoLevel = "country" | "region" | "subregion" | "area";

export interface GeoOption {
  value: string;
  label: string;
  count: number;
}

const text = (v: unknown, max = 120) => {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
};

/** Reads country/region/subregion/area from a query. Levels must be contiguous; null when none is set. */
export function parseGeo(query: Record<string, unknown>): GeoFilter | null {
  const country = text(query.country);
  if (!country || !/^[A-Za-z]{2}$/.test(country)) return null;
  const geo: GeoFilter = { country: country.toUpperCase() };
  const region = text(query.region);
  if (!region) return geo;
  geo.region = region;
  const subregion = text(query.subregion);
  if (!subregion) return geo;
  geo.subregion = subregion;
  const area = text(query.area);
  if (area) geo.area = area;
  return geo;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Matches a stored name equal to `name` after normalisation (case, outer and repeated spaces). */
export function nameRegex(name: string): RegExp {
  const words = normalizePlaceName(name).split(" ").map(escapeRegex);
  return new RegExp(`^\\s*${words.join("\\s+")}\\s*$`, "i");
}

/** Postcode district segments for "pc:LA-11-U34", or null if it is not one. */
export function districtSegments(value: string): { state: string; lga: string; district: string } | null {
  if (!value.startsWith("pc:")) return null;
  const parts = parsePrefix(value.slice(3));
  return parts?.state && parts.lga && parts.district ? { state: parts.state, lga: parts.lga, district: parts.district } : null;
}

/** Mongo filter on Property for a geography; {} for none. */
export function geoMatch(geo: GeoFilter | null | undefined): Record<string, unknown> {
  if (!geo?.country) return {};
  const m: Record<string, unknown> = { country: geo.country };
  if (geo.region) m["place.region"] = nameRegex(geo.region);
  if (geo.subregion) m["place.subregion"] = nameRegex(geo.subregion);
  if (geo.area) {
    const seg = districtSegments(geo.area);
    if (seg) {
      m["postcode.segments.state"] = seg.state;
      m["postcode.segments.lga"] = seg.lga;
      m["postcode.segments.district"] = seg.district;
    } else {
      m["place.area"] = nameRegex(geo.area.startsWith("pl:") ? geo.area.slice(3) : geo.area);
    }
  }
  return m;
}

/** Listings in an area, as ids (for contacts and reviews). */
export const listingIdsIn = (geo: GeoFilter) => Property.find(geoMatch(geo)).distinct("_id");
/** People with at least one listing in an area. */
export const listingOwnersIn = (geo: GeoFilter) => Property.find(geoMatch(geo)).distinct("user");

// ─── Options for the next level, with counts ─────────────────────────────────

const CACHE_TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; value: unknown }>();
/** Tests only. */
export const clearGeoCache = () => cache.clear();

/**
 * Group by a name, merging spellings that normalise the same (normalizePlaceName,
 * the same rule as saved-search keys). The label is the spelling used most.
 * Mongo counts each exact spelling; the merge happens here because the
 * aggregation language cannot collapse repeated spaces.
 */
async function namedGroups(match: Record<string, unknown>, field: string, prefix = ""): Promise<GeoOption[]> {
  const rows = await Property.aggregate<{ _id: string; n: number }>([
    { $match: { ...match, [field]: { $exists: true, $nin: [null, ""] } } },
    { $group: { _id: `$${field}`, n: { $sum: 1 } } },
    { $sort: { n: -1 } },
    { $limit: 2000 },
  ]);
  const merged = new Map<string, { label: string; top: number; count: number }>();
  for (const r of rows) {
    const key = normalizePlaceName(String(r._id));
    if (!key) continue;
    const m = merged.get(key);
    if (!m) merged.set(key, { label: String(r._id).trim().replace(/\s+/g, " "), top: r.n, count: r.n });
    else {
      m.count += r.n;
      if (r.n > m.top) { m.top = r.n; m.label = String(r._id).trim().replace(/\s+/g, " "); }
    }
  }
  return [...merged.entries()]
    .map(([key, m]) => ({ value: `${prefix}${key}`, label: m.label, count: m.count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
    .slice(0, 300);
}

async function computeOptions(parent: GeoFilter): Promise<{ level: GeoLevel; options: GeoOption[] }> {
  if (!parent.country) {
    const rows = await Property.aggregate<{ _id: string; label: string | null; count: number }>([
      { $match: { country: { $exists: true, $nin: [null, ""] } } },
      { $group: { _id: { $toUpper: "$country" }, label: { $max: "$place.country_name" }, count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
    ]);
    return { level: "country", options: rows.map((r) => ({ value: r._id, label: r.label || r._id, count: r.count })) };
  }
  const base = geoMatch(parent);
  if (!parent.region) return { level: "region", options: await namedGroups(base, "place.region") };
  if (!parent.subregion) return { level: "subregion", options: await namedGroups(base, "place.subregion") };

  // District / area: postcode districts where the listing has one (Nigeria), area names for the rest.
  const districts = parent.country === "NG"
    ? await Property.aggregate<{ _id: { s: string; l: string; d: string }; area: string | null; count: number }>([
        { $match: { ...base, "postcode.segments.district": { $exists: true, $nin: [null, ""] } } },
        { $group: {
          _id: { s: "$postcode.segments.state", l: "$postcode.segments.lga", d: "$postcode.segments.district", a: "$place.area" },
          n: { $sum: 1 },
        } },
        { $sort: { n: -1 } },
        { $group: { _id: { s: "$_id.s", l: "$_id.l", d: "$_id.d" }, area: { $first: "$_id.a" }, count: { $sum: "$n" } } },
        { $sort: { count: -1 } },
        { $limit: 300 },
      ])
    : [];
  const withoutDistrict = parent.country === "NG"
    ? { ...base, $or: [{ "postcode.segments.district": { $exists: false } }, { "postcode.segments.district": { $in: [null, ""] } }] }
    : base;
  const areas = await namedGroups(withoutDistrict, "place.area", "pl:");

  const options: GeoOption[] = [
    ...districts.map((r) => ({
      value: `pc:${r._id.s}-${r._id.l}-${r._id.d}`,
      label: r.area ? `${r._id.d} · ${String(r.area).trim().replace(/\s+/g, " ")}` : r._id.d,
      count: r.count,
    })),
    ...areas,
  ].sort((a, b) => b.count - a.count);
  return { level: "area", options };
}

/** The next level below `parent`, with listing counts (any status). Cached for 5 minutes. */
export async function geoOptions(query: Record<string, unknown>, now: number = Date.now()) {
  const parent: GeoFilter = parseGeo(query) ?? {};
  delete parent.area; // options stop at the area level
  const key = JSON.stringify([parent.country, parent.region && normalizePlaceName(parent.region), parent.subregion && normalizePlaceName(parent.subregion)]);
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.value as { parent: GeoFilter; level: GeoLevel; options: GeoOption[] };

  const value = { parent, ...(await computeOptions(parent)) };
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: now, value });
  return value;
}
