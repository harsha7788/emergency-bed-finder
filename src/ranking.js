/** 1.0 while fresh, linearly decays to minFreshness at staleMin, 0 beyond (excluded). */
export function freshness(ageMin, cfg) {
  if (ageMin <= cfg.freshMin) return 1;
  if (ageMin > cfg.staleMin) return 0;
  const t = (ageMin - cfg.freshMin) / (cfg.staleMin - cfg.freshMin);
  return 1 - t * (1 - cfg.minFreshness);
}

/** Weighted score in 0..1. */
export function score({ distKm, radiusKm, free, fresh, trust }, cfg) {
  const w = cfg.weights;
  const d = Math.max(0, 1 - distKm / radiusKm);
  const c = Math.min(free / cfg.capacityCap, 1);
  const t = Math.min(1, Math.max(0, trust));
  return w.distance * d + w.capacity * c + w.freshness * fresh + w.trust * t;
}
