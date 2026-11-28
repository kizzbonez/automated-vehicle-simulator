// REST API. Every state-changing action checks the caller's role and is
// written to the audit log (who, what, when).

import express, { type Response } from 'express';
import { CLASS_PROPS, FLEET_IDS, hasPerm, QUALITY_DIMENSIONS } from '../shared/constants';
import { adminApi, authApi } from './accounts/routes';
import { getTown } from '../shared/town';
import { approveModel, forceTrigger, getLoopState, manualTraining, noteDeploymentStarted } from './ai/selftrain';
import { datasetSummary, listRuns, trainingBusy } from './ai/trainer';
import { evaluateModel } from './ai/evaluate';
import { resetRl, rlHistory, rlStatus, startRl, stopRl } from './ai/rl';
import { ackAlert, alertTrail, listAlerts, resolveAlert, RULE_LABELS } from './alerts';
import { audit } from './audit';
import { actorOf, requireAuth, requirePerm, type AuthedRequest } from './auth';
import { exportBundle, importBundle } from './bundle';
import { db, parseJson } from './db';
import { broadcast } from './hub';
import * as metrics from './metrics';
import { cloudMessages, publishAndDeployMap, simulateDelayedMapUpdate } from './ota/cloud';
import { publicKeyFingerprint } from './ota/crypto';
import { deployModel, listDeployments, listPackages, rollback, simulateDowngrade, simulateTampered, startMapDeployment } from './ota/deploy';
import { parkingReplay } from './ai/driverTrainer';
import { townLots } from '../shared/parking';
import { importCsv, latestReport } from './quality/csvImport';
import { QualityGate } from './quality/gate';
import { rowToQuarantine } from './quality/store';
import { activeModel, baseControlInfo, featureStatsOf, getModel, getProduction, listModels, updateModel, weightsJson } from './registry';
import { getSettings, updateSettings } from './settings';
import { fleet } from './sim/fleet';
import { allMaps, latestMap } from './sim/mapService';
import { SCENARIOS } from './sim/scenarios';
import fs from 'node:fs';
import path from 'node:path';

export const api = express.Router();
const pid = (req: AuthedRequest) => String(req.params.id);
export const bootState = { phase: 'starting', message: 'Starting server...' };

const wrap = (fn: (req: AuthedRequest, res: Response) => unknown) => async (req: AuthedRequest, res: Response) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (e: any) {
    res.status(e?.status ?? 400).json({ error: e?.message ?? String(e) });
  }
};

// ---- Auth --------------------------------------------------------------------------
api.get('/health', (_req, res) => res.json({ ok: true, boot: bootState }));
// First-time setup, sign in / out, password reset and the own account (see accounts/routes.ts).
api.use('/auth', authApi);

// Everything below needs a signed-in user.
api.use(requireAuth);
api.use('/admin', adminApi);

// ---- Bootstrap snapshot ----------------------------------------------------------------
api.get(
  '/bootstrap',
  wrap(() => ({
    boot: bootState,
    settings: getSettings(),
    fleet: bootState.phase === 'ready' ? fleet.status() : [],
    simTime: fleet.simTimeOfDay(),
    faults: fleet.getFaults(),
    selftrain: bootState.phase === 'ready' ? getLoopState() : null,
    rl: rlStatus(),
    scenarios: SCENARIOS,
    models: listModels(),
    production: getProduction()?.version ?? null,
    maps: { latest: latestMap().version, versions: allMaps().map((m) => ({ version: m.version, created_at: m.created_at, notes: m.notes, roadworks: m.roadworks.length })) },
    cloud: cloudMessages(),
    alertRuleLabels: RULE_LABELS,
    publicKey: publicKeyFingerprint(),
    classes: Object.fromEntries(Object.entries(CLASS_PROPS).map(([k, v]) => [k, { label: v.label, group: v.group, color: v.color }])),
  })),
);

// ---- Fleet & events -----------------------------------------------------------------------
api.get('/fleet', (_req, res) => res.json(fleet.status()));

api.get(
  '/events',
  wrap((req) => {
    const q = req.query as Record<string, string>;
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.vehicle) {
      where.push('(vehicle_id = ? OR source_vehicle = ?)');
      args.push(q.vehicle, q.vehicle);
    }
    if (q.source) {
      where.push('source = ?');
      args.push(q.source);
    }
    if (q.decision) {
      where.push('decision = ?');
      args.push(q.decision);
    }
    if (q.quality) {
      if (q.quality === 'failed') where.push("quality_status NOT IN ('pass', 'corrected')");
      else {
        where.push('quality_status = ?');
        args.push(q.quality);
      }
    }
    if (q.since) {
      where.push('received_at >= ?');
      args.push(Number(q.since));
    }
    const limit = Math.min(5000, Number(q.limit ?? 200));
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
    const rows = db.prepare(sql).all(...args, limit) as any[];
    return rows.map((r) => ({ ...r, path_b_triggered: !!r.path_b_triggered, object_occluded: !!r.object_occluded, operator_takeover: !!r.operator_takeover, horn: !!r.horn, raw_json: undefined }));
  }),
);

// ---- CSV import & data quality --------------------------------------------------------------
api.post(
  '/import-csv',
  requirePerm('csv.import'),
  express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }),
  wrap((req) => {
    let text: string;
    let filename = 'upload.csv';
    if (typeof req.body === 'string' && req.body.trim()) text = req.body;
    else if (req.body?.csv) {
      text = String(req.body.csv);
      filename = String(req.body.filename ?? filename);
    } else {
      const seed = path.resolve('seed/grp.c_autonomous_vehicle.csv');
      text = fs.readFileSync(seed, 'utf8');
      filename = 'grp.c_autonomous_vehicle.csv';
    }
    return importCsv(text, filename, actorOf(req));
  }),
);

api.get('/quality/report', (_req, res) => res.json(latestReport()));

function failureQuery(q: Record<string, string>) {
  const where: string[] = [];
  const args: unknown[] = [];
  for (const k of ['source', 'dimension', 'vehicle_id', 'record_action', 'rule'] as const) {
    if (q[k]) {
      where.push(`${k} = ?`);
      args.push(q[k]);
    }
  }
  if (q.q) {
    where.push('(event_id LIKE ? OR reason LIKE ?)');
    args.push(`%${q.q}%`, `%${q.q}%`);
  }
  return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

api.get(
  '/quality',
  wrap((req) => {
    const q = req.query as Record<string, string>;
    const { where, args } = failureQuery(q);
    const limit = Math.min(2000, Number(q.limit ?? 300));
    const failures = db.prepare(`SELECT * FROM quality_results ${where} ORDER BY id DESC LIMIT ?`).all(...args, limit);
    const totalsBySource = db.prepare('SELECT source, dimension, COUNT(*) AS n FROM quality_results GROUP BY source, dimension').all();
    const live = metrics.passRate();
    return {
      passRate: live.rate,
      passRateN: live.n,
      byDimensionLive: metrics.dimensionTotals(),
      totalsBySource,
      series: metrics.series().map((b) => ({ t: b.t, passRate: b.passRate, events: b.events, failed: b.failed, dims: b.dims })),
      failures,
      dimensions: QUALITY_DIMENSIONS,
    };
  }),
);

api.get('/quality/failures.csv', (req: AuthedRequest, res) => {
  const { where, args } = failureQuery(req.query as Record<string, string>);
  const rows = db.prepare(`SELECT event_id, vehicle_id, source, rule, dimension, action, record_action, reason, created_at FROM quality_results ${where} ORDER BY id DESC LIMIT 50000`).all(...args) as any[];
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['event_id,vehicle,source,rule,dimension,rule_action,record_action,reason,time', ...rows.map((r) => [r.event_id, r.vehicle_id, r.source, r.rule, r.dimension, r.action, r.record_action, r.reason, new Date(r.created_at).toISOString()].map(esc).join(','))];
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="failed_records.csv"');
  res.send(lines.join('\n'));
});

api.get(
  '/quarantine',
  wrap((req) => {
    const q = req.query as Record<string, string>;
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.status && q.status !== 'all') {
      where.push('status = ?');
      args.push(q.status);
    }
    if (q.source) {
      where.push('source = ?');
      args.push(q.source);
    }
    const limit = Math.min(1000, Number(q.limit ?? 200));
    const rows = db.prepare(`SELECT * FROM quarantine ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY (source = 'csv') DESC, id DESC LIMIT ?`).all(...args, limit);
    const counts = db.prepare('SELECT source, status, COUNT(*) AS n FROM quarantine GROUP BY source, status').all();
    return { items: rows.map(rowToQuarantine), counts };
  }),
);

api.post(
  '/quarantine/:id',
  requirePerm('quarantine.decide'),
  wrap((req) => {
    const id = Number(pid(req));
    const { action, note, correction } = req.body ?? {};
    const item = db.prepare('SELECT * FROM quarantine WHERE id = ?').get(id) as any;
    if (!item) throw new Error('Quarantine item not found');
    if (item.status !== 'open' && action !== 'investigated') throw new Error(`Item already ${item.status}`);
    // The reviewer is always the signed-in account (a typed name could impersonate someone).
    const who = actorOf(req).name;
    const now = Date.now();
    const q = rowToQuarantine(item);
    if (action === 'approve') {
      if (!item.event_ref) throw new Error('There is no record to approve (missing event). Mark it investigated instead.');
      const fixed: Record<string, unknown> = { ...q.raw, ...(q.suggested ?? {}), ...(correction ?? {}) };
      const gate = new QualityGate(new Set(FLEET_IDS));
      const out = gate.check(fixed, { mode: q.source, receivedAt: now, latencyBudgetMs: 1e9, clockSkewBudgetMs: 1e9, skipUniqueness: true });
      const remaining = out.failures.filter((f) => f.action !== 'correct' && f.dimension !== 'accuracy');
      if (remaining.length) throw new Error(`Still failing after correction: ${remaining.map((f) => f.reason).join('; ')}. Provide a corrected value or reject.`);
      const c = out.clean;
      db.prepare("UPDATE events SET quality_status = 'corrected', gps_latitude = ?, gps_longitude = ?, speed_kmh = ?, radar_distance_m = ?, lane_detection = ?, camera_status = ?, brake_event = ?, event_time = ?, raw_json = ? WHERE id = ?").run(
        c.gps_latitude,
        c.gps_longitude,
        c.speed_kmh,
        c.radar_distance_m,
        c.lane_detection,
        c.camera_status,
        Number(fixed.brake_event),
        String(fixed.event_time),
        JSON.stringify(fixed),
        item.event_ref,
      );
      db.prepare("UPDATE quarantine SET status = 'approved', reviewer = ?, reviewed_at = ?, note = ? WHERE id = ?").run(who, now, note ?? JSON.stringify(correction ?? q.suggested ?? {}), id);
    } else if (action === 'reject') {
      if (item.event_ref) db.prepare("UPDATE events SET quality_status = 'reject' WHERE id = ?").run(item.event_ref);
      db.prepare("UPDATE quarantine SET status = 'rejected', reviewer = ?, reviewed_at = ?, note = ? WHERE id = ?").run(who, now, note ?? null, id);
    } else if (action === 'investigated') {
      db.prepare("UPDATE quarantine SET status = CASE WHEN status = 'open' THEN 'investigated' ELSE status END, reviewer = ?, reviewed_at = ?, note = ? WHERE id = ?").run(who, now, note ?? 'Investigated', id);
    } else throw new Error('action must be approve, reject or investigated');
    audit(actorOf(req), `quarantine.${action}`, `event:${item.event_id}`, { reviewer: who, note, correction, source: item.source });
    const updated = rowToQuarantine(db.prepare('SELECT * FROM quarantine WHERE id = ?').get(id));
    broadcast('quarantine', { type: 'update', item: updated });
    return updated;
  }),
);

api.post(
  '/quarantine-bulk',
  requirePerm('quarantine.decide'),
  wrap((req) => {
    const { source, action } = req.body ?? {};
    if (action !== 'reject' && action !== 'investigated') throw new Error('Bulk action must be reject or investigated');
    const who = actorOf(req).name;
    const status = action === 'reject' ? 'rejected' : 'investigated';
    const info = db.prepare("UPDATE quarantine SET status = ?, reviewer = ?, reviewed_at = ?, note = 'bulk action' WHERE status = 'open' AND source = ?").run(status, who, Date.now(), source ?? 'live');
    audit(actorOf(req), `quarantine.bulk_${action}`, `source:${source ?? 'live'}`, { count: info.changes });
    broadcast('quarantine', { type: 'bulk' });
    return { changed: info.changes };
  }),
);

// ---- Alerts -------------------------------------------------------------------------------
api.get('/alerts', (req, res) => res.json(listAlerts({ status: String(req.query.status ?? 'all'), limit: Number(req.query.limit ?? 300) })));
api.post('/alerts/:id/ack', requirePerm('alerts.ack'), wrap((req) => ackAlert(Number(pid(req)), actorOf(req), req.body?.note ?? '')));
api.post('/alerts/:id/resolve', requirePerm('alerts.ack'), wrap((req) => resolveAlert(Number(pid(req)), actorOf(req), req.body?.note ?? '')));
api.post(
  '/alerts/ack-all',
  requirePerm('alerts.ack'),
  wrap((req) => {
    const ids = (db.prepare("SELECT id FROM alerts WHERE status = 'open'").all() as { id: number }[]).map((r) => r.id);
    for (const id of ids) ackAlert(id, actorOf(req), 'bulk acknowledge');
    return { acknowledged: ids.length };
  }),
);
api.get('/alerts/:id/trail', (req, res) => res.json(alertTrail(Number(pid(req)))));
api.get('/alert-rules', (_req, res) => res.json({ rules: getSettings().alertRules, labels: RULE_LABELS, thresholds: { qualityPassRateMin: getSettings().qualityPassRateMin, cameraDegradedMaxPct: getSettings().cameraDegradedMaxPct, driftThreshold: getSettings().driftThreshold, offlineAfterS: getSettings().offlineAfterS } }));
api.put(
  '/alert-rules',
  requirePerm('alerts.rules'),
  wrap((req) => {
    const { rules, thresholds } = req.body ?? {};
    const s = updateSettings({ ...(thresholds ?? {}), alertRules: rules ?? {} });
    audit(actorOf(req), 'alert_rules.update', 'alert-rules', { rules, thresholds });
    return s;
  }),
);

// ---- Training, registry, evaluation ------------------------------------------------------------
api.get('/train/runs', (_req, res) => res.json(listRuns()));
api.get('/train/dataset', (_req, res) => res.json(datasetSummary()));
api.post(
  '/train',
  requirePerm('train'),
  wrap(async (req) => {
    const p = req.body ?? {};
    return manualTraining(actorOf(req), p);
  }),
);
api.get('/models', (_req, res) => res.json(listModels()));
api.get(
  '/models/:id',
  wrap((req) => {
    const id = /^\d+$/.test(pid(req)) ? Number(pid(req)) : pid(req);
    const m = getModel(id);
    if (!m) throw Object.assign(new Error('Model not found'), { status: 404 });
    return m;
  }),
);
api.get('/models/:id/weights', (req, res) => {
  const id = /^\d+$/.test(pid(req)) ? getModel(Number(pid(req)))?.version : pid(req);
  const w = id ? weightsJson(id) : null;
  if (!w) return res.status(404).json({ error: 'Model not found' });
  res.setHeader('Content-Type', 'application/json');
  res.send(w);
});
api.post(
  '/models/:id/approve',
  requirePerm('models.approve'),
  wrap((req) => {
    const id = /^\d+$/.test(pid(req)) ? getModel(Number(pid(req)))?.version : pid(req);
    if (!id) throw new Error('Model not found');
    const deployNow = req.body?.deploy !== false;
    // Approving is not deploying: starting the OTA rollout also needs the deploy permission.
    if (deployNow && !hasPerm(req.user, 'deploy')) throw Object.assign(new Error('Starting the OTA rollout needs the "Deploy OTA updates" permission. Approve without starting the rollout, or ask someone who can deploy.'), { status: 403 });
    // The named Safety Reviewer is the signed-in account.
    return approveModel(id, actorOf(req).name, actorOf(req), deployNow);
  }),
);
api.post(
  '/models/:id/evaluate',
  requirePerm('train'),
  wrap((req) => {
    const version = /^\d+$/.test(pid(req)) ? getModel(Number(pid(req)))?.version : pid(req);
    const m = version ? activeModel(version) : null;
    if (!m) throw new Error('Model not found');
    const ev = evaluateModel(m, getSettings());
    updateModel(m.version, { eval: ev });
    audit(actorOf(req), 'model.re_evaluate', `model:${m.version}`, {});
    return ev;
  }),
);

// ---- OTA -------------------------------------------------------------------------------------
api.get('/deployments', (_req, res) => res.json(listDeployments()));
api.get('/packages', (_req, res) => res.json(listPackages()));
api.get('/maps', (_req, res) => res.json({ latest: latestMap().version, versions: allMaps() }));
api.post(
  '/deployments',
  requirePerm('deploy'),
  wrap((req) => {
    const { type, version } = req.body ?? {};
    if (type === 'map') {
      const v = version ?? latestMap().version;
      return startMapDeployment(v, `Manual deployment of HD map ${v}`, actorOf(req));
    }
    if (!version) throw new Error('version is required');
    const d = deployModel(String(version), actorOf(req));
    noteDeploymentStarted(String(version));
    return d;
  }),
);
api.post('/rollback', requirePerm('deploy'), wrap((req) => rollback(actorOf(req), req.body?.reason ?? `Manual rollback by ${req.user!.name}`)));
api.post('/deployments/simulate-tamper', requirePerm('deploy'), wrap((req) => simulateTampered(actorOf(req))));
api.post('/deployments/simulate-downgrade', requirePerm('deploy'), wrap((req) => simulateDowngrade(actorOf(req))));
api.post('/deployments/simulate-delayed-map', requirePerm('deploy'), wrap((req) => ({ message: simulateDelayedMapUpdate(String(req.body?.vehicle ?? 'V003'), actorOf(req)) })));
api.post('/maps/publish', requirePerm('deploy'), wrap((req) => ({ version: publishAndDeployMap(String(req.body?.notes ?? 'Manual map publish'), actorOf(req)) })));

// ---- Faults & scenarios -------------------------------------------------------------------------
api.get('/faults', (_req, res) => res.json(fleet.getFaults()));
api.post(
  '/faults',
  requirePerm('faults'),
  wrap((req) => {
    const { scope, patch } = req.body ?? {};
    fleet.setFaults(String(scope ?? 'fleet'), patch ?? {}, actorOf(req));
    return fleet.getFaults();
  }),
);
api.post(
  '/faults/clear',
  requirePerm('faults'),
  wrap((req) => {
    fleet.clearFaults(actorOf(req));
    return fleet.getFaults();
  }),
);
api.get('/scenarios', (_req, res) => res.json(SCENARIOS));
api.post(
  '/scenarios/start',
  requirePerm('scenarios'),
  wrap((req) => {
    const { id, vehicle, seed } = req.body ?? {};
    const message = fleet.startScenario(String(id), String(vehicle ?? 'V001'), { seed: seed === '' || seed == null ? null : Number(seed) }, actorOf(req), (edgeId) => {
      // "Cones after a map update": roadworks appear and the map update is published right away.
      import('./ota/cloud').then((c) => c.addRoadworks(edgeId, 500, actorOf(req)));
    });
    return { message };
  }),
);
api.post('/scenarios/random', requirePerm('scenarios'), wrap((req) => ({ message: fleet.randomEncounter(String(req.body?.vehicle ?? 'V001'), actorOf(req)) })));
api.post(
  '/scenarios/reseed',
  requirePerm('scenarios'),
  wrap((req) => {
    const seed = Number(req.body?.seed);
    if (!Number.isFinite(seed)) throw new Error('seed must be a number');
    fleet.reseed(seed, actorOf(req));
    return { message: `All vehicle worlds recreated from seed ${seed}` };
  }),
);

// ---- Settings, audit, metrics -------------------------------------------------------------------
api.get('/settings', (_req, res) => res.json(getSettings()));
api.put(
  '/settings',
  requirePerm('settings.edit'),
  wrap((req) => {
    const s = updateSettings(req.body ?? {});
    audit(actorOf(req), 'settings.update', 'settings', { changed: Object.keys(req.body ?? {}) });
    return s;
  }),
);
api.patch(
  '/environment',
  requirePerm('scenarios'),
  wrap((req) => {
    const s = updateSettings({ environment: req.body ?? {}, scenario: req.body?.scenario ?? {} });
    audit(actorOf(req), 'environment.update', 'environment', req.body ?? {});
    return s;
  }),
);
api.get(
  '/audit',
  wrap((req) => {
    const q = req.query as Record<string, string>;
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.actor) {
      where.push('actor LIKE ?');
      args.push(`%${q.actor}%`);
    }
    if (q.action) {
      where.push('action LIKE ?');
      args.push(`%${q.action}%`);
    }
    const rows = db.prepare(`SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(2000, Number(q.limit ?? 300))) as any[];
    return rows.map((r) => ({ ...r, details: parseJson(r.details, {}) }));
  }),
);
api.get('/metrics', (_req, res) => res.json(metricsSnapshot()));

export function metricsSnapshot() {
  const s = getSettings();
  const prod = getProduction();
  return {
    series: metrics.series(),
    confidence: metrics.confidenceHistogram(),
    totals: metrics.getTotals(),
    passRate: metrics.passRate(),
    cameraDegraded: metrics.cameraDegradedPct(),
    avgConfidence: metrics.avgConfidence(),
    liveRecall: metrics.liveRecall(),
    eps: metrics.eventsPerSecond(),
    drift: metrics.computeDrift(prod ? featureStatsOf(prod.version) : null, s.driftThreshold, prod?.version ?? '-'),
    perClassByVersion: listModels()
      .filter((m) => m.eval)
      .reverse()
      .map((m) => ({ version: m.version, status: m.status, recall: Object.fromEntries(Object.entries(m.eval!.testSet.perClassRecall).map(([k, v]) => [k, Math.round(v.recall * 1000) / 10])), suite: { pathB: m.eval!.suite.pathBInterventions, collisions: m.eval!.suite.collisions, nearMisses: m.eval!.suite.nearMisses } })),
  };
}

// ---- Self-training loop & RL ---------------------------------------------------------------------
api.get('/selftrain', (_req, res) => res.json(getLoopState()));
api.post('/selftrain/trigger', requirePerm('train'), wrap((req) => forceTrigger(actorOf(req))));
api.post(
  '/selftrain/toggle',
  requirePerm('settings.edit'),
  wrap((req) => {
    const enabled = !!req.body?.enabled;
    updateSettings({ selfTraining: { enabled } });
    audit(actorOf(req), 'selftrain.toggle', 'loop', { enabled });
    return getLoopState();
  }),
);
api.get('/rl', (_req, res) => res.json({ status: rlStatus(), history: rlHistory() }));
api.post('/rl/start', requirePerm('train'), wrap((req) => (startRl(actorOf(req)), rlStatus())));
api.post('/rl/stop', requirePerm('train'), wrap((req) => (stopRl(actorOf(req)), rlStatus())));
api.post('/rl/reset', requirePerm('train'), wrap((req) => (resetRl(actorOf(req)), rlStatus())));

// ---- Parking (the AI driver network parks too: no separate parking model) -----------------------
const replayCache = new Map<string, unknown>();
api.get(
  '/parking',
  wrap(() => {
    const prod = getProduction();
    const m = prod ? activeModel(prod.version) : null;
    let replay: unknown = null;
    if (m?.control) {
      replay = replayCache.get(m.version) ?? parkingReplay(m.control, getSettings(), m.version);
      replayCache.set(m.version, replay);
    }
    return {
      fleet: fleet.parkingStatus(),
      lots: townLots(getTown()),
      production: prod ? { version: prod.version, parking: prod.eval?.parking ?? null, driving: prod.eval?.driving ?? null, prediction: prod.eval?.prediction ?? null } : null,
      models: listModels()
        .filter((x) => x.eval?.parking)
        .map((x) => ({ version: x.version, status: x.status, created_at: x.created_at, parking: x.eval!.parking, driving: x.eval!.driving ?? null, focus: (x.lineage as any)?.driver?.focus ?? null }))
        .reverse(),
      base: baseControlInfo(),
      replay,
    };
  }),
);
api.post('/parking/practice', requirePerm('train'), wrap((req) => manualTraining(actorOf(req), { driverFocus: 'parking' })));
api.post('/parking/request', requirePerm('dispatch'), wrap((req) => ({ message: fleet.requestParking(String(req.body?.vehicle ?? ''), actorOf(req), req.body?.lot === undefined || req.body?.lot === null ? undefined : Number(req.body.lot)) })));
api.post('/parking/leave', requirePerm('dispatch'), wrap((req) => ({ message: fleet.cancelParking(String(req.body?.vehicle ?? ''), actorOf(req)) })));

// ---- Bundle export / import ----------------------------------------------------------------------
api.get('/export-bundle', requirePerm('bundle'), (req: AuthedRequest, res) => {
  const bundle = exportBundle();
  audit(actorOf(req), 'bundle.export', 'bundle', { models: bundle.models.length });
  res.setHeader('Content-Disposition', `attachment; filename="av-platform-bundle-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(bundle);
});
api.post(
  '/import-bundle',
  requirePerm('bundle'),
  express.json({ limit: '50mb' }),
  wrap((req) => {
    const out = importBundle(req.body);
    audit(actorOf(req), 'bundle.import', 'bundle', out);
    return out;
  }),
);

api.get('/cloud', (_req, res) => res.json(cloudMessages()));
api.get('/town', (_req, res) => res.json({ seed: getTown().seed }));
api.get('/status', (_req, res) => res.json({ training: trainingBusy(), boot: bootState }));
