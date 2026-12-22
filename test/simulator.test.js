import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCtx, addHospital, avail } from './helpers.js';
import { simulateOnce, isFrozen } from '../src/simulator.js';
import { reserve, search } from '../src/service.js';
import { ORIGIN } from './helpers.js';

function seedMany(ctx, n, ageMin) {
  return Array.from({ length: n }, (_, i) => addHospital(ctx, { icu: 3, general: 5, oxygen: 5, amb: 1, ageMin, dLat: 0.01 + i * 0.001 }));
}

test('startup pass refreshes every non-frozen hospital but never the frozen ones', () => {
  const ctx = makeCtx();
  const ids = seedMany(ctx, 10, 500); // all 500 minutes stale
  simulateOnce(ctx, { all: true });
  for (const id of ids) {
    const fresh = avail(ctx, id).last_updated === ctx.clock.now();
    assert.equal(fresh, !isFrozen(id), `hospital ${id}`);
  }
});

test('frozen hospitals stay hidden from search so the freshness rule is visible', async () => {
  const ctx = makeCtx();
  const ids = seedMany(ctx, 10, 500);
  simulateOnce(ctx, { all: true });
  const found = (await search(ctx, { ...ORIGIN, need: 'icu', radiusKm: 10 })).results.map((r) => r.id);
  assert.ok(found.length > 0);
  assert.ok(found.every((id) => !isFrozen(id)));
  assert.equal(found.length, ids.filter((id) => !isFrozen(id)).length > 5 ? 5 : ids.filter((id) => !isFrozen(id)).length);
});

test('random nudges stay within sane bounds and never go negative', () => {
  const ctx = makeCtx();
  const ids = seedMany(ctx, 10, 1);
  let seedN = 7;
  const rand = () => ((seedN = (seedN * 16807) % 2147483647) / 2147483647); // deterministic LCG
  for (let i = 0; i < 300; i++) simulateOnce(ctx, { count: 8, rand });
  for (const id of ids) {
    const a = avail(ctx, id);
    for (const [col, max] of [['icu_free', 10], ['general_free', 45], ['oxygen_units', 35], ['ambulances_free', 6]]) {
      assert.ok(a[col] >= 0 && a[col] <= max, `${col}=${a[col]}`);
    }
  }
});

test('simulator respects beds held for incoming patients (no negative stored count)', () => {
  const ctx = makeCtx();
  const id = addHospital(ctx, { icu: 2, ageMin: 1 });
  if (isFrozen(id)) return; // id 1 is not frozen; guard keeps the test honest if ids change
  reserve(ctx, { ...ORIGIN, need: 'icu', hospitalId: id });
  reserve(ctx, { ...ORIGIN, need: 'icu', hospitalId: id }); // 2 held, stored 0
  for (let i = 0; i < 100; i++) simulateOnce(ctx, { count: 10, rand: () => 0 }); // always the max downward step (-2)
  assert.equal(avail(ctx, id).icu_free, 0);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE status IN ('held','confirmed')").get().n, 2);
});
