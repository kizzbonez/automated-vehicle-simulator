import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { Navigate, Route, Routes, useMatch, useParams } from 'react-router-dom';
import type { AuthStatus } from '../../shared/accounts';
import type { Permission } from '../../shared/constants';
import Layout from './components/Layout';
import { Card, useCan } from './components/ui';
import { api, refreshMe } from './lib/api';
import { useLive } from './lib/store';
import { connectWs, disconnectWs } from './lib/ws';
import ForgotPassword from './pages/auth/ForgotPassword';
import Login from './pages/auth/Login';
import ResetPassword from './pages/auth/ResetPassword';
import Setup from './pages/auth/Setup';
import Overview from './pages/Overview';

const VehicleDetail = lazy(() => import('./pages/VehicleDetail'));
const DataQuality = lazy(() => import('./pages/DataQuality'));
const ModelPerformance = lazy(() => import('./pages/ModelPerformance'));
const Alerts = lazy(() => import('./pages/Alerts'));
const SelfTraining = lazy(() => import('./pages/SelfTraining'));
const Retraining = lazy(() => import('./pages/Retraining'));
const Registry = lazy(() => import('./pages/Registry'));
const Ota = lazy(() => import('./pages/Ota'));
const Scenarios = lazy(() => import('./pages/Scenarios'));
const Faults = lazy(() => import('./pages/Faults'));
const SettingsPage = lazy(() => import('./pages/Settings'));
const Audit = lazy(() => import('./pages/Audit'));
const Parking = lazy(() => import('./pages/Parking'));
const Account = lazy(() => import('./pages/Account'));
const Users = lazy(() => import('./pages/admin/Users'));
const UserEdit = lazy(() => import('./pages/admin/UserEdit'));
const GroupList = lazy(() => import('./pages/admin/Groups').then((m) => ({ default: m.GroupList })));
const GroupEdit = lazy(() => import('./pages/admin/Groups').then((m) => ({ default: m.GroupEdit })));
const Email = lazy(() => import('./pages/admin/Email'));

/** Page guard: explains what is missing instead of showing a broken page. */
function RequirePerm({ perm, children }: { perm: Permission; children: ReactNode }) {
  const ok = useCan(perm);
  return ok ? <>{children}</> : <Card title="No access">You do not have permission to open this page. Ask an administrator to add you to a group that has it.</Card>;
}

/** "/new" needs the add permission; an existing record needs the view permission. */
function EditGuard({ add, view, children }: { add: Permission; view: Permission; children: ReactNode }) {
  const { id } = useParams();
  return <RequirePerm perm={id === 'new' ? add : view}>{children}</RequirePerm>;
}

const FALLBACK_STATUS: AuthStatus = { setupRequired: false, siteName: 'AV Fleet Data & AI Monitoring Platform', emailConfigured: false };

export async function loadBootstrap(): Promise<void> {
  const b = await api('/bootstrap');
  useLive.setState({
    boot: b.boot,
    settings: b.settings,
    faults: b.faults,
    models: b.models,
    selftrain: b.selftrain,
    cloud: b.cloud,
    ...(b.fleet.length ? { fleet: b.fleet, simTime: b.simTime } : {}),
  });
  (window as any).__bootstrap = b;
  const [alerts, deployments, rl, metrics, packages, report] = await Promise.all([api('/alerts'), api('/deployments'), api('/rl'), api('/metrics'), api('/packages'), api('/quality/report')]);
  useLive.setState({
    alerts,
    deployments: Object.fromEntries(deployments.map((d: any) => [d.id, d])),
    rl: { status: rl.status, episodes: rl.history },
    metrics,
    packages,
    csvReport: report,
  });
}

export default function App() {
  const user = useLive((s) => s.user);
  const token = user?.token ?? null;
  const status = useLive((s) => s.authStatus);
  const phase = useLive((s) => s.boot.phase);
  // Reset / invite links are full-screen pages, also when someone is signed in.
  const resetLink = useMatch('/reset-password/:token');
  const inviteLink = useMatch('/invite/:token');

  // Is a first-time setup needed? (checked on load and after every sign-out)
  useEffect(() => {
    if (token) return;
    api<AuthStatus>('/auth/status')
      .then((s) => useLive.setState({ authStatus: s }))
      .catch(() => useLive.setState({ authStatus: FALLBACK_STATUS }));
  }, [token]);

  // A saved session: check it is still valid and load current groups / permissions.
  useEffect(() => {
    if (token) void refreshMe();
  }, [token]);

  useEffect(() => {
    if (!token) {
      disconnectWs();
      return;
    }
    connectWs();
    loadBootstrap().catch((e) => console.warn(e));
  }, [token]);

  // Reload the snapshot once the server finishes booting (first start trains model v1).
  useEffect(() => {
    if (token && phase === 'ready') loadBootstrap().catch(() => {});
  }, [phase, token]);

  if (!user) {
    if (!status) return <div className="grid min-h-screen place-items-center text-sm text-slate-500">Loading...</div>;
    if (status.setupRequired) return <Setup />;
    return (
      <Routes>
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/reset-password/:token" element={<ResetPassword />} />
        <Route path="/invite/:token" element={<ResetPassword invite />} />
        {/* Any other address shows the sign-in form and stays, so you land there after signing in. */}
        <Route path="*" element={<Login />} />
      </Routes>
    );
  }
  if (resetLink || inviteLink) return <ResetPassword invite={!!inviteLink} token={(resetLink ?? inviteLink)!.params.token} />;
  return (
    <Layout>
      <Suspense fallback={<div className="p-10 text-center text-sm text-slate-500">Loading...</div>}>
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/vehicles" element={<Navigate to="/vehicles/V001" replace />} />
          <Route path="/vehicles/:id" element={<VehicleDetail />} />
          <Route path="/quality" element={<DataQuality />} />
          <Route path="/performance" element={<ModelPerformance />} />
          <Route path="/alerts" element={<Alerts />} />
          <Route path="/self-training" element={<SelfTraining />} />
          <Route path="/parking" element={<Parking />} />
          <Route path="/retraining" element={<Retraining />} />
          <Route path="/registry" element={<Registry />} />
          <Route path="/ota" element={<Ota />} />
          <Route path="/scenarios" element={<Scenarios />} />
          <Route path="/faults" element={<Faults />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/audit" element={<Audit />} />
          <Route path="/account" element={<Account />} />
          <Route path="/admin/users" element={<RequirePerm perm="auth.view_user"><Users /></RequirePerm>} />
          <Route path="/admin/users/:id" element={<EditGuard add="auth.add_user" view="auth.view_user"><UserEdit /></EditGuard>} />
          <Route path="/admin/groups" element={<RequirePerm perm="auth.view_group"><GroupList /></RequirePerm>} />
          <Route path="/admin/groups/:id" element={<EditGuard add="auth.add_group" view="auth.view_group"><GroupEdit /></EditGuard>} />
          <Route path="/admin/email" element={<RequirePerm perm="auth.manage_email"><Email /></RequirePerm>} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </Layout>
  );
}
