import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { AppError } from './service.js';

const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 8); // keeps login timing similar for unknown emails

/** One platform admin signs in and manages every hospital. */
export function login(ctx, email, password) {
  const u = ctx.db.prepare('SELECT * FROM admins WHERE email = ?').get(String(email || '').toLowerCase());
  const ok = bcrypt.compareSync(String(password || ''), u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) throw new AppError(401, 'bad_credentials', 'Wrong email or password');
  const token = jwt.sign({ uid: u.id, role: 'admin' }, ctx.config.jwtSecret, { expiresIn: '12h' });
  return { token, email: u.email };
}

export function verifyToken(ctx, token) {
  try {
    const p = jwt.verify(token, ctx.config.jwtSecret);
    return p.role === 'admin' ? { userId: p.uid, role: 'admin' } : null;
  } catch {
    return null;
  }
}

export function requireAdmin(ctx) {
  return (req, _res, next) => {
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    const who = m && verifyToken(ctx, m[1]);
    if (!who) return next(new AppError(401, 'unauthorized', 'Admin login required'));
    req.admin = who;
    next();
  };
}
