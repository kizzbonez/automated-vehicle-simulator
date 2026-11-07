// Training the AI driver network: imitation learning from the driving instructor
// with DAgger, on the road and in parking lots (one network for both).
//
//   round 0   the instructor drives (with small random perturbations, so the data
//             also shows how to recover from errors); the network learns to copy
//             its steering, pedals, gear and lane decisions
//   round 1+  the network drives itself; the instructor says what it should have
//             done in the situations the network actually got into (DAgger); the
//             data is aggregated and the network is trained again
//
// Labels also include what really happened next (the car's own trajectory and
// those of the tracked road users, 1-3 s ahead) and what was really there (the
// traffic-light state, the speed-limit sign, the offset in the lane). The
// instructor and these labels exist only in the simulator; the network only ever
// sees sensor inputs.

import { lotBays, townLots, type LotSpec, type TownLot } from '../../shared/parking';
import { CONTROL_FEATURE_NAMES, FEATURE_INDEX, GEARS, HORIZON, NUM_CONTROL_FEATURES, SLOTS, ACCEL_SCALE, OBJ_SCALE, STEER_SCALE, TRAJ_FWD_SCALE, TRAJ_LAT_SCALE, moveToIndex, controlForward, type ControlWeights } from '../../shared/control';
import type { DenseLayer, ModelWeights } from '../../shared/features';
import { Rng } from '../../shared/rng';
import type { Settings } from '../../shared/settings';
import { edgeHeading, getTown, laneLat, toWorld } from '../../shared/town';
import { planExit, startSession } from '../parking/session';
import { carBox } from '../parking/sim';
import { NO_FAULTS, VehicleAgent, type ActiveModel, type VehicleFaults } from '../sim/agent';
import { World } from '../sim/world';
import { getTf } from './tf';

export interface DriveSample {
  x: number[];
  steer: number;
  accel: number;
  gear: number;
  move: number;
  traj: number[];
  obj: number[];
  light: number;
  sign: number;
  lane: number;
  lot: boolean;
}

export interface RoadStats {
  km: number;
  collisions: number;
  departures: number;
  contacts: number;
  nearMisses: number;
  pathB: number;
  redLights: number;
  stuck: number;
  laneRms: number;
  seconds: number;
}

export interface LotStats {
  tests: number;
  parked: number;
  failed: number;
  collisions: number;
  exited: number;
  avgParkTime: number;
  ultrasonicStops: number;
}

const H_TICKS = HORIZON.map((h) => Math.round(h * 10));

// ---------------------------------------------------------------------------
// Road data
// ---------------------------------------------------------------------------

interface RoadOpts {
  worlds: number;
  seconds: number;
  seed: number;
  hazard: ModelWeights;
  net: ControlWeights | null;
  settings: Settings;
  noise?: number;
  faults?: boolean;
  record?: boolean;
  /** DAgger warm-up: share of the instructor in the executed command. */
  mix?: number;
}

function envFor(rng: Rng) {
  return { light: rng.weighted({ day: 6, night: 3, glare: 1 }), weather: rng.weighted({ clear: 6, rain: 3, fog: 1 }) } as const;
}

function faultsFor(rng: Rng): VehicleFaults {
  const f = { ...NO_FAULTS };
  const r = rng.next();
  if (r < 0.06) f.dirtyCamera = true;
  else if (r < 0.11) f.lidarDropout = true;
  else if (r < 0.15) f.gpsDrift = true;
  else if (r < 0.19) f.sensorLatencyMs = 150;
  return f;
}

/** Drive headless worlds; returns labelled samples (if record) and driving statistics. */
export function collectRoad(o: RoadOpts): { samples: DriveSample[]; stats: RoadStats } {
  const town = getTown();
  const samples: DriveSample[] = [];
  const st: RoadStats = { km: 0, collisions: 0, departures: 0, contacts: 0, nearMisses: 0, pathB: 0, redLights: 0, stuck: 0, laneRms: 0, seconds: 0 };
  let laneSq = 0;
  let laneN = 0;
  for (let k = 0; k < o.worlds; k++) {
    const rng = new Rng(o.seed + k * 7717);
    const w = new World({ town, seed: o.seed + k * 131, env: envFor(rng), spawn: { difficulty: 0.5 } });
    const ag = new VehicleAgent({ vid: `TRAIN${o.seed}-${k}`, world: w, live: false });
    const model: ActiveModel = { id: 0, version: 'train', weights: o.hazard, control: o.net };
    ag.model = model;
    ag.driver = o.net ? 'model' : 'instructor';
    ag.actuatorNoise = { steer: o.noise ?? 0, accel: (o.noise ?? 0) * 6 };
    ag.instructorMix = o.mix ?? 0;
    ag.map = { version: 'train', roadworks: new Set(), speedLimits: {} };
    ag.latestMapVersion = 'train';
    const frames: { s: DriveSample; ego: { x: number; y: number; h: number }; slots: { id: number; wx: number; wy: number; vx: number; vy: number }[] }[] = [];
    const pos = new Map<number, Map<number, { x: number; y: number }>>();
    let still = 0;
    const ticks = Math.round(o.seconds * 10);
    let prevLight = w.lightAhead();
    for (let i = 0; i < ticks; i++) {
      // Occasional sensor faults (degraded driving must be learned too).
      if (o.faults && i % 600 === 0) ag.faults = rng.chance(0.5) ? faultsFor(rng) : { ...NO_FAULTS };
      const r = ag.tick(0.1, o.settings);
      st.seconds += 0.1;
      if (r.pathBOnset) st.pathB++;
      for (const ev of r.worldEvents) {
        if (ev.type === 'collision') st.collisions++;
        else if (ev.type === 'departure') st.departures++;
        else if (ev.type === 'contact') st.contacts++;
        else st.nearMisses++;
      }
      const la = w.lightAhead();
      if (prevLight && prevLight.dist > 0.3 && prevLight.state === 'red' && (!la || la.dist <= 0) && w.ego.v > 1) st.redLights++;
      prevLight = la;
      if (w.ego.v < 0.1) still += 0.1;
      else still = 0;
      if (still > 60) {
        st.stuck++;
        still = 0;
        // Unstick the episode (a stuck car teaches nothing): move it to another street.
        const e = town.edges[rng.int(0, town.edges.length - 1)];
        w.teleport(e.id, 1, town.nodes[e.a].radius + 10, 0);
      }
      if (!w.ego.bypassUntilS && !w.ego.prevTurn) {
        laneSq += w.laneOffset() ** 2;
        laneN++;
      }
      if (o.record) {
        for (const a of w.actors) {
          let m = pos.get(a.id);
          if (!m) pos.set(a.id, (m = new Map()));
          m.set(i, { x: a.viewX, y: a.viewY });
        }
        const c = r.control;
        if (c && w.ego.incidentTimer <= 0 && c.driver !== 'none') {
          frames.push({
            s: { x: c.x, steer: c.teacher.steer, accel: c.teacher.accel, gear: 0, move: moveToIndex(c.teacher.move), traj: [], obj: [], light: c.teacher.light, sign: c.teacher.sign, lane: c.teacher.laneOffset, lot: false },
            ego: { x: w.ego.viewX, y: w.ego.viewY, h: w.ego.viewH },
            slots: c.tracked.map((t) => ({ id: t.id, wx: t.wx, wy: t.wy, vx: t.vx, vy: t.vy })),
          });
          (frames[frames.length - 1] as any).i = i;
        } else frames.push(null as any);
      }
    }
    st.km += w.ego.odometer / 1000;
    if (o.record) {
      // Future labels: where the car and each tracked road user really were 1-3 s later.
      const egoAt = new Map<number, { x: number; y: number; h: number }>();
      frames.forEach((f, i) => f && egoAt.set(i, f.ego));
      for (let i = 0; i < frames.length - 31; i++) {
        const f = frames[i];
        if (!f) continue;
        const c = Math.cos(f.ego.h);
        const sn = Math.sin(f.ego.h);
        const toCar = (x: number, y: number) => ({ x: (x - f.ego.x) * c + (y - f.ego.y) * sn, y: -(x - f.ego.x) * sn + (y - f.ego.y) * c });
        let ok = true;
        const traj: number[] = [];
        for (const h of H_TICKS) {
          const fe = egoAt.get(i + h);
          if (!fe) {
            ok = false;
            break;
          }
          const p = toCar(fe.x, fe.y);
          traj.push(p.x / TRAJ_FWD_SCALE, p.y / TRAJ_LAT_SCALE);
        }
        if (!ok) continue;
        const obj: number[] = [];
        for (let k2 = 0; k2 < SLOTS; k2++) {
          const sl = f.slots[k2];
          if (!sl) {
            obj.push(0, 0, 0, 0, 0, 0);
            continue;
          }
          const hist = pos.get(sl.id);
          for (const h of H_TICKS) {
            const fp = hist?.get(i + h) ?? null;
            // Gone from the simulation: continue at its last velocity.
            const dx = fp ? fp.x - sl.wx : 0;
            const dy = fp ? fp.y - sl.wy : 0;
            const rel = fp ? { x: dx * c + dy * sn, y: -dx * sn + dy * c } : { x: sl.vx * (h / 10), y: sl.vy * (h / 10) };
            obj.push(rel.x / OBJ_SCALE, rel.y / OBJ_SCALE);
          }
        }
        f.s.traj = traj;
        f.s.obj = obj;
        samples.push(f.s);
      }
    }
  }
  st.laneRms = Math.sqrt(laneSq / Math.max(1, laneN));
  return { samples, stats: st };
}

// ---------------------------------------------------------------------------
// Parking-lot data
// ---------------------------------------------------------------------------

const LOT_SPECS: Partial<LotSpec>[] = [{ bayWidth: 3.0, aisle: 7.4 }, { bayWidth: 2.8, aisle: 7.0 }, { bayWidth: 2.7, aisle: 7.0 }, { bayWidth: 2.6, aisle: 6.8 }];

interface LotOpts {
  sessions: number;
  seed: number;
  net: ControlWeights | null;
  settings: Settings;
  noise?: number;
  record?: boolean;
  mix?: number;
}

function lotVariant(lot: TownLot, rng: Rng): TownLot {
  const v = rng.pick(LOT_SPECS);
  return { ...lot, spec: { ...lot.spec, ...v } };
}

/** Park and leave in the town lots (practice sessions). Returns samples and parking statistics. */
export function collectLot(o: LotOpts): { samples: DriveSample[]; stats: LotStats } {
  const town = getTown();
  const lots = townLots(town);
  const rng = new Rng(o.seed);
  const samples: DriveSample[] = [];
  const st: LotStats = { tests: 0, parked: 0, failed: 0, collisions: 0, exited: 0, avgParkTime: 0, ultrasonicStops: 0 };
  let parkT = 0;
  const dummy = new World({ town, seed: 1, spawn: { enabled: false } });
  const ag = new VehicleAgent({ vid: `LOT${o.seed}`, world: dummy, live: false });
  ag.model = { id: 0, version: 'train', weights: { featureNames: [], layers: [] }, control: o.net };
  ag.driver = o.net ? 'model' : 'instructor';
  ag.instructorMix = o.mix ?? 0;
  for (let k = 0; k < o.sessions; k++) {
    const lot = lotVariant(lots[k % lots.length], rng);
    const e = town.edges[lot.accessEdge];
    const occupied = new Set<string>();
    const fill = rng.range(0.2, 0.9);
    for (const b of lotBays(lot.spec)) if (rng.chance(fill)) occupied.add(`${b.row}${b.index}`);
    const dir = (rng.chance(0.5) ? 1 : -1) as 1 | -1;
    const p0 = toWorld(town.nodes, e, lot.accessS - dir * rng.range(9, 14), laneLat(e, dir, 0) + rng.range(-0.4, 0.4));
    const sess = startSession(lot, occupied, { x: p0.x, y: p0.y, h: edgeHeading(e, dir) + rng.range(-0.08, 0.08), v: rng.range(2.5, 4.2) }, rng);
    if (!sess) continue;
    st.tests++;
    const frames: { s: DriveSample; pose: { x: number; y: number; h: number } }[] = [];
    let ns = 0;
    let na = 0;
    let collided = false;
    let exitPlanned = false;
    const dwell = rng.range(0.5, 2);
    for (let i = 0; i < 1500 && sess.phase !== 'done'; i++) {
      if (sess.phase === 'parked' && !exitPlanned && sess.parkedFor >= dwell) {
        const d2 = (rng.chance(0.5) ? 1 : -1) as 1 | -1;
        const jw = toWorld(town.nodes, e, lot.accessS + d2 * 12, laneLat(e, d2, 0));
        planExit(sess, { x: jw.x, y: jw.y, h: edgeHeading(e, d2) }, d2);
        sess.phase = 'exit';
        sess.phaseT = 0;
        exitPlanned = true;
      }
      ns = 0.9 * ns + 0.1 * (rng.next() * 2 - 1) * (o.noise ?? 0) * 4;
      na = 0.9 * na + 0.1 * (rng.next() * 2 - 1) * (o.noise ?? 0) * 12;
      const before = sess.phase;
      const box = carBox(sess.car);
      const { tk, frame } = ag.lotDrive(sess, 0.1, o.settings, true, o.net ? undefined : { steer: ns, accel: na });
      if (o.record && before !== 'parked') frames.push({ s: { x: frame.x, steer: frame.teacher.steer, accel: frame.teacher.accel, gear: GEARS.indexOf(frame.teacher.gear), move: 1, traj: [], obj: new Array(SLOTS * 6).fill(0), light: 0, sign: 0, lane: 0, lot: true }, pose: { x: box.cx, y: box.cy, h: box.h } });
      else if (o.record) frames.push(null as any);
      if (before === 'park' && sess.phase === 'parked') {
        if (sess.result === 'parked') {
          st.parked++;
          parkT += sess.t;
        } else st.failed++;
      }
      if (tk.collision) {
        collided = true;
        st.collisions++;
        break;
      }
    }
    if (!collided && sess.phase === 'done') st.exited++;
    st.ultrasonicStops += sess.ultrasonicStops;
    if (o.record) {
      for (let i = 0; i < frames.length - 31; i++) {
        const f = frames[i];
        if (!f) continue;
        const c = Math.cos(f.pose.h);
        const sn = Math.sin(f.pose.h);
        const traj: number[] = [];
        let ok = true;
        for (const h of H_TICKS) {
          const fe = frames[i + h];
          if (!fe) {
            ok = false;
            break;
          }
          const dx = fe.pose.x - f.pose.x;
          const dy = fe.pose.y - f.pose.y;
          traj.push((dx * c + dy * sn) / TRAJ_FWD_SCALE, (-dx * sn + dy * c) / TRAJ_LAT_SCALE);
        }
        if (!ok) continue;
        f.s.traj = traj;
        samples.push(f.s);
      }
    }
  }
  st.avgParkTime = st.parked ? parkT / st.parked : 0;
  return { samples, stats: st };
}

// ---------------------------------------------------------------------------
// Network training (TensorFlow.js)
// ---------------------------------------------------------------------------

export interface DriverEpoch {
  epoch: number;
  loss: number;
  steerMae: number;
  accelMae: number;
  moveAcc: number;
  gearAcc: number;
}

const HEADS = ['steer', 'accel', 'gear', 'move', 'traj', 'objects', 'light', 'sign', 'lane'] as const;

export async function trainDriver(samples: DriveSample[], opts: { epochs: number; init?: ControlWeights | null; lr?: number; seed?: number; onEpoch?: (e: DriverEpoch) => void; gearChangeBoost?: number }): Promise<{ weights: ControlWeights; history: DriverEpoch[]; n: number }> {
  const { tf } = await getTf();
  const rng = new Rng(opts.seed ?? 7);
  // Rare but important decisions get more weight (oversampling).
  const idx: number[] = [];
  // Gear-change moments in the lot (label gear differs from the current gear) are rare but decisive.
  const GEAR_X = FEATURE_INDEX('gear_d');
  const boost = opts.gearChangeBoost ?? 6;
  samples.forEach((s, i) => {
    const cur = s.lot ? [s.x[GEAR_X], s.x[GEAR_X + 1], s.x[GEAR_X + 2]].indexOf(1) : 0;
    const k = s.move !== 1 ? 8 : s.lot && cur >= 0 && cur !== s.gear ? boost : s.lot && s.gear !== 0 ? 2 : 1;
    for (let j = 0; j < k; j++) idx.push(i);
  });
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  const n = idx.length;
  const F = NUM_CONTROL_FEATURES;
  const X = new Float32Array(n * F);
  const yS = new Float32Array(n);
  const yA = new Float32Array(n);
  const yG = new Float32Array(n * 3);
  const yM = new Float32Array(n * 3);
  const yT = new Float32Array(n * 6);
  const yO = new Float32Array(n * SLOTS * 6);
  const yL = new Float32Array(n * 4);
  const yN = new Float32Array(n * 7);
  const yE = new Float32Array(n);
  idx.forEach((si, r) => {
    const s = samples[si];
    for (let j = 0; j < F; j++) X[r * F + j] = s.x[j];
    yS[r] = s.steer / STEER_SCALE;
    yA[r] = Math.max(-8, Math.min(2.5, s.accel)) / ACCEL_SCALE;
    yG[r * 3 + s.gear] = 1;
    yM[r * 3 + s.move] = 1;
    for (let j = 0; j < 6; j++) yT[r * 6 + j] = s.traj[j];
    for (let j = 0; j < SLOTS * 6; j++) yO[r * SLOTS * 6 + j] = Math.max(-2, Math.min(2, s.obj[j]));
    yL[r * 4 + s.light] = 1;
    yN[r * 7 + s.sign] = 1;
    yE[r] = Math.max(-1, Math.min(1, s.lane / 2));
  });
  const input = tf.input({ shape: [F] });
  const seed = opts.seed ?? 7;
  let h = tf.layers.dense({ units: 128, activation: 'relu', name: 'trunk0', kernelInitializer: tf.initializers.glorotUniform({ seed }) }).apply(input) as any;
  h = tf.layers.dense({ units: 96, activation: 'relu', name: 'trunk1', kernelInitializer: tf.initializers.glorotUniform({ seed: seed + 1 }) }).apply(h);
  const head = (units: number, act: 'linear' | 'softmax', name: string, from: any = h) => tf.layers.dense({ units, activation: act, name, kernelInitializer: tf.initializers.glorotUniform({ seed: seed + name.length }) }).apply(from) as any;
  // Trajectory heads: trunk features + the raw inputs (skip connection: positions and velocities).
  const hx = tf.layers.concatenate().apply([h, input]) as any;
  const outs = [head(1, 'linear', 'steer'), head(1, 'linear', 'accel'), head(3, 'softmax', 'gear'), head(3, 'softmax', 'move'), head(6, 'linear', 'traj', hx), head(SLOTS * 6, 'linear', 'objects', hx), head(4, 'softmax', 'light'), head(7, 'softmax', 'sign'), head(1, 'linear', 'lane')];
  const model = tf.model({ inputs: input, outputs: outs });
  const NAMES = ['trunk0', 'trunk1', 'steer', 'accel', 'gear', 'move', 'traj', 'objects', 'light', 'sign', 'lane'] as const;
  if (opts.init) {
    const src: DenseLayer[] = [...opts.init.trunk, opts.init.steer, opts.init.accel, opts.init.gear, opts.init.move, opts.init.traj, opts.init.objects, opts.init.light, opts.init.sign, opts.init.lane];
    // Inputs added since the init network was trained: copy its weights by feature name
    // (new inputs start at zero, so the learned behaviour carries over).
    const oldN = opts.init.trunk[0].inputs;
    const oldNames: readonly string[] = opts.init.featureNames.length === oldN ? opts.init.featureNames : CONTROL_FEATURE_NAMES.filter((n) => !['path_direction', 'path_stop_gap', 'path_heading_error'].includes(n));
    const remap = (l: DenseLayer, prefix: number, newInputs: number): DenseLayer => {
      if (l.inputs === newInputs) return l;
      const kernel = new Array(newInputs * l.units).fill(0);
      const rowOf = (newRow: number) => (newRow < prefix ? newRow : (() => {
        const j = oldNames.indexOf(CONTROL_FEATURE_NAMES[newRow - prefix]);
        return j < 0 ? -1 : prefix + j;
      })());
      for (let r = 0; r < newInputs; r++) {
        const o = rowOf(r);
        if (o < 0 || o >= l.inputs) continue;
        for (let u = 0; u < l.units; u++) kernel[r * l.units + u] = l.kernel[o * l.units + u];
      }
      return { ...l, kernel, inputs: newInputs };
    };
    NAMES.forEach((name, i) => {
      const l = model.getLayer(name);
      const k = l.getWeights()[0].shape as [number, number];
      let w = src[i];
      if (name === 'trunk0' && w.inputs === oldN && oldN !== F) w = remap(w, 0, F);
      if ((name === 'traj' || name === 'objects') && w.inputs === 96 + oldN && oldN !== F) w = remap(w, 96, 96 + F);
      // Layers whose shape still differs (e.g. a new skip connection) start fresh.
      if (k[0] === w.inputs && k[1] === w.units) l.setWeights([tf.tensor2d(w.kernel, [w.inputs, w.units]), tf.tensor1d(w.bias)]);
    });
  }
  model.compile({
    optimizer: tf.train.adam(opts.lr ?? (opts.init ? 0.0008 : 0.002)),
    // Per-head loss weights: steering and pedals matter most.
    loss: ([['mse', 8], ['mse', 4], ['cce', 1], ['cce', 0.8], ['mse', 1], ['mse', 1], ['cce', 0.4], ['cce', 0.4], ['mse', 1]] as const).map(
      ([kind, wgt]) => (yt: any, yp: any) => (kind === 'mse' ? tf.losses.meanSquaredError(yt, yp) : tf.losses.softmaxCrossEntropy(yt, tf.log(tf.clipByValue(yp, 1e-7, 1)))).mul(wgt),
    ) as any,
  });
  const xs = tf.tensor2d(X, [n, F]);
  const ys = [tf.tensor2d(yS, [n, 1]), tf.tensor2d(yA, [n, 1]), tf.tensor2d(yG, [n, 3]), tf.tensor2d(yM, [n, 3]), tf.tensor2d(yT, [n, 6]), tf.tensor2d(yO, [n, SLOTS * 6]), tf.tensor2d(yL, [n, 4]), tf.tensor2d(yN, [n, 7]), tf.tensor2d(yE, [n, 1])];
  const history: DriverEpoch[] = [];
  await model.fit(xs, ys, {
    epochs: opts.epochs,
    batchSize: 256,
    shuffle: true,
    verbose: 0,
    callbacks: {
      onEpochEnd: async (epoch, logs) => {
        history.push({ epoch: epoch + 1, loss: Number(logs?.loss ?? 0), steerMae: 0, accelMae: 0, moveAcc: 0, gearAcc: 0 });
        await new Promise((r) => setImmediate(r));
      },
    },
  });
  const layers: DenseLayer[] = NAMES.map((name, i) => {
    const [k, b] = model.getLayer(name).getWeights();
    const shape = k.shape as [number, number];
    const act = i < 2 ? 'relu' : ['gear', 'move', 'light', 'sign'].includes(name) ? 'softmax' : 'linear';
    return { kernel: Array.from(k.dataSync()), bias: Array.from(b.dataSync()), inputs: shape[0], units: shape[1], activation: act as DenseLayer['activation'] };
  });
  tf.dispose([xs, ...ys]);
  model.dispose();
  const weights: ControlWeights = { featureNames: [...CONTROL_FEATURE_NAMES], trunk: layers.slice(0, 2), steer: layers[2], accel: layers[3], gear: layers[4], move: layers[5], traj: layers[6], objects: layers[7], light: layers[8], sign: layers[9], lane: layers[10] };
  // Imitation error on (a sample of) the data, for the report.
  const m = imitationError(weights, samples.filter((_, i) => i % 7 === 0));
  const last = history[history.length - 1];
  if (last) Object.assign(last, m);
  opts.onEpoch?.(last);
  void HEADS;
  return { weights, history, n };
}

export function imitationError(w: ControlWeights, samples: DriveSample[]) {
  let se = 0;
  let ae = 0;
  let mv = 0;
  let mvN = 0;
  let gr = 0;
  let grN = 0;
  for (const s of samples) {
    const o = controlForward(w, s.x);
    se += Math.abs(o.steer - s.steer);
    ae += Math.abs(o.accel - s.accel);
    if (s.move !== 1) {
      mvN++;
      if (o.move.indexOf(Math.max(...o.move)) === s.move) mv++;
    }
    if (s.lot) {
      grN++;
      if (o.gear.indexOf(Math.max(...o.gear)) === s.gear) gr++;
    }
  }
  const n = Math.max(1, samples.length);
  return { steerMae: se / n, accelMae: ae / n, moveAcc: mvN ? mv / mvN : 1, gearAcc: grN ? gr / grN : 1 };
}

/** Motion forecasting error at 3 s: the network vs a constant-velocity guess. */
export function predictionError(w: ControlWeights, samples: DriveSample[]) {
  let net = 0;
  let cv = 0;
  let n = 0;
  let own = 0;
  let ownN = 0;
  for (const s of samples) {
    if (s.lot) continue;
    const o = controlForward(w, s.x);
    for (let k = 0; k < SLOTS; k++) {
      const base = FEATURE_INDEX('obj0_present') + k * 10;
      if (s.x[base] !== 1) continue;
      const vx = s.x[base + 3] * 15;
      const vy = s.x[base + 4] * 15;
      const tx = s.obj[k * 6 + 4] * OBJ_SCALE;
      const ty = s.obj[k * 6 + 5] * OBJ_SCALE;
      net += Math.hypot(o.objects[k][2].x - tx, o.objects[k][2].y - ty);
      cv += Math.hypot(vx * 3 - tx, vy * 3 - ty);
      n++;
    }
    own += Math.hypot(o.traj[2].x - s.traj[4] * TRAJ_FWD_SCALE, o.traj[2].y - s.traj[5] * TRAJ_LAT_SCALE);
    ownN++;
  }
  return { objects3s: n ? net / n : 0, constantVelocity3s: n ? cv / n : 0, objectsN: n, own3s: ownN ? own / ownN : 0 };
}


// ---------------------------------------------------------------------------
// Fine-tuning inside a platform training run
// ---------------------------------------------------------------------------

export interface DriverRunInfo {
  focus: 'balanced' | 'parking';
  samples: { liveLogs: number; practiceRoad: number; practiceParking: number; instructorRoad: number; instructorParking: number; total: number };
  practice: { km: number; collisions: number; departures: number; parked: number; parkingTests: number };
  before: ReturnType<typeof imitationError>;
  after: ReturnType<typeof imitationError>;
  epochs: number;
}

/**
 * One AI driver update: the parent network practises in the simulator with the new
 * perception network (DAgger: the instructor labels the situations it gets into),
 * mixed with fresh instructor demonstrations (so nothing is forgotten) and with the
 * live fleet's logged frames. Then a few epochs of fine-tuning.
 */
export async function fineTuneDriver(o: { hazard: ModelWeights; parent: ControlWeights; focus: 'balanced' | 'parking'; settings: Settings; live: DriveSample[]; seed: number; epochs?: number }): Promise<{ weights: ControlWeights; info: DriverRunInfo }> {
  const parking = o.focus === 'parking';
  const road = collectRoad({ worlds: parking ? 2 : 4, seconds: 150, seed: o.seed, hazard: o.hazard, net: o.parent, settings: o.settings, faults: true, record: true });
  await new Promise((r) => setImmediate(r));
  const demo = collectRoad({ worlds: 2, seconds: 150, seed: o.seed + 1, hazard: o.hazard, net: null, settings: o.settings, noise: 0.03, record: true });
  await new Promise((r) => setImmediate(r));
  const lot = collectLot({ sessions: parking ? 70 : 20, seed: o.seed + 2, net: o.parent, settings: o.settings, record: true });
  const lotDemo = collectLot({ sessions: parking ? 30 : 12, seed: o.seed + 3, net: null, settings: o.settings, noise: 0.04, record: true });
  const all = [...road.samples, ...demo.samples, ...lot.samples, ...lotDemo.samples, ...o.live];
  const probe = all.filter((_, i) => i % 11 === 0);
  const before = imitationError(o.parent, probe);
  const epochs = o.epochs ?? 3;
  const res = await trainDriver(all, { epochs, init: o.parent, lr: 0.0006, seed: o.seed });
  return {
    weights: res.weights,
    info: {
      focus: o.focus,
      samples: { liveLogs: o.live.length, practiceRoad: road.samples.length, practiceParking: lot.samples.length, instructorRoad: demo.samples.length, instructorParking: lotDemo.samples.length, total: all.length },
      practice: { km: Math.round(road.stats.km * 100) / 100, collisions: road.stats.collisions, departures: road.stats.departures, parked: lot.stats.parked, parkingTests: lot.stats.tests },
      before,
      after: imitationError(res.weights, probe),
      epochs,
    },
  };
}

/** Rows of the live control_logs table as training samples. */
export function liveSample(r: { x: string; labels: string; lot: number }): DriveSample | null {
  try {
    const x = JSON.parse(r.x) as number[];
    const l = JSON.parse(r.labels);
    if (x.length !== NUM_CONTROL_FEATURES) return null;
    return { x, steer: l.steer, accel: l.accel, gear: l.gear, move: l.move, traj: l.traj, obj: l.obj, light: l.light, sign: l.sign, lane: l.lane, lot: !!r.lot };
  } catch {
    return null;
  }
}

/** Weights rounded for storage, hashing and OTA packages. */
export function roundControl(w: ControlWeights): ControlWeights {
  const r = (l: DenseLayer): DenseLayer => ({ ...l, kernel: l.kernel.map((v) => Math.round(v * 1e6) / 1e6), bias: l.bias.map((v) => Math.round(v * 1e6) / 1e6) });
  return { featureNames: w.featureNames, trunk: w.trunk.map(r), steer: r(w.steer), accel: r(w.accel), gear: r(w.gear), move: r(w.move), traj: r(w.traj), objects: r(w.objects), light: r(w.light), sign: r(w.sign), lane: r(w.lane) };
}

/**
 * 3D replay for the Parking page: the AI driver parking in one held-out lot set-up,
 * the instructor in the same set-up (reference), and the AI driver from another start.
 */
export function parkingReplay(net: ControlWeights, settings: Settings, label: string) {
  const town = getTown();
  const lot = townLots(town)[1];
  const e = town.edges[lot.accessEdge];
  const base = new Rng(777);
  const occupied = new Set<string>();
  for (const b of lotBays(lot.spec)) if (base.chance(0.55)) occupied.add(`${b.row}${b.index}`);
  const dummy = new World({ town, seed: 1, spawn: { enabled: false } });
  const ag = new VehicleAgent({ vid: 'REPLAY', world: dummy, live: false });
  ag.model = { id: 0, version: label, weights: { featureNames: [], layers: [] }, control: net };
  const run = (kind: 'policy' | 'best' | 'explore', dir: 1 | -1) => {
    const p0 = toWorld(town.nodes, e, lot.accessS - dir * 12, laneLat(e, dir, 0));
    const sess = startSession(lot, new Set(occupied), { x: p0.x, y: p0.y, h: edgeHeading(e, dir), v: 3.5 }, new Rng(4242))!;
    ag.driver = kind === 'best' ? 'instructor' : 'model';
    const traj: number[][] = [];
    let collided = false;
    for (let i = 0; i < 900 && sess.phase !== 'parked'; i++) {
      const { tk } = ag.lotDrive(sess, 0.1, settings, true);
      const c = sess.car;
      traj.push([Math.round(c.x * 100) / 100, Math.round(c.y * 100) / 100, Math.round(c.h * 1000) / 1000, Math.round(c.v * 100) / 100, Math.round(c.steer * 1000) / 1000]);
      if (tk.collision) {
        collided = true;
        break;
      }
    }
    return { sess, collided, traj };
  };
  const a = run('policy', -1);
  const b = run('best', -1);
  const c = run('explore', 1);
  const res = (r: typeof a) => (r.collided ? 'collision' : r.sess.result === 'parked' ? 'parked' : 'not parked');
  return {
    gen: label,
    stage: 0,
    env: { spec: a.sess.env.spec, obstacles: a.sess.env.obstacles, target: a.sess.env.target, side: a.sess.env.side },
    runs: [
      { label: `AI driver ${label}`, kind: 'policy', result: res(a), time: Math.round(a.traj.length) / 10, traj: a.traj },
      { label: 'Instructor (reference)', kind: 'best', result: res(b), time: Math.round(b.traj.length) / 10, traj: b.traj },
      { label: `AI driver, other start`, kind: 'explore', result: res(c), time: Math.round(c.traj.length) / 10, traj: c.traj },
    ],
  };
}
