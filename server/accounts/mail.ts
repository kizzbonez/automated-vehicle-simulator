// Outgoing email (password reset, invites, notices) over SMTP with nodemailer.
//
// Where the SMTP settings come from, in order:
//   1. environment variables SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASSWORD, MAIL_FROM
//      (see .env.example) - shown read-only in the app
//   2. the Email settings saved in the app (first-time setup or Accounts -> Email)
//   3. none: emails are printed to the server console (like Django's console email backend)
// EMAIL_BACKEND=console | memory forces a backend (memory keeps messages in `outbox`, for tests).

import nodemailer, { type Transporter } from 'nodemailer';
import type { EmailConfigView, EmailLogRow } from '../../shared/accounts';
import { EMAIL_RE } from '../../shared/accounts';
import { db, kvGet, kvSet } from '../db';

db.exec(`CREATE TABLE IF NOT EXISTS auth_email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT
)`);

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
}
interface SiteConfig {
  siteName: string;
  siteUrl: string;
}

const DEFAULT_SITE: SiteConfig = { siteName: 'AV Fleet Data & AI Monitoring Platform', siteUrl: '' };

function envSmtp(): SmtpConfig | null {
  const host = process.env.SMTP_HOST?.trim();
  if (!host) return null;
  const port = Number(process.env.SMTP_PORT || 587);
  return {
    host,
    port,
    secure: process.env.SMTP_SECURE ? /^(1|true|yes)$/i.test(process.env.SMTP_SECURE) : port === 465,
    user: process.env.SMTP_USER?.trim() ?? '',
    password: process.env.SMTP_PASSWORD ?? process.env.SMTP_PASS ?? '',
    from: process.env.MAIL_FROM?.trim() || process.env.SMTP_USER?.trim() || '',
  };
}

function dbSmtp(): SmtpConfig | null {
  const c = kvGet<SmtpConfig | null>('email_config', null);
  return c && c.host ? c : null;
}

export function smtpConfig(): { source: EmailConfigView['source']; config: SmtpConfig | null } {
  const env = envSmtp();
  if (env) return { source: 'environment', config: env };
  const saved = dbSmtp();
  return saved ? { source: 'database', config: saved } : { source: 'none', config: null };
}

export function siteConfig(): SiteConfig & { urlFromEnv: boolean } {
  const saved = { ...DEFAULT_SITE, ...kvGet<Partial<SiteConfig>>('site_config', {}) };
  const envUrl = process.env.APP_URL?.trim();
  const devDefault = process.env.NODE_ENV === 'production' ? `http://localhost:${process.env.PORT ?? 3000}` : 'http://localhost:5173';
  return {
    siteName: process.env.SITE_NAME?.trim() || saved.siteName || DEFAULT_SITE.siteName,
    siteUrl: (envUrl || saved.siteUrl || devDefault).replace(/\/+$/, ''),
    urlFromEnv: !!envUrl,
  };
}

export function saveSiteConfig(c: Partial<SiteConfig>): void {
  const cur = kvGet<Partial<SiteConfig>>('site_config', {});
  const next: Partial<SiteConfig> = { ...cur };
  if (c.siteName !== undefined) next.siteName = String(c.siteName).trim().slice(0, 120) || DEFAULT_SITE.siteName;
  if (c.siteUrl !== undefined) {
    const url = String(c.siteUrl).trim().replace(/\/+$/, '');
    if (url && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/i.test(url)) throw new Error('Site URL must start with http:// or https://');
    next.siteUrl = url;
  }
  kvSet('site_config', next);
}

export function validateSmtp(c: Partial<SmtpConfig>): SmtpConfig {
  const host = String(c.host ?? '').trim();
  const port = Number(c.port ?? 587);
  const from = String(c.from ?? '').trim();
  if (!host) throw new Error('Enter the SMTP server (host).');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SMTP port must be 1-65535 (usually 587, or 465 for SSL).');
  const fromAddr = from.match(/<([^>]+)>/)?.[1] ?? from;
  if (!EMAIL_RE.test(fromAddr)) throw new Error('Enter the "From" address, e.g. AV Platform <no-reply@example.com>.');
  return { host, port, secure: !!c.secure, user: String(c.user ?? '').trim(), password: String(c.password ?? ''), from };
}

/**
 * Save the in-app SMTP settings. An empty password keeps the saved one only while the server,
 * port and username stay the same; otherwise the saved password would be sent to a new server.
 */
export function saveSmtp(c: Partial<SmtpConfig> | null): void {
  if (envSmtp()) throw new Error('SMTP is set by environment variables (SMTP_HOST ...). Change it there.');
  if (!c) {
    kvSet('email_config', null);
    transporter = null;
    return;
  }
  const prev = dbSmtp();
  const sameServer = !!prev && prev.host === String(c.host ?? '').trim() && prev.port === Number(c.port ?? 587) && prev.user === String(c.user ?? '').trim();
  const next = validateSmtp({ ...c, password: c.password ? c.password : sameServer ? prev!.password : '' });
  kvSet('email_config', next);
  transporter = null;
}

export function emailView(): EmailConfigView {
  const { source, config } = smtpConfig();
  const site = siteConfig();
  return {
    source,
    host: config?.host ?? '',
    port: config?.port ?? 587,
    secure: config?.secure ?? false,
    user: config?.user ?? '',
    passwordSet: !!config?.password,
    from: config?.from ?? '',
    siteUrl: site.siteUrl,
    siteName: site.siteName,
  };
}

let transporter: Transporter | null = null;
let transporterKey = '';

function transportFor(c: SmtpConfig): Transporter {
  return nodemailer.createTransport({
    host: c.host,
    port: c.port,
    secure: c.secure,
    auth: c.user ? { user: c.user, pass: c.password } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

function backend(): 'smtp' | 'console' | 'memory' {
  const forced = process.env.EMAIL_BACKEND?.trim().toLowerCase();
  if (forced === 'console' || forced === 'memory') return forced;
  return smtpConfig().config ? 'smtp' : 'console';
}

export function emailConfigured(): boolean {
  return backend() === 'smtp';
}

/** Messages sent with EMAIL_BACKEND=memory (tests). */
export const outbox: { to: string; subject: string; text: string; html: string }[] = [];

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
  kind: string;
}

const logIns = db.prepare('INSERT INTO auth_email_log (ts, to_addr, subject, kind, status, error) VALUES (?, ?, ?, ?, ?, ?)');

/** Send (or print) one email and log the outcome. Never throws unless `throwOnError`. */
export async function sendMail(m: Mail, opts: { throwOnError?: boolean; config?: SmtpConfig } = {}): Promise<'sent' | 'console' | 'failed'> {
  const mode = opts.config ? 'smtp' : backend();
  try {
    if (mode === 'memory') {
      outbox.push({ to: m.to, subject: m.subject, text: m.text, html: m.html });
      logIns.run(Date.now(), m.to, m.subject, m.kind, 'console', null);
      return 'console';
    }
    if (mode === 'console') {
      console.log(`\n[email] (no SMTP configured - printed instead of sent)\n  To: ${m.to}\n  Subject: ${m.subject}\n${m.text.replace(/^/gm, '  | ')}\n`);
      logIns.run(Date.now(), m.to, m.subject, m.kind, 'console', null);
      return 'console';
    }
    const cfg = opts.config ?? smtpConfig().config!;
    let t: Transporter;
    if (opts.config) t = transportFor(cfg);
    else {
      const key = JSON.stringify(cfg);
      if (!transporter || key !== transporterKey) {
        transporter = transportFor(cfg);
        transporterKey = key;
      }
      t = transporter;
    }
    await t.sendMail({ from: cfg.from, to: m.to, subject: m.subject, text: m.text, html: m.html });
    if (opts.config) t.close();
    logIns.run(Date.now(), m.to, m.subject, m.kind, 'sent', null);
    return 'sent';
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    logIns.run(Date.now(), m.to, m.subject, m.kind, 'failed', msg);
    console.warn(`[email] sending "${m.subject}" to ${m.to} failed: ${msg}`);
    if (opts.throwOnError) throw new Error(`Email could not be sent: ${msg}`);
    return 'failed';
  }
}

/** Check that the SMTP server accepts our connection and login. */
export async function verifySmtp(config?: SmtpConfig): Promise<void> {
  const cfg = config ?? smtpConfig().config;
  if (!cfg) throw new Error('SMTP is not configured.');
  const t = transportFor(cfg);
  try {
    await t.verify();
  } finally {
    t.close();
  }
}

export function emailLog(limit = 100): EmailLogRow[] {
  return (db.prepare('SELECT * FROM auth_email_log ORDER BY id DESC LIMIT ?').all(limit) as any[]).map((r) => ({ id: r.id, ts: r.ts, to: r.to_addr, subject: r.subject, kind: r.kind, status: r.status, error: r.error }));
}

export function purgeEmailLog(): void {
  db.prepare('DELETE FROM auth_email_log WHERE ts < ?').run(Date.now() - 90 * 86_400_000);
}

// ---- Templates -----------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function layout(title: string, bodyHtml: string): string {
  const site = siteConfig();
  return `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:560px;background:#ffffff;border-radius:12px;border:1px solid #e2e8f0" cellpadding="0" cellspacing="0">
<tr><td style="padding:24px 28px 8px;font-size:13px;color:#64748b">${esc(site.siteName)}</td></tr>
<tr><td style="padding:0 28px 8px;font-size:20px;font-weight:700">${esc(title)}</td></tr>
<tr><td style="padding:8px 28px 28px;font-size:15px;line-height:1.55">${bodyHtml}</td></tr>
</table>
<p style="font-size:12px;color:#94a3b8;margin-top:16px">Educational simulation - not a real autonomous driving system.</p>
</td></tr></table></body></html>`;
}

const button = (href: string, label: string) =>
  `<p style="margin:24px 0"><a href="${esc(href)}" style="background:#0f766e;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block">${esc(label)}</a></p>
<p style="font-size:13px;color:#64748b">If the button does not work, copy this link into your browser:<br><span style="word-break:break-all">${esc(href)}</span></p>`;

const hoursText = (ms: number) => {
  const h = Math.round(ms / 3_600_000);
  return h >= 48 ? `${Math.round(h / 24)} days` : `${h} hour${h === 1 ? '' : 's'}`;
};

export function resetMail(u: { email: string; username: string; name: string }, link: string, ttlMs: number): Mail {
  const site = siteConfig();
  const subject = `Reset your password for ${site.siteName}`;
  const text = `Hello ${u.name},\n\nSomeone (hopefully you) asked to reset the password of the account "${u.username}".\n\nSet a new password here (the link works once, for ${hoursText(ttlMs)}):\n${link}\n\nIf you did not ask for this, you can ignore this email; your password stays the same.\n`;
  const html = layout('Reset your password', `<p>Hello ${esc(u.name)},</p><p>Someone (hopefully you) asked to reset the password of the account <b>${esc(u.username)}</b>.</p>${button(link, 'Set a new password')}<p style="font-size:13px;color:#64748b">The link works once, for ${hoursText(ttlMs)}. If you did not ask for this, ignore this email; your password stays the same.</p>`);
  return { to: u.email, subject, text, html, kind: 'password_reset' };
}

export function inviteMail(u: { email: string; username: string; name: string }, link: string, ttlMs: number, invitedBy: string): Mail {
  const site = siteConfig();
  const subject = `You are invited to ${site.siteName}`;
  const text = `Hello ${u.name},\n\n${invitedBy} created an account for you on ${site.siteName}.\nUsername: ${u.username}\n\nChoose your password here (the link works once, for ${hoursText(ttlMs)}):\n${link}\n`;
  const html = layout('You are invited', `<p>Hello ${esc(u.name)},</p><p>${esc(invitedBy)} created an account for you on <b>${esc(site.siteName)}</b>.</p><p>Username: <b>${esc(u.username)}</b></p>${button(link, 'Choose your password')}<p style="font-size:13px;color:#64748b">The link works once, for ${hoursText(ttlMs)}.</p>`);
  return { to: u.email, subject, text, html, kind: 'invite' };
}

export function passwordChangedMail(u: { email: string; username: string; name: string }): Mail {
  const site = siteConfig();
  const subject = `Your password for ${site.siteName} was changed`;
  const when = new Date().toUTCString();
  const text = `Hello ${u.name},\n\nThe password of the account "${u.username}" was changed (${when}). Other signed-in devices were signed out.\n\nIf this was not you, reset your password now: ${site.siteUrl}/forgot-password\nand tell an administrator.\n`;
  const html = layout('Your password was changed', `<p>Hello ${esc(u.name)},</p><p>The password of the account <b>${esc(u.username)}</b> was changed (${esc(when)}). Other signed-in devices were signed out.</p><p>If this was not you, <a href="${esc(site.siteUrl)}/forgot-password">reset your password now</a> and tell an administrator.</p>`);
  return { to: u.email, subject, text, html, kind: 'password_changed' };
}

/** Sent to the OLD address when an account's email changes. */
export function emailChangedMail(oldEmail: string, u: { username: string; name: string; email: string }): Mail {
  const site = siteConfig();
  const subject = `The email address of your ${site.siteName} account was changed`;
  const text = `Hello ${u.name},\n\nThe email address of the account "${u.username}" was changed from this address to ${u.email}. Password reset links now go to the new address.\n\nIf this was not you, tell an administrator now.\n`;
  const html = layout('Your email address was changed', `<p>Hello ${esc(u.name)},</p><p>The email address of the account <b>${esc(u.username)}</b> was changed from this address to <b>${esc(u.email)}</b>. Password reset links now go to the new address.</p><p>If this was not you, tell an administrator now.</p>`);
  return { to: oldEmail, subject, text, html, kind: 'email_changed' };
}

export function testMail(to: string, by: string): Mail {
  const site = siteConfig();
  const subject = `Test email from ${site.siteName}`;
  const text = `This is a test email sent by ${by}. SMTP works.\n`;
  return { to, subject, text, html: layout('SMTP works', `<p>This is a test email sent by ${esc(by)}. Password reset and invite emails will be delivered like this one.</p>`), kind: 'test' };
}
