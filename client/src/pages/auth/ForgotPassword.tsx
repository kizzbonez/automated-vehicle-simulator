import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { EMAIL_RE } from '../../../../shared/accounts';
import { AuthShell, FormError, FormNotice, Label, SubmitButton, TextInput } from '../../components/auth/AuthShell';
import { api } from '../../lib/api';

export default function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api('/auth/password/reset', { body: { email: email.trim() } });
      setSent(r.message);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell title="Forgot your password?" subtitle="Enter the email address of your account. We send you a link to choose a new password.">
      {sent ? (
        <div className="space-y-4">
          <FormNotice>{sent}</FormNotice>
          <p className="text-sm text-slate-600">The link works once and expires after a short time. No email? Check the address and your spam folder, or ask an administrator to send you a new link.</p>
          <Link to="/login" className="block text-center text-sm font-semibold text-brand-700 hover:underline">
            Back to sign in
          </Link>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4" noValidate>
          <FormError>{error}</FormError>
          <div>
            <Label htmlFor="email">Email address</Label>
            <TextInput id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoFocus required />
          </div>
          <SubmitButton busy={busy} disabled={!EMAIL_RE.test(email.trim())}>
            Send reset link
          </SubmitButton>
          <Link to="/login" className="block text-center text-sm font-semibold text-brand-700 hover:underline">
            Back to sign in
          </Link>
        </form>
      )}
    </AuthShell>
  );
}
