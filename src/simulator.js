import { NEEDS } from './needs.js';
import { getHospitalView, updateAvailability, touchAvailability } from './service.js';

/**
 * DEMO ONLY. Pretends to be hospital staff so the fictional demo hospitals do not all expire
 * after 60 minutes of nobody touching them. Goes through the same service functions a real
 * hospital dashboard uses (so holds, timestamps and live broadcasts behave identically).
 * Disable with DEMO_SIMULATOR=off.
 *
 * Every 5th hospital is deliberately "frozen": it never updates, so it ages out of search and
 * you can watch the freshness rules work.
 */
const MAX = { icu_free: 10, general_free: 45, oxygen_units: 35, ambulances_free: 6 };
const COLS = Object.values(NEEDS);

export const isFrozen = (hospitalId) => hospitalId % 5 === 0;

function shuffle(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * One pass. `all: true` re-stamps every non-frozen hospital without changing its counts
 * (used once at startup). Otherwise a few random hospitals nudge their counts by -2..+2.
 */
export function simulateOnce(ctx, { all = false, count = 6, rand = Math.random } = {}) {
  const ids = ctx.db
    .prepare('SELECT id FROM hospitals ORDER BY id')
    .all()
    .map((r) => r.id)
    .filter((id) => !isFrozen(id));
  const chosen = all ? ids : shuffle(ids, rand).slice(0, count);
  for (const id of chosen) {
    if (all) {
      touchAvailability(ctx, id);
      continue;
    }
    const current = getHospitalView(ctx, id).availability; // what the hospital would report as free
    const next = {};
    for (const col of COLS) {
      const step = Math.floor(rand() * 5) - 2;
      next[col] = Math.min(MAX[col], Math.max(0, current[col] + step));
    }
    updateAvailability(ctx, id, next);
  }
  return chosen.length;
}

export function startSimulator(ctx) {
  simulateOnce(ctx, { all: true });
  const timer = setInterval(() => {
    try {
      simulateOnce(ctx);
    } catch (e) {
      console.error('simulator failed', e);
    }
  }, ctx.config.simulatorMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
