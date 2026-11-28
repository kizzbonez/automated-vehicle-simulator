// Opened from the email link: /reset-password/<token> (forgot password) or /invite/<token> (new account).

import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AuthShell, FormError, Label, passwordOk, PasswordInput, PasswordRules, SubmitButton } from '../../components/auth/AuthShell';
import { api } from '../../lib/api';
import { setUser, useLive } from '../../lib/store';

type TokenInfo = { valid: boolean; purpose?: 'reset' | 'invite'; username?: string; firstName?: string; email?: string };

export default function ResetPassword({ invite, token: tokenProp }: { invite?: boolean; token?: string }) {
  const params = useParams();
  const token = tokenProp ?? params.token ?? '';
  const nav = useNavigate();
  const [info, setInfo] = useState<TokenInfo | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<TokenInfo>(`/auth/password/reset/${encodeURIComponent(token)}`)
      .then(setInfo)
      .catch((e) => {
        setInfo({ valid: false });
        setError(e.message);
      });
  }, [token]);

  const isInvite = info?.purpose === 'invite' || invite;
  const user = { username: info?.username, email: info?.email, firstName: info?.firstName };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api('/auth/password/reset/confirm', { body: { token, password } });
      // A reset signs out every session; if this browser was signed in, forget it too.
      if (useLive.getState().user) setUser(null);
      nav('/login', { replace: true, state: { username: r.username, notice: isInvite ? 'Your password is set. Sign in to start.' : 'Your password was changed. Sign in with the new password.' } });
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!info) return <AuthShell title={invite ? 'Accept invitation' : 'Choose a new password'}>{<p className="text-sm text-slate-500">Checking your link...</p>}</AuthShell>;

  if (!info.valid)
    return (
      <AuthShell title="This link does not work">
        <div className="space-y-4">
          <FormError>{error ?? 'The link is invalid, was already used, or has expired.'}</FormError>
          <p className="text-sm text-slate-600">{invite ? 'Ask the administrator who invited you to send a new invite.' : 'Ask for a new link. Only the newest link works.'}</p>
          <Link to={invite ? '/login' : '/forgot-password'} className="block text-center text-sm font-semibold text-brand-700 hover:underline">
            {invite ? 'Go to sign in' : 'Send a new reset link'}
          </Link>
        </div>
      </AuthShell>
    );

  return (
    <AuthShell title={isInvite ? `Welcome${info.firstName ? `, ${info.firstName}` : ''}!` : 'Choose a new password'} subtitle={isInvite ? 'Choose a password for your new account.' : 'Choose a new password. All devices signed in to your account will be signed out.'}>
      <form onSubmit={submit} className="space-y-4" noValidate>
        <FormError>{error}</FormError>
        <div>
          <Label htmlFor="username">Username</Label>
          <input id="username" className="w-full rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700" value={info.username ?? ''} readOnly autoComplete="username" />
        </div>
        <div>
          <Label htmlFor="new-password">New password</Label>
          <PasswordInput id="new-password" value={password} onChange={setPassword} autoComplete="new-password" autoFocus />
        </div>
        <div>
          <Label htmlFor="confirm-password">New password (again)</Label>
          <PasswordInput id="confirm-password" value={confirm} onChange={setConfirm} autoComplete="new-password" />
          <PasswordRules password={password} confirm={confirm} user={user} />
        </div>
        <SubmitButton busy={busy} disabled={!passwordOk(password, confirm, user)}>
          {isInvite ? 'Set password' : 'Change password'}
        </SubmitButton>
      </form>
    </AuthShell>
  );
}
