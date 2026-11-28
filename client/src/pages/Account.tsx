// My account: profile, change password, active sessions, groups and permissions.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { SessionRow } from '../../../shared/accounts';
import { PERMISSIONS } from '../../../shared/constants';
import { FormError, FormNotice, Label, passwordOk, PasswordInput, PasswordRules, TextInput } from '../components/auth/AuthShell';
import { SessionsTable } from '../components/auth/SessionsTable';
import { Badge, Button, Card } from '../components/ui';
import { api } from '../lib/api';
import { pushToast, setUser, useLive } from '../lib/store';

function Profile() {
  const user = useLive((s) => s.user)!;
  const [form, setForm] = useState({ firstName: user.firstName, lastName: user.lastName, email: user.email });
  const [currentPassword, setCurrentPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const emailChanged = form.email.trim().toLowerCase() !== user.email.toLowerCase();
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const u = await api('/auth/me', { method: 'PATCH', body: { ...form, currentPassword: emailChanged ? currentPassword : undefined } });
      setUser({ ...u, remember: user.remember });
      setCurrentPassword('');
      pushToast({ severity: 'success', title: 'Profile saved', message: 'Your details were updated.' });
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Profile" subtitle={`Signed in as ${user.username}`}>
      <form onSubmit={save} className="space-y-3">
        <FormError>{error}</FormError>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="first">First name</Label>
            <TextInput id="first" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} autoComplete="given-name" />
          </div>
          <div>
            <Label htmlFor="last">Last name</Label>
            <TextInput id="last" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} autoComplete="family-name" />
          </div>
        </div>
        <div>
          <Label htmlFor="email" hint="(receives password reset links)">
            Email
          </Label>
          <TextInput id="email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="email" />
        </div>
        {emailChanged && (
          <div>
            <Label htmlFor="cur-email">Current password (needed to change the email)</Label>
            <PasswordInput id="cur-email" value={currentPassword} onChange={setCurrentPassword} autoComplete="current-password" />
          </div>
        )}
        <Button type="submit" disabled={busy || (emailChanged && !currentPassword)}>
          {busy ? 'Saving...' : 'Save profile'}
        </Button>
      </form>
    </Card>
  );
}

function ChangePassword({ onChanged }: { onChanged: () => void }) {
  const user = useLive((s) => s.user)!;
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const r = await api('/auth/password/change', { body: { currentPassword: current, newPassword: next } });
      setDone(r.message);
      setCurrent('');
      setNext('');
      setConfirm('');
      onChanged();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Change password" subtitle="Your other devices are signed out after a change">
      <form onSubmit={submit} className="space-y-3">
        <FormError>{error}</FormError>
        {done && <FormNotice>{done}</FormNotice>}
        <input type="text" autoComplete="username" value={user.username} readOnly hidden />
        <div>
          <Label htmlFor="cur">Current password</Label>
          <PasswordInput id="cur" value={current} onChange={setCurrent} autoComplete="current-password" />
        </div>
        <div>
          <Label htmlFor="new">New password</Label>
          <PasswordInput id="new" value={next} onChange={setNext} autoComplete="new-password" />
        </div>
        <div>
          <Label htmlFor="new2">New password (again)</Label>
          <PasswordInput id="new2" value={confirm} onChange={setConfirm} autoComplete="new-password" />
          <PasswordRules password={next} confirm={confirm} user={user} />
        </div>
        <Button type="submit" disabled={busy || !current || !passwordOk(next, confirm, user)}>
          {busy ? 'Changing...' : 'Change password'}
        </Button>
      </form>
    </Card>
  );
}

export default function Account() {
  const user = useLive((s) => s.user)!;
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api<SessionRow[]>('/auth/sessions').then(setSessions).catch(() => {});
  }, []);
  useEffect(load, [load]);
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    setBusy(true);
    try {
      await fn();
      pushToast({ severity: 'success', title: msg, message: '' });
      load();
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not done', message: e.message });
    } finally {
      setBusy(false);
    }
  };
  const others = sessions.filter((s) => !s.current).length;
  const byApp = new Map<string, string[]>();
  for (const p of user.perms) byApp.set(PERMISSIONS[p].app, [...(byApp.get(PERMISSIONS[p].app) ?? []), PERMISSIONS[p].label]);

  return (
    <div className="space-y-5">
      <div className="grid gap-5 xl:grid-cols-2">
        <Profile />
        <ChangePassword onChanged={load} />
      </div>
      <Card
        title="Where you are signed in"
        subtitle="Sessions end after a period without activity. Sign out devices you do not recognise."
        actions={
          <Button size="sm" variant="secondary" disabled={busy || !others} onClick={() => act(() => api('/auth/sessions/revoke-others', { body: {} }), 'Other devices signed out')}>
            Sign out all other devices
          </Button>
        }
      >
        <SessionsTable sessions={sessions} busy={busy} onRevoke={(id) => act(() => api(`/auth/sessions/${id}`, { method: 'DELETE' }), 'Device signed out')} />
      </Card>
      <Card title="Your access" subtitle="Permissions come from your groups (and any given to you directly). Ask an administrator to change them.">
        <div className="mb-3 flex flex-wrap gap-1.5">
          {user.isSuperuser && <Badge tone="violet">Superuser: every permission</Badge>}
          {user.groups.map((g) => (
            <Badge key={g} tone="brand">
              {g}
            </Badge>
          ))}
          {!user.isSuperuser && !user.groups.length && <span className="text-sm text-slate-500">You are not in any group.</span>}
        </div>
        {byApp.size ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {[...byApp].map(([app, labels]) => (
              <div key={app} className="rounded-xl bg-slate-50 p-3">
                <div className="mb-1 text-xs font-semibold text-slate-500 uppercase">{app}</div>
                <ul className="space-y-0.5 text-sm text-slate-700">
                  {labels.map((l) => (
                    <li key={l}>✓ {l}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-slate-500">You can view the dashboards, but not change anything.</p>
        )}
      </Card>
    </div>
  );
}
