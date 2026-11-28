// Request authentication and permission checks (accounts live in ./accounts/store.ts).
// The browser sends its session token as "Authorization: Bearer <token>".

import type { NextFunction, Request, Response } from 'express';
import { hasPerm, PERMISSIONS, type Permission } from '../shared/constants';
import { sessionFromToken, type Principal } from './accounts/store';
import type { Actor } from './audit';

export interface AuthedRequest extends Request {
  user?: Principal;
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

export function authMiddleware(req: AuthedRequest, _res: Response, next: NextFunction) {
  const user = sessionFromToken(bearerToken(req));
  if (user) req.user = user;
  next();
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
  next();
}

export function requirePerm(...perms: Permission[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
    const missing = perms.filter((p) => !hasPerm(req.user, p));
    if (missing.length) return res.status(403).json({ error: `You do not have permission to ${missing.map((p) => PERMISSIONS[p].label.toLowerCase()).join(' / ')}. Ask an administrator to add it to one of your groups.` });
    next();
  };
}

export function requireSuperuser(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
  if (!req.user.isSuperuser) return res.status(403).json({ error: 'Only a superuser can do this.' });
  next();
}

/** Who did it, for the audit log and reviewer fields: "Full Name (username)". */
export function actorOf(req: AuthedRequest): Actor {
  const u = req.user;
  if (!u) return { name: 'anonymous', role: 'none' };
  return { name: u.name === u.username ? u.username : `${u.name} (${u.username})`, role: u.isSuperuser ? 'superuser' : u.groups.join(', ') || 'no group' };
}

export function clientIp(req: Request): string {
  return (req.ip || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}
