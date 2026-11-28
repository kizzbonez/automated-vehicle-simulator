// Accounts -> Users -> add / change a user: details, status, groups, permissions,
// password (invite, reset email, set directly), lockout, sessions, delete.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { EMAIL_RE, USERNAME_RE, type GroupRow, type SessionRow, type UserRow } from '../../../../shared/accounts';
import type { Permission } from '../../../../shared/constants';
import { FormError, Label, passwordOk, PasswordInput, PasswordRules, TextInput } from '../../components/auth/AuthShell';
import { PermissionPicker, useGrantable } from '../../components/auth/PermissionPicker';
import { SessionsTable } from '../../components/auth/SessionsTable';
import { Badge, Button, Card, cx, Modal, Toggle, useCan } from '../../components/ui';
import { api } from '../../lib/api';
import { dateTime } from '../../lib/format';
import { pushToast, useLive } from '../../lib/store';
import { UserStatus } from './Users';

type Detail = UserRow & { sessions: SessionRow[] };
const EMPTY = { username: '', email: '', firstName: '', lastName: '', isActive: true, isSuperuser: false, groups: [] as number[], perms: [] as Permission[] };

export default function UserEdit() {
  const { id } = useParams();
  const isNew = id === 'new';
  const nav = useNavigate();
  const me = useLive((s) => s.user)!;
  const canChange = useCan(isNew ? 'auth.add_user' : 'auth.change_user');
  const canChangeUsers = useCan('auth.change_user');
  const canDelete = useCan('auth.delete_user');
  const canGroups = useCan('auth.view_group');
  const grantable = useGrantable();

  const [user, setUser] = useState<Detail | null>(null);
  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [form, setForm] = useState(EMPTY);
  const [passwordMode, setPasswordMode] = useState<'invite' | 'set' | 'none'>('invite');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pwModal, setPwModal] = useState(false);
  const [delModal, setDelModal] = useState(false);

  const load = useCallback(() => {
    if (isNew) return;
    api<Detail>(`/admin/users/${id}`)
      .then((u) => {
        setUser(u);
        setForm({ username: u.username, email: u.email, firstName: u.firstName, lastName: u.lastName, isActive: u.isActive, isSuperuser: u.isSuperuser, groups: u.groups.map((g) => g.id), perms: u.userPerms });
      })
      .catch((e) => setError(e.message));
  }, [id, isNew]);
  useEffect(load, [load]);
  // Reload when the user changes (e.g. after "Create user" the same page shows the new user).
  useEffect(() => {
    if (canGroups) api<GroupRow[]>('/admin/groups').then(setGroups).catch(() => {});
  }, [canGroups, id]);

  // Non-superusers may not change superusers. For users who have permissions they lack, they
  // may not change the password or email (that would hand those permissions over). The server
  // enforces both.
  const locked = !canChange || (!!user?.isSuperuser && !me.isSuperuser);
  const extraPerms = user && !me.isSuperuser ? user.effectivePerms.filter((p) => !me.perms.includes(p)) : [];
  const credLocked = locked || extraPerms.length > 0;
  const isSelf = user?.id === me.id;
  const inherited = [...new Set(groups.filter((g) => form.groups.includes(g.id)).flatMap((g) => g.perms))];
  const groupGrantable = (g: GroupRow) => g.perms.every(grantable);
  const valid = USERNAME_RE.test(form.username.trim()) && (!form.email.trim() || EMAIL_RE.test(form.email.trim())) && (!isNew || passwordMode !== 'invite' || EMAIL_RE.test(form.email.trim())) && (!isNew || passwordMode !== 'set' || passwordOk(password, confirm, form));

  const act = async (fn: () => Promise<any>, success: string | ((r: any) => string)) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      pushToast({ severity: 'success', title: typeof success === 'string' ? success : success(r), message: '' });
      load();
      return r;
    } catch (e: any) {
      setError(e.message);
      pushToast({ severity: 'warning', title: 'Not done', message: e.message });
      return null;
    } finally {
      setBusy(false);
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (isNew) {
      const r = await act(
        () => api('/admin/users', { body: { ...form, sendInvite: passwordMode === 'invite', password: passwordMode === 'set' ? password : undefined } }),
        (r) => (r.email ? (r.email.status === 'sent' ? `User created, invite sent to ${form.email}` : r.email.status === 'console' ? 'User created; invite printed in the server terminal (no SMTP)' : 'User created, but the invite email failed (see Email log)') : 'User created'),
      );
      if (r?.user) nav(`/admin/users/${r.user.id}`, { replace: true });
    } else {
      await act(() => api(`/admin/users/${id}`, { method: 'PATCH', body: form }), 'User saved');
    }
  };

  const emailStatusText = (r: any) => (r.status === 'sent' ? `${r.purpose === 'invite' ? 'Invite' : 'Reset link'} sent to ${user?.email}` : r.status === 'console' ? 'No SMTP: the email was printed in the server terminal' : 'The email could not be sent (see Accounts → Email log)');

  if (!isNew && !user && !error) return <p className="text-sm text-slate-500">Loading...</p>;
  if (!isNew && !user) return <Card title="User">{error}</Card>;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Link to="/admin/users" className="font-semibold text-brand-700 hover:underline">
          ← Users
        </Link>
        {user && (
          <>
            <span className="text-slate-400">/</span>
            <span className="font-semibold text-slate-900">{user.username}</span>
            <UserStatus u={user} />
          </>
        )}
      </div>
      {locked && user && !canChange && <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">You can view this user. Changing users needs the permission “Change users”.</div>}
      {locked && user?.isSuperuser && !me.isSuperuser && <div className="rounded-lg bg-violet-50 px-3 py-2 text-sm text-violet-900">This is a superuser. Only a superuser can change it.</div>}
      {canChange && !user?.isSuperuser && extraPerms.length > 0 && <div className="rounded-lg bg-violet-50 px-3 py-2 text-sm text-violet-900">This user has permissions you do not have, so only a superuser can change their password or email. You can still email them a reset link to their own address.</div>}
      {isSelf && <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">This is your own account. Change your email and password on <Link to="/account" className="font-semibold text-brand-700 hover:underline">My account</Link> (it asks for your current password).</div>}

      <form onSubmit={save} className="space-y-5">
        <div className="grid gap-5 xl:grid-cols-2">
          <Card title={isNew ? 'New user' : 'Details'}>
            <fieldset disabled={locked} className="space-y-3">
              <FormError>{error}</FormError>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="username" hint="(letters, digits, @ . + - _)">
                    Username
                  </Label>
                  <TextInput id="username" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} autoComplete="off" required />
                </div>
                <div>
                  <Label htmlFor="email">Email</Label>
                  <TextInput id="email" type="email" value={form.email} disabled={isSelf || (!isNew && credLocked)} onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="off" />
                </div>
                <div>
                  <Label htmlFor="first">First name</Label>
                  <TextInput id="first" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} autoComplete="off" />
                </div>
                <div>
                  <Label htmlFor="last">Last name</Label>
                  <TextInput id="last" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} autoComplete="off" />
                </div>
              </div>
              <div className="space-y-2 pt-1">
                <Toggle checked={form.isActive} disabled={locked || isSelf} onChange={(v) => setForm({ ...form, isActive: v })} label="Active" description={isSelf ? 'You cannot disable your own account.' : 'Disabled users cannot sign in and are signed out everywhere.'} />
                <Toggle checked={form.isSuperuser} disabled={locked || !me.isSuperuser || isSelf} onChange={(v) => setForm({ ...form, isSuperuser: v })} label="Superuser" description={me.isSuperuser ? 'Has every permission without being in a group.' : 'Only a superuser can change this.'} />
              </div>
              {user && (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1 pt-2 text-xs text-slate-500">
                  <dt>Joined</dt>
                  <dd>{dateTime(user.dateJoined)}</dd>
                  <dt>Last sign-in</dt>
                  <dd>{user.lastLogin ? dateTime(user.lastLogin) : 'never'}</dd>
                  {user.lockedUntil && (
                    <>
                      <dt className="text-red-700">Locked until</dt>
                      <dd className="text-red-700">{dateTime(user.lockedUntil)}</dd>
                    </>
                  )}
                </dl>
              )}
            </fieldset>
          </Card>

          {isNew ? (
            <Card title="Password">
              <div className="space-y-3 text-sm">
                {(
                  [
                    ['invite', 'Send an invite email', 'The user chooses a password from a link (needs an email address).'],
                    ['set', 'Set a password now', 'Tell the user the password yourself; they can change it later.'],
                    ['none', 'No password yet', 'Send an invite or reset link later.'],
                  ] as const
                ).map(([v, label, hint]) => (
                  <label key={v} className="flex items-start gap-2">
                    <input type="radio" name="pwmode" checked={passwordMode === v} onChange={() => setPasswordMode(v)} className="mt-1 h-4 w-4 border-slate-300 text-brand-600" />
                    <span>
                      <b className="text-slate-800">{label}</b>
                      <span className="block text-xs text-slate-500">{hint}</span>
                    </span>
                  </label>
                ))}
                {passwordMode === 'set' && (
                  <div className="space-y-3 pt-1">
                    <div>
                      <Label htmlFor="pw">Password</Label>
                      <PasswordInput id="pw" value={password} onChange={setPassword} autoComplete="new-password" />
                    </div>
                    <div>
                      <Label htmlFor="pw2">Password (again)</Label>
                      <PasswordInput id="pw2" value={confirm} onChange={setConfirm} autoComplete="new-password" />
                      <PasswordRules password={password} confirm={confirm} user={form} />
                    </div>
                  </div>
                )}
                {passwordMode === 'invite' && !EMAIL_RE.test(form.email.trim()) && <p className="text-xs text-amber-700">Enter an email address to send the invite.</p>}
              </div>
            </Card>
          ) : (
            <Card title="Password and sign-in">
              <div className="space-y-3 text-sm">
                <p className="text-slate-600">{user!.hasPassword ? 'The user has a password.' : 'The user has no password yet (invited, or removed by an admin).'}</p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" disabled={locked || busy || !user!.email} title={!user!.email ? 'Add an email address first' : undefined} onClick={() => act(() => api(`/admin/users/${id}/send-reset`, { body: {} }), emailStatusText)}>
                    {user!.hasPassword ? 'Email a password reset link' : 'Email an invite link'}
                  </Button>
                  {!isSelf && (
                    <Button size="sm" variant="secondary" disabled={credLocked || busy} onClick={() => setPwModal(true)}>
                      Set a new password
                    </Button>
                  )}
                  {user!.lockedUntil && (
                    <Button size="sm" variant="warn" disabled={locked || busy} onClick={() => act(() => api(`/admin/users/${id}/unlock`, { body: {} }), 'Account unlocked')}>
                      Unlock now
                    </Button>
                  )}
                  <Button size="sm" variant="secondary" disabled={locked || busy || !user!.activeSessions} onClick={() => act(() => api(`/admin/users/${id}/logout-all`, { body: {} }), (r) => `Signed out of ${r.count} session(s)`)}>
                    Sign out everywhere
                  </Button>
                  {user!.hasPassword && !isSelf && (
                    <Button size="sm" variant="ghost" disabled={credLocked || busy} onClick={() => act(() => api(`/admin/users/${id}/set-unusable`, { body: {} }), 'Password removed; the user needs a reset link to sign in')}>
                      Remove password
                    </Button>
                  )}
                </div>
                <div className="pt-2">
                  <div className="mb-1 text-xs font-semibold text-slate-500 uppercase">Active sessions</div>
                  <SessionsTable sessions={user!.sessions} />
                </div>
              </div>
            </Card>
          )}
        </div>

        <Card title="Groups" subtitle="The user gets every permission of their groups.">
          {!canGroups ? (
            <div className="flex flex-wrap gap-1.5">
              {(user?.groups ?? []).map((g) => (
                <Badge key={g.id} tone="brand">
                  {g.name}
                </Badge>
              ))}
            </div>
          ) : groups.length === 0 ? (
            <p className="text-sm text-slate-500">
              No groups yet. <Link to="/admin/groups/new" className="font-semibold text-brand-700 hover:underline">Create one</Link>.
            </p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {groups.map((g) => {
                const on = form.groups.includes(g.id);
                const can = on || groupGrantable(g);
                const disabled = locked || !canChangeUsers || !can;
                return (
                  <label key={g.id} className={cx('flex items-start gap-2 rounded-xl border p-3 text-sm', on ? 'border-brand-300 bg-brand-50/50' : 'border-slate-200', disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer')} title={!can ? 'This group has permissions you do not have yourself' : undefined}>
                    <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => setForm({ ...form, groups: e.target.checked ? [...form.groups, g.id] : form.groups.filter((x) => x !== g.id) })} className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600" />
                    <span>
                      <b className="text-slate-900">{g.name}</b>
                      <span className="block text-xs text-slate-500">
                        {g.perms.length} permission{g.perms.length === 1 ? '' : 's'} · {g.members.length} member{g.members.length === 1 ? '' : 's'}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </Card>

        <Card title="Permissions given directly" subtitle={form.isSuperuser ? 'Not needed: a superuser has every permission.' : 'Usually better through a group. Permissions from the selected groups are shown as “via group”.'}>
          <PermissionPicker value={form.perms} onChange={(perms) => setForm({ ...form, perms })} inherited={inherited} disabled={locked || form.isSuperuser || !canChangeUsers} />
        </Card>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={locked || busy || !valid}>
            {busy ? 'Saving...' : isNew ? 'Create user' : 'Save changes'}
          </Button>
          <Button variant="secondary" onClick={() => nav('/admin/users')}>
            Cancel
          </Button>
          <div className="flex-1" />
          {!isNew && canDelete && !isSelf && (
            <Button variant="danger" disabled={locked || busy} onClick={() => setDelModal(true)}>
              Delete user
            </Button>
          )}
        </div>
      </form>

      {user && <SetPasswordModal open={pwModal} user={user} onClose={() => setPwModal(false)} onDone={() => (setPwModal(false), load())} />}
      <Modal
        open={delModal}
        onClose={() => setDelModal(false)}
        title={`Delete ${user?.username}?`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDelModal(false)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={busy} onClick={async () => (await act(() => api(`/admin/users/${id}`, { method: 'DELETE' }), 'User deleted')) && nav('/admin/users', { replace: true })}>
              Delete permanently
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-600">The account, its group memberships and sessions are deleted. The audit log keeps their past actions. To keep the account but block sign-in, turn off “Active” instead.</p>
      </Modal>
    </div>
  );
}

function SetPasswordModal({ open, user, onClose, onDone }: { open: boolean; user: UserRow; onClose: () => void; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/admin/users/${user.id}/password`, { body: { password } });
      pushToast({ severity: 'success', title: `Password set for ${user.username}`, message: 'Their sessions were signed out.' });
      setPassword('');
      setConfirm('');
      onDone();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Set a new password for ${user.username}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || !passwordOk(password, confirm, user)} onClick={submit}>
            Set password
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <FormError>{error}</FormError>
        <div>
          <Label htmlFor="apw">New password</Label>
          <PasswordInput id="apw" value={password} onChange={setPassword} autoComplete="new-password" />
        </div>
        <div>
          <Label htmlFor="apw2">New password (again)</Label>
          <PasswordInput id="apw2" value={confirm} onChange={setConfirm} autoComplete="new-password" />
          <PasswordRules password={password} confirm={confirm} user={user} />
        </div>
        <p className="text-xs text-slate-500">The user is signed out everywhere and gets an email that the password changed. Sending a reset link is usually safer: then nobody else knows the password.</p>
      </div>
    </Modal>
  );
}
