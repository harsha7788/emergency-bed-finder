import { createContext } from './context.js';
import { createApp } from './app.js';
import { seed, ensureAdmin } from './seed.js';
import { tick } from './service.js';
import { startSimulator } from './simulator.js';

const ctx = createContext();
const admin = ensureAdmin(ctx);
if (admin.created) console.log(admin.demo ? `Created demo admin: ${admin.email} / demo1234 (set ADMIN_EMAIL / ADMIN_PASSWORD to change)` : `Created admin: ${admin.email}`);
const count = ctx.db.prepare('SELECT COUNT(*) AS n FROM hospitals').get().n;
if (count === 0) {
  seed(ctx);
  console.log('Seeded demo hospitals (fictional data).');
}

const { server } = createApp(ctx);
const timer = setInterval(() => {
  try {
    tick(ctx);
  } catch (e) {
    console.error('tick failed', e);
  }
}, ctx.config.tickMs);

let stopSimulator = () => {};
if (ctx.config.demoSimulator) {
  stopSimulator = startSimulator(ctx);
  console.log('Demo simulator ON: fictional hospitals update every ~20 s (set DEMO_SIMULATOR=off to disable).');
}

server.listen(ctx.config.port, () => console.log(`Emergency Bed Finder -> http://localhost:${ctx.config.port}`));

function shutdown() {
  clearInterval(timer);
  stopSimulator();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
