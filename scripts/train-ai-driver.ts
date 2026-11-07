// Offline training of the base AI driver network (one network for driving and
// parking): imitation learning from the driving instructor, then DAgger rounds in
// which the network drives itself and the instructor labels its mistakes.
//
//   npm run train-driver                          (writes seed/ai-driver.json)
//   npm run train-driver -- out.json --from net.json   (continue from an existing network)
//
// The platform loads seed/ai-driver.json on first start; the self-training loop
// keeps fine-tuning the network on live driving data afterwards.

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { collectLot, collectRoad, imitationError, predictionError, trainDriver, type DriveSample } from '../server/ai/driverTrainer';
import { activeModel, getProduction } from '../server/registry';

const args = process.argv.slice(2);
const out = args[0] && !args[0].startsWith('--') ? args[0] : path.resolve('seed/ai-driver.json');
const quick = args.includes('--quick');
const fromFile = args.includes('--from') ? args[args.indexOf('--from') + 1] : null;
/** Train on at most this many samples per round (random subset of all data). */
const MAX_TRAIN = 220_000;
const S = DEFAULT_SETTINGS;
const prod = getProduction();
if (!prod) throw new Error('No production perception model in the database - start the platform once first.');
const hazard = activeModel(prod.version)!.weights;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
log(`Perception network: ${prod.version}. Output: ${out}`);

const sc = quick ? 0.3 : 1;
const data: DriveSample[] = [];
const rounds: any[] = [];
let net: any = null;

function evaluate(round: number, driver: string, samples: number) {
  const road = collectRoad({ worlds: 6, seconds: 200, seed: 900001, hazard, net, settings: S, record: true });
  const lot = collectLot({ sessions: 40, seed: 990001, net, settings: S });
  const pred = predictionError(net, road.samples);
  const imit = imitationError(net, road.samples);
  const r = { round, driver, samples, road: road.stats, lot: lot.stats, pred, imit };
  rounds.push(r);
  log(`round ${round}: road ${road.stats.km.toFixed(1)} km, collisions ${road.stats.collisions}, kerb ${road.stats.departures}, Path B ${road.stats.pathB}, red lights run ${road.stats.redLights}, stuck ${road.stats.stuck}, lane rms ${road.stats.laneRms.toFixed(2)} | parking ${lot.stats.parked}/${lot.stats.tests} parked, ${lot.stats.collisions} collisions, ${lot.stats.exited} exited | forecast 3 s ${pred.objects3s.toFixed(2)} m (constant velocity ${pred.constantVelocity3s.toFixed(2)}), own path ${pred.own3s.toFixed(2)} m | steer MAE ${imit.steerMae.toFixed(3)}, accel MAE ${imit.accelMae.toFixed(2)}, lane decisions ${(imit.moveAcc * 100).toFixed(0)}%`);
  return r;
}

function score(r: any) {
  return r.road.collisions * 50 + r.road.departures * 20 + r.road.redLights * 10 + r.road.stuck * 10 + (r.lot.tests - r.lot.parked) * 3 + r.lot.collisions * 15 - r.road.km * 2;
}

// Round 0: the instructor drives (with perturbations)
function trainingSet(): DriveSample[] {
  if (data.length <= MAX_TRAIN) return data;
  // Keep every lane decision and gear change; sample the rest.
  const keep = data.filter((x) => x.move !== 1 || (x.lot && x.gear !== 0));
  const rest = data.filter((x) => !(x.move !== 1 || (x.lot && x.gear !== 0)));
  const p = Math.max(0, MAX_TRAIN - keep.length) / Math.max(1, rest.length);
  return [...keep, ...rest.filter((_, i) => ((i * 2654435761) % 1000) / 1000 < p)];
}

let t0 = Date.now();
const r0 = collectRoad({ worlds: Math.round(14 * sc), seconds: 300, seed: 1000, hazard, net: null, settings: S, noise: 0.03, faults: true, record: true });
const l0 = collectLot({ sessions: Math.round(160 * sc), seed: 2000, net: null, settings: S, noise: 0.04, record: true });
for (const x of r0.samples) data.push(x);
for (const x of l0.samples) data.push(x);
log(`round 0 data: ${r0.samples.length} road + ${l0.samples.length} parking samples (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
t0 = Date.now();
if (fromFile) {
  net = JSON.parse(fs.readFileSync(fromFile, 'utf8')).weights;
  net = (await trainDriver(trainingSet(), { epochs: 3, init: net, lr: 0.0008, seed: 7 })).weights;
  log(`round 0: continued from ${fromFile} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
} else {
  net = (await trainDriver(data, { epochs: quick ? 4 : 12 })).weights;
  log(`round 0 trained (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}
let best = { net, r: evaluate(0, 'instructor', data.length) };
fs.writeFileSync(out.replace(/\.json$/, '.round0.json'), JSON.stringify({ weights: net }));

// DAgger rounds: the network drives, the instructor labels
for (let round = 1; round <= (quick ? 1 : 5); round++) {
  t0 = Date.now();
  // Warm-up: the instructor's share in the executed command shrinks each round.
  const mix = [0, 0.5, 0.25, 0, 0, 0][round] ?? 0;
  const r = collectRoad({ worlds: Math.round((fromFile ? 6 : 10) * sc), seconds: 240, seed: 1000 + round * 97, hazard, net, settings: S, faults: true, record: true, mix });
  const l = collectLot({ sessions: Math.round(140 * sc), seed: 2000 + round * 89, net, settings: S, record: true, mix });
  for (const x of r.samples) data.push(x);
  for (const x of l.samples) data.push(x);
  log(`round ${round} data (instructor share ${mix}): +${r.samples.length} road +${l.samples.length} parking (total ${data.length}); while collecting the network drove ${r.stats.km.toFixed(1)} km with ${r.stats.collisions} collisions, parked ${l.stats.parked}/${l.stats.tests}`);
  net = (await trainDriver(trainingSet(), { epochs: quick ? 2 : fromFile ? 3 : 5, init: net, seed: 7 + round })).weights;
  log(`round ${round} trained (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  const ev = evaluate(round, 'ai', data.length);
  fs.writeFileSync(out.replace(/\.json$/, `.round${round}.json`), JSON.stringify({ weights: net }));
  if (score(ev) <= score(best.r)) best = { net, r: ev };
}

const info = { version: 'driver-1', trainedAt: Date.now(), samples: data.length, perception: prod.version, rounds, best: best.r.round };
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ weights: best.net, info }));
log(`saved round ${best.r.round} to ${out}`);
process.exit(0);
