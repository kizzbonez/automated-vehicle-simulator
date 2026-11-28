// First-time setup: shown while no account exists. Creates the first superuser and,
// optionally, the default groups, demo accounts, site URL and SMTP settings.

import { useState, type FormEvent, type ReactNode } from 'react';
import { EMAIL_RE, passwordProblems, USERNAME_RE } from '../../../../shared/accounts';
import { DEFAULT_GROUPS, DEMO_ACCOUNTS } from '../../../../shared/constants';
import { AuthShell, FormError, FormNotice, Label, passwordOk, PasswordInput, PasswordRules, SubmitButton, TextInput } from '../../components/auth/AuthShell';
import { cx } from '../../components/ui';
import { api } from '../../lib/api';
import { setUser, useLive } from '../../lib/store';

const STEPS = ['Setup code', 'Administrator', 'Site & email', 'Groups', 'Finish'] as const;

function Steps({ step }: { step: number }) {
  return (
    <ol className="mb-5 flex flex-wrap gap-1.5 text-[11px] font-semibold">
      {STEPS.map((s, i) => (
        <li key={s} className={cx('rounded-full px-2.5 py-1', i === step ? 'bg-brand-600 text-white' : i < step ? 'bg-brand-50 text-brand-800' : 'bg-slate-100 text-slate-500')}>
          {i + 1}. {s}
        </li>
      ))}
    </ol>
  );
}

function Nav({ back, next, busy, nextLabel = 'Continue', disabled }: { back?: () => void; next?: ReactNode; busy?: boolean; nextLabel?: string; disabled?: boolean }) {
  return (
    <div className="flex items-center gap-3 pt-2">
      {back && (
        <button type="button" onClick={back} className="rounded-lg px-4 py-2.5 text-sm font-semibold text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
          Back
        </button>
      )}
      <div className="flex-1">{next ?? <SubmitButton busy={!!busy} disabled={disabled}>{nextLabel}</SubmitButton>}</div>
    </div>
  );
}

export default function Setup() {
  const smtpFromEnv = useLive((s) => !!s.authStatus?.emailConfigured);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [code, setCode] = useState('');
  const [admin, setAdmin] = useState({ username: 'admin', email: '', firstName: '', lastName: '' });
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [site, setSite] = useState({ siteName: 'AV Fleet Data & AI Monitoring Platform', siteUrl: window.location.origin });
  const [useSmtp, setUseSmtp] = useState(false);
  const [smtp, setSmtp] = useState({ host: '', port: 587, secure: false, user: '', password: '', from: '' });
  const [groups, setGroups] = useState(true);
  const [demo, setDemo] = useState(false);
  const [demoPassword, setDemoPassword] = useState('');

  const go = (n: number) => {
    setError(null);
    setNotice(null);
    setStep(n);
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const adminValid = USERNAME_RE.test(admin.username.trim()) && EMAIL_RE.test(admin.email.trim()) && passwordOk(password, confirm, admin);
  const smtpValid = !useSmtp || (smtp.host.trim() && smtp.port > 0 && EMAIL_RE.test(smtp.from.match(/<([^>]+)>/)?.[1] ?? smtp.from.trim()));
  // The server checks the demo password against every demo account's names, so check the same here.
  const demoClash = DEMO_ACCOUNTS.some((d) => passwordProblems(demoPassword, { username: d.username, firstName: d.firstName, lastName: d.lastName }).length > 0);
  const demoValid = !demo || (passwordOk(demoPassword, demoPassword, {}) && !demoClash);

  const finish = () =>
    run(async () => {
      const u = await api('/auth/setup', {
        body: { code, admin: { ...admin, password }, site, smtp: useSmtp && !smtpFromEnv ? smtp : null, createDefaultGroups: groups, demoPassword: groups && demo ? demoPassword : null },
      });
      useLive.setState({ authStatus: { ...(useLive.getState().authStatus ?? { siteName: site.siteName, emailConfigured: false }), setupRequired: false, siteName: site.siteName } });
      setUser(u);
    });

  let body: ReactNode;
  if (step === 0) {
    body = (
      <form className="space-y-4" onSubmit={(e: FormEvent) => (e.preventDefault(), run(async () => (await api('/auth/setup/verify', { body: { code } }), go(1))))}>
        <p className="text-sm text-slate-600">
          No account exists yet. To prove you run this server, enter the <b>setup code</b> printed in the terminal where the server is running (the line <span className="font-mono text-xs">FIRST-TIME SETUP</span>). It changes every time the server starts.
        </p>
        <div>
          <Label htmlFor="code">Setup code</Label>
          <TextInput id="code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="ABCD-EFGH" autoComplete="off" autoFocus className="font-mono tracking-widest uppercase" />
        </div>
        <p className="text-xs text-slate-500">
          Prefer a terminal? Stop here and run <span className="font-mono">npm run createsuperuser</span>, then reload this page.
        </p>
        <Nav busy={busy} disabled={code.replace(/[^A-Za-z0-9]/g, '').length < 4} nextLabel="Check code" />
      </form>
    );
  } else if (step === 1) {
    body = (
      <form className="space-y-4" onSubmit={(e: FormEvent) => (e.preventDefault(), go(2))}>
        <p className="text-sm text-slate-600">This first account is a <b>superuser</b>: it has every permission and can manage users and groups.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="first">First name</Label>
            <TextInput id="first" value={admin.firstName} onChange={(e) => setAdmin({ ...admin, firstName: e.target.value })} autoComplete="given-name" />
          </div>
          <div>
            <Label htmlFor="last">Last name</Label>
            <TextInput id="last" value={admin.lastName} onChange={(e) => setAdmin({ ...admin, lastName: e.target.value })} autoComplete="family-name" />
          </div>
        </div>
        <div>
          <Label htmlFor="username" hint="(letters, digits, @ . + - _)">
            Username
          </Label>
          <TextInput id="username" value={admin.username} onChange={(e) => setAdmin({ ...admin, username: e.target.value })} autoComplete="username" />
        </div>
        <div>
          <Label htmlFor="email" hint="(for password resets)">
            Email
          </Label>
          <TextInput id="email" type="email" value={admin.email} onChange={(e) => setAdmin({ ...admin, email: e.target.value })} autoComplete="email" />
        </div>
        <div>
          <Label htmlFor="pw">Password</Label>
          <PasswordInput id="pw" value={password} onChange={setPassword} autoComplete="new-password" />
        </div>
        <div>
          <Label htmlFor="pw2">Password (again)</Label>
          <PasswordInput id="pw2" value={confirm} onChange={setConfirm} autoComplete="new-password" />
          <PasswordRules password={password} confirm={confirm} user={admin} />
        </div>
        <Nav back={() => go(0)} disabled={!adminValid} />
      </form>
    );
  } else if (step === 2) {
    const sendTest = () =>
      run(async () => {
        await api('/auth/setup/test-email', { body: { code, smtp, to: admin.email } });
        setNotice(`Test email sent to ${admin.email}. Check the inbox (and spam folder).`);
      });
    body = (
      <form className="space-y-4" onSubmit={(e: FormEvent) => (e.preventDefault(), go(3))}>
        <div>
          <Label htmlFor="sitename">Site name</Label>
          <TextInput id="sitename" value={site.siteName} onChange={(e) => setSite({ ...site, siteName: e.target.value })} />
        </div>
        <div>
          <Label htmlFor="siteurl" hint="(links in emails open this address)">
            Site URL
          </Label>
          <TextInput id="siteurl" value={site.siteUrl} onChange={(e) => setSite({ ...site, siteUrl: e.target.value })} placeholder="https://av.example.com" />
        </div>
        <div className="rounded-xl border border-slate-200 p-4">
          {smtpFromEnv ? (
            <p className="text-sm text-slate-700">
              <b>Email (SMTP) is set by environment variables</b> (<span className="font-mono text-xs">SMTP_HOST</span> in <span className="font-mono text-xs">.env</span>). Password reset and invite emails will be sent with it.
            </p>
          ) : (
            <>
              <label className="flex items-start gap-2 text-sm text-slate-800">
                <input type="checkbox" checked={useSmtp} onChange={(e) => setUseSmtp(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600" />
                <span>
                  <b>Send emails with SMTP</b> (password reset, invites)
                  <span className="block text-xs text-slate-500">Skip this to set it later (Accounts → Email) or in .env. Until then emails are printed in the server terminal.</span>
                </span>
              </label>
              {useSmtp && (
                <div className="mt-4 grid gap-3 sm:grid-cols-6">
                  <div className="sm:col-span-4">
                    <Label htmlFor="host">SMTP server</Label>
                    <TextInput id="host" value={smtp.host} onChange={(e) => setSmtp({ ...smtp, host: e.target.value })} placeholder="smtp.gmail.com" />
                  </div>
                  <div className="sm:col-span-2">
                    <Label htmlFor="port">Port</Label>
                    <TextInput id="port" type="number" value={smtp.port} onChange={(e) => setSmtp({ ...smtp, port: Number(e.target.value), secure: Number(e.target.value) === 465 })} />
                  </div>
                  <div className="sm:col-span-3">
                    <Label htmlFor="smtpuser">Username</Label>
                    <TextInput id="smtpuser" value={smtp.user} onChange={(e) => setSmtp({ ...smtp, user: e.target.value })} autoComplete="off" />
                  </div>
                  <div className="sm:col-span-3">
                    <Label htmlFor="smtppw" hint="(Gmail: an App Password)">
                      Password
                    </Label>
                    <PasswordInput id="smtppw" value={smtp.password} onChange={(v) => setSmtp({ ...smtp, password: v })} autoComplete="new-password" />
                  </div>
                  <div className="sm:col-span-6">
                    <Label htmlFor="from">From address</Label>
                    <TextInput id="from" value={smtp.from} onChange={(e) => setSmtp({ ...smtp, from: e.target.value })} placeholder="AV Platform <no-reply@example.com>" />
                  </div>
                  <label className="flex items-center gap-2 text-sm text-slate-700 sm:col-span-6">
                    <input type="checkbox" checked={smtp.secure} onChange={(e) => setSmtp({ ...smtp, secure: e.target.checked })} className="h-4 w-4 rounded border-slate-300 text-brand-600" />
                    Use SSL/TLS from the start (port 465). Off = STARTTLS (port 587).
                  </label>
                  <div className="sm:col-span-6">
                    <button type="button" onClick={sendTest} disabled={busy || !smtpValid} className="rounded-lg px-3 py-2 text-sm font-semibold text-brand-700 ring-1 ring-brand-300 hover:bg-brand-50 disabled:opacity-50">
                      Send a test email to {admin.email}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
        <Nav back={() => go(1)} disabled={!smtpValid || !/^https?:\/\//i.test(site.siteUrl.trim())} />
      </form>
    );
  } else if (step === 3) {
    body = (
      <form className="space-y-4" onSubmit={(e: FormEvent) => (e.preventDefault(), go(4))}>
        <label className="flex items-start gap-2 text-sm text-slate-800">
          <input type="checkbox" checked={groups} onChange={(e) => setGroups(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600" />
          <span>
            <b>Create the default groups</b> (recommended)
          </span>
        </label>
        {groups && (
          <ul className="space-y-1.5 rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
            {DEFAULT_GROUPS.map((g) => (
              <li key={g.name}>
                <b className="text-slate-800">{g.name}</b>: {g.description}
              </li>
            ))}
          </ul>
        )}
        <label className={cx('flex items-start gap-2 text-sm text-slate-800', !groups && 'opacity-50')}>
          <input type="checkbox" disabled={!groups} checked={groups && demo} onChange={(e) => setDemo(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600" />
          <span>
            <b>Also create the demo accounts</b> for a class demo: {DEMO_ACCOUNTS.map((d) => `${d.username} (${d.group})`).join(', ')}
          </span>
        </label>
        {groups && demo && (
          <div>
            <Label htmlFor="demopw" hint="(the same for all three; change it later)">
              Demo password
            </Label>
            <PasswordInput id="demopw" value={demoPassword} onChange={setDemoPassword} autoComplete="new-password" />
            <PasswordRules password={demoPassword} />
            <p className={cx('mt-1 text-xs', demoPassword && demoClash ? 'text-red-700' : 'text-slate-500')}>
              {demoPassword && demoClash ? '✗ ' : ''}Must not contain the demo names: {DEMO_ACCOUNTS.map((d) => `${d.username}, ${d.firstName}, ${d.lastName}`).join(', ')}.
            </p>
          </div>
        )}
        <Nav back={() => go(2)} disabled={!demoValid} />
      </form>
    );
  } else {
    body = (
      <div className="space-y-4">
        <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
          <dt className="text-slate-500">Superuser</dt>
          <dd className="font-semibold text-slate-900">
            {admin.username} · {admin.email}
          </dd>
          <dt className="text-slate-500">Site</dt>
          <dd className="text-slate-900">
            {site.siteName} · {site.siteUrl}
          </dd>
          <dt className="text-slate-500">Email</dt>
          <dd className="text-slate-900">{smtpFromEnv ? 'SMTP from environment variables' : useSmtp ? `SMTP ${smtp.host}:${smtp.port}` : 'Printed in the server terminal (set SMTP later)'}</dd>
          <dt className="text-slate-500">Groups</dt>
          <dd className="text-slate-900">{groups ? DEFAULT_GROUPS.map((g) => g.name).join(', ') : 'None'}</dd>
          <dt className="text-slate-500">Demo accounts</dt>
          <dd className="text-slate-900">{groups && demo ? DEMO_ACCOUNTS.map((d) => d.username).join(', ') : 'None'}</dd>
        </dl>
        <Nav back={() => go(3)} next={<button type="button" onClick={finish} disabled={busy} className="w-full rounded-lg bg-brand-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-brand-700 disabled:opacity-60">{busy ? 'Setting up...' : 'Finish setup and sign in'}</button>} />
      </div>
    );
  }

  return (
    <AuthShell title="First-time setup" wide>
      <Steps step={step} />
      <div className="space-y-4">
        <FormError>{error}</FormError>
        {notice && <FormNotice>{notice}</FormNotice>}
        {body}
      </div>
    </AuthShell>
  );
}
