// Demo: 50 concurrent HTTP requests fight for the last ICU bed. Spawns its own throwaway server.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const PORT = 3999;
const base = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebf-race-'));
const child = spawn(process.execPath, ['src/index.js'], {
  env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(dir, 'race.db'), RATE_LIMIT: 'off', DEMO_SIMULATOR: 'off' },
  stdio: 'ignore',
});
const j = async (p, o = {}) => {
  const r = await fetch(base + p, { ...o, headers: { 'content-type': 'application/json', ...(o.headers || {}) } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
async function up() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
try {
  await up();
  const { body: { token } } = await j('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'admin@bedfinder.test', password: 'demo1234' }) });
  const auth = { authorization: `Bearer ${token}` };
  const hid = 1;
  await j(`/api/admin/hospitals/${hid}/availability`, { method: 'PUT', headers: auth, body: JSON.stringify({ icu_free: 1 }) });
  const N = 50;
  console.log(`Hospital #${hid} has exactly 1 ICU bed. Firing ${N} simultaneous reserve requests (different users)...`);
  const res = await Promise.all(Array.from({ length: N }, (_, i) =>
    j('/api/reservations', { method: 'POST', headers: { 'idempotency-key': `race-${i}` },
      body: JSON.stringify({ lat: 17.4, lng: 78.4, need: 'icu', hospital_id: hid }) })));
  const won = res.filter((r) => r.status === 201).length;
  const lost = res.filter((r) => r.status === 409).length;
  console.log(`  201 Created: ${won}\n  409 Conflict: ${lost}\n  other: ${N - won - lost}`);
  const after = await j(`/api/admin/hospitals/${hid}`, { headers: auth });
  console.log(`  ICU beds visible to hospital after race: ${after.body.availability.icu_free} (held for patients: ${after.body.held.icu_free})`);

  console.log('\nRetry storm: same user retries the SAME request 20 times (same Idempotency-Key) at another hospital...');
  await j('/api/admin/hospitals/2/availability', { method: 'PUT', headers: auth, body: JSON.stringify({ icu_free: 5 }) });
  const me2 = { id: 2 };
  const retries = await Promise.all(Array.from({ length: 20 }, () =>
    j('/api/reservations', { method: 'POST', headers: { 'idempotency-key': 'same-user-same-click' },
      body: JSON.stringify({ lat: 17.4, lng: 78.4, need: 'icu', hospital_id: me2.id }) })));
  const ids = new Set(retries.map((r) => r.body.id));
  const v = await j(`/api/admin/hospitals/${me2.id}`, { headers: auth });
  console.log(`  distinct reservations created: ${ids.size} (expected 1); beds held: ${v.body.held.icu_free} (expected 1)`);

  const pass = won === 1 && lost === N - 1 && ids.size === 1;
  console.log(pass ? '\nPASS: no double booking.' : '\nFAIL');
  process.exitCode = pass ? 0 : 1;
} finally {
  child.kill();
  setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 500);
}
