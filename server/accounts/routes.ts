// Accounts API.
//   /api/auth/*   first-time setup, sign in / out, own profile, password change and reset, own sessions
//   /api/admin/*  users, groups, permissions and email settings (needs auth.* permissions)
//
// Escalation rules for admins who are not superusers: they can only grant permissions they
// have themselves (directly or through a group), cannot create or change superusers, and
// cannot disable or delete their own account.

import express, { type Response } from 'express';
import { EMAIL_RE } from '../../shared/accounts';
import { hasPerm, PERMISSION_CODES, PERMISSIONS, type Permission } from '../../shared/constants';
import { audit } from '../audit';
import { actorOf, bearerToken, clientIp, requireAuth, requirePerm, type AuthedRequest } from '../auth';
import { emailConfigured, emailLog, emailView, inviteMail, passwordChangedMail, resetMail, saveSiteConfig, saveSmtp, sendMail, siteConfig, smtpConfig, testMail, validateSmtp, verifySmtp, type SmtpConfig } from './mail';
import {
  authenticate,
  changeOwnPassword,
  checkSetupCode,
  createGroup,
  createSession,
  createUser,
  createUserToken,
  deleteGroup,
  deleteSession,
  deleteUser,
  deleteUserSessions,
  findByEmail,
  getGroup,
  getUserRow,
  HttpError,
  limits,
  listGroups,
  listSessions,
  listUsers,
  peekToken,
  POLICY,
  redeemToken,
  runSetup,
  sessionFromToken,
  sessionUserOf,
  setPassword,
  setupRequired,
  setUnusable,
  unlockUser,
  updateGroup,
  updateOwnProfile,
  updateUser,
  userInfo,
  type Principal,
  type TokenPurpose,
} from './store';

const wrap = (fn: (req: AuthedRequest, res: Response) => unknown) => async (req: AuthedRequest, res: Response) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (e: any) {
    res.status(e instanceof HttpError ? e.status : (e?.status ?? 400)).json({ error: e?.message ?? String(e) });
  }
};
const idParam = (req: AuthedRequest) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid id.');
  return id;
};
const ua = (req: AuthedRequest) => String(req.get('user-agent') ?? '');
const linkFor = (purpose: TokenPurpose, token: string) => `${siteConfig().siteUrl}/${purpose === 'invite' ? 'invite' : 'reset-password'}/${token}`;

// ---- Policy helpers ---------------------------------------------------------------------------

function permsOfGroups(ids: number[]): Permission[] {
  const out = new Set<Permission>();
  for (const id of ids) for (const p of getGroup(id)?.perms ?? []) out.add(p);
  return [...out];
}

function assertCanGrant(actor: Principal, perms: Permission[], what: string): void {
  if (actor.isSuperuser) return;
  const missing = perms.filter((p) => !actor.perms.includes(p));
  if (missing.length) throw new HttpError(403, `You can only give permissions you have yourself. ${what} would give: ${missing.map((p) => PERMISSIONS[p].label).join(', ')}.`);
}

function assertCanManage(actor: Principal, target: { isSuperuser: boolean }): void {
  if (target.isSuperuser && !actor.isSuperuser) throw new HttpError(403, 'Only a superuser can change a superuser account.');
}

async function sendLink(userId: number, purpose: TokenPurpose, invitedBy: string): Promise<{ status: string; expiresAt: number }> {
  const u = userInfo(userId)!;
  if (!u.email) throw new HttpError(400, `${u.username} has no email address. Add one first.`);
  const { token, expiresAt } = createUserToken(userId, purpose);
  const link = linkFor(purpose, token);
  const mail = purpose === 'invite' ? inviteMail(u, link, POLICY.inviteTtlMs, invitedBy) : resetMail(u, link, POLICY.resetTtlMs);
  const status = await sendMail(mail);
  return { status, expiresAt };
}

function notifyPasswordChanged(userId: number): void {
  const u = userInfo(userId);
  if (u?.email) void sendMail(passwordChangedMail(u));
}

// ==============================================================================================
// /api/auth (no sign-in needed for setup, login and password reset)
// ==============================================================================================
export const authApi = express.Router();

authApi.get('/status', (_req, res) => res.json({ setupRequired: setupRequired(), siteName: siteConfig().siteName, emailConfigured: emailConfigured() }));

// ---- First-time setup (only while there are no users; needs the code from the server terminal) ----
function checkCode(req: AuthedRequest): void {
  if (!setupRequired()) throw new HttpError(409, 'Setup is already done. Sign in instead.');
  if (!limits.setup.hit(clientIp(req))) throw new HttpError(429, 'Too many attempts. Wait a few minutes.');
  if (!checkSetupCode(String(req.body?.code ?? ''))) throw new HttpError(403, 'Wrong setup code. Copy it from the terminal where the server is running.');
}

authApi.post('/setup/verify', wrap((req) => (checkCode(req), { ok: true })));

authApi.post(
  '/setup/test-email',
  wrap(async (req) => {
    checkCode(req);
    const to = String(req.body?.to ?? '').trim();
    if (!EMAIL_RE.test(to)) throw new HttpError(400, 'Enter the address to send the test email to.');
    const cfg = smtpConfig().source === 'environment' ? smtpConfig().config! : validateSmtp(req.body?.smtp ?? {});
    await sendMail(testMail(to, 'the first-time setup'), { config: cfg, throwOnError: true });
    return { ok: true };
  }),
);

authApi.post(
  '/setup',
  wrap(async (req) => {
    checkCode(req);
    const b = req.body ?? {};
    // Validate everything before creating the first user.
    const envSmtp = smtpConfig().source === 'environment';
    const smtp: SmtpConfig | null = !envSmtp && b.smtp && b.smtp.host ? validateSmtp(b.smtp) : null;
    if (b.site?.siteUrl && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/i.test(String(b.site.siteUrl).trim())) throw new HttpError(400, 'Site URL must start with http:// or https://');
    const adminId = await runSetup({ admin: b.admin, createDefaultGroups: b.createDefaultGroups !== false, demoPassword: b.demoPassword || null });
    saveSiteConfig({ siteName: b.site?.siteName, siteUrl: b.site?.siteUrl ?? '' });
    if (smtp) saveSmtp(smtp);
    const { token, principal } = createSession(adminId, { remember: false, ip: clientIp(req), userAgent: ua(req) });
    req.user = principal;
    audit(actorOf(req), 'auth.setup', `user:${principal.username}`, { defaultGroups: b.createDefaultGroups !== false, demoAccounts: !!b.demoPassword, smtp: envSmtp ? 'environment' : smtp ? 'database' : 'none' });
    return sessionUserOf(principal, token);
  }),
);

// ---- Sign in / out ----
authApi.post(
  '/login',
  wrap(async (req) => {
    const ip = clientIp(req);
    if (!limits.login.hit(ip)) throw new HttpError(429, 'Too many sign-in attempts from this device. Wait a few minutes and try again.');
    const { username, password, remember } = req.body ?? {};
    let uid: number;
    try {
      uid = await authenticate(String(username ?? ''), String(password ?? ''));
    } catch (e: any) {
      audit({ name: String(username ?? '').slice(0, 150) || '(empty)', role: 'anonymous' }, 'auth.login_failed', 'auth', { ip, reason: e?.message });
      throw e;
    }
    const { token, principal } = createSession(uid, { remember: !!remember, ip, userAgent: ua(req) });
    req.user = principal;
    audit(actorOf(req), 'auth.login', `user:${principal.username}`, { ip, remember: !!remember });
    return sessionUserOf(principal, token);
  }),
);

authApi.post(
  '/logout',
  wrap((req) => {
    if (req.user) {
      audit(actorOf(req), 'auth.logout', `user:${req.user.username}`, {});
      deleteSession(req.user.sessionId);
    }
    return { ok: true };
  }),
);

// ---- Password reset (always answers the same, so it does not reveal who has an account) ----
authApi.post(
  '/password/reset',
  wrap((req) => {
    const ip = clientIp(req);
    const email = String(req.body?.email ?? '').trim();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address.');
    if (!limits.reset.hit(ip)) throw new HttpError(429, 'Too many requests. Wait a few minutes and try again.');
    const u = findByEmail(email);
    if (u && u.isActive && limits.resetPerAddress.hit(email.toLowerCase())) {
      const purpose: TokenPurpose = u.hasPassword ? 'reset' : 'invite';
      // Not awaited: answering after the SMTP round-trip would reveal that the address exists.
      void sendLink(u.id, purpose, 'An administrator').catch(() => {});
      audit({ name: u.username, role: 'anonymous' }, 'auth.password_reset_requested', `user:${u.username}`, { ip });
    }
    return { ok: true, message: 'If an account uses this address, we sent it a link to set a new password. Check your inbox (and spam folder).' };
  }),
);

authApi.get(
  '/password/reset/:token',
  wrap((req) => {
    if (!limits.token.hit(clientIp(req))) throw new HttpError(429, 'Too many requests. Wait a few minutes.');
    const t = peekToken(String(req.params.token));
    return t ? { valid: true, purpose: t.purpose, username: t.username, firstName: t.firstName, email: t.email } : { valid: false };
  }),
);

authApi.post(
  '/password/reset/confirm',
  wrap(async (req) => {
    if (!limits.token.hit(clientIp(req))) throw new HttpError(429, 'Too many requests. Wait a few minutes.');
    const { token, password } = req.body ?? {};
    const r = await redeemToken(String(token ?? ''), String(password ?? ''));
    const u = userInfo(r.userId)!;
    audit({ name: u.username, role: 'user' }, r.purpose === 'invite' ? 'auth.invite_accepted' : 'auth.password_reset', `user:${u.username}`, { ip: clientIp(req) });
    if (r.purpose === 'reset') notifyPasswordChanged(r.userId);
    return { ok: true, username: u.username };
  }),
);

// ---- Own account ----
authApi.get('/me', requireAuth, (req: AuthedRequest, res) => res.json(sessionUserOf(req.user!, bearerToken(req)!)));

authApi.patch(
  '/me',
  requireAuth,
  wrap(async (req) => {
    const { firstName, lastName, email, currentPassword } = req.body ?? {};
    await updateOwnProfile(req.user!, { firstName, lastName, email, currentPassword });
    audit(actorOf(req), 'auth.profile_update', `user:${req.user!.username}`, { fields: Object.keys(req.body ?? {}).filter((k) => k !== 'currentPassword') });
    return sessionUserOf(sessionFromToken(bearerToken(req))!, bearerToken(req)!);
  }),
);

authApi.post(
  '/password/change',
  requireAuth,
  wrap(async (req) => {
    const { currentPassword, newPassword } = req.body ?? {};
    await changeOwnPassword(req.user!, String(currentPassword ?? ''), String(newPassword ?? ''));
    audit(actorOf(req), 'auth.password_change', `user:${req.user!.username}`, {});
    notifyPasswordChanged(req.user!.id);
    return { ok: true, message: 'Password changed. Your other devices were signed out.' };
  }),
);

authApi.get('/sessions', requireAuth, (req: AuthedRequest, res) => res.json(listSessions(req.user!.id, req.user!.sessionId)));

authApi.delete(
  '/sessions/:id',
  requireAuth,
  wrap((req) => {
    const id = idParam(req);
    if (!listSessions(req.user!.id, null).some((s) => s.id === id)) throw new HttpError(404, 'Session not found.');
    deleteSession(id);
    audit(actorOf(req), 'auth.session_revoke', `user:${req.user!.username}`, { session: id });
    return { ok: true };
  }),
);

authApi.post(
  '/sessions/revoke-others',
  requireAuth,
  wrap((req) => {
    const n = deleteUserSessions(req.user!.id, req.user!.sessionId);
    audit(actorOf(req), 'auth.session_revoke_others', `user:${req.user!.username}`, { count: n });
    return { ok: true, count: n };
  }),
);

// ==============================================================================================
// /api/admin (mounted after requireAuth)
// ==============================================================================================
export const adminApi = express.Router();

adminApi.get('/permissions', (_req, res) => res.json(PERMISSION_CODES.map((code) => ({ code, ...PERMISSIONS[code] }))));

// ---- Users ----
adminApi.get(
  '/users',
  requirePerm('auth.view_user'),
  wrap((req) => listUsers({ q: String(req.query.q ?? ''), groupId: Number(req.query.group) || undefined, status: String(req.query.status ?? '') })),
);

adminApi.get(
  '/users/:id',
  requirePerm('auth.view_user'),
  wrap((req) => {
    const u = getUserRow(idParam(req));
    if (!u) throw new HttpError(404, 'User not found.');
    return { ...u, sessions: listSessions(u.id, null) };
  }),
);

adminApi.post(
  '/users',
  requirePerm('auth.add_user'),
  wrap(async (req) => {
    const actor = req.user!;
    const b = req.body ?? {};
    if (b.isSuperuser && !actor.isSuperuser) throw new HttpError(403, 'Only a superuser can create a superuser.');
    const groups: number[] = Array.isArray(b.groups) ? b.groups.map(Number) : [];
    const perms: string[] = Array.isArray(b.perms) ? b.perms : [];
    assertCanGrant(actor, permsOfGroups(groups), 'These groups');
    assertCanGrant(actor, perms.filter((p): p is Permission => p in PERMISSIONS), 'These permissions');
    if ((groups.length || perms.length) && !hasPerm(actor, 'auth.change_user')) throw new HttpError(403, 'Setting groups or permissions also needs the "change users" permission.');
    const invite = !!b.sendInvite;
    if (invite && !String(b.email ?? '').trim()) throw new HttpError(400, 'An invite needs an email address.');
    const id = await createUser({ username: b.username, email: b.email ?? '', firstName: b.firstName ?? '', lastName: b.lastName ?? '', isActive: b.isActive !== false, isSuperuser: !!b.isSuperuser, groups, perms, password: invite ? null : b.password || null });
    const u = getUserRow(id)!;
    let email: { status: string; expiresAt: number } | null = null;
    if (invite) email = await sendLink(id, 'invite', actorOf(req).name);
    audit(actorOf(req), 'auth.user_create', `user:${u.username}`, { superuser: u.isSuperuser, groups: u.groups.map((g) => g.name), perms, invite, emailStatus: email?.status });
    return { user: u, email };
  }),
);

adminApi.patch(
  '/users/:id',
  requirePerm('auth.change_user'),
  wrap((req) => {
    const actor = req.user!;
    const id = idParam(req);
    const target = getUserRow(id);
    if (!target) throw new HttpError(404, 'User not found.');
    assertCanManage(actor, target);
    const b = req.body ?? {};
    if (b.isSuperuser !== undefined && !!b.isSuperuser !== target.isSuperuser && !actor.isSuperuser) throw new HttpError(403, 'Only a superuser can change the superuser status.');
    if (id === actor.id && b.isActive === false) throw new HttpError(400, 'You cannot disable your own account.');
    if (id === actor.id && b.isSuperuser === false && target.isSuperuser) throw new HttpError(400, 'You cannot remove your own superuser status. Ask another superuser.');
    if (Array.isArray(b.groups)) {
      const before = new Set(target.groups.map((g) => g.id));
      assertCanGrant(actor, permsOfGroups(b.groups.map(Number).filter((g: number) => !before.has(g))), 'Adding these groups');
    }
    if (Array.isArray(b.perms)) {
      const before = new Set<string>(target.userPerms);
      assertCanGrant(actor, b.perms.filter((p: string): p is Permission => p in PERMISSIONS && !before.has(p)), 'Adding these permissions');
    }
    const u = updateUser(id, { username: b.username, email: b.email, firstName: b.firstName, lastName: b.lastName, isActive: b.isActive, isSuperuser: b.isSuperuser, groups: b.groups, perms: b.perms });
    audit(actorOf(req), 'auth.user_update', `user:${u.username}`, { fields: Object.keys(b), active: u.isActive, superuser: u.isSuperuser, groups: u.groups.map((g) => g.name), perms: u.userPerms });
    return u;
  }),
);

function managed(req: AuthedRequest) {
  const id = idParam(req);
  const target = getUserRow(id);
  if (!target) throw new HttpError(404, 'User not found.');
  assertCanManage(req.user!, target);
  return target;
}

adminApi.post(
  '/users/:id/password',
  requirePerm('auth.change_user'),
  wrap(async (req) => {
    const t = managed(req);
    await setPassword(t.id, String(req.body?.password ?? ''), t.id === req.user!.id ? { exceptSessionId: req.user!.sessionId } : {});
    audit(actorOf(req), 'auth.user_set_password', `user:${t.username}`, {});
    notifyPasswordChanged(t.id);
    return { ok: true };
  }),
);

adminApi.post(
  '/users/:id/send-reset',
  requirePerm('auth.change_user'),
  wrap(async (req) => {
    const t = managed(req);
    const purpose: TokenPurpose = t.hasPassword ? 'reset' : 'invite';
    const r = await sendLink(t.id, purpose, actorOf(req).name);
    audit(actorOf(req), purpose === 'invite' ? 'auth.user_invite_sent' : 'auth.user_reset_sent', `user:${t.username}`, { emailStatus: r.status });
    return { ok: true, purpose, ...r };
  }),
);

adminApi.post(
  '/users/:id/set-unusable',
  requirePerm('auth.change_user'),
  wrap((req) => {
    const t = managed(req);
    if (t.id === req.user!.id) throw new HttpError(400, 'You cannot remove your own password.');
    setUnusable(t.id);
    audit(actorOf(req), 'auth.user_set_unusable', `user:${t.username}`, {});
    return { ok: true };
  }),
);

adminApi.post(
  '/users/:id/unlock',
  requirePerm('auth.change_user'),
  wrap((req) => {
    const t = managed(req);
    unlockUser(t.id);
    audit(actorOf(req), 'auth.user_unlock', `user:${t.username}`, {});
    return { ok: true };
  }),
);

adminApi.post(
  '/users/:id/logout-all',
  requirePerm('auth.change_user'),
  wrap((req) => {
    const t = managed(req);
    const n = deleteUserSessions(t.id, t.id === req.user!.id ? req.user!.sessionId : undefined);
    audit(actorOf(req), 'auth.user_logout_all', `user:${t.username}`, { count: n });
    return { ok: true, count: n };
  }),
);

adminApi.delete(
  '/users/:id',
  requirePerm('auth.delete_user'),
  wrap((req) => {
    const t = managed(req);
    if (t.id === req.user!.id) throw new HttpError(400, 'You cannot delete your own account.');
    deleteUser(t.id);
    audit(actorOf(req), 'auth.user_delete', `user:${t.username}`, {});
    return { ok: true };
  }),
);

// ---- Groups ----
adminApi.get('/groups', requirePerm('auth.view_group'), wrap(() => listGroups()));

adminApi.get(
  '/groups/:id',
  requirePerm('auth.view_group'),
  wrap((req) => {
    const g = getGroup(idParam(req));
    if (!g) throw new HttpError(404, 'Group not found.');
    return g;
  }),
);

function checkMembers(req: AuthedRequest, groupPerms: Permission[], added: number[]): void {
  if (!added.length) return;
  if (!hasPerm(req.user, 'auth.change_user')) throw new HttpError(403, 'Changing group members also needs the "change users" permission.');
  assertCanGrant(req.user!, groupPerms, 'Adding members to this group');
}

adminApi.post(
  '/groups',
  requirePerm('auth.add_group'),
  wrap((req) => {
    const b = req.body ?? {};
    const perms: Permission[] = (Array.isArray(b.perms) ? b.perms : []).filter((p: string): p is Permission => p in PERMISSIONS);
    assertCanGrant(req.user!, perms, 'This group');
    const members: number[] = Array.isArray(b.members) ? b.members.map(Number) : [];
    checkMembers(req, perms, members);
    const g = createGroup({ name: b.name, description: b.description ?? '', perms: b.perms ?? [], members });
    audit(actorOf(req), 'auth.group_create', `group:${g.name}`, { perms: g.perms, members: g.members.map((m) => m.username) });
    return g;
  }),
);

adminApi.patch(
  '/groups/:id',
  requirePerm('auth.change_group'),
  wrap((req) => {
    const id = idParam(req);
    const g = getGroup(id);
    if (!g) throw new HttpError(404, 'Group not found.');
    const b = req.body ?? {};
    const nextPerms: Permission[] = Array.isArray(b.perms) ? b.perms.filter((p: string): p is Permission => p in PERMISSIONS) : g.perms;
    assertCanGrant(req.user!, nextPerms.filter((p) => !g.perms.includes(p)), 'Adding these permissions');
    if (Array.isArray(b.members)) {
      const next: number[] = [...new Set<number>(b.members.map(Number))];
      const before = new Set(g.members.map((m) => m.id));
      const changed = next.length !== before.size || next.some((m) => !before.has(m));
      if (changed && !hasPerm(req.user, 'auth.change_user')) throw new HttpError(403, 'Changing group members also needs the "change users" permission.');
      checkMembers(req, nextPerms, next.filter((m) => !before.has(m)));
    }
    const out = updateGroup(id, { name: b.name, description: b.description, perms: b.perms, members: b.members });
    audit(actorOf(req), 'auth.group_update', `group:${out.name}`, { perms: out.perms, members: out.members.map((m) => m.username) });
    return out;
  }),
);

adminApi.delete(
  '/groups/:id',
  requirePerm('auth.delete_group'),
  wrap((req) => {
    const g = getGroup(idParam(req));
    if (!g) throw new HttpError(404, 'Group not found.');
    deleteGroup(g.id);
    audit(actorOf(req), 'auth.group_delete', `group:${g.name}`, { members: g.members.map((m) => m.username) });
    return { ok: true };
  }),
);

// ---- Email (SMTP) and site settings ----
adminApi.get('/email', requirePerm('auth.manage_email'), wrap(() => ({ config: emailView(), urlFromEnv: siteConfig().urlFromEnv, log: emailLog(100) })));

adminApi.put(
  '/email',
  requirePerm('auth.manage_email'),
  wrap((req) => {
    const b = req.body ?? {};
    if (b.site) saveSiteConfig({ siteName: b.site.siteName, siteUrl: b.site.siteUrl });
    if (b.smtp !== undefined) saveSmtp(b.smtp && b.smtp.host ? b.smtp : null);
    audit(actorOf(req), 'auth.email_settings', 'email', { smtpHost: emailView().host, source: emailView().source, siteUrl: siteConfig().siteUrl });
    return { config: emailView(), urlFromEnv: siteConfig().urlFromEnv, log: emailLog(100) };
  }),
);

adminApi.post(
  '/email/test',
  requirePerm('auth.manage_email'),
  wrap(async (req) => {
    const to = String(req.body?.to ?? '').trim() || req.user!.email;
    if (!EMAIL_RE.test(to)) throw new HttpError(400, 'Enter the address to send the test email to.');
    const status = await sendMail(testMail(to, actorOf(req).name), { throwOnError: true });
    audit(actorOf(req), 'auth.email_test', `email:${to}`, { status });
    return { ok: true, status };
  }),
);

adminApi.post(
  '/email/verify',
  requirePerm('auth.manage_email'),
  wrap(async () => {
    await verifySmtp();
    return { ok: true };
  }),
);
