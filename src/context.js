import { baseConfig } from './config.js';
import { openDb } from './db.js';
import { makeEta } from './eta.js';

/** Everything the service layer needs, injectable so tests can fake time, ETA and sockets. */
export function createContext(opts = {}) {
  const config = { ...baseConfig, ...(opts.config || {}) };
  const db = opts.db || openDb(opts.dbPath ?? config.dbPath);
  return {
    db,
    config,
    clock: opts.clock || { now: () => Date.now() },
    emit: opts.emit || (() => {}),
    eta: opts.eta || makeEta(config),
  };
}
