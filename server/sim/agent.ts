// The vehicle's driving stack, executed every 100 ms for each simulated car.
// It mirrors the data-dependency diagram:
//
//   Data sources (camera, LiDAR, radar, GPS, HD map)
//     -> Validation, time sync & fusion   (quality gate on the frame)
//     -> Perception features              (feature vector)
//     -> AI model (Path A)
//          perception network            (proceed / slow / brake + confidence)
//          AI driver network             (steering, accelerator / brake, lane decision)
//     -> Safety decision                  (PROCEED / DEGRADED / EMERGENCY, monitoring)
//     -> Vehicle control                  (actuators: exactly what the AI driver commands)
//   Independent Safety Monitor (Path B): raw radar/LiDAR -> TTC -> emergency brake,
//   in parallel with and independent of the AI model. It can only brake.
//
// The rule-based "driving instructor" (expertLabel, laneAdvice, teacherSteer and
// the instructor acceleration below) computes what a careful driver would do. It
// only produces training labels; it never touches the actuators of a fleet car.
// With the AI model off there is no driver: the car brakes to a standstill.

import { CLASS_PROPS, type Action, type Decision, type ObjectClass } from '../../shared/constants';
import { ACTION_LABELS, argmax, featurize, mlpForward, type FeatureInput, type ModelWeights } from '../../shared/features';
import { controlFeaturize, controlForward, indexToMove, PREVIEW_DISTANCES, SIGN_VALUES, type ControlOutput, type ControlWeights, type Gear, type LaneEvidence, type LaneMove, type LightEvidence, type SignEvidence } from '../../shared/control';
import { Rng } from '../../shared/rng';
import type { Settings } from '../../shared/settings';
import { edgeHeading, LANE_W, laneLabel, laneLat, type Town } from '../../shared/town';
import type { Health, PipelineStatus, VehicleControls } from '../../shared/types';
import { formatEventTime, type GateOutcome, type QualityGate } from '../quality/gate';
import { aiLotCommand, lotControlInput, lotLidar, stepSession, type LotCommand, type ParkingSession, type SessionTick } from '../parking/session';
import { clearance } from '../parking/sim';
import { expertLabel } from './expert';
import { decelMax, idm, NO_OBJECT_DIST, stopDistance, World, type Hazard, type Perception, type TrackedObject, type WorldEvent } from './world';

export interface ActiveModel {
  id: number;
  version: string;
  /** Perception network (hazard classifier). */
  weights: ModelWeights;
  /** AI driver network (steering, pedals, lane decision). */
  control: ControlWeights | null;
}

/** One frame of the AI driver: its inputs, what it commanded, and the instructor's label. */
export interface ControlFrame {
  x: number[];
  out: ControlOutput | null;
  teacher: { steer: number; accel: number; move: LaneMove; gear: Gear; light: number; sign: number; laneOffset: number };
  driver: 'ai' | 'instructor' | 'none';
  /** Road users in the forecasting slots (ids for training labels, world positions for drawing). */
  tracked: TrackedObject[];
  lidar360: { dist: number[]; closing: number[] };
}

export interface VehicleFaults {
  dirtyCamera: boolean;
  lidarDropout: boolean;
  sensorLatencyMs: number;
  clockSkew: boolean;
  gpsDrift: boolean;
  outdatedMap: boolean;
  delayedMapUpdate: boolean;
  tamperedUpdate: boolean;
  injectBlanks: boolean;
  injectOutOfRange: boolean;
  injectBadTimestamps: boolean;
  injectDuplicates: boolean;
  injectUnknownVehicle: boolean;
  injectUnknownClass: boolean;
  aiModelOff: boolean;
  aiPerceptionOff: boolean;
  pathBOff: boolean;
  offline: boolean;
}

export const NO_FAULTS: VehicleFaults = {
  dirtyCamera: false,
  lidarDropout: false,
  sensorLatencyMs: 0,
  clockSkew: false,
  gpsDrift: false,
  outdatedMap: false,
  delayedMapUpdate: false,
  tamperedUpdate: false,
  injectBlanks: false,
  injectOutOfRange: false,
  injectBadTimestamps: false,
  injectDuplicates: false,
  injectUnknownVehicle: false,
  injectUnknownClass: false,
  aiModelOff: false,
  aiPerceptionOff: false,
  pathBOff: false,
  offline: false,
};

export const FAULT_LABELS: Record<keyof VehicleFaults, string> = {
  dirtyCamera: 'Dirty camera',
  lidarDropout: 'LiDAR dropout',
  sensorLatencyMs: 'Sensor latency',
  clockSkew: 'Clock skew',
  gpsDrift: 'GPS drift',
  outdatedMap: 'Outdated HD map',
  delayedMapUpdate: 'Delayed OTA map update',
  tamperedUpdate: 'Tampered update',
  injectBlanks: 'Inject blanks',
  injectOutOfRange: 'Inject out-of-range values',
  injectBadTimestamps: 'Inject bad timestamps',
  injectDuplicates: 'Inject duplicates',
  injectUnknownVehicle: 'Inject unknown vehicle ID',
  injectUnknownClass: 'Inject unknown object class',
  aiModelOff: 'AI model OFF (no driver)',
  aiPerceptionOff: 'AI ignores hazards (worst case)',
  pathBOff: 'Path B disabled',
  offline: 'Vehicle offline',
};

export interface MapKnowledge {
  version: string;
  roadworks: Set<number>;
  speedLimits: Record<number, number>;
}

export interface EncounterResult {
  cls: ObjectClass;
  responded: boolean;
  pathB: boolean;
  occluded: boolean;
  night: boolean;
}

export interface TickResult {
  perception: Perception;
  featureInput: FeatureInput;
  features: number[];
  frameGate: GateOutcome | null;
  validationOk: boolean;
  aiAvailable: boolean;
  aiProbs: number[] | null;
  aiAction: Action | null;
  confidence: number | null;
  shadowProbs: number[] | null;
  shadowAction: Action | null;
  pathBActive: boolean;
  pathBIntervention: boolean;
  pathBOnset: boolean;
  pathBTtc: number | null;
  decision: Decision;
  decisionReason: string;
  accel: number;
  braking: boolean;
  sensorOk: boolean;
  sensors: { camera: Health; lidar: Health; radar: Health; gps: Health; map: Health };
  sensorDetail: { camera: string; lidar: string; radar: string; gps: string; map: string };
  expert: Action;
  truth: Hazard | null;
  /**
   * Safety operator / remote assistance. `override` is true only when the operator really
   * overrode the AI (braked for a hazard it ignored): only then is the operator's action a
   * training label. "Watching" and "marked a passing lane" notes are not hard cases.
   */
  takeover: { action: Action; reason: string; override: boolean } | null;
  worldEvents: WorldEvent[];
  encounters: EncounterResult[];
  record: Record<string, any> | null;
  pipeline: PipelineStatus;
  controls: VehicleControls;
  control: ControlFrame | null;
  gpsDriftM: number;
  latencyMs: number;
  clockSkewMs: number;
  mapMismatch: boolean;
}

export interface AgentOptions {
  vid: string;
  world: World;
  anchorLat?: number;
  anchorLon?: number;
  live: boolean;
}

/** Feature construction shared by the live stack and the synthetic frame generator. */
export function makeFeatureInput(w: World, p: Perception, o: { camDegraded: boolean; lidarOk: boolean; gpsDriftM: number; latencyMs: number }): FeatureInput {
  const cand = p.candidate;
  const env = w.env;
  const edge = w.edge;
  return {
    speedKmh: w.ego.v * 3.6,
    distM: cand ? Math.max(0, cand.gap) : null,
    ttcS: cand ? cand.ttc : null,
    lane: laneLabel(edge, w.ego.lane),
    cameraOk: !o.camDegraded,
    lidarOk: o.lidarOk,
    gpsDriftM: o.gpsDriftM,
    latencyMs: o.latencyMs,
    camConf: cand?.camConf ?? 0,
    lidarPts: cand?.lidarPts ?? 0,
    radarStrength: cand?.radar ?? 0,
    persistFrames: cand?.persist ?? 0,
    sizeM: cand?.size ?? 0,
    night: env.light === 'night',
    visibilityLoss: env.weather === 'fog' ? 0.8 : env.weather === 'rain' ? 0.5 : env.light === 'glare' ? 0.3 : 0,
    occluderNear: p.occluderNear,
    vruZone: edge.zone === 'school' || edge.zone === 'market',
  };
}

const BAD_TIMESTAMPS = ['yesterday afternoon', '20/10/2026 14:03', '2026-13-45 25:61:00', 'N/A', 'now'];
const BAD_CLASSES = ['kangaroo', 'shopping_cart', 'UFO', 'Dog ', 'person?'];

export class VehicleAgent {
  vid: string;
  world: World;
  live: boolean;
  anchorLat: number;
  anchorLon: number;
  model: ActiveModel | null = null;
  /**
   * Who commands the actuators: 'model' = the AI driver network (fleet cars);
   * 'instructor' = the driving instructor, while the perception network still perceives
   * (headless training-data runs); 'expert' = instructor driving on ground-truth perception
   * (synthetic data for model v1).
   */
  driver: 'model' | 'expert' | 'instructor' = 'model';
  /** Training-data runs: random perturbation of the instructor's commands (recovery data). */
  actuatorNoise = { steer: 0, accel: 0 };
  /** Training-data runs (DAgger warm-up): share of the instructor in the executed command. */
  instructorMix = 0;
  private noiseState = { steer: 0, accel: 0 };
  shadow: ActiveModel | null = null;
  faults: VehicleFaults = { ...NO_FAULTS };
  map: MapKnowledge = { version: 'MNL-2026.10.0', roadworks: new Set(), speedLimits: {} };
  latestMapVersion = 'MNL-2026.10.0';
  /** Lets scenario scripts force the ego speed (for headless tests). */
  pathBLatchedFor = 0;
  private pathBWasActive = false;
  private lastPathBT = -99;
  private emergencyHold = 0;
  private gateFailHold = 0;
  private drift = { x: 0, y: 0, mag: 0.6 };
  private mismatchEdges = new Set<number>();
  private takeoverTimer = 0;
  private takeoverAction: Action | null = null;
  private takeoverChecked = new Set<number>();
  private encounters = new Map<number, { cls: ObjectClass; start: number; responded: boolean; pathB: boolean; occluded: boolean; night: boolean; lastSeen: number }>();
  private rngState: () => number;
  /** Lane decision taken last tick, applied before this tick's inputs are measured. */
  private pendingMove: LaneMove = 0;
  private moveStreak = { move: 0 as LaneMove, n: 0 };
  private moveCooldown = 0;
  private moveCooldownNext = 1.5;
  private gearVote: { gear: Gear; n: number } = { gear: 'D', n: 0 };
  /** Camera noise (separate random stream, so evidence noise does not change the world). */
  private camRng: Rng;
  private laneNoise = { off: 0, head: 0, map: 0 };
  /** The speed limit the AI believes in: the last sign it read (m/s), else the HD map. */
  rememberedLimit: number | null = null;
  private hornTimer = 0;
  private hornCooldown = 0;
  private hornReason: string | null = null;
  private honkedAt = new Set<number>();
  seq = 0;

  constructor(o: AgentOptions) {
    this.vid = o.vid;
    this.world = o.world;
    this.live = o.live;
    this.anchorLat = o.anchorLat ?? 14.55;
    this.anchorLon = o.anchorLon ?? 121.0;
    this.rngState = () => this.world.rng.next();
    let h = 2166136261;
    for (const ch of o.vid) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    this.camRng = new Rng(h >>> 0);
  }

  /**
   * Camera evidence the AI driver has to interpret itself: the traffic signal head
   * (lamp brightness, countdown digits), speed-limit signs (evidence per value) and
   * lane lines (offset / heading in the lane). Quality drops with distance, fog, rain,
   * glare, night and a dirty lens. Also returns the true values (training labels).
   */
  private cameraEvidence(): { light: LightEvidence | null; sign: SignEvidence | null; lane: LaneEvidence | null; laneShift: number; headShift: number; labels: { light: number; sign: number; laneOffset: number; signValue: number | null } } {
    const w = this.world;
    const env = w.env;
    const ego = w.ego;
    const rng = this.camRng;
    const gauss = () => {
      const u = Math.max(1e-9, rng.next());
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng.next());
    };
    const c01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
    const dirty = this.faults.dirtyCamera ? 0.35 : 1;
    const glare = env.light === 'glare';
    const labels = { light: 0, sign: 0, laneOffset: 0, signValue: null as number | null };
    // Traffic signal head (emissive lamps: easy at night, hard against the low sun)
    let light: LightEvidence | null = null;
    const la = w.lightAhead(90);
    if (la) {
      const range = 90 * (env.weather === 'fog' ? 0.5 : 1);
      const q = Math.max(0, 1 - (la.dist / range) ** 2) * dirty * (glare ? 0.6 : 1) * (env.weather === 'rain' ? 0.9 : 1);
      if (rng.next() < Math.min(0.995, 0.1 + q)) {
        const sc = { red: la.state === 'red' ? 1 : 0, yellow: la.state === 'yellow' ? 1 : 0, green: la.state === 'green' ? 1 : 0 };
        if (glare) {
          const m = (sc.red + sc.yellow) / 2;
          sc.red = 0.6 * sc.red + 0.4 * m;
          sc.yellow = 0.6 * sc.yellow + 0.4 * m;
        }
        const k = 0.35 + 0.65 * q;
        const nz = 0.04 + 0.25 * (1 - q);
        light = { dist: Math.max(0, la.dist * (1 + 0.03 * gauss())), red: c01(sc.red * k + nz * gauss()), yellow: c01(sc.yellow * k + nz * gauss()), green: c01(sc.green * k + nz * gauss()), countdown: la.dist < 45 && q > 0.3 ? Math.max(0, la.countdown + 0.3 * gauss()) : null };
        labels.light = la.state === 'red' ? 1 : la.state === 'yellow' ? 2 : 3;
      }
    }
    // Speed-limit sign
    let sign: SignEvidence | null = null;
    const sa = w.signAhead(45);
    if (sa) {
      const q = Math.max(0, 1 - (sa.dist / 45) ** 2) * dirty * (env.weather === 'fog' ? 0.55 : env.weather === 'rain' ? 0.85 : 1) * (env.light === 'night' ? 0.8 : 1) * (glare ? 0.8 : 1);
      if (rng.next() < 0.05 + q) {
        let idx = 0;
        for (let i = 1; i < SIGN_VALUES.length; i++) if (Math.abs(SIGN_VALUES[i] - sa.value) < Math.abs(SIGN_VALUES[idx] - sa.value)) idx = i;
        const confusable: Record<number, number> = { 1: 5, 5: 1, 3: 4, 4: 3, 2: 4 };
        const nz = 0.05 + 0.3 * (1 - q);
        const scores = SIGN_VALUES.map((_, i) => (i === idx ? 0.4 + 0.6 * q : i === confusable[idx] ? 0.35 * (1 - q) : 0));
        sign = { dist: sa.dist, scores: scores.map((v) => c01(v + nz * gauss())) };
        labels.sign = idx + 1;
        labels.signValue = SIGN_VALUES[idx];
      }
    }
    // Lane lines (none inside junctions)
    const e = w.edge;
    const centres = [...Array.from({ length: e.lanes }, (_, i) => laneLat(e, ego.dir, i)), ...Array.from({ length: e.lanes }, (_, i) => laneLat(e, (-ego.dir) as 1 | -1, i))];
    let centre = centres[0];
    for (const cc of centres) if (Math.abs(cc - ego.lat) < Math.abs(centre - ego.lat)) centre = cc;
    const trueOffset = ego.dir * (ego.lat - centre);
    const inJunction = !!ego.prevTurn || (ego.dir === 1 ? e.length - ego.s : ego.s) < w.town.nodes[ego.dir === 1 ? e.b : e.a].radius + 3;
    const n = this.laneNoise;
    n.map = 0.9 * n.map + 0.436 * 0.06 * gauss();
    let lane: LaneEvidence | null = null;
    let laneShift = n.map;
    let headShift = 0;
    if (!inJunction) {
      labels.laneOffset = trueOffset;
      const q = (env.weather === 'fog' ? 0.75 : env.weather === 'rain' ? 0.85 : 1) * (env.light === 'night' ? 0.85 : 1) * (glare ? 0.85 : 1) * (this.faults.dirtyCamera ? 0.5 : 1);
      if (rng.next() < 0.02 + 0.98 * q) {
        n.off = 0.9 * n.off + 0.436 * (0.03 + 0.15 * (1 - q)) * gauss();
        n.head = 0.9 * n.head + 0.436 * (0.004 + 0.02 * (1 - q)) * gauss();
        lane = { offset: trueOffset + n.off, heading: ego.psi + n.head, confidence: q };
        laneShift = n.off;
        headShift = n.head;
      }
    }
    return { light, sign, lane, laneShift, headShift, labels };
  }

  private get town(): Town {
    return this.world.town;
  }

  /** Speed limit as the vehicle believes it (from its installed HD map). */
  /** Pull-over point (parking-lot entrance, later pickup/drop-off): slow down and, with hold, stop there. */
  stopTarget: { edge: number; s: number; hold: boolean } | null = null;

  knownSpeedLimit(edgeId: number): number {
    const base = this.map.speedLimits[edgeId] ?? this.town.edges[edgeId].speedLimit;
    return this.map.roadworks.has(edgeId) ? Math.min(base, 20) : base;
  }

  tick(dt: number, settings: Settings, gate?: QualityGate, now = Date.now()): TickResult {
    const w = this.world;
    const f = this.faults;
    const ego = w.ego;
    const env = w.env;
    const edge = w.edge;
    const rnd = this.rngState;

    // ---- 1. Data sources --------------------------------------------------------
    const perception = w.sense({ cameraFactor: f.dirtyCamera ? 0.3 : 1, lidarOn: !f.lidarDropout, radarOn: true });

    // GPS drift (random walk; grows large under the GPS-drift fault)
    const targetMag = f.gpsDrift ? 22 : 0.7;
    this.drift.mag += (targetMag - this.drift.mag) * Math.min(1, dt * (f.gpsDrift ? 0.6 : 0.3)) + (rnd() - 0.5) * 0.2;
    this.drift.mag = Math.max(0.1, this.drift.mag);
    const ang = Math.atan2(this.drift.y, this.drift.x) + (rnd() - 0.5) * 0.6;
    this.drift.x = Math.cos(ang) * this.drift.mag;
    this.drift.y = Math.sin(ang) * this.drift.mag;
    const gpsDriftM = Math.hypot(this.drift.x, this.drift.y);

    const latencyMs = 22 + rnd() * 30 + (rnd() < 0.0005 ? 70 : 0) + f.sensorLatencyMs; // rare natural spikes
    const clockSkewMs = f.clockSkew ? 1500 + rnd() * 200 : rnd() * 12;

    // HD map freshness (Dependency 2)
    const physical = this.physicalRoadworks();
    const cones = perception.detections.some((d) => d.actor?.data.roadworks && d.fwd < 60);
    if (cones && physical.has(ego.edge) && !this.map.roadworks.has(ego.edge)) this.mismatchEdges.add(ego.edge);
    const mapMismatch = this.mismatchEdges.has(ego.edge);
    const mapOutdated = f.outdatedMap || this.map.version !== this.latestMapVersion;

    // ---- Sensor health ----------------------------------------------------------
    const camDegraded = f.dirtyCamera || env.weather === 'fog' || env.light === 'glare';
    const sensors = {
      camera: (f.dirtyCamera ? 'fail' : camDegraded ? 'warn' : 'ok') as Health,
      lidar: (f.lidarDropout ? 'fail' : env.weather === 'fog' ? 'warn' : 'ok') as Health,
      radar: 'ok' as Health,
      gps: (gpsDriftM >= settings.gpsDriftLimitM ? 'fail' : gpsDriftM >= settings.gpsDriftLimitM / 2 ? 'warn' : 'ok') as Health,
      map: (mapMismatch || f.outdatedMap ? 'fail' : mapOutdated ? 'warn' : 'ok') as Health,
    };
    const sensorDetail = {
      camera: f.dirtyCamera ? 'Dirty lens: detections unreliable' : env.weather === 'fog' ? 'Fog: reduced visibility' : env.light === 'glare' ? 'Sun glare' : env.light === 'night' ? 'OK (night)' : 'OK',
      lidar: f.lidarDropout ? 'Dropout: no point cloud' : env.weather !== 'clear' ? `OK (${env.weather} attenuation)` : 'OK',
      radar: 'OK',
      gps: `Drift ${gpsDriftM.toFixed(1)} m`,
      map: mapMismatch ? `Map mismatch: roadworks not in ${this.map.version}` : f.outdatedMap ? `Outdated map ${this.map.version}` : mapOutdated ? `Update pending (${this.latestMapVersion})` : this.map.version,
    };
    const timingOk = latencyMs <= settings.latencyBudgetMs && clockSkewMs <= settings.clockSkewBudgetMs;
    const sensorOk = sensors.camera !== 'fail' && sensors.lidar !== 'fail' && sensors.gps !== 'fail' && sensors.map !== 'fail' && timingOk;

    // ---- 2. Validation (quality gate on this frame) ------------------------------
    let record: Record<string, any> | null = null;
    let frameGate: GateOutcome | null = null;
    const cand = perception.candidate;
    const truth = perception.truth;
    if (this.live) {
      record = this.buildRecord(perception, { gpsDriftM, latencyMs, clockSkewMs, camDegraded, now });
      this.injectDataErrors(record);
      if (gate) {
        frameGate = gate.check(record, { mode: 'live', receivedAt: now, latencyBudgetMs: settings.latencyBudgetMs, clockSkewBudgetMs: settings.clockSkewBudgetMs, skipUniqueness: true });
        if (frameGate.status !== 'pass' && frameGate.status !== 'corrected') this.gateFailHold = 1.0;
      }
    }
    this.gateFailHold = Math.max(0, this.gateFailHold - dt);
    const validationOk = this.gateFailHold <= 0;

    // ---- 3. Perception features ---------------------------------------------------
    const featureInput = makeFeatureInput(w, perception, { camDegraded, lidarOk: !f.lidarDropout, gpsDriftM, latencyMs });
    const features = featurize(featureInput);

    // Ground-truth label (hindsight; for driving logs, shadow judging and the expert driver)
    const expert = expertLabel({
      egoV: ego.v,
      hazard: truth,
      occluderNear: perception.occluderNear,
      vruZone: featureInput.vruZone,
      sensorDegraded: !sensorOk,
      env,
    });

    // ---- 4. AI model, perception network (Path A) -----------------------------------
    const expertDriver = this.driver === 'expert';
    const aiAvailable = (expertDriver || !!this.model) && !f.aiModelOff && validationOk;
    let aiProbs: number[] | null = null;
    let aiAction: Action | null = null;
    let confidence: number | null = null;
    if (aiAvailable && f.aiPerceptionOff) {
      // Worst case: the perception network silently reports "all clear".
      aiAction = 'proceed';
      aiProbs = [1, 0, 0];
      confidence = 1;
    } else if (aiAvailable && expertDriver) {
      aiAction = expert;
      aiProbs = ACTION_LABELS.map((x) => (x === expert ? 0.97 : 0.015));
      confidence = 0.97;
    } else if (aiAvailable && this.model) {
      aiProbs = mlpForward(this.model.weights, features);
      const k = argmax(aiProbs);
      aiAction = ACTION_LABELS[k];
      confidence = aiProbs[k];
    }
    let shadowProbs: number[] | null = null;
    let shadowAction: Action | null = null;
    if (this.shadow && validationOk) {
      shadowProbs = mlpForward(this.shadow.weights, features);
      shadowAction = ACTION_LABELS[argmax(shadowProbs)];
    }

    // ---- 5. Independent Safety Monitor (Path B) ------------------------------------------
    // Class-agnostic: any confirmed radar/LiDAR return in the corridor counts.
    const pbTarget = perception.pathBTarget;
    let pathBTtc: number | null = null;
    let pathBTrigger = false;
    if (!f.pathBOff && pbTarget) {
      pathBTtc = pbTarget.closing > 0.3 ? Math.max(0, pbTarget.gap) / pbTarget.closing : null;
      pathBTrigger = (pathBTtc !== null && pathBTtc < settings.pathBTtcS) || (pbTarget.gap < 2.0 && ego.v > 0.5);
    }
    if (pathBTrigger) this.pathBLatchedFor = 0.6;
    else this.pathBLatchedFor = Math.max(0, this.pathBLatchedFor - dt);
    const pathBActive = !f.pathBOff && (pathBTrigger || (this.pathBLatchedFor > 0 && ego.v > 0.2));
    const pathBIntervention = pathBActive && aiAction !== 'brake';
    // Count a new intervention only after 2 s without one (no double counting while braking).
    const pathBOnset = pathBIntervention && !this.pathBWasActive && w.t - this.lastPathBT > 2.0;
    this.pathBWasActive = pathBIntervention;
    if (pathBIntervention) this.lastPathBT = w.t;
    // At standstill Path B also holds the car if something is within 2.5 m in the path.
    const pathBHold = !f.pathBOff && !!pbTarget && pbTarget.gap < 2.5 && ego.v < 1.0;

    // ---- 6. Safety decision: "Safe to proceed?" ---------------------------------------------
    const isVehicleCand = !!cand && cand.isVehicle;
    const candTtc = cand?.ttc ?? null;
    const riskElevated = candTtc !== null && candTtc < (isVehicleCand ? 2.5 : settings.lowRiskTtcS);
    const noDriver = f.aiModelOff || (!this.model && !expertDriver);
    // Rule-based code at the controls (code assist on the live fleet, or a training-data run).
    const codeDriver = expertDriver || this.driver === 'instructor';
    const assess = (withPathB: boolean): { decision: Decision; reason: string } => {
      if (withPathB && pathBActive) return { decision: 'EMERGENCY', reason: pathBTtc !== null && pathBTtc < settings.pathBTtcS ? `Path B: TTC ${pathBTtc.toFixed(1)} s to an obstacle in the path` : `Path B: obstacle only ${Math.max(0, pbTarget?.gap ?? 0).toFixed(1)} m ahead` };
      if (aiAction === 'brake') return { decision: 'EMERGENCY', reason: 'AI model requests emergency braking' };
      if (this.emergencyHold > 0 && ego.v > 0.3) return { decision: 'EMERGENCY', reason: 'Completing emergency stop' };
      if (withPathB && pathBHold) return { decision: 'DEGRADED', reason: `Holding: obstacle ${pbTarget!.gap.toFixed(1)} m ahead` };
      if (noDriver) return { decision: 'DEGRADED', reason: codeDriver ? 'AI model OFF: code driver at reduced speed, only Path B sees hazards' : 'AI model OFF: no driver - the car stops' };
      if (!validationOk) return { decision: 'DEGRADED', reason: 'Sensor frame failed the data-quality gate' };
      if (!sensorOk) return { decision: 'DEGRADED', reason: !timingOk ? 'Sensor timing outside budget' : `Sensor health: ${Object.entries(sensors).filter(([, h]) => h === 'fail').map(([k]) => k).join(', ')}` };
      if ((confidence ?? 0) < settings.confidenceThreshold) return { decision: 'DEGRADED', reason: `AI confidence ${(confidence ?? 0).toFixed(2)} < ${settings.confidenceThreshold}` };
      if (aiAction === 'slow') return { decision: 'DEGRADED', reason: 'AI recommends slowing down' };
      if (riskElevated) return { decision: 'DEGRADED', reason: `Collision risk: TTC ${candTtc!.toFixed(1)} s` };
      return { decision: 'PROCEED', reason: 'Sensors healthy, confident, low collision risk' };
    };
    const { decision, reason } = assess(true);
    // The instructor reacts to what the AI perceives; Path B acts on its own, on top.
    const instr = assess(false);
    if (instr.decision === 'EMERGENCY' && instr.reason !== 'Completing emergency stop') this.emergencyHold = 0.8;
    else this.emergencyHold = Math.max(0, this.emergencyHold - dt);

    // ---- Lanes: apply last tick's lane decision, then measure the lane situation ------------
    const blocker = w.updateLaneTimers(dt, perception);
    let sit = w.laneSituation(blocker);
    if (this.pendingMove !== 0) {
      if (w.applyLaneMove(this.pendingMove, sit)) {
        sit = w.laneSituation(blocker);
        this.moveCooldown = this.moveCooldownNext;
      }
      this.pendingMove = 0;
    }
    this.moveCooldown = Math.max(0, this.moveCooldown - dt);
    const teacherMove = w.laneAdvice(sit, true);
    const teacherSteer = w.teacherSteer();

    // ---- 7. Driving instructor: what a careful driver would do now (training labels) --------
    const weatherFactor = env.weather === 'fog' ? 0.7 : env.weather === 'rain' ? 0.85 : 1;
    const limitKnown = this.knownSpeedLimit(ego.edge) / 3.6;
    // The instructor knows the posted limit; the AI has to read the signs (or trust its map).
    const limit = (w.postedLimit(ego.edge) / 3.6) * weatherFactor * (env.light === 'night' ? 0.92 : 1);
    let v0 = limit;
    if (instr.decision === 'DEGRADED') v0 = Math.min(limit, Math.max(settings.degradedSpeedKmh / 3.6, limit * 0.4));
    const turn = w.turnAhead();
    if (turn !== null && turn < 35) v0 = Math.min(v0, 18 / 3.6); // slow down for the turn
    let gap = Infinity;
    let leadV = 0;
    if (perception.lead) {
      gap = Math.max(0.01, perception.lead.gap);
      leadV = ego.v - perception.lead.closing;
    }
    // When the AI says slow/brake, the driver yields to the object it is reasoning about.
    const yieldable = !!cand && cand.persist >= 2 && !cand.isVehicle && cand.inCorridor;
    if ((aiAction === 'slow' || aiAction === 'brake') && cand && cand.actor && yieldable) {
      const g = Math.max(0.01, cand.gap - 1.5);
      if (g < gap) {
        gap = g;
        leadV = Math.max(0, ego.v - cand.closing);
      }
    }
    const red = w.redLightGap();
    if (red !== null && red < gap) {
      gap = red;
      leadV = 0;
    }
    const stopT = this.stopTarget;
    let stopGap: number | null = null;
    if (stopT && stopT.edge === ego.edge) {
      const d = ego.dir * (stopT.s - ego.s);
      if (d > -2) {
        stopGap = Math.max(0, d);
        v0 = Math.min(v0, Math.max(2.5, Math.sqrt(2 * 1.0 * Math.max(0, d))));
        if (stopT.hold && d < gap) {
          gap = Math.max(0.01, d);
          leadV = 0;
        }
      }
    }
    let teacherAccel = Math.max(-4, Math.min(2, idm(ego.v, v0, gap, leadV)));
    if (instr.decision === 'DEGRADED' && ego.v > v0 + 0.5) teacherAccel = Math.min(teacherAccel, -2.5);
    if (instr.decision === 'EMERGENCY') teacherAccel = -decelMax(env);
    // Passing an object that will not move (in the passing lane, or changing lanes): creep
    // forward at walking pace so the steering can take the car round it. Path B still brakes.
    const passing = (sit.inOncoming || sit.changing) && !!cand?.actor && CLASS_PROPS[cand.actor.cls].group === 'static' && !perception.lead;
    if (passing && instr.decision !== 'PROCEED' && !(red !== null && red < 8)) teacherAccel = Math.max(-2, Math.min(1, 1.5 * (1.5 - ego.v)));


    // ---- 8. AI driver network: inputs from the sensors, outputs to the actuators -------------
    const cam = this.cameraEvidence();
    // The route line ahead comes from the lane camera (or the HD map in junctions), with its errors.
    const preview = w.previewOffsets([...PREVIEW_DISTANCES]).map((p, i) => p - cam.laneShift - cam.headShift * PREVIEW_DISTANCES[i]);
    if (this.driver !== 'model' && cam.labels.signValue !== null && cam.sign && cam.sign.dist < 20) this.rememberedLimit = cam.labels.signValue / 3.6;
    const remembered = this.rememberedLimit ?? limitKnown;
    const hazardsVisible = aiAvailable && !f.aiPerceptionOff;
    const sensorCfg = { cameraFactor: f.dirtyCamera ? 0.3 : 1, lidarOn: !f.lidarDropout, radarOn: true };
    const lidar360 = w.surround(sensorCfg, f.aiPerceptionOff);
    const tracked = w.trackedObjects(sensorCfg, perception).filter((o) => !f.aiPerceptionOff || o.kind === 'vehicle' || o.kind === 'twowheeler');
    const ctrlX = controlFeaturize({
      speed: ego.v,
      mapSpeedLimit: limitKnown,
      rememberedLimit: remembered,
      night: env.light === 'night',
      visibilityLoss: featureInput.visibilityLoss,
      sensorsOk: sensorOk,
      perceptionValid: aiAvailable,
      hazardProbs: aiProbs,
      hazardConfidence: confidence ?? 0,
      hazardGap: hazardsVisible && cand ? Math.max(0, cand.gap) : null,
      hazardTtc: hazardsVisible && cand ? cand.ttc : null,
      hazardClosing: hazardsVisible && cand ? cand.closing : 0,
      hazardTracked: hazardsVisible && yieldable,
      leadGap: perception.lead ? Math.max(0, perception.lead.gap) : null,
      leadClosing: perception.lead?.closing ?? 0,
      light: cam.light,
      sign: cam.sign,
      stopGap,
      stopHold: !!stopT?.hold && stopGap !== null,
      turnAhead: turn,
      preview,
      lane: cam.lane,
      targetLaneDelta: Math.round((ego.dir * (ego.targetLat - (ego.lat - ego.dir * (cam.labels.laneOffset || 0)))) / LANE_W),
      steering: ego.steer,
      blockedTime: sit.blockedTime,
      waitTime: sit.waitTotal,
      slowLeadTime: sit.slowLeadTime,
      leftLaneFree: sit.leftFree,
      rightLaneFree: sit.rightFree,
      canLeft: sit.canLeft,
      canRight: sit.canRight,
      oncomingClear: sit.oncomingClear,
      oncomingClose: sit.oncomingThreat,
      inOncoming: sit.inOncoming,
      ownLaneClear: sit.ownClearNear,
      ownBlockedBeside: sit.ownBlockedBeside,
      blockerAhead: !!sit.blocker,
      roomToPass: sit.remaining - sit.needLen,
      nearJunction: sit.nearJunction,
      laneChangeBlocked: sit.targetBlocked,
      lidarDist: lidar360.dist,
      lidarClosing: lidar360.closing,
      parking: null,
      objects: tracked,
    });
    let accelCmd: number;
    let steerCmd: number;
    let driverMode: ControlFrame['driver'];
    let ctrlOut: ControlOutput | null = null;
    const net = this.model?.control ?? null;
    if (expertDriver || this.driver === 'instructor') {
      driverMode = 'instructor';
      // Correlated noise so the recorded data also shows how to recover from small errors.
      const n = this.noiseState;
      n.steer = 0.9 * n.steer + 0.1 * (rnd() * 2 - 1) * this.actuatorNoise.steer * 4;
      n.accel = 0.9 * n.accel + 0.1 * (rnd() * 2 - 1) * this.actuatorNoise.accel * 4;
      accelCmd = teacherAccel + n.accel;
      steerCmd = teacherSteer + n.steer;
      this.chooseMove(teacherMove, 4);
    } else if (!f.aiModelOff && net) {
      driverMode = 'ai';
      ctrlOut = controlForward(net, ctrlX);
      accelCmd = ctrlOut.accel + this.instructorMix * (teacherAccel - ctrlOut.accel);
      steerCmd = ctrlOut.steer + this.instructorMix * (teacherSteer - ctrlOut.steer);
      // The AI remembers the last speed-limit sign it read.
      const ks = argmax(ctrlOut.sign);
      if (ks > 0 && ctrlOut.sign[ks] > 0.6) this.rememberedLimit = SIGN_VALUES[ks - 1] / 3.6;
      const k = argmax(ctrlOut.move);
      // Lane changes must be confident and consistent (no flicker); then a cooldown.
      this.chooseMove(ctrlOut.move[k] > 0.75 ? indexToMove(k) : 0, 6, 4);
    } else {
      // No driver: nothing steers or accelerates the car; it brakes to a standstill and stays there.
      driverMode = 'none';
      accelCmd = ego.v > 0.05 ? -3 : 0;
      steerCmd = 0;
      this.pendingMove = 0;
    }

    // ---- 9. Overrides that can only brake: Path B, and the simulated safety operator ---------
    let accel = Math.max(-decelMax(env), Math.min(2.5, accelCmd));
    let braking = accel <= -3.5;
    if (pathBActive) {
      accel = -decelMax(env);
      braking = true;
    } else if (pathBHold) {
      accel = Math.min(accel, ego.v > 0.05 ? -3 : 0);
    }

    // Simulated safety operator (live only): occasionally takes over when the AI
    // ignores a visible hazard; also helps when the car is stuck.
    let takeover: TickResult['takeover'] = null;
    if (this.live) {
      if (this.takeoverTimer > 0) {
        this.takeoverTimer -= dt;
        if (this.takeoverAction === 'brake') {
          accel = Math.min(accel, -5);
          braking = true;
        }
        takeover = { action: this.takeoverAction ?? 'slow', reason: 'operator in control', override: true };
      } else if (truth && truth.detected && CLASS_PROPS[truth.actor.cls].vru && aiAction === 'proceed' && !pathBActive && !this.takeoverChecked.has(truth.actor.id) && truth.gap < stopDistance(ego.v, env) + 8 && ego.v > 2 && !f.aiPerceptionOff) {
        this.takeoverChecked.add(truth.actor.id);
        if (rnd() < 0.3) {
          this.takeoverTimer = 1.5;
          this.takeoverAction = 'brake';
          accel = Math.min(accel, -5);
          braking = true;
          takeover = { action: 'brake', reason: `Operator braked for ${CLASS_PROPS[truth.actor.cls].label.toLowerCase()} the AI ignored`, override: true };
        }
      }
    }
    if (this.live && sit.blockedTime > 10 && !takeover && driverMode !== 'none') takeover = { action: 'slow', reason: 'Operator watching: car waiting behind a blockage', override: false };
    // Remote assistance (a human operator, like a robotaxi fleet-response centre): after 25 s
    // behind an object that will not move, the operator marks a passing lane. The AI still
    // steers and works the pedals; only the lane it follows changes.
    const staticBlocker = !!sit.blocker?.actor && CLASS_PROPS[sit.blocker.actor.cls].group === 'static';
    if (driverMode === 'ai' && staticBlocker && sit.waitTotal > 25 && this.pendingMove === 0 && this.moveCooldown <= 0 && !sit.inOncoming) {
      const pass: LaneMove = sit.leftFree ? 1 : sit.rightFree ? -1 : sit.canLeft && w.ego.lane === 0 && sit.oncomingClear >= 40 ? 1 : 0;
      if (pass !== 0) {
        this.pendingMove = pass;
        this.moveCooldownNext = 6;
        takeover = { action: 'slow', reason: 'Remote assistance: marked a lane to pass the obstacle', override: false };
      }
    }

    // ---- Encounter tracking (per-class recall in live simulation) --------------------------
    const finished: EncounterResult[] = [];
    if (truth && truth.detected && truth.closing > 0.5) {
      const cls = truth.actor.cls;
      const g = CLASS_PROPS[cls].group;
      const critical = (truth.ttc !== null && truth.ttc < 4) || truth.gap < stopDistance(ego.v, env) + 10;
      if ((g === 'person' || g === 'animal' || g === 'static' || g === 'twowheeler') && critical) {
        let enc = this.encounters.get(truth.actor.id);
        if (!enc) {
          enc = { cls, start: w.t, responded: false, pathB: false, occluded: !!truth.actor.data.wasOccluded, night: env.light === 'night', lastSeen: w.t };
          this.encounters.set(truth.actor.id, enc);
        }
        enc.lastSeen = w.t;
        if (!enc.pathB && (aiAction === 'slow' || aiAction === 'brake')) enc.responded = true;
        if (pathBIntervention && !enc.responded) enc.pathB = true;
      }
    }
    for (const [id, enc] of this.encounters) {
      if (w.t - enc.lastSeen > 1.0) {
        finished.push({ cls: enc.cls, responded: enc.responded && !enc.pathB, pathB: enc.pathB, occluded: enc.occluded, night: enc.night });
        this.encounters.delete(id);
      }
    }
    // Remember which actors were hidden at some point (occlusion statistics)
    for (const d of perception.detections) if (d.actor && d.visibleFrac === 0) d.actor.data.wasOccluded = true;
    if (truth && truth.visibleFrac === 0) truth.actor.data.wasOccluded = true;

    // ---- Advance the physical world --------------------------------------------------------
    w.step(dt, accel, steerCmd);
    const worldEvents = w.events;
    if (worldEvents.some((e) => e.type === 'collision')) {
      for (const [id, enc] of this.encounters) {
        if (worldEvents.some((e) => e.actorId === id)) {
          finished.push({ cls: enc.cls, responded: false, pathB: enc.pathB, occluded: enc.occluded, night: enc.night });
          this.encounters.delete(id);
        }
      }
    }

    // ---- Automatic horn -----------------------------------------------------------------
    // The AI warns people and animals it is slowing / braking for (and vehicles cutting in);
    // Path B sounds it with an emergency brake. Never at a standstill; at most every 4 s.
    this.hornTimer = Math.max(0, this.hornTimer - dt);
    this.hornCooldown = Math.max(0, this.hornCooldown - dt);
    if (this.hornTimer === 0) this.hornReason = null;
    if (this.hornCooldown === 0 && ego.v > 2) {
      let why: string | null = null;
      if (pathBOnset) why = 'Path B emergency warning';
      else if (aiAvailable && (aiAction === 'slow' || aiAction === 'brake') && cand && cand.actor && cand.inCorridor && cand.gap > 4 && cand.gap < 30 && cand.persist >= 2 && !this.honkedAt.has(cand.actor.id)) {
        // Only honk at what the camera recognises as a person or animal (you cannot warn a
        // pothole), or at a moving vehicle cutting in - and only once per object.
        const perceived = cand.camClass ? CLASS_PROPS[cand.camClass] : null;
        if (perceived && (perceived.group === 'person' || perceived.group === 'animal')) why = `AI warning: ${perceived.label.toLowerCase()} ahead`;
        else if (cand.isVehicle && aiAction === 'brake' && (cand.ttc ?? 99) < 2.5 && Math.abs(this.world.ego.v - cand.closing) > 0.5) why = 'AI warning: vehicle cutting in';
        if (why) {
          this.honkedAt.add(cand.actor.id);
          if (this.honkedAt.size > 500) this.honkedAt.clear();
        }
      }
      if (why) {
        this.hornTimer = 0.7;
        this.hornCooldown = 4;
        this.hornReason = why;
        w.honk();
      }
    }
    const horn = this.hornTimer > 0;

    const controls = this.controlsAfterStep(dt, { accel, braking, decision, pathBActive, takeover, aiAction, confidence, driver: driverMode, lateralWaiting: !!sit.blocker, horn, hornReason: this.hornReason });

    if (record) {
      record.decision = decision;
      record.path_b_triggered = pathBIntervention;
      record.ai_confidence = confidence === null ? null : Math.round(confidence * 1000) / 1000;
      record.ai_action = aiAction;
      record.brake_event = braking ? 1 : 0;
      record.operator_takeover = !!takeover;
      record.horn = horn;
    }

    const pipeline = this.pipelineStatus({ sensors, frameGate, validationOk, features, aiAvailable, confidence, settings, decision, reason, braking, accel, takeover, sensorDetail });

    return {
      perception,
      featureInput,
      features,
      frameGate,
      validationOk,
      aiAvailable,
      aiProbs,
      aiAction,
      confidence,
      shadowProbs,
      shadowAction,
      pathBActive,
      pathBIntervention,
      pathBOnset,
      pathBTtc,
      decision,
      decisionReason: reason,
      accel,
      braking,
      sensorOk,
      sensors,
      sensorDetail,
      expert,
      truth,
      takeover,
      worldEvents,
      encounters: finished,
      record,
      pipeline,
      controls,
      control: { x: ctrlX, out: ctrlOut, teacher: { steer: teacherSteer, accel: teacherAccel, move: teacherMove, gear: 'D', light: cam.labels.light, sign: cam.labels.sign, laneOffset: cam.labels.laneOffset }, driver: driverMode, tracked, lidar360 },
      gpsDriftM,
      latencyMs,
      clockSkewMs,
      mapMismatch,
    };
  }

  /** Lane decisions take effect after they persist for a few ticks (no flicker). */
  private chooseMove(move: LaneMove, ticks: number, cooldown = 1.5): void {
    if (move === 0 || this.moveCooldown > 0) {
      this.moveStreak = { move: 0, n: 0 };
      return;
    }
    if (this.moveStreak.move === move) this.moveStreak.n++;
    else this.moveStreak = { move, n: 1 };
    if (this.moveStreak.n >= ticks) {
      this.pendingMove = move;
      this.moveCooldownNext = cooldown;
      this.moveStreak = { move: 0, n: 0 };
    }
  }

  /**
   * One step inside a parking lot. The same AI driver network steers, shifts and works
   * the pedals (with the lot route, target bay, ultrasonic sensors and the 360-degree
   * LiDAR as inputs); the ultrasonic stop can only brake. Without the AI nothing drives.
   */
  lotDrive(sess: ParkingSession, dt: number, settings: Settings, trafficClear: boolean, noise?: { steer: number; accel: number }): { tk: SessionTick; frame: ControlFrame } {
    const f = this.faults;
    const o = { sensorsOk: !f.dirtyCamera && !f.lidarDropout, lidarOn: !f.lidarDropout };
    const net = this.model?.control ?? null;
    let command: LotCommand | null = null;
    let out: ControlOutput | null = null;
    let x: number[];
    let driver: ControlFrame['driver'];
    if (this.driver !== 'model') {
      driver = 'instructor';
      x = controlFeaturize(lotControlInput(sess, o));
    } else if (!f.aiModelOff && net) {
      driver = 'ai';
      const r = aiLotCommand(net, sess, o);
      x = r.x;
      out = r.out;
      command = r.cmd;
      // Transmission shift logic: a new gear is engaged only when the request holds for 0.3 s.
      if (command.gear !== sess.gear) {
        this.gearVote = this.gearVote.gear === command.gear ? { gear: command.gear, n: this.gearVote.n + 1 } : { gear: command.gear, n: 1 };
        if (this.gearVote.n < 3) command = { ...command, gear: sess.gear, accel: sess.gear === 'R' ? -Math.abs(r.out.accel) : r.out.accel };
      } else this.gearVote = { gear: command.gear, n: 0 };
    } else {
      driver = 'none';
      x = controlFeaturize(lotControlInput(sess, o));
      command = { steer: 0, accel: -Math.sign(sess.car.v) * Math.min(3, Math.abs(sess.car.v) / dt), gear: Math.abs(sess.car.v) < 0.05 ? 'P' : sess.gear };
    }
    const tk = stepSession(sess, dt, { ultrasonic: !f.pathBOff, dwell: settings.parking.dwellSeconds, trafficClear, command, noise, blend: driver === 'ai' ? this.instructorMix : 0 });
    // Training label: pedal relative to the instructor's gear (see ControlOutput.accel).
    const relAccel = tk.instructor.gear === 'R' ? -tk.instructor.accel : tk.instructor.gear === 'P' ? 0 : tk.instructor.accel;
    return { tk, frame: { x, out, teacher: { steer: tk.instructor.steer, accel: relAccel, move: 0, gear: tk.instructor.gear, light: 0, sign: 0, laneOffset: 0 }, driver, tracked: [], lidar360: o.lidarOn ? lotLidar(sess) : { dist: new Array(12).fill(40), closing: new Array(12).fill(0) } } };
  }

  /** Telemetry, pipeline and cockpit for a frame inside a parking lot. */
  parkingFrame(sess: ParkingSession, tk: SessionTick, frame: ControlFrame, settings: Settings, gate: QualityGate | undefined, now: number): TickResult {
    const w = this.world;
    const f = this.faults;
    const gpsDriftM = Math.hypot(this.drift.x, this.drift.y);
    const latencyMs = 25 + f.sensorLatencyMs;
    const clockSkewMs = f.clockSkew ? 1500 : 4;
    const camDegraded = f.dirtyCamera || w.env.weather === 'fog' || w.env.light === 'glare';
    const perception: Perception = { detections: [], clutter: [], candidate: null, pathBTarget: null, lead: null, objectCount: Math.max(0, sess.env.obstacles.length - 3), occluderNear: false, truth: null };
    const near = Math.min(clearance(sess.env, sess.car, 1), clearance(sess.env, sess.car, -1));
    const decision: Decision = tk.ultrasonic ? 'EMERGENCY' : 'PROCEED';
    const codeParking = frame.driver === 'instructor';
    const parker = codeParking ? 'Code assist' : `AI driver ${this.model?.version ?? ''}`;
    const reason = tk.ultrasonic ? 'Ultrasonic safety stop: obstacle closer than 0.2 m' : frame.driver === 'none' ? 'AI model OFF: no driver - the car stops' : `${parker} parking: ${tk.maneuver}`;
    let record: Record<string, any> | null = null;
    let frameGate: GateOutcome | null = null;
    if (this.live) {
      record = this.buildRecord(perception, { gpsDriftM, latencyMs, clockSkewMs, camDegraded, now });
      Object.assign(record, {
        speed_kmh: Math.round(Math.abs(tk.v) * 36) / 10,
        radar_distance_m: near < 9 ? near : NO_OBJECT_DIST,
        time_to_collision_s: 99,
        lane_detection: 'Center',
        zone: 'parking',
        ai_action: 'park',
        ai_confidence: null,
        decision,
        path_b_triggered: tk.ultrasonic,
        brake_event: tk.accel * Math.sign(tk.v || 1) < -0.5 || tk.ultrasonic ? 1 : 0,
        object_class: near < 9 ? 'car' : 'none',
        nearest_object_class: near < 9 ? 'car' : 'none',
        object_occluded: false,
        operator_takeover: sess.assisted,
        horn: false,
      });
      this.injectDataErrors(record);
      if (gate) frameGate = gate.check(record, { mode: 'live', receivedAt: now, latencyBudgetMs: settings.latencyBudgetMs, clockSkewBudgetMs: settings.clockSkewBudgetMs, skipUniqueness: true });
    }
    const speedingUp = (tk.v < -0.05 && tk.accel < -0.05) || (tk.v > 0.05 && tk.accel > 0.05);
    const throttle = speedingUp ? Math.min(1, Math.abs(tk.accel) / 1.5) : 0;
    const brake = !speedingUp && Math.abs(tk.accel) > 0.05 ? Math.min(1, Math.abs(tk.accel) / 3) : Math.abs(tk.v) < 0.05 ? 0.3 : 0;
    const steerDeg = (tk.steer * 180) / Math.PI;
    const turning = sess.phase === 'enter' || sess.phase === 'exit';
    const controls: VehicleControls = {
      wheelDeg: Math.round(steerDeg * 15 * 10) / 10,
      steerDeg: Math.round(steerDeg * 10) / 10,
      throttle: Math.round(throttle * 100) / 100,
      brake: Math.round(brake * 100) / 100,
      accel: Math.round(tk.accel * 100) / 100,
      gear: tk.gear,
      signal: turning && Math.abs(tk.steer) > 0.15 ? (tk.steer > 0 ? 'left' : 'right') : null,
      mode: tk.ultrasonic ? 'path_b' : frame.driver === 'none' ? 'ai_off' : 'parking',
      modeLabel: tk.ultrasonic ? 'Ultrasonic safety stop (Path B for parking)' : frame.driver === 'none' ? 'AI OFF: no driver' : `${parker} parking`,
      speedLimit: 10,
      maneuver: tk.maneuver,
      horn: false,
      hornReason: null,
    };
    const ok = (detail: string) => ({ status: 'ok' as Health, detail });
    const valOk = !frameGate || frameGate.status === 'pass' || frameGate.status === 'corrected';
    const pipeline: PipelineStatus = {
      sources: ok('Ultrasonic sensors, surround cameras, GPS'),
      validation: valOk ? ok('Passed all 7 dimensions') : { status: 'fail', detail: frameGate!.failures[0]?.reason ?? 'Gate failed' },
      features: ok(`Bay ${sess.bay.row === 'left' ? 'L' : 'R'}${sess.bay.index + 1}, nearest obstacle ${near < 9 ? near.toFixed(2) + ' m' : '> 1 m'}`),
      model: frame.driver === 'none' ? { status: 'fail', detail: 'AI model OFF' } : codeParking ? ok(`Code assist: rule-based parking, gear ${tk.gear} (AI driver network not in control)`) : ok(`AI driver ${this.model?.version ?? '-'}: steering, gear ${tk.gear}, pedals (same network as on the road)`),
      decision: { status: tk.ultrasonic ? 'fail' : 'ok', detail: `${decision}: ${reason}` },
      control: { status: tk.ultrasonic ? 'fail' : 'ok', detail: tk.ultrasonic ? 'Ultrasonic safety stop' : tk.maneuver },
      log: ok('Logged (parking frames also train the AI driver)'),
    };
    if (record) {
      record.model_version = this.model?.version ?? 'none';
    }
    const sensors = { camera: (f.dirtyCamera ? 'fail' : camDegraded ? 'warn' : 'ok') as Health, lidar: (f.lidarDropout ? 'fail' : 'ok') as Health, radar: 'ok' as Health, gps: (gpsDriftM >= settings.gpsDriftLimitM ? 'fail' : 'ok') as Health, map: 'ok' as Health };
    return {
      perception,
      featureInput: makeFeatureInput(w, perception, { camDegraded, lidarOk: !f.lidarDropout, gpsDriftM, latencyMs }),
      features: [],
      frameGate,
      validationOk: valOk,
      aiAvailable: false,
      aiProbs: null,
      aiAction: null,
      confidence: null,
      shadowProbs: null,
      shadowAction: null,
      pathBActive: tk.ultrasonic,
      pathBIntervention: false,
      pathBOnset: false,
      pathBTtc: null,
      decision,
      decisionReason: reason,
      accel: tk.accel,
      braking: tk.ultrasonic,
      sensorOk: true,
      sensors,
      sensorDetail: { camera: camDegraded ? 'Degraded' : 'OK', lidar: f.lidarDropout ? 'Dropout' : 'OK', radar: 'OK', gps: `Drift ${gpsDriftM.toFixed(1)} m`, map: `${this.map.version} (lot ${sess.lot.name})` },
      expert: 'proceed',
      truth: null,
      takeover: null,
      worldEvents: [],
      encounters: [],
      record,
      pipeline,
      controls,
      control: frame,
      gpsDriftM,
      latencyMs,
      clockSkewMs,
      mapMismatch: false,
    };
  }

  /** Steering / pedals / gear exactly as commanded to the actuators this frame. */
  private controlsAfterStep(
    dt: number,
    o: { accel: number; braking: boolean; decision: Decision; pathBActive: boolean; takeover: TickResult['takeover']; aiAction: Action | null; confidence: number | null; driver: ControlFrame['driver']; lateralWaiting: boolean; horn: boolean; hornReason: string | null },
  ): VehicleControls {
    const w = this.world;
    const ego = w.ego;
    const e = w.edge;
    void dt;
    const steerDeg = (ego.steer * 180) / Math.PI;
    // Pedals from the acceleration command.
    const throttle = o.accel > 0.05 ? Math.min(1, o.accel / 2) : 0;
    const brake = o.accel < -0.05 ? Math.min(1, -o.accel / decelMax(w.env)) : ego.v < 0.2 ? 0.25 : 0;
    // Turn signal: upcoming turn, or a lane change in progress.
    let signal: 'left' | 'right' | null = null;
    const turn = w.turnAhead();
    const sideOf = (h1: number, h2: number) => {
      let d = h2 - h1;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      return d > 0.3 ? 'left' : d < -0.3 ? 'right' : null;
    };
    if (turn !== null && turn < 45 && ego.nextEdge !== ego.edge) signal = sideOf(edgeHeading(e, ego.dir), edgeHeading(w.town.edges[ego.nextEdge], ego.nextDir));
    else if (ego.prevTurn && ego.viewH !== ego.heading) signal = sideOf(edgeHeading(w.town.edges[ego.prevTurn.edge], ego.prevTurn.dir), ego.heading);
    const latToGo = ego.dir * (ego.targetLat - ego.lat);
    if (!signal && Math.abs(latToGo) > 0.3) signal = latToGo > 0 ? 'left' : 'right';
    const code = o.driver === 'instructor';
    const perceptionNote = `perception: ${o.aiAction ?? '-'}${o.confidence != null ? ` (${o.confidence.toFixed(2)})` : ''}`;
    let mode: VehicleControls['mode'] = code ? 'code' : 'ai';
    let modeLabel = code
      ? this.live
        ? `Code assist: rule-based driver steering · AI ${this.model?.version ?? ''} ${perceptionNote}`
        : 'Driving instructor (training data run)'
      : `AI driver ${this.model?.version ?? ''} steering · ${perceptionNote}`;
    if (ego.incidentTimer > 0) {
      mode = 'incident';
      modeLabel = 'Stopped after a collision';
    } else if (o.pathBActive) {
      mode = 'path_b';
      modeLabel = 'Path B override: emergency brake';
    } else if (o.takeover) {
      mode = 'operator';
      modeLabel = `Safety operator: ${o.takeover.reason}`;
    } else if (o.driver === 'none') {
      mode = 'ai_off';
      modeLabel = 'AI OFF: no driver - the car brakes to a stop and cannot drive';
    } else if (code && this.faults.aiModelOff) {
      mode = 'ai_off';
      modeLabel = 'AI OFF: code driver at reduced speed - only Path B sees hazards';
    } else if (this.faults.aiPerceptionOff) {
      mode = 'ai_off';
      modeLabel = `AI ignores hazards (fault): the ${code ? 'code driver' : 'AI'} keeps driving, only Path B protects`;
    } else if (o.decision === 'EMERGENCY') {
      mode = 'ai_emergency';
      modeLabel = 'AI emergency brake';
    } else if (o.decision === 'DEGRADED') {
      mode = 'ai_minimal_risk';
      modeLabel = `${modeLabel} - minimal-risk mode`;
    }
    let maneuver = 'Lane keeping';
    if (ego.incidentTimer > 0) maneuver = 'Stopped';
    else if (o.braking) maneuver = 'Emergency braking';
    else if (ego.bypassUntilS !== null) maneuver = 'Passing an obstacle';
    else if (Math.abs(latToGo) > 0.3) maneuver = `Changing lane (${latToGo > 0 ? 'left' : 'right'})`;
    else if (turn !== null && turn < 45 && signal) maneuver = `Turning ${signal}`;
    else if (ego.v < 0.2) maneuver = o.lateralWaiting ? 'Waiting behind an obstacle' : w.redLightGap() !== null ? 'Stopped at red light' : 'Holding';
    else if (o.accel < -1) maneuver = 'Slowing down';
    else if (o.accel > 0.3) maneuver = 'Accelerating';
    return {
      wheelDeg: Math.round(Math.max(-540, Math.min(540, steerDeg * 15)) * 10) / 10,
      steerDeg: Math.round(steerDeg * 10) / 10,
      throttle: Math.round(throttle * 100) / 100,
      brake: Math.round(brake * 100) / 100,
      accel: Math.round(o.accel * 100) / 100,
      gear: ego.incidentTimer > 0 || (o.driver === 'none' && ego.v < 0.05) ? 'P' : 'D',
      signal,
      mode,
      modeLabel,
      // The limit the AI believes in (the last sign it read, else its HD map).
      speedLimit: this.rememberedLimit !== null ? Math.round(this.rememberedLimit * 3.6) : this.knownSpeedLimit(ego.edge),
      maneuver,
      horn: o.horn,
      hornReason: o.hornReason,
    };
  }

  /** Physical roadworks right now (set by the fleet's map service). */
  physicalRoadworks: () => Set<number> = () => new Set();

  clearMapMismatch(): void {
    for (const e of [...this.mismatchEdges]) if (this.map.roadworks.has(e)) this.mismatchEdges.delete(e);
    if (!this.faults.outdatedMap) this.mismatchEdges = new Set([...this.mismatchEdges].filter((e) => !this.map.roadworks.has(e)));
  }

  latLon(): { lat: number; lon: number } {
    const ego = this.world.ego;
    const x = ego.viewX + this.drift.x;
    const y = ego.viewY + this.drift.y;
    const lat = this.anchorLat + y / 111320;
    const lon = this.anchorLon + x / (111320 * Math.cos((this.anchorLat * Math.PI) / 180));
    return { lat, lon };
  }

  private buildRecord(p: Perception, o: { gpsDriftM: number; latencyMs: number; clockSkewMs: number; camDegraded: boolean; now: number }): Record<string, any> {
    const w = this.world;
    const ego = w.ego;
    const { lat, lon } = this.latLon();
    const cand = p.candidate;
    const perceivedClass = cand ? (cand.camClass ?? (cand.size < 0.8 ? 'debris' : cand.size < 2.2 ? 'pedestrian_adult' : 'car')) : 'none';
    // Nearest real object in the path, or failing that the nearest object within 30 m (ground truth)
    let nearestTrue: string = p.truth?.actor.cls ?? 'none';
    let occluded = p.truth ? p.truth.visibleFrac === 0 : false;
    if (!p.truth) {
      let best = 30;
      for (const d of p.detections) {
        if (d.actor && d.actor.behavior !== 'parked' && d.fwd > 0 && d.fwd < best) {
          best = d.fwd;
          nearestTrue = d.actor.cls;
          occluded = d.visibleFrac === 0;
        }
      }
    }
    return {
      event_id: '',
      vehicle_id: this.vid,
      event_time: formatEventTime(o.now + (this.faults.clockSkew ? 3200 : 0)),
      gps_latitude: Math.round(lat * 1e6) / 1e6,
      gps_longitude: Math.round(lon * 1e6) / 1e6,
      speed_kmh: Math.round(ego.v * 36) / 10,
      radar_distance_m: cand ? Math.round(Math.max(0, cand.gap) * 10) / 10 : NO_OBJECT_DIST,
      lane_detection: laneLabel(w.edge, ego.lane),
      camera_status: o.camDegraded ? 'Degraded' : 'OK',
      brake_event: 0,
      lidar_status: this.faults.lidarDropout ? 'Dropout' : w.env.weather === 'fog' ? 'Degraded' : 'OK',
      gps_drift_m: Math.round(o.gpsDriftM * 10) / 10,
      sensor_latency_ms: Math.round(o.latencyMs),
      clock_skew_ms: Math.round(o.clockSkewMs),
      map_version: this.faults.outdatedMap ? 'MNL-2026.10.0' : this.map.version,
      model_version: this.model?.version ?? 'none',
      ai_confidence: null,
      ai_action: null,
      time_to_collision_s: cand?.ttc != null ? Math.round(Math.min(99, cand.ttc) * 100) / 100 : 99,
      decision: 'PROCEED',
      path_b_triggered: false,
      object_class: perceivedClass,
      object_count: p.objectCount,
      nearest_object_class: nearestTrue,
      object_occluded: occluded,
      weather: w.env.weather,
      light_condition: w.env.light,
      zone: w.edge.zone,
      operator_takeover: false,
      scenario_id: p.truth?.actor.scenario ?? null,
      source_vehicle: this.vid,
    };
  }

  /** Data-error fault injection: corrupt a share of telemetry records. */
  injectDataErrors(r: Record<string, any>): void {
    const f = this.faults;
    const rnd = this.rngState;
    const p = 0.35;
    if (f.injectBlanks && rnd() < p) r[rnd() < 0.5 ? 'radar_distance_m' : rnd() < 0.5 ? 'gps_longitude' : 'lane_detection'] = '';
    if (f.injectOutOfRange && rnd() < p) {
      const k = Math.floor(rnd() * 4);
      if (k === 0) r.speed_kmh = 250 + Math.round(rnd() * 60);
      else if (k === 1) r.speed_kmh = -15;
      else if (k === 2) r.gps_latitude = 98.5;
      else r.radar_distance_m = -4;
    }
    if (f.injectBadTimestamps && rnd() < p) r.event_time = BAD_TIMESTAMPS[Math.floor(rnd() * BAD_TIMESTAMPS.length)];
    if (f.injectUnknownVehicle && rnd() < p) r.vehicle_id = 'V999';
    if (f.injectUnknownClass && rnd() < p) r.object_class = BAD_CLASSES[Math.floor(rnd() * BAD_CLASSES.length)];
  }

  /** Pipeline "control" stage text: who is at the controls and what it is doing. */
  private controlDetail(o: { takeover: TickResult['takeover']; braking: boolean; decision: Decision }): string {
    const code = this.driver !== 'model';
    const who = code ? 'Code driver' : 'AI driver';
    if (o.takeover) return `Operator takeover: ${o.takeover.reason}`;
    if (o.braking) return 'Emergency braking';
    if (this.faults.aiModelOff) return code ? 'AI OFF: code driver at reduced speed - only Path B sees hazards' : 'AI OFF: no driver - braking to a standstill';
    if (this.faults.aiPerceptionOff) return `${who} without hazard perception - only Path B protects`;
    if (o.decision === 'DEGRADED') return `${who}: minimal-risk speed`;
    return code ? 'Code assist: rule-based steering, accelerator and brake' : 'AI driver: steering, accelerator and brake';
  }

  private pipelineStatus(o: {
    sensors: TickResult['sensors'];
    frameGate: GateOutcome | null;
    validationOk: boolean;
    features: number[];
    aiAvailable: boolean;
    confidence: number | null;
    settings: Settings;
    decision: Decision;
    reason: string;
    braking: boolean;
    accel: number;
    takeover: TickResult['takeover'];
    sensorDetail: TickResult['sensorDetail'];
  }): PipelineStatus {
    const vals = Object.values(o.sensors);
    const srcStatus: Health = vals.includes('fail') ? 'fail' : vals.includes('warn') ? 'warn' : 'ok';
    const failing = Object.entries(o.sensors).filter(([, h]) => h !== 'ok').map(([k]) => k);
    const gateStatus = o.frameGate?.status ?? 'pass';
    const valStatus: Health = !o.validationOk ? 'fail' : gateStatus === 'corrected' ? 'warn' : 'ok';
    const firstFail = o.frameGate?.failures.find((x) => x.action !== 'correct');
    const featStatus: Health = !o.validationOk ? 'fail' : o.sensors.camera !== 'ok' || o.sensors.lidar !== 'ok' ? 'warn' : 'ok';
    const modelStatus: Health = !o.aiAvailable ? 'fail' : (o.confidence ?? 0) < o.settings.confidenceThreshold ? 'warn' : 'ok';
    const decStatus: Health = o.decision === 'PROCEED' ? 'ok' : o.decision === 'DEGRADED' ? 'warn' : 'fail';
    const ctrlStatus: Health = o.braking ? 'fail' : o.accel < -1 || o.decision === 'DEGRADED' ? 'warn' : 'ok';
    return {
      sources: { status: srcStatus, detail: failing.length ? `Check: ${failing.join(', ')}` : 'Camera, LiDAR, radar, GPS, map OK' },
      validation: { status: valStatus, detail: !o.validationOk ? `Gate failed: ${firstFail?.reason ?? 'recent frame failed'}` : gateStatus === 'corrected' ? 'Passed after auto-correction' : 'Passed all 7 dimensions' },
      features: { status: featStatus, detail: featStatus === 'fail' ? 'No valid input for the model' : featStatus === 'warn' ? 'Partial: degraded sensor evidence' : `${o.features.length} features` },
      model: { status: modelStatus, detail: !o.aiAvailable ? (this.faults.aiModelOff ? 'AI model OFF' : 'No valid input') : `Confidence ${(o.confidence ?? 0).toFixed(2)}` },
      decision: { status: decStatus, detail: `${o.decision}: ${o.reason}` },
      control: { status: ctrlStatus, detail: this.controlDetail(o) },
      log: { status: valStatus === 'fail' ? 'warn' : 'ok', detail: valStatus === 'fail' ? 'Logged, excluded from training' : 'Logged to event store' },
    };
  }
}
