// Accounts (like django.contrib.auth): users, groups, permissions, sessions, one-time
// tokens (password reset / invite), login throttling and the first-time setup code.
//
// Session and reset tokens are random; only their SHA-256 is stored, so a copy of the
// database cannot be used to sign in. Passwords are scrypt hashes (passwords.ts).

import crypto from 'node:crypto';
import { DEFAULT_GROUPS, DEMO_ACCOUNTS, isPermission, PERMISSION_CODES, type Permission } from '../../shared/constants';
import { EMAIL_RE, passwordProblems, USERNAME_RE, type GroupRow, type SessionRow, type SessionUser, type UserRow } from '../../shared/accounts';
import { db } from '../db';
import { closeSockets, sendToUser } from '../hub';
import { hashPassword, isUsable, needsRehash, newToken, safeEqual, sha256, unusablePassword, verifyPassword } from './passwords';

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
const bad = (msg: string) => new HttpError(400, msg);

db.exec(`
CREATE TABLE IF NOT EXISTS auth_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT NOT NULL DEFAULT '',
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_superuser INTEGER NOT NULL DEFAULT 0,
  date_joined INTEGER NOT NULL,
  last_login INTEGER,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  password_changed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_users_email ON auth_users (email COLLATE NOCASE) WHERE email != '';
CREATE TABLE IF NOT EXISTS auth_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_user_groups (user_id INTEGER NOT NULL, group_id INTEGER NOT NULL, PRIMARY KEY (user_id, group_id));
CREATE TABLE IF NOT EXISTS auth_group_permissions (group_id INTEGER NOT NULL, perm TEXT NOT NULL, PRIMARY KEY (group_id, perm));
CREATE TABLE IF NOT EXISTS auth_user_permissions (user_id INTEGER NOT NULL, perm TEXT NOT NULL, PRIMARY KEY (user_id, perm));
CREATE TABLE IF NOT EXISTS auth_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ttl_ms INTEGER NOT NULL,
  remember INTEGER NOT NULL DEFAULT 0,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions (user_id);
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  purpose TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
`);

const hours = (h: number) => h * 3_600_000;
const envNum = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};
export const POLICY = {
  sessionTtlMs: hours(envNum('SESSION_IDLE_HOURS', 12)),
  rememberTtlMs: hours(24 * envNum('SESSION_REMEMBER_DAYS', 30)),
  resetTtlMs: hours(envNum('PASSWORD_RESET_HOURS', 2)),
  inviteTtlMs: hours(24 * envNum('INVITE_DAYS', 7)),
  maxFailedLogins: envNum('LOGIN_MAX_FAILURES', 5),
  lockMs: 60_000 * envNum('LOGIN_LOCK_MINUTES', 15),
};

interface UserDb {
  id: number;
  username: string;
  email: string;
  first_name: string;
  last_name: string;
  password: string;
  is_active: number;
  is_superuser: number;
  date_joined: number;
  last_login: number | null;
  failed_logins: number;
  locked_until: number | null;
  password_changed_at: number | null;
}

/** A signed-in user attached to a request or a WebSocket. */
export interface Principal {
  id: number;
  username: string;
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  isSuperuser: boolean;
  groups: string[];
  perms: Permission[];
  sessionId: number;
  remember: boolean;
}

// ---- Rate limiting (per IP / per address, in memory) -------------------------------------

export class Limiter {
  private hits = new Map<string, number[]>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}
  private recent(key: string): number[] {
    const now = Date.now();
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.set(key, list);
    return list;
  }
  /** True while the key is under its limit (does not count). */
  check(key: string): boolean {
    return this.recent(key).length < this.max;
  }
  /** Count one event (e.g. a failed attempt). */
  add(key: string): void {
    this.recent(key).push(Date.now());
  }
  /** Records a hit; false when the key is over its limit. */
  hit(key: string): boolean {
    const now = Date.now();
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
    return true;
  }
}
export const limits = {
  /** Failed sign-ins per IP (successful ones do not count). */
  login: new Limiter(20, 10 * 60_000),
  /** Failed sign-ins per unknown username / email: answered exactly like a locked account. */
  unknownLogin: new Limiter(POLICY.maxFailedLogins, POLICY.lockMs),
  /** Wrong "current password" on own-account changes, per user. */
  reauth: new Limiter(10, 15 * 60_000),
  reset: new Limiter(5, 15 * 60_000),
  resetPerAddress: new Limiter(3, 60 * 60_000),
  setup: new Limiter(10, 10 * 60_000),
  token: new Limiter(30, 10 * 60_000),
};

// ---- Users ---------------------------------------------------------------------------------

const displayName = (u: Pick<UserDb, 'first_name' | 'last_name' | 'username'>) => `${u.first_name} ${u.last_name}`.trim() || u.username;

function getUserDb(id: number): UserDb | undefined {
  return db.prepare('SELECT * FROM auth_users WHERE id = ?').get(id) as UserDb | undefined;
}
function byUsername(username: string): UserDb | undefined {
  return db.prepare('SELECT * FROM auth_users WHERE username = ? COLLATE NOCASE').get(username) as UserDb | undefined;
}
function byEmail(email: string): UserDb | undefined {
  if (!email) return undefined;
  return db.prepare("SELECT * FROM auth_users WHERE email = ? COLLATE NOCASE AND email != ''").get(email) as UserDb | undefined;
}

export function userCount(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM auth_users').get() as { n: number }).n;
}
export function setupRequired(): boolean {
  return userCount() === 0;
}
function activeSuperusers(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM auth_users WHERE is_superuser = 1 AND is_active = 1').get() as { n: number }).n;
}

function groupsOf(userId: number): { id: number; name: string }[] {
  return db.prepare('SELECT g.id, g.name FROM auth_groups g JOIN auth_user_groups ug ON ug.group_id = g.id WHERE ug.user_id = ? ORDER BY g.name').all(userId) as { id: number; name: string }[];
}
function userPermsOf(userId: number): Permission[] {
  return (db.prepare('SELECT perm FROM auth_user_permissions WHERE user_id = ? ORDER BY perm').all(userId) as { perm: string }[]).map((r) => r.perm).filter(isPermission);
}
function effectivePerms(u: UserDb): Permission[] {
  if (u.is_superuser) return [...PERMISSION_CODES];
  const rows = db
    .prepare('SELECT gp.perm FROM auth_group_permissions gp JOIN auth_user_groups ug ON ug.group_id = gp.group_id WHERE ug.user_id = ? UNION SELECT perm FROM auth_user_permissions WHERE user_id = ?')
    .all(u.id, u.id) as { perm: string }[];
  const set = new Set(rows.map((r) => r.perm).filter(isPermission));
  return PERMISSION_CODES.filter((p) => set.has(p));
}

function principalOf(u: UserDb, sessionId: number, remember: boolean): Principal {
  return {
    id: u.id,
    username: u.username,
    name: displayName(u),
    firstName: u.first_name,
    lastName: u.last_name,
    email: u.email,
    isSuperuser: !!u.is_superuser,
    groups: groupsOf(u.id).map((g) => g.name),
    perms: effectivePerms(u),
    sessionId,
    remember,
  };
}

export function sessionUserOf(p: Principal, token: string): SessionUser {
  return { token, id: p.id, username: p.username, name: p.name, firstName: p.firstName, lastName: p.lastName, email: p.email, isSuperuser: p.isSuperuser, groups: p.groups, perms: p.perms, remember: p.remember };
}

/** What an admin sees about a user. */
function userRow(u: UserDb): UserRow {
  const now = Date.now();
  const sessions = (db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ? AND expires_at > ?').get(u.id, now) as { n: number }).n;
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    firstName: u.first_name,
    lastName: u.last_name,
    isActive: !!u.is_active,
    isSuperuser: !!u.is_superuser,
    hasPassword: isUsable(u.password),
    dateJoined: u.date_joined,
    lastLogin: u.last_login,
    lockedUntil: u.locked_until && u.locked_until > now ? u.locked_until : null,
    groups: groupsOf(u.id),
    userPerms: userPermsOf(u.id),
    effectivePerms: effectivePerms(u),
    activeSessions: sessions,
  };
}

export function getUserRow(id: number): UserRow | null {
  const u = getUserDb(id);
  return u ? userRow(u) : null;
}

export function listUsers(f: { q?: string; groupId?: number; status?: string } = {}): UserRow[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.q?.trim()) {
    const like = `%${f.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    where.push("(username LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR first_name LIKE ? ESCAPE '\\' OR last_name LIKE ? ESCAPE '\\')");
    args.push(like, like, like, like);
  }
  if (f.groupId) {
    where.push('id IN (SELECT user_id FROM auth_user_groups WHERE group_id = ?)');
    args.push(f.groupId);
  }
  if (f.status === 'active') where.push('is_active = 1');
  if (f.status === 'inactive') where.push('is_active = 0');
  if (f.status === 'superuser') where.push('is_superuser = 1');
  if (f.status === 'locked') {
    where.push('locked_until > ?');
    args.push(Date.now());
  }
  const rows = db.prepare(`SELECT * FROM auth_users ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY username COLLATE NOCASE`).all(...args) as UserDb[];
  return rows.map(userRow);
}

export interface UserInput {
  username?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  isActive?: boolean;
  isSuperuser?: boolean;
  groups?: number[];
  perms?: string[];
}

function cleanUserInput(input: UserInput, existingId: number | null): UserInput {
  const out: UserInput = {};
  if (input.username !== undefined) {
    const username = String(input.username).trim();
    if (!USERNAME_RE.test(username)) throw bad('Username: 3-150 characters, letters, digits and @ . + - _ only.');
    const other = byUsername(username);
    if (other && other.id !== existingId) throw bad(`The username "${username}" is already taken.`);
    // Sign-in accepts a username or an email, so the two must not collide across accounts.
    const clash = username.includes('@') ? byEmail(username) : undefined;
    if (clash && clash.id !== existingId) throw bad('This username is another account’s email address.');
    out.username = username;
  }
  if (input.email !== undefined) {
    const email = String(input.email).trim();
    if (email && !EMAIL_RE.test(email)) throw bad('Enter a valid email address.');
    if (email.length > 254) throw bad('Email address is too long.');
    const other = byEmail(email);
    if (other && other.id !== existingId) throw bad('Another account already uses this email address.');
    const clash = email ? byUsername(email) : undefined;
    if (clash && clash.id !== existingId) throw bad('Another account already uses this email address.');
    out.email = email;
  }
  if (input.firstName !== undefined) out.firstName = String(input.firstName).trim().slice(0, 150);
  if (input.lastName !== undefined) out.lastName = String(input.lastName).trim().slice(0, 150);
  if (input.isActive !== undefined) out.isActive = !!input.isActive;
  if (input.isSuperuser !== undefined) out.isSuperuser = !!input.isSuperuser;
  if (input.groups !== undefined) {
    if (!Array.isArray(input.groups)) throw bad('groups must be a list of group ids.');
    const ids = [...new Set(input.groups.map(Number))];
    for (const id of ids) if (!db.prepare('SELECT 1 FROM auth_groups WHERE id = ?').get(id)) throw bad(`Unknown group id ${id}.`);
    out.groups = ids;
  }
  if (input.perms !== undefined) {
    if (!Array.isArray(input.perms)) throw bad('perms must be a list of permission codes.');
    const unknown = input.perms.filter((p) => !isPermission(p));
    if (unknown.length) throw bad(`Unknown permission: ${unknown.join(', ')}.`);
    out.perms = [...new Set(input.perms)];
  }
  return out;
}

function checkPassword(password: string, u: { username?: string; email?: string; firstName?: string; lastName?: string }): void {
  if (typeof password !== 'string') throw bad('Enter a password.');
  const problems = passwordProblems(password, u);
  if (problems.length) throw bad(`Password not accepted: ${problems.join(' ')}`);
}

function writeGroupsAndPerms(userId: number, groups?: number[], perms?: string[]): void {
  if (groups) {
    db.prepare('DELETE FROM auth_user_groups WHERE user_id = ?').run(userId);
    const ins = db.prepare('INSERT INTO auth_user_groups (user_id, group_id) VALUES (?, ?)');
    for (const g of groups) ins.run(userId, g);
  }
  if (perms) {
    db.prepare('DELETE FROM auth_user_permissions WHERE user_id = ?').run(userId);
    const ins = db.prepare('INSERT INTO auth_user_permissions (user_id, perm) VALUES (?, ?)');
    for (const p of perms) ins.run(userId, p);
  }
}

/** Create a user. Without a password the account gets an unusable one (invite / reset sets it). */
export async function createUser(input: UserInput & { password?: string | null }): Promise<number> {
  if (!input.username) throw bad('Enter a username.');
  const clean = cleanUserInput(input, null);
  if (input.password) checkPassword(input.password, clean);
  const hash = input.password ? await hashPassword(input.password) : unusablePassword();
  const now = Date.now();
  const id = db.transaction(() => {
    cleanUserInput({ username: clean.username, email: clean.email }, null); // re-check after the await
    const info = db
      .prepare('INSERT INTO auth_users (username, email, first_name, last_name, password, is_active, is_superuser, date_joined, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(clean.username, clean.email ?? '', clean.firstName ?? '', clean.lastName ?? '', hash, clean.isActive === false ? 0 : 1, clean.isSuperuser ? 1 : 0, now, input.password ? now : null);
    const uid = Number(info.lastInsertRowid);
    writeGroupsAndPerms(uid, clean.groups, clean.perms);
    return uid;
  })();
  return id;
}

export function updateUser(id: number, input: UserInput): UserRow {
  const u = getUserDb(id);
  if (!u) throw new HttpError(404, 'User not found.');
  const clean = cleanUserInput(input, id);
  const losingSuper = !!u.is_superuser && !!u.is_active && (clean.isSuperuser === false || clean.isActive === false);
  if (losingSuper && activeSuperusers() <= 1) throw bad('This is the last active superuser. Make another user a superuser first.');
  db.transaction(() => {
    db.prepare(
      `UPDATE auth_users SET username = ?, email = ?, first_name = ?, last_name = ?, is_active = ?, is_superuser = ? WHERE id = ?`,
    ).run(
      clean.username ?? u.username,
      clean.email ?? u.email,
      clean.firstName ?? u.first_name,
      clean.lastName ?? u.last_name,
      clean.isActive === undefined ? u.is_active : clean.isActive ? 1 : 0,
      clean.isSuperuser === undefined ? u.is_superuser : clean.isSuperuser ? 1 : 0,
      id,
    );
    writeGroupsAndPerms(id, clean.groups, clean.perms);
    // Links already sent to the old address must stop working.
    if (clean.email !== undefined && clean.email.toLowerCase() !== u.email.toLowerCase()) db.prepare('DELETE FROM auth_tokens WHERE user_id = ? AND used_at IS NULL').run(id);
  })();
  if (clean.isActive === false) deleteUserSessions(id);
  notifyUsers([id]);
  return getUserRow(id)!;
}

/** Set a new password. Kills the user's sessions (except one, for "change my password"). */
export async function setPassword(id: number, password: string, opts: { exceptSessionId?: number } = {}): Promise<void> {
  const u = getUserDb(id);
  if (!u) throw new HttpError(404, 'User not found.');
  checkPassword(password, { username: u.username, email: u.email, firstName: u.first_name, lastName: u.last_name });
  const hash = await hashPassword(password);
  db.prepare('UPDATE auth_users SET password = ?, password_changed_at = ?, failed_logins = 0, locked_until = NULL WHERE id = ?').run(hash, Date.now(), id);
  db.prepare('DELETE FROM auth_tokens WHERE user_id = ? AND used_at IS NULL').run(id);
  deleteUserSessions(id, opts.exceptSessionId);
}

/** Like Django's set_unusable_password(): the user can only get in through a reset link. */
export function setUnusable(id: number): void {
  db.prepare('UPDATE auth_users SET password = ? WHERE id = ?').run(unusablePassword(), id);
  deleteUserSessions(id);
}

export function deleteUser(id: number): void {
  const u = getUserDb(id);
  if (!u) throw new HttpError(404, 'User not found.');
  if (u.is_superuser && u.is_active && activeSuperusers() <= 1) throw bad('This is the last active superuser and cannot be deleted.');
  deleteUserSessions(id);
  db.transaction(() => {
    db.prepare('DELETE FROM auth_user_groups WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM auth_user_permissions WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM auth_users WHERE id = ?').run(id);
  })();
}

export function unlockUser(id: number): void {
  db.prepare('UPDATE auth_users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(id);
}

export function userInfo(id: number): { id: number; username: string; email: string; name: string; firstName: string; isActive: boolean; isSuperuser: boolean; hasPassword: boolean } | null {
  const u = getUserDb(id);
  return u ? { id: u.id, username: u.username, email: u.email, name: displayName(u), firstName: u.first_name, isActive: !!u.is_active, isSuperuser: !!u.is_superuser, hasPassword: isUsable(u.password) } : null;
}

export function findByUsername(username: string) {
  const u = byUsername(String(username ?? '').trim());
  return u ? userInfo(u.id) : null;
}

export function findByEmail(email: string) {
  const u = byEmail(String(email ?? '').trim());
  return u ? userInfo(u.id) : null;
}

/** Check the signed-in user's current password (throttled, so a stolen session cannot guess it). */
async function confirmCurrentPassword(p: Principal, password: string, message: string): Promise<void> {
  const key = String(p.id);
  if (!limits.reauth.check(key)) throw new HttpError(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
  if (!(await verifyPassword(String(password ?? ''), getUserDb(p.id)?.password))) {
    limits.reauth.add(key);
    throw bad(message);
  }
}

/** Profile fields a user may change on their own account. Returns the old email when it changed. */
export async function updateOwnProfile(p: Principal, input: { firstName?: string; lastName?: string; email?: string; currentPassword?: string }): Promise<{ oldEmail: string | null }> {
  const u = getUserDb(p.id)!;
  const emailChanged = input.email !== undefined && String(input.email).trim().toLowerCase() !== u.email.toLowerCase();
  // Changing the address that receives reset links needs the current password.
  if (emailChanged) await confirmCurrentPassword(p, String(input.currentPassword ?? ''), 'Enter your current password to change your email address.');
  updateUser(p.id, { firstName: input.firstName, lastName: input.lastName, email: input.email });
  return { oldEmail: emailChanged && u.email ? u.email : null };
}

export async function changeOwnPassword(p: Principal, current: string, next: string): Promise<void> {
  await confirmCurrentPassword(p, current, 'Your current password is not correct.');
  if (current === next) throw bad('The new password must be different from the current one.');
  await setPassword(p.id, String(next ?? ''), { exceptSessionId: p.sessionId });
}

// ---- Login -----------------------------------------------------------------------------------

/** The account a sign-in identifier means: the username first, then the email address. */
function byIdentifier(id: string): UserDb | undefined {
  return id ? (byUsername(id) ?? (id.includes('@') ? byEmail(id) : undefined)) : undefined;
}

/** Username of the account an identifier means (for the audit log; never the typed text). */
export function accountForIdentifier(identifier: string): string | null {
  return byIdentifier(String(identifier ?? '').trim().slice(0, 254))?.username ?? null;
}

const LOCKED = 'Too many failed sign-in attempts for this account. Try again later, or reset your password.';

/**
 * Check credentials (username or email). Locks the account after repeated failures. Unknown
 * identifiers are counted and answered the same way, so the replies do not reveal which
 * accounts exist. Call createSession right after this resolves (no await in between).
 */
export async function authenticate(identifier: string, password: string): Promise<number> {
  const id = String(identifier ?? '').trim().slice(0, 254);
  const pw = String(password ?? '');
  const key = id.toLowerCase();
  const u = byIdentifier(id);
  if ((u?.locked_until && u.locked_until > Date.now()) || (!u && id && !limits.unknownLogin.check(key))) {
    await verifyPassword(pw, null);
    throw new HttpError(429, LOCKED);
  }
  const ok = await verifyPassword(pw, u?.password);
  if (!u || !ok) {
    if (u) {
      // Atomic increment: parallel wrong guesses are all counted.
      const n = (db.prepare('UPDATE auth_users SET failed_logins = failed_logins + 1 WHERE id = ? RETURNING failed_logins').get(u.id) as { failed_logins: number }).failed_logins;
      if (n >= POLICY.maxFailedLogins) db.prepare('UPDATE auth_users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(Date.now() + POLICY.lockMs, u.id);
    } else if (id) limits.unknownLogin.add(key);
    throw bad('Wrong username / email or password.');
  }
  let expected = u.password;
  if (needsRehash(u.password)) {
    const h = await hashPassword(pw);
    if (db.prepare('UPDATE auth_users SET password = ? WHERE id = ? AND password = ?').run(h, u.id, u.password).changes) expected = h;
  }
  // Re-read after the slow hashing: a parallel request may have locked the account, or a
  // password reset may have replaced the password (its session purge must win).
  const cur = getUserDb(u.id);
  if (!cur || cur.password !== expected) throw bad('Wrong username / email or password.');
  if (cur.locked_until && cur.locked_until > Date.now()) throw new HttpError(429, LOCKED);
  if (!cur.is_active) throw new HttpError(403, 'This account is disabled. Ask an administrator to enable it.');
  db.prepare('UPDATE auth_users SET failed_logins = 0, locked_until = NULL, last_login = ? WHERE id = ?').run(Date.now(), u.id);
  return u.id;
}

// ---- Sessions ----------------------------------------------------------------------------------

export function createSession(userId: number, o: { remember: boolean; ip: string; userAgent: string }): { token: string; principal: Principal } {
  const { token, hash } = newToken(32);
  const now = Date.now();
  const ttl = o.remember ? POLICY.rememberTtlMs : POLICY.sessionTtlMs;
  const info = db
    .prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, ttl_ms, remember, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(hash, userId, now, now, now + ttl, ttl, o.remember ? 1 : 0, o.ip.slice(0, 64), o.userAgent.slice(0, 300));
  return { token, principal: principalOf(getUserDb(userId)!, Number(info.lastInsertRowid), o.remember) };
}

/** Resolve a session token. Sessions expire after `ttl` without activity (sliding). */
export function sessionFromToken(token: string | null | undefined): Principal | null {
  if (!token || token.length > 256) return null;
  const s = db.prepare('SELECT * FROM auth_sessions WHERE token_hash = ?').get(sha256(token)) as
    | { id: number; user_id: number; last_seen_at: number; expires_at: number; ttl_ms: number; remember: number }
    | undefined;
  if (!s) return null;
  const now = Date.now();
  if (s.expires_at <= now) {
    db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(s.id);
    return null;
  }
  const u = getUserDb(s.user_id);
  if (!u || !u.is_active) {
    db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(s.id);
    return null;
  }
  if (now - s.last_seen_at > 60_000) db.prepare('UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?').run(now, now + s.ttl_ms, s.id);
  return principalOf(u, s.id, !!s.remember);
}

export function listSessions(userId: number, currentId: number | null): SessionRow[] {
  const rows = db.prepare('SELECT * FROM auth_sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC').all(userId, Date.now()) as any[];
  return rows.map((r) => ({ id: r.id, createdAt: r.created_at, lastSeenAt: r.last_seen_at, expiresAt: r.expires_at, ip: r.ip, userAgent: r.user_agent, remember: !!r.remember, current: r.id === currentId }));
}

export function deleteSession(id: number): void {
  db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(id);
  closeSockets((c) => c.sessionId === id);
}

export function deleteUserSessions(userId: number, exceptSessionId?: number): number {
  const info =
    exceptSessionId === undefined
      ? db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId)
      : db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND id != ?').run(userId, exceptSessionId);
  closeSockets((c) => c.userId === userId && c.sessionId !== exceptSessionId);
  return info.changes;
}

/** Ask the dashboards of these users to reload their account (groups / permissions changed). */
export function notifyUsers(ids: number[]): void {
  for (const id of new Set(ids)) sendToUser(id, 'account', { changed: true });
}

// ---- One-time tokens: password reset and invites ------------------------------------------------

export type TokenPurpose = 'reset' | 'invite';

/**
 * New single-use link token. Older unused tokens of the same purpose stop working (so a
 * "forgot password" request from anyone cannot cancel an admin's invite). Setting the
 * password, or changing the email address, ends all of them.
 */
export function createUserToken(userId: number, purpose: TokenPurpose): { token: string; expiresAt: number } {
  const { token, hash } = newToken(32);
  const now = Date.now();
  const expiresAt = now + (purpose === 'invite' ? POLICY.inviteTtlMs : POLICY.resetTtlMs);
  db.transaction(() => {
    db.prepare('DELETE FROM auth_tokens WHERE user_id = ? AND purpose = ? AND used_at IS NULL').run(userId, purpose);
    db.prepare('INSERT INTO auth_tokens (token_hash, user_id, purpose, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(hash, userId, purpose, now, expiresAt);
  })();
  return { token, expiresAt };
}

export function peekToken(token: string): { userId: number; purpose: TokenPurpose; username: string; firstName: string; email: string } | null {
  if (!token || token.length > 256) return null;
  const t = db.prepare('SELECT * FROM auth_tokens WHERE token_hash = ?').get(sha256(token)) as { user_id: number; purpose: TokenPurpose; expires_at: number; used_at: number | null } | undefined;
  if (!t || t.used_at || t.expires_at <= Date.now()) return null;
  const u = getUserDb(t.user_id);
  if (!u || !u.is_active) return null;
  return { userId: u.id, purpose: t.purpose, username: u.username, firstName: u.first_name, email: u.email };
}

/** Use a reset / invite link: sets the password, unlocks the account, signs out everywhere. */
export async function redeemToken(token: string, password: string): Promise<{ userId: number; purpose: TokenPurpose }> {
  const t = peekToken(token);
  if (!t) throw bad('This link is invalid or has expired. Ask for a new one.');
  const u = getUserDb(t.userId)!;
  checkPassword(password, { username: u.username, email: u.email, firstName: u.first_name, lastName: u.last_name });
  const claimed = db.prepare('UPDATE auth_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').run(Date.now(), sha256(token), Date.now());
  if (claimed.changes !== 1) throw bad('This link has already been used.');
  await setPassword(t.userId, password);
  return { userId: t.userId, purpose: t.purpose };
}

// ---- Groups --------------------------------------------------------------------------------------

function groupRow(g: { id: number; name: string; description: string; created_at: number }): GroupRow {
  const perms = (db.prepare('SELECT perm FROM auth_group_permissions WHERE group_id = ?').all(g.id) as { perm: string }[]).map((r) => r.perm).filter(isPermission);
  const members = (db.prepare('SELECT u.id, u.username, u.first_name, u.last_name FROM auth_users u JOIN auth_user_groups ug ON ug.user_id = u.id WHERE ug.group_id = ? ORDER BY u.username COLLATE NOCASE').all(g.id) as any[]).map((m) => ({
    id: m.id,
    username: m.username,
    name: displayName(m),
  }));
  return { id: g.id, name: g.name, description: g.description, perms: PERMISSION_CODES.filter((p) => perms.includes(p)), members, createdAt: g.created_at };
}

export function listGroups(): GroupRow[] {
  return (db.prepare('SELECT * FROM auth_groups ORDER BY name COLLATE NOCASE').all() as any[]).map(groupRow);
}

export function getGroup(id: number): GroupRow | null {
  const g = db.prepare('SELECT * FROM auth_groups WHERE id = ?').get(id) as any;
  return g ? groupRow(g) : null;
}

export interface GroupInput {
  name?: string;
  description?: string;
  perms?: string[];
  members?: number[];
}

function cleanGroupInput(input: GroupInput, existingId: number | null): GroupInput {
  const out: GroupInput = {};
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (name.length < 2 || name.length > 150) throw bad('Group name: 2-150 characters.');
    const other = db.prepare('SELECT id FROM auth_groups WHERE name = ? COLLATE NOCASE').get(name) as { id: number } | undefined;
    if (other && other.id !== existingId) throw bad(`A group named "${name}" already exists.`);
    out.name = name;
  }
  if (input.description !== undefined) out.description = String(input.description).trim().slice(0, 500);
  if (input.perms !== undefined) {
    if (!Array.isArray(input.perms)) throw bad('perms must be a list of permission codes.');
    const unknown = input.perms.filter((p) => !isPermission(p));
    if (unknown.length) throw bad(`Unknown permission: ${unknown.join(', ')}.`);
    out.perms = [...new Set(input.perms)];
  }
  if (input.members !== undefined) {
    if (!Array.isArray(input.members)) throw bad('members must be a list of user ids.');
    const ids = [...new Set(input.members.map(Number))];
    for (const id of ids) if (!getUserDb(id)) throw bad(`Unknown user id ${id}.`);
    out.members = ids;
  }
  return out;
}

function memberIds(groupId: number): number[] {
  return (db.prepare('SELECT user_id FROM auth_user_groups WHERE group_id = ?').all(groupId) as { user_id: number }[]).map((r) => r.user_id);
}

export function createGroup(input: GroupInput): GroupRow {
  if (!input.name) throw bad('Enter a group name.');
  const clean = cleanGroupInput(input, null);
  const id = db.transaction(() => {
    const info = db.prepare('INSERT INTO auth_groups (name, description, created_at) VALUES (?, ?, ?)').run(clean.name, clean.description ?? '', Date.now());
    const gid = Number(info.lastInsertRowid);
    writeGroup(gid, clean);
    return gid;
  })();
  notifyUsers(clean.members ?? []);
  return getGroup(id)!;
}

function writeGroup(gid: number, clean: GroupInput): void {
  if (clean.perms) {
    db.prepare('DELETE FROM auth_group_permissions WHERE group_id = ?').run(gid);
    const ins = db.prepare('INSERT INTO auth_group_permissions (group_id, perm) VALUES (?, ?)');
    for (const p of clean.perms) ins.run(gid, p);
  }
  if (clean.members) {
    db.prepare('DELETE FROM auth_user_groups WHERE group_id = ?').run(gid);
    const ins = db.prepare('INSERT INTO auth_user_groups (user_id, group_id) VALUES (?, ?)');
    for (const m of clean.members) ins.run(m, gid);
  }
}

export function updateGroup(id: number, input: GroupInput): GroupRow {
  const g = getGroup(id);
  if (!g) throw new HttpError(404, 'Group not found.');
  const clean = cleanGroupInput(input, id);
  const before = memberIds(id);
  db.transaction(() => {
    db.prepare('UPDATE auth_groups SET name = ?, description = ? WHERE id = ?').run(clean.name ?? g.name, clean.description ?? g.description, id);
    writeGroup(id, clean);
  })();
  notifyUsers([...before, ...memberIds(id)]);
  return getGroup(id)!;
}

export function deleteGroup(id: number): void {
  if (!getGroup(id)) throw new HttpError(404, 'Group not found.');
  const members = memberIds(id);
  db.transaction(() => {
    db.prepare('DELETE FROM auth_group_permissions WHERE group_id = ?').run(id);
    db.prepare('DELETE FROM auth_user_groups WHERE group_id = ?').run(id);
    db.prepare('DELETE FROM auth_groups WHERE id = ?').run(id);
  })();
  notifyUsers(members);
}

// ---- First-time setup --------------------------------------------------------------------------

let setupCode: string | null = null;
let setupBusy = false;
const normCode = (s: string) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** One-time code printed in the server terminal; needed to run the setup in the browser. */
export function currentSetupCode(): string | null {
  if (!setupRequired()) {
    setupCode = null;
    return null;
  }
  if (!setupCode) {
    const fromEnv = process.env.SETUP_CODE?.trim();
    if (fromEnv) setupCode = fromEnv;
    else {
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const bytes = crypto.randomBytes(8);
      const c = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
      setupCode = `${c.slice(0, 4)}-${c.slice(4)}`;
    }
  }
  return setupCode;
}

export function checkSetupCode(code: string): boolean {
  const c = currentSetupCode();
  return !!c && normCode(code).length > 0 && safeEqual(normCode(code), normCode(c));
}

export interface SetupInput {
  admin: { username: string; email: string; firstName?: string; lastName?: string; password: string };
  createDefaultGroups: boolean;
  /** Also create the demo accounts (operator, steward, reviewer) with this password. */
  demoPassword?: string | null;
}

/** Create the first superuser (and optionally the default groups and demo accounts). */
export async function runSetup(input: SetupInput): Promise<number> {
  if (!setupRequired()) throw new HttpError(409, 'Setup is already done. Sign in instead.');
  if (setupBusy) throw new HttpError(409, 'Setup is already running.');
  setupBusy = true;
  try {
    const a = input.admin ?? ({} as SetupInput['admin']);
    const fields = cleanUserInput({ username: a.username, email: a.email, firstName: a.firstName ?? '', lastName: a.lastName ?? '' }, null);
    if (!fields.username) throw bad('Enter a username for the administrator.');
    if (!fields.email) throw bad('Enter an email address for the administrator (needed for password resets).');
    checkPassword(a.password, fields);
    const demo = input.demoPassword ? String(input.demoPassword) : null;
    if (demo) {
      if (!input.createDefaultGroups) throw bad('Demo accounts need the default groups.');
      for (const d of DEMO_ACCOUNTS) {
        const problems = passwordProblems(demo, { username: d.username, firstName: d.firstName, lastName: d.lastName });
        if (problems.length) throw bad(`Demo password not accepted (account ${d.username}): ${problems.join(' ')}`);
      }
    }
    const adminHash = await hashPassword(a.password);
    const demoHash = demo ? await hashPassword(demo) : null;
    const now = Date.now();
    return db.transaction(() => {
      if (userCount() > 0) throw new HttpError(409, 'Setup is already done. Sign in instead.');
      const groupIds = new Map<string, number>();
      if (input.createDefaultGroups) {
        for (const g of DEFAULT_GROUPS) {
          const existing = db.prepare('SELECT id FROM auth_groups WHERE name = ? COLLATE NOCASE').get(g.name) as { id: number } | undefined;
          const gid = existing?.id ?? Number(db.prepare('INSERT INTO auth_groups (name, description, created_at) VALUES (?, ?, ?)').run(g.name, g.description, now).lastInsertRowid);
          writeGroup(gid, { perms: g.perms });
          groupIds.set(g.name, gid);
        }
      }
      const info = db
        .prepare('INSERT INTO auth_users (username, email, first_name, last_name, password, is_active, is_superuser, date_joined, password_changed_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)')
        .run(fields.username, fields.email, fields.firstName ?? '', fields.lastName ?? '', adminHash, now, now);
      if (demoHash) {
        for (const d of DEMO_ACCOUNTS) {
          if (byUsername(d.username)) continue;
          const uid = Number(
            db.prepare('INSERT INTO auth_users (username, email, first_name, last_name, password, is_active, is_superuser, date_joined, password_changed_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)').run(d.username, '', d.firstName, d.lastName, demoHash, now, now)
              .lastInsertRowid,
          );
          const gid = groupIds.get(d.group);
          if (gid) db.prepare('INSERT INTO auth_user_groups (user_id, group_id) VALUES (?, ?)').run(uid, gid);
        }
      }
      setupCode = null;
      return Number(info.lastInsertRowid);
    })();
  } finally {
    setupBusy = false;
  }
}

// ---- Housekeeping --------------------------------------------------------------------------------

export function purgeExpired(): void {
  const now = Date.now();
  db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(now);
  db.prepare('DELETE FROM auth_tokens WHERE expires_at <= ? OR (used_at IS NOT NULL AND used_at < ?)').run(now, now - 86_400_000);
}
