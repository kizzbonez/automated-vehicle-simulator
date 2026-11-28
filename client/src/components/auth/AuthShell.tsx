// Frame for the pages shown before sign-in: setup, sign in, forgot / reset password, invite.

import { useState, type ReactNode } from 'react';
import { passwordProblems, PASSWORD_MIN_LENGTH } from '../../../../shared/accounts';
import { DISCLAIMER } from '../../../../shared/constants';
import { useLive } from '../../lib/store';
import { cx, inputCls } from '../ui';

export function AuthShell({ title, subtitle, children, wide }: { title: string; subtitle?: ReactNode; children: ReactNode; wide?: boolean }) {
  const siteName = useLive((s) => s.authStatus?.siteName) ?? 'AV Fleet Data & AI Monitoring Platform';
  return (
    <div className="flex min-h-screen flex-col bg-gradient-to-br from-slate-50 via-white to-brand-50">
      <main className={cx('mx-auto flex w-full flex-1 flex-col justify-center px-4 py-10 sm:px-6', wide ? 'max-w-2xl' : 'max-w-md')}>
        <div className="mb-6 flex items-center gap-3">
          <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-brand-500 to-brand-700 text-xl text-white shadow-md">⛟</div>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-slate-500">{siteName}</div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">{title}</h1>
          </div>
        </div>
        {subtitle && <p className="mb-5 text-sm text-slate-600">{subtitle}</p>}
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">{children}</div>
      </main>
      <footer className="border-t border-slate-200 bg-white/70 px-4 py-4 text-center text-xs font-semibold text-slate-600">{DISCLAIMER}</footer>
    </div>
  );
}

export function FormError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 ring-1 ring-red-200">
      {children}
    </div>
  );
}

export function FormNotice({ children }: { children: ReactNode }) {
  return <div className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900 ring-1 ring-emerald-200">{children}</div>;
}

export function Label({ htmlFor, children, hint }: { htmlFor: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="mb-1 block text-xs font-semibold text-slate-700">
      {children}
      {hint && <span className="ml-1 font-normal text-slate-500">{hint}</span>}
    </label>
  );
}

export function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx(inputCls, 'py-2', props.className)} />;
}

/** Password box with a show / hide button. */
export function PasswordInput({ id, value, onChange, autoComplete, placeholder, autoFocus }: { id: string; value: string; onChange: (v: string) => void; autoComplete: string; placeholder?: string; autoFocus?: boolean }) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <input id={id} type={show ? 'text' : 'password'} className={cx(inputCls, 'py-2 pr-16')} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={autoComplete} placeholder={placeholder} autoFocus={autoFocus} required />
      <button type="button" onClick={() => setShow(!show)} className="absolute inset-y-0 right-1 my-1 rounded-md px-2 text-xs font-semibold text-slate-600 hover:bg-slate-100" aria-label={show ? 'Hide password' : 'Show password'}>
        {show ? 'Hide' : 'Show'}
      </button>
    </div>
  );
}

/** Live checklist of the password rules (the server checks the same rules). */
export function PasswordRules({ password, confirm, user }: { password: string; confirm?: string; user?: { username?: string; email?: string; firstName?: string; lastName?: string } }) {
  const problems = passwordProblems(password, user);
  const rules: [string, boolean][] = [
    [`At least ${PASSWORD_MIN_LENGTH} characters`, password.length >= PASSWORD_MIN_LENGTH],
    ['Not only numbers', password.length > 0 && !/^\d+$/.test(password)],
    ['Not a common password', password.length > 0 && !problems.some((p) => p.includes('common'))],
    ['Not like your username, name or email', password.length > 0 && !problems.some((p) => p.includes('similar'))],
  ];
  if (confirm !== undefined) rules.push(['Both passwords match', password.length > 0 && password === confirm]);
  return (
    <ul className="mt-2 grid gap-1 text-xs sm:grid-cols-2">
      {rules.map(([label, ok]) => (
        <li key={label} className={cx('flex items-center gap-1.5', ok ? 'text-emerald-700' : 'text-slate-500')}>
          <span aria-hidden>{ok ? '✓' : '○'}</span>
          {label}
        </li>
      ))}
    </ul>
  );
}

export function passwordOk(password: string, confirm: string, user?: Parameters<typeof passwordProblems>[1]): boolean {
  return password === confirm && passwordProblems(password, user).length === 0;
}

export function SubmitButton({ busy, children, disabled }: { busy: boolean; children: ReactNode; disabled?: boolean }) {
  return (
    <button type="submit" disabled={busy || disabled} className="w-full rounded-lg bg-brand-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-60">
      {busy ? 'Please wait...' : children}
    </button>
  );
}
