import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { makeCtx, addHospital, ORIGIN } from './helpers.js';
import { createApp } from '../src/app.js';

let ctx, srv, base, h1, h2, auth;
before(async () => {
  ctx = makeCtx();
  ctx.clock.now = () => Date.now(); // real clock for HTTP-level tests
  h1 = addHospital(ctx, { name: 'Test Hospital One', icu: 2, ageMin: 0 });
  h2 = addHospital(ctx, { name: 'Test Hospital Two', icu: 5, dLat: 0.03, ageMin: 0 });
  ctx.db.prepare('UPDATE availability SET last_updated = ?').run(Date.now());
  ctx.db.prepare('INSERT INTO admins (email, password_hash) VALUES (?,?)').run('boss@x.test', bcrypt.hashSync('pw-12345', 4));
  srv = createApp(ctx).server;
  await new Promise((r) => srv.listen(0, r));
  base = `http://127.0.0.1:${srv.address().port}`;
  const login = await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'boss@x.test', password: 'pw-12345' }) });
  auth = { authorization: `Bearer ${login.body.token}` };
});
after(() => { srv.closeAllConnections?.(); srv.close(); });

const j = async (path, opts = {}) => {
  const res = await fetch(base + path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const reserveVia = (hospital_id, key) => j('/api/reservations', {
  method: 'POST', headers: key ? { 'idempotency-key': key } : {},
  body: JSON.stringify({ lat: ORIGIN.lat, lng: ORIGIN.lng, need: 'icu', hospital_id, eta_min: 9 }),
});

test('one admin login: bad credentials rejected, good ones accepted', async () => {
  assert.equal((await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'boss@x.test', password: 'x' }) })).status, 401);
  assert.equal((await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'nobody@x.test', password: 'x' }) })).status, 401);
  assert.ok(auth.authorization.length > 20);
});

test('every admin endpoint requires the admin token', async () => {
  for (const p of ['/api/admin/requests', '/api/admin/hospitals', `/api/admin/hospitals/${h1}`]) {
    assert.equal((await j(p)).status, 401, p);
    assert.equal((await j(p, { headers: { authorization: 'Bearer garbage' } })).status, 401, p);
  }
  assert.equal((await j(`/api/admin/hospitals/${h1}/availability`, { method: 'PUT', body: '{}' })).status, 401);
});

test('search validates input', async () => {
  assert.equal((await j('/api/search?lat=abc&lng=1&need=icu')).status, 400);
  assert.equal((await j('/api/search?lat=17&lng=78&need=nope')).status, 400);
  assert.equal((await j('/api/search?lat=17&lng=78&need=icu&radius=0')).status, 400);
  assert.equal((await j('/api/search?lat=99&lng=78&need=icu')).status, 400);
});

test('end to end: patient reserves -> admin sees it in the inbox, opens it, confirms -> patient sees confirmed', async () => {
  const s = await j(`/api/search?lat=${ORIGIN.lat}&lng=${ORIGIN.lng}&need=icu`);
  assert.equal(s.status, 200);
  assert.ok(s.body.results.length >= 2);

  const r = await reserveVia(h1, 'e2e-1');
  assert.equal(r.status, 201);
  const { id, token } = r.body;

  // inbox shows it, across hospitals
  const inbox = await j('/api/admin/requests', { headers: auth });
  const row = inbox.body.requests.find((x) => x.id === id);
  assert.equal(row.status, 'held');
  assert.equal(row.hospital_name, 'Test Hospital One');

  // opening it gives the hospital's data
  const detail = await j(`/api/admin/requests/${id}`, { headers: auth });
  assert.equal(detail.body.hospital.hospital.id, h1);
  assert.equal(detail.body.hospital.availability.icu_free, 2); // 1 stored + 1 held, as the hospital counts it

  assert.equal((await j(`/api/admin/requests/${id}/confirm`, { method: 'POST', headers: auth, body: '{}' })).status, 200);
  const v = await j(`/api/reservations/${id}`, { headers: { 'x-token': token } });
  assert.equal(v.body.status, 'confirmed');
  assert.equal((await j(`/api/reservations/${id}`, { headers: { 'x-token': 'wrong' } })).status, 404);
  assert.equal((await j(`/api/reservations/${id}/feedback`, { method: 'POST', headers: { 'x-token': token }, body: JSON.stringify({ ok: true }) })).status, 200);
});

test('admin can reject a request at ANY hospital and the patient is told', async () => {
  const r = await reserveVia(h2, 'e2e-2');
  const rej = await j(`/api/admin/requests/${r.body.id}/reject`, { method: 'POST', headers: auth, body: '{}' });
  assert.equal(rej.status, 200);
  assert.equal(rej.body.request.status, 'rejected');
  const v = await j(`/api/reservations/${r.body.id}`, { headers: { 'x-token': r.body.token } });
  assert.equal(v.body.status, 'rejected');
  assert.ok(Array.isArray(v.body.next_best.results));
});

test('admin can view and edit any hospital, with validation', async () => {
  const list = await j('/api/admin/hospitals', { headers: auth });
  assert.deepEqual(list.body.hospitals.map((h) => h.name).sort(), ['Test Hospital One', 'Test Hospital Two']);
  assert.equal((await j(`/api/admin/hospitals/${h2}`, { headers: auth })).body.hospital.name, 'Test Hospital Two');
  assert.equal((await j(`/api/admin/hospitals/${h2}/availability`, { method: 'PUT', headers: auth, body: JSON.stringify({ oxygen_units: -3 }) })).status, 400);
  assert.equal((await j(`/api/admin/hospitals/${h2}/availability`, { method: 'PUT', headers: auth, body: JSON.stringify({ oxygen_units: 12 }) })).status, 200);
  const s = await j(`/api/search?lat=${ORIGIN.lat}&lng=${ORIGIN.lng}&need=oxygen`);
  assert.equal(s.body.results.find((x) => x.id === h2).free, 12);
  assert.equal((await j('/api/admin/hospitals/abc', { headers: auth })).status, 404);
  assert.equal((await j('/api/admin/hospitals/99999', { headers: auth })).status, 404);
});

test('retrying a reserve with the same Idempotency-Key replays instead of double-booking', async () => {
  // the earlier rejection zeroed hospital two's ICU count (by design), so the admin restocks it
  await j(`/api/admin/hospitals/${h2}/availability`, { method: 'PUT', headers: auth, body: JSON.stringify({ icu_free: 5 }) });
  const a = await reserveVia(h2, 'dup');
  const b = await reserveVia(h2, 'dup');
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(a.body.id, b.body.id);
});

test('malformed JSON and unknown API routes return clean errors', async () => {
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(res.status, 400);
  assert.equal((await j('/api/nope')).status, 404);
});
