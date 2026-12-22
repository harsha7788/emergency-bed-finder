import crypto from 'node:crypto';

// All tunables live here so ranking / timing can be explained (and tuned) in one place.
export const baseConfig = {
  port: Number(process.env.PORT) || 3000,
  dbPath: process.env.DB_PATH || 'data/app.db',
  jwtSecret: process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'),

  // Search: start radius, then widen automatically if nothing qualifies.
  radii: [10, 20, 50],
  topN: 5,

  // Freshness policy (minutes since the hospital last updated its numbers).
  freshMin: 15, // <= 15  -> fully trusted
  staleMin: 60, // 15-60 -> ranked lower + "unverified"; > 60 -> excluded
  minFreshness: 0.3, // freshness factor reached at exactly staleMin

  // score = wD*distance + wC*capacity + wF*freshness + wT*trust   (each term 0..1)
  weights: { distance: 0.35, capacity: 0.25, freshness: 0.25, trust: 0.15 },
  capacityCap: 10, // 10+ free units counts as "plenty"

  // Reservation lifecycle.
  holdMinutes: 20, // soft hold, auto-released
  ackSeconds: 120, // hospital must acknowledge within 2 min or we escalate
  tickMs: 5000, // background sweeper interval
  staleReminderMin: 30, // nudge hospital admins whose data is this old

  // ETA.
  osrmUrl: process.env.OSRM_URL || '', // e.g. http://localhost:5000 ; empty = straight-line estimate
  etaTimeoutMs: 2000,
  avgSpeedKmh: 40,
  roadFactor: 1.3, // straight-line -> rough road distance

  // Demo only: keeps the fictional hospitals' data fresh. Set DEMO_SIMULATOR=off for real use.
  demoSimulator: process.env.DEMO_SIMULATOR !== 'off',
  simulatorMs: 20_000,

  trustAlpha: 0.1, // moving-average weight for feedback
  rateLimitOff: process.env.RATE_LIMIT === 'off',
};
