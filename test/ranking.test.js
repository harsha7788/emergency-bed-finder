import test from 'node:test';
import assert from 'node:assert/strict';
import { baseConfig as cfg } from '../src/config.js';
import { freshness, score } from '../src/ranking.js';
import { haversineKm } from '../src/geo.js';

test('freshness: full under 15 min, linear decay to 0.3 at 60, zero after', () => {
  assert.equal(freshness(0, cfg), 1);
  assert.equal(freshness(15, cfg), 1);
  assert.ok(Math.abs(freshness(37.5, cfg) - 0.65) < 1e-9);
  assert.ok(Math.abs(freshness(60, cfg) - 0.3) < 1e-9);
  assert.equal(freshness(60.01, cfg), 0);
});

test('score: closer, bigger, fresher, more trusted all rank higher', () => {
  const base = { distKm: 5, radiusKm: 10, free: 3, fresh: 1, trust: 0.8 };
  const s = score(base, cfg);
  assert.ok(score({ ...base, distKm: 2 }, cfg) > s);
  assert.ok(score({ ...base, free: 8 }, cfg) > s);
  assert.ok(score({ ...base, fresh: 0.4 }, cfg) < s);
  assert.ok(score({ ...base, trust: 0.3 }, cfg) < s);
  assert.ok(score(base, cfg) <= 1 && score(base, cfg) >= 0);
});

test('capacity saturates at capacityCap so a huge count cannot dominate', () => {
  const b = { distKm: 5, radiusKm: 10, fresh: 1, trust: 0.8 };
  assert.equal(score({ ...b, free: 10 }, cfg), score({ ...b, free: 500 }, cfg));
});

test('haversine sanity: 0.01 deg latitude is about 1.11 km', () => {
  assert.ok(Math.abs(haversineKm(17.4, 78.4, 17.41, 78.4) - 1.112) < 0.01);
});
