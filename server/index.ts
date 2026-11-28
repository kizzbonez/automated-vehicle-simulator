// AV Fleet Data & AI Monitoring Platform - server entry point.
// Educational simulation for an AI system design course. Not a real autonomous driving system.
//
// Start-up sequence:
//   1. open SQLite, load settings and the HD map service
//   2. start HTTP + WebSocket so dashboards can connect immediately
//   3. first start only: import the seed CSV (quality report) and train model v1
//   4. start the live fleet, the cloud/OTA services, alert checks and the self-training loop

import './env'; // first: loads .env before other modules read process.env
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { FLEET_IDS } from '../shared/constants';
import { initSelfTraining, getLoopState } from './ai/selftrain';
import { getTf } from './ai/tf';
import { bootstrapV1 } from './ai/trainer';
import { raiseAlert } from './alerts';
import { SYSTEM } from './audit';
import { authMiddleware } from './auth';
import { emailView, purgeEmailLog } from './accounts/mail';
import { currentSetupCode, purgeExpired, sessionFromToken } from './accounts/store';
import { db } from './db';
import { attachHub, broadcast, onClientConnect } from './hub';
import * as metrics from './metrics';
import { startCloud } from './ota/cloud';
import { listPackages, tickDeployments } from './ota/deploy';
import { importCsv } from './quality/csvImport';
import { featureStatsOf, getProduction, listModels, loadBaseDriver } from './registry';
import { api, bootState, metricsSnapshot } from './routes';
import { getSettings } from './settings';
import { fleet } from './sim/fleet';
import { initMapService } from './sim/mapService';

const PORT = Number(process.env.PORT ?? (process.env.NODE_ENV === 'production' ? 3000 : 3001));

function setBoot(phase: string, message: string) {
  bootState.phase = phase;
  bootState.message = message;
  broadcast('boot', { ...bootState });
  console.log(`[boot] ${message}`);
}

async function main() {
  initMapService();
  const app = express();
  app.disable('x-powered-by');
  // Client IPs (rate limits, sessions, audit): by default trust X-Forwarded-For only from this
  // machine (the Vite dev proxy forwards it), so classmates are not all "127.0.0.1". Behind
  // nginx / a load balancer on another host, set TRUST_PROXY=1 (or its address).
  const tp = process.env.TRUST_PROXY?.trim();
  app.set('trust proxy', tp ? (/^\d+$/.test(tp) ? Number(tp) : tp === 'true' ? true : tp) : 'loopback');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    // Other sites get only our origin, never the path (reset / invite tokens stay private).
    // Not "no-referrer": OpenStreetMap blocks map tiles requested without a Referer (HTTP 403).
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json({ limit: '5mb' }));
  app.use(authMiddleware);
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', api);
  const dist = path.resolve('dist/client');
  if (fs.existsSync(dist)) {
    app.use(express.static(dist));
    app.use((req, res, next) => (req.method === 'GET' && !req.path.startsWith('/api') ? res.sendFile(path.join(dist, 'index.html')) : next()));
  }
  const server = http.createServer(app);
  attachHub(server, (token) => {
    const p = sessionFromToken(token);
    return p ? { sessionId: p.sessionId, userId: p.id } : null;
  });
  onClientConnect((send) => {
    send('boot', bootState);
    if (bootState.phase !== 'ready') return;
    send('fleet-status', { vehicles: fleet.status(), simTime: fleet.simTimeOfDay(), eps: metrics.eventsPerSecond(), at: Date.now() });
    send('selftrain', getLoopState());
    send('faults', fleet.getFaults());
    send('settings', getSettings());
    send('metrics', metricsSnapshot());
  });
  await new Promise<void>((resolve) => server.listen(PORT, resolve));
  console.log(`\n  AV Fleet Data & AI Monitoring Platform - API on http://localhost:${PORT}`);
  console.log('  Educational simulation for an AI system design course. Not a real autonomous driving system.\n');
  const mail = emailView();
  console.log(mail.source === 'none' ? '[email] No SMTP configured: emails (password reset, invites) are printed here in the console.' : `[email] SMTP ${mail.host}:${mail.port} (${mail.source === 'environment' ? 'from .env / environment' : 'set in the app'}), links point to ${mail.siteUrl}`);
  const code = currentSetupCode();
  if (code) {
    const bar = '='.repeat(66);
    console.log(`\n  ${bar}`);
    console.log('    FIRST-TIME SETUP - no accounts exist yet.');
    console.log(`    Open the dashboard and enter this setup code:  ${code}`);
    console.log('    (or create an admin in a terminal: npm run createsuperuser)');
    console.log(`  ${bar}\n`);
  }

  const { backend } = await getTf();
  console.log(`[ai] TensorFlow.js backend: ${backend}`);

  // ---- First start: CSV import ---------------------------------------------------------
  const imported = (db.prepare('SELECT COUNT(*) AS n FROM csv_imports').get() as { n: number }).n > 0;
  if (!imported) {
    setBoot('importing', 'Importing seed CSV grp.c_autonomous_vehicle.csv through the data-quality gate...');
    const csv = fs.readFileSync(path.resolve('seed/grp.c_autonomous_vehicle.csv'), 'utf8');
    const report = importCsv(csv, 'grp.c_autonomous_vehicle.csv', SYSTEM);
    console.log(`[csv] ${report.rows} rows: ${report.summary.cleanForTraining} clean, ${report.issues.length} issues found`);
  }

  // ---- First start: model v1 ---------------------------------------------------------------
  if (!getProduction()) {
    setBoot('training', 'Training model v1 (clean CSV rows + expert-driver simulator data) with TensorFlow.js...');
    await bootstrapV1();
    console.log(`[ai] model ${getProduction()?.version} trained and set as production`);
  }

  // ---- AI driver network (one network for driving and parking) ------------------------------
  const drv = loadBaseDriver(path.resolve('seed/ai-driver.json'));
  if (drv === 'missing') console.warn('[ai] seed/ai-driver.json not found: the cars have no AI driver. Run `npm run train-driver` once.');
  else console.log(`[ai] AI driver network: ${drv === 'loaded' ? 'loaded seed/ai-driver.json' : 'using the stored network'}`);

  // ---- Live services -------------------------------------------------------------------------
  fleet.init();
  initSelfTraining();
  fleet.start();
  startCloud();
  setInterval(tickDeployments, 250);
  startAlertChecks();
  setInterval(() => broadcast('metrics', metricsSnapshot()), 2000);
  setInterval(pruneOldData, 10 * 60_000).unref();
  setBoot('ready', `Live: ${FLEET_IDS.length} vehicles streaming`);
  // Initial snapshot for dashboards already connected while booting
  broadcast('fleet-status', { vehicles: fleet.status(), simTime: fleet.simTimeOfDay(), eps: 0, at: Date.now() });
  broadcast('models', listModels());
  broadcast('packages', listPackages());
  broadcast('selftrain', getLoopState());
}

/** Periodic fleet-level alert rules (pass rate, camera degradation, drift, offline vehicles). */
function startAlertChecks() {
  const offlineSince = new Map<string, number>();
  setInterval(() => {
    const s = getSettings();
    const pr = metrics.passRate(30_000);
    if (pr.n >= 30 && pr.rate < s.qualityPassRateMin) {
      raiseAlert({ rule: 'qualityPassRate', severity: 'warning', title: 'Data-quality pass rate low', message: `Only ${pr.rate.toFixed(1)}% of live events passed the quality gate in the last 30 s (minimum ${s.qualityPassRateMin}%).`, throttleMs: 60_000 });
    }
    const cam = metrics.cameraDegradedPct(30_000);
    if (cam.n >= 30 && cam.pct > s.cameraDegradedMaxPct) {
      raiseAlert({ rule: 'cameraDegraded', severity: 'warning', title: 'Camera degraded in many events', message: `${cam.pct.toFixed(0)}% of events in the last 30 s report a degraded camera (limit ${s.cameraDegradedMaxPct}%).`, throttleMs: 60_000 });
    }
    const prod = getProduction();
    const drift = metrics.computeDrift(prod ? featureStatsOf(prod.version) : null, s.driftThreshold, prod?.version ?? '-');
    if (drift.n >= 200 && drift.score > s.driftThreshold) {
      raiseAlert({ rule: 'drift', severity: 'warning', title: 'Data drift detected', message: `Drift score ${drift.score.toFixed(2)} exceeds ${s.driftThreshold} (camera degraded ${(drift.camDegraded.current * 100).toFixed(0)}% vs ${(drift.camDegraded.training * 100).toFixed(0)}% in training data).`, throttleMs: 120_000 });
    }
    for (const v of fleet.status()) {
      if (!v.online) {
        if (!offlineSince.has(v.id)) offlineSince.set(v.id, Date.now());
        raiseAlert({ rule: 'vehicleOffline', severity: 'critical', vehicle: v.id, title: `Vehicle offline - ${v.id}`, message: `No telemetry from ${v.id} for more than ${s.offlineAfterS} s.`, throttleMs: 120_000 });
      } else offlineSince.delete(v.id);
    }
  }, 2000);
}

/** Keep the database at a sensible size for a long-running classroom demo. */
function pruneOldData() {
  purgeExpired();
  purgeEmailLog();
  const cutoff = Date.now() - 6 * 3600_000;
  db.prepare("DELETE FROM events WHERE source = 'live' AND received_at < ?").run(cutoff);
  db.prepare("DELETE FROM quality_results WHERE source = 'live' AND created_at < ?").run(cutoff);
  db.prepare("DELETE FROM quarantine WHERE source = 'live' AND created_at < ? AND status != 'open'").run(cutoff);
  // Hard cases are kept longer than normal frames but are capped too. Otherwise they fill the
  // table, every normal frame is deleted and training sees almost no ordinary driving.
  const hard = (db.prepare('SELECT COUNT(*) AS n FROM driving_logs WHERE hard_case = 1').get() as { n: number }).n;
  if (hard > 100_000) db.prepare('DELETE FROM driving_logs WHERE id IN (SELECT id FROM driving_logs WHERE hard_case = 1 ORDER BY id LIMIT ?)').run(hard - 100_000);
  const n = (db.prepare('SELECT COUNT(*) AS n FROM driving_logs').get() as { n: number }).n;
  if (n > 150_000) db.prepare('DELETE FROM driving_logs WHERE hard_case = 0 AND id IN (SELECT id FROM driving_logs WHERE hard_case = 0 ORDER BY id LIMIT ?)').run(n - 150_000);
  const c = (db.prepare('SELECT COUNT(*) AS n FROM control_logs').get() as { n: number }).n;
  if (c > 40_000) db.prepare('DELETE FROM control_logs WHERE id IN (SELECT id FROM control_logs ORDER BY id LIMIT ?)').run(c - 40_000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
