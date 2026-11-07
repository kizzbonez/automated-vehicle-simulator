// Simple demo authentication with three roles. A token is stored in SQLite so
// sessions survive a server restart. Not production security, by design.

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { can, DEMO_USERS, ROLES, type Permission, type Role } from '../shared/constants';
import { db } from './db';
import type { Actor } from './audit';

export interface AuthedRequest extends Request {
  user?: { username: string; name: string; role: Role };
}

export function login(username: string, displayName?: string, role?: Role) {
  const demo = DEMO_USERS.find((u) => u.username === username);
  const finalRole: Role | undefined = demo?.role ?? (role && ROLES.includes(role) ? role : undefined);
  if (!finalRole) throw new Error('Unknown user. Pick one of the demo roles.');
  const name = (displayName && displayName.trim()) || demo?.name || username;
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions (token, username, name, role, created_at) VALUES (?, ?, ?, ?, ?)').run(token, username, name, finalRole, Date.now());
  return { token, username, name, role: finalRole };
}

export function userFromToken(token: string | undefined | null) {
  if (!token) return null;
  const row = db.prepare('SELECT username, name, role FROM sessions WHERE token = ?').get(token) as { username: string; name: string; role: Role } | undefined;
  return row ?? null;
}

export function authMiddleware(req: AuthedRequest, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : (req.query.token as string | undefined);
  const user = userFromToken(token);
  if (user) req.user = user;
  next();
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'Please log in.' });
  next();
}

export function requirePerm(perm: Permission) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Please log in.' });
    if (!can(req.user.role, perm)) return res.status(403).json({ error: `Your role (${req.user.role}) cannot perform "${perm}".` });
    next();
  };
}

export function actorOf(req: AuthedRequest): Actor {
  return req.user ? { name: req.user.name, role: req.user.role } : { name: 'anonymous', role: 'none' };
}
