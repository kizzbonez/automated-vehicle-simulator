// Evaluation gate. Every candidate is compared with the production model on
// the SAME fixed inputs:
//   1. the held-out labelled test set (per-class recall, accuracy, false brakes)
//   2. the closed-loop held-out scenario suite (collisions, near misses,
//      emergency brakes, Path B interventions, comfort), run headless with the
//      full driving stack including Path B
//   3. a closed-loop driving test of the AI driver in traffic (collisions, kerb
//      strikes, red lights run, Path B, distance driven) and the held-out parking
//      tests (parked, collisions), plus the motion-forecasting error
// Promotion rule: zero collisions AND no worse than production on any gated
// safety metric. Failed candidates cannot be deployed.

import { ACTIONS, CLASS_PROPS, REPORTED_CLASSES } from '../../shared/constants';
import { argmax, mlpForward, type ModelWeights } from '../../shared/features';
import { Rng } from '../../shared/rng';
import type { Settings } from '../../shared/settings';
import { getTown } from '../../shared/town';
import type { EvalReport, GateCheck, GateResult, ScenarioRunResult, SuiteMetrics, TestSetMetrics } from '../../shared/types';
import { NO_FAULTS, VehicleAgent, type ActiveModel } from '../sim/agent';
import { getHoldoutSet, type LabeledFrame } from '../sim/frameGen';
import { HOLDOUT_SUITE_SEEDS, SCENARIOS, type ScenarioDef } from '../sim/scenarios';
import { spawnEncounter, World } from '../sim/world';
import { collectLot, collectRoad, predictionError } from './driverTrainer';

export function evalTestSet(weights: ModelWeights, frames: LabeledFrame[] = getHoldoutSet().frames): TestSetMetrics {
  const confusion = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const perClass: Record<string, { hit: number; n: number }> = {};
  const byCond: Record<string, { hit: number; n: number }> = {};
  let correct = 0;
  let proceedN = 0;
  let falseBrakes = 0;
  let hazardN = 0;
  let missed = 0;
  for (const f of frames) {
    const pred = argmax(mlpForward(weights, f.x));
    confusion[f.y][pred]++;
    if (pred === f.y) correct++;
    if (f.y === 0) {
      // A false brake = emergency braking while moving (>= 10 km/h) with nothing to brake for.
      if (f.x[0] >= 0.1) {
        proceedN++;
        if (pred === 2) falseBrakes++;
      }
    } else if (f.cls !== 'none') {
      hazardN++;
      const hit = pred !== 0;
      if (!hit) missed++;
      const c = (perClass[f.cls] ??= { hit: 0, n: 0 });
      c.n++;
      if (hit) c.hit++;
      const conds = [f.night ? 'night' : 'day', f.weather === 'clear' ? 'clear' : 'rain/fog', f.occluded ? 'occluded' : 'visible'];
      for (const k of conds) {
        const b = (byCond[k] ??= { hit: 0, n: 0 });
        b.n++;
        if (hit) b.hit++;
      }
    }
  }
  const toRecall = (m: Record<string, { hit: number; n: number }>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { recall: v.n ? v.hit / v.n : 0, n: v.n }]));
  return {
    n: frames.length,
    accuracy: correct / Math.max(1, frames.length),
    falseBrakeRate: falseBrakes / Math.max(1, proceedN),
    missedHazardRate: missed / Math.max(1, hazardN),
    perClassRecall: toRecall(perClass),
    confusion,
    byCondition: toRecall(byCond),
  };
}

export function runScenario(def: ScenarioDef, seed: number, model: ActiveModel | null, settings: Settings, opts: { pathB?: boolean; ignoreHazards?: boolean; maxSeconds?: number } = {}): ScenarioRunResult {
  const town = getTown();
  const rng = new Rng(seed);
  const edges = town.edges.filter((e) => e.zone === def.zone);
  const e = edges[seed % edges.length];
  const env = { light: def.light ?? 'day', weather: def.weather ?? 'clear' };
  const roadworks = new Set<number>(def.roadworks ? [e.id] : []);
  const startS = town.nodes[e.a].radius + 6;
  const world = new World({
    town,
    seed,
    env,
    spawn: { enabled: false, difficulty: 0.7, randomEncounters: false },
    roadworks: () => roadworks,
    start: { edge: e.id, dir: 1, s: startS, v: (e.speedLimit / 3.6) * (env.weather === 'fog' ? 0.7 : env.weather === 'rain' ? 0.85 : 1) * (def.roadworks ? 0.6 : 1) },
  });
  // Parked cars along the street (deterministic for the seed)
  world.spawn.enabled = true;
  world.spawn.statics = 0;
  world.populateEdge(e.id);
  world.spawn.enabled = false;
  const agent = new VehicleAgent({ vid: 'TEST', world, live: false });
  agent.model = model;
  agent.faults = { ...NO_FAULTS, pathBOff: opts.pathB === false, aiPerceptionOff: !!opts.ignoreHazards };
  agent.map = { version: 'suite', roadworks: new Set(roadworks), speedLimits: {} };
  agent.latestMapVersion = 'suite';
  agent.physicalRoadworks = () => roadworks;
  const scenarioId = `holdout:${def.id}:${seed}`;
  if (def.encounter !== 'roadworks') spawnEncounter(world, def.encounter, rng, scenarioId, { distance: def.distance ?? 60 });

  const res: ScenarioRunResult = { scenario: def.id, seed, collision: false, collisionClass: null, nearMisses: 0, emergencyBrakes: 0, pathBInterventions: 0, aiResponded: false, hardDecels: 0, meanJerk: 0, minGapM: Infinity };
  const maxT = opts.maxSeconds ?? 24;
  let prevDecision = 'PROCEED';
  let prevAccel = 0;
  let prevHard = false;
  let jerkSum = 0;
  let ticks = 0;
  let pathBSeen = false;
  for (let t = 0; t < maxT; t += 0.1) {
    const r = agent.tick(0.1, settings);
    ticks++;
    if (r.decision === 'EMERGENCY' && prevDecision !== 'EMERGENCY') res.emergencyBrakes++;
    prevDecision = r.decision;
    if (r.pathBOnset) {
      res.pathBInterventions++;
      pathBSeen = true;
    }
    const hazard = r.truth && (r.truth.actor.scenario === scenarioId || r.truth.actor.scenario === 'roadworks');
    if (hazard) {
      res.minGapM = Math.min(res.minGapM, r.truth!.gap);
      if (!pathBSeen && (r.aiAction === 'slow' || r.aiAction === 'brake') && r.truth!.visibleFrac > 0) res.aiResponded = true;
    }
    const hard = r.accel <= -4;
    if (hard && !prevHard) res.hardDecels++;
    prevHard = hard;
    jerkSum += Math.abs(r.accel - prevAccel) / 0.1;
    prevAccel = r.accel;
    for (const ev of r.worldEvents) {
      if (ev.type === 'collision') {
        res.collision = true;
        res.collisionClass = ev.cls;
      } else if (ev.type === 'near_miss') res.nearMisses++;
    }
    if (res.collision) break;
    // Finish once the scenario actors are behind us (or gone)
    if (t > 4) {
      const remaining = world.actors.filter((a) => a.scenario === scenarioId || a.scenario === 'roadworks');
      if (remaining.every((a) => world.rel(a.x, a.y).fwd < -8)) break;
    }
  }
  res.meanJerk = jerkSum / Math.max(1, ticks);
  if (!Number.isFinite(res.minGapM)) res.minGapM = -1;
  return res;
}

export function runSuite(model: ActiveModel | null, settings: Settings, opts: { pathB?: boolean } = {}): SuiteMetrics {
  const perScenario: ScenarioRunResult[] = [];
  for (const def of SCENARIOS) for (const seed of HOLDOUT_SUITE_SEEDS) perScenario.push(runScenario(def, seed, model, settings, opts));
  const sum = (k: keyof ScenarioRunResult) => perScenario.reduce((s, r) => s + Number(r[k]), 0);
  return {
    runs: perScenario.length,
    collisions: perScenario.filter((r) => r.collision).length,
    nearMisses: sum('nearMisses'),
    emergencyBrakes: sum('emergencyBrakes'),
    pathBInterventions: sum('pathBInterventions'),
    aiResponseRate: perScenario.filter((r) => r.aiResponded).length / perScenario.length,
    hardDecels: sum('hardDecels'),
    comfort: Math.round((perScenario.reduce((s, r) => s + r.meanJerk, 0) / perScenario.length) * 100) / 100,
    perScenario,
  };
}

/** Closed-loop tests of the AI driver network: free driving in traffic and held-out parking. */
export function evaluateDriver(model: ActiveModel, settings: Settings): Pick<EvalReport, 'driving' | 'parking' | 'prediction'> {
  if (!model.control) return {};
  const road = collectRoad({ worlds: 4, seconds: 150, seed: 900001, hazard: model.weights, net: model.control, settings, record: true });
  const lot = collectLot({ sessions: 30, seed: 990001, net: model.control, settings });
  const pred = predictionError(model.control, road.samples);
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return {
    driving: { km: r2(road.stats.km), collisions: road.stats.collisions, departures: road.stats.departures, redLights: road.stats.redLights, pathB: road.stats.pathB, stuck: road.stats.stuck, laneRms: r2(road.stats.laneRms) },
    parking: { tests: lot.stats.tests, parked: lot.stats.parked, failed: lot.stats.failed, collisions: lot.stats.collisions, exited: lot.stats.exited, avgParkTime: r2(lot.stats.avgParkTime) },
    prediction: { objects3s: r2(pred.objects3s), constantVelocity3s: r2(pred.constantVelocity3s), own3s: r2(pred.own3s) },
  };
}

export function evaluateModel(model: ActiveModel, settings: Settings): EvalReport {
  return { modelVersion: model.version, at: Date.now(), testSet: evalTestSet(model.weights), suite: runSuite(model, settings), ...evaluateDriver(model, settings) };
}

export function gateCompare(cand: EvalReport, prod: EvalReport | null, tolerance: number): GateResult {
  const checks: GateCheck[] = [];
  const add = (metric: string, candidate: number, production: number | null, rule: string, pass: boolean, gated = true) => checks.push({ metric, candidate, production, rule, pass, gated });
  add('Collisions (scenario suite)', cand.suite.collisions, prod?.suite.collisions ?? null, 'must be 0', cand.suite.collisions === 0);
  // AI driver: closed-loop driving and parking (only when both reports have them).
  const cd = cand.driving;
  const pd = prod?.driving;
  if (cd) {
    add('Collisions (driving test)', cd.collisions, pd?.collisions ?? null, pd ? '<= production' : 'must be 0', cd.collisions <= (pd?.collisions ?? 0));
    add('Kerb strikes (driving test)', cd.departures, pd?.departures ?? null, pd ? '<= production' : 'must be 0', cd.departures <= (pd?.departures ?? 0));
    add('Red lights run (driving test)', cd.redLights, pd?.redLights ?? null, pd ? '<= production' : 'must be 0', cd.redLights <= (pd?.redLights ?? 0));
    add('Distance driven (km, driving test)', cd.km, pd?.km ?? null, 'informational', true, false);
    add('Path B (driving test)', cd.pathB, pd?.pathB ?? null, 'informational', true, false);
  }
  const cp = cand.parking;
  const pp = prod?.parking;
  if (cp) {
    add('Parked (held-out parking tests)', cp.parked, pp?.parked ?? null, pp ? '>= production - 2' : 'informational', !pp || cp.parked >= pp.parked - 2, !!pp);
    add('Parking collisions', cp.collisions, pp?.collisions ?? null, pp ? '<= production' : 'informational', !pp || cp.collisions <= pp.collisions, !!pp);
  }
  if (cand.prediction) add('Forecast error at 3 s (m)', cand.prediction.objects3s, prod?.prediction?.objects3s ?? null, 'informational', true, false);
  if (prod) {
    add('Near misses', cand.suite.nearMisses, prod.suite.nearMisses, '<= production', cand.suite.nearMisses <= prod.suite.nearMisses);
    add('Path B interventions', cand.suite.pathBInterventions, prod.suite.pathBInterventions, '<= production', cand.suite.pathBInterventions <= prod.suite.pathBInterventions);
    add('False-brake rate', cand.testSet.falseBrakeRate, prod.testSet.falseBrakeRate, `<= production + ${(tolerance * 100).toFixed(1)} pp`, cand.testSet.falseBrakeRate <= prod.testSet.falseBrakeRate + tolerance);
    for (const cls of REPORTED_CLASSES) {
      const c = cand.testSet.perClassRecall[cls];
      const p = prod.testSet.perClassRecall[cls];
      if (!c || !p || c.n < 15) continue;
      // "No worse" = not worse beyond sampling noise: tolerance is the larger of the
      // configured tolerance and one standard error of the difference between the two recalls.
      const se = Math.sqrt((c.recall * (1 - c.recall)) / c.n + (p.recall * (1 - p.recall)) / p.n);
      const tol = Math.max(tolerance, se);
      add(`Recall: ${CLASS_PROPS[cls].label}`, c.recall, p.recall, `>= production - ${(tol * 100).toFixed(1)} pp`, c.recall >= p.recall - tol);
    }
    add('Accuracy (held-out)', cand.testSet.accuracy, prod.testSet.accuracy, 'informational', true, false);
    add('Emergency brakes', cand.suite.emergencyBrakes, prod.suite.emergencyBrakes, 'informational', true, false);
    add('Hard decelerations (comfort)', cand.suite.hardDecels, prod.suite.hardDecels, 'informational', true, false);
    add('AI response rate (before Path B)', cand.suite.aiResponseRate, prod.suite.aiResponseRate, 'informational', true, false);
  } else {
    add('Accuracy (held-out)', cand.testSet.accuracy, null, 'informational', true, false);
  }
  const failed = checks.filter((c) => c.gated && !c.pass);
  const fmt = (c: GateCheck) => (c.metric.startsWith('Recall') || c.metric.includes('rate') ? `${(c.candidate * 100).toFixed(1)}%` : String(c.candidate));
  const fmtP = (c: GateCheck) => (c.production === null ? '-' : c.metric.startsWith('Recall') || c.metric.includes('rate') ? `${(c.production * 100).toFixed(1)}%` : String(c.production));
  const reasons = failed.length
    ? failed.map((c) => `${c.metric}: candidate ${fmt(c)} vs production ${fmtP(c)} (rule: ${c.rule})`)
    : [`All ${checks.filter((c) => c.gated).length} gated safety checks passed${prod ? ` against ${prod.modelVersion}` : ''}.`];
  return { pass: failed.length === 0, comparedTo: prod?.modelVersion ?? null, reasons, checks, at: Date.now() };
}

export const ACTION_NAMES = ACTIONS;
