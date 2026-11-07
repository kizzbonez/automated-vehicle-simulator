import { useState } from 'react';
import { DEMO_USERS, DISCLAIMER, ROLE_LABELS, type Role } from '../../../shared/constants';
import { inputCls } from '../components/ui';
import { api } from '../lib/api';
import { setUser } from '../lib/store';

const ROLE_INFO: Record<Role, { icon: string; can: string[] }> = {
  operator: { icon: '◎', can: ['Monitor the live fleet', 'Acknowledge & resolve alerts', 'Run demo scenarios and faults'] },
  data_steward: { icon: '✓', can: ['Decide on quarantined records', 'Approve corrections / reject', 'Import CSV data'] },
  ml_engineer: { icon: '⚙', can: ['Retrain models', 'Approve candidates (named reviewer)', 'Deploy OTA & roll back'] },
};

export default function Login() {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const go = async (username: string) => {
    setBusy(username);
    setError(null);
    try {
      const u = await api('/login', { body: { username, name: name.trim() || undefined } });
      setUser(u);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="flex min-h-screen flex-col bg-gradient-to-br from-slate-50 via-white to-brand-50">
      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center px-6 py-12">
        <div className="mb-10 flex items-center gap-4">
          <div className="grid h-14 w-14 place-items-center rounded-2xl bg-gradient-to-br from-brand-500 to-brand-700 text-2xl text-white shadow-lg">⛟</div>
          <div>
            <h1 className="text-3xl font-bold tracking-tight text-slate-900">AV Fleet Data & AI Monitoring Platform</h1>
            <p className="text-slate-600">Group C: Autonomous Vehicle - from sensor data to safety decisions, retraining and OTA updates, live.</p>
          </div>
        </div>
        <div className="mb-6 max-w-md">
          <label className="mb-1 block text-xs font-semibold text-slate-600">Your name (optional - used as reviewer name in the audit log)</label>
          <input className={inputCls} placeholder="e.g. Juan Dela Cruz" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {DEMO_USERS.map((u) => (
            <button key={u.username} onClick={() => go(u.username)} disabled={!!busy} className="group rounded-2xl border border-slate-200 bg-white p-5 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-brand-300 hover:shadow-lg disabled:opacity-60">
              <div className="flex items-center gap-3">
                <span className="grid h-10 w-10 place-items-center rounded-xl bg-brand-50 text-lg text-brand-700 ring-1 ring-brand-100">{ROLE_INFO[u.role].icon}</span>
                <div>
                  <div className="font-semibold text-slate-900">{ROLE_LABELS[u.role]}</div>
                  <div className="text-xs text-slate-500">Demo user: {u.name}</div>
                </div>
              </div>
              <ul className="mt-4 space-y-1.5 text-sm text-slate-600">
                {ROLE_INFO[u.role].can.map((c) => (
                  <li key={c} className="flex gap-2">
                    <span className="text-brand-600">✓</span>
                    {c}
                  </li>
                ))}
              </ul>
              <div className="mt-5 text-sm font-semibold text-brand-700 group-hover:underline">{busy === u.username ? 'Signing in...' : 'Sign in →'}</div>
            </button>
          ))}
        </div>
        {error && <div className="mt-4 rounded-lg bg-red-50 px-4 py-2 text-sm text-red-800">{error}</div>}
        <p className="mt-8 text-xs text-slate-500">Actions a role cannot perform are disabled in the dashboard and refused by the API. Every action is written to the audit log.</p>
      </div>
      <footer className="border-t border-slate-200 bg-white/70 px-6 py-4 text-center text-xs font-semibold text-slate-600">{DISCLAIMER}</footer>
    </div>
  );
}
