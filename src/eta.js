/**
 * ETA provider. With OSRM_URL set it asks OSRM's /table API (one call for all candidates,
 * 2 s timeout). On any failure -- or when no URL is configured -- it falls back to
 * straight-line distance * road factor / average speed, and says so via `source`.
 */
export function makeEta(config, fetchImpl = globalThis.fetch) {
  const estimate = (h) => ({
    minutes: Math.max(1, Math.round(((h.distKm * config.roadFactor) / config.avgSpeedKmh) * 60)),
    source: 'estimated',
  });

  return async function eta(origin, hospitals) {
    if (!config.osrmUrl || hospitals.length === 0) return hospitals.map(estimate);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), config.etaTimeoutMs);
    try {
      const coords = [origin, ...hospitals].map((p) => `${p.lng},${p.lat}`).join(';');
      const url = `${config.osrmUrl}/table/v1/driving/${coords}?sources=0&annotations=duration`;
      const res = await fetchImpl(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`OSRM ${res.status}`);
      const json = await res.json();
      const row = json.durations?.[0]?.slice(1);
      if (!row || row.length !== hospitals.length) throw new Error('bad OSRM response');
      return hospitals.map((h, i) =>
        row[i] == null ? estimate(h) : { minutes: Math.max(1, Math.ceil(row[i] / 60)), source: 'osrm' },
      );
    } catch {
      return hospitals.map(estimate);
    } finally {
      clearTimeout(timer);
    }
  };
}
