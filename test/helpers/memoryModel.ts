// A tiny in-memory stand-in for a Mongoose model, for tests without a Mongo
// server. Filters ($match, find, countDocuments) are evaluated with sift; the
// aggregation stages the admin stats use ($match, $group, $sort, $limit) and
// the expressions in them ($toLower, $toUpper, $trim, $ifNull, $sum, $first,
// $max, $avg, $dateToString) are evaluated here.
import sift from 'sift';
import { Types } from 'mongoose';

type Row = Record<string, any>;

const get = (row: Row, path: string) => path.split('.').reduce((v: any, k) => (v == null ? undefined : v[k]), row);

/** ObjectIds become strings so sift compares them by value. */
export const plain = (v: any): any =>
  v instanceof Types.ObjectId ? String(v)
    : v instanceof RegExp || v instanceof Date ? v
      : Array.isArray(v) ? v.map(plain)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v;

export const matches = (filter: Row) => {
  const test = sift(plain(filter));
  return (row: Row) => test(plain(row));
};

function evalExpr(expr: any, row: Row): any {
  if (typeof expr === 'string') return expr.startsWith('$') ? get(row, expr.slice(1)) : expr;
  if (expr == null || typeof expr !== 'object' || expr instanceof Date) return expr;
  if (Array.isArray(expr)) return expr.map((e) => evalExpr(e, row));
  if ('$toLower' in expr) return String(evalExpr(expr.$toLower, row) ?? '').toLowerCase();
  if ('$toUpper' in expr) return String(evalExpr(expr.$toUpper, row) ?? '').toUpperCase();
  if ('$trim' in expr) return String(evalExpr(expr.$trim.input, row) ?? '').trim();
  if ('$eq' in expr) { const [a, b] = expr.$eq; return evalExpr(a, row) === evalExpr(b, row); }
  if ('$cond' in expr) { const [c, t, f] = expr.$cond; return evalExpr(c, row) ? evalExpr(t, row) : evalExpr(f, row); }
  if ('$ifNull' in expr) { const [a, b] = expr.$ifNull; const v = evalExpr(a, row); return v == null ? evalExpr(b, row) : v; }
  if ('$dateToString' in expr) return new Date(evalExpr(expr.$dateToString.date, row)).toISOString().slice(0, 10);
  return Object.fromEntries(Object.entries(expr).map(([k, v]) => [k, evalExpr(v, row)]));
}

function group(rows: Row[], spec: Row): Row[] {
  const out = new Map<string, Row>();
  for (const row of rows) {
    const id = evalExpr(spec._id, row);
    const key = JSON.stringify(id);
    let g = out.get(key);
    if (!g) { g = { _id: id }; out.set(key, g); }
    for (const [field, acc] of Object.entries(spec)) {
      if (field === '_id') continue;
      const [op, arg] = Object.entries(acc as Row)[0];
      const v = evalExpr(arg, row);
      if (op === '$sum') g[field] = (g[field] ?? 0) + (typeof v === 'number' ? v : 0);
      else if (op === '$first') { if (!(field in g)) g[field] = v ?? null; }
      else if (op === '$max') { if (v != null && (g[field] == null || v > g[field])) g[field] = v; else g[field] ??= null; }
      else if (op === '$push') { (g[field] ??= []).push(v ?? null); }
      else if (op === '$addToSet') {
        g[field] ??= [];
        if (!g[field].some((x: any) => String(x) === String(v))) g[field].push(v);
      }
      else if (op === '$avg') { g[`__n_${field}`] = (g[`__n_${field}`] ?? 0) + 1; g[`__s_${field}`] = (g[`__s_${field}`] ?? 0) + v; g[field] = g[`__s_${field}`] / g[`__n_${field}`]; }
      else throw new Error(`memoryModel: accumulator ${op} not supported`);
    }
  }
  return [...out.values()].map((g) => Object.fromEntries(Object.entries(g).filter(([k]) => !k.startsWith('__'))));
}

function sortRows(rows: Row[], spec: Row): Row[] {
  const keys = Object.entries(spec);
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const x = get(a, k); const y = get(b, k);
      if (x === y) continue;
      return (x > y ? 1 : -1) * (dir as number);
    }
    return 0;
  });
}

export function aggregate(rows: Row[], pipeline: Row[]): Row[] {
  let out = rows.map((r) => ({ ...r }));
  for (const stage of pipeline) {
    const [op, spec] = Object.entries(stage)[0];
    if (op === '$match') out = out.filter(matches(spec));
    else if (op === '$group') out = group(out, spec);
    else if (op === '$sort') out = sortRows(out, spec);
    else if (op === '$limit') out = out.slice(0, spec);
    else throw new Error(`memoryModel: stage ${op} not supported`);
  }
  return out;
}

/** A model over `rows` with the read calls the admin stats use. */
export function memoryModel(rows: Row[]) {
  const query = (filter: Row) => {
    const hit = () => rows.filter(matches(filter));
    const q: any = {
      distinct: async (k: string) => [...new Map(hit().map((r) => [String(get(r, k)), get(r, k)])).values()],
      lean: async () => hit(),
      select: () => q, sort: () => q, skip: () => q, limit: () => q, populate: () => q,
    };
    return q;
  };
  return {
    rows,
    countDocuments: async (filter: Row = {}, opts?: { limit?: number }) => {
      const n = rows.filter(matches(filter)).length;
      return opts?.limit ? Math.min(n, opts.limit) : n;
    },
    aggregate: jest.fn(async (pipeline: Row[]) => aggregate(rows, pipeline)),
    find: (filter: Row = {}) => query(filter),
  };
}
