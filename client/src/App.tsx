import { lazy, Suspense, useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import Layout from './components/Layout';
import { api } from './lib/api';
import { useLive } from './lib/store';
import { connectWs } from './lib/ws';
import Login from './pages/Login';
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
  const phase = useLive((s) => s.boot.phase);

  useEffect(() => {
    if (!user) return;
    connectWs();
    loadBootstrap().catch((e) => console.warn(e));
  }, [user]);

  // Reload the snapshot once the server finishes booting (first start trains model v1).
  useEffect(() => {
    if (user && phase === 'ready') loadBootstrap().catch(() => {});
  }, [phase, user]);

  if (!user) return <Login />;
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
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </Layout>
  );
}
