import { useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AuthShell, FormError, FormNotice, Label, PasswordInput, SubmitButton, TextInput } from '../../components/auth/AuthShell';
import { api } from '../../lib/api';
import { setUser } from '../../lib/store';

export default function Login() {
  const loc = useLocation();
  const state = (loc.state ?? {}) as { username?: string; notice?: string };
  const [username, setUsername] = useState(state.username ?? '');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setUser(await api('/auth/login', { body: { username: username.trim(), password, remember } }));
    } catch (err: any) {
      setError(err.message);
      setPassword('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell title="Sign in">
      <form onSubmit={submit} className="space-y-4" noValidate>
        {state.notice && <FormNotice>{state.notice}</FormNotice>}
        <FormError>{error}</FormError>
        <div>
          <Label htmlFor="username">Username or email</Label>
          <TextInput id="username" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus={!state.username} required />
        </div>
        <div>
          <div className="mb-1 flex items-center justify-between">
            <Label htmlFor="password">Password</Label>
            <Link to="/forgot-password" className="mb-1 text-xs font-semibold text-brand-700 hover:underline">
              Forgot password?
            </Link>
          </div>
          <PasswordInput id="password" value={password} onChange={setPassword} autoComplete="current-password" autoFocus={!!state.username} />
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="h-4 w-4 rounded border-slate-300 text-brand-600" />
          Keep me signed in on this device
        </label>
        <SubmitButton busy={busy} disabled={!username.trim() || !password}>
          Sign in
        </SubmitButton>
      </form>
      <p className="mt-5 text-xs text-slate-500">No account? Ask an administrator to invite you. After several wrong passwords the account is locked for a while; resetting the password unlocks it.</p>
    </AuthShell>
  );
}
