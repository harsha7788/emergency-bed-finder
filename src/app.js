import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as IOServer } from 'socket.io';
import { NEEDS } from './needs.js';
import { login, requireAdmin, verifyToken } from './auth.js';
import { rateLimit } from './ratelimit.js';
import {
  AppError, search, reserve, getReservation, reservationView, cancelReservation, feedback,
  confirmReservation, rejectReservation, getHospitalView, updateAvailability, touchAvailability,
  listRequests, getRequestDetail, listHospitals,
} from './service.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

function coord(v, max, name) {
  const n = Number(v);
  if (v === undefined || v === '' || !Number.isFinite(n) || Math.abs(n) > max) {
    throw new AppError(400, 'bad_coordinate', `${name} must be a number between -${max} and ${max}`);
  }
  return n;
}
const needOf = (v) => {
  if (!Object.hasOwn(NEEDS, v)) throw new AppError(400, 'bad_need', `need must be one of: ${Object.keys(NEEDS).join(', ')}`);
  return v;
};

export function createApp(ctx) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10kb' }));

  const searchLimit = rateLimit(ctx, { max: 90 });
  const reserveLimit = rateLimit(ctx, { max: 20 });
  const loginLimit = rateLimit(ctx, { max: 15 });
  const adminOnly = requireAdmin(ctx);

  app.get('/api/health', (_req, res) => {
    const n = ctx.db.prepare('SELECT COUNT(*) AS n FROM hospitals').get().n;
    res.json({ ok: true, hospitals: n, time: ctx.clock.now() });
  });

  app.post('/api/auth/login', loginLimit, (req, res) => {
    res.json(login(ctx, req.body?.email, req.body?.password));
  });

  /* ---- public: search + reservations ---- */
  app.get('/api/search', searchLimit, async (req, res) => {
    const radius = req.query.radius === undefined ? undefined : Number(req.query.radius);
    if (radius !== undefined && !(radius >= 1 && radius <= 100)) {
      throw new AppError(400, 'bad_radius', 'radius must be between 1 and 100 km');
    }
    res.json(
      await search(ctx, {
        lat: coord(req.query.lat, 90, 'lat'),
        lng: coord(req.query.lng, 180, 'lng'),
        need: needOf(req.query.need),
        radiusKm: radius,
      }),
    );
  });

  app.post('/api/reservations', reserveLimit, (req, res) => {
    const b = req.body || {};
    const hospitalId = Number(b.hospital_id);
    if (!Number.isInteger(hospitalId)) throw new AppError(400, 'bad_hospital', 'hospital_id required');
    const eta = b.eta_min === undefined || b.eta_min === null ? null : Math.round(Number(b.eta_min));
    const key = req.get('idempotency-key');
    if (key && key.length > 100) throw new AppError(400, 'bad_key', 'Idempotency-Key too long');
    const { reservation, replay } = reserve(ctx, {
      lat: coord(b.lat, 90, 'lat'),
      lng: coord(b.lng, 180, 'lng'),
      need: needOf(b.need),
      hospitalId,
      etaMin: Number.isFinite(eta) && eta >= 0 && eta <= 1000 ? eta : null,
      idempotencyKey: key || null,
    });
    res.status(replay ? 200 : 201).json({ id: reservation.id, token: reservation.token, replay });
  });

  const tokenOf = (req) => String(req.get('x-token') || '');
  const idOf = (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new AppError(404, 'not_found', 'Reservation not found');
    return id;
  };
  app.get('/api/reservations/:id', async (req, res) => res.json(await reservationView(ctx, idOf(req), tokenOf(req))));
  app.post('/api/reservations/:id/cancel', (req, res) => {
    cancelReservation(ctx, idOf(req), tokenOf(req));
    res.json({ ok: true });
  });
  app.post('/api/reservations/:id/feedback', (req, res) => {
    if (typeof req.body?.ok !== 'boolean') throw new AppError(400, 'bad_body', 'ok (boolean) required');
    feedback(ctx, idOf(req), tokenOf(req), req.body.ok);
    res.json({ ok: true });
  });

  /* ---- admin console: ONE login, every hospital ---- */
  const hospitalIdOf = (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new AppError(404, 'not_found', 'Hospital not found');
    return id;
  };
  app.get('/api/admin/requests', adminOnly, (req, res) => {
    res.json(listRequests(ctx, { scope: req.query.scope === 'all' ? 'all' : 'active' }));
  });
  app.get('/api/admin/requests/:id', adminOnly, (req, res) => res.json(getRequestDetail(ctx, idOf(req))));
  app.post('/api/admin/requests/:id/confirm', adminOnly, (req, res) => {
    confirmReservation(ctx, idOf(req));
    res.json(getRequestDetail(ctx, idOf(req)));
  });
  app.post('/api/admin/requests/:id/reject', adminOnly, (req, res) => {
    rejectReservation(ctx, idOf(req));
    res.json(getRequestDetail(ctx, idOf(req)));
  });
  app.get('/api/admin/hospitals', adminOnly, (_req, res) => res.json(listHospitals(ctx)));
  app.get('/api/admin/hospitals/:id', adminOnly, (req, res) => res.json(getHospitalView(ctx, hospitalIdOf(req))));
  app.put('/api/admin/hospitals/:id/availability', adminOnly, (req, res) => {
    res.json(updateAvailability(ctx, hospitalIdOf(req), req.body || {}));
  });
  app.post('/api/admin/hospitals/:id/availability/touch', adminOnly, (req, res) => {
    res.json(touchAvailability(ctx, hospitalIdOf(req)));
  });

  app.use(express.static(PUBLIC_DIR));
  app.use('/api', (_req, _res, next) => next(new AppError(404, 'not_found', 'No such endpoint')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof AppError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_json', message: 'Invalid JSON' });
    console.error(err);
    res.status(500).json({ error: 'internal', message: 'Something went wrong' });
  });

  /* ---- real-time ---- */
  const server = http.createServer(app);
  const io = new IOServer(server);
  ctx.emit = (room, event, payload) => io.to(room).emit(event, payload);

  io.on('connection', (socket) => {
    socket.join('public');
    const who = socket.handshake.auth?.token && verifyToken(ctx, socket.handshake.auth.token);
    if (who) socket.join('admin');
    // Requesters prove ownership of a reservation with its token to receive its updates.
    socket.on('watch', ({ id, token } = {}, ack) => {
      const r = Number.isInteger(id) ? getReservation(ctx, id) : null;
      const ok = !!r && r.token === token;
      if (ok) socket.join(`reservation:${id}`);
      if (typeof ack === 'function') ack(ok);
    });
  });

  return { app, server, io };
}
