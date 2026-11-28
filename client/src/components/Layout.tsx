import { useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { DISCLAIMER, hasPerm, type Permission } from '../../../shared/constants';
import { signOut } from '../lib/api';
import { STAGE_LABEL } from '../lib/format';
import { useLive } from '../lib/store';
import Toasts from './Toasts';
import { cx, useNow } from './ui';

const NAV: { group: string; items: { to: string; label: string; icon: string; badge?: 'alerts' | 'approval'; perm?: Permission }[] }[] = [
  {
    group: 'Monitor',
    items: [
      { to: '/', label: 'Fleet Overview', icon: '◎' },
      { to: '/vehicles/V001', label: 'Vehicle Detail', icon: '⬢' },
      { to: '/quality', label: 'Data Quality', icon: '✓' },
      { to: '/performance', label: 'Model Performance & Drift', icon: '∿' },
      { to: '/alerts', label: 'Alerts & Incidents', icon: '!', badge: 'alerts' },
    ],
  },
  {
    group: 'Learn & deploy',
    items: [
      { to: '/self-training', label: 'Self-Training Loop', icon: '↻', badge: 'approval' },
      { to: '/parking', label: 'Parking (AI driver)', icon: 'P' },
      { to: '/retraining', label: 'Retraining', icon: '⚙' },
      { to: '/registry', label: 'Evaluation & Registry', icon: '▤' },
      { to: '/ota', label: 'OTA Deployments', icon: '⇪' },
    ],
  },
  {
    group: 'Demo control',
    items: [
      { to: '/scenarios', label: 'Scenarios & 3D World', icon: '◭' },
      { to: '/faults', label: 'Fault Injection', icon: '⚡' },
    ],
  },
  {
    group: 'Admin',
    items: [
      { to: '/settings', label: 'Settings', icon: '≡' },
      { to: '/audit', label: 'Audit Log', icon: '☰' },
    ],
  },
  {
    group: 'Accounts',
    items: [
      { to: '/admin/users', label: 'Users', icon: '☺', perm: 'auth.view_user' },
      { to: '/admin/groups', label: 'Groups', icon: '⚑', perm: 'auth.view_group' },
      { to: '/admin/email', label: 'Email (SMTP)', icon: '✉', perm: 'auth.manage_email' },
    ],
  },
];

const ACCOUNT_ITEM = { to: '/account', label: 'My account', icon: '☺' };

function LiveIndicator() {
  const now = useNow(250);
  const connected = useLive((s) => s.connected);
  const last = useLive((s) => s.lastMessageAt);
  const eps = useLive((s) => s.eps);
  const simTime = useLive((s) => s.simTime);
  const live = connected && now - last < 3000;
  const age = last ? Math.max(0, (now - last) / 1000) : null;
  const hour = Number(simTime.split(':')[0] ?? 12);
  const night = hour >= 19 || hour < 6;
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className={cx('inline-flex items-center gap-2 rounded-full px-2.5 py-1 font-bold tracking-wide', live ? 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200' : 'bg-amber-50 text-amber-800 ring-1 ring-amber-200')}>
        <span className={cx('h-2 w-2 rounded-full', live ? 'live-dot bg-[#0ca30c]' : 'bg-[#fab219]')} />
        {live ? 'LIVE' : connected ? 'STALE' : 'RECONNECTING'}
      </span>
      <span className="hidden rounded-full bg-slate-100 px-2.5 py-1 font-semibold text-slate-700 tabular sm:inline">{eps.toFixed(1)} events/s</span>
      <span className="hidden rounded-full bg-slate-100 px-2.5 py-1 text-slate-600 tabular md:inline">Updated {age === null ? '-' : age < 1 ? `${(age * 1000).toFixed(0)} ms` : `${age.toFixed(1)} s`} ago</span>
      {simTime && (
        <span className="hidden rounded-full bg-slate-100 px-2.5 py-1 text-slate-600 tabular lg:inline" title="Simulated time of day (drives day / night)">
          {night ? '☾' : '☀'} Sim {simTime}
        </span>
      )}
    </div>
  );
}

function roleText(u: { isSuperuser: boolean; groups: string[] }): string {
  return u.isSuperuser ? 'Superuser' : u.groups.join(', ') || 'No group';
}

function UserMenu() {
  const user = useLive((s) => s.user)!;
  const [open, setOpen] = useState(false);
  const initials = user.name.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase();
  return (
    <div className="relative">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-2 rounded-xl px-2 py-1 hover:bg-slate-100" aria-haspopup="menu" aria-expanded={open}>
        <span className="grid h-8 w-8 place-items-center rounded-full bg-brand-600 text-xs font-bold text-white">{initials}</span>
        <span className="hidden max-w-[14rem] text-left sm:block">
          <span className="block truncate text-sm leading-tight font-semibold text-slate-900">{user.name}</span>
          <span className="block truncate text-[11px] leading-tight text-slate-500">{roleText(user)}</span>
        </span>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-[1100] mt-2 w-72 rounded-xl border border-slate-200 bg-white p-2 shadow-xl" onMouseLeave={() => setOpen(false)}>
          <div className="border-b border-slate-100 px-2 pt-1 pb-2">
            <div className="truncate text-sm font-semibold text-slate-900">{user.name}</div>
            <div className="truncate text-xs text-slate-500">
              {user.username}
              {user.email ? ` · ${user.email}` : ''}
            </div>
            <div className="mt-1 truncate text-[11px] text-slate-500">{roleText(user)}</div>
          </div>
          <Link role="menuitem" to="/account" onClick={() => setOpen(false)} className="mt-1 block rounded-lg px-2 py-2 text-sm text-slate-800 hover:bg-slate-50">
            My account
          </Link>
          {hasPerm(user, 'auth.view_user') && (
            <Link role="menuitem" to="/admin/users" onClick={() => setOpen(false)} className="block rounded-lg px-2 py-2 text-sm text-slate-800 hover:bg-slate-50">
              Users & groups
            </Link>
          )}
          <button role="menuitem" onClick={() => void signOut()} className="mt-1 w-full rounded-lg px-2 py-2 text-left text-sm text-red-700 hover:bg-red-50">
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

export default function Layout({ children }: { children: ReactNode }) {
  const loc = useLocation();
  const openAlerts = useLive((s) => s.alerts.filter((a) => a.status === 'open').length);
  const stage = useLive((s) => s.selftrain?.stage);
  const boot = useLive((s) => s.boot);
  const [mobileOpen, setMobileOpen] = useState(false);
  const user = useLive((s) => s.user);
  // Only show what this user may open (sections with nothing left are hidden).
  const nav = NAV.map((g) => ({ ...g, items: g.items.filter((i) => !i.perm || hasPerm(user, i.perm)) })).filter((g) => g.items.length);
  const all = [...NAV.flatMap((g) => g.items), ACCOUNT_ITEM];
  const prefix = (to: string) => (to.startsWith('/admin/') ? to : `/${to.split('/')[1]}`);
  const current = all.find((i) => (i.to === '/' ? loc.pathname === '/' : loc.pathname === prefix(i.to) || loc.pathname.startsWith(`${prefix(i.to)}/`))) ?? all[0];

  const sidebar = (
    <nav className="flex h-full flex-col">
      <div className="flex items-center gap-3 px-5 py-5">
        <div className="grid h-10 w-10 place-items-center rounded-xl bg-gradient-to-br from-brand-500 to-brand-700 text-lg text-white shadow-md">⛟</div>
        <div>
          <div className="text-[15px] leading-tight font-bold tracking-tight text-slate-900">AV Fleet</div>
          <div className="text-[11px] leading-tight text-slate-500">Data & AI Monitoring Platform</div>
        </div>
      </div>
      <div className="flex-1 space-y-5 overflow-y-auto px-3 pb-4">
        {nav.map((g) => (
          <div key={g.group}>
            <div className="px-3 pb-1.5 text-[10.5px] font-bold tracking-wider text-slate-400 uppercase">{g.group}</div>
            {g.items.map((i) => (
              <NavLink
                key={i.to}
                to={i.to}
                end={i.to === '/'}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) => cx('group mb-0.5 flex items-center gap-3 rounded-xl px-3 py-2 text-[13.5px] font-medium transition', isActive || (i.to.startsWith('/vehicles') && loc.pathname.startsWith('/vehicles')) ? 'bg-brand-50 text-brand-800' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900')}
              >
                <span className="grid h-6 w-6 place-items-center rounded-md bg-white text-[13px] shadow-sm ring-1 ring-slate-200">{i.icon}</span>
                <span className="flex-1 truncate">{i.label}</span>
                {i.badge === 'alerts' && openAlerts > 0 && <span className="rounded-full bg-[#d03b3b] px-1.5 py-0.5 text-[10px] font-bold text-white">{openAlerts > 99 ? '99+' : openAlerts}</span>}
                {i.badge === 'approval' && stage === 'awaiting_approval' && <span className="rounded-full bg-[#fab219] px-1.5 py-0.5 text-[10px] font-bold text-slate-900">!</span>}
              </NavLink>
            ))}
          </div>
        ))}
      </div>
      {stage && (
        <div className="m-3 rounded-xl bg-slate-50 p-3 text-xs ring-1 ring-slate-200">
          <div className="font-semibold text-slate-700">Self-training loop</div>
          <div className="mt-0.5 text-slate-500">
            Stage: <span className="font-semibold text-slate-800">{STAGE_LABEL[stage] ?? stage}</span>
          </div>
        </div>
      )}
    </nav>
  );

  return (
    <div className="min-h-screen">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 border-r border-slate-200 bg-white lg:block">{sidebar}</aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 bg-slate-900/30 lg:hidden" onClick={() => setMobileOpen(false)}>
          <aside className="h-full w-64 bg-white" onClick={(e) => e.stopPropagation()}>
            {sidebar}
          </aside>
        </div>
      )}
      <div className="lg:pl-64">
        <header className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-slate-200 bg-white/85 px-4 py-2.5 backdrop-blur md:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button className="rounded-lg p-2 hover:bg-slate-100 lg:hidden" onClick={() => setMobileOpen(true)}>
              ☰
            </button>
            <h1 className="truncate text-lg font-bold tracking-tight text-slate-900">{current.label}</h1>
          </div>
          <div className="flex items-center gap-3">
            <LiveIndicator />
            <UserMenu />
          </div>
        </header>
        {boot.phase !== 'ready' && (
          <div className="mx-4 mt-4 flex items-center gap-3 rounded-xl border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-900 md:mx-6">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-brand-600 border-t-transparent" />
            <span>
              <b>Starting up:</b> {boot.message}
            </span>
          </div>
        )}
        <main className="mx-auto max-w-[1680px] px-4 py-5 md:px-6">{children}</main>
        <footer className="border-t border-slate-200 px-6 py-4 text-center text-xs text-slate-500">
          <span className="font-semibold text-slate-600">{DISCLAIMER}</span>
          <span className="mx-2 text-slate-300">|</span>
          Group C: Autonomous Vehicle - AI System Design course project
        </footer>
      </div>
      <Toasts />
    </div>
  );
}
