// Accounts: users, groups, permissions, sessions (shared by server and browser).

import type { Permission } from './constants';

/** The signed-in user, as the browser keeps it. */
export interface SessionUser {
  token: string;
  id: number;
  username: string;
  /** Full name, or the username when no name is set. */
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  isSuperuser: boolean;
  groups: string[];
  /** Effective permissions (groups + direct). Superusers have all of them. */
  perms: Permission[];
  /** Remembered sessions are kept after the browser closes. */
  remember: boolean;
}

export interface AuthStatus {
  setupRequired: boolean;
  siteName: string;
  emailConfigured: boolean;
}

export interface UserRow {
  id: number;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  isActive: boolean;
  isSuperuser: boolean;
  hasPassword: boolean;
  dateJoined: number;
  lastLogin: number | null;
  lockedUntil: number | null;
  groups: { id: number; name: string }[];
  /** Permissions given to the user directly. */
  userPerms: Permission[];
  /** Groups + direct (all for a superuser). */
  effectivePerms: Permission[];
  activeSessions: number;
}

export interface GroupRow {
  id: number;
  name: string;
  description: string;
  perms: Permission[];
  members: { id: number; username: string; name: string }[];
  createdAt: number;
}

export interface SessionRow {
  id: number;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  ip: string;
  userAgent: string;
  remember: boolean;
  current: boolean;
}

export interface EmailConfigView {
  /** 'environment' = set by SMTP_* variables (read-only here); 'database' = set in the app; 'none' = console only. */
  source: 'environment' | 'database' | 'none';
  host: string;
  port: number;
  secure: boolean;
  user: string;
  passwordSet: boolean;
  from: string;
  siteUrl: string;
  siteName: string;
}

export interface EmailLogRow {
  id: number;
  ts: number;
  to: string;
  subject: string;
  kind: string;
  status: 'sent' | 'console' | 'failed';
  error: string | null;
}

// ---- Password policy (like Django's AUTH_PASSWORD_VALIDATORS) ------------------------------

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const USERNAME_RE = /^[A-Za-z0-9@.+_-]{3,150}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A short list of very common passwords (the full check also runs on the server). */
const COMMON = new Set(
  (
    'password password1 password123 passw0rd p@ssw0rd p@ssword 123456 1234567 12345678 123456789 1234567890 12345 111111 000000 123123 654321 ' +
    'qwerty qwerty123 qwertyuiop asdfghjk asdfghjkl zxcvbnm abc123 abcd1234 iloveyou admin admin123 administrator welcome welcome1 ' +
    'letmein monkey dragon football baseball basketball sunshine princess master superman batman trustno1 shadow michael jennifer ' +
    'computer internet starwars whatever freedom secret secret123 changeme default login hello123 test1234 testtest guest ' +
    'mustang access flower hottie loveme zaq12wsx 1q2w3e4r 1qaz2wsx qazwsx 987654321 password12 iloveyou1 11111111 22222222 ' +
    '88888888 99999999 00000000 aaaaaaaa abcdefgh abcdefg1 pass1234 summer2024 winter2024 spring2024 autumn2024 summer2025 ' +
    'winter2025 summer2026 winter2026 manila manila123 philippines pilipinas mahalkita iloveyou2 operator reviewer steward ' +
    'vehicle autonomous'
  ).split(/\s+/),
);

/** Returns the rules the password breaks (empty = OK). */
export function passwordProblems(password: string, user: { username?: string; email?: string; firstName?: string; lastName?: string } = {}): string[] {
  const out: string[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) out.push(`Use at least ${PASSWORD_MIN_LENGTH} characters.`);
  if (password.length > PASSWORD_MAX_LENGTH) out.push(`Use at most ${PASSWORD_MAX_LENGTH} characters.`);
  if (/^\d+$/.test(password)) out.push('Do not use only numbers.');
  if (COMMON.has(password.toLowerCase())) out.push('This password is too common.');
  const lower = password.toLowerCase();
  const parts = [user.username, user.email?.split('@')[0], user.firstName, user.lastName].map((s) => (s ?? '').trim().toLowerCase()).filter((s) => s.length >= 3);
  if (parts.some((p) => lower.includes(p) || (p.includes(lower) && lower.length >= 3))) out.push('Too similar to your username, name or email.');
  return out;
}
