import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCtx, addHospital, avail, trustOf, ORIGIN } from './helpers.js';
import {
  search, reserve, tick, confirmReservation, rejectReservation, cancelReservation, feedback,
  updateAvailability, getHospitalView, reservationView, AppError, touchAvailability,
} from '../src/service.js';
import { makeEta } from '../src/eta.js';

const q = (over = {}) => ({ ...ORIGIN, need: 'icu', ...over });
const rq = (hospitalId, over = {}) => ({ ...ORIGIN, need: 'icu', hospitalId, ...over });

/* ---------------------------------------------------------------- search */

test('search drops zero-capacity and stale (>60 min) hospitals', async () => {
  const ctx = makeCtx();
  addHospital(ctx, { name: 'full', icu: 0 });
  addHospital(ctx, { name: 'stale', icu: 5, ageMin: 61 });
  const ok = addHospital(ctx, { name: 'ok', icu: 2, ageMin: 5, dLat: 0.02 });
  const r = await search(ctx, q());
  assert.deepEqual(r.results.map((x) => x.id), [ok]);
});

test('a fresh hospital outranks an otherwise identical 45-minute-old one and is marked verified', async () => {
  const ctx = makeCtx();
  const old = addHospital(ctx, { name: 'old', icu: 4, ageMin: 45 });
  const fresh = addHospital(ctx, { name: 'fresh', icu: 4, ageMin: 2 });
  const r = await search(ctx, q());
  assert.deepEqual(r.results.map((x) => x.id), [fresh, old]);
  assert.equal(r.results[0].verified, true);
  assert.equal(r.results[1].verified, false);
});

test('closer beats farther when everything else is equal', async () => {
  const ctx = makeCtx();
  const far = addHospital(ctx, { icu: 4, dLat: 0.07 });
  const near = addHospital(ctx, { icu: 4, dLat: 0.01 });
  const r = await search(ctx, q());
  assert.deepEqual(r.results.map((x) => x.id), [near, far]);
});

test('radius widens 10 -> 20 -> 50 km until something qualifies', async () => {
  const ctx = makeCtx();
  const h15 = addHospital(ctx, { icu: 1, dLat: 0.135 }); // ~15 km
  let r = await search(ctx, q());
  assert.equal(r.radius_used, 20);
  assert.equal(r.widened, true);
  assert.equal(r.results[0].id, h15);

  const ctx2 = makeCtx();
  const h40 = addHospital(ctx2, { icu: 1, dLat: 0.36 }); // ~40 km
  r = await search(ctx2, q());
  assert.equal(r.radius_used, 50);
  assert.equal(r.results[0].id, h40);

  const ctx3 = makeCtx();
  addHospital(ctx3, { icu: 1, dLat: 0.8 }); // ~89 km
  r = await search(ctx3, q());
  assert.equal(r.results.length, 0);
});

test('different needs read different columns', async () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 0, oxygen: 7 });
  assert.equal((await search(ctx, q({ need: 'icu' }))).results.length, 0);
  assert.equal((await search(ctx, q({ need: 'oxygen' }))).results[0].id, id);
  await assert.rejects(search(ctx, q({ need: 'bogus' })), (e) => e instanceof AppError && e.status === 400);
});

test('ETA falls back to a straight-line estimate and is labelled as such', async () => {
  const ctx = makeCtx();
  addHospital(ctx, { icu: 1, dLat: 0.09 }); // ~10 km => 10*1.3/40*60 = ~20 min
  const r = await search(ctx, q({ radiusKm: 20 }));
  assert.equal(r.results[0].eta_source, 'estimated');
  assert.ok(r.results[0].eta_minutes >= 18 && r.results[0].eta_minutes <= 22);
});

test('OSRM ETA is used when it answers; any failure falls back instead of throwing', async () => {
  const cfg = { osrmUrl: 'http://osrm.test', etaTimeoutMs: 100, avgSpeedKmh: 40, roadFactor: 1.3 };
  const hs = [{ lat: 1, lng: 1, distKm: 10 }, { lat: 2, lng: 2, distKm: 20 }];
  const good = makeEta(cfg, async () => ({ ok: true, json: async () => ({ durations: [[0, 600, 1500]] }) }));
  assert.deepEqual((await good({ lat: 0, lng: 0 }, hs)).map((x) => [x.minutes, x.source]), [[10, 'osrm'], [25, 'osrm']]);
  const down = makeEta(cfg, async () => { throw new Error('ECONNREFUSED'); });
  assert.ok((await down({ lat: 0, lng: 0 }, hs)).every((x) => x.source === 'estimated'));
  const hung = makeEta(cfg, (_u, { signal }) => new Promise((_r, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))));
  assert.ok((await hung({ lat: 0, lng: 0 }, hs)).every((x) => x.source === 'estimated'));
});

/* ----------------------------------------------------------- reservations */

test('reserve takes exactly one unit and notifies the hospital', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 3 });
  const { reservation } = reserve(ctx, rq(id, { etaMin: 11 }));
  assert.equal(avail(ctx, id).icu_free, 2);
  assert.equal(reservation.status, 'held');
  assert.ok(ctx.events.some((e) => e.room === 'admin' && e.event === 'reservation:new'));
  assert.ok(ctx.events.some((e) => e.room === 'public' && e.event === 'availability:changed'));
});

test('RACE: 50 simultaneous requests for the last bed -> exactly one winner, count never negative', async () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 1 });
  const results = await Promise.allSettled(
    Array.from({ length: 50 }, (_, i) => Promise.resolve().then(() => reserve(ctx, rq(id, { idempotencyKey: `k${i}` })))),
  );
  const ok = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(lost.length, 49);
  assert.ok(lost.every((r) => r.reason.status === 409));
  assert.equal(avail(ctx, id).icu_free, 0);
});

test('SQL CHECK constraint is a backstop: counts can never go below zero', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 0 });
  assert.throws(() => ctx.db.prepare('UPDATE availability SET icu_free = icu_free - 1 WHERE hospital_id = ?').run(id));
});

test('idempotency: retrying with the same key returns the same reservation and takes only one bed', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 5 });
  const a = reserve(ctx, rq(id, { idempotencyKey: 'abc' }));
  const b = reserve(ctx, rq(id, { idempotencyKey: 'abc' }));
  assert.equal(a.reservation.id, b.reservation.id);
  assert.equal(b.replay, true);
  assert.equal(avail(ctx, id).icu_free, 4);
});

test('cannot reserve at a hospital whose data has gone stale or one that does not exist', () => {
  const ctx = makeCtx();
  const stale = addHospital(ctx, { icu: 5, ageMin: 90 });
  assert.throws(() => reserve(ctx, rq(stale)), (e) => e.status === 409);
  assert.throws(() => reserve(ctx, rq(9999)), (e) => e.status === 409);
});

test('hold expires after 20 minutes and the bed is returned exactly once', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 2 });
  const { reservation } = reserve(ctx, rq(id));
  confirmReservation(ctx, reservation.id, id); // confirmed holds expire too
  ctx.clock.advance(19);
  assert.equal(tick(ctx).expired, 0);
  ctx.clock.advance(2);
  assert.equal(tick(ctx).expired, 1);
  assert.equal(tick(ctx).expired, 0); // second sweep must not double-release
  assert.equal(avail(ctx, id).icu_free, 2);
  assert.equal(ctx.db.prepare('SELECT status FROM reservations WHERE id = ?').get(reservation.id).status, 'expired');
});

test('hospital silent for 2 minutes -> escalated, bed released, next-best offered excluding that hospital', async () => {
  const ctx = makeCtx();
  const silent = addHospital(ctx, { name: 'silent', icu: 1, dLat: 0.01 });
  const backup = addHospital(ctx, { name: 'backup', icu: 2, dLat: 0.03 });
  const { reservation } = reserve(ctx, rq(silent));
  ctx.clock.advance(1.9);
  assert.equal(tick(ctx).escalated, 0);
  ctx.clock.advance(0.2);
  assert.equal(tick(ctx).escalated, 1);
  assert.equal(avail(ctx, silent).icu_free, 1);
  assert.ok(ctx.events.some((e) => e.room === `reservation:${reservation.id}` && e.payload.status === 'escalated'));
  const view = await reservationView(ctx, reservation.id, reservation.token);
  assert.equal(view.status, 'escalated');
  assert.deepEqual(view.next_best.results.map((r) => r.id), [backup]);
});

test('an acknowledged reservation is NOT escalated', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 1 });
  const { reservation } = reserve(ctx, rq(id));
  confirmReservation(ctx, reservation.id, id);
  ctx.clock.advance(5);
  assert.equal(tick(ctx).escalated, 0);
  assert.equal(avail(ctx, id).icu_free, 0);
});

test('cancel returns the bed; cancelling twice fails cleanly', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 1 });
  const { reservation } = reserve(ctx, rq(id));
  cancelReservation(ctx, reservation.id, reservation.token);
  assert.equal(avail(ctx, id).icu_free, 1);
  assert.throws(() => cancelReservation(ctx, reservation.id, reservation.token), (e) => e.status === 409);
});

test('a wrong token or another hospital cannot touch a reservation', () => {
  const ctx = makeCtx();
  const a = addHospital(ctx, { icu: 1 });
  const b = addHospital(ctx, { icu: 1 });
  const { reservation } = reserve(ctx, rq(a));
  assert.throws(() => cancelReservation(ctx, reservation.id, 'nope'), (e) => e.status === 404);
  assert.throws(() => confirmReservation(ctx, reservation.id, b), (e) => e.status === 404);
  assert.throws(() => rejectReservation(ctx, reservation.id, b), (e) => e.status === 404);
});

test('hospital rejection zeroes that resource and dents trust (half weight)', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 3, trust: 0.8 });
  const { reservation } = reserve(ctx, rq(id));
  rejectReservation(ctx, reservation.id, id);
  assert.equal(avail(ctx, id).icu_free, 0);
  assert.ok(Math.abs(trustOf(ctx, id) - (0.8 * 0.95)) < 1e-9);
});

test('feedback: "no bed there" zeroes the count and lowers trust; "bed was there" raises it', () => {
  const ctx = makeCtx();
  const bad = addHospital(ctx, { icu: 3, trust: 0.8 });
  const good = addHospital(ctx, { icu: 3, trust: 0.8 });
  const r1 = reserve(ctx, rq(bad)).reservation;
  const r2 = reserve(ctx, rq(good)).reservation;
  feedback(ctx, r1.id, r1.token, false);
  feedback(ctx, r2.id, r2.token, true);
  assert.equal(avail(ctx, bad).icu_free, 0);
  assert.ok(trustOf(ctx, bad) < 0.8);
  assert.ok(trustOf(ctx, good) > 0.8);
  assert.equal(avail(ctx, good).icu_free, 2); // the patient used the bed; it is not returned
});

/* --------------------------------------------------------- hospital updates */

test('hospital update reports true free count: units held for incoming patients are not double-subtracted', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 5 });
  reserve(ctx, rq(id)); reserve(ctx, rq(id)); // 2 held, stored 3
  assert.equal(getHospitalView(ctx, id).availability.icu_free, 5);
  updateAvailability(ctx, id, { icu_free: 4 }); // hospital says 4 free (2 of which are held)
  assert.equal(avail(ctx, id).icu_free, 2);
  assert.equal(getHospitalView(ctx, id).availability.icu_free, 4);
});

test('update validates input and refreshes last_updated', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 1, ageMin: 40 });
  assert.throws(() => updateAvailability(ctx, id, { icu_free: -1 }), (e) => e.status === 400);
  assert.throws(() => updateAvailability(ctx, id, { icu_free: 1.5 }), (e) => e.status === 400);
  assert.throws(() => updateAvailability(ctx, id, {}), (e) => e.status === 400);
  assert.throws(() => updateAvailability(ctx, id, { evil: 1 }), (e) => e.status === 400);
  updateAvailability(ctx, id, { icu_free: 9 });
  assert.equal(avail(ctx, id).last_updated, ctx.clock.now());
});

test('"still accurate" refreshes the timestamp without changing counts', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 4, ageMin: 50 });
  touchAvailability(ctx, id);
  assert.equal(avail(ctx, id).icu_free, 4);
  assert.equal(avail(ctx, id).last_updated, ctx.clock.now());
});

test('stale-data reminder fires once per window, resets after an update', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 1, ageMin: 31 });
  assert.equal(tick(ctx).reminded, 1);
  assert.equal(tick(ctx).reminded, 0);
  assert.ok(ctx.events.some((e) => e.room === 'admin' && e.event === 'stale:reminder'));
  ctx.clock.advance(31);
  assert.equal(tick(ctx).reminded, 1);
});

test('crash safety: deadlines are in the DB, so a "restart" (fresh tick after a long gap) still releases everything', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 3 });
  reserve(ctx, rq(id)); reserve(ctx, rq(id)); reserve(ctx, rq(id));
  assert.equal(avail(ctx, id).icu_free, 0);
  ctx.clock.advance(600); // server was down for 10 hours
  const r = tick(ctx);
  assert.equal(r.expired + r.escalated, 3);
  assert.equal(avail(ctx, id).icu_free, 3);
});

/* ------------------------------------------------------------ admin console */
import { listRequests, getRequestDetail, listHospitals } from '../src/service.js';

test('admin can list requests across ALL hospitals, held ones first', () => {
  const ctx = makeCtx();
  const a = addHospital(ctx, { name: 'A', icu: 3 });
  const b = addHospital(ctx, { name: 'B', icu: 3 });
  const r1 = reserve(ctx, rq(a)).reservation;
  const r2 = reserve(ctx, rq(b)).reservation;
  confirmReservation(ctx, r1.id); // admin confirms without naming a hospital
  const { requests } = listRequests(ctx);
  assert.deepEqual(requests.map((r) => r.id), [r2.id, r1.id]); // held before confirmed
  assert.deepEqual(requests.map((r) => r.hospital_name), ['B', 'A']);
  assert.ok(requests.every((r) => r.distance_km >= 0));
});

test('"active" scope hides closed requests; "all" keeps last 24 h', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 2 });
  const r = reserve(ctx, rq(id)).reservation;
  cancelReservation(ctx, r.id, r.token);
  assert.equal(listRequests(ctx, { scope: 'active' }).requests.length, 0);
  assert.equal(listRequests(ctx, { scope: 'all' }).requests.length, 1);
  ctx.clock.advance(25 * 60);
  assert.equal(listRequests(ctx, { scope: 'all' }).requests.length, 0);
});

test('request detail bundles the hospital data the admin needs to verify before confirming', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { name: 'Verify Me', icu: 4, oxygen: 9 });
  const r = reserve(ctx, rq(id, { etaMin: 6 })).reservation;
  const d = getRequestDetail(ctx, r.id);
  assert.equal(d.request.need, 'icu');
  assert.equal(d.request.eta_min, 6);
  assert.equal(d.hospital.hospital.name, 'Verify Me');
  assert.equal(d.hospital.availability.icu_free, 4); // as the hospital counts it (3 stored + 1 held)
  assert.equal(d.hospital.held.icu_free, 1);
  assert.equal(d.hospital.availability.oxygen_units, 9);
  assert.throws(() => getRequestDetail(ctx, 9999), (e) => e.status === 404);
});

test('admin can reject any request; admin can edit any hospital via the same service calls', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 2 });
  const r = reserve(ctx, rq(id)).reservation;
  rejectReservation(ctx, r.id);
  assert.equal(getRequestDetail(ctx, r.id).request.status, 'rejected');
  updateAvailability(ctx, id, { icu_free: 7 });
  assert.equal(avail(ctx, id).icu_free, 7);
});

test('hospital list shows reported numbers (held beds added back), freshness age and active request counts', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { name: 'Z', icu: 3, ageMin: 20 });
  addHospital(ctx, { name: 'A', icu: 1, ageMin: 2 });
  reserve(ctx, rq(id));
  const { hospitals } = listHospitals(ctx);
  assert.deepEqual(hospitals.map((h) => h.name), ['A', 'Z']); // sorted by name
  const z = hospitals.find((h) => h.name === 'Z');
  assert.equal(z.icu_free, 3);
  assert.equal(z.active_requests, 1);
  assert.equal(z.age_min, 20);
});
