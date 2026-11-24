// src/middlewares/rateLimit.ts
// Small per-user (or per-IP) limiter, the same approach as the postcode router:
// per process, which is enough to stop one client hammering a paid lookup.
import { NextFunction, Request, RequestHandler, Response } from 'express';

export function rateLimit(
  max: number,
  windowMs = 60_000,
  /** Only count requests this returns true for (default: all). */
  applies: (req: Request) => boolean = () => true,
): RequestHandler {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    if (!applies(req)) return next();
    const now = Date.now();
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    const key = req.currentUser?._id?.toString() ?? req.ip ?? 'anon';
    const cur = hits.get(key);
    const h = cur && cur.reset > now ? cur : { n: 0, reset: now + windowMs };
    h.n += 1;
    hits.set(key, h);
    if (h.n > max) {
      res.setHeader('Retry-After', Math.ceil((h.reset - now) / 1000));
      return res.status(429).json({ success: false, message: 'Too many requests' });
    }
    next();
  };
}
