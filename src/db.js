import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hospitals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT,
  address TEXT,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  trust_score REAL NOT NULL DEFAULT 0.8 CHECK (trust_score BETWEEN 0 AND 1)
);
CREATE INDEX IF NOT EXISTS hospitals_geo ON hospitals(lat, lng);

CREATE TABLE IF NOT EXISTS availability (
  hospital_id INTEGER PRIMARY KEY REFERENCES hospitals(id),
  icu_free INTEGER NOT NULL DEFAULT 0 CHECK (icu_free >= 0),
  general_free INTEGER NOT NULL DEFAULT 0 CHECK (general_free >= 0),
  oxygen_units INTEGER NOT NULL DEFAULT 0 CHECK (oxygen_units >= 0),
  ambulances_free INTEGER NOT NULL DEFAULT 0 CHECK (ambulances_free >= 0),
  last_updated INTEGER NOT NULL,          -- epoch ms
  reminded_at INTEGER                      -- last stale-data reminder sent
);
CREATE INDEX IF NOT EXISTS availability_updated ON availability(last_updated);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL,                     -- secret held by the requester
  hospital_id INTEGER NOT NULL REFERENCES hospitals(id),
  need_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('held','confirmed','completed','failed','cancelled','expired','escalated','rejected')),
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  eta_min INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ack_deadline INTEGER NOT NULL,
  ack_at INTEGER,
  resolved_at INTEGER,
  idempotency_key TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS reservations_active ON reservations(status, expires_at);
CREATE INDEX IF NOT EXISTS reservations_hospital ON reservations(hospital_id, status);
`;

export function openDb(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

/** Run fn in an immediate (write-locking) transaction. Not re-entrant. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
