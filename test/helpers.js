import { createContext } from '../src/context.js';

export const T0 = 1_700_000_000_000;
export const ORIGIN = { lat: 17.4, lng: 78.4 };

export function makeCtx(over = {}) {
  const clock = { t: T0, now() { return this.t; }, advance(min) { this.t += min * 60_000; } };
  const events = [];
  const ctx = createContext({
    dbPath: ':memory:',
    clock,
    emit: (room, event, payload) => events.push({ room, event, payload }),
    config: { rateLimitOff: true, ...over },
  });
  ctx.events = events;
  return ctx;
}

/** Insert a hospital `dLat` degrees north of ORIGIN (0.01 deg ~ 1.11 km) with given counts and data age. */
export function addHospital(ctx, { name = 'H', dLat = 0.01, icu = 0, general = 0, oxygen = 0, amb = 0, ageMin = 1, trust = 0.8 } = {}) {
  const h = ctx.db
    .prepare('INSERT INTO hospitals (name, phone, address, lat, lng, trust_score) VALUES (?,?,?,?,?,?)')
    .run(name, '000', 'addr', ORIGIN.lat + dLat, ORIGIN.lng, trust);
  const id = Number(h.lastInsertRowid);
  ctx.db
    .prepare('INSERT INTO availability (hospital_id, icu_free, general_free, oxygen_units, ambulances_free, last_updated) VALUES (?,?,?,?,?,?)')
    .run(id, icu, general, oxygen, amb, ctx.clock.now() - ageMin * 60_000);
  return id;
}

export const avail = (ctx, id) => ctx.db.prepare('SELECT * FROM availability WHERE hospital_id = ?').get(id);
export const trustOf = (ctx, id) => ctx.db.prepare('SELECT trust_score FROM hospitals WHERE id = ?').get(id).trust_score;
