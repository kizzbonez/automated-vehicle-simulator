// Accounts -> Email: site URL for links, SMTP settings, connection check, test email, email log.

import { useEffect, useState, type FormEvent } from 'react';
import type { EmailConfigView, EmailLogRow } from '../../../../shared/accounts';
import { EMAIL_RE } from '../../../../shared/accounts';
import { FormError, Label, PasswordInput, TextInput } from '../../components/auth/AuthShell';
import { Badge, Button, Card, Empty, Table, Td, Th } from '../../components/ui';
import { api } from '../../lib/api';
import { dateTime } from '../../lib/format';
import { pushToast, useLive } from '../../lib/store';

type View = { config: EmailConfigView; urlFromEnv: boolean; log: EmailLogRow[] };

const STATUS_TONE = { sent: 'green', console: 'slate', failed: 'red' } as const;
const STATUS_TEXT = { sent: 'Sent', console: 'Printed (no SMTP)', failed: 'Failed' } as const;

export default function Email() {
  const me = useLive((s) => s.user)!;
  const [view, setView] = useState<View | null>(null);
  const [site, setSite] = useState({ siteName: '', siteUrl: '' });
  const [smtp, setSmtp] = useState({ host: '', port: 587, secure: false, user: '', password: '', from: '' });
  const [testTo, setTestTo] = useState(me.email);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = (v: View) => {
    setView(v);
    setSite({ siteName: v.config.siteName, siteUrl: v.config.siteUrl });
    setSmtp({ host: v.config.host, port: v.config.port, secure: v.config.secure, user: v.config.user, password: '', from: v.config.from });
  };
  const reload = () => api<View>('/admin/email').then(apply).catch((e) => setError(e.message));
  useEffect(() => {
    void reload();
  }, []);

  const run = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      pushToast({ severity: 'success', title: ok, message: '' });
      return r;
    } catch (e: any) {
      setError(e.message);
      pushToast({ severity: 'warning', title: 'Not done', message: e.message });
    } finally {
      setBusy(false);
      void reload();
    }
  };

  if (!view) return error ? <Card title="Email">{error}</Card> : <p className="text-sm text-slate-500">Loading...</p>;
  const env = view.config.source === 'environment';
  // Only superusers may change where emails go: whoever controls SMTP or the site URL can
  // receive or redirect password reset links (the server enforces this too).
  const canEdit = me.isSuperuser;
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api('/admin/email', { method: 'PUT', body: { site, ...(env ? {} : { smtp }) } }), 'Email settings saved');
  };

  return (
    <div className="space-y-5">
      <FormError>{error}</FormError>
      {!canEdit && <div className="rounded-lg bg-violet-50 px-3 py-2 text-sm text-violet-900">Only a superuser can change the SMTP server or the site URL, because whoever controls them could receive password reset links. You can check the connection, send test emails and read the email log.</div>}
      <form onSubmit={save} className="grid gap-5 xl:grid-cols-2">
        <Card title="Site" subtitle="Used in email subjects and in the links of reset and invite emails">
          <div className="space-y-3">
            <div>
              <Label htmlFor="sname">Site name</Label>
              <TextInput id="sname" value={site.siteName} disabled={!canEdit} onChange={(e) => setSite({ ...site, siteName: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="surl" hint={view.urlFromEnv ? '(set by APP_URL in .env)' : '(the address people open the dashboard at)'}>
                Site URL
              </Label>
              <TextInput id="surl" value={site.siteUrl} disabled={view.urlFromEnv || !canEdit} onChange={(e) => setSite({ ...site, siteUrl: e.target.value })} placeholder="https://av.example.com" />
            </div>
          </div>
        </Card>
        <Card
          title="SMTP server"
          subtitle={
            <span className="inline-flex items-center gap-2">
              Status:
              {view.config.source === 'environment' ? <Badge tone="blue">From .env / environment</Badge> : view.config.source === 'database' ? <Badge tone="green">Set in the app</Badge> : <Badge tone="amber">Not set: emails are printed in the server terminal</Badge>}
            </span>
          }
        >
          <fieldset disabled={env || !canEdit} className="grid gap-3 sm:grid-cols-6">
            {env && <p className="text-sm text-slate-600 sm:col-span-6">These values come from the SMTP_* variables in .env. Change them there and restart the server.</p>}
            <div className="sm:col-span-4">
              <Label htmlFor="host">Server (host)</Label>
              <TextInput id="host" value={smtp.host} onChange={(e) => setSmtp({ ...smtp, host: e.target.value })} placeholder="smtp.gmail.com" />
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="port">Port</Label>
              <TextInput id="port" type="number" value={smtp.port} onChange={(e) => setSmtp({ ...smtp, port: Number(e.target.value), secure: Number(e.target.value) === 465 })} />
            </div>
            <div className="sm:col-span-3">
              <Label htmlFor="user">Username</Label>
              <TextInput id="user" value={smtp.user} onChange={(e) => setSmtp({ ...smtp, user: e.target.value })} autoComplete="off" />
            </div>
            <div className="sm:col-span-3">
              <Label htmlFor="pass" hint={view.config.passwordSet ? '(saved; empty keeps it while server, port and username stay the same)' : undefined}>
                Password
              </Label>
              <PasswordInput id="pass" value={smtp.password} onChange={(v) => setSmtp({ ...smtp, password: v })} autoComplete="new-password" placeholder={view.config.passwordSet ? '••••••••' : ''} />
            </div>
            <div className="sm:col-span-6">
              <Label htmlFor="from">From address</Label>
              <TextInput id="from" value={smtp.from} onChange={(e) => setSmtp({ ...smtp, from: e.target.value })} placeholder="AV Platform <no-reply@example.com>" />
            </div>
            <label className="flex items-center gap-2 text-sm text-slate-700 sm:col-span-6">
              <input type="checkbox" checked={smtp.secure} onChange={(e) => setSmtp({ ...smtp, secure: e.target.checked })} className="h-4 w-4 rounded border-slate-300 text-brand-600" />
              Use SSL/TLS from the start (port 465). Off = STARTTLS (port 587).
            </label>
          </fieldset>
        </Card>
        <div className="flex flex-wrap items-center gap-2 xl:col-span-2">
          <Button type="submit" disabled={busy || !canEdit}>
            Save
          </Button>
          {view.config.source === 'database' && canEdit && (
            <Button variant="ghost" disabled={busy} onClick={() => run(() => api('/admin/email', { method: 'PUT', body: { smtp: null } }), 'In-app SMTP settings removed')}>
              Remove SMTP settings
            </Button>
          )}
        </div>
      </form>

      <Card title="Test" subtitle="Save first, then check that the server accepts the connection and that an email arrives">
        <div className="flex flex-wrap items-end gap-2">
          <Button variant="secondary" disabled={busy || view.config.source === 'none'} onClick={() => run(() => api('/admin/email/verify', { body: {} }), 'SMTP connection and login OK')}>
            Check connection
          </Button>
          <div className="min-w-[16rem] flex-1">
            <Label htmlFor="testto">Send a test email to</Label>
            <TextInput id="testto" type="email" value={testTo} onChange={(e) => setTestTo(e.target.value)} />
          </div>
          <Button disabled={busy || !EMAIL_RE.test(testTo.trim())} onClick={() => run(() => api('/admin/email/test', { body: { to: testTo.trim() } }), view.config.source === 'none' ? 'Test email printed in the server terminal' : `Test email sent to ${testTo.trim()}`)}>
            Send test email
          </Button>
        </div>
      </Card>

      <Card title="Email log" subtitle="The last 100 emails (kept 90 days). The content is not stored, so links cannot be copied from here.">
        {view.log.length === 0 ? (
          <Empty>No emails yet.</Empty>
        ) : (
          <Table maxHeight={420}>
            <thead>
              <tr>
                <Th>Time</Th>
                <Th>To</Th>
                <Th>Type</Th>
                <Th>Subject</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody>
              {view.log.map((l) => (
                <tr key={l.id}>
                  <Td className="text-xs whitespace-nowrap">{dateTime(l.ts)}</Td>
                  <Td className="text-xs">{l.to}</Td>
                  <Td className="text-xs">{l.kind.replace('_', ' ')}</Td>
                  <Td className="text-xs">{l.subject}</Td>
                  <Td title={l.error ?? undefined}>
                    <Badge tone={STATUS_TONE[l.status]}>{STATUS_TEXT[l.status]}</Badge>
                    {l.error && <div className="mt-1 max-w-xs truncate text-[11px] text-red-700">{l.error}</div>}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}
