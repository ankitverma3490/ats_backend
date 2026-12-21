import jwt from 'jsonwebtoken';
import { prisma } from '../config/prisma.js';

export function getJwtSecret() {
  return process.env.JWT_SECRET || 'ashoka-ats-dev-secret-change-me';
}

export function signAuthToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
    },
    getJwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' },
  );
}

export function sanitizeUser(user) {
  if (!user) return null;
  const {
    passwordHash: _passwordHash,
    resetToken: _resetToken,
    resetTokenExpiry: _resetTokenExpiry,
    ...safe
  } = user;
  return safe;
}

export async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (!token) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    const payload = jwt.verify(token, getJwtSecret());
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });

    if (!user) {
      return res.status(401).json({ error: 'User session is no longer valid.' });
    }

    if (user.status === 'Inactive') {
      return res.status(403).json({
        error: 'This employee account is currently inactive. Please contact your Super Admin.',
      });
    }

    req.user = sanitizeUser(user);
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired authentication token.' });
  }
}

export function requireSuperAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  const role = req.user.role;
  if (role !== 'super_admin' && role !== 'master_admin') {
    return res.status(403).json({ error: 'This action requires Super Admin privileges.' });
  }
  return next();
}
