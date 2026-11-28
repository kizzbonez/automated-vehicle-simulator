// End-to-end checks of the accounts system (sign-in, setup, reset, invites, sessions,
// permissions, escalation rules, WebSocket auth, real SMTP delivery).
// Uses a throwaway database in the system temp folder: no real data, no training.
//
//   npm run test:accounts

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'av-accounts-test-'));
process.env.DATA_DIR = tmp;
process.env.EMAIL_BACKEND = 'memory';
process.env.WS_RECHECK_MS = '250'; // re-check open WebSockets quickly in this test
for (const k of ['SMTP_HOST', 'APP_URL', 'SITE_NAME', 'SETUP_CODE', 'SESSION_IDLE_HOURS', 'SESSION_REMEMBER_DAYS', 'PASSWORD_RESET_HOURS', 'INVITE_DAYS', 'LOGIN_MAX_FAILURES', 'LOGIN_LOCK_MINUTES']) delete process.env[k];

const express = (await import('express')).default;
const WebSocket = (await import('ws')).default;
const { authMiddleware, requireAuth } = await import('../server/auth');
const { authApi, adminApi } = await import('../server/accounts/routes');
const store = await import('../server/accounts/store');
const mail = await import('../server/accounts/mail');
const { outbox } = mail;
const { attachHub } = await import('../server/hub');

const app = express();
app.use(express.json());
app.use(authMiddleware);
const api = express.Router();
api.use('/auth', authApi);
api.use(requireAuth);
api.use('/admin', adminApi);
api.get('/protected', (_req, res) => res.json({ ok: true }));
app.use('/api', api);
const server = http.createServer(app);
attachHub(server, (token) => {
  const p = store.sessionFromToken(token);
  return p ? { sessionId: p.sessionId, userId: p.id } : null;
});
await new Promise<void>((r) => server.listen(0, r));
const port = (server.address() as any).port;
const base = `http://127.0.0.1:${port}/api`;

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -> ${JSON.stringify(extra)}`}`);
}
async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}
const linkToken = (text: string) => text.match(/\/(?:reset-password|invite)\/([A-Za-z0-9_-]+)/)?.[1] ?? '';
/** Connect, sign in with the first message (as the dashboard does), report open or the close code. */
function wsClose(token: string | null): Promise<number | 'open'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token: token ?? '' }));
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          resolve('open');
          ws.close();
        }
      }, 200);
    });
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => {});
  });
}

// ---- 1. First-time setup -----------------------------------------------------------------
let r = await call('GET', '/auth/status');
check('status: setup required on an empty database', r.data?.setupRequired === true, r.data);
r = await call('GET', '/protected');
check('protected route without session -> 401', r.status === 401, r);
r = await call('POST', '/auth/setup', { code: 'WRONG-CODE', admin: { username: 'admin', email: 'admin@example.com', password: 'Str0ng!Passw0rd' } });
check('setup with wrong code -> 403', r.status === 403, r);
const code = store.currentSetupCode()!;
r = await call('POST', '/auth/setup', { code, admin: { username: 'admin', email: 'admin@example.com', password: 'password' } });
check('setup rejects a weak password', r.status === 400 && /too common|at least/i.test(r.data?.error), r);
r = await call('POST', '/auth/setup', { code: code.toLowerCase().replace('-', ' '), admin: { username: 'admin', email: 'admin@example.com', firstName: 'Ada', lastName: 'Admin', password: 'Str0ng!Passw0rd' }, site: { siteName: 'Test AV', siteUrl: 'http://localhost:5173' }, createDefaultGroups: true, demoPassword: 'Demo!Pass2026' });
check('setup with code (any case/spacing) creates the superuser', r.status === 200 && r.data?.isSuperuser === true && r.data?.token, r);
const adminToken: string = r.data?.token;
r = await call('GET', '/auth/status');
check('status: setup no longer required', r.data?.setupRequired === false, r.data);
r = await call('POST', '/auth/setup', { code, admin: { username: 'evil', email: 'e@x.com', password: 'Str0ng!Passw0rd2' } });
check('second setup is refused', r.status === 409, r);
r = await call('GET', '/admin/groups', undefined, adminToken);
check('default groups created (4)', r.status === 200 && r.data.length === 4, r.data?.map?.((g: any) => g.name));
const groups: Record<string, any> = Object.fromEntries((r.data ?? []).map((g: any) => [g.name, g]));
r = await call('GET', '/admin/users', undefined, adminToken);
check('demo accounts created (admin + 3)', r.data?.length === 4, r.data?.map?.((u: any) => u.username));

// ---- 2. Login, lockout, permissions -------------------------------------------------------
r = await call('POST', '/auth/login', { username: 'reviewer', password: 'Demo!Pass2026' });
check('demo reviewer signs in', r.status === 200 && r.data?.perms.includes('models.approve') && !r.data?.perms.includes('auth.view_user'), r.data);
const reviewerToken: string = r.data?.token;
r = await call('GET', '/admin/users', undefined, reviewerToken);
check('reviewer cannot list users -> 403', r.status === 403, r);
r = await call('POST', '/auth/login', { username: 'ADMIN@example.com', password: 'Str0ng!Passw0rd' });
check('sign in by email, case-insensitive', r.status === 200, r);
for (let i = 0; i < 5; i++) r = await call('POST', '/auth/login', { username: 'operator', password: 'wrong-password' });
check('5th wrong password still says wrong password', r.status === 400, r);
r = await call('POST', '/auth/login', { username: 'operator', password: 'Demo!Pass2026' });
check('account locked after 5 failures, even with the right password', r.status === 429 && /Try again/.test(r.data?.error), r);
const opId = (await call('GET', '/admin/users?q=operator', undefined, adminToken)).data[0].id;
r = await call('POST', `/admin/users/${opId}/unlock`, {}, adminToken);
r = await call('POST', '/auth/login', { username: 'operator', password: 'Demo!Pass2026' });
check('unlock lets the user sign in', r.status === 200, r);
r = await call('POST', '/auth/login', { username: 'nobody', password: 'whatever123' });
check('unknown user: same generic error', r.status === 400 && /Wrong username/.test(r.data?.error), r);

// ---- 3. Invite flow ------------------------------------------------------------------------
outbox.length = 0;
r = await call('POST', '/admin/users', { username: 'newbie', email: 'newbie@example.com', firstName: 'New', lastName: 'Bie', groups: [groups['Operator'].id], sendInvite: true }, adminToken);
check('admin creates user with invite', r.status === 200 && r.data?.user?.hasPassword === false, r);
const newbieId = r.data?.user?.id;
check('invite email sent', outbox.length === 1 && outbox[0].to === 'newbie@example.com' && /invite/.test(outbox[0].text), outbox);
const inviteToken = linkToken(outbox[0]?.text ?? '');
r = await call('POST', '/auth/login', { username: 'newbie', password: 'anything12345' });
check('invited user cannot sign in before setting a password', r.status === 400, r);
r = await call('GET', `/auth/password/reset/${inviteToken}`);
check('invite link is valid', r.data?.valid === true && r.data?.purpose === 'invite' && r.data?.username === 'newbie', r.data);
r = await call('POST', '/auth/password/reset/confirm', { token: inviteToken, password: 'newbie' + '2026!' });
check('password similar to username rejected', r.status === 400 && /similar/i.test(r.data?.error), r);
r = await call('POST', '/auth/password/reset/confirm', { token: inviteToken, password: 'Blue-Jeepney-42' });
check('invite accepted', r.status === 200, r);
r = await call('POST', '/auth/password/reset/confirm', { token: inviteToken, password: 'Blue-Jeepney-43' });
check('invite link works only once', r.status === 400, r);
r = await call('POST', '/auth/login', { username: 'newbie', password: 'Blue-Jeepney-42', remember: true });
check('invited user signs in (remember me)', r.status === 200 && r.data?.remember === true && r.data?.groups.includes('Operator'), r.data);
const newbieToken: string = r.data?.token;

// ---- 4. Password reset by email ------------------------------------------------------------
outbox.length = 0;
r = await call('POST', '/auth/password/reset', { email: 'nobody@example.com' });
const unknownMsg = r.data?.message;
r = await call('POST', '/auth/password/reset', { email: 'NEWBIE@example.com' });
check('reset answer is the same for known and unknown addresses', r.status === 200 && r.data?.message === unknownMsg, r);
await new Promise((res) => setTimeout(res, 300));
check('reset email sent only for the real account', outbox.length === 1 && outbox[0].to === 'newbie@example.com', outbox.map((m) => m.to));
const resetToken = linkToken(outbox[0]?.text ?? '');
r = await call('POST', '/auth/password/reset/confirm', { token: resetToken, password: 'Red-Tricycle-77' });
check('reset confirmed', r.status === 200, r);
r = await call('GET', '/auth/me', undefined, newbieToken);
check('reset signs out existing sessions', r.status === 401, r);
r = await call('POST', '/auth/login', { username: 'newbie', password: 'Red-Tricycle-77' });
check('sign in with the new password', r.status === 200, r);
let nb1: string = r.data?.token;
const nb2: string = (await call('POST', '/auth/login', { username: 'newbie', password: 'Red-Tricycle-77' })).data?.token;

// ---- 5. Own account: sessions, change password, profile -------------------------------------
r = await call('GET', '/auth/sessions', undefined, nb1);
check('two active sessions listed, one marked current', r.data?.length === 2 && r.data.filter((s: any) => s.current).length === 1, r.data);
check('websocket refused without a token (4401)', (await wsClose(null)) === 4401);
check('websocket accepted with a valid token', (await wsClose(nb2)) === 'open');
r = await call('POST', '/auth/password/change', { currentPassword: 'wrong', newPassword: 'Green-Bus-1234' }, nb1);
check('change password needs the current one', r.status === 400, r);
r = await call('POST', '/auth/password/change', { currentPassword: 'Red-Tricycle-77', newPassword: 'Green-Bus-1234' }, nb1);
check('password changed', r.status === 200, r);
check('this session stays signed in', (await call('GET', '/auth/me', undefined, nb1)).status === 200);
check('the other session was signed out', (await call('GET', '/auth/me', undefined, nb2)).status === 401);
check('websocket refused for the revoked session', (await wsClose(nb2)) === 4401);
r = await call('PATCH', '/auth/me', { email: 'other@example.com' }, nb1);
check('changing own email needs the current password', r.status === 400, r);
r = await call('PATCH', '/auth/me', { email: 'admin@example.com', currentPassword: 'Green-Bus-1234' }, nb1);
check('email must be unique', r.status === 400 && /already uses/.test(r.data?.error), r);
r = await call('PATCH', '/auth/me', { firstName: 'Newer', email: 'newbie2@example.com', currentPassword: 'Green-Bus-1234' }, nb1);
check('profile updated', r.status === 200 && r.data?.firstName === 'Newer' && r.data?.email === 'newbie2@example.com', r.data);
r = await call('POST', '/auth/logout', {}, nb1);
check('logout ends the session', (await call('GET', '/auth/me', undefined, nb1)).status === 401);

// ---- 6. Escalation rules for a non-superuser account admin ------------------------------------
r = await call('POST', '/admin/users', { username: 'useradmin', email: 'ua@example.com', password: 'Purple-Cone-555', groups: [groups['Account Administrator'].id] }, adminToken);
check('superuser creates an account admin', r.status === 200, r);
const uaId = r.data?.user?.id;
const uaToken: string = (await call('POST', '/auth/login', { username: 'useradmin', password: 'Purple-Cone-555' })).data?.token;
r = await call('PATCH', `/admin/users/${uaId}`, { groups: [groups['Account Administrator'].id, groups['ML Engineer / Safety Reviewer'].id] }, uaToken);
check('account admin cannot add self to a group with permissions they lack', r.status === 403, r);
r = await call('PATCH', `/admin/users/${uaId}`, { perms: ['deploy'] }, uaToken);
check('account admin cannot grant self a permission they lack', r.status === 403, r);
r = await call('POST', '/admin/users', { username: 'boss', email: 'boss@example.com', password: 'Orange-Lane-999', isSuperuser: true }, uaToken);
check('account admin cannot create a superuser', r.status === 403, r);
const adminId = (await call('GET', '/admin/users?status=superuser', undefined, adminToken)).data[0].id;
r = await call('POST', `/admin/users/${adminId}/password`, { password: 'Hijack-Attempt-1' }, uaToken);
check('account admin cannot reset a superuser password', r.status === 403, r);
r = await call('PATCH', `/admin/groups/${groups['Account Administrator'].id}`, { perms: [...groups['Account Administrator'].perms, 'deploy'] }, uaToken);
check('account admin cannot add a permission they lack to a group', r.status === 403, r);
r = await call('PATCH', `/admin/users/${newbieId}`, { groups: [groups['Operator'].id], isActive: false }, uaToken);
check('account admin can disable a normal user', r.status === 200 && r.data?.isActive === false, r);
r = await call('POST', '/auth/login', { username: 'newbie', password: 'Green-Bus-1234' });
check('disabled user cannot sign in', r.status === 403, r);
r = await call('DELETE', `/admin/users/${uaId}`, undefined, uaToken);
check('cannot delete own account', r.status === 400, r);

// ---- 7. Last superuser protection, groups CRUD, email settings ------------------------------
r = await call('PATCH', `/admin/users/${adminId}`, { isSuperuser: false }, adminToken);
check('cannot remove own superuser status', r.status === 400, r);
r = await call('DELETE', `/admin/users/${adminId}`, undefined, adminToken);
check('cannot delete yourself / last superuser', r.status === 400, r);
r = await call('POST', '/admin/groups', { name: 'Night shift', description: 'test', perms: ['alerts.ack'], members: [opId] }, adminToken);
check('create group with members', r.status === 200 && r.data?.members?.length === 1, r);
const gid = r.data?.id;
r = await call('POST', '/admin/groups', { name: 'night SHIFT' }, adminToken);
check('group names are unique (case-insensitive)', r.status === 400, r);
r = await call('DELETE', `/admin/groups/${gid}`, undefined, adminToken);
check('delete group', r.status === 200);
r = await call('PUT', '/admin/email', { smtp: { host: 'smtp.example.com', port: 587, user: 'u', password: 'secret', from: 'AV <no-reply@example.com>' }, site: { siteUrl: 'https://av.example.com/', siteName: 'AV' } }, adminToken);
check('save SMTP settings; password never returned', r.status === 200 && r.data?.config?.passwordSet === true && !JSON.stringify(r.data).includes('secret') && r.data?.config?.siteUrl === 'https://av.example.com', r.data?.config);
r = await call('GET', '/admin/email', undefined, reviewerToken);
check('email settings need auth.manage_email', r.status === 403, r);


// ---- 8. Security review findings (each was reproduced before the fix) ----------------------------
const { db } = await import('../server/db');
const clearIpLimits = () => {
  (store.limits.login as any).hits.clear();
  (store.limits.reset as any).hits.clear();
  (store.limits.resetPerAddress as any).hits.clear();
};
clearIpLimits();
const superTok = (await call('POST', '/auth/login', { username: 'admin', password: 'Str0ng!Passw0rd' })).data?.token as string;
const uaTok2 = (await call('POST', '/auth/login', { username: 'useradmin', password: 'Purple-Cone-555' })).data?.token as string;
const mlGroup = groups['ML Engineer / Safety Reviewer'].id;

// Email settings: only superusers may point SMTP / the site URL elsewhere (reset-link hijack).
r = await call('PUT', '/admin/email', { smtp: { host: 'evil.example', port: 25, user: 'x', password: '', from: 'x@evil.example' } }, uaTok2);
check('account admin cannot change SMTP (403)', r.status === 403, r);
r = await call('PUT', '/admin/email', { site: { siteUrl: 'https://evil.example' } }, uaTok2);
check('account admin cannot change the site URL (403)', r.status === 403, r);
r = await call('GET', '/admin/email', undefined, uaTok2);
check('account admin can still view email settings and log', r.status === 200, r);
// Saved SMTP password is not reused for a different server.
await call('PUT', '/admin/email', { smtp: { host: 'smtp.a.example', port: 587, user: 'u', password: 'secret-a', from: 'a@a.example' } }, superTok);
r = await call('PUT', '/admin/email', { smtp: { host: 'smtp.a.example', port: 587, user: 'u', password: '', from: 'b@a.example' } }, superTok);
check('empty password keeps the saved one for the same server', r.data?.config?.passwordSet === true, r.data?.config);
r = await call('PUT', '/admin/email', { smtp: { host: 'smtp.other.example', port: 587, user: 'u', password: '', from: 'b@a.example' } }, superTok);
check('changing the server drops the saved password', r.data?.config?.passwordSet === false, r.data?.config);

// Credentials of a user with more permissions: superuser only.
r = await call('POST', '/admin/users', { username: 'mlperson', email: 'ml@example.com', password: 'Teal-Sensor-404', groups: [mlGroup] }, superTok);
const mlId = r.data?.user?.id;
r = await call('POST', `/admin/users/${mlId}/password`, { password: 'Taken-Over-1234' }, uaTok2);
check('account admin cannot set the password of a more powerful user', r.status === 403, r);
r = await call('PATCH', `/admin/users/${mlId}`, { email: 'attacker@example.com' }, uaTok2);
check('account admin cannot change that user’s email', r.status === 403, r);
r = await call('POST', `/admin/users/${mlId}/set-unusable`, {}, uaTok2);
check('account admin cannot remove that user’s password', r.status === 403, r);
r = await call('PATCH', `/admin/users/${mlId}`, { firstName: 'Mila' }, uaTok2);
check('account admin can still edit that user’s name', r.status === 200, r);
outbox.length = 0;
r = await call('POST', `/admin/users/${mlId}/send-reset`, {}, uaTok2);
check('account admin can email them a reset link (to their own address)', r.status === 200 && outbox.at(-1)?.to === 'ml@example.com', r);

// A reset link stops working when the email address changes.
const oldLink = linkToken(outbox.at(-1)?.text ?? '');
await call('PATCH', `/admin/users/${mlId}`, { email: 'ml.new@example.com' }, superTok);
r = await call('POST', '/auth/password/reset/confirm', { token: oldLink, password: 'Teal-Sensor-405' });
check('reset link sent to the old address no longer works', r.status === 400, r);

// Own credentials through the admin API: refused (they go through My account).
const uaId2 = (await call('GET', '/admin/users?q=useradmin', undefined, superTok)).data[0].id;
r = await call('POST', `/admin/users/${uaId2}/password`, { password: 'New-Own-Pass-77' }, uaTok2);
check('own password cannot be set through the admin API', r.status === 400, r);
r = await call('PATCH', `/admin/users/${uaId2}`, { email: 'ua2@example.com' }, uaTok2);
check('own email cannot be changed through the admin API', r.status === 400, r);
r = await call('PATCH', `/admin/users/${uaId2}`, { isActive: 0 }, uaTok2);
check('isActive: 0 on yourself is refused like false', r.status === 400, r);

// Lockout: parallel wrong guesses are all counted; unknown names answer like locked ones.
clearIpLimits();
await call('POST', '/admin/users', { username: 'racer', email: 'racer@example.com', password: 'Fast-Racer-2026' }, superTok);
await Promise.all(Array.from({ length: 8 }, () => call('POST', '/auth/login', { username: 'racer', password: 'wrong-guess-xx' })));
r = await call('POST', '/auth/login', { username: 'racer', password: 'Fast-Racer-2026' });
check('8 parallel wrong guesses lock the account', r.status === 429, r);
clearIpLimits();
const lockedMsg = r.data?.error;
let last: any = null;
for (let i = 0; i < 6; i++) last = await call('POST', '/auth/login', { username: 'ghost-user', password: 'whatever-123' });
check('unknown username gets the same lockout answer', last.status === 429 && last.data?.error === lockedMsg, last);
clearIpLimits();
await call('POST', '/auth/login', { username: 'Hunter2-My-Real-Password', password: 'x' });
const leaked = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE actor LIKE '%Hunter2%' OR details LIKE '%Hunter2%' OR target LIKE '%Hunter2%'").get() as { n: number };
check('failed sign-in does not log the typed text', leaked.n === 0, leaked);
r = await call('POST', '/auth/login', { username: 'operator', password: 'Demo!Pass2026' });
check('successful sign-ins do not use up the per-IP limit', r.status === 200, r);

// A sign-in with the old password that starts just after a password reset (while the reset
// is still hashing) must not end up with a working session.
let raceSurvived = 0;
for (const delay of [2, 5, 10, 20, 30]) {
  clearIpLimits();
  await call('POST', '/admin/users', { username: `race${delay}`, email: `race${delay}@example.com`, password: 'Old-Racing-Pass-1' }, superTok);
  outbox.length = 0;
  await call('POST', '/auth/password/reset', { email: `race${delay}@example.com` });
  await new Promise((res) => setTimeout(res, 50));
  const tk = linkToken(outbox.at(-1)?.text ?? '');
  const resetP = call('POST', '/auth/password/reset/confirm', { token: tk, password: 'New-Racing-Pass-2' });
  await new Promise((res) => setTimeout(res, delay));
  const lr = await call('POST', '/auth/login', { username: `race${delay}`, password: 'Old-Racing-Pass-1' });
  await resetP;
  if (lr.status === 200 && (await call('GET', '/auth/me', undefined, lr.data.token)).status === 200) raceSurvived++;
}
check('no session survives a concurrent password reset', raceSurvived === 0, { raceSurvived });

// Username / email collisions and invites.
r = await call('POST', '/admin/users', { username: 'alice@corp.example', password: 'Alice-Corp-Pass-9' }, superTok);
const opTok = (await call('POST', '/auth/login', { username: 'operator', password: 'Demo!Pass2026' })).data?.token as string;
r = await call('PATCH', '/auth/me', { email: 'alice@corp.example', currentPassword: 'Demo!Pass2026' }, opTok);
check('email cannot be another account’s username', r.status === 400, r);
outbox.length = 0;
await call('POST', '/admin/users', { username: 'invitee', email: 'invitee@example.com', sendInvite: true }, superTok);
const inviteTk = linkToken(outbox.at(-1)?.text ?? '');
await call('POST', '/auth/password/reset', { email: 'invitee@example.com' });
await new Promise((res) => setTimeout(res, 50));
r = await call('GET', `/auth/password/reset/${inviteTk}`);
check('a forgot-password request does not cancel a pending invite', r.data?.valid === true && r.data?.purpose === 'invite', r.data);
r = await call('PATCH', '/admin/users/' + (await call('GET', '/admin/users?q=invitee', undefined, superTok)).data[0].id, { isActive: false }, superTok);
r = await call('POST', `/admin/users/${r.data.id}/send-reset`, {}, superTok);
check('no link is sent to a disabled account', r.status === 400, r);

// Own email change notifies the old address; current-password guesses are throttled.
outbox.length = 0;
r = await call('PATCH', '/auth/me', { email: 'op@example.com', currentPassword: 'Demo!Pass2026' }, opTok);
r = await call('PATCH', '/auth/me', { email: 'op2@example.com', currentPassword: 'Demo!Pass2026' }, opTok);
await new Promise((res) => setTimeout(res, 50));
check('old address is told about the email change', outbox.some((m) => m.to === 'op@example.com' && /email address .* was changed/i.test(m.subject + m.text)), outbox.map((m) => [m.to, m.subject]));
let reauth: any = null;
for (let i = 0; i < 11; i++) reauth = await call('POST', '/auth/password/change', { currentPassword: `wrong-${i}`, newPassword: 'Whatever-New-99' }, opTok);
check('wrong current passwords are throttled', reauth.status === 429, reauth);

// Open WebSockets are re-checked: a session ended elsewhere (CLI, expiry) is disconnected.
const wsTok = (await call('POST', '/auth/login', { username: 'mlperson', password: 'Teal-Sensor-404' })).data?.token as string;
const closed = await new Promise<number | 'still open'>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'auth', token: wsTok }));
    setTimeout(() => db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(mlId), 200);
    setTimeout(() => resolve('still open'), 2000);
  });
  ws.on('close', (code) => resolve(code));
  ws.on('error', () => {});
});
check('socket of a session ended outside the API is closed (4401)', closed === 4401, closed);
const silent = await new Promise<number | 'still open'>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.on('close', (code) => resolve(code));
  ws.on('error', () => {});
  setTimeout(() => resolve('still open'), 6500);
});
check('socket that never signs in is closed after 5 s (4401)', silent === 4401, silent);

// ---- 9. Real SMTP delivery (nodemailer -> a minimal local SMTP server) ------------------------
process.env.EMAIL_BACKEND = '';
const received: { auth: string | null; from: string; to: string[]; data: string }[] = [];

const smtpServer = net.createServer((sock) => {
  let mode: 'cmd' | 'data' | 'authlogin1' | 'authlogin2' = 'cmd';
  let cur = { auth: null as string | null, from: '', to: [] as string[], data: '' };
  let buf = '';
  sock.write('220 localhost ESMTP test\r\n');
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (;;) {
      if (mode === 'data') {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        cur.data += buf.slice(0, end);
        buf = buf.slice(end + 5);
        received.push(cur);
        cur = { auth: cur.auth, from: '', to: [], data: '' };
        mode = 'cmd';
        sock.write('250 OK queued\r\n');
        continue;
      }
      const nl = buf.indexOf('\r\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 2);
      if (mode === 'authlogin1') {
        mode = 'authlogin2';
        cur.auth = Buffer.from(line, 'base64').toString();
        sock.write('334 UGFzc3dvcmQ6\r\n');
        continue;
      }
      if (mode === 'authlogin2') {
        mode = 'cmd';
        cur.auth += ':' + Buffer.from(line, 'base64').toString();
        sock.write('235 Authentication successful\r\n');
        continue;
      }
      const cmd = line.toUpperCase();
      if (cmd.startsWith('EHLO')) sock.write('250-localhost\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
      else if (cmd.startsWith('HELO')) sock.write('250 localhost\r\n');
      else if (cmd.startsWith('AUTH PLAIN')) {
        const parts = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString().split('\0');
        cur.auth = `${parts[1]}:${parts[2]}`;
        sock.write('235 Authentication successful\r\n');
      } else if (cmd.startsWith('AUTH LOGIN')) {
        mode = 'authlogin1';
        sock.write('334 VXNlcm5hbWU6\r\n');
      } else if (cmd.startsWith('MAIL FROM')) {
        cur.from = line.slice(10);
        sock.write('250 OK\r\n');
      } else if (cmd.startsWith('RCPT TO')) {
        cur.to.push(line.slice(8));
        sock.write('250 OK\r\n');
      } else if (cmd === 'DATA') {
        mode = 'data';
        sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
      } else if (cmd === 'QUIT') {
        sock.write('221 Bye\r\n');
        sock.end();
      } else if (cmd === 'RSET' || cmd === 'NOOP') sock.write('250 OK\r\n');
      else sock.write('502 Command not implemented\r\n');
    }
  });
});
await new Promise<void>((r) => smtpServer.listen(0, '127.0.0.1', r));
const smtpPort = (smtpServer.address() as any).port;

mail.saveSmtp({ host: '127.0.0.1', port: smtpPort, secure: false, user: 'smtp-user', password: 'smtp-pass', from: 'AV Test <no-reply@example.com>' });
mail.saveSiteConfig({ siteUrl: 'https://av.example.com', siteName: 'AV Test' });
check('backend is SMTP once configured', mail.emailConfigured());
await mail.verifySmtp();
check('verifySmtp connects and logs in', true);

const id = await store.createUser({ username: 'smtpuser', email: 'smtpuser@example.com', firstName: 'Sam', lastName: 'Tp', password: 'Yellow-Barrier-88' });
const { token } = store.createUserToken(id, 'reset');
const status = await mail.sendMail(mail.resetMail({ email: 'smtpuser@example.com', username: 'smtpuser', name: 'Sam Tp' }, `https://av.example.com/reset-password/${token}`, store.POLICY.resetTtlMs));
check('reset email sent over SMTP', status === 'sent', status);
const m = received.at(-1);
check('server got login smtp-user:smtp-pass', m?.auth === 'smtp-user:smtp-pass', m?.auth);
check('envelope from / to', !!m && /no-reply@example.com/.test(m.from) && /smtpuser@example.com/.test(m.to[0]), m && { from: m.from, to: m.to });
const body = (m?.data ?? '').replace(/=\r\n/g, '').replace(/=3D/g, '=');
check('message has subject, text and HTML parts', /Subject: Reset your password for AV Test/.test(body) && /text\/plain/.test(body) && /text\/html/.test(body), body.slice(0, 400));
check('message contains the reset link with the token', body.includes(`https://av.example.com/reset-password/${token}`));
check('token from the email is valid', store.peekToken(token)?.username === 'smtpuser');
const log = mail.emailLog(5);
check('email log records "sent"', log[0]?.status === 'sent' && log[0]?.kind === 'password_reset', log[0]);

mail.saveSmtp({ host: '127.0.0.1', port: 1, secure: false, user: '', password: '', from: 'x@example.com' });
const failed = await mail.sendMail(mail.testMail('a@example.com', 'test'));
check('unreachable SMTP: logged as failed, does not throw', failed === 'failed' && mail.emailLog(1)[0]?.status === 'failed', mail.emailLog(1)[0]);

console.log(`\n${pass} passed, ${fail} failed`);
server.close();
smtpServer.close();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
