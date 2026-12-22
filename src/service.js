import crypto from 'node:crypto';
import { tx } from './db.js';
import { NEEDS, NEED_KEYS, COLUMN_TO_NEED } from './needs.js';
import { haversineKm, bbox } from './geo.js';
import { freshness, score } from './ranking.js';

export class AppError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const colOf = (need) => {
  const c = NEEDS[need];
  if (!c) throw new AppError(400, 'bad_need', `need must be one of: ${NEED_KEYS.join(', ')}`);
  return c;
};

/* ------------------------------------------------------------------ search */

/** Hospitals in radius with capacity and non-stale data, best score first. Pure DB + math, no I/O. */
export function findCandidates(ctx, { lat, lng, need, radiusKm, excludeIds = [] }) {
  const col = colOf(need);
  const { db, config, clock } = ctx;
  const b = bbox(lat, lng, radiusKm);
  const now = clock.now();
  const cutoff = now - config.staleMin * 60_000; // older than this is never shown
  const rows = db
    .prepare(
      `SELECT h.id, h.name, h.phone, h.address, h.lat, h.lng, h.trust_score,
              a.${col} AS free, a.last_updated
         FROM hospitals h JOIN availability a ON a.hospital_id = h.id
        WHERE h.lat BETWEEN ? AND ? AND h.lng BETWEEN ? AND ?
          AND a.${col} > 0 AND a.last_updated >= ?`,
    )
    .all(b.minLat, b.maxLat, b.minLng, b.maxLng, cutoff);

  const out = [];
  for (const r of rows) {
    if (excludeIds.includes(r.id)) continue;
    const distKm = haversineKm(lat, lng, r.lat, r.lng);
    if (distKm > radiusKm) continue;
    const ageMin = (now - r.last_updated) / 60_000;
    const fresh = freshness(ageMin, config);
    out.push({
      id: r.id,
      name: r.name,
      phone: r.phone,
      address: r.address,
      lat: r.lat,
      lng: r.lng,
      distKm,
      free: r.free,
      ageMin,
      freshness: fresh,
      verified: ageMin <= config.freshMin,
      trust: r.trust_score,
      score: score({ distKm, radiusKm, free: r.free, fresh, trust: r.trust_score }, config),
    });
  }
  out.sort((a, b2) => b2.score - a.score);
  return out;
}

/** Full search: widen radius until something qualifies, then attach ETAs to the top few. */
export async function search(ctx, { lat, lng, need, radiusKm, excludeIds = [] }) {
  colOf(need);
  const start = radiusKm ?? ctx.config.radii[0];
  const radii = [start, ...ctx.config.radii.filter((r) => r > start)];
  let used = start;
  for (const r of radii) {
    used = r;
    const cands = findCandidates(ctx, { lat, lng, need, radiusKm: r, excludeIds });
    if (cands.length === 0) continue;
    const top = cands.slice(0, ctx.config.topN);
    const etas = await ctx.eta({ lat, lng }, top);
    return {
      need,
      radius_used: r,
      widened: r !== start,
      results: top.map((h, i) => ({
        id: h.id,
        name: h.name,
        phone: h.phone,
        address: h.address,
        lat: h.lat,
        lng: h.lng,
        distance_km: round(h.distKm),
        eta_minutes: etas[i].minutes,
        eta_source: etas[i].source,
        free: h.free,
        updated_min_ago: round(h.ageMin),
        verified: h.verified,
        trust: round(h.trust, 2),
        score: round(h.score, 3),
      })),
    };
  }
  return { need, radius_used: used, widened: used !== start, results: [] };
}

/* ------------------------------------------------------------ broadcasting */

function availabilityRow(ctx, hospitalId) {
  return ctx.db.prepare('SELECT * FROM availability WHERE hospital_id = ?').get(hospitalId);
}

function broadcastAvailability(ctx, hospitalId) {
  const a = availabilityRow(ctx, hospitalId);
  if (!a) return;
  ctx.emit('public', 'availability:changed', {
    hospital_id: hospitalId,
    icu_free: a.icu_free,
    general_free: a.general_free,
    oxygen_units: a.oxygen_units,
    ambulances_free: a.ambulances_free,
    last_updated: a.last_updated,
  });
}

/** Requester gets their own status; the admin console (room "admin") sees every change. */
function notifyReservation(ctx, r, event = 'reservation:update') {
  ctx.emit(`reservation:${r.id}`, 'reservation:update', { id: r.id, status: r.status });
  ctx.emit('admin', event, { id: r.id, hospital_id: r.hospital_id, status: r.status });
}

/* ------------------------------------------------------------ reservations */

export function getReservation(ctx, id) {
  return ctx.db.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
}

const ACTIVE = `('held','confirmed')`;

/**
 * Atomically take one unit. The conditional UPDATE (`... AND col > 0`) is the whole trick:
 * whichever request reaches the row first decrements it, every later one matches 0 rows
 * and gets a 409. CHECK (col >= 0) in the schema is the backstop if this code ever regresses.
 */
export function reserve(ctx, { lat, lng, need, hospitalId, etaMin = null, idempotencyKey = null }) {
  const col = colOf(need);
  const { db, config, clock } = ctx;
  const out = tx(db, () => {
    if (idempotencyKey) {
      const existing = db.prepare('SELECT * FROM reservations WHERE idempotency_key = ?').get(idempotencyKey);
      if (existing) return { reservation: existing, replay: true };
    }
    const now = clock.now();
    const taken = db
      .prepare(`UPDATE availability SET ${col} = ${col} - 1 WHERE hospital_id = ? AND ${col} > 0 AND last_updated >= ?`)
      .run(hospitalId, now - config.staleMin * 60_000);
    if (taken.changes === 0) {
      throw new AppError(409, 'no_capacity', 'That hospital no longer has capacity for this need. Pick another.');
    }
    const ins = db
      .prepare(
        `INSERT INTO reservations
           (token, hospital_id, need_type, status, lat, lng, eta_min, created_at, expires_at, ack_deadline, idempotency_key)
         VALUES (?, ?, ?, 'held', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        hospitalId,
        need,
        lat,
        lng,
        etaMin,
        now,
        now + config.holdMinutes * 60_000,
        now + config.ackSeconds * 1000,
        idempotencyKey,
      );
    return { reservation: getReservation(ctx, Number(ins.lastInsertRowid)), replay: false };
  });
  if (!out.replay) {
    broadcastAvailability(ctx, hospitalId);
    notifyReservation(ctx, out.reservation, 'reservation:new');
  }
  return out;
}

/** Move an active reservation to a terminal status; returns the bed at most once. */
function closeReservation(ctx, r, status, { returnBed }) {
  const closed = tx(ctx.db, () => {
    const u = ctx.db
      .prepare(`UPDATE reservations SET status = ?, resolved_at = ? WHERE id = ? AND status IN ${ACTIVE}`)
      .run(status, ctx.clock.now(), r.id);
    if (u.changes === 0) return false; // someone else already closed it
    if (returnBed) {
      const col = NEEDS[r.need_type];
      ctx.db.prepare(`UPDATE availability SET ${col} = ${col} + 1 WHERE hospital_id = ?`).run(r.hospital_id);
    }
    return true;
  });
  if (closed) {
    notifyReservation(ctx, { ...r, status });
    broadcastAvailability(ctx, r.hospital_id);
  }
  return closed;
}

function zeroNeed(ctx, hospitalId, need) {
  const col = NEEDS[need];
  ctx.db.prepare(`UPDATE availability SET ${col} = 0 WHERE hospital_id = ?`).run(hospitalId);
  broadcastAvailability(ctx, hospitalId);
}

function bumpTrust(ctx, hospitalId, outcome, alpha = ctx.config.trustAlpha) {
  ctx.db
    .prepare('UPDATE hospitals SET trust_score = MIN(1, MAX(0, trust_score * (1 - ?) + ? * ?)) WHERE id = ?')
    .run(alpha, alpha, outcome, hospitalId);
}

function requireOwned(ctx, id, token) {
  const r = getReservation(ctx, id);
  if (!r || r.token !== token) throw new AppError(404, 'not_found', 'Reservation not found');
  return r;
}

export function cancelReservation(ctx, id, token) {
  const r = requireOwned(ctx, id, token);
  if (!closeReservation(ctx, r, 'cancelled', { returnBed: true })) {
    throw new AppError(409, 'not_active', 'Reservation is no longer active');
  }
  return getReservation(ctx, id);
}

/** Requester reports what they found. Drives trust and corrects bad data. */
export function feedback(ctx, id, token, ok) {
  const r = requireOwned(ctx, id, token);
  if (!closeReservation(ctx, r, ok ? 'completed' : 'failed', { returnBed: false })) {
    throw new AppError(409, 'not_active', 'Reservation is no longer active');
  }
  if (ok) {
    bumpTrust(ctx, r.hospital_id, 1);
  } else {
    bumpTrust(ctx, r.hospital_id, 0);
    zeroNeed(ctx, r.hospital_id, r.need_type); // the numbers were wrong; stop advertising capacity
  }
  return getReservation(ctx, id);
}

/** `hospitalId` is optional: the admin console may act on any hospital's request. */
export function confirmReservation(ctx, id, hospitalId = null) {
  const r = getReservation(ctx, id);
  if (!r || (hospitalId !== null && r.hospital_id !== hospitalId)) throw new AppError(404, 'not_found', 'Reservation not found');
  const u = ctx.db
    .prepare(`UPDATE reservations SET status = 'confirmed', ack_at = ? WHERE id = ? AND status = 'held'`)
    .run(ctx.clock.now(), id);
  if (u.changes === 0) throw new AppError(409, 'not_held', 'Reservation is not awaiting acknowledgement');
  const updated = getReservation(ctx, id);
  notifyReservation(ctx, updated);
  return updated;
}

/** Hospital cannot take the patient: the unit is NOT returned (hospital says it has none). */
export function rejectReservation(ctx, id, hospitalId = null) {
  const r = getReservation(ctx, id);
  if (!r || (hospitalId !== null && r.hospital_id !== hospitalId)) throw new AppError(404, 'not_found', 'Reservation not found');
  if (!closeReservation(ctx, r, 'rejected', { returnBed: false })) {
    throw new AppError(409, 'not_active', 'Reservation is no longer active');
  }
  zeroNeed(ctx, r.hospital_id, r.need_type);
  bumpTrust(ctx, r.hospital_id, 0, ctx.config.trustAlpha / 2);
  return getReservation(ctx, id);
}

/* ------------------------------------------------------ hospital-side data */

export function getHospitalView(ctx, hospitalId) {
  const h = ctx.db.prepare('SELECT * FROM hospitals WHERE id = ?').get(hospitalId);
  if (!h) throw new AppError(404, 'not_found', 'Hospital not found');
  const a = availabilityRow(ctx, hospitalId);
  const holds = {};
  const reported = {};
  for (const [need, col] of Object.entries(NEEDS)) {
    holds[col] = ctx.db
      .prepare(`SELECT COUNT(*) AS n FROM reservations WHERE hospital_id = ? AND need_type = ? AND status IN ${ACTIVE}`)
      .get(hospitalId, need).n;
    reported[col] = a[col] + holds[col]; // what the hospital itself would count as free
  }
  const since = ctx.clock.now() - 60 * 60_000;
  const reservations = ctx.db
    .prepare('SELECT * FROM reservations WHERE hospital_id = ? AND (status IN (\'held\',\'confirmed\') OR created_at >= ?) ORDER BY id DESC LIMIT 30')
    .all(hospitalId, since)
    .map((r) => hospitalReservationView(ctx, r));
  return {
    hospital: { id: h.id, name: h.name, phone: h.phone, address: h.address, trust_score: round(h.trust_score, 2) },
    availability: { ...reported, last_updated: a.last_updated },
    held: holds,
    reservations,
    now: ctx.clock.now(),
  };
}

export function hospitalReservationView(ctx, r) {
  return {
    id: r.id,
    need: r.need_type,
    status: r.status,
    eta_min: r.eta_min,
    created_at: r.created_at,
    expires_at: r.expires_at,
    ack_deadline: r.ack_deadline,
    ack_at: r.ack_at,
  };
}

/**
 * Hospital reports what it *actually* has free. Units currently held for patients who have not
 * arrived yet still count as free to the hospital, so stored = reported - holds.
 */
export function updateAvailability(ctx, hospitalId, values) {
  const cols = Object.values(NEEDS);
  const keys = Object.keys(values).filter((k) => cols.includes(k));
  if (keys.length === 0) throw new AppError(400, 'no_fields', `Provide at least one of: ${cols.join(', ')}`);
  for (const k of keys) {
    const v = values[k];
    if (!Number.isInteger(v) || v < 0 || v > 100_000) {
      throw new AppError(400, 'bad_value', `${k} must be an integer between 0 and 100000`);
    }
  }
  tx(ctx.db, () => {
    const sets = [];
    const params = [];
    for (const k of keys) {
      const holds = ctx.db
        .prepare(`SELECT COUNT(*) AS n FROM reservations WHERE hospital_id = ? AND need_type = ? AND status IN ${ACTIVE}`)
        .get(hospitalId, COLUMN_TO_NEED[k]).n;
      sets.push(`${k} = ?`);
      params.push(Math.max(0, values[k] - holds));
    }
    const u = ctx.db
      .prepare(`UPDATE availability SET ${sets.join(', ')}, last_updated = ?, reminded_at = NULL WHERE hospital_id = ?`)
      .run(...params, ctx.clock.now(), hospitalId);
    if (u.changes === 0) throw new AppError(404, 'not_found', 'Hospital not found');
  });
  broadcastAvailability(ctx, hospitalId);
  return getHospitalView(ctx, hospitalId);
}

/** "Nothing changed, numbers are still right" -- refresh the timestamp only. */
export function touchAvailability(ctx, hospitalId) {
  const u = ctx.db
    .prepare('UPDATE availability SET last_updated = ?, reminded_at = NULL WHERE hospital_id = ?')
    .run(ctx.clock.now(), hospitalId);
  if (u.changes === 0) throw new AppError(404, 'not_found', 'Hospital not found');
  broadcastAvailability(ctx, hospitalId);
  return getHospitalView(ctx, hospitalId);
}

/* ------------------------------------------------------- background sweeper */

/**
 * Time-driven housekeeping. All deadlines live in the database (not in timers), so a restart
 * just means the next tick catches up: no bed can stay locked forever.
 */
export function tick(ctx) {
  const now = ctx.clock.now();
  const result = { expired: 0, escalated: 0, reminded: 0 };

  // 1. Holds that ran out their 20 minutes -> release.
  const expired = ctx.db
    .prepare(`SELECT * FROM reservations WHERE status IN ${ACTIVE} AND expires_at <= ?`)
    .all(now);
  for (const r of expired) if (closeReservation(ctx, r, 'expired', { returnBed: true })) result.expired++;

  // 2. Hospital never acknowledged within the deadline -> release + tell the requester to move on.
  const unacked = ctx.db
    .prepare(`SELECT * FROM reservations WHERE status = 'held' AND ack_deadline <= ?`)
    .all(now);
  for (const r of unacked) if (closeReservation(ctx, r, 'escalated', { returnBed: true })) result.escalated++;

  // 3. Nudge hospitals whose data is going stale.
  const staleBefore = now - ctx.config.staleReminderMin * 60_000;
  const stale = ctx.db
    .prepare(
      `SELECT a.hospital_id, a.last_updated, h.name FROM availability a JOIN hospitals h ON h.id = a.hospital_id
        WHERE a.last_updated < ? AND (a.reminded_at IS NULL OR a.reminded_at < ?)`,
    )
    .all(staleBefore, staleBefore);
  for (const s of stale) {
    ctx.emit('admin', 'stale:reminder', { hospital_id: s.hospital_id, name: s.name, minutes: Math.floor((now - s.last_updated) / 60_000) });
    ctx.db.prepare('UPDATE availability SET reminded_at = ? WHERE hospital_id = ?').run(now, s.hospital_id);
    result.reminded++;
  }
  return result;
}

/* ------------------------------------------------------- requester-side view */

export async function reservationView(ctx, id, token) {
  const r = requireOwned(ctx, id, token);
  const h = ctx.db.prepare('SELECT id, name, phone, address, lat, lng FROM hospitals WHERE id = ?').get(r.hospital_id);
  const view = {
    id: r.id,
    status: r.status,
    need: r.need_type,
    hospital: { ...h },
    created_at: r.created_at,
    expires_at: r.expires_at,
    ack_deadline: r.ack_deadline,
    ack_at: r.ack_at,
    now: ctx.clock.now(),
  };
  if (['escalated', 'rejected', 'expired'].includes(r.status)) {
    const next = await search(ctx, { lat: r.lat, lng: r.lng, need: r.need_type, excludeIds: [r.hospital_id] });
    view.next_best = next;
  }
  return view;
}

/* ------------------------------------------------------------ admin console */

const REQUEST_SELECT = `SELECT r.*, h.name AS hospital_name, h.lat AS h_lat, h.lng AS h_lng
    FROM reservations r JOIN hospitals h ON h.id = r.hospital_id`;

function adminRequestView(r) {
  return {
    id: r.id,
    status: r.status,
    need: r.need_type,
    hospital_id: r.hospital_id,
    hospital_name: r.hospital_name,
    eta_min: r.eta_min,
    distance_km: round(haversineKm(r.lat, r.lng, r.h_lat, r.h_lng)),
    created_at: r.created_at,
    expires_at: r.expires_at,
    ack_deadline: r.ack_deadline,
    ack_at: r.ack_at,
    resolved_at: r.resolved_at,
  };
}

/** Customer requests across ALL hospitals. scope "active" = awaiting/holding; "all" adds the last 24 h. */
export function listRequests(ctx, { scope = 'active' } = {}) {
  const all = scope === 'all';
  const rows = ctx.db
    .prepare(
      `${REQUEST_SELECT}
        WHERE ${all ? `(r.status IN ${ACTIVE} OR r.created_at >= ?)` : `r.status IN ${ACTIVE}`}
        ORDER BY CASE r.status WHEN 'held' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END, r.created_at DESC
        LIMIT 100`,
    )
    .all(...(all ? [ctx.clock.now() - 24 * 3600_000] : []));
  return { now: ctx.clock.now(), requests: rows.map(adminRequestView) };
}

/** One request plus the full data of the hospital it is for, so the admin can verify before confirming. */
export function getRequestDetail(ctx, id) {
  const r = ctx.db.prepare(`${REQUEST_SELECT} WHERE r.id = ?`).get(id);
  if (!r) throw new AppError(404, 'not_found', 'Request not found');
  return { now: ctx.clock.now(), request: adminRequestView(r), hospital: getHospitalView(ctx, r.hospital_id) };
}

/** Every hospital with its current numbers (as the hospital would report them) and freshness. */
export function listHospitals(ctx) {
  const rows = ctx.db
    .prepare(
      `SELECT h.id, h.name, h.address, h.phone, h.trust_score,
              a.icu_free, a.general_free, a.oxygen_units, a.ambulances_free, a.last_updated
         FROM hospitals h JOIN availability a ON a.hospital_id = h.id ORDER BY h.name`,
    )
    .all();
  const held = new Map(); // `${hospitalId}:${need}` -> active holds
  for (const r of ctx.db
    .prepare(`SELECT hospital_id, need_type, COUNT(*) AS n FROM reservations WHERE status IN ${ACTIVE} GROUP BY hospital_id, need_type`)
    .all()) held.set(`${r.hospital_id}:${r.need_type}`, r.n);
  const activeByHospital = new Map();
  for (const r of ctx.db.prepare(`SELECT hospital_id, COUNT(*) AS n FROM reservations WHERE status IN ${ACTIVE} GROUP BY hospital_id`).all()) {
    activeByHospital.set(r.hospital_id, r.n);
  }
  const now = ctx.clock.now();
  return {
    now,
    hospitals: rows.map((h) => ({
      id: h.id,
      name: h.name,
      address: h.address,
      phone: h.phone,
      trust_score: round(h.trust_score, 2),
      icu_free: h.icu_free + (held.get(`${h.id}:icu`) || 0),
      general_free: h.general_free + (held.get(`${h.id}:general`) || 0),
      oxygen_units: h.oxygen_units + (held.get(`${h.id}:oxygen`) || 0),
      ambulances_free: h.ambulances_free + (held.get(`${h.id}:ambulance`) || 0),
      last_updated: h.last_updated,
      age_min: round((now - h.last_updated) / 60_000),
      active_requests: activeByHospital.get(h.id) || 0,
    })),
  };
}
