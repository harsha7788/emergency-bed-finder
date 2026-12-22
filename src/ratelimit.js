/** Tiny fixed-window per-IP limiter (in-memory; fine for a single instance). */
export function rateLimit(ctx, { max, windowMs = 60_000 }) {
  const hits = new Map();
  return (req, res, next) => {
    if (ctx.config.rateLimitOff) return next();
    const now = Date.now();
    const key = req.ip;
    let e = hits.get(key);
    if (!e || e.reset <= now) {
      e = { n: 0, reset: now + windowMs };
      hits.set(key, e);
    }
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
    if (++e.n > max) {
      res.set('Retry-After', String(Math.ceil((e.reset - now) / 1000)));
      return res.status(429).json({ error: 'rate_limited', message: 'Too many requests, slow down.' });
    }
    next();
  };
}
