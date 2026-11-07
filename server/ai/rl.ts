// Optional reinforcement learning in simulation. A tabular Q-learning agent
// learns a longitudinal driving policy (accelerate / hold / slow / brake) in
// accelerated, headless episodes of the same 3D town. Path B stays active as a
// safety layer and every intervention is penalised.
//
// Reward = progress along the route + smooth driving + obeying the speed limit
//          and red lights; large penalties for collisions, near misses with
//          people/animals and Path B interventions.
// Curriculum: empty roads -> traffic -> pedestrians & pets -> night/rain & occlusions.

import type { RlEpisode } from '../../shared/types';
import { Rng } from '../../shared/rng';
import { getTown } from '../../shared/town';
import { audit, type Actor } from '../audit';
import { db, kvGet, kvSet } from '../db';
import { broadcast } from '../hub';
import { decelMax, World, type Perception } from '../sim/world';

const STAGES = [
  { name: 'Empty roads', spawn: { traffic: 0, pedestrians: 0, animals: 0, statics: 0, parked: 0.3, randomEncounters: false, difficulty: 0.2 }, env: () => ({ light: 'day' as const, weather: 'clear' as const }), target: 25 },
  { name: 'Traffic', spawn: { traffic: 1, pedestrians: 0, animals: 0, statics: 0.3, parked: 1, randomEncounters: false, difficulty: 0.3 }, env: () => ({ light: 'day' as const, weather: 'clear' as const }), target: 18 },
  { name: 'Pedestrians & pets', spawn: { traffic: 1, pedestrians: 1.2, animals: 1.5, statics: 1, parked: 1, randomEncounters: true, difficulty: 0.5 }, env: () => ({ light: 'day' as const, weather: 'clear' as const }), target: 12 },
  { name: 'Night, rain & occlusions', spawn: { traffic: 1, pedestrians: 1.2, animals: 2, statics: 1, parked: 1.3, randomEncounters: true, difficulty: 0.75 }, env: (rng: Rng) => ({ light: rng.chance(0.6) ? ('night' as const) : ('day' as const), weather: rng.weighted({ clear: 1, rain: 2, fog: 1 }) }), target: Infinity },
];
const ACCELS = [1.5, 0, -2, -6];
const N_STATES = 5 * 6 * 5 * 4 * 2 * 3;

interface RlState {
  q: number[];
  episode: number;
  stage: number;
  stageEpisodes: number;
  epsilon: number;
}

let st: RlState = kvGet<RlState>('rl_state', { q: new Array(N_STATES * 4).fill(0), episode: 0, stage: 0, stageEpisodes: 0, epsilon: 0.3 });
let running = false;
let recent: RlEpisode[] = [];
const rng = new Rng(77);
const insEp = db.prepare('INSERT INTO rl_episodes (episode, reward, stage, stage_name, collisions, near_misses, path_b, progress_m, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');

function bucket(v: number, edges: number[]): number {
  let i = 0;
  while (i < edges.length && v >= edges[i]) i++;
  return i;
}

function stateIndex(w: World, p: Perception): number {
  const v = w.ego.v * 3.6;
  const c = p.candidate;
  const sb = bucket(v, [5, 15, 30, 50]);
  const gb = c ? 1 + bucket(c.gap, [6, 15, 30, 60]) : 0;
  const tb = c && c.ttc !== null ? 1 + bucket(c.ttc, [1.5, 3, 5]) : 0;
  const kind = !c ? 0 : c.isVehicle ? 3 : c.actor && c.persist >= 2 ? (c.size < 2 && c.radar < 0.4 ? 1 : 2) : 0;
  const red = w.redLightGap() !== null && (w.redLightGap() ?? 99) < 40 ? 1 : 0;
  const limit = w.edge.speedLimit;
  const rel = v < limit * 0.8 ? 0 : v <= limit * 1.05 ? 1 : 2;
  return ((((sb * 6 + gb) * 5 + tb) * 4 + kind) * 2 + red) * 3 + rel;
}

function runEpisode(): RlEpisode {
  const stage = STAGES[st.stage];
  const town = getTown();
  const seed = 10_000 + st.episode;
  const epRng = new Rng(seed);
  const w = new World({ town, seed, spawn: stage.spawn, env: stage.env(epRng) });
  let reward = 0;
  let collisions = 0;
  let nearMisses = 0;
  let pathB = 0;
  let prevA = 0;
  let pathBActive = false;
  let lastPathB = -99;
  const startOdo = w.ego.odometer;
  let sIdx = stateIndex(w, w.sense({ cameraFactor: 1, lidarOn: true, radarOn: true }));
  for (let step = 0; step < 300; step++) {
    const p = w.sense({ cameraFactor: 1, lidarOn: true, radarOn: true });
    sIdx = stateIndex(w, p);
    let a = 0;
    if (rng.next() < st.epsilon) a = Math.floor(rng.next() * 4);
    else {
      let best = -Infinity;
      for (let k = 0; k < 4; k++) if (st.q[sIdx * 4 + k] > best) ((best = st.q[sIdx * 4 + k]), (a = k));
    }
    let accel = ACCELS[a];
    // Path B safety layer
    const t = p.pathBTarget;
    const ttc = t && t.closing > 0.3 ? Math.max(0, t.gap) / t.closing : null;
    const trig = !!t && ((ttc !== null && ttc < 2) || (t.gap < 2 && w.ego.v > 0.5));
    let r = 0;
    if (trig) {
      accel = -decelMax(w.env);
      if (!pathBActive && w.t - lastPathB > 2 && a !== 3) {
        pathB++;
        r -= 8;
      }
      lastPathB = w.t;
    }
    pathBActive = trig;
    const v0 = w.ego.v;
    const blk = w.updateLaneTimers(0.1, p);
    const sit = w.laneSituation(blk);
    w.applyLaneMove(w.laneAdvice(sit), sit);
    w.step(0.1, accel);
    const limit = w.edge.speedLimit / 3.6;
    r += w.ego.v * 0.1 * 0.1; // progress
    if (w.ego.v > limit * 1.05) r -= 0.05 * (w.ego.v - limit);
    const red = w.redLightGap();
    if (red !== null && red < 1 && v0 > 2) r -= 2; // running a red light
    r -= 0.01 * Math.abs(accel - prevA);
    prevA = accel;
    let done = false;
    for (const ev of w.events) {
      if (ev.type === 'collision') {
        r -= 100;
        collisions++;
        done = true;
      } else if (ev.type === 'near_miss') {
        r -= 20;
        nearMisses++;
      }
    }
    const p2 = w.sense({ cameraFactor: 1, lidarOn: true, radarOn: true });
    const s2 = stateIndex(w, p2);
    let maxNext = -Infinity;
    for (let k = 0; k < 4; k++) maxNext = Math.max(maxNext, st.q[s2 * 4 + k]);
    const qi = sIdx * 4 + a;
    st.q[qi] += 0.1 * (r + (done ? 0 : 0.95 * maxNext) - st.q[qi]);
    reward += r;
    if (done) break;
  }
  st.episode++;
  st.stageEpisodes++;
  st.epsilon = Math.max(0.04, st.epsilon * 0.985);
  const ep: RlEpisode = { episode: st.episode, reward: Math.round(reward * 10) / 10, stage: st.stage + 1, stageName: stage.name, collisions, nearMisses, pathB, progressM: Math.round(w.ego.odometer - startOdo), at: Date.now() };
  // Curriculum: advance when the moving average is good enough (or after 220 episodes)
  const last = [...recent.slice(-29), ep].filter((e) => e.stage === st.stage + 1);
  const avg = last.reduce((s, e) => s + e.reward, 0) / Math.max(1, last.length);
  if (st.stage < STAGES.length - 1 && st.stageEpisodes >= 60 && (avg >= stage.target || st.stageEpisodes >= 220)) {
    st.stage++;
    st.stageEpisodes = 0;
    st.epsilon = 0.25;
  }
  return ep;
}

function loop(): void {
  if (!running) return;
  const t0 = Date.now();
  const batch: RlEpisode[] = [];
  while (Date.now() - t0 < 25) batch.push(runEpisode());
  for (const ep of batch) insEp.run(ep.episode, ep.reward, ep.stage, ep.stageName, ep.collisions, ep.nearMisses, ep.pathB, ep.progressM, ep.at);
  recent.push(...batch);
  if (recent.length > 2000) recent = recent.slice(-2000);
  broadcast('rl', { type: 'episodes', episodes: batch, status: rlStatus() });
  if (st.episode % 50 < batch.length) kvSet('rl_state', st);
  setTimeout(loop, 120);
}

export function rlStatus() {
  return { running, episode: st.episode, stage: st.stage + 1, stageName: STAGES[st.stage].name, stages: STAGES.map((s) => s.name), epsilon: Math.round(st.epsilon * 1000) / 1000, statesVisited: st.q.filter((v) => v !== 0).length };
}

export function rlHistory(limit = 1500): RlEpisode[] {
  if (recent.length) return recent.slice(-limit);
  const rows = db.prepare('SELECT episode, reward, stage, stage_name AS stageName, collisions, near_misses AS nearMisses, path_b AS pathB, progress_m AS progressM, at FROM rl_episodes ORDER BY id DESC LIMIT ?').all(limit) as RlEpisode[];
  recent = rows.reverse();
  return recent;
}

export function startRl(actor: Actor): void {
  if (running) return;
  running = true;
  audit(actor, 'rl.start', 'rl', { episode: st.episode });
  loop();
}

export function stopRl(actor: Actor): void {
  running = false;
  kvSet('rl_state', st);
  audit(actor, 'rl.stop', 'rl', { episode: st.episode });
  broadcast('rl', { type: 'status', status: rlStatus() });
}

export function resetRl(actor: Actor): void {
  running = false;
  st = { q: new Array(N_STATES * 4).fill(0), episode: 0, stage: 0, stageEpisodes: 0, epsilon: 0.3 };
  recent = [];
  db.prepare('DELETE FROM rl_episodes').run();
  kvSet('rl_state', st);
  audit(actor, 'rl.reset', 'rl', {});
  broadcast('rl', { type: 'reset', status: rlStatus() });
}
