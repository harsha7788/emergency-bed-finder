import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'node:url';
import { createContext } from './context.js';
import { tx } from './db.js';

// Demo data only: fictional hospitals placed around real Hyderabad localities.
const AREAS = [
  ['Banjara Hills', 17.4156, 78.4347], ['Jubilee Hills', 17.4326, 78.4071], ['Gachibowli', 17.4401, 78.3489],
  ['Madhapur', 17.4486, 78.3908], ['Secunderabad', 17.4399, 78.4983], ['Kukatpally', 17.4948, 78.3996],
  ['LB Nagar', 17.3457, 78.5522], ['Dilsukhnagar', 17.3688, 78.5247], ['Charminar', 17.3616, 78.4747],
  ['Begumpet', 17.444, 78.4676], ['Ameerpet', 17.4375, 78.4483], ['Uppal', 17.4058, 78.5591],
  ['Mehdipatnam', 17.395, 78.441], ['Kondapur', 17.469, 78.357], ['Miyapur', 17.4967, 78.359],
  ['Tarnaka', 17.4283, 78.533], ['Nampally', 17.389, 78.469], ['Malakpet', 17.378, 78.5],
  ['Attapur', 17.368, 78.426], ['Manikonda', 17.402, 78.387],
];
const SUFFIX = ['Care Hospital', 'Multispeciality Centre'];
export const DEMO_PASSWORD = 'demo1234';
export const DEMO_ADMIN_EMAIL = 'admin@bedfinder.test';

/**
 * Make sure the single admin account exists. Credentials come from ADMIN_EMAIL / ADMIN_PASSWORD;
 * without them a demo account is used, which is refused when NODE_ENV=production.
 */
export function ensureAdmin(ctx) {
  const email = (process.env.ADMIN_EMAIL || DEMO_ADMIN_EMAIL).toLowerCase();
  const password = process.env.ADMIN_PASSWORD || DEMO_PASSWORD;
  if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD) {
    throw new Error('Refusing to start: set ADMIN_PASSWORD (and optionally ADMIN_EMAIL) when NODE_ENV=production.');
  }
  const existing = ctx.db.prepare('SELECT id FROM admins WHERE email = ?').get(email);
  if (existing) return { email, created: false };
  ctx.db.prepare('INSERT INTO admins (email, password_hash) VALUES (?, ?)').run(email, bcrypt.hashSync(password, 10));
  return { email, created: true, demo: !process.env.ADMIN_PASSWORD };
}

function rng(seed) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seed(ctx) {
  const rand = rng(42);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const now = ctx.clock.now();
  // Mix of data ages so the freshness rules are visible straight away.
  const AGES_MIN = [1, 2, 3, 5, 8, 12, 14, 18, 25, 35, 50, 58, 75, 120];

  tx(ctx.db, () => {
    let n = 0;
    for (const [area, lat, lng] of AREAS) {
      SUFFIX.forEach((suffix, i) => {
        n++;
        const dLat = (rand() - 0.5) * 0.02;
        const dLng = (rand() - 0.5) * 0.02;
        const h = ctx.db
          .prepare('INSERT INTO hospitals (name, phone, address, lat, lng, trust_score) VALUES (?,?,?,?,?,?)')
          .run(`${area} ${suffix}`, `+91 40 5550 ${String(1000 + n).slice(-4)}`, `${area}, Hyderabad`, lat + dLat, lng + dLng,
            Math.round((0.6 + rand() * 0.4) * 100) / 100);
        const id = Number(h.lastInsertRowid);
        const zero = (p) => (rand() < p ? 0 : 1);
        ctx.db
          .prepare('INSERT INTO availability (hospital_id, icu_free, general_free, oxygen_units, ambulances_free, last_updated) VALUES (?,?,?,?,?,?)')
          .run(id, zero(0.3) * Math.floor(rand() * 9), zero(0.15) * Math.floor(rand() * 40), zero(0.2) * Math.floor(rand() * 30),
            zero(0.35) * Math.floor(rand() * 5), now - pick(AGES_MIN) * 60_000);
      });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ctx = createContext();
  if (process.argv.includes('--reset')) {
    ctx.db.exec('DELETE FROM reservations; DELETE FROM availability; DELETE FROM hospitals; DELETE FROM sqlite_sequence;');
  }
  seed(ctx);
  ensureAdmin(ctx);
  console.log(`Seeded. Admin login: ${DEMO_ADMIN_EMAIL} / ${DEMO_PASSWORD} (demo defaults)`);
}
